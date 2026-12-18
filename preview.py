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

from phone_files import signature
from reports import Embedded, MEDIA, Report, media_index


TEXT = {'.txt','.md','.markdown','.log','.csv','.tsv','.json','.toml','.yaml','.yml',
        '.xml','.html','.htm','.css','.js','.ts','.py','.rs','.sql','.ps1','.ini','.rst'}
OFFICE = {'.docx','.pptx','.xlsx'}
DOCUMENTS = TEXT | OFFICE | {'.pdf'}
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
def indexed_report(path, identity, allow_files):
    # A report can contain hundreds of large embedded images. Cache only the
    # bounded structure and offsets. The caller checks access on every request.
    data = read_file(path,64*1024*1024,expected=identity)
    if file_id(path.stat()) != identity:
        raise RestrictedDocument
    version = hashlib.sha256(data).hexdigest()[:16]
    data, media = media_index(data,version)
    check(len(data)<=2*1024*1024)
    text = read_text(data)
    check(text.count('<') <= 30000)
    return Report(text,allow_files,version,media)


def html_report(path, allow_files, root=None, linked=False):
    info = check_linked(path,root) if linked or root is not None else path.stat()
    return indexed_report(path,file_id(info),allow_files)


def read_media(path, embedded, root, video):
    ext = (embedded or path).suffix.lower()
    if ext not in MEDIA or video != (ext=='.mp4'):
        raise RestrictedDocument
    limit = 32*1024*1024
    if embedded:
        info = check_linked(path,root)
        check(embedded.length<=((limit+2)//3)*4)
        with path.open('rb') as source:
            if not os.path.samestat(info,os.fstat(source.fileno())):
                raise RestrictedDocument
            source.seek(embedded.offset)
            encoded = source.read(embedded.length)
        if hashlib.sha256(encoded).digest() != embedded.digest:
            raise RestrictedDocument
        data = base64.b64decode(encoded.replace(b'\r',b'').replace(b'\n',b''),validate=True)
        check(len(data)<=limit)
    else:
        data = read_file(path,limit,root=root)
    if not (data[4:8]==b'ftyp' and len(data)>=16 if video else signature(ext,data)):
        raise RestrictedDocument
    return {'kind':'video' if video else 'image','mime':MEDIA[ext],'image':data}


def preview(path, page=1, sheet=1, *, linked=False, resources=(), image=False, video=False, allow_files=False):
    if not isinstance(path,Path) or path.suffix.lower() not in DOCUMENTS:
        raise Unavailable('此附件暂不支持预览。')
    if not (1 <= page <= 100000 and 1 <= sheet <= 2048):
        raise Unavailable('请选择有效页码或工作表。')
    if not SLOTS.acquire(timeout=2 if resources else 0):
        raise Unavailable('电脑正在处理其他预览，请稍后重试。')
    try:
        # Resolve every hop from the stored report. Browser input only selects
        # a versioned reference; it never names a file on the computer.
        root = path.parent if resources else None
        if resources and (linked or not allow_files or len(resources)>4):
            raise RestrictedDocument
        embedded = None
        for key in resources:
            if embedded or path.suffix.lower() not in ('.htm','.html'):
                raise RestrictedDocument
            report = html_report(path,True,root)
            relative = next((p for p,i in report.paths.items() if report.view['resources'][i]['key']==key),None)
            if relative is None:
                raise RestrictedDocument
            if isinstance(relative,Embedded):
                embedded = relative
            else:
                path = path.parent / relative
        if image or video:
            if not resources or (image and video):
                raise RestrictedDocument
            return read_media(path,embedded,root,video)
        ext = path.suffix.lower()
        if embedded or ext not in DOCUMENTS:
            raise RestrictedDocument
        if ext in ('.html','.htm'):
            check(page == 1)
            return html_report(path,allow_files and not linked and len(resources)<4,root,linked).view.copy()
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
