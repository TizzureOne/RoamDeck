"""Build the isolated report document from an authorized assistant attachment.

No caller-supplied filesystem paths. CSS and script text travel only on a layout
request. Images, fonts and other binary assets travel by a versioned index.
"""
from hashlib import sha256
from html import escape
from html.parser import HTMLParser
import re
from reports import ASSET_TYPES, EMBEDDED_TYPES, FONT_TYPES, MAX_ASSETS, Embedded, relative_path

IMAGES = {ext for ext,mime in ASSET_TYPES.items() if mime.startswith('image/')}
MEDIA = {ext for ext,mime in ASSET_TYPES.items() if mime.startswith(('video/', 'audio/'))}
CSS_URL = re.compile(r'''(?:/\*.*?\*/)|(?:@import\s+(["'])(.*?)\1)|(?:url\(\s*(["']?)([^)"']{1,2048})\3\s*\))''',re.I|re.S)
HIDDEN = {'base','iframe','frame','frameset','object','embed','applet','portal','fencedframe'}
URL_ATTRS = {'src','srcset','href','xlink:href','poster','action','formaction','background',
             'ping','archive','codebase','srcdoc','manifest','attributionsrc','nonce','integrity',
             'crossorigin','target','download','referrerpolicy'}
VOID = set('area base br col embed hr img input link meta param source track wbr'.split())


class Bundle(HTMLParser):
    def __init__(self, report, local, inspect):
        super().__init__(convert_charrefs=False)
        self.report = report
        self.inspect = inspect
        self.local = local
        self.prefix = 'rd-'+report.version+'-'
        self.version = sha256((self.prefix+str(local)).encode())
        self.binary = {}
        self.identities = {}
        self.code = {}
        self.sources = []
        self.paths = []
        self.files = []
        self.dependencies = {}
        self.missing = False
        self.total_text = 0
        self.chunks = []
        self.context = ''
        self.tokens = re.compile(r'embedded:'+report.version+r'\.\d{1,4}')
        self.feed(report.text)
        self.close()
        content = ''.join(self.chunks)
        key = self.version.hexdigest()[:16]
        for i,item in enumerate(self.files):
            item['key'] = key+'.'+str(i)
        self.view = {'prefix':self.prefix,'html':content,'assets':self.files,
                     'sources':self.sources,'partial':self.missing}
        del self.chunks, self.report, self.inspect

    def path(self, url, folder):
        if url in self.report.media:
            return self.report.media[url]
        folder = self.report.folder if folder is None else folder
        path = relative_path(url,folder,project=self.report.project)
        if path and self.report.folder not in path.parents and path.suffix.lower() not in ASSET_TYPES:
            return None
        if self.local:
            return path
        if path is not None:
            self.missing = True

    def asset(self, url, allowed, folder=None, *, lazy=False):
        ref = self.path(url,folder)
        if ref is None or ref.suffix.lower() not in allowed:
            return None
        # Repeated inline logos may also occur inside script templates.
        # Resolve them once, keeping the byte range of their first occurrence.
        identity_key = (ref.suffix,ref.digest) if isinstance(ref,Embedded) else ref
        if identity_key not in self.binary:
            if len(self.paths)>=MAX_ASSETS:
                self.missing = True
                return None
            if isinstance(ref,Embedded):
                size = ref.length if ref.raw else ref.length*3//4
            else:
                try:
                    size,identity = self.inspect(ref,False)
                    self.identities[ref] = identity
                    self.version.update(repr((ref.as_posix(),identity)).encode('utf-8'))
                except (OSError,ValueError,RuntimeError):
                    self.missing = True
                    return None
            if size>32*1024*1024+(2 if isinstance(ref,Embedded) else 0):
                self.missing = True
                return None
            self.binary[identity_key] = len(self.paths)
            self.paths.append(ref)
            self.files.append({'mime':EMBEDDED_TYPES[ref.suffix.lower()],'size':size,'lazy':lazy})
            if isinstance(ref,Embedded) and ref.raw:
                self.files[-1]['rawJSON'] = True
        i = self.binary[identity_key]
        if not lazy:
            self.files[i]['lazy'] = False
        return i

    def embedded(self, text):
        def token(match):
            i = self.asset(match[0],EMBEDDED_TYPES)
            return '' if i is None else self.prefix+'a'+str(i)
        return self.tokens.sub(token,text)

    def source(self, url, folder, css=False, depth=0):
        path = self.path(url,folder)
        if path is None or path.suffix.lower() not in ({'.css'} if css else {'.js','.mjs'}):
            return None
        if isinstance(path,Embedded):
            return self.embedded(url)
        if path in self.code:
            return self.code[path]
        if depth>4 or len(self.code)>=48 or self.total_text>=6*1024*1024:
            self.missing = True
            return None
        self.code[path] = None
        try:
            raw,identity = self.inspect(path,True)
            self.total_text += len(raw)
            if self.total_text>6*1024*1024:
                raise ValueError
            text = raw.decode('utf-8-sig')
            if '\0' in text:
                raise ValueError
        except (OSError,ValueError,RuntimeError):
            self.missing = True
            return None
        self.dependencies[path] = identity
        self.version.update(sha256(raw).digest())
        if css:
            text = self.css(text,path.parent,depth+1)
        name = self.prefix+'s'+str(len(self.sources))
        self.sources.append({'text':text,'mime':'text/css' if css else 'text/javascript'})
        self.code[path] = name
        return name

    def css(self, value, folder=None, depth=0):
        def resource(match):
            if match[0].startswith('/*'):
                return ''
            url = (match[2] or match[4] or '').strip()
            if url.startswith(('#','data:')):
                return match[0]
            if match[1] or url.partition('?')[0].lower().endswith('.css'):
                token = self.source(url,folder,True,depth)
            else:
                i = self.asset(url,IMAGES | FONT_TYPES.keys(),folder)
                token = self.prefix+'a'+str(i) if i is not None else None
            return ('@import ' if match[1] else '')+'url("'+(token or 'data:,')+'")'
        return CSS_URL.sub(resource,value)

    def handle_starttag(self, tag, attrs):
        self.start(tag,attrs,False)

    def handle_startendtag(self, tag, attrs):
        self.start(tag,attrs,True)

    def start(self, tag, attrs, closed):
        a = {k:v or '' for k,v in attrs}
        if tag in HIDDEN or tag=='meta' and a.get('name','').lower() not in ('viewport','color-scheme','theme-color'):
            return
        if tag=='input' and a.get('type','').lower() in ('file','password'):
            return
        # Preserve case-sensitive SVG names (viewBox, linearGradient, ...).
        raw = self.get_starttag_text()
        name = re.match(r'<\s*([^\s/>]+)',raw)[1]
        names = {key.lower():key for key in re.findall(r'\s([a-zA-Z_:][-.\w:]*)(?=\s*=)',raw)}
        keep = {}
        for k,v in a.items():
            if (k in URL_ATTRS or k.startswith('data-rd-') or not re.fullmatch(r'[-.\w:]+',k)):
                continue
            if k=='style':
                v = self.css(v)
            elif 'embedded:' in v:
                v = self.embedded(v)
            keep[names.get(k,k)] = v
        src = a.get('src','')
        href = a.get('href') or a.get('xlink:href','')
        if tag=='link':
            if 'stylesheet' not in a.get('rel','').lower().split():
                return
            token = self.source(href,None,True)
            if not token:
                return
            keep['href'] = token
        elif tag=='script':
            if a.get('type','').lower() in ('speculationrules','importmap'):
                self.context = 'ignored'
                return
            if 'src' in a:
                token = self.source(src,None)
                if not token:
                    self.context = 'ignored'
                    return
                keep['src'] = token
            self.context = 'script'
        elif tag=='style':
            self.context = 'style'
        elif tag in ('img','video','audio','source','image'):
            if tag=='image':
                src = href
            if not src and 'srcset' in a:
                words = a['srcset'].split()
                src = words[0].rstrip(',') if words else ''
            is_image = tag in ('img','image') or tag=='source' and 'srcset' in a
            if src.startswith('data:image/') and is_image:
                keep['href' if tag=='image' else 'src'] = src
            elif src:
                i = self.asset(src,IMAGES if is_image else MEDIA,lazy=tag in ('img','video','audio','source'))
                if i is not None:
                    if tag=='image':
                        keep['href'] = self.prefix+'a'+str(i)
                    else:
                        keep['data-rd-asset'] = str(i)
                        if is_image and tag=='source':
                            keep['data-rd-set'] = '1'
            if tag in ('video','audio'):
                keep.pop('autoplay',None)
                keep['controls'] = ''
                if 'poster' in a:
                    i = self.asset(a['poster'],IMAGES)
                    if i is not None:
                        keep['poster'] = self.prefix+'a'+str(i)
        elif href.startswith('#') and tag in ('a','use','textpath','lineargradient','radialgradient'):
            keep['href'] = href
        elif tag=='a' and href:
            target = self.path(href,None)
            i = self.report.paths.get(target)
            if target and target.suffix.lower() in IMAGES:
                picture = self.asset(href,IMAGES,lazy=True)
                if picture is not None:
                    keep['data-rd-picture'] = str(picture)
                    keep['href'] = '#'
            elif i is not None and self.report.view['resources'][i]['kind']=='document':
                keep['data-rd-document'] = str(i)
                keep['role'] = 'link'
                keep['tabindex'] = '0'
        self.chunks.append('<'+name+''.join(' '+k+'="'+escape(v,quote=True)+'"' for k,v in keep.items())+
                           ('/>' if closed else '>'))

    def handle_endtag(self, tag):
        if tag in HIDDEN or tag in VOID:
            return
        if tag in ('script','style'):
            ignored = self.context=='ignored'
            self.context = ''
            if ignored:
                return
        self.chunks.append('</'+tag+'>')

    def handle_data(self, value):
        if self.context=='ignored':
            return
        if self.context=='style':
            value = self.css(value)
        elif self.context=='script':
            value = self.embedded(value)
        self.chunks.append(value)

    def handle_entityref(self, name):
        self.chunks.append('&'+name+';')

    def handle_charref(self, name):
        self.chunks.append('&#'+name+';')
