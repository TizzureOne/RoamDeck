"""Read static HTML as structured report content. No executable markup or paths on the wire."""
import hashlib
from html.parser import HTMLParser
from pathlib import Path
import re
from typing import NamedTuple
from urllib.parse import unquote

from phone_files import MIMES


PRIVATE_NAME = re.compile(r'password|passwd|credentials?|secrets?|tokens?|private[ _-]?key|api[ _-]?key|id_(?:rsa|ed25519)|密码|口令|凭据|密钥|私钥', re.I)
REPORT_ANCHOR = re.compile(r'[\w.:-]{1,160}')
DOCUMENTS = {'.htm','.html','.md','.markdown','.csv','.json'}


def protected_part(name):
    return PRIVATE_NAME.search(name) or re.search(
        r'(^|[ ._-])(auth|session[s]?|cookie[s]?|config|settings|keyring|system|账户|账号|配置)([ ._-]|$)',name,re.I)


def relative_path(url, folder=Path(), *, project=False):
    """Resolve URL components against a root-relative folder, never the OS cwd."""
    if not isinstance(url,str) or not url or len(url)>2048 or folder.anchor or '..' in folder.parts:
        return None
    raw = url.partition('#')[0].partition('?')[0]
    if re.search(r'%(?:2e|2f|5c)',raw,re.I):
        return None
    try:
        name = unquote(raw,errors='strict')
    except UnicodeDecodeError:
        return None
    if (not name or len(name)>512 or name.startswith('/') or name.endswith(('/','/.','/..'))
            or re.search(r'[%:\\?#*"<>\x00-\x1f|]',name)):
        return None
    parts = list(folder.parts)
    for part in name.split('/'):
        if part in ('','.'):
            continue
        if part=='..':
            if not project or not parts:
                return None
            parts.pop()
            continue
        if (part.startswith(('.',' ')) or part.endswith((' ','.')) or protected_part(part)
                or re.fullmatch(r'(?:aux|con|prn|nul|(?:com|lpt)[0-9¹²³])(?:\..*)?',part,re.I)
                or re.search(r'~[0-9]+(?:\.|$)',part)):
            return None
        parts.append(part)
    return Path(*parts) if parts else None


KEY = re.compile(r'[0-9a-f]{16}\.[0-9]{1,4}')
TAGS = set('main article header footer section nav div p h1 h2 h3 h4 h5 h6 strong b em i u small mark '
           'span ul ol li code pre blockquote figure figcaption a img table thead tbody tfoot caption '
           'tr th td hr br details summary aside label video'.split())
SKIP = {'script','style','title','template','iframe','object','dialog','textarea','noscript'}
MEDIA = {**MIMES, '.mp4':'video/mp4'}
# The reading view and the isolated document share offsets, never an in-memory
# copy of a report's base64 payloads. The latter also indexes fonts and data.
FONT_TYPES = {'.woff':'font/woff', '.woff2':'font/woff2', '.otf':'font/otf', '.ttf':'font/ttf'}
ASSET_TYPES = {**MEDIA, **FONT_TYPES, '.svg':'image/svg+xml', '.avif':'image/avif',
               '.mp3':'audio/mpeg', '.ogg':'audio/ogg', '.webm':'video/webm'}
EMBEDDED_TYPES = {**ASSET_TYPES, '.bin':'application/octet-stream', '.json':'application/json',
                  '.js':'text/javascript', '.css':'text/css'}
SUFFIXES = {mime:ext for ext,mime in EMBEDDED_TYPES.items()}
SUFFIXES.update({'application/font-woff':'.woff','application/font-woff2':'.woff2',
                 'application/x-font-woff':'.woff','application/x-font-woff2':'.woff2',
                 'application/font-sfnt':'.ttf','application/x-font-ttf':'.ttf',
                 'application/x-font-opentype':'.otf','application/javascript':'.js',
                 'application/font-ttf':'.ttf','application/font-otf':'.otf','image/jpg':'.jpg'})
INLINE = re.compile(rb'data:([a-z0-9.+_-]+/[a-z0-9.+_-]+)(?:;charset=[\w.-]+)?;base64,([a-zA-Z0-9+/=\r\n]+)',re.I)
JSON_SCRIPT = re.compile(rb"""<script\b[^>]{0,2048}\btype\s*=\s*["']application/json["'][^>]{0,2048}>""",re.I)
MAX_ASSETS = 1024


class Embedded(NamedTuple):
    suffix: str
    offset: int
    length: int
    digest: bytes
    raw: bool = False


def media_index(data, version):
    """Replace media with private references before parsing. Keep byte ranges, never the payload."""
    media = {}

    def replace(match):
        if len(media) >= MAX_ASSETS:
            return b''
        token = f'embedded:{version}.{len(media)}'
        start,end = match.span(2)
        start,end = start+offset,end+offset
        suffix = SUFFIXES.get(match[1].decode().lower(),'.bin')
        media[token] = Embedded(suffix,start,end-start,hashlib.sha256(memoryview(data)[start:end]).digest())
        return token.encode()

    # Some generators put an entire animation in JSON as bare base64 strings.
    # Index the raw JSON block separately, preserving offsets into the original.
    parts = []
    offset = 0
    for tag in JSON_SCRIPT.finditer(data):
        start = tag.end()
        if start<=offset or len(data)-start<1024*1024:
            continue
        end = data.find(b'<',start)
        if end-start<1024*1024 or data[end:end+8].lower()!=b'</script' or len(media)>=MAX_ASSETS:
            continue
        parts.append(INLINE.sub(replace,data[offset:start]))
        token = f'embedded:{version}.{len(media)}'
        media[token] = Embedded('.json',start,end-start,hashlib.sha256(memoryview(data)[start:end]).digest(),True)
        parts.append(token.encode())
        offset = end
    parts.append(INLINE.sub(replace,data[offset:]))
    return b''.join(parts), media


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


# Layout uses only display attributes and the existing report resource indices.
# Never include original links, form fields, scripts or inline media in this tree.
LAYOUT_TAGS = (TAGS - {'video'}) | set(('input button sub sup s del ins dl dt dd time colgroup col kbd samp address abbr q '
              'svg g rect path circle ellipse line polyline polygon text tspan defs lineargradient radialgradient stop clippath').split())
LAYOUT_ATTRS = set(('id class title lang dir alt width height hidden aria-label role colspan rowspan scope for open style '
              'viewbox preserveaspectratio x y x1 y1 x2 y2 dx dy d points cx cy r rx ry fill fill-rule fill-opacity '
              'stroke stroke-width stroke-dasharray stroke-linecap stroke-linejoin stroke-opacity transform opacity offset '
              'stop-color stop-opacity text-anchor font-size font-family font-weight gradientunits gradienttransform clip-path').split())
CASED = {s.lower():s for s in ('viewBox','preserveAspectRatio','linearGradient','radialGradient','gradientUnits',
                              'gradientTransform','clipPath')}


def display_css(value):
    value = re.sub(r'/\*.*?\*/|@import[^;]*;|@font-face\s*\{[^{}]*\}', '',value,flags=re.I|re.S)
    return re.sub(r'url\s*\((?!\s*#[\w-]+\s*\))[^)]*\)','none',value,flags=re.I)


class ReportLayout(HTMLParser):
    def __init__(self, text, images):
        super().__init__()
        self.images = images
        self.nodes = []
        self.stack = [('',{},self.nodes)]
        self.css = []
        self.skip = None
        self.feed(text)
        self.close()

    def handle_starttag(self, tag, attrs):
        if self.skip:
            return
        if tag in SKIP or tag in ('form','video','canvas','audio'):
            self.skip = tag
            return
        if tag not in LAYOUT_TAGS:
            return
        raw = {k:v or '' for k,v in attrs}
        safe = {}
        for k,v in raw.items():
            if k=='d' and (tag!='path' or not re.fullmatch(r'[Mm][MmLlHhVvCcSsQqTtAaZzEe0-9.,+\s-]{0,8191}',v)):
                continue
            if k in LAYOUT_ATTRS and len(v)<=8192:
                safe[CASED.get(k,k)] = display_css(v) if k in ('style','fill','stroke','clip-path') else v
        if tag=='input':
            if raw.get('type') not in ('radio','checkbox'):
                return
            safe.update(type=raw['type'],name=raw.get('name','')[:120],checked='checked' in raw)
        if tag=='a' and re.fullmatch(r'#[\w.:-]{0,160}',raw.get('href','')):
            safe['href'] = raw['href']
        if tag=='img' and raw.get('src') in self.images:
            safe['ref'] = self.images[raw['src']]
        if len(self.stack)>64:
            raise ValueError
        part = [CASED.get(tag,tag),safe,[]]
        self.stack[-1][2].append(part)
        if tag not in ('br','hr','img','input','col'):
            self.stack.append(part)

    def handle_endtag(self, tag):
        if self.skip:
            if self.skip==tag:
                self.skip = None
            return
        for i in range(len(self.stack)-1,0,-1):
            if self.stack[i][0].lower()==tag:
                del self.stack[i:]
                break

    def handle_data(self, data):
        if self.skip=='style':
            css = display_css(data)
            if '{' in css and '}' in css:
                self.css.append(css)
        elif not self.skip and (len(self.stack)>1 or data.strip()):
            self.stack[-1][2].append(data)


class Report(HTMLParser):
    def __init__(self, text, allow_files, version, media, folder=Path(), project=False):
        self.folder = folder
        self.project = project
        super().__init__()
        self.version = version
        self.media = media
        self.text = text
        self.paths = {}
        self.view = {'kind':'html','pages':1,'children':[],'resources':[]}
        self.allow_files = allow_files
        self.stack = [self.view]
        self.skip = None
        self.overlay = None
        self.groups = []
        self.choices = {}
        self.images = {}
        self.layout_images = {}
        self.button = False
        self.slider = False
        self.feed(text)
        self.close()
        if len(text)<=2*1024*1024 and text.count("<")<=30000 and allow_files and not self.view.get('comparison') and re.search(r'<(?:style|svg)\b',text,re.I):
            try:
                layout = ReportLayout(text,self.layout_images)
                if layout.nodes and (layout.css or '<svg' in text):
                    self.view['layout'] = {'css':'\n'.join(layout.css),'nodes':layout.nodes}
            except ValueError:
                pass  # Malformed styling must not break the existing reading view.
        del self.layout_images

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
        if url in self.media:
            if self.allow_files and self.media[url].suffix in MEDIA:
                self.add_resource(item,self.media[url])
            return
        raw, _, anchor = url.partition('#')
        anchor = unquote(anchor)
        if REPORT_ANCHOR.fullmatch(anchor) and (not raw or self.allow_files):
            item['jump'] = anchor
        if not raw or not self.allow_files:
            return
        path = relative_path(raw,self.folder,project=self.project)
        if path and self.folder not in path.parents and path.suffix.lower() not in MEDIA:
            return
        if path is None:
            return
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
        # Flatten excessive nesting in the reading view. The original report
        # stays intact in the opaque frame, even for deeply grouped charts.
        if len(self.stack)>64:
            return
        item = {'tag':tag,'children':[]}
        if REPORT_ANCHOR.fullmatch(a.get('id','')):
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
            if 'ref' in item:
                self.layout_images[a['src']] = item['ref']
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
