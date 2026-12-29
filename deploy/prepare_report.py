"""Prepare local, preview-only copies for an assistant's existing HTML links.

Run on the desktop. No listener, browser-supplied paths or original file writes.
Plain reports should be self-contained. The optional timeline adapter converts
media in the explicitly selected local roots, without evaluating the source JS.
"""
import argparse
import base64
import hashlib
import json
import os
from pathlib import Path
import re
import subprocess
import sys
import tempfile
from urllib.parse import unquote

sys.path.insert(0,str(Path(__file__).resolve().parents[1]))
from chat import mobile_preview_path
from preview import asset_signature, check_linked, read_file
from reports import protected_part

MIB = 1024**2


def local(path):
    path = Path(path)
    if not path.is_absolute() or path.drive.startswith('\\') or '..' in path.parts:
        raise ValueError('请选择本机的绝对路径')
    if path.resolve(strict=True)!=path or any(p.startswith('.') or protected_part(p) for p in path.parts[1:]):
        raise ValueError('不支持隐藏、敏感或重定向路径')
    return path


def publish(path, data):
    with tempfile.NamedTemporaryFile(dir=path.parent,delete=False) as f:
        tmp = Path(f.name)
        f.write(data)
    try:
        tmp.replace(path)
    finally:
        tmp.unlink(missing_ok=True)


class Preview:
    def __init__(self, home, thread):
        self.home = home
        self.thread = thread.removeprefix('codex://threads/').rstrip('/').lower()
        self.folder = self.path(Path('index.html')).parent
        if self.folder.resolve()!=self.folder:
            raise ValueError('预览目录包含重定向')
        self.folder.mkdir(parents=True,exist_ok=True)

    def path(self, original):
        return mobile_preview_path(self.home,self.thread,original)

    def prepare(self, source, *, alias=None, images=(), ffmpeg=None, media_roots=()):
        source = local(source)
        if source.suffix.lower() not in ('.html','.htm'):
            raise ValueError('请选择 HTML 报告')
        data = read_file(source,64*MIB,linked=True)
        if alias:
            alias = local(alias)
            redirect = unquote(read_file(alias,64*1024,linked=True).decode('utf-8-sig'))
            if alias.suffix.lower() not in ('.htm','.html') or unquote(source.as_uri()) not in redirect:
                raise ValueError('跳转页没有指向这份报告')
        if ffmpeg:
            roots = [source.parent,*(local(x) for x in media_roots)]
            if any(not p.is_dir() or p in (p.parent,Path.home()) for p in roots):
                raise ValueError('请选择具体的媒体文件夹')
            data = self.timeline(data.decode('utf-8-sig'),local(ffmpeg),roots).encode('utf-8')
        for image in images:
            image = local(image)
            if source.parent not in image.parents or image.suffix.lower() not in ('.png','.jpg','.jpeg','.webp'):
                raise ValueError('请选择报告目录内的图片')
            picture = read_file(image,32*MIB,linked=True)
            if not asset_signature(image.suffix.lower(),picture):
                raise ValueError('图片格式无效')
            publish(self.path(image),picture)
        publish(self.path(source),data)
        if alias:
            publish(self.path(alias),data)

    def encode(self, src, ffmpeg):
        video = src.suffix.lower()=='.mp4'
        target = self.path(src).with_suffix('.mp4' if video else '.ogg')
        if target.is_file() and check_linked(target,self.folder).st_mtime_ns>=src.stat().st_mtime_ns:
            return target.name
        options = (['-map','0:v:0','-map','0:a:0?','-vf',r'scale=-2:min(720\,ih)','-pix_fmt','yuv420p',
                    '-c:v','libx264','-preset','veryfast','-threads','3','-crf','23','-maxrate','1750k',
                    '-bufsize','2950k','-g','60','-c:a','aac','-b:a','144k','-movflags','+faststart']
                   if video else ['-vn','-map','0:a:0','-c:a','libopus','-vbr','on','-b:a','128k',
                                  '-ac','2','-ar','48000'])
        with tempfile.TemporaryDirectory(dir=self.folder) as temp:
            tmp = Path(temp)/target.name
            subprocess.run([str(ffmpeg),'-v','error','-nostdin','-n','-protocol_whitelist','file',
                            '-f', {'.mp4':'mov','.wav':'wav','.flac':'flac'}[src.suffix.lower()],
                            '-i',str(src),'-map_metadata','-1','-map_chapters','-1','-sn','-dn',
                            *options,str(tmp)],check=True,timeout=900)
            with tmp.open('rb') as f:
                if tmp.stat().st_size>32*MIB or not asset_signature(target.suffix,f.read(64)):
                    raise ValueError('单项预览超过 32 MiB 或格式错误')
            # A file moved out of a private Windows temp directory keeps its
            # restrictive ACL. Create the final file in the preview directory.
            publish(target,tmp.read_bytes())
        return target.name

    def timeline(self, text, ffmpeg, roots):
        # This adapter is for the offline AE timeline format with R.ops,
        # per-layer banks and a JSON audio payload wrapped in acceptAudio().
        def media(value, allowed):
            path = Path(value)
            if (not path.is_absolute() or path.suffix.lower() not in allowed or
                    not any(p in path.parents for p in roots)):
                raise ValueError('素材超出所选的媒体文件夹')
            check_linked(local(path))
            return path

        marker = 'const R='
        loader = ("script=document.createElement('script');script.src=path(d.aud);"
                  "script.onerror=()=>fallback(token);document.body.append(script);")
        if any(text.count(token)!=1 for token in (marker,loader,'bytes(data[m]).buffer','path=f=>')):
            raise ValueError('无法识别此版本的音效时间轴')
        head, _, rest = text.partition(marker)
        data, end = json.JSONDecoder().raw_decode(rest)
        for scene in data['ops']:
            script = read_file(media(scene['aud'],{'.js'}),64*MIB,linked=True).decode('utf-8-sig').strip()
            call = 'window.acceptAudio('+json.dumps(scene['id'],ensure_ascii=False)+','
            if not script.startswith(call) or not script.endswith(');'):
                raise ValueError('音轨数据格式错误')
            scene['aud'] = {}
            for name, value in json.loads(script[len(call):-2]).items():
                audio = base64.b64decode(value,validate=True)
                if len(audio)>32*MIB or not asset_signature('.ogg',audio):
                    raise ValueError('对比音轨格式错误')
                filename = hashlib.sha256(audio).hexdigest()+'.ogg'
                publish(self.folder/filename,audio)
                scene['aud'][name] = filename
            film = scene['files']['mp4']
            film['path'] = self.encode(media(film['path'],{'.mp4'}),ffmpeg)
            scene['bankLabels'] = {k:Path(v).name for k,v in scene['banks'].items()}
            scene['banks'] = {k:self.encode(media(v,{'.wav','.flac'}),ffmpeg) for k,v in scene['banks'].items()}

        def strip_paths(obj):
            if isinstance(obj,dict):
                return {k:strip_paths(v) for k,v in obj.items()}
            if isinstance(obj,list):
                return [strip_paths(v) for v in obj]
            return Path(obj).name if isinstance(obj,str) and re.match(r'^[a-zA-Z]:[\\/]',obj) else obj

        head = re.sub(r",url\('file:///[^']+'\) format\('opentype'\)",'',head)
        head = re.sub(r'<code>[a-zA-Z]:[/\\][^<]{1,1024}</code>','<code>电脑项目目录</code>',head)
        head = head.replace('</head>','<style>.links,#csv,#evidence a{display:none!important}</style></head>')
        tail = re.sub(r' path=f=>[^\r\n]*?, bytes=s=>',' path=f=>f, bytes=s=>',rest[end:],count=1)
        tail = tail.replace(loader,'window.acceptAudio(d.id,d.aud);')
        tail = tail.replace('bytes(data[m]).buffer','await window.roamDeckAudio(data[m])')
        tail = re.sub(r"d\.banks\[(e\.(?:direct|pair))\]\.split\('/'\)\.pop\(\)",r'd.bankLabels[\1]',tail)
        tail = tail.replace('请把网页放回 Media 与 Export 所在目录。','请检查连接后重开报告。')
        tail = tail.replace('请将此网页留在项目目录，并保留 Export 文件夹。','请检查连接后重开报告。')
        body = json.dumps(strip_paths(data),ensure_ascii=False,separators=(',',':')).replace('<',r'\u003c')
        return head+marker+body+tail


if __name__=='__main__':
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--thread',required=True,help='会话编号或 codex://threads/ 链接')
    parser.add_argument('--report',required=True,type=Path,help='助手已引用的本机 HTML 绝对路径')
    parser.add_argument('--alias',type=Path,help='同一份报告的本机 HTML 跳转页')
    parser.add_argument('--image',action='append',type=Path,default=[],help='回复中另外链接的时间轴图等图片')
    parser.add_argument('--ffmpeg',type=Path,help='转换离线音效时间轴时指定本机 FFmpeg 的路径')
    parser.add_argument('--media-root',action='append',type=Path,default=[],help='额外允许的本机媒体目录，可重复')
    args = parser.parse_args()
    preview = Preview(Path(os.environ.get('CODEX_HOME',Path.home()/'.codex')),args.thread)
    preview.prepare(args.report,alias=args.alias,images=args.image,ffmpeg=args.ffmpeg,media_roots=args.media_root)
    print('手机预览已准备好，请在原会话打开报告。')
