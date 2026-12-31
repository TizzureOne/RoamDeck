"""DNS-01 and public TLS for an explicitly configured, dedicated IPv6 host."""
import datetime as dt
import hashlib
import ipaddress
import json
import os
import secrets
import ssl
import subprocess
import tempfile
import time
from pathlib import Path
from urllib.parse import urlencode, urlsplit

from direct_settings import DirectError, TERMS, read_private, write_private

ACME = 'https://acme-v02.api.letsencrypt.org'
DYN = 'https://dynv6.com/api/v2/zones/'
DUCK = 'https://www.duckdns.org/update?'
CURL = Path(os.environ.get('SystemRoot', 'C:/Windows')) / 'System32/curl.exe'


def request(method, url, body=None, headers=None):
    """Use Windows' HTTPS stack. Credentials and request data never appear in argv."""
    from requests import Response
    from requests.utils import CaseInsensitiveDict
    parts = urlsplit(url)
    if (parts.scheme != 'https' or parts.netloc not in ('dynv6.com','www.duckdns.org',urlsplit(ACME).netloc)
            or method not in ('GET','HEAD','POST','PATCH','DELETE')):
        raise DirectError('直连服务地址无效。')
    opts = [('url',url), ('user-agent','RoamDeck/1.0')]
    if method != 'HEAD':
        opts.append(('request',method))
    for k,v in (headers or {}).items():
        opts.append(('header', f'{k}: {v}'))
    if body is not None:
        if isinstance(body,bytes):
            body = body.decode('ascii')
        # josepy pretty-prints the outer envelope. The signed fields are
        # base64url strings and must remain unchanged.
        if '\n' in body or '\r' in body:
            body = json.dumps(json.loads(body),separators=(',',':'))
        opts.append(('data-binary',body))
    if any(not v.isascii() or '\x00' in v or '\r' in v or '\n' in v for k,v in opts):
        raise DirectError('证书请求参数无效。')
    config = ''.join(f'{k} = {json.dumps(v)}\n' for k,v in opts).encode('ascii')
    args = [str(CURL),'-q','-4','--proto','=https','--http1.1','--globoff','--silent','--ssl-revoke-best-effort',
            '--connect-timeout','24','--max-time','36','--max-filesize','1048576','--compressed',
            '--head' if method=='HEAD' else '--include','--config','-']
    try:
        for _ in range(3):
            p = subprocess.run(args, input=config, capture_output=True,timeout=78,creationflags=subprocess.CREATE_NO_WINDOW)
            # Never replay a signed order with a used nonce or repeat a DNS mutation.
            if p.returncode not in (28,35,56) or method not in ('GET','HEAD') or url.startswith(DUCK):
                break
    except (OSError,subprocess.TimeoutExpired):
        raise DirectError('无法调用 Windows HTTPS 服务，请检查网络。') from None
    if p.returncode:
        raise DirectError(f'{parts.hostname} 安全连接失败（{p.returncode}），请检查网络与系统时间。')
    raw = p.stdout
    while True:
        header,sep,raw=raw.partition(b'\r\n\r\n')
        lines=header.decode('iso-8859-1').split('\r\n')
        if not sep or not lines[0].startswith('HTTP/'):
            raise DirectError('未收到完整的 HTTPS 响应。')
        code=int(lines[0].split()[1])
        if not 100 <= code < 200 and 'connection established' not in lines[0].lower():
            break
    r=Response()
    r.url=url.partition('?')[0]
    r.status_code=code
    r.headers=CaseInsensitiveDict((name,value.strip()) for name,sep,value in
                                  (line.partition(':') for line in lines[1:]) if sep)
    r._content=raw
    r._content_consumed=True
    r.encoding='utf-8'
    return r


class Provider:
    def __init__(self,config,state):
        self.base=config['domain']
        self.token=config['token']
        self.duck=config['provider']=='duckdns'
        self.domain=self.base if self.duck else 'rd.'+self.base
        self.ownership=state/('direct-dns-'+hashlib.sha256(self.domain.encode()).hexdigest()[:24]+'.bin')
        self.tail_path=state/('tailscale-'+hashlib.sha256(self.domain.encode()).hexdigest()[:24]+'.bin')
        self.zone=None

    def _duck(self, **values):
        query = urlencode(dict(domains=self.domain.split('.')[0],token=self.token,**values))
        r=request('GET',DUCK+query)
        if r.status_code!=200 or r.content.strip()!=b'OK':
            raise DirectError('Duck DNS 未接受更新，请检查专用域名和 Token。')

    def _dyn(self,method,endpoint,value=None):
        data=json.dumps(value,separators=(',',':')) if value is not None else None
        r=request(method,DYN+endpoint,data,{'Authorization':'Bearer '+self.token,'Content-Type':'application/json'})
        if r.status_code not in (200,201,204):
            raise DirectError(f'dynv6 返回 {r.status_code}，请核对域名及其 HTTP Token 的读写权限。')
        return r.json() if r.content.strip() else {}

    def _zone(self):
        if self.zone is None:
            info=self._dyn('GET','by-name/'+self.base)
            if info.get('name')!=self.base or type(info.get('id')) is not int:
                raise DirectError('域名与 dynv6 区域不匹配。')
            self.zone=str(info['id'])
        return self.zone

    def tailscale_record(self):
        return read_private(self.tail_path,{})

    def _owned_ipv4(self,row,saved):
        return (row.get('type')=='A' and row.get('name') in ('rd',self.domain)
                and type(saved.get('id')) is int and row.get('id')==saved['id']
                and self.zone==saved.get('zone') and row.get('data')==saved.get('address'))

    def link_tailscale(self,address,node):
        """Publish only on explicit desktop opt-in, never adopt a pre-existing record."""
        from lan import TAILNET
        if self.duck or not node or ipaddress.IPv4Address(address) not in TAILNET:
            raise DirectError('请确认专用 dynv6 域名和 Tailscale IPv4 地址。')
        endpoint=self._zone()+'/records'
        own=read_private(self.ownership,{})
        rows=[r for r in self._dyn('GET',endpoint) if r.get('name') in ('rd',self.domain)]
        if (own.get('zone')!=self.zone or type(own.get('id')) is not int or
                [r.get('id') for r in rows if r.get('type')=='AAAA']!=[own['id']]):
            raise DirectError('未能确认原 IPv6 记录，请先检查直连。')
        if self.tailscale_record() or any(r.get('type') in ('A','CNAME') for r in rows):
            raise DirectError('原网址已有 IPv4 地址或别名，未覆盖。请先核对域名设置。')
        result=self._dyn('POST',endpoint,{'name':'rd','type':'A','data':address})
        if type(result.get('id')) is not int:
            raise DirectError('无法确认备用地址，请在 dynv6 核对 rd 的 A 记录。')
        record={'id':result['id'],'zone':self.zone,'address':address,'node':node}
        try:
            write_private(self.tail_path,record)
        except (OSError, DirectError):
            # Roll back only the record just created, and only if it still matches.
            if any(self._owned_ipv4(r,record) for r in self._dyn('GET',endpoint)):
                self._dyn('DELETE',endpoint+'/'+str(record['id']))
            raise DirectError('未能保存备用地址，请核对 dynv6 的 A 记录。') from None

    def unlink_tailscale(self):
        record=self.tailscale_record()
        if not record:
            return
        if self.duck or record.get('zone')!=self._zone():
            raise DirectError('域名设置已变化，未移除备用地址。')
        endpoint=self.zone+'/records'
        rows=self._dyn('GET',endpoint)
        if any(self._owned_ipv4(r,record) for r in rows):
            self._dyn('DELETE',endpoint+'/'+str(record['id']))
        elif any(r.get('id')==record.get('id') or (r.get('name') in ('rd',self.domain)
                 and r.get('type') in ('A','CNAME')) for r in rows):
            raise DirectError('备用地址已被其他人修改，未删除。请核对 dynv6 的 A 记录。')
        self.tail_path.unlink(missing_ok=True)

    def update(self,address):
        addr=ipaddress.IPv6Address(address)
        if not addr.is_global or addr not in ipaddress.ip_network('2000::/3'):
            raise DirectError('没有可用的公网 IPv6。')
        if self.duck:
            self._duck(ipv6=str(addr))
        else:
            endpoint=self._zone()+'/records'
            rows=self._dyn('GET',endpoint)
            tail=self.tailscale_record()
            matches=[r for r in rows if r.get('name') in ('rd',self.domain)
                     and r.get('type') in ('AAAA','A','CNAME') and not self._owned_ipv4(r,tail)]
            ownership=read_private(self.ownership,{})
            data={'name':'rd','type':'AAAA','data':str(addr)}
            if matches:
                record=matches[0]
                if (len(matches)!=1 or record.get('type')!='AAAA' or type(record.get('id')) is not int
                        or record['id']!=ownership.get('id') or ownership.get('zone')!=self.zone):
                    raise DirectError('rd 子域名有其他记录，未覆盖。请使用专用的空闲域名。')
                if ipaddress.IPv6Address(record.get('expandedData') or record.get('data'))!=addr:
                    self._dyn('PATCH',endpoint+'/'+str(record['id']),data)
            else:
                result=self._dyn('POST',endpoint,data)
                if type(result.get('id')) is not int:
                    raise DirectError('未能确认专用地址记录，请核对服务商。')
                write_private(self.ownership,{'id':result['id'],'zone':self.zone})
        # A completed update is reusable only for the same address and zone.
        status=read_private(self.ownership,{})
        status.update(addressHash=hashlib.sha256(addr.packed).hexdigest(),synced=int(time.time()))
        write_private(self.ownership,status)

    def last_sync(self,address):
        status=read_private(self.ownership,{})
        if status.get('addressHash') != hashlib.sha256(ipaddress.IPv6Address(address).packed).hexdigest():
            return 0
        past=status.get('synced')
        return past if type(past) is int and 0 < past <= time.time() else 0

    def challenge(self,value):
        if self.duck:
            self._duck(txt=value)
            return None
        result=self._dyn('POST',self._zone()+'/records',{'name':'_acme-challenge.rd','type':'TXT','data':value})
        if type(result.get('id')) is not int:
            raise DirectError('未确认 DNS 验证记录。')
        return result['id']

    def clear_challenge(self,record):
        if self.duck:
            self._duck(txt='clear',clear='true')
        else:
            self._dyn('DELETE',self._zone()+'/records/'+str(int(record)))


def cert_path(state,domain):
    return state/('tls-'+hashlib.sha256(domain.encode()).hexdigest()[:24]+'.bin')


RENEW_BEFORE = 20 * 86400


def certificate_state(expires):
    remaining = expires - time.time()
    return 'expired' if remaining <= 0 else 'expiring' if remaining <= RENEW_BEFORE else 'valid'


def checked_leaf(stored,domain):
    from cryptography import x509
    leaf=x509.load_pem_x509_certificate(stored['chain'].encode())
    try:
        dns=leaf.extensions.get_extension_for_class(x509.SubjectAlternativeName).value
    except x509.ExtensionNotFound:
        raise DirectError('HTTPS 证书缺少域名。') from None
    if domain not in dns.get_values_for_type(x509.DNSName):
        raise DirectError('HTTPS 证书与域名不符。')
    if leaf.not_valid_before_utc.timestamp() > time.time():
        raise DirectError('证书尚未生效，请核对电脑时间。')
    return leaf


def certificate_summary(state, domain):
    # Inspect the saved pair in memory. Never create a TLS context, PEM files or an ACME order.
    from cryptography.exceptions import UnsupportedAlgorithm
    from cryptography.hazmat.primitives import serialization
    try:
        record = read_private(cert_path(state, domain))
        if record is None:
            return 0, 'missing'
        leaf = checked_leaf(record, domain)
        key = serialization.load_pem_private_key(record['key'].encode(), record['password'].encode())
        if key.public_key() != leaf.public_key():
            return 0, 'unreadable'
        expires = int(leaf.not_valid_after_utc.timestamp())
        return expires, certificate_state(expires)
    except (ValueError, OSError, KeyError, AttributeError, TypeError, UnsupportedAlgorithm):
        return 0, 'unreadable'


def context_for(state,stored,domain):
    leaf=checked_leaf(stored,domain)
    ctx=ssl.SSLContext(ssl.PROTOCOL_TLS_SERVER)
    ctx.minimum_version=ssl.TLSVersion.TLSv1_2
    ctx.set_alpn_protocols(['http/1.1'])
    ctx.options|=ssl.OP_NO_COMPRESSION
    def check_name(sock,name,initial):
        if name!=domain:
            return ssl.ALERT_DESCRIPTION_UNRECOGNIZED_NAME
    ctx.sni_callback=check_name
    # SSLContext only accepts paths. Even this short-lived copy has a random password.
    with tempfile.TemporaryDirectory(dir=state) as temp:
        pem=Path(temp)/'bundle.pem'
        pem.write_bytes((stored['key']+stored['chain']).encode('ascii'))
        ctx.load_cert_chain(pem,password=stored['password'])
    return ctx, int(leaf.not_valid_after_utc.timestamp())


def prepare_certificate(state,domain,saved=None):
    # Save an issued key pair under DPAPI before asking the local TLS stack to
    # load it. A transient load failure must not create a second ACME order.
    path=cert_path(state,domain)
    staged=path.with_suffix('.pending.bin')
    if saved is not None:
        write_private(staged,saved)
    else:
        saved=read_private(staged)
    if not saved:
        return None
    context,expires=context_for(state,saved,domain)
    if expires<time.time()+86400:
        if expires<=time.time():
            staged.unlink(missing_ok=True)
        raise DirectError('证书有效期异常，请检查电脑时间。')
    write_private(path,saved)
    staged.unlink(missing_ok=True)
    return context,expires


def issue(state,config,provider,show,stop):
    from acme import client,errors,messages
    from cryptography import x509
    from cryptography.hazmat.primitives import hashes,serialization as ser
    from cryptography.hazmat.primitives.asymmetric import ec,rsa
    import josepy

    class Network(client.ClientNetwork):
        def _send_request(self,method,url,*args,**kwargs):
            if stop.is_set() or not url.startswith(ACME+'/'):
                raise DirectError('已停止证书申请或证书服务地址异常。')
            return request(method,url,kwargs.get('data'),kwargs.get('headers'))

    cached=prepare_certificate(state,provider.domain)
    if cached:
        return cached
    account_path=state/'direct-acme.bin'
    account=read_private(account_path)
    if not account:
        key=rsa.generate_private_key(public_exponent=65537,key_size=2048)
        account={'key':key.private_bytes(ser.Encoding.PEM,ser.PrivateFormat.PKCS8,ser.NoEncryption()).decode()}
        write_private(account_path,account)
    signing=josepy.JWKRSA(key=ser.load_pem_private_key(account['key'].encode(),password=None))
    net=Network(signing,user_agent='RoamDeck/1.0')
    show('正在核对证书服务')
    directory=client.ClientV2.get_directory(ACME+'/directory',net)
    if directory.meta.terms_of_service!=config['terms'] or config['terms']!=TERMS:
        raise DirectError('证书服务协议有更新，请重新核对后再申请。')
    api=client.ClientV2(directory,net)
    if not account.get('uri'):
        try:
            registered=api.new_account(messages.NewRegistration.from_data(terms_of_service_agreed=True))
            account['uri']=registered.uri
        except errors.ConflictError as err:
            account['uri']=err.location
        write_private(account_path,account)
    net.account=messages.RegistrationResource(uri=account['uri'],body=messages.Registration())
    domain=provider.domain
    key=ec.generate_private_key(ec.SECP256R1())
    csr=(x509.CertificateSigningRequestBuilder().subject_name(x509.Name([]))
         .add_extension(x509.SubjectAlternativeName([x509.DNSName(domain)]),critical=True)
         .sign(key,hashes.SHA256()))
    show('正在申请 HTTPS 证书')
    order=api.new_order(csr.public_bytes(ser.Encoding.PEM))
    for authz in order.authorizations:
        if authz.body.status==messages.STATUS_VALID:
            continue
        chall=next(item for item in authz.body.challenges if item.chall.typ=='dns-01')
        response,value=chall.response_and_validation(signing)
        if stop.is_set():
            raise DirectError('已取消证书申请。')
        show('正在发布域名验证记录')
        record=provider.challenge(value)
        try:
            show('等待 DNS 验证生效')
            if stop.wait(32):
                raise DirectError('已取消证书申请。')
            api.answer_challenge(chall,response)
            order=api.poll_authorizations(order,dt.datetime.now()+dt.timedelta(minutes=5))
        finally:
            try:
                provider.clear_challenge(record)
            except Exception:
                show('请稍后核对域名的证书验证记录')
    show('正在下载证书链')
    result=api.finalize_order(order,dt.datetime.now()+dt.timedelta(minutes=5))
    password=secrets.token_urlsafe(32)
    private=key.private_bytes(ser.Encoding.PEM,ser.PrivateFormat.PKCS8,ser.BestAvailableEncryption(password.encode()))
    saved={'password':password,'key':private.decode(),'chain':result.fullchain_pem}
    return prepare_certificate(state,domain,saved)
