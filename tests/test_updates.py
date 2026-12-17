"""Offline publisher, proxy, download and installation checks using an ephemeral key."""
import base64
import hashlib
import json
import sys
import tempfile
import threading
import time
import unittest
from pathlib import Path
from unittest.mock import MagicMock, patch

from cryptography.hazmat.primitives.asymmetric.ed25519 import Ed25519PrivateKey

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / 'desktop'))
import updates
from desktop_host import Host, ActionError, atomic
from updates import UpdateError, Updater


class UpdateTests(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.folder = Path(temp.name)
        self.key = Ed25519PrivateKey.generate()
        self.enterContext(patch.object(updates, 'PUBLIC_KEY', self.key.public_key().public_bytes_raw().hex()))
        self.file = b'MZ fixture only'
        self.item = {'version':'9.1.0', 'sha256':hashlib.sha256(self.file).hexdigest(),
                     'size':len(self.file), 'notes':'更新说明'}
        self.up = Updater(self.folder, atomic)
        self.opened = self.enterContext(patch('updates.subprocess.Popen'))

    def sign(self, **changes):
        release = {**self.item, **changes}
        signature = base64.b64encode(self.key.sign(updates.canonical(release))).decode()
        return updates.canonical({'release':release, 'signature':signature})

    def transfer(self, action, data):
        def fetch(url, config, limit, write):
            write(data[:2])
            write(data[2:])

        with patch('updates.download', side_effect=fetch) as network:
            self.up.action(action, {})
            until = time.monotonic() + 3
            while self.up.view()['state'] in updates.BUSY and time.monotonic() < until:
                time.sleep(.005)
            self.assertNotIn(self.up.view()['state'], updates.BUSY)
            self.assertEqual(network.call_count, 1)
            return network.call_args.args[0]

    def ready(self):
        self.assertEqual(self.transfer('update_check', self.sign()), updates.FEED)
        self.assertEqual(self.up.state, 'available')
        url = self.transfer('update_download', self.file)
        self.assertEqual(url, updates.RELEASES + '/download/v9.1.0/RoamDeck-v9.1.0-Setup-x64.exe')
        self.assertEqual(self.up.view()['received'], len(self.file))
        self.assertEqual(self.up.state, 'ready')
        self.opened.assert_not_called()

    def test_version_contract_and_signed_fields(self):
        version = json.loads((ROOT/'desktop/src-tauri/tauri.conf.json').read_text('utf8'))['version']
        self.assertEqual(version, updates.VERSION)
        self.assertIn('v'+version, (ROOT/'desktop/ui/index.html').read_text('utf8'))
        self.assertGreater(updates.version_tuple('1.10.0'), updates.version_tuple('1.9.2'))
        self.assertEqual(updates.verify(self.sign()), self.item)
        for raw in (b'{}', b'bad', b'[]', self.sign(version='../foo'), self.sign(version='01.1.2'),
                    self.sign(size=True), self.sign(size=10**9), self.sign(sha256='missing'),
                    self.sign(url='https://evil.example.test/'), self.sign().replace(b'9.1.0', b'9.2.0')):
            with self.assertRaises(UpdateError):
                updates.verify(raw)
        with patch.object(updates, 'PUBLIC_KEY', '00'*32), self.assertRaises(UpdateError):
            updates.verify(self.sign())

    def test_no_downgrades_or_rollback_of_ready_download(self):
        for v in ('0.0.1', updates.VERSION):
            self.transfer('update_check', self.sign(version=v))
            self.assertEqual(self.up.state, 'current')
            with self.assertRaises(UpdateError):
                self.up.action('update_download', {})
        self.ready()
        self.transfer('update_check', self.sign(version='0.0.1'))
        self.assertEqual(self.up.state, 'ready')
        self.assertTrue(self.up.error)
        self.assertEqual(Updater(self.folder, atomic).state, 'ready')

    def test_partial_and_tampered_download(self):
        self.transfer('update_check', self.sign())
        for data in (b'', self.file[:-1], b'x'+self.file[1:]):
            self.transfer('update_download', data)
            self.assertTrue(self.up.error)
            self.assertFalse(self.up.installer.exists())
            self.assertEqual(self.up.state, 'available')
        self.opened.assert_not_called()

    def test_reverify_on_install_after_restart_and_check_version(self):
        self.ready()
        up = Updater(self.folder, atomic)
        self.assertEqual(up.state, 'ready')
        for fields in ({}, {'version':'9.2.0'}, {'version':'9.1.0','url':'garbage'}):
            with self.assertRaises(UpdateError):
                up.action('update_install', fields)
        up.installer.write_bytes(b'!'+self.file[1:])
        with self.assertRaises(UpdateError):
            up.action('update_install', {'version':'9.1.0'})
        self.opened.assert_not_called()
        self.assertEqual(up.state, 'available')
        self.ready()
        self.up.manifest.write_bytes(b'{}')
        with self.assertRaises(UpdateError):
            self.up.action('update_install', {'version':'9.1.0'})
        self.opened.assert_not_called()

    def test_desktop_gates_install_and_does_not_stop_shared_tasks(self):
        self.ready()
        host = Host(self.folder)
        self.addCleanup(host.stop)
        self.enterContext(patch('desktop_host.desktop_paths', return_value=(None, None)))
        self.enterContext(patch('desktop_host.desktop_running', return_value=True))
        shared = self.enterContext(patch('desktop_host.desktop_shared', return_value=True))
        fields = {'version':self.item['version']}
        with self.assertRaisesRegex(ActionError, '共享'):
            host.dispatch('update_install', fields)
        shared.return_value = False
        gateway = MagicMock()
        with patch.object(host, 'gateway', gateway), patch.object(host, 'login_locks', return_value=[]):
            with self.assertRaisesRegex(ActionError, '停止全部'):
                host.dispatch('update_install', fields)
            gateway.shutdown.assert_not_called()
        self.opened.assert_not_called()
        result = host.dispatch('update_install', fields)
        self.assertEqual(result['update']['state'], 'installing')
        self.assertEqual(self.opened.call_args.args[0],[str(self.up.installer),'/ROAMDECKUPDATE=1'])
        with self.assertRaises(ActionError):
            host.dispatch('shared_start', {})
        self.opened.assert_called_once()

    def test_proxy_validation_persistence_and_no_proxy_credentials(self):
        for value in ('http://user:pass@host:12','https://host:123','socks5://host:80',
                      'host:0', '127.0.0.1:70000','host', None, 'x:80/path','x:80?q', 'x:8\nbad'):
            with self.assertRaises(UpdateError):
                self.up.action('update_configure', {'mode':'manual','auto':True,'proxy':value})
        self.assertFalse(self.up.preferences.exists())
        for value in ('127.0.0.1:7890', '[::1]:1234', 'localhost:80'):
            self.up.action('update_configure', {'mode':'manual','auto':True,'proxy':value})
            stored = Updater(self.folder, atomic).view()
            self.assertEqual(stored['proxy'],'http://'+value)
            self.assertTrue(stored['auto'])
        self.up.action('update_configure', {'mode':'direct','auto':False,'proxy':'unused'})
        self.assertEqual(self.up.view()['proxy'],'')

    def test_redirect_policy_system_and_manual_proxy(self):
        proxy = 'http://localhost:9876'
        for mode in ('manual', 'direct', 'system'):
            with patch('requests.Session') as cls, patch('requests.utils.get_environ_proxies',
                    return_value={'https':proxy}) as auto:
                session = cls.return_value.__enter__.return_value
                res = session.get.return_value.__enter__.return_value
                res.is_redirect = True
                res.headers = {'Location':'http://github.com/untrusted'}
                with self.assertRaises(UpdateError):
                    updates.download(updates.FEED, {'mode':mode,'proxy':proxy}, 10, bytes)
                self.assertEqual(auto.called, mode=='system')
                session.get.assert_called_once()
                self.assertFalse(session.trust_env)
                args = session.get.call_args.kwargs
                self.assertEqual(args['proxies'],{} if mode=='direct' else {'https':proxy})
                self.assertFalse(args['allow_redirects'])
                for url in ('https://evil.example.test/file','https://github.com@evil.example.test/file'):
                    with self.assertRaises(UpdateError):
                        updates.download(url, self.up.config, 10, bytes)
                res.is_redirect = False
                res.status_code = 200
                res.iter_content.return_value = [b'x'*11]
                with self.assertRaisesRegex(UpdateError,'大小'):
                    updates.download(updates.FEED, self.up.config, 10, bytes)

    def test_network_failure_is_redacted_and_does_not_lock_host(self):
        done = threading.Event()
        def wait(*args):
            done.wait(2)
            raise OSError('secret-proxy')
        with patch('updates.download',side_effect=wait):
            self.up.action('update_check', {})
            try:
                self.assertEqual(self.up.view()['state'],'checking')
                with self.assertRaises(UpdateError):
                    self.up.action('update_check', {})
            finally:
                done.set()
            until = time.monotonic()+3
            while self.up.view()['state']=='checking' and time.monotonic()<until:
                time.sleep(.005)
        self.assertEqual(self.up.state,'idle')
        self.assertTrue(self.up.error)
        self.assertNotIn('secret-proxy', self.up.error)
