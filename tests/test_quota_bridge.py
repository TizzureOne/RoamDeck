"""No public listener, browser profile, real Codex home or network service required."""

import hashlib
import http.client
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
import json
import os
from pathlib import Path
import tempfile
import threading
import time
import unittest
from unittest.mock import patch

from desktop_smoke import Gateway, Phone, password_record
from mobile import credit_view, phone_quota, read_only_allows
from native import Native, NativeError, NativeReader, quota_view
from quota_bridge import phone_view, read_snapshot, same_windows


def raw(account='alpha', used=23):
    return {'accountId':account, 'rateLimits':{'primary':{'usedPercent':used, 'windowDurationMins':300,
                                                           'resetsAt':int(time.time())+3600}}}


def marker(account='alpha'):
    return hashlib.sha256(account.encode()).hexdigest()


def snapshot():
    view = quota_view(raw())
    checked = view['checkedAt']
    view['trends'] = [{'actual':[[checked-3600,99],[checked,77]], 'breaks':[],
                       'forecast':[[checked,77],[checked+3600,55]], 'remainingAtReset':55,
                       'exhaustsAt':None, 'reason':None}]
    return view


class ContractTests(unittest.TestCase):
    def test_credit_view_only_exports_the_codex_balance(self):
        basic = {'balance':'12345.6789000000','hasCredits':True,'unlimited':False,'id':'private'}
        direct = {'credits':basic, 'private':'private'}
        other = {'limitId':'other','credits':dict(basic,balance='999')}
        self.assertEqual(credit_view({'rateLimits':direct}),{'balance':'12345.6789'})
        self.assertEqual(credit_view({'rateLimits':other,'rateLimitsByLimitId':{'codex':direct}}),
                         {'balance':'12345.6789'})
        self.assertIsNone(credit_view({'rateLimits':other}))
        self.assertIsNone(credit_view({'rateLimits':direct,'rateLimitsByLimitId':{'codex':{}}}))
        def view(**changes):
            return credit_view({'rateLimits':{'credits':{**basic,**changes}}})
        self.assertEqual(view(balance='0.0000',hasCredits=False),{'balance':'0'})
        self.assertEqual(view(balance='0.0000001'),{'balance':'0.0000001'})
        self.assertEqual(view(unlimited=True),{'unlimited':True})
        self.assertEqual(view(balance=None),{'available':True})
        self.assertIsNone(view(balance=None,hasCredits=False))
        for value in [True, -1, 'private', '1e6', '9'*200, '3\n', '1.0 USD', '1,000']:
            self.assertIsNone(view(balance=value))

    def test_shared_examples(self):
        path = Path(__file__).parent/'fixtures'/'quota-views.json'
        for name, data, restricted, windows in json.loads(path.read_text(encoding='utf-8')):
            with self.subTest(name=name):
                view = quota_view(data)
                self.assertEqual(view['windows'], windows)
                self.assertEqual(view['restricted'], restricted)

    def test_private_fields_dropped_at_all_levels(self):
        data = snapshot()
        for row in [data, data['windows'][0], data['trends'][0]]:
            row.update(accountKey='private', nameHint='private', credits='private', path='private',
                       membership='private', csrf='private', messages=['private'], source='private')
        view = phone_view(data, True)
        self.assertNotIn('private', repr(view))
        self.assertEqual(view['source'], 'desktop')
        self.assertNotIn('trends', phone_view(data, False))

    def test_only_small_reset_jitter_is_equivalent(self):
        a = snapshot()
        reset = a['windows'][0]['resetsAt']
        for value, expected in [(reset-2,True),(reset+1,True),(reset+3,False),(None,False)]:
            b = snapshot()
            b['windows'][0]['resetsAt'] = value
            self.assertEqual(same_windows(a,b),expected)
        b['restricted'] = True
        b['windows'][0]['resetsAt'] = reset
        self.assertFalse(same_windows(a,b))

    def test_malformed_or_stale_snapshot_rejected(self):
        for key, value in [('checkedAt',True), ('checkedAt',int(time.time())-361),
                           ('checkedAt',int(time.time())+120), ('restricted',0), ('windows',[]),
                           ('windows',[{}]*33), ('trends',[]), ('trends',[None])]:
            with self.subTest(key=key), self.assertRaises((ValueError,TypeError,KeyError)):
                phone_view({**snapshot(),key:value}, True)
        for key, value in [('name',{}),('minutes',True),('remaining',-1),('remaining',12.4),
                           ('resetsAt','0'),('resetsAt',int(time.time()))]:
            data = snapshot()
            data['windows'][0][key] = value
            with self.subTest(key=key), self.assertRaises(ValueError):
                phone_view(data, False)
        for key, value in [('actual',[[1,20]]*97),('breaks',[False]),('reason','private'),
                           ('remainingAtReset',False),('forecast',[[0,0]]),('exhaustsAt',1)]:
            data = snapshot()
            data['trends'][0][key] = value
            with self.subTest(key=key), self.assertRaises(ValueError):
                phone_view(data, True)

    def test_loopback_only_response_limits_redirect_and_absolute_timeout(self):
        requests = []
        class Endpoint(BaseHTTPRequestHandler):
            def log_message(self,*args):
                pass

            def do_GET(self):
                requests.append(self.path)
                body = json.dumps(snapshot()).encode()
                self.send_response(302 if mode == 'redirect' else 200)
                self.send_header('Location','/not-allowed')
                self.send_header('Content-Type','text/plain' if mode == 'type' else 'application/json')
                self.send_header('Content-Length',str(999999 if mode == 'large' else len(body)))
                self.send_header('X-Quota-Account','bad' if mode == 'marker' else marker())
                self.end_headers()
                if mode == 'slow':
                    for byte in body:
                        try:
                            self.wfile.write(bytes([byte]))
                        except OSError:
                            break
                        time.sleep(.075)
                else:
                    self.wfile.write(b'!'*len(body) if mode == 'json' else body)

        server = ThreadingHTTPServer(('127.0.0.1',0), Endpoint)
        self.addCleanup(server.server_close)
        threading.Thread(target=server.serve_forever,args=(.05,),daemon=True).start()
        self.addCleanup(server.shutdown)
        def connect(host, port, timeout):
            self.assertEqual((host,port),('127.0.0.1',43127))
            return http.client.HTTPConnection(host, server.server_port, timeout=timeout)
        with patch('quota_bridge.HTTPConnection',connect), patch.dict(os.environ,HTTP_PROXY='http://127.0.0.1:1'):
            for mode in ['type','large','marker','redirect','json','slow']:
                start = time.monotonic()
                self.assertIsNone(read_snapshot(False))
                self.assertLess(time.monotonic()-start, 1.1)
            mode = 'ok'
            self.assertIn('trends', read_snapshot(True)[1])
            self.assertNotIn('trends', read_snapshot(False)[1])
        self.assertEqual(requests,['/api/roam/v1/summary']*6+['/api/roam/v1/overview','/api/roam/v1/summary'])


class NativeTests(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.home = Path(tmp.name)
        self.login = self.home/'auth.json'
        self.login.write_text('a')
        self.enterContext(patch.dict(os.environ,CODEX_HOME=str(self.home)))
        self.native = Native('unused')
        self.addCleanup(self.native.close)
        self.calls = 0
        self.account = 'alpha'
        self.balance = '12345.6700'
        self.used = 23
        self.local = snapshot()
        self.marker = marker()

        def query(reader, method, params):
            self.calls += 1
            self.assertEqual((method,params),('account/rateLimits/read',{'excludeResetCreditDetails':True}))
            reader.codex_home = str(self.home)
            data = raw(self.account,self.used)
            if self.balance is not None:
                data['rateLimits']['credits']={'balance':self.balance,'hasCredits':self.balance!='0',
                                                'unlimited':False,'id':'private'}
            data['rateLimits']['primary']['resetsAt'] = self.local['windows'][0]['resetsAt']
            return data

        self.rpc = query
        self.enterContext(patch.object(NativeReader,'_call',query))
        self.read = self.enterContext(patch('native.read_snapshot',
            side_effect=lambda overview:(self.marker,phone_view(self.local,overview))))

    def test_credit_timeout_only_hides_the_balance(self):
        self.native.quota()
        with patch.object(NativeReader,'_call',side_effect=NativeError('private')) as request:
            view=phone_quota(self.native,True,False)
            self.assertEqual(view['trends'],self.local['trends'])
            self.assertIsNone(view['credits'])
            self.assertNotIn('private',repr(view))
            self.assertIsNone(phone_quota(self.native,False,False)['credits'])
            request.assert_called_once()

    def test_credit_lookup_rejects_switched_account_or_login(self):
        self.native.quota()
        self.account='beta'
        with self.assertRaises(NativeError):
            phone_quota(self.native,True,False)
        self.account='alpha'
        def switch(reader,method,params):
            self.login.write_text('switched in flight')
            return self.rpc(reader,method,params)
        with patch.object(NativeReader,'_call',switch), self.assertRaises(NativeError):
            phone_quota(self.native,True,False)

    def test_phone_credits_match_the_account_and_keep_the_desktop_chart(self):
        self.local['credits']={'balance':'999999'}
        data=phone_quota(self.native,False,False)
        self.assertEqual(data['credits']['balance'],'12345.67')
        self.assertEqual(data['source'],'desktop')
        self.assertNotIn('private',repr(data))
        first_calls=self.calls
        overview=phone_quota(self.native,True,False)
        self.assertEqual(overview['credits'],data['credits'])
        self.assertEqual(overview['trends'],self.local['trends'])
        self.assertEqual(self.calls,first_calls)
        self.read.side_effect=lambda _:None
        native=phone_quota(self.native,True,False)
        self.assertEqual(native['source'],'native')
        self.assertEqual(native['credits'],data['credits'])
        self.assertNotIn('trends',native)
        self.login.write_text('other user')
        self.account='beta'
        self.balance='0'
        self.assertEqual(phone_quota(self.native,False,True)['credits']['balance'],'0')

    def test_credit_refresh_never_reuses_a_missing_balance(self):
        self.assertIn('credits',phone_quota(self.native,False,False))
        self.balance=None
        with patch('time.monotonic',return_value=time.monotonic()+31):
            data=phone_quota(self.native,True,False)
            self.assertIsNone(data['credits'])
            self.assertIn('trends',data)

    def test_only_first_connection_calls_cli_then_disable_and_recover(self):
        self.assertEqual(self.native.quota()['source'],'desktop')
        self.native.quota_expiry = 0
        self.assertIn('trends',self.native.quota_overview())
        self.assertEqual(self.calls,1)
        self.read.side_effect = None
        self.read.return_value = None
        self.assertNotIn('trends',self.native.quota_overview())
        self.assertEqual(self.native.quota()['source'],'native')
        self.assertEqual(self.calls,2)
        self.read.return_value = marker(),phone_view(snapshot(),True)
        self.assertEqual(self.native.quota_overview()['source'],'desktop')
        self.assertEqual(self.calls,2)

    def test_missing_marker_and_home_changes(self):
        self.account = None
        self.assertEqual(self.native.quota()['source'],'native')
        self.read.assert_not_called()
        self.login.write_text('switched')
        self.account = 'beta'
        self.assertNotIn('trends',self.native.quota_overview())
        self.assertEqual(self.calls,2)
        self.login.unlink()
        self.marker = marker('beta')
        self.assertEqual(self.native.quota()['source'],'native')
        self.assertEqual(self.calls,3)

    def test_mismatch_after_matching_invalidates_short_cache(self):
        self.native.quota()
        self.marker = marker('other')
        self.used = 65
        result = self.native.quota_overview()
        self.assertEqual(result['windows'][0]['remaining'],35)
        self.assertNotIn('trends',result)
        self.assertEqual(self.calls,2)

    def test_login_changed_in_flight(self):
        def replace_login(overview):
            self.login.write_text('second user')
            return marker(), phone_view(self.local,overview)
        self.read.side_effect = replace_login
        with self.assertRaises(NativeError):
            self.native.quota_overview()

    def test_manual_newer_reading_never_mixed_with_older_chart(self):
        self.local['checkedAt'] -= 60
        self.assertEqual(self.native.quota()['source'],'desktop')
        self.native.quota_expiry = 0
        self.used = 42
        self.assertEqual(self.native.quota(refresh=True)['windows'][0]['remaining'],58)
        self.assertNotIn('trends',self.native.quota())
        self.assertEqual(self.calls,2)
        self.assertEqual(self.native.quota()['source'],'native')
        # Even when rounded to the same second, the old reading cannot replace 58%.
        self.local = snapshot()
        self.local['checkedAt'] = self.native.quota_cache['checkedAt']
        self.assertEqual(self.native.quota()['windows'][0]['remaining'],58)
        with patch('time.time',return_value=self.native.quota_cache['checkedAt']+2):
            self.local = snapshot()
            self.assertEqual(self.native.quota_overview()['source'],'desktop')

    def test_reset_expiry_and_both_services_down(self):
        self.read.side_effect = lambda overview:None
        self.native.quota()
        self.native.quota_cache['windows'][0]['resetsAt'] = 1
        self.native.quota()
        self.assertEqual(self.calls,2)
        self.native.quota_expiry = 0
        with patch.object(NativeReader,'_call',side_effect=NativeError('private')) as rpc:
            with self.assertRaises(NativeError):
                self.native.quota(refresh=True)
            rpc.assert_called_once()

    def test_reset_while_waiting_for_desktop(self):
        now = int(time.time())
        self.local['windows'][0]['resetsAt'] = now+1
        def delayed(overview):
            clock.return_value = now+1
            self.local['windows'][0]['resetsAt'] = now+300*60
            return None
        self.read.side_effect = delayed
        with patch('time.time', return_value=now) as clock:
            result = self.native.quota()
        self.assertEqual(result['windows'][0]['resetsAt'],now+300*60)
        self.assertEqual(self.calls,2)


class GatewayTests(unittest.TestCase):
    paths = ('/api/quota','/api/quota/overview')

    @classmethod
    def setUpClass(cls):
        tmp = tempfile.TemporaryDirectory()
        cls.addClassCleanup(tmp.cleanup)
        cls.native = Native('unused')
        cls.addClassCleanup(cls.native.close)
        config = {'mode':'password','username':'smoke',**password_record('pass')}
        cls.server = Gateway(0,Path(tmp.name),config,cls.native)
        cls.addClassCleanup(cls.server.server_close)
        threading.Thread(target=cls.server.serve_forever,args=(.05,),daemon=True).start()
        cls.addClassCleanup(cls.server.shutdown)

    def setUp(self):
        self.phone = Phone(self.server.server_port)

    def test_paths_cache_and_logout(self):
        for path in self.paths:
            self.assertEqual(self.phone.request(path)[0],401)
            self.assertFalse(read_only_allows('GET',path,'refresh=1'))
        self.phone.login('pass')
        self.assertTrue(self.phone.request('/api/auth')[1]['quotaOverview'])
        for path in self.paths:
            self.assertEqual(self.phone.request(path+'?url=/api/state')[0],400)
            self.assertEqual(self.phone.request(path,{})[0],400)
        with patch.object(self.native,'quota',return_value={'windows':[]}) as fetch:
            for path in self.paths:
                status, _, headers = self.phone.request(path+'?refresh=1')
                self.assertEqual(status,200)
                self.assertEqual(headers['Cache-Control'],'no-store')
                self.assertNotIn('X-Quota-Account',headers)
                self.assertTrue(fetch.call_args.kwargs['refresh'])
            self.assertEqual(self.phone.request('/api/logout',{})[0],200)
            for path in self.paths:
                self.assertEqual(self.phone.request(path)[0],401)
            self.assertEqual(fetch.call_count,2)

    def test_disabled_capability_and_outage(self):
        self.phone.login('pass')
        with patch.object(self.server,'session_view',return_value={'readOnly':False,'quota':False}), \
                patch.object(self.native,'quota') as fetch:
            for path in self.paths:
                self.assertEqual(self.phone.request(path)[0],403)
            fetch.assert_not_called()
        with patch.object(self.native,'quota',side_effect=NativeError('private')):
            for path in self.paths:
                self.assertEqual(self.phone.request(path)[:2],(503,{'error':'额度暂时不可用'}))

    def test_revoked_in_flight(self):
        def revoke(**kwargs):
            self.server.auth.logout(self.phone.headers['Cookie'].split('=',1)[1])
            return {'private':True}
        for path in self.paths:
            self.phone.login('pass')
            with patch.object(self.native,'quota',side_effect=revoke):
                status, result, _ = self.phone.request(path)
                self.assertEqual(status,401)
                self.assertNotIn('private',result)
