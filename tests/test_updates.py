"""Offline publisher, proxy, download and installation checks using an ephemeral key."""
import ast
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
sys.path.insert(0, str(ROOT / 'deploy'))
from sign_update import signed_manifest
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

    def patch_feed(self):
        self.patch_bytes = b'MZ patch'
        self.patch_item = {'sha256':hashlib.sha256(self.patch_bytes).hexdigest(),
                           'size':len(self.patch_bytes), 'base':'1'*64}
        return signed_manifest(self.key, self.item, self.patch_item)

    def patch_ready(self, *, compatible=True):
        self.location = self.enterContext(patch('updates.installed_folder', return_value=self.folder))
        self.compatible = self.enterContext(patch('updates.compatible', return_value=compatible))
        self.transfer('update_check', self.patch_feed())
        self.assertEqual(self.up.view()['incremental'], compatible)
        data = self.patch_bytes if compatible else self.file
        self.assertEqual(self.up.view()['total'], len(data))
        filename = updates.filename(self.item['version'], incremental=compatible)
        self.assertEqual(self.transfer('update_download', data), updates.RELEASES+'/download/v9.1.0/'+filename)
        self.assertEqual(self.up.state, 'ready')
        self.opened.assert_not_called()

    def test_patch_and_release_are_bound_but_legacy_signature_is_preserved(self):
        raw = self.patch_feed()
        doc = json.loads(raw)
        self.assertEqual(json.loads(self.sign()),{k:doc[k] for k in ('signature','release')})
        self.assertEqual(updates.verify(raw), {**self.item,'patch':self.patch_item})
        for edit in (dict(patchSignature=None),dict(patch={**self.patch_item,'base':'2'*64}),
                     json.loads(self.sign(version='9.1.1'))):
            with self.assertRaises(UpdateError):
                updates.verify(updates.canonical({**doc, **edit}))
        for edit in (dict(url='https://example.test'),dict(size=True),dict(size=0),
                     dict(size=self.item['size']),dict(base='local'),dict(sha256=self.item['sha256'])):
            with self.assertRaises(UpdateError):
                signed_manifest(self.key,self.item,{**self.patch_item,**edit})

    def test_installed_files_and_layout_gate_patches_without_touching_legacy_extras(self):
        root = self.folder/'Programs/RoamDeck'
        names = ['RoamDeck.exe','runtime/python.exe','runtime/pythonw.exe','bridge/shared_desktop.py',
                 'bridge/server_host.py','bridge/updates.py','bridge/web/index.html']
        for name in names + ['unins000.exe','unins000.dat','runtime/packages/acme/_internal/tests/legacy']:
            p = root/name
            p.parent.mkdir(parents=True,exist_ok=True)
            p.write_bytes(name.encode())
        def save():
            (root/'SHA256SUMS.txt').write_text(''.join(updates.digest(root/n)+'  '+n+'\n' for n in names))
        save()
        base = updates.patch_base(updates.patch_plan(root))
        self.assertTrue(updates.compatible(root,base))
        (root/'bridge/web/index.html').write_bytes(b'change')
        self.assertFalse(updates.compatible(root,base))
        save()
        self.assertTrue(updates.compatible(root,base))
        (root/'runtime/python.exe').write_bytes(b'changed runtime')
        save()
        self.assertFalse(updates.compatible(root,base))
        (root/'SHA256SUMS.txt').write_text('0'*64+'  ../unsafe\n')
        self.assertFalse(updates.compatible(root,base))

    def test_no_shared_launcher_import_is_a_patch_target(self):
        # Running launcher scripts must retain their whole local dependency tree.
        todo, visited = ['shared_desktop','server_host'], set()
        while todo:
            module = todo.pop()
            if module in visited:
                continue
            visited.add(module)
            for path in [ROOT/'desktop'/(module+'.py'),ROOT/(module+'.py')]:
                if not path.is_file():
                    continue
                self.assertNotIn('bridge/'+path.name, updates.PATCH_FILES)
                for node in ast.walk(ast.parse(path.read_text('utf8'))):
                    if isinstance(node, ast.ImportFrom) and node.module:
                        todo.append(node.module.split('.')[0])
                    if isinstance(node, ast.Import):
                        todo.extend(alias.name.split('.')[0] for alias in node.names)
        self.assertIn('native', visited)

    def shared_host(self, *, incremental=False):
        if incremental:
            self.patch_ready()
        else:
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

    def test_shared_patch_leaves_live_turns_and_queues_on_their_original_server(self):
        self.shared_host(incremental=True)
        self.check.side_effect = AssertionError('must not enumerate or stop live turns')
        fields = self.prepare()
        result = self.host.dispatch('update_install',fields)
        self.assertEqual(result['update']['state'],'installing')
        self.assertEqual(self.opened.call_args.args[0],[str(self.up.installer),'/ROAMDECKUPDATE=1','/SILENT','/NORESTART'])
        self.assertIn('Patch', self.up.installer.name)
        self.quit.assert_not_called()
        self.restart.assert_not_called()

    def test_shared_patch_rejects_hosted_turns_replacement_and_mode_changes(self):
        self.shared_host(incremental=True)
        fields = self.prepare()
        bridge = MagicMock()
        bridge.native = MagicMock(spec=Native)
        bridge.native.has_hosted_tasks.return_value=True
        with patch.object(self.host,'gateway',bridge), patch.object(self.host,'login_locks',return_value=[]):
            with self.assertRaisesRegex(ActionError,'托管'):
                self.host.dispatch('update_install',fields)
        with self.assertRaises(ActionError):
            self.host.dispatch('update_install',fields)
        fields = self.prepare()
        self.compatible.return_value=False
        with self.assertRaisesRegex(ActionError,'已变化'):
            self.host.dispatch('update_install',fields)
        self.compatible.return_value=True
        self.host.updater=Updater(self.folder,atomic)
        fields=self.prepare()
        self.host.updater.installer.write_bytes(b'tampered')
        with self.assertRaisesRegex(ActionError,'已变化'):
            self.host.dispatch('update_install',fields)
        self.quit.assert_not_called()
        self.opened.assert_not_called()

    def test_deferral_is_reversible_and_consumed_once_only_on_native_startup(self):
        self.shared_host(incremental=True)
        host=self.host
        prefs={**self.version,'enabled':True}
        host.dispatch('update_defer',prefs)
        self.assertTrue(Updater(self.folder,atomic).view()['deferred'])
        self.assertFalse(host.dispatch('startup_tick',{}))
        with self.assertRaises(ActionError):
            host.dispatch('update_prepare',self.version)
        self.opened.assert_not_called()
        host.dispatch('update_defer',{**self.version,'enabled':False})
        self.assertFalse(Updater(self.folder,atomic).view()['deferred'])
        host.dispatch('update_defer',prefs)
        restarted=Host(self.folder)
        self.addCleanup(restarted.stop)
        self.assertEqual(restarted.dispatch('startup_logon',{}),'installing')
        self.assertFalse(Updater(self.folder,atomic).view()['deferred'])
        self.opened.assert_called_once()
        self.assertEqual(self.opened.call_args.args[0],[str(self.up.installer),'/ROAMDECKUPDATE=1',
                                                        '/ROAMDECKLOGON=1','/SILENT','/NORESTART'])
        self.quit.assert_not_called()
        self.check.assert_not_called()

    def test_deferred_full_install_waits_for_shared_helpers_without_closing_them(self):
        self.patch_ready(compatible=False)
        self.up.action('update_defer',{'version':self.item['version'],'enabled':True})
        self.assertFalse(self.up.on_launch(logon=False,shared=True))
        self.assertTrue(self.up.deferred)
        self.opened.assert_not_called()
        with patch('updates.runtime_in_use',return_value=True):
            self.assertFalse(Updater(self.folder,atomic).on_launch(logon=False,shared=False))
        self.opened.assert_not_called()
        with patch('updates.runtime_in_use',return_value=False):
            self.assertTrue(Updater(self.folder,atomic).on_launch(logon=False,shared=False))
        self.assertNotIn('/ROAMDECKSHARED=1',self.opened.call_args.args[0])
        self.assertIn('/ROAMDECKREOPEN=1',self.opened.call_args.args[0])

    def test_other_runtime_including_child_of_current_host_prevents_full_handoff(self):
        pid = updates.os.getpid()
        for processes, busy in (([],True), ([(pid,1,50)],False), ([(pid,1,50),(pid+1,pid,51)],True)):
            with patch('windows_runtime._matching_processes',side_effect=[processes, []]), \
                    patch('_winapi.CloseHandle') as close:
                self.assertEqual(updates.runtime_in_use(),busy)
                self.assertEqual(close.call_count,len(processes))

    def test_failed_incremental_can_switch_to_the_signed_full_installer_without_exit(self):
        self.shared_host(incremental=True)
        fields = self.prepare()
        status = self.host.dispatch('update_full',self.version)
        self.assertFalse(status['update']['incremental'])
        self.assertEqual(status['update']['total'],len(self.file))
        self.assertEqual(status['update']['state'],'available')
        with self.assertRaises(ActionError):
            self.host.dispatch('update_install',fields)
        self.up=Updater(self.folder,atomic)
        self.assertTrue(self.transfer('update_download',self.file).endswith('-Setup-x64.exe'))
        self.assertFalse(Updater(self.folder,atomic).incremental)
        self.opened.assert_not_called()
        self.quit.assert_not_called()
        self.check.assert_not_called()

    def test_portable_copy_cannot_schedule_or_consume_an_installed_update(self):
        self.patch_ready()
        self.up.action('update_defer',{'version':self.item['version'],'enabled':True})
        self.location.return_value=None
        copy=Updater(self.folder,atomic)
        self.assertFalse(copy.view()['canDefer'])
        self.assertFalse(copy.on_launch(logon=False,shared=False))
        self.assertTrue(copy.pending.is_file())
        self.opened.assert_not_called()

    def test_deferred_update_rejects_changed_file_marker_or_local_base(self):
        self.patch_ready()
        for event in ('marker','file','base','launch'):
            with self.subTest(event=event):
                self.compatible.return_value=True
                self.up.installer.write_bytes(self.patch_bytes)
                up=Updater(self.folder,atomic)
                up.action('update_defer',{'version':self.item['version'],'enabled':True})
                if event=='marker': up.pending.write_bytes(b'{"command":"ignored"}')
                if event=='file': up.installer.write_bytes(b'tampered')
                if event=='base': self.compatible.return_value=False
                if event=='launch': self.opened.side_effect=OSError('private')
                self.assertFalse(up.on_launch(logon=False,shared=True))
                self.assertFalse(Updater(self.folder,atomic).deferred)
                if event!='launch': self.opened.assert_not_called()
                self.assertNotIn('private',up.error)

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
