"""Read static HTML as structured report content. No executable markup or paths on the wire."""
import hashlib
from html.parser import HTMLParser
from pathlib import Path
import re
from typing import NamedTuple
from urllib.parse import unquote

from phone_files import MIMES


PRIVATE_NAME = re.compile(r'password|passwd|credentials?|secrets?|tokens?|private[ _-]?key|api[ _-]?key|id_(?:rsa|ed25519)|密码|口令|凭据|密钥|私钥', re.I)
DOCUMENTS = {'.htm','.html','.md','.markdown','.csv','.json'}
KEY = re.compile(r'[0-9a-f]{16}\.[0-9]{1,4}')
TAGS = set('main article header footer section nav div p h1 h2 h3 h4 h5 h6 strong b em i u small mark '
           'span ul ol li code pre blockquote figure figcaption a img table thead tbody tfoot caption '
           'tr th td hr br details summary aside label video'.split())
SKIP = {'script','style','title','template','iframe','object','dialog','textarea','noscript'}
MEDIA = {**MIMES, '.mp4':'video/mp4'}
INLINE = re.compile(rb'data:(image/(?:jpeg|png|webp|gif)|video/mp4);base64,([a-zA-Z0-9+/=\r\n]+)',re.I)


class Embedded(NamedTuple):
    suffix: str
    offset: int
    length: int
    digest: bytes


def media_index(data, version):
    """Replace media with private references before parsing. Keep byte ranges, never the payload."""
    media = {}
    extensions = {mime:ext for ext,mime in MEDIA.items()}

    def replace(match):
        if len(media) >= 512:
            raise ValueError
        token = f'embedded:{version}.{len(media)}'
        start,end = match.span(2)
        media[token] = Embedded(extensions[match[1].decode().lower()],start,end-start,
                                hashlib.sha256(memoryview(data)[start:end]).digest())
        return token.encode()

    return INLINE.sub(replace,data), media


def view_options(script):
    """Read literal option pairs and simple nested pairs, without running JS."""
    pairs = {}
    loops = (r'for\s*\(\s*(?:const|let)\s+\[\s*(\w+)\s*,\s*\w+\s*\]\s*of\s*'
             r'\[([^\n;]{1,2048})\]\s*\)')
    for var, rows in re.findall(loops,script):
        pairs[var] = re.findall(r'''\[\s*["']([\w-]{1,40})["']\s*,\s*["']([^'"]{1,60})["']\s*\]''',rows)
    views = []
    for expr in re.findall(r'\bnew\s+Option\(([^()\n]{1,250})\)',script):
        single = re.fullmatch(r'''\s*['"]([^'"]{1,60})['"]\s*,\s*['"]([\w-]{1,40})['"]\s*''',expr)
        joined = re.fullmatch(r'''\s*\w+\s*\+\s*['"]([^'"]{0,20})['"]\s*\+\s*\w+\s*,\s*(\w+)\s*\+\s*['"]([_-])['"]\s*\+\s*(\w+)\s*''',expr)
        if single:
            views.append((single[2],single[1]))
        elif joined:
            for k,caption in pairs.get(joined[4],[]):
                for side,label in pairs.get(joined[2],[]):
                    views.append((side+joined[3]+k,label+joined[1]+caption))
        if len(views)>64:
            return []
    return views


class Report(HTMLParser):
    def __init__(self, text, allow_files, version, media):
        super().__init__()
        self.version = version
        self.media = media
        self.paths = {}
        self.view = {'kind':'html','pages':1,'children':[],'resources':[]}
        self.allow_files = allow_files
        self.stack = [self.view]
        self.skip = None
        self.overlay = None
        self.groups = []
        self.choices = {}
        self.images = {}
        self.button = False
        self.slider = False
        self.feed(text)
        self.close()

    def compare(self, script):
        # Limited gallery grammar: folder / option + separator + layer + separator + view.
        # Derive only explicitly declared combinations. Never list a folder or
        # accept a filename, expression or path fragment from the phone.
        source = re.search(r'''\.src\s*=\s*['"]([\w /-]{1,160}/)['"]\s*\+\s*(\w+)'''
                           r'''\s*\+\s*['"]([_-])['"]\s*\+\s*\w+\s*\+\s*['"]([_-])['"]'''
                           r'''\s*\+\s*\w+\.value\s*\+\s*['"](\.(?:png|jpe?g|webp))['"]''',script)
        if not source:
            return
        field = re.search(r'\b'+re.escape(source[2])+r'\s*=\s*\w+\.dataset\.(\w+)',script)
        sizes = self.choices.get('data-'+field[1],[]) if field else []
        layers = [(key,ident) for key,ident in re.findall(
            r'''\[\s*["']([\w-]{1,40})["']\s*,\s*["']([\w-]{1,80})["']\s*[,\]]''',script) if ident in self.images]
        views = view_options(script)
        if (len(layers)!=2 or not sizes or not views or len(sizes)*len(views)>240
                or len(self.paths)+2*len(sizes)*len(views)>512):
            return
        (first,parent),(second,other) = [self.images[ident] for _,ident in layers]
        if parent is not other or parent.get('tag')!='figure':
            return
        rows = []
        for size,_ in sizes:
            row = []
            for view,_ in views:
                pair = []
                for layer,_ in layers:
                    item = {'tag':'img'}
                    self.reference(item,source[1]+size+source[3]+layer+source[4]+view+source[5])
                    if 'ref' not in item:
                        return
                    pair.append(item['ref'])
                row.append(pair)
            rows.append(row)
        parent.update(tag='compare',children=[],pairs=rows,sizes=[s for s,_ in sizes],
                      active=next((i for i,(_,active) in enumerate(sizes) if active),0),
                      views=[name for _,name in views],labels=[first['alt'] or '之前',second['alt'] or '之后'])
        self.view['comparison'] = True
        self.slider = False

    def reference(self, item, url):
        if self.allow_files and url in self.media:
            self.add_resource(item,self.media[url])
            return
        raw, _, anchor = url.partition('#')
        anchor = unquote(anchor)
        if re.fullmatch(r'[\w.:-]{1,160}',anchor) and (not raw or self.allow_files):
            item['jump'] = anchor
        if not raw or not self.allow_files:
            return
        name = unquote(raw)
        if (len(name)>512 or name.startswith('/') or re.search(r'[:\\?#\x00-\x1f]',name)
                or any(p.startswith('.') or p.endswith((' ','.')) or PRIVATE_NAME.search(p)
                       for p in name.split('/') if p != '.')):
            return
        path = Path(name)
        ext = path.suffix.lower()
        if ext not in MEDIA and (item['tag']!='a' or ext not in DOCUMENTS):
            return
        if ext=='.json' and re.search(r'auth|config|settings|cookies?|sessions?|keyring|账户|账号|配置',path.stem,re.I):
            return
        self.add_resource(item,path)

    def add_resource(self, item, path):
        ext = path.suffix.lower()
        kind = 'image' if ext in MIMES else 'video' if ext=='.mp4' else 'document'
        if item['tag'] != 'a' and item['tag'] != ('img' if kind=='image' else kind):
            return
        if path not in self.paths:
            index = len(self.paths)
            if index >= 512:
                return
            key = self.version+'.'+str(index)
            self.paths[path] = index
            self.view['resources'].append({'key':key,'kind':kind,'format':ext[1:].upper()})
        item['ref'] = self.paths[path]

    def handle_starttag(self, tag, attrs):
        if self.skip:
            return
        if tag in SKIP:
            self.skip = tag
            if tag == 'script':
                self.view['interactive'] = True
            return
        a = {key:value or '' for key,value in attrs}
        children = self.stack[-1]['children']
        # A button often wraps a screenshot and its SVG annotations. Keep the
        # contents but never expose the original handlers or executable controls.
        if tag=='button':
            self.button = True
            for key,value in a.items():
                if key.startswith('data-') and re.fullmatch(r'[\w-]{1,40}',value):
                    self.choices.setdefault(key,[]).append((value,a.get('aria-pressed')=='true'))
            return
        if tag=='input':
            if a.get('type')=='range':
                self.slider = True
            if a.get('type')=='radio' and 'checked' in a:
                self.stack[-1]['selected'] = a.get('id','')
            return
        if tag=='source' and self.stack[-1].get('tag')=='video':
            if 'ref' not in self.stack[-1]:
                self.reference(self.stack[-1],a.get('src',''))
            return
        if tag == 'svg':
            # Keep simple annotation rings over a preceding screenshot, never raw SVG.
            photo = next((el for el in reversed(children) if el and not isinstance(el,str)),None)
            box = a.get('viewbox','')
            if photo and photo['tag']=='img' and re.fullmatch(r'0 0 [1-9]\d{0,4} [1-9]\d{0,4}',box):
                self.overlay = photo['overlay'] = {'box':box,'rings':[],'lines':[]}
                self.groups = []
            return
        if tag=='g' and self.overlay:
            self.groups.append(a.get('stroke',self.groups[-1] if self.groups else ''))
            return
        if self.overlay and tag in ('path','ellipse','circle'):
            color = a.get('stroke',self.groups[-1] if self.groups else '')
            if not re.fullmatch(r'#[0-9a-fA-F]{6}',color):
                return
            if tag=='path':
                d = a.get('d','')
                if re.fullmatch(r'[MmLlHhVvCcSsQqTtAaZz0-9., +\-]{1,1024}',d) and len(self.overlay['lines'])<50:
                    self.overlay['lines'].append([d,color])
                return
            coords = [a.get(k,'') for k in ('cx','cy','rx','ry')]
            if tag=='circle':
                coords[2:] = [a.get('r','')]*2
            if (all(re.fullmatch(r'\d{1,5}(?:\.\d{1,4})?',v) for v in coords)
                    and len(self.overlay['rings'])<50):
                rotate = re.fullmatch(r'rotate\((-?\d{1,3}) [\d.]+ [\d.]+\)',a.get('transform',''))
                self.overlay['rings'].append([*coords,color,int(rotate[1]) if rotate else 0])
            return
        if tag not in TAGS:
            return
        if len(self.stack)>64:
            raise ValueError
        item = {'tag':tag,'children':[]}
        if re.fullmatch(r'[\w.:-]{1,160}',a.get('id','')):
            item['anchor'] = a['id']
        if tag=='a':
            self.reference(item,a.get('href',''))
        elif tag=='label':
            item['for'] = a.get('for','')[:160]
        elif tag=='video':
            self.reference(item,a.get('src',''))
            poster = {'tag':'img'}
            self.reference(poster,a.get('poster',''))
            if 'ref' in poster:
                item['poster'] = poster['ref']
        elif tag=='img':
            item['alt'] = a.get('alt','')[:180]
            self.reference(item,a.get('src',''))
            if not a.get('src') and item.get('anchor'):
                self.images[item['anchor']] = item,self.stack[-1]
        elif tag in ('td','th'):
            for key in ('colspan','rowspan'):
                if re.fullmatch(r'[1-9]\d?',a.get(key,'')):
                    item[key] = int(a[key])
        children.append(item)
        if tag not in ('img','br','hr'):
            self.stack.append(item)

    def handle_endtag(self, tag):
        if self.skip:
            if tag==self.skip:
                self.skip = None
            return
        if tag=='button':
            self.button = False
        if tag=='svg':
            self.overlay = None
        if tag=='g' and self.groups:
            self.groups.pop()
        for i in range(len(self.stack)-1,0,-1):
            if self.stack[i]['tag']==tag:
                part = self.stack[i]
                if 'selected' in part:
                    selected = part.pop('selected')
                    nodes = [n for n in part['children'] if isinstance(n,dict)]
                    labels = [n for n in nodes if n['tag']=='label']
                    panes = nodes[len(labels):]
                    if (len(labels)==len(panes) and 1<len(panes)<=32 and labels==nodes[:len(labels)]
                            and all(n['tag'] in ('div','section','article') for n in panes)):
                        part.update(tag='tabs',children=panes,
                                    labels=[''.join(s for s in n['children'] if isinstance(s,str))[:100] for n in labels],
                                    active=next((j for j,n in enumerate(labels) if n['for']==selected),0))
                del self.stack[i:]
                break

    def handle_data(self, data):
        if (self.skip=='script' and self.slider and self.allow_files and len(self.images)==2
                and len(data)<=32768):
            self.compare(data)
        if not self.skip and not self.button and (data.strip() or self.stack[-1].get('tag') not in ('table','tbody','tr','thead')):
            self.stack[-1]['children'].append(data)
