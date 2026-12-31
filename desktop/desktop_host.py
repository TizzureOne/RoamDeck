"""Native window's private stdio backend. HTTP clients cannot access these operations."""
import base64
import errno
import io
import json
import os
import queue
import secrets
import subprocess
import sys
import threading
import time
from pathlib import Path

if not Path(__file__).with_name('mobile.py').is_file():
    sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

from mobile import Gateway, saved_auth
from direct import Direct, Devices, TailscaleHTTPS
from direct_cert import Provider, cert_path, certificate_state, certificate_summary, context_for
from direct_network import change_firewall as ipv6_firewall
from direct_settings import DirectError, TERMS, PORT, read_config, read_private, configure as configure_direct
from lan import LanGateway, TailscaleDNS, TailscaleGateway, TailscaleError, firewall, private_networks, tailscale_network
from native import Native, NativeReader, NotSent
from desktop_switch import DesktopSwitch
from ngrok_link import account_settings
from startup import Startup
from updates import Updater, UpdateError
from vendor.bridge_auth import password_record
from windows_runtime import desktop_paths, desktop_running, desktop_shared, protect


NGROK_TARGET = ('127.0.0.1', 8791)


class ActionError(ValueError):
    pass


def bind_bridge(create, port, backup):
    try:
        return create(port)
    except OSError as exc:
        if not backup or port != 8791 or not (exc.errno in (errno.EADDRINUSE, errno.EACCES)
                                               or getattr(exc, 'winerror', None) in (10013, 10048)):
            raise
    return create(8792)


def atomic(path, content):
    path.parent.mkdir(parents=True, exist_ok=True)
    staged = path.with_name(path.name + '.' + secrets.token_hex(8) + '.tmp')
    try:
        with staged.open('xb') as stream:
            stream.write(content)
        os.replace(staged, path)
    finally:
        staged.unlink(missing_ok=True)


def qr_for(url):
    import segno
    stream = io.BytesIO()
    segno.make_qr(url, error='m').save(stream, kind='png', scale=5, border=4)
    return 'data:image/png;base64,' + base64.b64encode(stream.getvalue()).decode('ascii')


class Host:
    def __init__(self, state, port=8791):
        self.state, self.port = state, port
        self.updater = Updater(state, atomic)
        self.startup = Startup(state)
        self.resume_started = False
        self.share_deadline = 0
        self.preferences = state / 'desktop-settings.bin'
        self.settings = {}
        self.settings_error = ''
        try:
            saved = json.loads(protect(self.preferences.read_bytes(), decrypt=True))
            if not isinstance(saved, dict):
                raise ValueError
            if 'account' in saved:
                saved['account'] = account_settings(**saved['account'])
            self.settings = saved
        except FileNotFoundError:
            pass
        except (OSError, ValueError, TypeError, KeyError):
            self.settings_error = '连接设置无法读取，请核对 Windows 账户后重新打开漫游终端。'
        self.gateway = self.serving = self.tunnel = None
        self.shared_launcher = None
        self.desktop_switch = DesktopSwitch(self)
        self.lan = self.tailscale = None
        self.tailscale_issue = ''
        self.direct = None
        self.cert_cache = None
        self.lan_choices = []
        self.edge = 'off'
        self.edge_events = queue.SimpleQueue()
        self.deadline = 0
        self.qr = ''

    def save(self, settings):
        if self.settings_error:
            raise ActionError(self.settings_error)
        atomic(self.preferences, protect(json.dumps(settings).encode()))
        self.settings = settings

    def auth(self):
        try:
            return saved_auth(self.state)
        except (OSError, ValueError, KeyError, TypeError):
            raise ActionError('本机登录设置无法读取，已保留原文件。请核对账号配置。') from None

    def setup(self, fields):
        if self.settings_error:
            raise ActionError(self.settings_error)
        if fields.keys() - {'password'}:
            raise ActionError('设置格式无效')
        if 'password' in fields and not self.auth():
            password = fields.get('password')
            if not isinstance(password, str) or not password.strip() or not 12 <= len(password) <= 200:
                raise ActionError('请输入 12 至 200 位本机访问密码，不能全为空格')
            auth = {'mode': 'password', 'username': 'admin', **password_record(password)}
            atomic(self.state / 'auth.json', json.dumps({'auth': auth}).encode())
            if self.gateway:
                self.gateway.auth.enable_password(auth)
        if not self.settings.get('setup'):
            self.save({**self.settings, 'setup': True})

    def configure(self, fields):
        if self.tunnel:
            raise ActionError('请先关闭手机外网，再更改入口')
        if not self.auth():
            raise ActionError('请先设置本机访问密码')
        old = self.settings.get('account', {})
        try:
            config = account_settings(fields.get('domain'), fields.get('email'), fields.get('token') or old.get('token'))
        except ValueError as exc:
            raise ActionError(str(exc)) from None
        self.save({**self.settings, 'setup': True, 'account': config})

    def start(self, read_only=False, *, backup=False, pairing=False):
        auth = self.auth()
        if not auth and (not pairing or read_only):
            raise ActionError('请先设置本机访问密码')
        if self.gateway:
            if self.gateway.read_only != read_only:
                raise ActionError('请先停止本地桥，再切换模式')
            if not pairing and self.gateway.auth.config.get('mode') != 'password':
                raise ActionError('本机登录状态已变化，请重新启动本地桥')
            return
        paths = desktop_paths()
        if not paths:
            raise ActionError('找不到本机 Codex Desktop 安装')
        if not desktop_running(paths[0]):
            raise ActionError('请先打开电脑上的 Codex Desktop')
        self.state.mkdir(parents=True, exist_ok=True)
        native = NativeReader(paths[1]) if read_only else Native(paths[1], desktop_shared=desktop_shared)
        # LAN and direct connections reuse this reader, including in read-only mode.
        native.desktop_mode = self.desktop_mode
        if not read_only:
            native.desktop_switch = self.desktop_switch
        try:
            server = bind_bridge(lambda port: Gateway(port, self.state, auth, native, read_only=read_only,
                                                       pairing_only=auth is None),
                                 self.port, backup)
        except OSError:
            native.close()
            raise ActionError('本地桥端口不可用，请检查已启动的实例' if not backup else
                              '本机 8791 和 8792 均不可用，请检查端口占用') from None
        self.gateway = server
        self.serving = threading.Thread(target=server.serve_forever, kwargs={'poll_interval': .15}, daemon=True)
        self.serving.start()

    def disconnect(self):
        child, self.tunnel = self.tunnel, None
        if self.gateway:
            self.gateway.origins = {k: v for k, v in self.gateway.origins.items() if v.startswith('http://')}
        self.edge, self.qr = 'off', ''
        if child:
            try:
                child.stdin.close()
            except OSError:
                pass
            try:
                child.wait(timeout=2)
            except subprocess.TimeoutExpired:
                child.kill()
                child.wait(timeout=4)
            child.stdout.close()

    def networks(self):
        try:
            self.lan_choices = private_networks()
        except (OSError, subprocess.SubprocessError):
            raise ActionError('无法读取专用网络，请检查 Windows 网络设置后重试') from None

    def start_lan(self, address):
        if self.lan:
            return
        self.networks()
        if address not in self.lan_choices:
            raise ActionError('地址已变化，请重新选择当前专用网络')
        self.lan = self.open_paired(LanGateway, address, '局域网')

    def start_tailscale(self):
        if self.tailscale:
            return
        try:
            network = tailscale_network()
        except TailscaleError as exc:
            raise ActionError(str(exc)) from None
        self.tailscale = self.open_paired(TailscaleGateway, network, 'Tailscale IPv4')

    @property
    def shared_tail(self):
        return self.tailscale if isinstance(self.tailscale, TailscaleHTTPS) else None

    def start_tailscale_https(self, restore=False):
        if self.shared_tail:
            return
        if self.tailscale:
            raise ActionError('请先关闭临时 IPv4 入口。')
        cfg = read_config(self.state)
        if not cfg or cfg['provider'] != 'dynv6' or (self.direct and self.direct.config != cfg):
            raise ActionError('请先检查原网址的 dynv6 直连设置。')
        provider = Provider(cfg, self.state)
        record = provider.tailscale_record()
        if record and record.get('mode') != 'split':
            raise ActionError('检测到旧版公网备用地址，请先移除，再开启分流。')
        if restore and not record:
            return
        network = tailscale_network()
        address, peers = network
        if record and (record.get('address') != address or record.get('node') != peers[address]):
            raise ActionError('Tailscale 设备或地址已变化，请清除本机分流设置，重新开启并更新管理后台。')
        saved = read_private(cert_path(self.state, provider.domain))
        if not saved:
            raise ActionError('请先开启 IPv6 直连，取得原网址的 HTTPS 证书。')
        context, expires = context_for(self.state, saved, provider.domain)
        if expires <= time.time():
            raise ActionError('请先开启 IPv6 直连，更新原网址的 HTTPS 证书。')
        started_here = not self.gateway
        self.start(False, backup=True, pairing=True)
        server = dns = None
        try:
            auth = self.direct.auth if self.direct else Devices(self.state, provider.domain, self.gateway.auth)
            try:
                server = TailscaleHTTPS(self.gateway, auth, network, provider.domain, context, expires)
            except OSError:
                raise ActionError(f'无法监听 Tailscale IPv4，请核对网卡和 TCP {PORT} 端口。') from None
            try:
                dns = TailscaleDNS(server.network, provider.domain)
            except OSError:
                raise ActionError('无法在 Tailscale 网卡上启动分流，请检查 TCP 和 UDP 53 端口是否被占用。') from None
            server.dns = dns
            server.qr = qr_for(server.url + '/')
            dns.start()
            server.thread = threading.Thread(target=server.serve_forever, args=(.15,), daemon=True)
            server.thread.start()
            if not record:
                provider.save_split_dns(address, peers[address])
        except Exception:
            if dns:
                dns.close()
            if server:
                if getattr(server, 'thread', None) and server.thread.is_alive():
                    self.close_entry(server)
                else:
                    server.server_close()
            if started_here:
                self.stop()
            raise
        if self.direct:
            with self.direct.lock:
                self.direct.companion = server
                if self.direct.context and self.direct.expires > expires:
                    server.context, server.expires = self.direct.context, self.direct.expires
        self.tailscale = server
        self.tailscale_issue = ''

    def remove_tail_record(self):
        try:
            cfg = read_config(self.state)
            if cfg:
                provider = Provider(cfg, self.state)
                if provider.tailscale_record().get('mode') == 'split':
                    provider.unlink_tailscale()
                elif Direct.provider_lock.acquire(blocking=False):
                    try:
                        provider.unlink_tailscale()
                    finally:
                        Direct.provider_lock.release()
                else:
                    raise ActionError('正在更新直连地址或证书，请稍后重试。')
            self.tailscale_issue = ''
        except (DirectError, ActionError, OSError) as exc:
            reason = str(exc) if isinstance(exc, (DirectError, ActionError)) else '请检查网络与本机设置。'
            raise ActionError('IPv4 入口已关，分流设置未确认移除。'+reason) from None

    def tailscale_info(self):
        server = self.tailscale
        if not server:
            return None
        if self.shared_tail:
            return {'shared':True, 'url':server.url+'/', 'qr':server.qr, 'lastSeen':server.last_seen,
                    'dnsAddress':server.network.address, 'dnsDomain':server.domain, 'lastQuery':server.dns.last_query,
                    'port':server.server_port, 'error':server.problem()}
        return {**server.auth.view(), 'shared':False, 'url':server.url, 'qr':server.qr, 'port':server.server_port}

    def open_paired(self, listener, address, label):
        started_here = not self.gateway
        self.start(False, backup=True, pairing=True)
        server = None
        try:
            try:
                server = bind_bridge(lambda port: listener(self.gateway, address, port), self.port, True)
            except OSError:
                raise ActionError(f'无法监听该{label}地址，请检查网卡及 8791、8792 端口占用') from None
            server.qr = qr_for(server.url)
            if not self.settings_error and not self.settings.get('setup'):
                self.setup({})
            server.thread = threading.Thread(target=server.serve_forever, args=(.15,), daemon=True)
            server.thread.start()
            return server
        except Exception:
            if server:
                server.server_close()
            if started_here:
                self.stop()
            raise

    def stop_lan(self):
        if self.lan:
            self.close_entry(self.lan)
            self.lan = None

    @staticmethod
    def close_entry(server):
        server.stopping.set()
        server.shutdown()
        server.thread.join()
        server.server_close()

    def stop_tailscale(self):
        if self.tailscale:
            if self.shared_tail:
                self.tailscale.dns.close()
            self.close_entry(self.tailscale)
            if self.shared_tail:
                if self.direct:
                    with self.direct.lock:
                        self.direct.companion = None
                else:
                    self.tailscale.auth.close()
            self.tailscale = None
        self.tailscale_issue = ''

    def change_firewall(self, address, allow):
        if not self.lan or address != str(self.lan.interface):
            raise ActionError('请先开启局域网，核对实际使用的地址')
        try:
            firewall(address, self.lan.server_port, allow)
        except (OSError, ValueError, subprocess.SubprocessError):
            raise ActionError('防火墙设置未确认。请检查管理员提示和专用网络地址，再重试。') from None

    def stop(self):
        self.stop_direct()
        self.stop_tailscale()
        self.stop_lan()
        self.disconnect()
        if self.gateway:
            self.gateway.shutdown()
            self.serving.join()
            self.gateway.server_close()
            self.gateway.native.close()
            self.gateway = self.serving = None

    def stop_direct(self):
        if self.direct:
            self.direct.close()
            self.direct = None

    def saved_certificate(self, host):
        try:
            info = cert_path(self.state, host).stat()
        except FileNotFoundError:
            self.cert_cache = None
            return 0, 'missing'
        except OSError:
            return 0, 'unreadable'
        stamp = (host, info.st_mtime_ns, info.st_size, info.st_ino)
        if self.cert_cache and self.cert_cache[0] == stamp:
            expires = self.cert_cache[1]
            return expires, certificate_state(expires)
        expires, status = certificate_summary(self.state, host)
        self.cert_cache = (stamp, expires) if expires else None
        return expires, status

    def direct_info(self):
        result = dict(configured=False, unreadable=False, configError='', devicesError='',
                      active=False, online=False, port=PORT, terms=TERMS, host='', domain='', provider='',
                      expires=0, certStatus='missing', devices=[], lastSeen=0, degraded=False,
                      warning='', error='', message='', url='', qr='', code='', seconds=0, readOnly=False,
                      updated=0, startOnce=os.environ.get('ROAMDECK_DIRECT_ONCE') == '1')
        try:
            cfg = read_config(self.state)
            if self.direct and cfg != self.direct.config:
                raise DirectError('直连设置与当前入口不一致。')
        except (OSError, ValueError, KeyError, TypeError):
            cfg = self.direct.config if self.direct else None
            reason = '直连设置读取异常，请核对 Windows 账户和原设置文件。'
            result.update(configured=True, unreadable=True, configError=reason, error=reason,
                          certStatus='unreadable')
        if not cfg:
            return result
        provider = Provider(cfg, self.state)
        host = provider.domain
        result['tailscaleLinked'] = provider.tail_path.is_file()
        if result['tailscaleLinked'] and not self.shared_tail:
            try:
                result['tailscaleLegacy'] = provider.tailscale_record().get('mode') != 'split'
            except DirectError:
                result['tailscaleLegacy'] = False  # Broken opt-in must not disable IPv6.
        result.update(configured=True, host=host, domain=cfg['domain'], provider=cfg['provider'])
        if self.direct:
            result.update(self.direct.view())
        elif self.shared_tail:
            result.update(self.shared_tail.auth.view())
        else:
            try:
                result.update(Devices(self.state, host, None, inspect_only=True).view())
            except (OSError, ValueError, KeyError, TypeError):
                result['devicesError'] = '已授权浏览器记录无法读取，请检查原授权文件。'
        if result['expires']:
            result['certStatus'] = certificate_state(result['expires'])
        else:
            result['expires'], result['certStatus'] = self.saved_certificate(host)
        if result['online']:
            result['warning'] = ' '.join(filter(None, (result['error'], result['configError'])))
            result['degraded'] = bool(result['warning'])
        return result

    def direct_action(self, action, fields):
        try:
            live = self.direct or self.shared_tail
            if action == 'direct_configure':
                if live:
                    raise DirectError('请先关闭直连。')
                old=read_config(self.state)
                if old and (fields.get('provider')!=old['provider'] or
                            str(fields.get('domain','')).strip().lower().rstrip('.')!=old['domain']):
                    if Provider(old,self.state).tail_path.is_file():
                        raise DirectError('更换域名前，请先移除原网址的 Tailscale 设置。')
                    if Devices(self.state,Provider(old,self.state).domain,None).view()['devices']:
                        raise DirectError('更换域名前，请先在已授权的浏览器中撤销旧域名的授权。')
                configure_direct(self.state, fields)
                self.startup.forget()
            elif action == 'direct_start':
                self.startup.waiting = False
                self.startup.error = ''
                if not self.direct:
                    if not read_config(self.state):
                        raise DirectError('请先设置直连域名。')
                    started_here = not self.gateway
                    self.start(False, backup=True, pairing=True)
                    try:
                        direct = Direct(self.state, self.gateway, qr_for, on_listening=self.startup.listening,
                                        companion=self.shared_tail)
                        direct.start()
                    except Exception:
                        if started_here:
                            self.stop()
                        raise
                    self.direct = direct
                    if not self.tailscale and direct.provider.tail_path.is_file():
                        try:
                            self.start_tailscale_https(restore=True)
                        except (ActionError, DirectError, TailscaleError) as exc:
                            self.tailscale_issue = str(exc)
                        except (OSError, ValueError, KeyError, TypeError):
                            self.tailscale_issue = '未恢复分流，请检查 Tailscale 和原网址证书。'
            elif action == 'direct_stop':
                self.stop_direct()
                self.startup.forget()
            elif action == 'direct_retry' and self.direct:
                self.direct.refresh()
            elif action == 'direct_pair' and live and ((self.direct and self.direct.view()['online'])
                    or (self.shared_tail and not self.shared_tail.problem())):
                live.auth.pair(fields.get('readOnly',False))
            elif action == 'direct_cancel' and live:
                live.auth.cancel()
            elif action in ('direct_approval','direct_revoke','direct_renew'):
                cfg = read_config(self.state)
                if not cfg:
                    raise DirectError('没有可用的设备设置。')
                devices = live.auth if live else Devices(self.state,Provider(cfg,self.state).domain,None)
                if action == 'direct_revoke':
                    devices.revoke(fields.get('id'))
                elif action == 'direct_renew':
                    if self.direct and cfg != self.direct.config:
                        raise DirectError('直连设置与当前入口不一致。')
                    devices.renew(fields.get('id'))
                else:
                    if not live and fields.get('enabled') is not False:
                        raise DirectError('请先开启直连，再授予命令审批权限。')
                    devices.command_approval(fields.get('id'),fields.get('enabled'))
            elif action in ('direct_allow','direct_remove'):
                if action == 'direct_remove' and self.direct:
                    raise DirectError('请先关闭直连入口。')
                ipv6_firewall(action=='direct_allow')
                if action == 'direct_remove':
                    self.startup.forget()
            elif action == 'direct_terms':
                os.startfile(TERMS)
            elif action == 'direct_provider':
                os.startfile('https://www.duckdns.org/' if fields.get('provider')=='duckdns' else 'https://dynv6.com/keys')
            else:
                raise DirectError('当前直连操作不可用，请先确认入口状态。')
        except DirectError as exc:
            raise ActionError(str(exc)) from None

    def start_shared(self, *, automatic=False):
        paths = desktop_paths()
        if not paths or desktop_running(paths[0]):
            raise ActionError('请先从托盘退出 Codex，再点共享启动。')
        if self.shared_launcher is None or self.shared_launcher.poll() is not None:
            # The helper lives as long as Desktop, even if RoamDeck is closed.
            command = [sys.executable, '-I', '-B', str(Path(__file__).with_name('shared_desktop.py'))]
            if automatic:
                command.append('--automatic')
            self.shared_launcher = subprocess.Popen(
                command,
                stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL,
                creationflags=subprocess.CREATE_NO_WINDOW)

    def resume(self, begin, *, logon=False, after_update=False):
        """Private shell launch handshake. Status reads and WebView reloads never start services."""
        prefs = self.startup
        launch = begin and not self.resume_started and (after_update or (logon and prefs.login_shared))
        if begin and not self.resume_started:
            self.resume_started = True
            prefs.waiting = bool(prefs.enabled and prefs.host)
        if not (launch or prefs.waiting or self.share_deadline):
            return False
        try:
            # A sign-in or update launch is local. Neither a saved host nor a working
            # certificate is required. Only the direct branch can open HTTPS.
            if launch or self.share_deadline:
                mode = self.desktop_mode()
                if self.share_deadline:
                    if mode == 'starting' and time.monotonic() < self.share_deadline:
                        return True
                    if mode != 'shared':
                        raise ActionError('共享启动未完成，请检查 Codex 后手动共享启动。')
                    self.share_deadline = 0
                elif mode == 'missing':
                    raise ActionError('未找到 Codex Desktop，请先检查安装。')
                elif mode == 'stopped':
                    self.start_shared(automatic=True)
                    self.share_deadline = time.monotonic() + 55
                    return True
            if not prefs.waiting:
                return False
            s = self.status()
            d = s['direct']
            if d['active']:
                prefs.waiting = False
                return False
            if (not d['configured'] or d['host'] != prefs.host or d['configError'] or d['devicesError']
                    or s['passwordError'] or s['configError'] or s['bridge'] == 'read'):
                raise ActionError('未自动恢复直连。请核对原域名、连接设置和浏览器授权。')
            if d['certStatus'] not in ('valid', 'expiring'):
                raise ActionError('未自动恢复直连。请先手动开启直连，检查或更新 HTTPS 证书。')
            if s['desktop'] == 'missing':
                raise ActionError('未找到 Codex Desktop，无法恢复直连。请先检查安装。')
            if s['desktop'] != 'running' or s['sharingStarted']:
                if prefs.shared and not s['sharingStarted']:
                    self.start_shared(automatic=True)
                    self.share_deadline = time.monotonic() + 55
                return True
            self.direct_action('direct_start', {})
        except ActionError as exc:
            prefs.error = str(exc)
        except (OSError, ValueError):
            prefs.error = '未能完成自动启动，请打开漫游终端检查启动设置。'
        self.share_deadline = 0
        prefs.waiting = False
        return False

    def publish(self):
        config = self.settings.get('account')
        if not config:
            raise ActionError('请先完成 ngrok 首次连接设置')
        if self.tunnel:
            return
        self.start(False)
        if self.gateway.server_address != NGROK_TARGET:
            raise ActionError('外网需要本机 8791 端口。请先排除占用并重启本地桥。')
        domain = config['domain']
        self.gateway.origins[domain] = 'https://' + domain
        self.edge, self.deadline = 'connecting', time.monotonic() + 35
        try:
            child = subprocess.Popen([sys.executable, '-I', '-B', '-u', str(Path(__file__).with_name('ngrok_link.py'))],
                                     stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL,
                                     creationflags=subprocess.CREATE_NO_WINDOW)
            self.tunnel = child
            events = self.edge_events = queue.SimpleQueue()
            def listen():
                try:
                    for line in child.stdout:
                        state = line.strip()
                        if state in (b'online', b'reconnecting', b'failed'):
                            events.put(state.decode('ascii'))
                except (OSError, ValueError):
                    pass
            threading.Thread(target=listen, daemon=True).start()
            child.stdin.write(json.dumps(config).encode() + b'\n')
            child.stdin.flush()
        except OSError:
            self.disconnect()
            raise ActionError('无法启动随包 ngrok 连接器') from None

    def update_edge(self):
        if not self.tunnel:
            return
        while not self.edge_events.empty():
            signal = self.edge_events.get()
            if signal == 'reconnecting' and self.edge == 'connecting':
                continue
            self.edge = signal
        if (self.edge == 'failed' or self.tunnel.poll() is not None or
                (self.edge == 'connecting' and time.monotonic() > self.deadline)):
            self.disconnect()
            self.edge = 'failed'

    def login_locks(self):
        # Use the live gateway's lock and session store, never a second writer.
        if not self.gateway:
            return []
        auth = self.gateway.auth
        with auth.lock:
            return sorted((row for ip, row in auth.auto_blocks.items()
                           if ip not in auth.policy['blocklist'] and
                           (not auth.policy['allowlistEnabled'] or ip in auth.policy['allowlist'])),
                          key=lambda row: row['blockedAt'], reverse=True)

    def unlock_login(self, fields):
        if not self.gateway or self.gateway.read_only:
            raise ActionError('请先以收发模式启动本地桥')
        auth = self.gateway.auth
        with auth.lock:
            row = next((row for row in self.login_locks() if row['id'] == fields.get('id')), None)
            if not row:
                raise ActionError('锁定记录已变化，请重新核对')
            auth.manage({'action': 'unblock', 'ip': row['ip']})

    def desktop_state(self):
        paths = desktop_paths()
        desktop = 'missing' if not paths else 'running' if desktop_running(paths[0]) else 'stopped'
        shared = desktop == 'running' and desktop_shared()
        starting = self.shared_launcher is not None and self.shared_launcher.poll() is None and not shared
        return paths, desktop, shared, starting

    def desktop_mode(self):
        _, desktop, shared, starting = self.desktop_state()
        if shared or starting:
            return 'shared' if shared else 'starting'
        return 'independent' if desktop == 'running' else desktop

    def status(self):
        self.update_edge()
        paths, desktop, shared, starting = self.desktop_state()
        if self.gateway and desktop == 'running':
            self.gateway.native.use_executable(paths[1])
        account = self.settings.get('account', {})
        url = 'https://' + account['domain'] if self.edge == 'online' else ''
        if url and not self.qr:
            self.qr = qr_for(url)
        auth_error = ''
        try:
            auth = self.auth()
        except ActionError as exc:
            auth, auth_error = None, str(exc)
        direct = self.direct_info()
        active = [name for name, enabled in (('direct', direct['active']), ('lan', self.lan), ('tailscale', self.tailscale),
                                             ('ngrok', self.tunnel)) if enabled]
        hosted = bool(self.gateway and isinstance(self.gateway.native, Native)
                      and self.gateway.native.has_hosted_tasks())
        setup = bool(self.settings.get('setup') or auth or direct['configured'] or account or
                     self.settings_error or auth_error or self.lan or self.tailscale)
        blocker = ''
        switching = self.desktop_switch.view()
        if switching.get('running'):
            blocker = '请等 Codex 切换完成。'
        elif hosted:
            blocker = '请先等漫游终端托管的任务完成。'
        elif starting or self.share_deadline:
            blocker = '请等共享启动完成。'
        elif self.startup.waiting:
            blocker = '请先取消正在等待的直连恢复。'
        elif not shared and (active or self.gateway):
            blocker = '请先在下方「本机预览与连接控制」停止全部连接。'
        return {'desktop': desktop, 'shared':shared, 'sharingStarted':starting,
                'desktopSwitch':switching, 'startup':self.startup.view(),
                'update':{**self.updater.view(), 'blocker':blocker},
                'hostedTasks':hosted, 'activeEntries':active,
                'bridge': 'off' if not self.gateway else 'read' if self.gateway.read_only else 'write',
                'edge': self.edge, 'url': url, 'qr': self.qr if url else '', 'setup': setup,
                'locked': self.login_locks(), 'lanChoices': self.lan_choices, 'direct': direct,
                'localPort': self.gateway.server_port if self.gateway else self.port,
                'tailscale': self.tailscale_info(), 'tailscaleError':self.tailscale_issue,
                'lan': {**self.lan.auth.view(), 'url':self.lan.url, 'qr':self.lan.qr,
                        'port':self.lan.server_port, 'network':str(self.lan.interface.network),
                        'address':str(self.lan.interface)} if self.lan else None,
                'hasLogin': bool(auth), 'hasPassword':bool(auth), 'passwordError':auth_error,
                'configError':self.settings_error, 'username': auth.get('username', '') if auth else '',
                'hasNote': (self.state / '首次登录.txt').is_file(),
                'domain': account.get('domain', ''), 'email': account.get('email', ''), 'configured': bool(account or self.settings_error)}

    def dispatch(self, action, fields):
        if not isinstance(fields, dict):
            raise ActionError('设置格式无效')
        if self.updater.state == 'installing' and action != 'status':
            raise ActionError('安装程序已启动。')
        if action in ('startup_begin','startup_logon','startup_update','startup_tick') and not fields:
            if (action in ('startup_begin','startup_logon') and not self.resume_started
                    and self.updater.deferred and not self.gateway and not self.share_deadline
                    and not self.desktop_switch.view().get('running')):
                mode = self.desktop_mode()
                if self.updater.on_launch(logon=action == 'startup_logon',
                                          shared=mode in ('shared','starting') or desktop_shared()):
                    return 'installing'
            return self.resume(action != 'startup_tick', logon=action == 'startup_logon',
                               after_update=action == 'startup_update')
        if action == 'startup_configure':
            try:
                self.startup.configure(fields)
            except ValueError as exc:
                raise ActionError(str(exc)) from None
            except OSError:
                raise ActionError('未能保存启动偏好，请检查当前账户权限和磁盘空间。') from None
        elif action in ('update_check','update_download','update_configure','update_defer','update_full',
                        'update_prepare','update_install'):
            try:
                if action in ('update_prepare','update_install'):
                    snapshot = self.status()
                    if snapshot['update']['blocker']:
                        self.desktop_switch.update_pending = None
                        raise UpdateError(snapshot['update']['blocker'])
                    if snapshot['shared']:
                        token = self.desktop_switch.shared_update(action == 'update_prepare', fields, snapshot)
                        if token:
                            snapshot['updateConfirm'] = token
                            return snapshot
                    else:
                        self.desktop_switch.update_pending = None
                        if action == 'update_prepare' or 'confirm' in fields or desktop_shared():
                            raise UpdateError('共享后台状态已变化，请重新检查。')
                        self.updater.action(action, fields)
                    snapshot['update']['state'] = 'installing'
                    return snapshot
                self.desktop_switch.update_pending = None
                self.updater.action(action, fields)
            except (UpdateError, NotSent) as exc:
                raise ActionError(str(exc)) from None
            except OSError:
                raise ActionError('无法保存更新设置，请检查磁盘和当前用户权限。') from None
        elif action == 'setup':
            self.setup(fields)
        elif action == 'shared_start':
            if fields:
                try:
                    result = self.desktop_switch.request(fields, 'desktop', lambda: None)
                except NotSent as exc:
                    raise ActionError(str(exc)) from None
                status = self.status()
                if 'switchConfirm' in result:
                    status['switchConfirm'] = result['switchConfirm']
                return status
            if self.desktop_switch.view().get('running'):
                raise ActionError('请等 Codex 切换完成。')
            self.start_shared()
        elif isinstance(action,str) and action.startswith('direct_'):
            self.direct_action(action, fields)
        elif action == 'configure':
            self.configure(fields)
        elif action == 'unlock_login':
            self.unlock_login(fields)
        elif action == 'lan_networks':
            self.networks()
        elif action == 'lan_start':
            self.start_lan(fields.get('address'))
        elif action == 'lan_stop':
            self.stop_lan()
        elif action == 'tailscale_start' and not fields:
            self.start_tailscale()
        elif action == 'tailscale_https' and not fields:
            try:
                self.start_tailscale_https()
            except (DirectError, TailscaleError) as exc:
                raise ActionError(str(exc)) from None
        elif action == 'tailscale_admin' and not fields and self.shared_tail:
            os.startfile('https://console.tailscale.com/admin/dns')
        elif action == 'tailscale_stop' and not fields:
            shared = bool(self.shared_tail)
            self.stop_tailscale()
            if shared:
                self.remove_tail_record()
        elif action == 'tailscale_remove' and not fields and not self.tailscale:
            self.remove_tail_record()
        elif action in ('lan_allow', 'lan_remove'):
            self.change_firewall(fields.get('address'), action == 'lan_allow')
        elif action == 'start':
            if type(fields.get('readOnly', False)) is not bool:
                raise ActionError('模式无效')
            self.start(fields.get('readOnly', False))
        elif action == 'stop':
            self.stop()
            try:
                self.startup.forget()
            except DirectError as exc:
                raise ActionError(str(exc)) from None
        elif action == 'publish':
            self.publish()
        elif action == 'disconnect':
            self.disconnect()
        elif action == 'dashboard':
            os.startfile('https://dashboard.ngrok.com/get-started/your-authtoken')
        elif action == 'local_page' and self.gateway:
            if not self.auth() or self.gateway.auth.config.get('mode') != 'password':
                raise ActionError('请先设置本机访问密码')
            os.startfile(f'http://127.0.0.1:{self.gateway.server_port}/')
        elif action == 'bridge_note' and (self.state / '首次登录.txt').is_file():
            os.startfile(str(self.state / '首次登录.txt'))
        elif action != 'status':
            raise ActionError('操作不可用')
        return self.status()


def main():
    host = None
    try:
        for line in sys.stdin.buffer:
            try:
                if len(line) > 8192:
                    raise ActionError('设置内容过长')
                if host is None:
                    host = Host(Path(os.environ['LOCALAPPDATA']) / 'NekoCodexMobile')
                request = json.loads(line)
                value = host.dispatch(request.get('action'), request.get('fields'))
                reply = {'ok': True, 'value': value}
            except ActionError as exc:
                reply = {'ok': False, 'error': str(exc)}
            except Exception:
                reply = {'ok': False, 'error': '本机操作失败，请检查程序文件和当前用户的私有设置。'}
            sys.stdout.buffer.write(json.dumps(reply).encode('ascii') + b'\n')
            sys.stdout.buffer.flush()
    finally:
        if host:
            host.stop()


if __name__ == '__main__':
    main()
