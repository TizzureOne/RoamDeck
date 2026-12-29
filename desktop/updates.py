"""Desktop-only updates. The network supplies signed data, never launch arguments."""
import base64
import hashlib
import json
import os
import re
import subprocess
import tempfile
import threading
import time
from pathlib import Path
from urllib.parse import urljoin, urlsplit


VERSION = '0.27.1'
PUBLIC_KEY = '5c85894cba27654c780d0e3c165e290c4108a20794e44b613b303441fc39726c'
RELEASES = 'https://github.com/TizzureOne/RoamDeck/releases'
FEED = RELEASES + '/latest/download/roamdeck-update.json'
HOSTS = ('github.com', 'release-assets.githubusercontent.com', 'objects.githubusercontent.com')
MAX_MANIFEST = 16384
BUSY = ('checking', 'downloading', 'installing')
DEFAULTS = {'mode':'system', 'proxy':'', 'auto':False}


class UpdateError(ValueError):
    pass


def version_tuple(version):
    if not isinstance(version, str) or not re.fullmatch(r'(?:0|[1-9][0-9]{0,4})(?:\.(?:0|[1-9][0-9]{0,4})){2}', version):
        raise ValueError('Invalid version')
    return tuple(map(int, version.split('.')))


def filename(version):
    return f'RoamDeck-v{version}-Setup-x64.exe'


def canonical(value):
    return json.dumps(value, sort_keys=True, separators=(',', ':'), ensure_ascii=False).encode('utf8')


def digest(path):
    with path.open('rb') as stream:
        return hashlib.file_digest(stream, 'sha256').hexdigest()


def verify(raw):
    from cryptography.exceptions import InvalidSignature
    from cryptography.hazmat.primitives.asymmetric.ed25519 import Ed25519PublicKey
    try:
        if len(raw) > MAX_MANIFEST:
            raise ValueError
        data = json.loads(raw)
        release = data['release']
        signature = base64.b64decode(data['signature'], validate=True)
        Ed25519PublicKey.from_public_bytes(bytes.fromhex(PUBLIC_KEY)).verify(signature, canonical(release))
        if (set(release) != {'version','size','sha256','notes'} or
                type(release['size']) is not int or not 0 < release['size'] <= 256 * 1024 * 1024 or
                not re.fullmatch('[a-f0-9]{64}', release['sha256']) or
                not isinstance(release['notes'], str) or len(release['notes']) > 800):
            raise ValueError
        version_tuple(release['version'])
        return release
    except (KeyError, TypeError, ValueError, RecursionError, InvalidSignature):
        raise UpdateError('更新清单或签名无效。已停止更新，请稍后重试。') from None


def settings(fields):
    if (not isinstance(fields, dict) or set(fields) != set(DEFAULTS) or
            type(fields['auto']) is not bool or fields['mode'] not in ('system','direct','manual')):
        raise UpdateError('请选择更新连接方式。')
    address = ''
    if fields['mode'] == 'manual':
        try:
            value = fields['proxy']
            if not isinstance(value, str) or len(value) > 256 or not re.fullmatch(
                    r'(?:http://)?(?:[a-zA-Z0-9._-]+|\[[0-9a-fA-F:]+\]):[0-9]{1,5}', value.strip()):
                raise ValueError
            address = value.strip().removeprefix('http://')
            if not urlsplit('http://' + address).port:
                raise ValueError
            address = 'http://' + address
        except ValueError:
            raise UpdateError('请填写 HTTP 代理地址和端口，例如 127.0.0.1:7890。请勿填写账号、密码或订阅链接。') from None
    return {**fields, 'proxy':address}


def download(url, config, limit, write):
    import requests
    with requests.Session() as session:
        # No global proxy changes, .netrc credentials or authenticated GitHub session.
        session.trust_env = False
        session.headers.update({'User-Agent':'RoamDeck/' + VERSION, 'Accept-Encoding':'identity'})
        deadline = time.monotonic() + (45 if limit == MAX_MANIFEST else 900)
        for _ in range(6):
            parsed = urlsplit(url)
            if parsed.scheme != 'https' or parsed.netloc not in HOSTS:
                raise UpdateError('下载地址不属于 GitHub 发布服务。已停止更新。')
            proxies = {}
            if config['mode'] == 'system':
                proxies = requests.utils.get_environ_proxies(url)
            elif config['mode'] == 'manual':
                proxies = {'https':config['proxy']}
            with session.get(url, proxies=proxies, timeout=(10, 20), allow_redirects=False, stream=True) as response:
                if response.is_redirect:
                    url = urljoin(url, response.headers['Location'])
                    continue
                if response.status_code != 200:
                    raise UpdateError(f'GitHub 下载失败（HTTP {response.status_code}）。请稍后重试或检查更新代理。')
                count = 0
                for chunk in response.iter_content(128 * 1024):
                    count += len(chunk)
                    if count > limit:
                        raise UpdateError('更新文件大小异常，已停止下载。')
                    if time.monotonic() > deadline:
                        raise UpdateError('下载超时，请重试或调整更新代理。')
                    write(chunk)
                return
        raise UpdateError('GitHub 重定向次数过多。请检查更新代理。')


class Updater:
    def __init__(self, state, atomic):
        self.folder = state / 'updates'
        self.preferences = self.folder / 'settings.json'
        self.manifest = self.folder / 'release.json'
        self.installer = self.folder / 'RoamDeck-Setup-x64.exe'
        self.atomic = atomic
        self.lock = threading.Lock()
        self.config = DEFAULTS.copy()
        self.state = 'idle'
        self.error = ''
        self.release = None
        self.received = 0
        self.checked = 0
        try:
            self.config = settings(json.loads(self.preferences.read_bytes()))
        except FileNotFoundError:
            pass
        except (OSError, ValueError, RecursionError):
            self.error = '无法读取更新设置，请重新保存更新代理。'
        try:
            item = self.saved_release()
            self.checked = int(self.manifest.stat().st_mtime)
            if version_tuple(item['version']) > version_tuple(VERSION):
                self.release = item
                self.state = 'ready' if self.matches(item) else 'available'
        except (OSError, UpdateError):
            pass

    def saved_release(self):
        with self.manifest.open('rb') as stream:
            return verify(stream.read(MAX_MANIFEST + 1))

    def matches(self, item):
        return (self.installer.is_file() and self.installer.stat().st_size == item['size']
                and digest(self.installer) == item['sha256'])

    def view(self):
        with self.lock:
            item = self.release or {}
            return {**self.config, 'current':VERSION, 'state':self.state, 'error':self.error,
                    'version':item.get('version',''), 'notes':item.get('notes',''),
                    'total':item.get('size',0), 'received':self.received, 'checked':self.checked}

    def action(self, action, fields, blocker='', *, restore_shared=False):
        with self.lock:
            if self.state in BUSY:
                raise UpdateError('正在处理更新，请稍候。')
            if action == 'update_configure':
                config = settings(fields)
                self.atomic(self.preferences, canonical(config))
                self.config, self.error = config, ''
                return
            if action in ('update_prepare', 'update_install') and self.state == 'ready':
                if blocker:
                    raise UpdateError(blocker)
                if fields != {'version':self.release['version']}:
                    raise UpdateError('版本已变化，请重新确认。')
                self.verify_installer()
                if action == 'update_prepare':
                    return self.release['sha256']
                return self.install(restore_shared)
            if fields or action not in ('update_check', 'update_download'):
                raise UpdateError('请先检查更新并完成下载。')
            if action == 'update_download' and self.state != 'available':
                raise UpdateError('请先检查更新。')
            previous = self.state
            self.state = 'checking' if action == 'update_check' else 'downloading'
            self.error, self.received = '', 0
            threading.Thread(target=self.work, args=(previous,), name='RoamDeck-update', daemon=True).start()

    def work(self, previous):
        try:
            if self.state == 'checking':
                raw = bytearray()
                download(FEED, self.config, MAX_MANIFEST, raw.extend)
                item = verify(raw)
                if self.release and version_tuple(item['version']) < version_tuple(self.release['version']):
                    raise UpdateError('返回的版本比已检查的版本旧，已保留原更新。')
                newer = version_tuple(item['version']) > version_tuple(VERSION)
                ready = newer and self.matches(item)
                self.atomic(self.manifest, raw)
                with self.lock:
                    self.checked = int(time.time())
                    self.release = item if newer else None
                    self.state = 'ready' if ready else 'available' if newer else 'current'
            else:
                self.fetch_installer()
                with self.lock:
                    self.state = 'ready'
        except Exception as exc:
            # Network errors can include signed URLs and proxy credentials.
            with self.lock:
                self.error = str(exc) if isinstance(exc, UpdateError) else (
                    '更新失败。请检查网络、更新代理和可用磁盘空间后重试。')
                self.state = previous

    def fetch_installer(self):
        item = self.release
        version = item['version']
        url = f'{RELEASES}/download/v{version}/{filename(version)}'
        with tempfile.TemporaryDirectory(dir=self.folder) as tmp:
            staged = Path(tmp) / 'setup.part'
            with staged.open('xb') as out:
                def write(chunk):
                    out.write(chunk)
                    with self.lock:
                        self.received += len(chunk)
                download(url, self.config, item['size'], write)
            if staged.stat().st_size != item['size'] or digest(staged) != item['sha256']:
                raise UpdateError('安装包不完整或校验失败，已丢弃本次下载。请重新下载。')
            os.replace(staged, self.installer)

    def verify_installer(self):
        try:
            item = self.saved_release()
            if (item != self.release or version_tuple(item['version']) <= version_tuple(VERSION)
                    or not self.matches(item)):
                raise UpdateError()
        except (OSError, UpdateError):
            self.state = 'available'
            raise UpdateError('安装包或签名已变化，请重新检查并下载。') from None

    def install(self, restore_shared):
        args = [str(self.installer), '/ROAMDECKUPDATE=1']
        if restore_shared:
            # Only the local host can request this after a confirmed graceful exit.
            args.extend(['/ROAMDECKSHARED=1', '/SILENT', '/NORESTART'])
        try:
            subprocess.Popen(args, cwd=self.folder,
                             stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
        except OSError:
            raise UpdateError('无法启动安装程序，请检查 Windows 的运行提示后重试。') from None
        self.state = 'installing'
