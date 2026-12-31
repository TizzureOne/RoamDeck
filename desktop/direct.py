"""Exact-address TLS listeners sharing one origin and browser authorization store."""
import hashlib
import hmac
from http.server import ThreadingHTTPServer
import secrets
import socket
import ssl
import threading
import time
import uuid

from direct_cert import Provider, RENEW_BEFORE, cert_path, context_for, issue
from direct_settings import DirectError, PORT, read_config, read_private, write_private
from direct_network import discover
from lan import TailscalePeers
from mobile import Gateway, Handler
from phone_question import PhoneQuestions
from sync_view import Updates


class PairingError(ValueError):
    pass


class Devices:
    """Persist only digests of browser credentials. Only the desktop may extend a grant."""
    TRUSTED_TTL=30*86400
    TEMPORARY_TTL=6*3600

    def __init__(self, state, domain, parent, *, inspect_only=False):
        suffix=hashlib.sha256(domain.encode()).hexdigest()[:24]+'.bin'
        self.path=state/('devices-'+suffix)
        self.seen_path=state/('last-seen-'+suffix)
        self.inspect_only=inspect_only
        self.parent=parent
        self.lock=threading.RLock()
        self.scope=uuid.uuid4().hex
        self.updates=Updates()
        self.sessions=read_private(self.path,{})
        if any(not isinstance(s,dict) or not all(type(s.get(k)) is int for k in ('created','last','expires'))
               or not all(isinstance(s.get(k),str) for k in ('id','csrf','name'))
               or type(s.get('readOnly')) is not bool or s.get('remember') is not True
               or ('renewUntil' in s and (type(s['renewUntil']) is not int
                   or not s['expires'] < s['renewUntil'] <= s['expires']+self.TRUSTED_TTL))
               for s in self.sessions.values()):
            raise DirectError('已授权浏览器记录无法读取，已保留原文件。')
        try:
            seen=read_private(self.seen_path,{}).get('lastSeen')
        except DirectError:
            seen=None
        # Older installations have only per-browser timestamps.
        self.last_seen=max((s['last'] for s in self.sessions.values()),default=0)
        self.saved_seen=seen if type(seen) is int and 0 < seen <= time.time() else 0
        self.last_seen=max(self.last_seen,self.saved_seen)
        self.closed=False
        self.code=''
        self.until=0
        self.failures=0
        self.readonly=False
        self.prune()

    def persist(self):
        write_private(self.path,{k:v for k,v in self.sessions.items() if v['remember']})

    def record_visit(self, now, *, flush=False):
        # A single domain-scoped timestamp survives logout. Never store a temporary grant.
        self.last_seen=max(self.last_seen,now)
        if self.last_seen<=self.saved_seen or (not flush and self.last_seen-self.saved_seen<60):
            return
        try:
            write_private(self.seen_path,{'lastSeen':self.last_seen})
            self.saved_seen=self.last_seen
        except (OSError,ValueError):
            pass  # A display-only timestamp must never affect login or revocation.

    def prune(self):
        with self.lock:
            expired=[key for key,s in self.sessions.items() if s['expires']<=time.time()]
            for key in expired:
                del self.sessions[key]
            if expired and not self.inspect_only:
                self.persist()
            if self.until<=time.monotonic():
                self.code=''

    def pair(self,read_only):
        if type(read_only) is not bool:
            raise DirectError('请选择设备权限。')
        with self.lock:
            if self.closed:
                raise DirectError('入口已关闭。')
            self.prune()
            if len(self.sessions)>=10:
                raise DirectError('已达 10 台设备，请先撤销不再使用的设备。')
            self.code=f'{secrets.randbelow(10**10):010d}'
            self.until=time.monotonic()+180
            self.readonly=read_only
            self.failures=0

    def cancel(self):
        with self.lock:
            self.code=''

    def close(self):
        with self.lock:
            if not self.inspect_only:
                self.record_visit(self.last_seen,flush=True)
            self.closed=True
            self.code=''
            self.sessions.clear()

    def view(self):
        with self.lock:
            self.prune()
            devices=[{**{k:s[k] for k in ('id','name','created','last','expires','readOnly','remember')},
                      'commandApproval':self.can_approve(s),'renewUntil':s.get('renewUntil',0)}
                     for s in self.sessions.values()]
            return {'devices':devices,'lastSeen':self.last_seen,'code':self.code,'readOnly':self.readonly,
                    'seconds':max(0,int(self.until-time.monotonic()+.99)) if self.code else 0}

    def can_approve(self,session):
        with self.lock:
            return (not self.closed and session is not None and session['readOnly'] is False
                    and session['expires'] > time.time() and session.get('commandApproval') is True
                    and any(current is session for current in self.sessions.values()))

    def command_approval(self,ident,enabled):
        with self.lock:
            self.prune()
            session = next((s for s in self.sessions.values() if s['id']==ident), None)
            if self.closed or type(enabled) is not bool or not session or session['readOnly'] is not False:
                raise DirectError('只能对仍在授权期的可收发浏览器开启审批。')
            # The grant shares the lifetime of this pairing. Old and new pairings default to off.
            previous = session.get('commandApproval',False)
            session['commandApproval'] = enabled
            if session['remember']:
                try:
                    self.persist()
                except (OSError, ValueError):
                    session['commandApproval'] = previous
                    raise DirectError('未能保存审批设置，原权限保持不变。请重试。') from None

    def renew(self,ident):
        with self.lock:
            session=next((s for s in self.sessions.values() if s['id']==ident),None)
            now=int(time.time())
            if self.closed or self.inspect_only or not session or session['expires']<=now:
                raise DirectError('浏览器已过期或已撤销，请重新配对。')
            until=now+(self.TRUSTED_TTL if session['remember'] else self.TEMPORARY_TTL)
            if until<=session.get('renewUntil',session['expires']):
                return
            if not session['remember']:
                session['expires']=until
                return
            # A closed browser still has the original cookie deadline. Require it
            # to check in before that deadline, even across a desktop restart.
            previous=session.copy()
            session['renewUntil']=until
            self._save_renewal(session,previous)

    def sync_renewal(self,session):
        """Only /api/auth can collect a renewal already granted on the desktop."""
        with self.lock:
            if (self.closed or self.inspect_only or session['expires']<=time.time()
                    or not any(s is session for s in self.sessions.values())):
                raise DirectError('浏览器授权已失效，请重新配对。')
            if 'renewUntil' in session:
                previous=session.copy()
                session['expires']=session.pop('renewUntil')
                self._save_renewal(session,previous)

    def _save_renewal(self,session,previous):
        try:
            self.persist()
        except (OSError,ValueError):
            session.pop('renewUntil',None)
            session.update(previous)
            raise DirectError('未能保存续期，原期限保持不变。请重试。') from None

    def revoke(self,ident):
        with self.lock:
            token=next((k for k,s in self.sessions.items() if s['id']==ident),None)
            if token is None:
                raise DirectError('设备已撤销或已过期。')
            self._remove(token)

    def _remove(self,digest):
        with self.lock:
            session = self.sessions.pop(digest,None)
            if session is not None and session['remember']:
                try:
                    self.persist()
                except (OSError, ValueError):
                    self.sessions[digest] = session
                    raise DirectError('设备授权未能撤销，请重试。') from None

    @staticmethod
    def key(token):
        return hashlib.sha256(token.encode()).hexdigest()

    def logout(self,token):
        self._remove(self.key(token))

    def client(self,peer,headers,secure):
        return {'ip':peer, 'android':'Android' in headers.get('User-Agent','')}

    def login(self,username,password,address,user_agent='',client=None,remember=False):
        with self.lock:
            self.prune()
            if self.closed or not self.code or not self.parent.permitted(address):
                raise PairingError('电脑未开放配对，或授权码已失效。请在电脑上点「授权新手机」。')
            if type(remember) is not bool or username!='direct' or not hmac.compare_digest(
                    password.encode('utf-8'),self.code.encode('ascii')):
                self.failures+=1
                if self.failures>=5:
                    self.code=''
                    raise PairingError('尝试次数过多。请在电脑上重新授权。')
                raise PairingError('授权码不正确，请检查电脑窗口中的数字。')
            now=int(time.time())
            token=secrets.token_urlsafe(32)
            session={'id':uuid.uuid4().hex,'csrf':secrets.token_urlsafe(32),
                     'name':'Android 浏览器' if client and client.get('android') else '网页浏览器',
                     'created':now,'last':now,'expires':now+(self.TRUSTED_TTL if remember else self.TEMPORARY_TTL),
                     'readOnly':self.readonly,'remember':remember}
            self.code=''
            self.sessions[self.key(token)]=session
            try:
                self.persist()
            except Exception:
                self.sessions.pop(self.key(token),None)
                raise
            self.record_visit(now)
            return token,session

    def get(self,token,client=None):
        with self.lock:
            s=self.sessions.get(self.key(token))
            if (self.closed or not s or s['expires']<=time.time() or
                    (client and not self.parent.permitted(client['ip']))):
                return None
            now=int(time.time())
            if client:
                self.record_visit(now)
            if client and now>=s['last']+60:
                s['last']=now
                if s['remember']:
                    self.persist()
            return s


class TLSHandler(Handler):
    def route(self,write):
        try:
            return super().route(write)
        except PairingError as exc:
            return self.reply(403,{'error':str(exc)})

    def handle(self):
        # TLS may already have buffered application data. No plain-socket select here.
        if not self.server.stopping.is_set():
            self.connection.settimeout(12)
            self.handle_one_request()

    def end_headers(self):
        self.send_header('Strict-Transport-Security','max-age=2592000')
        self.send_header('Cross-Origin-Resource-Policy','same-origin')
        self.send_header('X-RoamDeck-Network','tailscale' if getattr(self.server,'tailscale',False) else 'ipv6')
        if hasattr(self,'device_until'):
            self.send_header('X-RoamDeck-Until',str(self.device_until))
            if getattr(self.server,'tailscale',False):
                self.server.last_seen=int(time.time())
        super().end_headers()


class DirectGateway(Gateway):
    address_family=socket.AF_INET6
    direct=True
    request_queue_size=16

    def __init__(self,bridge,auth,address,domain,context,port=PORT):
        if bridge.read_only or bridge.approval:
            raise DirectError('请先停止只读桥并使用收发模式。')
        self.native,self.receipts,self.codex_home=bridge.native,bridge.receipts,bridge.codex_home
        self.scope,self.updates=auth.scope,auth.updates
        self.auth=auth
        self.phone_questions=PhoneQuestions(auth.path.parent)
        self.read_only=False
        self.cookie_name='__Host-RoamDeckDevice'
        self.approval,self.approval_sessions=None,{}
        self.stopping=threading.Event()
        self.capacity=threading.BoundedSemaphore(20)
        self.context=context
        ThreadingHTTPServer.__init__(self,(address,port),TLSHandler)
        host=f'{domain}:{self.server_port}'
        self.url='https://'+host
        self.origins={host:self.url}

    def server_bind(self):
        if self.address_family==socket.AF_INET6:
            self.socket.setsockopt(socket.IPPROTO_IPV6,socket.IPV6_V6ONLY,1)
        # Do not wait for a reverse DNS lookup on the selected address.
        if hasattr(socket,'SO_EXCLUSIVEADDRUSE'):
            self.socket.setsockopt(socket.SOL_SOCKET,socket.SO_EXCLUSIVEADDRUSE,1)
        self.socket.bind(self.server_address)
        self.server_address=self.socket.getsockname()
        self.server_name,self.server_port=self.server_address[:2]

    def verify_request(self,request,peer):
        return not self.stopping.is_set() and self.capacity.acquire(False)

    def process_request_thread(self,request,peer):
        try:
            request.settimeout(6)
            with self.context.wrap_socket(request,server_side=True) as conn:
                if not self.stopping.is_set():
                    self.finish_request(conn,peer)
        except (OSError,ValueError):
            pass
        finally:
            request.close()
            self.capacity.release()


class TailscaleHTTPS(DirectGateway):
    """Same TLS host and port over the tailnet. Never copy or translate a cookie."""
    address_family=socket.AF_INET
    tailscale=True

    def __init__(self,bridge,auth,network,domain,context,expires,port=PORT):
        self.network=TailscalePeers(network)
        self.expires=expires
        self.domain=domain
        self.last_seen=0
        super().__init__(bridge,auth,self.network.address,domain,context,port)

    def problem(self):
        if time.time()>=self.expires:
            return '原网址的 HTTPS 证书已到期，请开启直连更新证书。'
        return self.network.unavailable()

    def verify_request(self,request,peer):
        return time.time()<self.expires and bool(self.network.node(peer[0])) and super().verify_request(request,peer)

    def service_actions(self):
        if not self.stopping.is_set():
            self.network.poll()


class Direct:
    """Life cycle owned exclusively by the Tauri host."""
    provider_lock=threading.Lock()

    def __init__(self,state,bridge,qr,*,on_listening=None,companion=None):
        self.state=state
        self.bridge=bridge
        self.on_listening=on_listening
        self.config=read_config(state)
        if not self.config:
            raise DirectError('请先设置专用域名和令牌。')
        self.provider=Provider(self.config,state)
        self.domain=self.provider.domain
        if companion and companion.domain!=self.domain:
            raise DirectError('原网址与 Tailscale 入口不一致，请检查直连设置。')
        self.companion=companion
        self.auth=companion.auth if companion else Devices(state,self.domain,bridge.auth)
        self.qr=qr(f'https://{self.domain}:{PORT}/')
        self.stop=threading.Event()
        self.retry=threading.Event()
        self.lock=threading.RLock()
        self.server=self.thread=None
        self.message='正在检查专用网卡'
        self.error=''
        self.expires=self.sync=0
        self.address=self.nic=self.context=None
        self.checked_at=None
        self.maintaining=False
        self.next_sync=self.next_renew=0
        self.cert_error=self.dns_error=''
        self.worker=threading.Thread(target=self.run,daemon=True)

    def start(self):
        self.worker.start()

    def show(self,message):
        with self.lock:
            self.message=message

    def view(self):
        with self.lock:
            live=bool(self.server and self.thread and self.thread.is_alive() and not self.stop.is_set())
            return {'active':True,'online':live,'message':self.message,'error':self.error,
                    'expires':self.expires,'updated':self.sync,'url':self.server.url+'/' if live else '',
                    'qr':self.qr if live else '',**self.auth.view()}

    def detach(self):
        with self.lock:
            server=self.server
            self.server=None
            if server:
                server.stopping.set()
        if server:
            server.shutdown()
            server.server_close()

    def close(self):
        self.stop.set()
        self.retry.set()
        if not self.companion:
            self.auth.close()
        self.detach()

    def open(self,address,context):
        with self.lock:
            if self.stop.is_set():
                return
            try:
                server=DirectGateway(self.bridge,self.auth,address,self.domain,context)
            except OSError:
                raise DirectError('无法监听 IPv6 TCP 48673，请检查地址和端口占用。') from None
            self.thread=threading.Thread(target=server.serve_forever,args=(.15,),daemon=True)
            self.thread.start()
            self.server=server
            if self.on_listening:
                self.on_listening(self.domain)

    def refresh(self):
        with self.lock:
            self.next_sync=self.next_renew=0
            self.retry.set()

    def _maintain(self,address,sync,renew):
        # A cancelled instance can still be inside a blocking provider call.
        # Serialize mutations until that call and any TXT cleanup are finished.
        try:
            with self.provider_lock:
                if self.stop.is_set() or address!=self.address:
                    return
                if sync:
                    self.show('正在核对 IPv6 地址')
                    try:
                        self.provider.update(address)
                    except Exception as exc:
                        with self.lock:
                            if address==self.address:
                                self.next_sync=time.time()+90
                                self.dns_error=str(exc) if isinstance(exc,DirectError) else '未能核对域名记录，请检查域名和网络。'
                    else:
                        with self.lock:
                            if address==self.address:
                                self.dns_error=''
                                self.sync=int(time.time())
                                self.next_sync=self.sync+6*3600
                if self.stop.is_set() or address!=self.address or not self.sync or not renew:
                    return
                try:
                    context,expires=issue(self.state,self.config,self.provider,self.show,self.stop)
                except Exception as exc:
                    with self.lock:
                        self.next_renew=time.time()+3600
                        self.cert_error=str(exc) if isinstance(exc,DirectError) else '证书申请未完成，请检查域名解析和网络。一小时后自动重试。'
                else:
                    with self.lock:
                        if not self.stop.is_set():
                            self.context,self.expires=context,expires
                            self.cert_error=''
                            self.next_renew=time.time()+3600
                            if self.server:
                                self.server.context=context
                            if self.companion:
                                self.companion.context=context
                                self.companion.expires=expires
        finally:
            with self.lock:
                self.maintaining=False
                self.retry.set()

    def _tick(self):
        try:
            # The old schedule allowed 60 s between checks plus an 18 s probe.
            # Start a costly probe earlier, without extending that live window.
            budget=60
            if self.server and self.checked_at is not None:
                remaining=self.checked_at+78-time.monotonic()
                if remaining<=0:
                    self.detach()
                else:
                    budget=min(budget,remaining)
            nic,address=discover(self.nic,self.address,timeout=budget)
            self.checked_at=time.monotonic()
        except Exception:
            self.address=None
            self.detach()
            raise
        if self.stop.is_set():
            return
        self.nic=nic
        if self.address!=address:
            self.detach()
            previous=self.provider.last_sync(address)
            with self.lock:
                self.address=address
                self.sync=previous
                self.next_sync=previous+6*3600 if previous else 0
                self.dns_error=''
        if self.context is None:
            saved=read_private(cert_path(self.state,self.domain))
            if saved:
                self.context,self.expires=context_for(self.state,saved,self.domain)
        now=time.time()
        if self.server and (self.expires<=now or not self.thread.is_alive()):
            self.detach()
        with self.lock:
            if self.stop.is_set():
                return
            if not self.server and self.sync and self.context and self.expires>now:
                self.open(address,self.context)
            sync=now>=self.next_sync
            renew=self.expires<=now+RENEW_BEFORE and now>=self.next_renew
            if not self.maintaining and (sync or (self.sync and renew)):
                self.maintaining=True
                threading.Thread(target=self._maintain,args=(address,sync,renew),daemon=True).start()
            self.error=' '.join(filter(None,(self.dns_error,self.cert_error)))
            if self.server:
                self.message='HTTPS 已开启，更新待重试' if self.error else 'HTTPS 直连已开启'
            elif not self.maintaining:
                self.message='连接未就绪'

    def run(self):
        while not self.stop.is_set():
            self.retry.clear()
            started=time.monotonic()
            online=bool(self.server)
            delay=60
            try:
                self._tick()
                if self.server:
                    delay=max(10,60-(time.monotonic()-started))
            except Exception as exc:
                if online and self.address is None:
                    delay=5  # One early recheck after losing a verified address.
                with self.lock:
                    self.error=str(exc) if isinstance(exc,DirectError) else '请核对本地网络、证书和直连设置。'
                    self.message='入口可用，更新待重试' if self.server else '连接未就绪'
            if not self.stop.is_set():
                self.retry.wait(delay)
