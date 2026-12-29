"""Offline publisher, proxy, download and installation checks using an ephemeral key."""
import base64
import contextlib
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
from native import Native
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

    def shared_host(self):
        self.ready()
        self.host = Host(self.folder)
        self.addCleanup(self.host.stop)
        self.mode = 'shared'
        self.paths = (Path('fake/ChatGPT.exe'), Path('fake/codex.exe'))
        self.enterContext(patch('desktop_host.desktop_paths', return_value=self.paths))
        self.enterContext(patch('desktop_host.desktop_running', side_effect=lambda _: self.mode != 'stopped'))
        self.enterContext(patch('desktop_host.desktop_shared', side_effect=lambda: self.mode == 'shared'))
        self.identity = self.enterContext(patch('desktop_switch.desktop_identity', return_value=(47, 15, 29)))
        self.quit = self.enterContext(patch('desktop_switch.request_desktop_exit',
                                            side_effect=lambda _: setattr(self, 'mode', 'stopped')))
        self.check = self.enterContext(patch('desktop_switch.check_shared_tasks'))
        self.restart = self.enterContext(patch.object(self.host, 'start_shared'))
        self.version = {'version':self.item['version']}

    def prepare(self):
        reply = self.host.dispatch('update_prepare', self.version)
        self.assertEqual(reply['update']['state'], 'ready')
        self.assertNotIn('updateConfirm', self.host.status())
        return {**self.version, 'confirm':reply['updateConfirm']}

    def test_shared_update_checks_twice_only_exits_on_bound_confirmation(self):
        self.shared_host()
        self.assertFalse(self.host.status()['update']['blocker'])
        with self.assertRaisesRegex(ActionError, '共享'):
            self.host.dispatch('update_install', self.version)
        fields = self.prepare()
        self.quit.assert_not_called()
        self.opened.assert_not_called()
        result = self.host.dispatch('update_install', fields)
        self.assertEqual(result['update']['state'], 'installing')
        self.assertEqual(self.check.call_count, 2)
        self.quit.assert_called_once_with(self.identity.return_value)
        self.opened.assert_called_once()
        self.assertEqual(self.opened.call_args.args[0],
                         [str(self.up.installer),'/ROAMDECKUPDATE=1','/ROAMDECKSHARED=1','/SILENT','/NORESTART'])
        self.restart.assert_not_called()
        with self.assertRaises(ActionError):
            self.host.dispatch('update_install', fields)

    def test_task_starting_during_confirmation_protects_shared_desktop(self):
        from native import NotSent
        self.shared_host()
        fields = self.prepare()
        self.check.side_effect = NotSent('有任务')
        with self.assertRaisesRegex(ActionError, '有任务'):
            self.host.dispatch('update_install', fields)
        self.check.side_effect = None
        with self.assertRaises(ActionError):
            self.host.dispatch('update_install', fields)
        self.assertFalse(self.host.desktop_switch.view().get('running'))
        self.assertEqual(self.host.updater.state, 'ready')
        self.quit.assert_not_called()
        self.opened.assert_not_called()

    def test_stale_changed_or_forged_confirmations_and_changed_installer_never_close(self):
        self.shared_host()
        for event in ('expiry','identity','independent','unexpected','version','nonce','hosted','switch','tampered'):
            with self.subTest(event=event):
                self.identity.return_value = (47, 15, 29)
                self.mode = 'shared'
                fields = self.prepare()
                with contextlib.ExitStack() as stack:
                    if event == 'expiry':
                        stack.enter_context(patch('desktop_switch.time.monotonic', return_value=time.monotonic()+70))
                    if event == 'identity': self.identity.return_value = (47, 91, 2)
                    if event == 'independent': self.mode = 'independent'
                    if event == 'unexpected': fields['pid'] = 47
                    if event == 'version': fields['version'] = '9.1.1'
                    if event == 'nonce': fields['confirm'] = 'invalid'
                    if event == 'hosted':
                        gateway = MagicMock()
                        gateway.native = MagicMock(spec=Native)
                        gateway.native.has_hosted_tasks.return_value = True
                        stack.enter_context(patch.object(self.host,'gateway',gateway))
                        stack.enter_context(patch.object(self.host,'login_locks',return_value=[]))
                    if event == 'switch':
                        stack.enter_context(patch.object(self.host.desktop_switch,'view',return_value={'running':True}))
                    if event == 'tampered': self.up.installer.write_bytes(b'changed')
                    with self.assertRaises(ActionError):
                        self.host.dispatch('update_install', fields)
                self.quit.assert_not_called()
                self.opened.assert_not_called()

    def test_changed_installer_during_last_task_check_does_not_close_desktop(self):
        self.shared_host()
        fields = self.prepare()
        self.check.side_effect = lambda _: self.up.installer.write_bytes(b'changed')
        with self.assertRaisesRegex(ActionError, '安装包'):
            self.host.dispatch('update_install', fields)
        self.assertFalse(self.host.desktop_switch.view().get('running'))
        self.quit.assert_not_called()
        self.opened.assert_not_called()

    def test_shared_exit_refused_or_incomplete_never_launches_setup(self):
        self.shared_host()
        self.quit.side_effect = OSError('private-path')
        with self.assertRaisesRegex(ActionError, '退出') as caught:
            self.host.dispatch('update_install', self.prepare())
        self.assertNotIn('private-path',str(caught.exception))
        self.restart.assert_not_called()
        self.opened.assert_not_called()
        self.assertEqual(self.host.updater.state, 'ready')

    def test_installer_failure_attempts_to_restore_only_the_desktop_we_closed(self):
        self.shared_host()
        self.opened.side_effect = OSError('cannot start')
        with self.assertRaisesRegex(ActionError, '安装程序'):
            self.host.dispatch('update_install', self.prepare())
        self.quit.assert_called_once()
        self.restart.assert_called_once_with(automatic=True)
        self.assertEqual(self.host.updater.state, 'ready')

    def test_restore_failure_after_setup_launch_error_suggests_manual_restart(self):
        self.shared_host()
        self.opened.side_effect = OSError('cannot start')
        self.restart.side_effect = OSError('cannot resume')
        with self.assertRaisesRegex(ActionError, '手动共享启动'):
            self.host.dispatch('update_install', self.prepare())
        self.assertFalse(self.host.desktop_switch.view().get('running'))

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
