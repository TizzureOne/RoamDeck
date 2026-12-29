import ipaddress
import os
import sys
import tempfile
import threading
import time
import unittest
from pathlib import Path
from unittest.mock import Mock, patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / 'desktop'))
from desktop_host import Host, ActionError
from desktop_smoke import Phone
from desktop_switch import check_shared_tasks, check_tasks
from native import NotSent


class SharedTaskTests(unittest.TestCase):
    def setUp(self):
        self.reader = self.enterContext(patch('desktop_switch.SharedReader')).return_value
        self.reader.codex_home = os.environ.get('CODEX_HOME') or str(Path.home()/'.codex')
        self.pages = [{'data':['first'], 'nextCursor':'second-page'}, {'data':['second']}]
        self.status = 'idle'
        self.queue = []
        self.scans = 0

        def rpc(method, params):
            if method == 'thread/loaded/list':
                if 'cursor' not in params:
                    self.scans += 1
                    return self.pages[0]
                self.assertEqual(params['cursor'],'second-page')
                return self.pages[1]
            sid = params['threadId']
            if method == 'thread/queue/list':
                self.assertEqual(params['limit'],1)
                return {'data':self.queue if sid == 'second' else []}
            self.assertEqual((method,params['includeTurns']), ('thread/read',False))
            return {'thread':{'id':sid,'status':{'type':self.status if sid == 'second' else 'idle'}}}
        self.reader._call.side_effect = rpc

    def test_all_pages_checked_without_resuming_threads(self):
        check_shared_tasks('cli')
        self.assertEqual(self.scans,2)
        self.reader.close.assert_called_once()
        self.status = 'active'
        with self.assertRaisesRegex(NotSent,'进行中'):
            check_shared_tasks('cli')
        self.status = 'idle'
        self.queue = [{}]
        with self.assertRaisesRegex(NotSent,'排队'):
            check_shared_tasks('cli')

    def test_unknown_busy_shape_repeated_cursor_changed_session_or_account_fail_closed(self):
        for state in ('notLoaded','systemError','unknown',None):
            self.status = state
            with self.assertRaises(NotSent):
                check_shared_tasks('cli')
        self.status = 'idle'
        self.pages[1]['nextCursor'] = 'second-page'
        with self.assertRaises(NotSent):
            check_shared_tasks('cli')
        self.reader._call.side_effect = [{'data':[]}, {'data':['new']}]
        with self.assertRaisesRegex(NotSent, '会话已变化'):
            check_shared_tasks('cli')
        with tempfile.TemporaryDirectory() as other:
            self.reader.codex_home = other
            self.reader._call.side_effect = [{'data':[]}, {'data':[]}]
            with self.assertRaises(NotSent):
                check_shared_tasks('cli')
        self.reader._call.side_effect = OSError('private-path')
        with self.assertRaises(NotSent) as caught:
            check_shared_tasks('cli')
        self.assertNotIn('private-path',str(caught.exception))


class SwitchTests(unittest.TestCase):
    def setUp(self):
        folder = tempfile.TemporaryDirectory()
        self.addCleanup(folder.cleanup)
        self.host = Host(Path(folder.name), port=0)
        self.addCleanup(self.host.stop)
        self.switch = self.host.desktop_switch
        self.paths = (Path('fake/ChatGPT.exe'), Path('fake/cli.exe'))
        self.mode = 'independent'
        self.enterContext(patch('desktop_host.desktop_paths', return_value=self.paths))
        self.enterContext(patch('desktop_host.desktop_running', side_effect=lambda exe: self.mode != 'stopped'))
        self.enterContext(patch('desktop_host.desktop_shared', side_effect=lambda: self.mode == 'shared'))
        self.identity = self.enterContext(patch('desktop_switch.desktop_identity', return_value=(99, 10, 20)))
        self.quit = self.enterContext(patch('desktop_switch.request_desktop_exit',
                                           side_effect=lambda target: setattr(self, 'mode', 'stopped')))
        self.start = self.enterContext(patch.object(self.host, 'start_shared',
                                                    side_effect=lambda **kw: setattr(self, 'mode', 'shared')))
        self.check = self.enterContext(patch('desktop_switch.check_tasks'))
        self.path = '/api/desktop/share'

    def act(self, **fields):
        return self.host.dispatch('shared_start', fields)

    def wait(self, phase):
        end = time.monotonic() + 3
        while self.switch.view().get('running') and time.monotonic() < end:
            time.sleep(.01)
        self.assertEqual(self.switch.view()['phase'], phase, self.switch.view())

    def test_desktop_requires_single_use_confirmation_and_real_shared_signal(self):
        token = self.act(prepare='independent')['switchConfirm']
        self.assertNotIn(token, str(self.host.status()))
        self.quit.assert_not_called()
        for bad in ({'prepare': True}, {'confirm':token, 'pid':123}, {'confirm':None}, {'force':True}):
            with self.assertRaises(ActionError):
                self.act(**bad)
        self.act(confirm=token)
        self.wait('shared')
        self.quit.assert_called_once_with((99, 10, 20))
        self.start.assert_called_once_with(automatic=True)
        self.mode = 'independent'
        with self.assertRaises(ActionError):
            self.act(confirm=token)
        self.start.side_effect = lambda **kw: None
        self.act(confirm=self.act(prepare='independent')['switchConfirm'])
        self.wait('failed')
        self.assertIn('共享启动', self.switch.view()['message'])

    def test_changed_target_expired_nonce_and_already_shared_are_safe(self):
        token = self.act(prepare='independent')['switchConfirm']
        self.identity.return_value = (99, 10, 21)
        with self.assertRaises(ActionError):
            self.act(confirm=token)
        token = self.act(prepare='independent')['switchConfirm']
        with patch('desktop_switch.time.monotonic', return_value=time.monotonic()+70):
            with self.assertRaises(ActionError):
                self.act(confirm=token)
        self.mode = 'shared'
        with self.assertRaises(ActionError):
            self.act(prepare='independent')
        self.mode = 'stopped'
        self.act(confirm=self.act(prepare='stopped')['switchConfirm'])
        self.wait('shared')
        self.quit.assert_not_called()
        self.start.assert_called_once()

    def test_activity_recheck_and_exit_refusal(self):
        for error in (NotSent('有任务'), OSError('private-path')):
            self.check.side_effect = error
            self.act(confirm=self.act(prepare='independent')['switchConfirm'])
            self.wait('failed')
            self.assertNotIn('private-path', str(self.switch.view()))
        self.quit.assert_not_called()
        self.check.side_effect = None
        self.quit.side_effect = OSError('private-path')
        self.act(confirm=self.act(prepare='independent')['switchConfirm'])
        self.wait('failed')
        self.assertNotIn('private-path', str(self.switch.view()))
        self.start.assert_not_called()

    def test_guard_uses_live_and_unloaded_desktop_tasks(self):
        with patch('desktop_switch.NativeReader') as reader, patch('desktop_switch.lifecycle') as tail:
            reader.return_value.codex_home = self.host.state
            reader.return_value.picker.return_value = ([{'status':{'type':'active'}}], None)
            with self.assertRaises(NotSent):
                check_tasks(self.paths[1])
            reader.return_value.picker.return_value = ([{'status':{'type':'notLoaded'}, 'updatedAt':time.time()}], None)
            tail.return_value = {'state':'inProgress'}
            with self.assertRaises(NotSent):
                check_tasks(self.paths[1])
            tail.return_value = {'state':'completed'}
            check_tasks(self.paths[1])
            self.assertEqual(reader.return_value.close.call_count, 3)

    def test_busy_and_authorization_loss_during_check_never_close(self):
        ready, finish = threading.Event(), threading.Event()
        self.check.side_effect = lambda cli: (ready.set(), finish.wait(3))
        authorize = Mock()
        token = self.switch.request({'prepare':'independent'}, 'phone', authorize)['switchConfirm']
        with self.assertRaises(ActionError):
            self.act(confirm=token)
        self.switch.request({'confirm':token}, 'phone', authorize)
        try:
            self.assertTrue(ready.wait(2))
            with self.assertRaises(ActionError):
                self.act(prepare='independent')
            with self.assertRaises(ActionError):
                self.act()
            authorize.side_effect = NotSent('配对已撤销')
        finally:
            finish.set()
        self.wait('failed')
        self.quit.assert_not_called()
        self.start.assert_not_called()

    def test_paired_lan_only_and_two_phase_request(self):
        address = '192.168.1.8/24'
        with patch('desktop_host.private_networks', return_value=[address]), \
             patch('lan.candidate', return_value=ipaddress.IPv4Interface('127.0.0.1/24')), \
             patch('desktop_host.qr_for', return_value='test'):
            s = self.host.dispatch('lan_start', {'address':address})
        phone = Phone(s['lan']['port'])
        self.assertEqual(phone.request(self.path)[0], 401)
        _, data, headers = phone.request('/api/login', {'username':'lan','password':s['lan']['code']})
        self.assertTrue(data['desktopSwitch'])
        phone.headers['Cookie'] = headers['Set-Cookie'].split(';')[0]
        prepare = {'prepare':'independent'}
        self.assertEqual(phone.request(self.path, prepare)[0], 403)
        phone.headers['X-CSRF-Token'] = data['csrf']
        self.assertEqual(phone.request(self.path, prepare, extra={'Origin':'http://invalid.test'})[0],403)
        self.assertGreaterEqual(phone.request(self.path+'?pid=1', prepare)[0],400)
        self.assertEqual(phone.request(self.path, {'pid':22})[0],409)
        with patch.object(self.host.gateway.native,'has_hosted_tasks',return_value=True):
            self.assertEqual(phone.request(self.path, prepare)[0],409)
        token = phone.request(self.path, prepare)[1]['switchConfirm']
        self.assertNotIn(token, str(phone.request(self.path)[1]))
        self.quit.assert_not_called()
        ready, finish = threading.Event(), threading.Event()
        self.check.side_effect = lambda cli: (ready.set(), finish.wait(4))
        try:
            self.assertEqual(phone.request(self.path, {'confirm':token})[0],200)
            self.assertTrue(ready.wait(2))
            self.assertTrue(phone.request('/api/auth')[1]['switching'])
            self.assertEqual(phone.request(self.path)[1]['phase'],'checking')
        finally:
            finish.set()
        self.wait('shared')
        self.assertEqual(phone.request(self.path)[1]['desktopMode'],'shared')
        self.assertEqual(phone.request(self.path, {'confirm':token})[0],409)
        self.quit.assert_called_once()
        self.assertIsNone(self.host.gateway.desktop_control())
