import http.client
import io
import json
import secrets
import socket
import subprocess
import sys
import tempfile
import threading
import time
import unittest
from email.message import Message
from pathlib import Path
from unittest.mock import Mock, patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / 'desktop'))
from desktop_host import ActionError, Host
from mobile import Handler
from native import NativeError
from vendor.bridge_auth import Auth, LoginRejected
from windows_runtime import kernel


class DesktopPackageUpdate(unittest.TestCase):
    def setUp(self):
        folder = tempfile.TemporaryDirectory()
        self.addCleanup(folder.cleanup)
        self.root = Path(folder.name)
        self.host = Host(self.root / 'state', port=0)
        self.addCleanup(self.host.stop)
        self.running = None
        self.packages = []

        # Substitute Windows package registration and the desktop process list.
        # Use real files so an in-use old CLI can outlive its package.
        def installed(family, count, names, length, buf):
            count._obj.value = len(self.packages)
            length._obj.value = sum(len(name)+1 for name in self.packages)
            if names is None:
                return 122 if self.packages else 0
            for i, name in enumerate(self.packages):
                names[i] = name
            return 0

        def location(name, length, buf):
            path = str(self.root / name)
            length._obj.value = len(path)+1
            if buf is None:
                return 122
            buf.value = path
            return 0

        self.enterContext(patch.object(kernel, 'GetPackagesByPackageFamily', side_effect=installed))
        self.enterContext(patch.object(kernel, 'GetPackagePathByFullName', side_effect=location))
        check = self.enterContext(patch('desktop_host.desktop_running', side_effect=lambda exe: exe == self.running))
        self.enterContext(patch('windows_runtime.desktop_running', check))

    def install(self, name, launcher):
        root = self.root / name
        (root / 'app/resources').mkdir(parents=True)
        (root / 'app/resources/codex.exe').touch()
        (root / 'AppxManifest.xml').write_text(
            f'<Package><Applications><Application Id="App" Executable="app/{launcher}"/></Applications></Package>',
            encoding='utf8')
        self.packages = [name]
        self.running = root / 'app' / launcher
        self.running.touch()
        return root

    def test_open_window_follows_codex_update_even_while_previous_cli_exists(self):
        old = self.install('old', 'Codex.exe')
        self.assertEqual(self.host.status()['desktop'], 'running')
        self.running.unlink()
        (old / 'AppxManifest.xml').unlink()
        self.install('new', 'ChatGPT.exe')
        self.assertEqual(self.host.status()['desktop'], 'running')
        self.running = None
        self.assertEqual(self.host.status()['desktop'], 'stopped')
        self.packages = []
        self.assertEqual(self.host.status()['desktop'], 'missing')

    def test_incomplete_package_does_not_hide_a_working_desktop(self):
        old = self.install('old', 'Codex.exe')
        new = self.install('new', 'ChatGPT.exe')
        self.packages = ['old', 'new']
        (old / 'AppxManifest.xml').unlink()
        self.assertEqual(self.host.status()['desktop'], 'running')
        (old / 'AppxManifest.xml').write_text('<Package>', encoding='utf8')
        self.assertEqual(self.host.status()['desktop'], 'running')
        (new / 'app/ChatGPT.exe').unlink()
        self.assertEqual(self.host.status()['desktop'], 'missing')

    def test_running_package_wins_when_both_versions_are_registered(self):
        self.install('old', 'Codex.exe')
        self.install('new', 'ChatGPT.exe')
        self.packages = ['old', 'new']
        self.assertEqual(self.host.status()['desktop'], 'running')
        self.running = self.root / 'new/app/resources/codex.exe'
        self.assertEqual(self.host.status()['desktop'], 'stopped')

    def test_new_connections_use_updated_cli_without_restarting_the_bridge(self):
        self.install('old', 'Codex.exe')
        self.host.setup({'password': secrets.token_urlsafe(16)})
        self.host.start()
        port = self.host.status()['localPort']
        new = self.install('new', 'ChatGPT.exe')
        status = self.host.status()
        self.assertEqual((status['desktop'], status['bridge'], status['localPort']), ('running', 'write', port))
        reader = self.host.gateway.native
        for connection in (reader, reader.shared):
            with patch('native.subprocess.Popen', side_effect=FileNotFoundError) as launch:
                with self.assertRaises(NativeError):
                    connection.list()
                self.assertEqual(Path(launch.call_args.args[0][0]), new / 'app/resources/codex.exe')


class DesktopEndpointLifecycle(unittest.TestCase):
    def test_early_rejection_reads_only_small_bodies_and_never_prefetches_large_files(self):
        for path, length, consumed in (('/api/threads/test/decide', 82, 82),
                                        ('/api/attachments', 100001, 0)):
            source = io.BytesIO(b'x' * length)
            req = Mock(path=path, headers=Message(), rfile=source)
            req.headers['Content-Length'] = str(length)
            def reject(write):
                self.assertTrue(write)
                self.assertEqual(source.tell(), consumed)
                if consumed:
                    self.assertEqual(req.rfile.read(), b'x' * length)
            req.dispatch.side_effect = reject
            Handler.do_POST(req)
            req.dispatch.assert_called_once_with(True)
            self.assertIs(req.rfile, source)

    def test_stop_does_not_wait_for_unused_browser_connections(self):
        ready = threading.Event()
        setup = Handler.setup
        def connected(request):
            setup(request)
            ready.set()
        with tempfile.TemporaryDirectory() as directory, patch.object(Handler, 'setup', connected):
            host = Host(Path(directory) / 'state', port=0)
            host.setup({'password':secrets.token_urlsafe(16)})
            with patch('desktop_host.desktop_paths',return_value=(None,Path(sys.executable))), \
                    patch('desktop_host.desktop_running',return_value=True):
                host.start()
            worker = threading.Thread(target=host.stop)
            try:
                with socket.create_connection(host.gateway.server_address,timeout=3):
                    self.assertTrue(ready.wait(3))
                    worker.start()
                    worker.join(1.5)
                    self.assertFalse(worker.is_alive(),'unused browser connection stalled Stop')
            finally:
                if worker.ident:
                    worker.join(3)
                host.stop()

    def test_unlock_is_local_explicit_and_limited_to_the_selected_automatic_block(self):
        with tempfile.TemporaryDirectory() as directory:
            host = Host(Path(directory) / 'state')
            host.setup({'password': secrets.token_urlsafe(16)})
            auth = Auth(host.auth(), host.state)
            address = '192.0.2.20'
            other = '192.0.2.21'
            host.gateway = Mock(read_only=False, auth=auth)
            for ip in [address, other]:
                for _ in range(auth.MAX_FAILURES):
                    with self.assertRaises(LoginRejected):
                        auth.login('nobody', 'wrong', ip)
            with patch('desktop_host.desktop_paths', return_value=None):
                locks = host.status()['locked']
                self.assertEqual({row['ip'] for row in locks}, {address,other})
                key = next(row['id'] for row in locks if row['ip'] == address)
                with self.assertRaises(ActionError):
                    host.dispatch('unlock_login', {'id':'stale'})
                self.assertFalse(auth.permitted(address))
                host.dispatch('unlock_login', {'id':key})
                self.assertTrue(Auth(host.auth(),host.state).permitted(address))
                self.assertFalse(auth.permitted(other))
                auth.manage({'action':'save','policy':{'blocklist':[other]}})
                with self.assertRaises(ActionError):
                    host.dispatch('unlock_login', {'id':auth.auto_blocks[other]['id']})
                self.assertFalse(auth.permitted(other))
                self.assertIn(other,auth.policy['blocklist'])

    def test_invalid_first_password_does_not_create_login(self):
        with tempfile.TemporaryDirectory() as directory:
            host = Host(Path(directory) / 'state')
            with self.assertRaises(ActionError):
                host.setup({'password':' '*20})
            self.assertIsNone(host.auth())

    def test_stopped_forwarder_removes_public_address_and_qr_but_keeps_local_bridge(self):
        with tempfile.TemporaryDirectory() as directory:
            host = Host(Path(directory) / 'state')
            domain = 'disposable.ngrok-free.dev'
            local = {'127.0.0.1:8791': 'http://127.0.0.1:8791'}
            host.settings = {'account': {'domain':domain, 'email':'owner@example.invalid'}}
            host.gateway = Mock(read_only=False, origins={**local, domain:'https://'+domain}, auth=Auth({}))
            host.tunnel = Mock()
            host.tunnel.poll.return_value = None
            with patch('desktop_host.desktop_paths', return_value=None), patch('desktop_host.qr_for', return_value='qr'):
                host.edge_events.put('online')
                self.assertEqual(host.status()['url'], 'https://' + domain)
                host.edge_events.put('reconnecting')
                self.assertEqual(host.status()['qr'], '')
                self.assertEqual(host.status()['activeEntries'], ['ngrok'])
                host.edge_events.put('online')
                self.assertEqual(host.status()['qr'], 'qr')
                host.tunnel.poll.return_value = 1
                status = host.status()
                self.assertEqual((status['edge'], status['url'], status['qr']), ('failed', '', ''))
                self.assertEqual(status['activeEntries'], [])
                self.assertEqual(host.gateway.origins, local)
                self.assertEqual(status['bridge'], 'write')
                self.assertIsNone(host.tunnel)

    def test_cancel_and_timeout_close_only_the_owned_child(self):
        # This tests a synthetic tunnel worker, independent of Store package registration.
        self.enterContext(patch('desktop_host.desktop_paths', return_value=(None, Path(sys.executable))))
        self.enterContext(patch('desktop_host.desktop_running', return_value=True))
        real_popen = subprocess.Popen
        password, token = secrets.token_urlsafe(32), secrets.token_urlsafe(32)
        domain = 'disposable.ngrok-free.dev'
        def offline_worker(argv, **kwargs):
            self.assertEqual(Path(argv[-1]).name, 'ngrok_link.py')
            self.assertNotIn(token, ' '.join(argv))
            return real_popen([sys.executable, '-I', '-c', 'import sys;sys.stdin.buffer.read()'], **kwargs)
        def request(path, origin, payload=None):
            conn = http.client.HTTPConnection('127.0.0.1', host.gateway.server_port, timeout=5)
            try:
                conn.request('POST' if payload is not None else 'GET', path,
                             json.dumps(payload).encode() if payload is not None else None,
                             {'Host': domain, 'Origin': origin, 'Content-Type': 'application/json'})
                response = conn.getresponse()
                response.read()
                return response.status, response.getheader('Set-Cookie', '')
            finally:
                conn.close()
        with tempfile.TemporaryDirectory() as directory:
            host = Host(Path(directory) / 'state',port=0)
            try:
                host.setup({'password':password})
                host.configure({'email':'owner@example.invalid','domain':domain,'token':token})
                host.start(False)
                with self.assertRaises(ActionError):
                    host.publish()
                with patch('desktop_host.NGROK_TARGET',host.gateway.server_address), \
                        patch('desktop_host.subprocess.Popen', offline_worker):
                    host.publish()
                    child = host.tunnel
                    self.assertEqual(host.status()['edge'], 'connecting')
                    self.assertEqual(host.status()['url'], '')
                    self.assertEqual(request('/api/threads', 'https://' + domain)[0], 401)
                    login = {'username':'admin','password':password}
                    self.assertEqual(request('/api/login', 'https://invalid.example', login)[0], 403)
                    status, cookie = request('/api/login', 'https://' + domain, login)
                    self.assertEqual(status, 200)
                    for flag in ('Secure','HttpOnly','SameSite=Strict'):
                        self.assertIn(flag, cookie)
                    host.disconnect()
                    self.assertIsNotNone(child.poll())
                    self.assertIsNotNone(host.gateway)
                    self.assertEqual(request('/api/threads','https://'+domain)[0], 403)
                    host.publish()
                    child = host.tunnel
                    host.deadline = time.monotonic() - 1
                    self.assertEqual(host.status()['edge'], 'failed')
                    self.assertIsNotNone(child.poll())
                    self.assertEqual(set(host.gateway.origins), {'127.0.0.1:'+str(host.gateway.server_port)})
            finally:
                host.stop()
