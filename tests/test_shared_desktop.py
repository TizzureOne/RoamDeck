"""Launching shared mode is a local, explicit choice and must not replace a live desktop."""
import asyncio
import os
from pathlib import Path
import tempfile
import unittest
from unittest.mock import Mock, patch

from queue_runtime import Native
import shared_desktop
from desktop_host import Host, ActionError


class LaunchChecks(unittest.TestCase):
    def test_automatic_failure_returns_to_host_without_blocking_on_a_message_box(self):
        with patch.object(shared_desktop,'launch',side_effect=RuntimeError('启动失败')), \
             patch.object(shared_desktop.c.windll.user32,'MessageBoxW') as message:
            for automatic in (True,False):
                with self.assertRaises(SystemExit) as result:
                    shared_desktop.main(automatic=automatic)
                self.assertEqual(result.exception.code,1)
                self.assertEqual(message.call_count,0 if automatic else 1)

    def test_owl_alias_shares_notification_profile_without_overriding_custom_data(self):
        with tempfile.TemporaryDirectory() as tmp, patch.dict(os.environ, {'APPDATA':tmp}):
            desktop = Path(tmp)/'ChatGPT.exe'
            os.environ.pop('CODEX_ELECTRON_USER_DATA_PATH',None)
            key = 'CODEX_ELECTRON_USER_DATA_PATH'
            self.assertEqual(len(shared_desktop.desktop_command(desktop)),1)
            (desktop.parent/'resources').mkdir()
            ini = desktop.parent/'resources/owl-app.ini'
            ini.write_text('[Owl]\nUserDataDirectoryName=Codex\n',encoding='utf8')
            args = shared_desktop.desktop_command(desktop)
            self.assertEqual(args[1:],['--user-data-dir='+str(Path(tmp)/'Codex/web/Codex')])
            self.assertNotIn(key,os.environ)
            os.environ[key]='custom'
            self.assertEqual(len(shared_desktop.desktop_command(desktop)),1)
            self.assertEqual(os.environ[key],'custom')

    def test_preflight_requires_ready_and_never_starts_windows_setup(self):
        for state in ('ready','updateRequired','notConfigured','unknown',None):
            with patch('shared_desktop.SharedReader') as connect:
                client = connect.return_value
                client.codex_home = os.environ.get('CODEX_HOME') or Path.home()/'.codex'
                client._call.return_value = {'status':state}
                if state == 'ready':
                    shared_desktop.require_sandbox('cli')
                else:
                    with self.assertRaisesRegex(RuntimeError,'Windows 沙箱尚未就绪'):
                        shared_desktop.require_sandbox('cli')
                client._call.assert_called_once_with('windowsSandbox/readiness',None)
                client.close.assert_called_once()

    def test_ready_server_for_another_profile_cannot_be_used(self):
        with patch('shared_desktop.SharedReader') as connect, tempfile.TemporaryDirectory() as other:
            connect.return_value.codex_home=other
            connect.return_value._call.return_value={'status':'ready'}
            with self.assertRaisesRegex(RuntimeError,'资料目录'):
                shared_desktop.require_sandbox('cli')
            connect.return_value.close.assert_called_once()

    def test_windows_setup_failure_leaves_no_websocket_or_desktop(self):
        server=Mock()
        server.poll.return_value=None
        with patch('shared_desktop.desktop_paths',return_value=(Path('Desktop.exe'),Path('cli.exe'))), \
                patch('shared_desktop.desktop_running',return_value=False), \
                patch('shared_desktop.PackagedServer',return_value=server), \
                patch('shared_desktop.socket_id',side_effect=[None,2]), \
                patch('shared_desktop.SharedReader') as connect, \
                patch('shared_desktop.DesktopPipe') as pipe, \
                patch('shared_desktop.subprocess.Popen') as spawn:
            connect.return_value.codex_home = os.environ.get('CODEX_HOME') or Path.home()/'.codex'
            connect.return_value._call.return_value={'status':'updateRequired'}
            with self.assertRaisesRegex(RuntimeError,'Windows 沙箱尚未就绪'):
                asyncio.run(shared_desktop.launch())
            server.close.assert_called_once()
            pipe.assert_not_called()
            spawn.assert_not_called()

    def test_recycled_parent_pid_never_claims_older_process(self):
        with patch('shared_desktop.subprocess.Popen') as spawn, \
                patch('shared_desktop.process_handle',return_value=7) as handle, \
                patch('shared_desktop.created',side_effect=[1,2]), \
                patch('shared_desktop.close_handle') as close, \
                patch('shared_desktop._winapi.TerminateProcess') as terminate:
            spawn.return_value.__enter__.return_value.pid=101
            with self.assertRaisesRegex(RuntimeError,'保留原进程'):
                shared_desktop.PackagedServer(Path('cli.exe'),None)
            self.assertEqual(handle.call_args.kwargs['parent'],101)
            close.assert_called_once_with(7)
            terminate.assert_not_called()

    def test_does_not_launch_over_an_existing_desktop(self):
        with patch('shared_desktop.desktop_paths',return_value=(Path('Desktop.exe'),Path('cli.exe'))), \
                patch('shared_desktop.desktop_running',return_value=True), \
                patch('shared_desktop.subprocess.Popen') as spawn:
            with self.assertRaisesRegex(RuntimeError,'已在运行'):
                asyncio.run(shared_desktop.launch())
            spawn.assert_not_called()

    def test_host_controls_one_fixed_launcher_only(self):
        with tempfile.TemporaryDirectory() as tmp, \
                patch('desktop_host.desktop_paths',return_value=(Path('Desktop.exe'),Path('cli.exe'))), \
                patch('desktop_host.desktop_running',return_value=False) as running, \
                patch('desktop_host.subprocess.Popen') as spawn:
            host=Host(Path(tmp))
            spawn.return_value.poll.return_value=None
            with self.assertRaises(ActionError):
                host.dispatch('shared_start',{'url':'https://example.invalid'})
            running.return_value=True
            with self.assertRaises(ActionError):
                host.dispatch('shared_start',{})
            spawn.assert_not_called()
            running.return_value=False
            with patch.object(host,'status', return_value={}):
                host.dispatch('shared_start',{})
                host.dispatch('shared_start',{})
            spawn.assert_called_once()
            args=spawn.call_args.args[0]
            self.assertEqual(args[1:3],['-I','-B'])
            self.assertEqual(Path(args[3]).resolve(),Path(shared_desktop.__file__).resolve())
            self.assertNotIn('--automatic',args)

    def test_fresh_socket_expires_backoff_and_old_subscriptions(self):
        phone=Native('unused')
        self.addCleanup(phone.close)
        with tempfile.TemporaryDirectory() as tmp:
            phone.control_socket=Path(tmp)/'one'
            self.assertFalse(phone.shared_available())
            phone.control_socket.touch()
            self.assertTrue(phone.shared_available())
            phone.retry_shared=float('inf')
            phone.shared.joined['thread']=('old', 0)
            self.assertFalse(phone.shared_available())
            phone.control_socket=Path(tmp)/'two'
            phone.control_socket.touch()
            self.assertTrue(phone.shared_available())
            self.assertFalse(phone.shared.joined)
