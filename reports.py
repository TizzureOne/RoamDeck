"""Read static HTML as structured report content. No executable markup or paths on the wire."""
import hashlib
from html.parser import HTMLParser
from pathlib import Path
import re
from urllib.parse import unquote

from phone_files import MIMES


PRIVATE_NAME = re.compile(r'password|passwd|credentials?|secrets?|tokens?|private[ _-]?key|api[ _-]?key|id_(?:rsa|ed25519)|密码|口令|凭据|密钥|私钥', re.I)
DOCUMENTS = {'.htm','.html','.md','.markdown','.csv','.json'}
KEY = re.compile(r'[0-9a-f]{16}\.[0-9]{1,4}')
TAGS = set('main article header footer section nav div p h1 h2 h3 h4 h5 h6 strong b em i u small mark '
           'span ul ol li code pre blockquote figure figcaption a img table thead tbody tfoot caption '
           'tr th td hr br details summary'.split())
SKIP = {'script','style','title','template','iframe','object','button','textarea','noscript'}


class Report(HTMLParser):
    def __init__(self, text, allow_files):
        super().__init__()
        self.version = hashlib.sha256(text.encode()).hexdigest()[:16]
        self.paths = {}
        self.view = {'kind':'html','pages':1,'children':[],'resources':[]}
        self.allow_files = allow_files
        self.stack = [self.view]
        self.skip = None
        self.overlay = None
        self.feed(text)
        self.close()

    def reference(self, item, url):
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
        if ext not in MIMES and (item['tag']=='img' or ext not in DOCUMENTS):
            return
        if ext=='.json' and re.search(r'auth|config|settings|cookies?|sessions?|keyring|账户|账号|配置',path.stem,re.I):
            return
        if path not in self.paths:
            index = len(self.paths)
            if index >= 512:
                return
            key = self.version+'.'+str(index)
            self.paths[path] = index
            self.view['resources'].append({'key':key,'kind':'image' if ext in MIMES else 'document',
                                           'format':ext[1:].upper()})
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
        if tag == 'svg':
            # Keep simple annotation rings over a preceding screenshot, never raw SVG.
            photo = next((el for el in reversed(children) if el and not isinstance(el,str)),None)
            box = a.get('viewbox','')
            if photo and photo['tag']=='img' and re.fullmatch(r'0 0 [1-9]\d{0,4} [1-9]\d{0,4}',box):
                self.overlay = photo['overlay'] = {'box':box,'rings':[]}
            return
        if tag in ('ellipse','circle') and self.overlay:
            coords = [a.get(k,'') for k in ('cx','cy','rx','ry')]
            if tag=='circle':
                coords[2:] = [a.get('r','')]*2
            color = a.get('stroke','')
            if (all(re.fullmatch(r'\d{1,5}(?:\.\d{1,4})?',v) for v in coords)
                    and re.fullmatch(r'#[0-9a-fA-F]{6}',color) and len(self.overlay['rings'])<50):
                self.overlay['rings'].append([*coords,color])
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
        elif tag=='img':
            item['alt'] = a.get('alt','')[:180]
            self.reference(item,a.get('src',''))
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
        if tag=='svg':
            self.overlay = None
        for i in range(len(self.stack)-1,0,-1):
            if self.stack[i]['tag']==tag:
                del self.stack[i:]
                break

    def handle_data(self, data):
        if not self.skip and (data.strip() or self.stack[-1].get('tag') not in ('table','tbody','tr','thead')):
            self.stack[-1]['children'].append(data)
