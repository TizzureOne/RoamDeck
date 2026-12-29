"""Recovery uses disposable settings, a fake login key, and only loopback HTTPS."""
import http.client
import secrets
import socket
import ssl
import sys
import tempfile
import time
import unittest
from pathlib import Path
from contextlib import nullcontext
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / 'desktop'))
from desktop_host import ActionError, Host
from direct import DirectGateway
from direct_cert import cert_path
from direct_settings import DirectError, TERMS, configure, write_private
from startup import Startup, logon_entry
from test_direct import DOMAIN, fixture_certificate


class LoginEntryTests(unittest.TestCase):
    def test_only_our_exact_command_in_current_user_run(self):
        command = r'"C:\Program Files\漫游终端\RoamDeck.exe" --autostart'
        with patch('startup.launch_command', return_value=command), patch('startup.winreg') as registry:
            registry.QueryValueEx.side_effect = FileNotFoundError
            self.assertFalse(logon_entry())
            registry.SetValueEx.assert_not_called()
            self.assertTrue(logon_entry(True))
            registry.CreateKeyEx.assert_called_once_with(registry.HKEY_CURRENT_USER,
                r'Software\Microsoft\Windows\CurrentVersion\Run', 0, registry.KEY_QUERY_VALUE | registry.KEY_SET_VALUE)
            registry.SetValueEx.assert_called_once_with(registry.CreateKeyEx.return_value,
                'RoamDeck', 0, registry.REG_SZ, command)
            registry.QueryValueEx.side_effect = None
            registry.QueryValueEx.return_value = (command, registry.REG_SZ)
            self.assertTrue(logon_entry())
            self.assertTrue(logon_entry(True))
            self.assertEqual(registry.SetValueEx.call_count, 1)
            self.assertFalse(logon_entry(False))
            registry.DeleteValue.assert_called_once()
            for value in [command + ' --other', r'"C:\elsewhere\RoamDeck.exe" --autostart']:
                registry.QueryValueEx.return_value = (value, registry.REG_SZ)
                for choice in (None, True, False):
                    with self.assertRaises(ValueError):
                        logon_entry(choice)
            self.assertEqual(registry.DeleteValue.call_count, 1)
            self.assertEqual(registry.SetValueEx.call_count, 1)

    def test_executable_from_runtime_only_and_quoted(self):
        from startup import launch_command
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp).resolve() / '装 有 空格'
            (root / 'runtime').mkdir(parents=True)
            with patch('startup.sys.executable', str(root / 'runtime/python.exe')):
                with self.assertRaises(ValueError):
                    launch_command()
                (root / 'RoamDeck.exe').touch()
                self.assertEqual(launch_command(), f'"{root / "RoamDeck.exe"}" --autostart')


class RecoveryTests(unittest.TestCase):
    def setUp(self):
        folder = tempfile.TemporaryDirectory()
        self.addCleanup(folder.cleanup)
        self.state = Path(folder.name) / 'state'
        self.registry = self.enterContext(patch('startup.logon_entry', return_value=False))
        self.running = self.enterContext(patch('desktop_host.desktop_running', return_value=True))
        self.shared = self.enterContext(patch('desktop_host.desktop_shared', return_value=False))
        self.enterContext(patch('desktop_host.desktop_paths', return_value=(None, Path(sys.executable))))
        self.enterContext(patch('desktop_host.Direct.start'))  # drive _tick ourselves
        self.enterContext(patch('desktop_host.qr_for', return_value='QR'))
        self.enterContext(patch('desktop_host.ipv6_firewall', side_effect=AssertionError))
        self.enterContext(patch('direct.issue', side_effect=AssertionError))
        self.enterContext(patch('direct.Provider.update', side_effect=AssertionError))
        self.config = dict(provider='dynv6', domain='phone.example.test', token=secrets.token_hex(16), terms=TERMS)
        self.host = self.fresh()

    def fresh(self):
        host = Host(self.state, port=0)
        self.addCleanup(host.stop)
        return host

    def arm(self, shared=False):
        self.host.dispatch('direct_configure', self.config)
        self.cert = fixture_certificate(days=65)
        write_private(cert_path(self.state, DOMAIN), self.cert)
        p = self.host.startup
        p.configure({'restoreDirect': True})
        if shared:
            p.configure({'startShared': True})
        p.listening(DOMAIN)
        self.assertTrue(p.view()['armed'])

    def test_default_off_and_autostart_independent_of_recovery(self):
        h = self.host
        self.assertFalse(h.dispatch('startup_begin', {}))
        self.assertFalse(h.status()['startup']['restoreDirect'])
        self.assertFalse(self.state.exists())
        h.dispatch('startup_configure', {'autoStart': True})
        self.registry.assert_any_call(True)
        self.assertFalse(self.state.exists())
        self.assertIsNone(h.direct)
        for bad in ({}, {'restoreDirect': 1}, {'autoStart': '0'}, {'command': 'other'},
                    {'autoStart':True, 'restoreDirect':True}, {'startShared': True}):
            with self.assertRaises(ActionError):
                h.dispatch('startup_configure', bad)
        self.assertFalse(h.status()['startup']['restoreDirect'])
        self.registry.side_effect = PermissionError
        with self.assertRaises(ActionError):
            h.dispatch('startup_configure', {'autoStart': True})
        self.assertTrue(h.status()['startup']['autoError'])

    def test_update_launch_is_one_time_local_and_leaves_preferences_untouched(self):
        self.running.return_value = self.shared.return_value = False
        with patch.object(self.host,'start_shared') as start:
            self.assertTrue(self.host.dispatch('startup_update', {}))
            self.running.return_value = self.shared.return_value = True
            self.assertFalse(self.host.dispatch('startup_tick', {}))
            self.running.return_value = self.shared.return_value = False
            self.assertFalse(self.host.dispatch('startup_update', {}))
            self.assertFalse(self.fresh().dispatch('startup_begin', {}))
            start.assert_called_once_with(automatic=True)
        self.assertFalse(self.state.exists())
        self.assertFalse(self.host.startup.login_shared)
        self.assertIsNone(self.host.direct)

    def test_update_preserves_an_existing_desktop_and_uses_only_armed_direct_settings(self):
        with patch.object(self.host,'start_shared') as start:
            self.assertFalse(self.host.dispatch('startup_update', {}))
            start.assert_not_called()
        self.arm()
        self.running.return_value = self.shared.return_value = False
        h = self.fresh()
        with patch.object(h,'start_shared') as start:
            self.assertTrue(h.dispatch('startup_update', {}))
            start.assert_called_once_with(automatic=True)
            self.assertIsNone(h.direct)
            self.running.return_value = self.shared.return_value = True
            self.assertFalse(h.dispatch('startup_tick', {}))
            self.assertIsNotNone(h.direct)
            self.assertFalse(h.startup.login_shared)

    def test_logon_launch_is_independent_of_direct_access_and_one_shot(self):
        self.running.return_value = False
        with patch('desktop_host.subprocess.Popen') as spawn:
            spawn.return_value.poll.return_value = None
            self.assertFalse(self.fresh().dispatch('startup_logon', {}))
            self.host.dispatch('startup_configure', {'loginShared':True})
            self.assertFalse(self.fresh().dispatch('startup_begin', {}))
            h = self.fresh()
            self.assertTrue(h.status()['startup']['loginShared'])
            self.assertFalse(h.status()['startup']['restoreDirect'])
            self.assertFalse(h.dispatch('startup_tick', {}))
            spawn.assert_not_called()
            self.assertEqual(h.desktop_mode(), 'stopped')
            self.assertTrue(h.dispatch('startup_logon', {}))
            self.assertTrue(h.dispatch('startup_logon', {}))
            self.assertEqual(h.desktop_mode(), 'starting')
            self.running.return_value = True
            self.assertTrue(h.dispatch('startup_tick', {}))
            self.shared.return_value = True
            self.assertFalse(h.dispatch('startup_tick', {}))
            self.assertEqual(h.desktop_mode(), 'shared')
            self.assertIsNone(h.direct)
            self.assertIsNone(h.gateway)
            spawn.assert_called_once()
            self.assertEqual(spawn.call_args.args[0][-1], '--automatic')
            self.assertFalse(h.dispatch('startup_logon', {}))
            h.dispatch('startup_configure', {'loginShared':False})
            self.assertFalse(h.startup.path.exists())

    def test_logon_keeps_an_existing_desktop_and_does_not_convert_old_preferences(self):
        self.arm(shared=True)
        self.host.startup.forget()
        prefs = self.host.startup
        write_private(prefs.path, dict(enabled=True, shared=True, host='', runtime=prefs.runtime))
        self.running.return_value = False
        with patch('desktop_host.subprocess.Popen') as spawn:
            old = self.fresh()
            self.assertFalse(old.startup.login_shared)
            self.assertFalse(old.dispatch('startup_logon', {}))
            old.dispatch('startup_configure', {'loginShared':True})
            self.running.return_value = True
            for shared, name in ((False,'independent'),(True,'shared')):
                self.shared.return_value = shared
                h = self.fresh()
                self.assertEqual(h.desktop_mode(), name)
                self.assertFalse(h.dispatch('startup_logon', {}))
                self.assertIsNone(h.direct)
            spawn.assert_not_called()

    def test_logon_sharing_survives_stopped_disabled_and_expired_direct(self):
        for case in ('stopped','disabled','expired','ready'):
            certificate = patch('desktop_host.certificate_summary', return_value=(1,'expired')) if case == 'expired' else nullcontext()
            with self.subTest(case=case), patch('desktop_host.subprocess.Popen') as spawn, certificate:
                self.host = self.fresh()
                self.arm()
                self.host.dispatch('startup_configure', {'loginShared':True})
                if case == 'stopped':
                    self.host.dispatch('direct_stop', {})
                elif case == 'disabled':
                    self.host.dispatch('startup_configure', {'restoreDirect':False})
                self.running.return_value = self.shared.return_value = False
                spawn.return_value.poll.return_value = None
                h = self.fresh()
                self.assertTrue(h.dispatch('startup_logon', {}))
                spawn.assert_called_once()
                self.assertIsNone(h.direct)
                self.running.return_value = self.shared.return_value = True
                self.assertFalse(h.dispatch('startup_tick', {}))
                self.assertEqual(h.direct is not None, case == 'ready')
                self.assertEqual(bool(h.startup.error), case == 'expired')
                h.stop()
                self.host.dispatch('startup_configure', {'restoreDirect':False})

    def test_recovers_real_https_on_loopback_only_after_listening(self):
        h = self.host
        h.dispatch('direct_configure', self.config)
        cert = fixture_certificate(days=65)
        write_private(cert_path(self.state, DOMAIN), cert)
        h.dispatch('startup_configure', {'restoreDirect': True})
        h.dispatch('direct_start', {})
        self.assertFalse(h.status()['startup']['armed'])
        self.assertFalse(self.fresh().dispatch('startup_begin', {}))
        self.assertFalse(h.dispatch('startup_tick', {}))
        def loopback(*args):
            self.assertEqual(args[2], '::1')
            return DirectGateway(*args, port=0)
        with patch('direct.DirectGateway', side_effect=loopback), \
                patch('direct.discover', return_value=('test','::1')) as discover, \
                patch('direct.Provider.last_sync', return_value=int(time.time())):
            h.direct._tick()
            self.assertTrue(h.status()['startup']['armed'])
            raw = h.startup.path.read_bytes()
            self.assertNotIn(DOMAIN.encode(), raw)
            h.stop()  # program exit, not the Stop button
            restarted = self.fresh()
            self.assertFalse(restarted.status()['direct']['active'])
            self.assertFalse(restarted.dispatch('startup_begin', {}))
            self.assertTrue(restarted.direct)
            discover.side_effect = DirectError('offline')
            with self.assertRaises(DirectError):
                restarted.direct._tick()
            self.assertTrue(restarted.status()['startup']['armed'])
            discover.side_effect = None
            restarted.direct._tick()
            self.assertTrue(restarted.status()['direct']['online'])
            ctx = ssl.create_default_context(cadata=cert['chain'])
            port = restarted.direct.server.server_port
            with socket.create_connection(('::1', port), timeout=4) as tcp:
                with ctx.wrap_socket(tcp, server_hostname=DOMAIN) as conn:
                    conn.sendall(f'GET /api/auth HTTP/1.1\r\nHost: {DOMAIN}:{port}\r\nConnection: close\r\n\r\n'.encode())
                    reply = http.client.HTTPResponse(conn)
                    reply.begin()
                    self.assertEqual(reply.status, 401)
            self.assertEqual(restarted.startup.path.read_bytes(), raw)
            restarted.dispatch('direct_stop', {})
            self.assertFalse(restarted.dispatch('startup_begin', {}))
            self.assertIsNone(restarted.direct)
            self.assertTrue(restarted.status()['startup']['restoreDirect'])
            self.assertFalse(restarted.status()['startup']['armed'])
            again = self.fresh()
            self.assertFalse(again.dispatch('startup_begin', {}))
            self.assertIsNone(again.direct)

    def test_enable_while_online_then_opt_out_without_disconnecting(self):
        h = self.host
        h.dispatch('direct_configure', self.config)
        h.dispatch('direct_start', {})
        h.direct.on_listening(DOMAIN)
        self.assertFalse(h.startup.path.exists())
        h.dispatch('startup_configure', {'restoreDirect':True})
        self.assertTrue(Startup(self.state).view()['armed'])
        h.dispatch('startup_configure', {'restoreDirect':False})
        self.assertIsNotNone(h.direct)
        self.assertFalse(h.startup.path.exists())
        self.assertFalse(Startup(self.state).view()['armed'])

    def test_desktop_late_manual_launch_does_not_spawn_or_switch(self):
        self.arm()
        self.running.return_value = False
        h = self.fresh()
        with patch.object(h, 'start_shared', side_effect=AssertionError):
            self.assertTrue(h.dispatch('startup_begin', {}))
            self.assertTrue(h.status()['startup']['waiting'])
            self.assertTrue(h.dispatch('startup_tick', {}))
            self.assertIsNone(h.direct)
            self.running.return_value = True
            self.assertFalse(h.dispatch('startup_tick', {}))
            self.assertTrue(h.direct)
            self.assertFalse(h.status()['shared'])
            self.assertFalse(h.status()['startup']['waiting'])
            h.dispatch('stop', {})
            self.assertFalse(Startup(self.state).view()['armed'])

    def test_stopping_a_pending_recovery_is_final(self):
        for action, fields in [('direct_stop', {}), ('stop', {}), ('startup_configure', {'restoreDirect':False})]:
            self.arm()
            self.running.return_value = False
            h = self.fresh()
            self.assertTrue(h.dispatch('startup_begin', {}))
            h.dispatch(action, fields)
            self.running.return_value = True
            self.assertFalse(h.dispatch('startup_tick', {}))
            self.assertFalse(h.dispatch('startup_begin', {}))
            self.assertIsNone(h.direct)
            self.assertFalse(self.fresh().dispatch('startup_begin', {}))
            self.host = self.fresh()

    def test_shared_launch_only_when_opted_in_and_not_already_running(self):
        self.arm(shared=True)
        with patch('desktop_host.subprocess.Popen') as spawn:
            spawn.return_value.poll.return_value = None
            independent = self.fresh()
            self.assertFalse(independent.dispatch('startup_begin', {}))
            spawn.assert_not_called()
            self.assertTrue(independent.direct)
            independent.stop()
            self.running.return_value = False
            h = self.fresh()
            self.assertTrue(h.dispatch('startup_begin', {}))
            self.assertTrue(h.dispatch('startup_tick', {}))
            self.running.return_value = True
            self.assertTrue(h.dispatch('startup_tick', {}))
            self.assertIsNone(h.direct)
            self.shared.return_value = True
            self.assertFalse(h.dispatch('startup_tick', {}))
            self.assertTrue(h.direct)
            spawn.assert_called_once()
            self.assertTrue(spawn.call_args.args[0][-2].endswith('shared_desktop.py'))
            self.assertEqual(spawn.call_args.args[0][-1], '--automatic')

    def test_failed_shared_launch_does_not_loop_or_open_public_entry(self):
        self.arm(shared=True)
        self.running.return_value = False
        h = self.fresh()
        with patch.object(h, 'start_shared') as launch:
            self.assertTrue(h.dispatch('startup_begin', {}))
            self.assertFalse(h.dispatch('startup_tick', {}))
            self.assertFalse(h.dispatch('startup_tick', {}))
            self.assertTrue(h.status()['startup']['error'])
            self.assertIsNone(h.direct)
            launch.assert_called_once()

    def test_missing_or_different_config_bad_cert_and_readonly_fail_closed(self):
        self.arm()
        for case in ('changed', 'corrupt', 'certificate', 'readonly', 'startup'):
            with self.subTest(case=case):
                h = self.fresh()
                if case == 'changed':
                    configure(self.state, {**self.config,'domain':'other.example.test'})
                elif case == 'corrupt':
                    (self.state/'direct-settings.bin').write_bytes(b'broken')
                elif case == 'certificate':
                    cert_path(self.state,DOMAIN).unlink()
                elif case == 'readonly':
                    h.dispatch('setup',{'password':'a-long-enough-password'})
                    h.dispatch('start',{'readOnly':True})
                else:
                    h.startup.path.write_bytes(b'invalid')
                    h = self.fresh()
                self.assertFalse(h.dispatch('startup_begin', {}))
                self.assertFalse(h.dispatch('startup_tick', {}))
                self.assertIsNone(h.direct)
                view = h.status()['startup']
                self.assertTrue(view['readError'] or view['error'])
                h.stop()
                write_private(self.state / 'direct-settings.bin', self.config)
                write_private(cert_path(self.state, DOMAIN), self.cert)

    def test_different_install_location_does_not_reuse_public_launch_consent(self):
        self.arm()
        before = self.host.startup.path.read_bytes()
        with patch('startup.sys.executable', str(self.state/'portable/runtime/python.exe')):
            h = self.fresh()
            self.assertFalse(h.dispatch('startup_begin', {}))
            self.assertFalse(h.status()['startup']['restoreDirect'])
            self.assertIn('位置', h.status()['startup']['error'])
            self.assertIsNone(h.direct)
        self.assertEqual(before, self.host.startup.path.read_bytes())

    def test_expired_endpoint_does_not_start_codex(self):
        self.arm(shared=True)
        self.running.return_value = False
        h = self.fresh()
        with patch('desktop_host.certificate_summary', return_value=(int(time.time()) - 1, 'expired')), \
                patch.object(h, 'start_shared', side_effect=AssertionError):
            self.assertFalse(h.dispatch('startup_begin', {}))
            self.assertTrue(h.status()['startup']['error'])
            self.assertIsNone(h.direct)

    def test_offline_stop_clears_arm_even_when_disk_is_full(self):
        self.arm()
        with patch('startup.write_private', side_effect=OSError):
            self.host.dispatch('direct_stop', {})
        self.assertFalse(self.host.startup.path.exists())
        self.assertFalse(self.fresh().dispatch('startup_begin', {}))
