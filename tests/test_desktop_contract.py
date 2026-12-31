"""Desktop state and pairing-only bootstrap. No real public listener, DNS or firewall."""
import http.client
import ipaddress
import json
import secrets
import sys
import tempfile
import time
import unittest
from pathlib import Path
from unittest.mock import Mock, patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / 'desktop'))
from desktop_host import ActionError, Host
from desktop_smoke import Phone
from direct import Devices, PairingError
from direct_cert import cert_path
from direct_settings import TERMS, write_private
from lan import TailscaleDNS, TailscaleError
from mobile import Gateway
from native import NativeReader
from test_direct import DOMAIN, fixture_certificate
from vendor.bridge_auth import Auth, LoginRejected, password_record


class DesktopContract(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.state = Path(temp.name) / 'state'
        self.host = Host(self.state, port=0)
        self.addCleanup(self.host.stop)
        self.enterContext(patch('desktop_host.desktop_paths', return_value=(None, Path(sys.executable))))
        self.enterContext(patch('desktop_host.desktop_running', return_value=True))
        self.shared = self.enterContext(patch('desktop_host.desktop_shared', return_value=False))
        self.enterContext(patch('desktop_host.qr_for', return_value='test QR'))
        self.enterContext(patch('desktop_host.Direct.start'))  # No worker, no ACME or public sockets.
        self.config = dict(provider='dynv6', domain='phone.example.test', token=secrets.token_hex(16), terms=TERMS)

    def act(self, action='status', **fields):
        return self.host.dispatch(action, fields)

    def start_direct(self):
        self.act('direct_configure', **self.config)
        return self.act('direct_start')

    def start_lan(self):
        address = '192.168.1.8/24'
        with patch('desktop_host.private_networks', return_value=[address]), \
                patch('lan.candidate', return_value=ipaddress.IPv4Interface('127.0.0.1/24')):
            return self.act('lan_start', address=address)

    def test_tailscale_is_opt_in_and_does_not_replace_direct_lan_or_local_auth(self):
        self.assertIsNone(self.act().get('tailscale'))
        with self.assertRaises(ActionError):
            self.act('tailscale_start', address='192.168.1.8')
        self.start_lan()
        self.start_direct()
        with patch('desktop_host.tailscale_network', return_value=('127.0.0.1', {'127.0.0.1':'pc'})):
            active = self.act('tailscale_start')
            self.assertCountEqual(active['activeEntries'], ['direct', 'lan', 'tailscale'])
            ts = active['tailscale']
            self.assertEqual(ts['url'], f"http://127.0.0.1:{ts['port']}")
            self.assertEqual(ts['qr'], 'test QR')
            self.assertFalse(active['hasPassword'])
            conn = http.client.HTTPConnection('127.0.0.1', ts['port'], timeout=5)
            self.addCleanup(conn.close)
            conn.request('GET','/')
            html = conn.getresponse().read()
            self.assertIn(b'data-tailscale="true"', html)
            self.assertNotIn(b'data-direct=', html)
            phone = Phone(ts['port'])
            self.assertEqual(phone.request('/api/threads')[0], 401)
            self.assertEqual(phone.request('/api/auth', extra={'Host':'127.0.0.1:1'})[0], 403)
            login = {'username':'lan', 'password':ts['code']}
            self.assertEqual(phone.request('/api/login', login, extra={'Origin':'https://other.invalid'})[0], 403)
            result, body, headers = phone.request('/api/login', login)
            self.assertEqual(result, 200)
            self.assertIn('pairedUntil', body)
            cookie = {'Cookie':headers['Set-Cookie'].split(';')[0]}
            self.assertTrue(cookie['Cookie'].startswith('roamdeck_tailscale_session='))
            self.assertEqual(phone.request('/api/auth', extra=cookie)[0], 200)
            self.assertEqual(phone.request('/api/logout', {}, extra=cookie)[0], 403)
            self.assertEqual(Phone(active['lan']['port']).request('/api/auth', extra=cookie)[0], 401)
            self.assertEqual(Phone(active['localPort']).request('/api/auth', extra=cookie)[0], 401)
            self.assertTrue(self.act('tailscale_start')['tailscale']['paired'])
            stopped = self.act('tailscale_stop')
            self.assertEqual(stopped['activeEntries'], ['direct','lan'])
            self.assertIsNone(stopped['tailscale'])
            reopened = self.act('tailscale_start')['tailscale']
            self.assertEqual(Phone(reopened['port']).request('/api/auth', extra=cookie)[0], 401)
            self.assertEqual(self.act('stop')['activeEntries'], [])

    def test_tailscale_failure_never_opens_a_fallback_interface(self):
        with patch('desktop_host.tailscale_network', side_effect=TailscaleError('请先连接 Tailscale')):
            with self.assertRaisesRegex(ActionError, 'Tailscale'):
                self.act('tailscale_start')
        self.assertEqual(self.act()['bridge'], 'off')
        with patch('desktop_host.tailscale_network', return_value=('127.0.0.1', {'127.0.0.1':'pc'})), \
                patch('desktop_host.TailscaleGateway', side_effect=OSError('bind')):
            with self.assertRaisesRegex(ActionError, '8791'):
                self.act('tailscale_start')
        self.assertEqual(self.act()['bridge'], 'off')
        self.assertEqual(self.act()['activeEntries'], [])

    def test_tailscale_https_reuses_live_grant_while_either_listener_is_open(self):
        self.start_direct()
        write_private(cert_path(self.state,DOMAIN),fixture_certificate(days=40))
        original=self.host.direct.auth
        original.pair(False)
        token,device=original.login('direct',original.code,'::1',remember=True)
        provider=self.host.direct.provider
        with patch('desktop_host.tailscale_network',return_value=('127.0.0.1',{'127.0.0.1':'pc'})), \
             patch('lan.TAILNET',ipaddress.IPv4Network('127.0.0.0/8')), \
             patch('desktop_host.TailscaleDNS',side_effect=lambda *args:TailscaleDNS(*args, port=0)), \
             patch('direct.Provider._dyn',side_effect=AssertionError('Do not change public DNS')) as public:
            with self.assertRaises(ActionError):
                self.act('tailscale_https',publish=True)
            self.assertFalse(self.host.tailscale)
            snap=self.act('tailscale_https')
            self.assertTrue(snap['tailscale']['shared'])
            self.assertEqual(snap['tailscale']['url'],f'https://{DOMAIN}:48673/')
            self.assertEqual(snap['tailscale']['dnsAddress'],'127.0.0.1')
            self.assertEqual(snap['tailscale']['dnsDomain'],DOMAIN)
            self.assertEqual(snap['tailscale']['lastQuery'],0)
            first_dns=self.host.tailscale.dns
            self.assertTrue(all(t.is_alive() for t in first_dns.threads))
            self.assertNotIn('code',snap['tailscale'])
            self.assertTrue(snap['direct']['tailscaleLinked'])
            self.assertEqual(len(snap['direct']['devices']),1)
            self.assertIs(self.host.tailscale.auth.get(token),device)
            self.assertEqual(self.act('direct_stop')['activeEntries'],['tailscale'])
            self.assertIs(self.host.tailscale.auth.get(token),device)
            self.act('direct_start')
            self.assertIs(self.host.direct.auth.get(token),device)
            self.act('direct_revoke',id=device['id'])
            self.assertIsNone(self.host.tailscale.auth.get(token))
            self.act('stop')
            self.assertTrue(first_dns.closed)
            self.assertTrue(provider.tail_path.is_file())
            self.assertEqual(self.act('direct_start')['activeEntries'],['direct','tailscale'])
            restored_dns=self.host.tailscale.dns
            self.assertEqual(self.act('tailscale_stop')['activeEntries'],['direct'])
            self.assertTrue(restored_dns.closed)
            self.assertFalse(provider.tail_path.exists())
            self.assertFalse(self.host.direct.auth.closed)
            public.assert_not_called()

    def test_split_dns_bind_failure_does_not_break_original_ipv6(self):
        self.start_direct()
        write_private(cert_path(self.state,DOMAIN),fixture_certificate(days=40))
        before=self.host.direct
        with patch('desktop_host.tailscale_network',return_value=('127.0.0.1',{'127.0.0.1':'pc'})), \
                patch('desktop_host.TailscaleDNS',side_effect=OSError('occupied')), \
                patch('direct.Provider._dyn',side_effect=AssertionError('Do not publish')):
            with self.assertRaisesRegex(ActionError,'53'):
                self.act('tailscale_https')
        self.assertEqual(self.act()['activeEntries'],['direct'])
        self.assertIs(self.host.direct,before)
        self.assertIsNone(before.companion)
        self.assertFalse(before.auth.closed)
        self.assertFalse(before.provider.tail_path.exists())

    def test_remove_stale_tailscale_address_offline_keeps_ipv6_grant_on_restart(self):
        self.start_direct()
        before = self.host.direct
        before.auth.pair(False)
        token, device = before.auth.login('direct', before.auth.code, '::1', remember=True)
        aaaa = {'name':'rd', 'type':'AAAA', 'id':12, 'data':'2400:1234::1'}
        a = {'name':'rd', 'type':'A', 'id':45, 'data':'100.99.1.7'}
        write_private(before.provider.ownership, {'zone':'5', 'id':aaaa['id']})
        write_private(before.provider.tail_path, {'zone':'5', 'node':'pc', 'id':a['id'], 'address':a['data']})
        self.act('stop')
        zone = {'name':self.config['domain'], 'id':5}
        with patch('desktop_host.tailscale_network', side_effect=TailscaleError('未连接')) as network, \
                patch('direct.Provider._dyn', side_effect=[zone, [aaaa, a], {}]) as dns:
            failed = self.act('direct_start')
            self.assertEqual(failed['activeEntries'], ['direct'])
            self.assertTrue(failed['direct']['tailscaleLinked'])
            self.assertTrue(failed['direct']['tailscaleLegacy'])
            self.assertTrue(failed['tailscaleError'])
            cleared = self.act('tailscale_remove')
            self.assertFalse(cleared['direct']['tailscaleLinked'])
            self.assertFalse(cleared['tailscaleError'])
            self.assertEqual(cleared['activeEntries'], ['direct'])
            self.act('stop')
            restored = self.act('direct_start')
            self.assertEqual(restored['activeEntries'], ['direct'])
            self.assertFalse(restored['direct']['tailscaleLinked'])
            self.assertEqual(self.host.direct.auth.get(token)['id'], device['id'])
            network.assert_not_called()
            self.assertEqual([c.args for c in dns.call_args_list], [
                ('GET', 'by-name/'+zone['name']), ('GET', '5/records'), ('DELETE', '5/records/45')])

    def test_onboarding_without_credentials_and_explicit_password_only(self):
        self.assertFalse(self.act()['setup'])
        fresh = self.act('setup')
        self.assertTrue(fresh['setup'])
        self.assertFalse(fresh['hasPassword'] or fresh['hasLogin'])
        self.assertTrue(Host(self.state).status()['setup'])
        for value in ('', ' ', 'short', None, 'a'*201):
            with self.assertRaises(ActionError):
                self.act('setup', password=value)
        for action in ('start', 'configure', 'publish'):
            with self.assertRaises(ActionError):
                self.act(action)
        with self.assertRaises(ActionError):
            self.act('start', readOnly=True)
        self.assertFalse((self.state/'首次登录.txt').exists())
        self.assertFalse((self.state/'auth.json').exists())

    def test_passwordless_direct_no_local_session_and_durable_rate_limit(self):
        s = self.start_direct()
        self.assertEqual(s['activeEntries'], ['direct'])
        self.assertFalse(s['hasPassword'])
        self.assertEqual(s['bridge'], 'write')
        self.assertFalse(s['direct']['online'])
        self.assertFalse((self.state/'首次登录.txt').exists())
        self.assertFalse((self.state/'auth.json').exists())
        phone = Phone(s['localPort'])
        self.assertEqual(phone.request('/')[0], 403)
        for path in ('/api/auth', '/api/threads', '/api/models'):
            self.assertEqual(phone.request(path, extra={'Cookie':'fake=token'})[0], 401)
        self.assertEqual(phone.request('/api/threads/new', {'text':'no'})[0], 401)
        for action in ('local_page', 'start', 'configure'):
            with self.assertRaises(ActionError):
                self.act(action)
        auth = self.host.gateway.auth
        with self.assertRaises(PermissionError):
            auth.new_session('127.0.0.1')
        for password in ('', '12345678', '0123456789', 'wrong', 'wrong'):
            status, _, headers = phone.request('/api/login', {'username':'admin','password':password})
            self.assertEqual(status, 403)
            self.assertNotIn('Set-Cookie', headers)
        self.assertEqual(len(self.act()['locked']), 1)
        self.assertFalse(auth.sessions)
        self.act('stop')
        self.assertEqual(len(self.act('direct_start')['locked']), 1)
        self.assertFalse(self.host.gateway.auth.permitted('127.0.0.1'))
        self.assertFalse((self.state/'auth.json').exists())

    def test_only_explicit_pairing_gateway_can_boot_without_password(self):
        for cfg in (None, {}, {'mode':'none'}, {'mode':'disabled'}):
            with self.assertRaises(ValueError):
                Gateway(0, self.state, cfg, Mock())
        for kwargs in ({'read_only':True}, {'origin':'https://test.invalid'}, {'approval':object()}):
            with self.assertRaises(ValueError):
                Gateway(0, self.state, None, Mock(), pairing_only=True, **kwargs)
        with self.assertRaises(LoginRejected):
            Auth({'mode':'none'}).login('', '', '127.0.0.1')

    def test_lan_first_and_enabling_password_preserves_both_pairings_and_blocks(self):
        initial = self.start_lan()
        self.assertFalse(initial['hasLogin'])
        self.assertEqual(initial['activeEntries'], ['lan'])
        self.assertFalse((self.state/'auth.json').exists())
        lan = Phone(initial['lan']['port'])
        status, _, headers = lan.request('/api/login', {'username':'lan','password':initial['lan']['code']})
        self.assertEqual(status, 200)
        lan.headers['Cookie'] = headers['Set-Cookie'].split(';')[0]
        active = self.start_direct()
        self.assertEqual(active['activeEntries'], ['direct','lan'])
        book = self.host.direct.auth
        book.pair(False)
        token, device = book.login('direct',book.code,'::1',remember=True)
        book.command_approval(device['id'],True)
        parent = self.host.gateway.auth
        for _ in range(parent.MAX_FAILURES):
            with self.assertRaises(LoginRejected):
                parent.login('admin','', '192.0.2.1')
        password = secrets.token_hex(18)
        changed = self.act('setup', password=password)
        self.assertTrue(changed['hasPassword'] and changed['hasLogin'])
        self.assertEqual(changed['localPort'], active['localPort'])
        self.assertIs(parent, self.host.lan.auth.parent)
        self.assertIs(parent, book.parent)
        self.assertFalse(parent.permitted('192.0.2.1'))
        self.assertTrue(book.can_approve(book.get(token)))
        self.assertEqual(lan.request('/api/auth')[0], 200)
        local = Phone(changed['localPort'])
        self.assertEqual(local.request('/api/auth',extra=lan.headers)[0], 403)
        self.assertEqual(local.request('/api/auth',extra={'Cookie':lan.headers['Cookie']})[0], 401)
        self.assertEqual(local.request('/api/login', {'username':'admin','password':password})[0], 200)
        self.assertEqual(lan.request('/api/login', {'username':'admin','password':password})[0], 403)
        book.pair(False)
        with self.assertRaises(PairingError):
            book.login('admin',password,'::1')
        self.assertEqual(self.act('direct_stop')['activeEntries'], ['lan'])
        self.assertTrue(self.act()['direct']['devices'][0]['commandApproval'])
        self.assertNotIn(password.encode(), (self.state/'auth.json').read_bytes())
        self.assertFalse((self.state/'首次登录.txt').exists())
        self.assertEqual(self.act('stop')['activeEntries'], [])
        self.assertTrue(Host(self.state).status()['hasPassword'])

    def test_desktop_renew_controls_duration_and_only_persists_trusted_grants(self):
        self.start_direct()
        book = self.host.direct.auth
        book.pair(True)
        token, trusted = book.login('direct',book.code,'::1',remember=True)
        book.pair(False)
        _, temp = book.login('direct',book.code,'::1',remember=False)
        now = temp['created'] + 120
        with patch('direct.time.time',return_value=now):
            self.act('direct_renew',id=temp['id'],remember=True,expires=now+999999)
            self.assertEqual(temp['expires'], now+6*3600)
            self.assertFalse(temp['remember'])
            self.act('direct_stop')
            with self.assertRaises(ActionError):
                self.act('direct_renew',id=temp['id'])
            status = self.act('direct_renew',id=trusted['id'],readOnly=False,enabled=True)
            self.assertFalse(status['direct']['active'])
            device, = status['direct']['devices']
            self.assertTrue(device['readOnly'])
            self.assertFalse(device['commandApproval'])
            self.assertEqual(device['renewUntil'], now+30*86400)
            self.assertNotIn(token, str(status))
            self.assertEqual(self.act('direct_start')['direct']['devices'],[device])
            self.act('direct_revoke',id=trusted['id'])
            with self.assertRaises(ActionError):
                self.act('direct_renew',id=trusted['id'])

    def test_failed_first_lan_attempt_does_not_complete_setup(self):
        with patch('desktop_host.private_networks',return_value=[]), self.assertRaises(ActionError):
            self.act('lan_start',address='192.168.1.8/24')
        self.assertFalse(self.act()['setup'])
        self.assertFalse(self.state.exists())

    def test_legacy_account_and_existing_state_are_not_rewritten_by_status_or_setup(self):
        old = self.state.parent/'CodexMobileBridge/config.json'
        old.parent.mkdir()
        auth = dict(mode='password', username='existing', **password_record('original-account'))
        old.write_text(json.dumps({'auth':auth}))
        self.assertEqual(self.act()['username'], 'existing')
        self.act('setup', password='do-not-replace-this-password')
        self.assertFalse((self.state/'auth.json').exists())
        self.assertEqual(self.host.auth(), auth)
        self.act('direct_configure', **self.config)
        book = Devices(self.state,DOMAIN,Auth(auth))
        book.pair(False)
        token,device = book.login('direct',book.code,'::1',remember=True)
        book.command_approval(device['id'],True)
        write_private(cert_path(self.state,DOMAIN),fixture_certificate(days=65))
        before = {p:p.read_bytes() for p in self.state.iterdir()}
        with patch('desktop_host.ipv6_firewall') as firewall, patch('desktop_host.firewall') as lan_firewall:
            fresh = Host(self.state)
            status = fresh.dispatch('setup', {})
            self.assertTrue(status['direct']['devices'][0]['commandApproval'])
            self.assertTrue(status['hasLogin'])
            self.assertEqual(status['direct']['certStatus'], 'valid')
            with patch('direct.time.time', return_value=device['expires']+1):
                self.assertFalse(fresh.status()['direct']['devices'])
            firewall.assert_not_called()
            lan_firewall.assert_not_called()
        self.assertEqual(before, {p:p.read_bytes() for p in self.state.iterdir()})
        self.assertTrue(Devices(self.state,DOMAIN,Auth(auth)).get(token))

    def test_closed_certificate_and_status_have_no_side_effects(self):
        d = self.act('direct_configure', **self.config)['direct']
        self.assertEqual((d['domain'],d['host']), ('phone.example.test', DOMAIN))
        self.assertEqual((d['certStatus'],d['expires'],d['lastSeen']), ('missing',0,0))
        path = cert_path(self.state,DOMAIN)
        saved = fixture_certificate(days=30)
        write_private(path, saved)
        with patch('direct_cert.context_for',side_effect=AssertionError), \
                patch('direct_cert.issue',side_effect=AssertionError):
            d = self.act()['direct']
            self.assertEqual(d['certStatus'],'valid')
            self.assertFalse(d['active'] or d['online'] or d['url'] or d['qr'])
            for value in (*saved.values(), self.config['token']):
                self.assertNotIn(value, json.dumps(d))
            with patch('direct_cert.time.time',return_value=d['expires']-19*86400):
                self.assertEqual(self.act()['direct']['certStatus'],'expiring')
            with patch('direct_cert.time.time',return_value=d['expires']):
                self.assertEqual(self.act()['direct']['certStatus'],'expired')
        for data in (fixture_certificate('other.example.test'), {**saved,'password':'wrong'}, {}):
            write_private(path,data)
            bad = self.act()['direct']
            self.assertEqual((bad['certStatus'],bad['expires']), ('unreadable',0))
            self.assertTrue(bad['configured'])
            self.assertFalse(bad['unreadable'])

    def test_bad_configuration_cannot_be_overwritten_or_mistaken_for_first_run(self):
        self.state.mkdir()
        for name in ('direct-settings.bin','desktop-settings.bin','auth.json'):
            (self.state/name).write_bytes(b'broken')
        fresh = Host(self.state)
        status = fresh.status()
        self.assertTrue(status['setup'] and status['passwordError'] and status['configError'])
        d = status['direct']
        self.assertTrue(d['configured'] and d['unreadable'] and d['configError'])
        self.assertFalse(d['host'] or d['online'])
        for action, fields in [('direct_configure',self.config), ('direct_start',{}),
                               ('setup',{'password':'new-password-here'}),('start',{})]:
            with self.assertRaises(ActionError):
                fresh.dispatch(action,fields)
        for path in self.state.iterdir():
            self.assertEqual(path.read_bytes(), b'broken')

    def test_unreadable_device_file_does_not_hide_a_configured_host(self):
        self.act('direct_configure', **self.config)
        path = Devices(self.state,DOMAIN,None).path
        path.write_bytes(b'broken')
        d = self.act()['direct']
        self.assertEqual(d['host'],DOMAIN)
        self.assertTrue(d['devicesError'])
        self.assertFalse(d['unreadable'])
        with self.assertRaises(ActionError):
            self.act('direct_start')
        self.assertEqual(self.act()['bridge'],'off')
        self.start_lan()
        with self.assertRaises(ActionError):
            self.act('direct_start')
        self.assertEqual(self.act()['activeEntries'],['lan'])
        self.assertEqual(path.read_bytes(),b'broken')

    def test_visit_tracks_accepted_requests_not_polling_or_failed_logins(self):
        self.start_direct()
        book = self.host.direct.auth
        now = int(time.time())
        book.pair(False)
        with self.assertRaises(PairingError):
            book.login('direct','wrong','::1')
        self.assertEqual(self.act()['direct']['lastSeen'],0)
        with patch('direct.time.time',return_value=now):
            token,_ = book.login('direct',book.code,'::1',remember=False)
        with patch('direct.time.time',return_value=now+91):
            self.assertIsNotNone(book.get(token))
            self.assertIsNone(book.get('wrong',{'ip':'::1'}))
            self.assertEqual(self.act()['direct']['lastSeen'],now)
            book.get(token,{'ip':'::1'})
            self.assertEqual(self.act()['direct']['lastSeen'],now+91)
            book.logout(token)
            self.act('direct_stop')
            closed = Host(self.state).status()['direct']
            self.assertEqual(closed['lastSeen'],now+91)
            self.assertFalse(closed['devices'])
            self.assertNotIn(token.encode(), book.seen_path.read_bytes())

    def test_online_with_update_failure_is_not_offline(self):
        self.start_direct()
        service = self.host.direct
        service.server = Mock(url='https://'+DOMAIN+':48673')
        service.thread = Mock()
        service.thread.is_alive.return_value = True
        service.expires = int(time.time()) + 30*86400
        service.error = '域名更新失败'
        d = self.act()['direct']
        self.assertTrue(d['online'] and d['degraded'])
        self.assertEqual(d['warning'],service.error)
        self.assertTrue(d['url'])
        service.error = ''
        self.assertFalse(self.act()['direct']['degraded'])
        (self.state/'direct-settings.bin').write_bytes(b'broken')
        d = self.act()['direct']
        self.assertTrue(d['unreadable'] and d['degraded'] and d['active'] and d['online'])
        self.assertEqual(d['host'],DOMAIN)
        self.assertEqual(self.act('direct_stop')['activeEntries'],[])

    def test_hosted_activity_excludes_shared_and_follows_queued_turns(self):
        self.start_direct()
        self.shared.return_value = True
        self.assertTrue(self.act()['shared'])
        self.assertFalse(self.act()['hostedTasks'])
        native = self.host.gateway.native
        reader = NativeReader('unused')
        native.live['thread'] = reader
        self.assertTrue(self.act('direct_stop')['hostedTasks'])
        def event(kind, turn):
            reader.inbox.receive({'method':'turn/'+kind, 'params':{'threadId':'thread','turn':{'id':turn}}})
            return self.act()['hostedTasks']
        self.assertTrue(event('started','one'))
        self.assertTrue(event('started','two'))
        self.assertTrue(event('completed','one'))
        self.assertFalse(event('completed','two'))
        self.assertTrue(event('started','three'))
        reader.inbox.close()
        self.assertFalse(self.act()['hostedTasks'])
