"""On-demand, local attachment views. Only the existing attachment resolver supplies paths."""
import base64
import csv
from functools import lru_cache
import hashlib
import io
import os
from pathlib import Path
import re
import stat
import subprocess
import threading
from xml.etree import ElementTree as ET
from zipfile import BadZipFile, ZipFile

from phone_files import MIMES, signature
from reports import ASSET_TYPES, Embedded, MEDIA, Report, media_index, protected_part, relative_path
from report_assets import Bundle


TEXT = {'.txt','.md','.markdown','.log','.csv','.tsv','.json','.toml','.yaml','.yml',
        '.xml','.html','.htm','.css','.js','.ts','.py','.rs','.sql','.ps1','.ini','.rst'}
OFFICE = {'.docx','.pptx','.xlsx'}
DOCUMENTS = TEXT | OFFICE | {'.pdf'}
PLAYABLE = {
    '.wav':'audio/wav', '.mp3':'audio/mpeg', '.m4a':'audio/mp4', '.aac':'audio/aac',
    '.ogg':'audio/ogg', '.oga':'audio/ogg', '.opus':'audio/ogg', '.flac':'audio/flac',
    '.weba':'audio/webm', '.mp4':'video/mp4', '.m4v':'video/mp4', '.webm':'video/webm',
    '.mov':'video/quicktime', '.ogv':'video/ogg',
}
SLOTS = threading.BoundedSemaphore(2)


class Unavailable(ValueError):
    pass


def check(value):
    if not value:
        raise Unavailable('文件太大或内容过于复杂，请下载原件查看。')


def segment(items, page, size):
    pages = max(1, (len(items)+size-1)//size)
    if not 1 <= page <= pages:
        raise Unavailable('页码已变化，请重新打开文档。')
    return items[(page-1)*size:page*size], pages


def read_text(data):
    encodings = ('utf-16',) if data.startswith((b'\xff\xfe',b'\xfe\xff')) else ('utf-8-sig','gb18030')
    for encoding in encodings:
        try:
            text = data.decode(encoding)
        except UnicodeError:
            continue
        if '\0' not in text:
            return text.replace('\r\n','\n').replace('\r','\n')
    raise Unavailable('无法识别文本编码，请下载原件查看。')


def table(rows, page):
    batch, count = segment(rows,page,60)
    check(sum(len(cell) for row in batch for cell in row) <= 180_000)
    return {'kind':'table','rows':batch,'pages':count}


def part(archive, name):
    # Read specific XML parts only. Never unpack paths or follow a relationship URL.
    info = archive.getinfo(name)
    check(info.file_size <= 6_000_000)
    xml = archive.read(info)
    check(b'\0' not in xml and b'<!DOCTYPE' not in xml and b'<!ENTITY' not in xml and xml.count(b'<') <= 240_000)
    return ET.fromstring(xml)


def words(el):
    return ''.join(t.text or '' for t in el.iterfind('.//{*}t'))


def word(archive, page):
    root = part(archive,'word/document.xml')
    blocks = []
    for el in root.find('{*}body'):
        if el.tag.endswith('}p'):
            text = words(el)
            if text:
                style = el.find('{*}pPr/{*}pStyle')
                heading = style is not None and any(v.lower().startswith(('heading','title','标题'))
                                                   for v in style.attrib.values())
                blocks.append({'heading' if heading else 'text':text})
        elif el.tag.endswith('}tbl'):
            rows = [[words(cell) for cell in row.findall('{*}tc')] for row in el.findall('{*}tr')]
            for i in range(0,len(rows),40):
                blocks.append({'rows':rows[i:i+40]})
    batch, count = segment(blocks,page,60)
    return {'kind':'word','blocks':batch,'pages':count}


def sections(archive, prefix, main, tag, folder, pattern):
    root = part(archive, f'{prefix}/{main}.xml')
    rels = part(archive, f'{prefix}/_rels/{main}.xml.rels')
    refs = {}
    for rel in rels:
        path = rel.get('Target','').removeprefix('/'+prefix+'/')
        if rel.get('TargetMode') != 'External' and re.fullmatch(folder+'/'+pattern+r'[0-9]+\.xml',path):
            refs[rel.get('Id')] = prefix+'/'+path
    result = []
    for item in root.iterfind('.//{*}'+tag):
        ref = next((v for k,v in item.attrib.items() if k.endswith('}id')),None)
        if ref in refs and item.get('state','visible') == 'visible':
            result.append((item.get('name',''),refs[ref]))
    check(0 < len(result) <= 2048)
    return result


def slides(archive, page):
    slides = sections(archive,'ppt','presentation','sldId','slides','slide')
    current, count = segment(slides,page,1)
    root = part(archive,current[0][1])
    lines = [words(p) for p in root.iterfind('.//{*}p')]
    return {'kind':'slide','text':'\n'.join(s for s in lines if s),'pages':count}


def workbook(archive, page, sheet):
    sheets = sections(archive,'xl','workbook','sheet','worksheets','sheet')
    if not 1 <= sheet <= len(sheets):
        raise Unavailable('工作表已变化，请重新打开文档。')
    strings = []
    if 'xl/sharedStrings.xml' in archive.namelist():
        strings = [words(si) for si in part(archive,'xl/sharedStrings.xml').findall('{*}si')]
    data = part(archive,sheets[sheet-1][1])
    rows = []
    n = 0
    for row in data.iterfind('{*}sheetData/{*}row'):
        if row.get('hidden') in ('1','true'):
            continue
        cells = []
        for cell in row.findall('{*}c'):
            idx = 0
            if ref := re.match(r'^([A-Z]{1,3})[0-9]+$',cell.get('r','')):
                for ch in ref[1]:
                    idx = 26*idx+ord(ch)-64
            check(idx <= 256)
            cells.extend(['']*max(0,idx-1-len(cells)))
            kind = cell.get('t')
            value = cell.findtext('{*}v') or ''
            if kind == 's' and value:
                value = strings[int(value)]
            elif kind == 'inlineStr':
                value = words(cell)
            elif kind == 'b':
                value = 'TRUE' if value == '1' else 'FALSE'
            elif not value and cell.find('{*}f') is not None:
                value = '〔未计算〕'
            n += len(value)
            check(n <= 3_000_000)
            cells.append(value)
        if cells:
            rows.append(cells)
            check(len(rows) <= 8000)
    return {**table(rows,page),'sheets':[s[0] for s in sheets],'sheet':sheet}


def office(data, ext, page, sheet):
    with ZipFile(io.BytesIO(data)) as archive:
        check(len(archive.infolist()) <= 5000)
        if ext == '.docx':
            return word(archive,page)
        if ext == '.pptx':
            return slides(archive,page)
        return workbook(archive,page,sheet)


# Only static script text reaches PowerShell. The document travels as bytes on
# stdin, never as a shell command, filename or network address.
PDF_SCRIPT = r"""
$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName System.Runtime.WindowsRuntime
$null = [Windows.Data.Pdf.PdfDocument,Windows.Data.Pdf,ContentType=WindowsRuntime]
$null = [Windows.Data.Pdf.PdfPageRenderOptions,Windows.Data.Pdf,ContentType=WindowsRuntime]
$source = New-Object IO.MemoryStream
[Console]::OpenStandardInput().CopyTo($source)
$source.Position = 0
$stream = [IO.WindowsRuntimeStreamExtensions]::AsRandomAccessStream($source)
$method = [System.WindowsRuntimeSystemExtensions].GetMethods() | Where-Object {
    $_.Name -eq 'AsTask' -and $_.IsGenericMethodDefinition -and $_.GetParameters().Length -eq 1 -and
    $_.GetParameters()[0].ParameterType.Name -eq 'IAsyncOperation' + [char]96 + '1'
} | Select-Object -First 1
$operation = [Windows.Data.Pdf.PdfDocument]::LoadFromStreamAsync($stream)
$task = $method.MakeGenericMethod([Windows.Data.Pdf.PdfDocument]).Invoke($null,@($operation))
$pdf = $task.GetAwaiter().GetResult()
$page = $pdf.GetPage([uint32]$env:ROAMDECK_PDF_INDEX)
$options = New-Object Windows.Data.Pdf.PdfPageRenderOptions
$scale = [Math]::Min(1360.0 / $page.Size.Width, 1920.0 / $page.Size.Height)
$options.DestinationWidth = [uint32][Math]::Max(1.0,$scale * $page.Size.Width)
$options.DestinationHeight = [uint32][Math]::Max(1.0,$scale * $page.Size.Height)
$buffer = New-Object IO.MemoryStream
$out = [IO.WindowsRuntimeStreamExtensions]::AsRandomAccessStream($buffer)
$render = $page.RenderToStreamAsync($out,$options)
$action = [System.WindowsRuntimeSystemExtensions].GetMethods() | Where-Object {
    $_.Name -eq 'AsTask' -and $_.GetParameters().Length -eq 1 -and
    $_.GetParameters()[0].ParameterType.Name -eq 'IAsyncAction'
} | Select-Object -First 1
$null = $action.Invoke($null,@($render)).GetAwaiter().GetResult()
$stdout = [Console]::OpenStandardOutput()
$count = [BitConverter]::GetBytes([uint32]$pdf.PageCount)
$stdout.Write($count,0,4)
$buffer.Position = 0
$buffer.CopyTo($stdout)
$stdout.Flush()
$page.Dispose()
"""


def pdf_page(data, page):
    if b'%PDF-' not in data[:1024]:
        raise Unavailable('文件不是可识别的 PDF。')
    exe = Path(os.environ['SystemRoot'])/'System32/WindowsPowerShell/v1.0/powershell.exe'
    output = subprocess.run([exe,'-NoProfile','-NonInteractive','-Command',PDF_SCRIPT],
                            input=data, env=dict(os.environ,ROAMDECK_PDF_INDEX=str(page-1)),
                            stdout=subprocess.PIPE,stderr=subprocess.DEVNULL,timeout=14,
                            creationflags=subprocess.CREATE_NO_WINDOW,check=True).stdout
    count, png = int.from_bytes(output[:4],'little'),output[4:]
    check(1 <= page <= count and png.startswith(b'\x89PNG\r\n\x1a\n'))
    return {'kind':'pdf','pages':count,'image':png}


class RestrictedDocument(Unavailable):
    pass


def check_linked(path, root=None):
    # Check the original path and each component, not only the resolved destination.
    if '..' in path.parts or (root is not None and root not in path.parents):
        raise RestrictedDocument
    for part in reversed((path, *path.parents)):
        if root is not None and part != root and root not in part.parents:
            continue
        info = part.lstat()
        flags = getattr(info, 'st_file_attributes', 0)
        if (stat.S_ISLNK(info.st_mode) or flags & stat.FILE_ATTRIBUTE_REPARSE_POINT
                or (part.parent != part and flags & (stat.FILE_ATTRIBUTE_HIDDEN | stat.FILE_ATTRIBUTE_SYSTEM))):
            raise RestrictedDocument
    if path.resolve(strict=True) != path:
        raise RestrictedDocument
    info = path.lstat()
    if not stat.S_ISREG(info.st_mode) or info.st_nlink != 1:
        raise RestrictedDocument
    return info


def read_file(path, limit, *, linked=False, root=None, expected=None):
    original = check_linked(path,root) if linked or root is not None else None
    with path.open('rb') as source:
        opened = os.fstat(source.fileno())
        if ((original and (not os.path.samestat(original,opened) or opened.st_nlink != 1))
                or (expected and file_id(opened) != expected)):
            raise RestrictedDocument
        check(opened.st_size <= limit)
        data = source.read(limit+1)
    check(len(data) <= limit)
    return data


def file_id(info):
    return info.st_dev,info.st_ino,info.st_size,info.st_mtime_ns


@lru_cache(maxsize=4)
def indexed_report(path, identity, allow_files, project_root=None):
    # A report can contain hundreds of large embedded images. Cache only the
    # bounded structure and offsets. The caller checks access on every request.
    data = read_file(path,64*1024*1024,root=path.parent,expected=identity)
    if file_id(path.stat()) != identity:
        raise RestrictedDocument
    version = hashlib.sha256(data).hexdigest()[:16]
    data, media = media_index(data,version)
    if (len(data)>10*1024*1024 or data.count(b'<')>160000
            or (b'<' not in data and len(data)>2*1024*1024)):
        raise Unavailable('报告正文超过手机预览上限，建议拆成几页后再打开。')
    text = read_text(data)
    folder = path.parent.relative_to(project_root) if project_root else Path()
    report = Report(text,allow_files,version,media,folder,project_root is not None)
    report.root = project_root or path.parent
    if project_root:
        report.dynamic = hashlib.sha256(repr((path,identity,version,folder)).encode()).hexdigest()[:16]
    return report


def html_report(path, allow_files, root=None, linked=False, project_root=None):
    info = check_linked(path,root if linked else root or path.parent)
    return indexed_report(path,file_id(info),allow_files,project_root)


def report_bundle(path, report, local, *, refresh):
    # Local text dependencies are read only for the layout, never for chat sync.
    # Re-check the original HTML and its directory on every asset request.
    root = report.root

    def inspect(relative, text):
        file = root / relative
        info = check_linked(file,root)
        identity = file_id(info)
        if text:
            return read_file(file,4*1024*1024,root=root,expected=identity), identity
        return info.st_size, identity

    bundle = getattr(report,'bundle',None)
    if bundle and not refresh and bundle.local==local:
        for dependency,identity in bundle.dependencies.items():
            if file_id(check_linked(root/dependency,root))!=identity:
                raise RestrictedDocument
        return bundle
    bundle = Bundle(report,local,inspect)
    report.bundle = bundle
    return bundle


def embedded_bytes(path, embedded, root, limit):
    info = check_linked(path,root)
    check(embedded.length<=((limit+2)//3)*4+1024*1024)
    with path.open('rb') as source:
        if not os.path.samestat(info,os.fstat(source.fileno())):
            raise RestrictedDocument
        source.seek(embedded.offset)
        encoded = source.read(embedded.length)
    if hashlib.sha256(encoded).digest() != embedded.digest:
        raise RestrictedDocument
    data = encoded if embedded.raw else base64.b64decode(encoded.replace(b'\r',b'').replace(b'\n',b''),validate=True)
    check(len(data)<=limit)
    return data


def asset_signature(ext, data):
    if ext in MIMES:
        return signature(ext,data)
    if ext=='.svg':
        head = data[:8192].removeprefix(b'\xef\xbb\xbf').lstrip()
        if head.startswith(b'<?xml'):
            head = head.partition(b'?>')[2].lstrip()
        while head.startswith(b'<!--'):
            head = head.partition(b'-->')[2].lstrip()
        return bool(re.match(rb'<svg[\s/>]',head,re.I))
    if ext in ('.mp4','.m4a','.m4v','.mov'):
        return len(data)>=16 and data[4:8]==b'ftyp'
    if ext=='.wav':
        return data[:4] in (b'RIFF',b'RF64') and data[8:12]==b'WAVE'
    if ext in ('.ogg','.oga','.opus','.ogv'):
        return data.startswith(b'OggS')
    if ext=='.flac':
        return data.startswith(b'fLaC')
    if ext=='.aac':
        return data.startswith((b'ID3',b'ADIF')) or len(data)>=4 and data[0]==255 and data[1]&0xf6==0xf0
    if ext=='.weba':
        ext='.webm'
    if ext=='.avif':
        return data[4:8]==b'ftyp' and data[8:12] in (b'avif',b'avis')
    if ext=='.mp3':
        return data.startswith(b'ID3') or len(data)>=4 and data[0]==255 and data[1]&0xe0==0xe0
    return data.startswith({'.woff':b'wOFF','.woff2':b'wOF2','.ttf':(b'\x00\x01\x00\x00',b'true'),
                            '.otf':b'OTTO','.webm':b'\x1a\x45\xdf\xa3'}.get(ext,()))


def dynamic_asset(report, version, url):
    # The browser may only name media relative to this authorized attachment.
    if not report.project or version!=report.dynamic:
        raise RestrictedDocument
    ref = relative_path(url,report.folder,project=True)
    if not ref or ref.suffix.lower() not in ASSET_TYPES:
        raise RestrictedDocument
    data = read_file(report.root/ref,32*1024*1024,root=report.root)
    ext = ref.suffix.lower()
    if not asset_signature(ext,data):
        raise RestrictedDocument
    return {'kind':'asset','data':data,'mime':ASSET_TYPES[ext]}


def report_asset(path, report, bundle, key):
    # The HTTP endpoint always serves bytes as octet-stream. Only the opaque
    # frame turns them into typed blob URLs. Never serve scripts/SVG as same-origin pages.
    i = next((i for i,item in enumerate(bundle.files) if item['key']==key),None)
    if i is None:
        raise RestrictedDocument
    ref = bundle.paths[i]
    limit = 32*1024*1024
    if isinstance(ref,Embedded):
        data = embedded_bytes(path,ref,path.parent,limit)
    else:
        if not bundle.local or ref.suffix.lower() not in ASSET_TYPES:
            raise RestrictedDocument
        data = read_file(report.root/ref,limit,root=report.root,expected=bundle.identities[ref])
    ext = ref.suffix.lower()
    if ext in ASSET_TYPES and not asset_signature(ext,data):
        raise RestrictedDocument
    return {'kind':'asset','data':data}


def read_media(path, embedded, root, video):
    ext = (embedded or path).suffix.lower()
    if ext not in MEDIA or video != (ext=='.mp4'):
        raise RestrictedDocument
    limit = 32*1024*1024
    if embedded:
        data = embedded_bytes(path,embedded,root,limit)
    else:
        data = read_file(path,limit,root=root)
    if not (data[4:8]==b'ftyp' and len(data)>=16 if video else signature(ext,data)):
        raise RestrictedDocument
    return {'kind':'video' if video else 'image','mime':MEDIA[ext],'image':data}


def preview(path, page=1, sheet=1, *, linked=False, resources=(), image=False, video=False,
            allow_files=False, layout=False, asset=None, project_root=None, dynamic=None):
    if not isinstance(path,Path) or path.suffix.lower() not in DOCUMENTS:
        raise Unavailable('此附件暂不支持预览。')
    if not (1 <= page <= 100000 and 1 <= sheet <= 2048):
        raise Unavailable('请选择有效页码或工作表。')
    if not SLOTS.acquire(timeout=2 if resources or asset or dynamic else 0):
        raise Unavailable('电脑正在处理其他预览，请稍后重试。')
    try:
        # Only an ordinary assistant report inside its own workspace gets a
        # wider media root. Visualizations, .work and linked reports stay local.
        if not (allow_files and not linked and project_root and path.suffix.lower() in ('.htm','.html')
                and project_root.is_absolute() and project_root not in (Path.home(),*Path.home().parents)
                and project_root!=project_root.parent
                and project_root in path.parents and not any(
                    p.startswith('.') or protected_part(p) for p in path.relative_to(project_root).parts)):
            project_root = None
        if dynamic and (not project_root or resources or asset or layout or image or video):
            raise RestrictedDocument
        root = project_root or (path.parent if resources else None)
        if resources and (linked or not allow_files or len(resources)>4):
            raise RestrictedDocument
        embedded = None
        for key in resources:
            if embedded or path.suffix.lower() not in ('.htm','.html'):
                raise RestrictedDocument
            report = html_report(path,True,root,project_root=project_root)
            project_root = None
            relative = next((p for p,i in report.paths.items() if report.view['resources'][i]['key']==key),None)
            if relative is None:
                raise RestrictedDocument
            if isinstance(relative,Embedded):
                embedded = relative
            else:
                path = report.root / relative
        if image or video:
            if not resources or (image and video):
                raise RestrictedDocument
            return read_media(path,embedded,root,video)
        ext = path.suffix.lower()
        if embedded or ext not in DOCUMENTS:
            raise RestrictedDocument
        if (layout or asset or dynamic) and (ext not in ('.html','.htm') or not allow_files or page!=1 or sheet!=1):
            raise RestrictedDocument
        if ext in ('.html','.htm'):
            check(page == 1)
            report = html_report(path,allow_files and not linked and len(resources)<4,root,linked,project_root)
            if dynamic:
                return dynamic_asset(report,*dynamic)
            result = report.view.copy()
            if layout or asset:
                bundle = report_bundle(path,report,not linked,refresh=layout)
                if asset:
                    return report_asset(path,report,bundle,asset)
                result.pop('layout',None)
                result['display'] = bundle.view
                if report.project:
                    result['display'] = dict(bundle.view,dynamic=report.dynamic)
            return result
        limit = (32 if ext == '.pdf' else 16 if ext in OFFICE else 2)*1024*1024
        data = read_file(path,limit,linked=linked,root=root)
        if ext == '.pdf':
            return pdf_page(data,page)
        if ext in OFFICE:
            return office(data,ext,page,sheet)
        text = read_text(data)
        if ext in ('.csv','.tsv'):
            rows = []
            for row in csv.reader(io.StringIO(text),delimiter='\t' if ext == '.tsv' else ','):
                check(len(row) <= 256 and len(rows) < 8000)
                rows.append(row)
            return table(rows,page)
        batch, count = segment(text,page,32000)
        kind = 'markdown' if ext in ('.md','.markdown') else 'text'
        return {'kind':kind,'text':batch,'pages':count}
    except Unavailable:
        raise
    except FileNotFoundError:
        raise Unavailable('电脑上找不到原文件，可能已移动或删除。') from None
    except PermissionError:
        raise Unavailable('电脑无法读取该文件，请检查权限或文件占用。') from None
    except (OSError, ValueError, TypeError, KeyError, IndexError, OverflowError, RuntimeError,
            ET.ParseError, BadZipFile, csv.Error, subprocess.SubprocessError):
        raise Unavailable('暂时无法预览，文件可能已加密、损坏或版本不受支持。') from None
    finally:
        SLOTS.release()
