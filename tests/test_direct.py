"""Offline tests for the isolated TLS gateway. Only bind loopback."""
import datetime as dt
import http.client
import json
from pathlib import Path
import secrets
import socket
import ssl
import sys
import tempfile
import threading
import unittest
from unittest.mock import Mock, patch

sys.path.insert(0,str(Path(__file__).resolve().parents[1]/'desktop'))
from direct import Direct, DirectGateway, Devices, PairingError
from direct_cert import Provider, context_for, prepare_certificate, cert_path
from direct_settings import DirectError, TERMS, checked_config,configure,read_config,write_private
import direct_network
from direct_network import pick_address, rule_args
from vendor.bridge_auth import Auth


DOMAIN='rd.phone.example.test'


def fixture_certificate(domain=DOMAIN, days=0):
    from cryptography import x509
    from cryptography.hazmat.primitives import hashes,serialization as ser
    from cryptography.hazmat.primitives.asymmetric import ec
    key=ec.generate_private_key(ec.SECP256R1())
    now=dt.datetime.now(dt.timezone.utc)
    name=x509.Name([x509.NameAttribute(x509.NameOID.COMMON_NAME,domain)])
    cert=(x509.CertificateBuilder().subject_name(name).issuer_name(name).public_key(key.public_key())
          .serial_number(x509.random_serial_number()).not_valid_before(now-dt.timedelta(minutes=2))
           .not_valid_after(now+dt.timedelta(days=days,hours=1)).add_extension(
             x509.SubjectAlternativeName([x509.DNSName(domain)]),False).sign(key,hashes.SHA256()))
    password=secrets.token_hex(16)
    private=key.private_bytes(ser.Encoding.PEM,ser.PrivateFormat.PKCS8,ser.BestAvailableEncryption(password.encode()))
    return {'chain':cert.public_bytes(ser.Encoding.PEM).decode(),'key':private.decode(),'password':password}


def fixture_context(folder,domain=DOMAIN):
    stored=fixture_certificate(domain)
    ctx,expires=context_for(folder,stored,domain)
    return ctx,ssl.create_default_context(cadata=stored['chain'])


class DirectTests(unittest.TestCase):
    def setUp(self):
        temp=tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.state=Path(temp.name)
        self.parent=Auth({})
        self.book=Devices(self.state,DOMAIN,self.parent)

    def test_same_bookmark_and_cookie_survive_ipv6_to_tailscale_without_new_login(self):
        from direct import TailscaleHTTPS
        ctx,verify=fixture_context(self.state)
        bridge=Mock(read_only=False,approval=None,codex_home=self.state)
        bridge.native.desktop_mode.return_value='shared'
        bridge.native.desktop_switch=None
        active=DirectGateway(bridge,self.book,'::1',DOMAIN,ctx,port=0)
        self.addCleanup(active.server_close)
        network=('127.0.0.1', {'127.0.0.1':'phone'})
        ts=TailscaleHTTPS(bridge,self.book,network,DOMAIN,ctx,4_000_000_000,port=active.server_port)
        self.addCleanup(ts.server_close)
        self.assertEqual(active.url,ts.url)
        self.assertFalse(ts.verify_request(None,('192.168.50.7',4321)))
        self.assertFalse(ts.verify_request(None,('100.99.1.88',4321)))
        for listener in (active,ts):
            threading.Thread(target=listener.serve_forever,args=(.05,),daemon=True).start()
            self.addCleanup(listener.shutdown)

        def call(address, path='/api/auth', body=None, cookie='', **extra):
            raw=socket.create_connection((address,ts.server_port),timeout=4)
            with verify.wrap_socket(raw,server_hostname=DOMAIN) as tls:
                conn=http.client.HTTPConnection(DOMAIN)
                conn.sock=tls
                headers={'Host':f'{DOMAIN}:{ts.server_port}', 'Origin':active.url,'Cookie':cookie,
                         'Content-Type':'application/json',**extra}
                conn.request('POST' if body else 'GET',path,json.dumps(body) if body else None,headers)
                response=conn.getresponse()
                return response.status,response.read(),response.headers
        self.assertEqual(call('127.0.0.1')[0],401)
        self.assertEqual(call('127.0.0.1',Host=f'127.0.0.1:{ts.server_port}')[0],403)
        self.assertIn(b'data-tailscale="true"',call('127.0.0.1','/')[1])
        for read_only in (True,False):
            self.book.pair(read_only)
            login={'username':'direct','password':self.book.code,'remember':True}
            code,body,headers=call('::1','/api/login',login)
            self.assertEqual(code,200)
            cookie=headers['Set-Cookie'].split(';')[0]
            self.assertTrue(cookie.startswith('__Host-RoamDeckDevice='))
            code,switched,_=call('127.0.0.1',cookie=cookie)
            self.assertEqual(code,200)
            self.assertEqual(json.loads(body),json.loads(switched))
            self.assertEqual(json.loads(switched)['readOnly'],read_only)
            self.assertEqual(len(self.book.view()['devices']),1)
            self.assertEqual(call('127.0.0.1','/api/logout',{'test':1},cookie)[0],403)
            self.book.revoke(self.book.view()['devices'][0]['id'])
            for address in ('::1','127.0.0.1'):
                self.assertEqual(call(address,cookie=cookie)[0],401)

    def test_configuration_is_protected(self):
        token=secrets.token_hex(16)
        record=dict(provider='dynv6',domain='phone.example.test',token=token,terms=TERMS)
        configure(self.state,record)
        stored=(self.state/'direct-settings.bin').read_bytes()
        self.assertNotIn(token.encode(),stored)
        self.assertEqual(read_config(self.state),record)
        for bad in ('a.example/hi','a.com:8791','[::1]','https://a.b.net','evil.a.b?x'):
            with self.assertRaises(DirectError):
                checked_config('dynv6',bad,token,TERMS)
        with self.assertRaises(DirectError):
            checked_config('dynv6',record['domain'],token,False)

    def test_network_boundaries(self):
        rows=[dict(nic='n1',ip='2400:1234::1',origin='Random'),
              dict(nic='n1',ip='2400:1234::2',origin='Dhcp')]
        self.assertEqual(pick_address(rows)[1],rows[1]['ip'])
        self.assertEqual(pick_address(rows,'n1',rows[0]['ip'])[1],rows[0]['ip'])
        with self.assertRaises(DirectError): pick_address(rows,'n2')
        with self.assertRaises(DirectError): pick_address([dict(nic='n1',ip='fe80::2')])
        args=rule_args('X:/runtime/python.exe',True)
        self.assertEqual(args[4:-3],rule_args('X:/runtime/python.exe',False)[4:])
        for value in ('profile=private','localport=48673','protocol=TCP','localip=2000::/3',
                      'remoteip=2000::/3','program=X:/runtime/python.exe'):self.assertIn(value,args)

    def test_migrated_rule_retains_its_label_and_stays_scoped_to_current_program(self):
        program=Path(direct_network.__file__).resolve().parent.parent/'runtime/python.exe'
        label='RoamDeck IPv6 HTTPS 48673 001122334455'
        result=Mock(stdout=(label+'\n').encode())
        with patch.object(direct_network.subprocess,'run',return_value=result):
            self.assertEqual(direct_network.matching_rule(program),label)
            for value in ('conflict',label+' extra','RoamDeck IPv6 HTTPS 8791 001122334455'):
                result.stdout=value.encode()
                with self.assertRaises(DirectError):
                    direct_network.matching_rule(program)
        with patch.object(direct_network.sys,'executable',str(program)), \
             patch.object(Path,'is_file',return_value=True), \
             patch.object(direct_network,'matching_rule',side_effect=[label,label,None]), \
             patch.object(direct_network.subprocess,'run') as run:
            direct_network.change_firewall(True)
            run.assert_not_called()
            direct_network.change_firewall(False)
            run.assert_called_once()
            command=run.call_args.kwargs['env']['RD_HTTPS']
            for value in ('delete rule','name='+label,'program='+str(program),'profile=private',
                          'localport=48673','localip=2000::/3','remoteip=2000::/3'):
                self.assertIn(value,command)

    def test_dns_owns_only_its_record(self):
        p=Provider(dict(provider='dynv6',domain='phone.example.test',token='fake'),self.state)
        self.assertEqual(p.domain,DOMAIN)
        p.zone='5'
        existing={'type':'AAAA','name':'rd','id':123,'data':'2400:1234::1'}
        p._dyn=Mock(return_value=[existing])
        with self.assertRaises(DirectError):p.update('2400:1234::2')
        self.assertEqual(p._dyn.call_count,1)
        p._dyn=Mock(side_effect=[[],existing,[existing],{}])
        p.update('2400:1234::1')
        p.update('2400:1234::2')
        self.assertEqual(p._dyn.call_args.args,('PATCH','5/records/123',dict(name='rd',type='AAAA',data='2400:1234::2')))

    def test_split_dns_opt_in_and_removal_never_write_public_addresses(self):
        provider=Provider(dict(provider='dynv6',domain='phone.example.test',token='fake'),self.state)
        provider._dyn=Mock(side_effect=AssertionError('Public DNS must not change'))
        with self.assertRaises(DirectError):
            provider.save_split_dns('192.168.1.2','pc')
        provider.save_split_dns('100.99.1.7','pc')
        self.assertEqual(provider.tailscale_record(),
                         {'mode':'split', 'address':'100.99.1.7', 'node':'pc'})
        self.assertNotIn(b'100.99.1.7',provider.tail_path.read_bytes())
        provider.unlink_tailscale()
        self.assertFalse(provider.tail_path.exists())
        provider._dyn.assert_not_called()

    def test_legacy_a_record_preserves_ipv6_and_refuses_unowned_or_edited_records(self):
        provider=Provider(dict(provider='dynv6',domain='phone.example.test',token='fake'),self.state)
        provider.zone='5'
        aaaa={'type':'AAAA','name':'rd','id':123,'data':'2400:1234::1'}
        a={'type':'A','name':'rd','id':456,'data':'100.99.1.7'}
        provider._dyn=Mock(side_effect=[[],aaaa])
        provider.update(aaaa['data'])
        for record in (a, {**a,'type':'CNAME'}, {**a,'data':'192.168.1.7'}):
            provider._dyn=Mock(return_value=[aaaa,record])
            with self.assertRaises(DirectError):
                provider.update('2400:1234::2')
            provider._dyn.assert_called_once_with('GET','5/records')
        write_private(provider.tail_path,dict(id=456,zone='5',address=a['data'],node='pc'))
        with self.assertRaises(DirectError):
            provider.save_split_dns(a['data'],'pc')
        provider._dyn=Mock(side_effect=[[a,aaaa],{}])
        provider.update('2400:1234::2')
        self.assertEqual(provider._dyn.call_args.args[1],'5/records/123')
        for edited in ({**a,'data':'100.99.1.8'},{**a,'id':789}):
            provider._dyn=Mock(return_value=[aaaa,edited])
            with self.assertRaises(DirectError): provider.update(aaaa['data'])
            with self.assertRaises(DirectError): provider.unlink_tailscale()
            self.assertTrue(all(c.args[0]=='GET' for c in provider._dyn.call_args_list))
        provider._dyn=Mock(side_effect=[[aaaa,a],{}])
        provider.unlink_tailscale()
        self.assertEqual(provider._dyn.call_args.args,('DELETE','5/records/456'))
        self.assertFalse(provider.tailscale_record())
        self.assertTrue(provider.last_sync('2400:1234::2'))

    def test_encrypted_certificate_can_be_recovered_without_a_second_order(self):
        secret=secrets.token_urlsafe(28)
        bundle={'key':secret}
        with patch('direct_cert.context_for',side_effect=OSError('transient')):
            with self.assertRaises(OSError):
                prepare_certificate(self.state,DOMAIN,bundle)
        old=cert_path(self.state,DOMAIN)
        staged=old.with_suffix('.pending.bin')
        self.assertFalse(old.exists())
        self.assertNotIn(secret.encode(),staged.read_bytes())
        with patch('direct_cert.context_for',return_value=('new',4_000_000_000)) as load:
            self.assertEqual(prepare_certificate(self.state,DOMAIN),('new',4_000_000_000))
            load.assert_called_once_with(self.state,bundle,DOMAIN)
        self.assertFalse(staged.exists())
        self.assertNotIn(secret.encode(),old.read_bytes())

    def service(self):
        configure(self.state,dict(provider='dynv6',domain='phone.example.test',
                                  token=secrets.token_hex(16),terms=TERMS))
        run=Direct(self.state, Mock(auth=self.parent), lambda url:'qr')
        run.context='old'
        run.expires=4_000_000_000
        run.provider.zone='5'
        self.addCleanup(run.close)
        return run

    def test_address_change_fails_closed_and_recovers_same_device(self):
        run=self.service()
        ip='2400:1234::1'
        new='2400:1234::2'
        run.auth.pair(False)
        cookie,_=run.auth.login('direct',run.auth.code,'::1',remember=True)
        existing={'type':'AAAA','name':'rd','id':123,'data':ip}
        run.provider._dyn=Mock(side_effect=[[],existing,[existing],{}])
        opened=[]
        def start(address,ctx):
            opened.append((address,ctx))
            run.server=Mock()
            run.thread=Mock()
            run.thread.is_alive.return_value=True
        with patch.object(run,'open',side_effect=start),patch('direct.discover',return_value=('nic',ip)) as discover:
            run._tick()
            self.assertTrue(run.retry.wait(4))
            run.retry.clear()
            run._tick()
            run._tick()
            self.assertEqual(run.provider._dyn.call_count,2)
            self.assertEqual(opened,[(ip,'old')])
            old=run.server
            discover.return_value=('nic',new)
            run._tick()
            self.assertTrue(run.retry.wait(4))
            run._tick()
            old.shutdown.assert_called_once()
            old.server_close.assert_called_once()
            self.assertEqual(opened,[(ip,'old'),(new,'old')])
            self.assertEqual(run.provider.last_sync(ip),0)
            self.assertGreater(run.provider.last_sync(new),0)
            discover.assert_called_with('nic',new,timeout=60)
            discover.side_effect=DirectError('offline')
            with self.assertRaises(DirectError):
                run._tick()
            self.assertIsNone(run.server)
            discover.side_effect=None
            run._tick()
            self.assertEqual(opened[-1],(new,'old'))
            self.assertEqual(run.provider._dyn.call_count,4)
            self.assertIsNotNone(run.auth.get(cookie))
            run.close()
            self.assertIsNone(run.auth.get(cookie))
            self.assertIsNotNone(Devices(self.state,DOMAIN,self.parent).get(cookie))

    def test_slow_discovery_never_extends_live_address_check_deadline(self):
        run=self.service()
        run.nic,run.address='nic','2400:1234::1'
        run.server=Mock()
        run.thread=Mock()
        run.checked_at=100
        with patch('direct.time.monotonic', return_value=160), patch('direct.discover',side_effect=DirectError('timeout')) as probe:
            with self.assertRaises(DirectError): run._tick()
            probe.assert_called_once_with('nic','2400:1234::1',timeout=18)
            self.assertIsNone(run.server)
        run.server=Mock()
        run.thread=Mock()
        def after_gap(nic, address, *, timeout):
            self.assertIsNone(run.server)
            self.assertEqual(timeout,60)
            raise DirectError('offline')
        with patch('direct.time.monotonic',return_value=190), patch('direct.discover',side_effect=after_gap):
            with self.assertRaises(DirectError): run._tick()

    def test_refresh_cadence_includes_probe_time_and_retries_once_after_loss(self):
        run=self.service()
        run.server=Mock()
        run.thread=Mock()
        def lose():
            run.address=None
            run.server=None
            raise DirectError('offline')
        with patch.object(run,'_tick',return_value=None) as tick, patch.object(run.retry,'wait',side_effect=lambda _:run.stop.set()) as wait:
            with patch('direct.time.monotonic',side_effect=[10,60]):
                run.run()
            wait.assert_called_once_with(10)
            run.stop.clear()
            tick.side_effect=lose
            run.run()
            wait.assert_called_with(5)
            run.stop.clear()
            run.run()
            wait.assert_called_with(60)

    def test_failed_renewal_keeps_valid_listener_and_status_until_retry(self):
        run=self.service()
        import time
        run.expires=int(time.time())+3600
        run.address='2400::a'
        run.sync=int(time.time())
        run.next_sync=run.sync+7200
        run.server=Mock(context='old',url='https://rd.example.test')
        run.thread=Mock()
        with patch('direct.discover',return_value=('nic',run.address)), \
             patch('direct.issue',side_effect=[DirectError('test failure'),('valid',4_000_000_000)]) as request, \
             patch.object(run.provider,'update'):
            run._tick()
            self.assertTrue(run.retry.wait(4))
            run._tick()
            self.assertTrue(run.view()['online'])
            self.assertEqual(run.view()['error'],'test failure')
            self.assertEqual(run.server.context,'old')
            request.assert_called_once()
            run.refresh()
            run.retry.clear()
            run._tick()
            self.assertTrue(run.retry.wait(4))
            run._tick()
            self.assertEqual(run.view()['error'],'')
            self.assertEqual(run.server.context,'valid')
            run.server.shutdown.assert_not_called()

    def test_limit_expiry_and_persistence(self):
        b=self.book
        b.pair(True)
        token,session=b.login('direct',b.code,'::1',remember=True)
        self.assertTrue(session['readOnly'])
        self.assertNotIn(token.encode(),b.path.read_bytes())
        self.assertNotIn(token,str(b.view()))
        b=Devices(self.state,DOMAIN,self.parent)
        self.assertEqual(session,b.get(token,{'ip':'2400::123'}))
        b.pair(False)
        temp,_=b.login('direct',b.code,'::1',remember=False)
        self.assertIsNone(Devices(self.state,DOMAIN,self.parent).get(temp))
        b.revoke(session['id'])
        self.assertIsNone(Devices(self.state,DOMAIN,self.parent).get(token))
        b.pair(False)
        for i in range(5):
            with self.assertRaises(PairingError): b.login('direct','bad','::1')
        self.assertFalse(b.view()['code'])
        b.pair(True)
        with patch('direct.time.monotonic',return_value=b.until+10):
            with self.assertRaises(PairingError): b.login('direct',b.code,'::1')

    def test_renew_temporary_preserves_permissions_and_does_not_persist_or_stack(self):
        book=self.book
        book.pair(False)
        token,device=book.login('direct',book.code,'::1',remember=False)
        book.command_approval(device['id'],True)
        before=device.copy()
        book.pair(True)
        _,other=book.login('direct',book.code,'::1',remember=True)
        untouched=other.copy()
        now=before['expires']-30
        with patch('direct.time.time',return_value=now):
            book.renew(device['id'])
            book.renew(device['id'])
            self.assertEqual(device,{**before,'expires':now+6*3600})
            self.assertEqual(other,untouched)
            self.assertIsNone(Devices(self.state,DOMAIN,self.parent).get(token))
        with patch('direct.time.time',return_value=before['expires']):
            self.assertTrue(book.can_approve(book.get(token)))
        with patch('direct.time.time',return_value=device['expires']):
            with self.assertRaises(DirectError):
                book.renew(device['id'])
            self.assertIsNone(book.get(token))

    def test_renew_trusted_requires_original_browser_before_old_deadline(self):
        book=self.book
        book.pair(True)
        token,device=book.login('direct',book.code,'::1',remember=True)
        before=device.copy()
        now=before['expires']-180
        with patch('direct.time.time',return_value=now):
            book.renew(device['id'])
            book.renew(device['id'])
            self.assertEqual(device,{**before,'renewUntil':now+30*86400})
            book.close()
            with self.assertRaises(DirectError):
                book.renew(device['id'])
            saved=Devices(self.state,DOMAIN,self.parent)
            self.assertEqual(saved.view()['devices'][0]['renewUntil'],now+30*86400)
            self.assertFalse(saved.can_approve(saved.get(token)))
            self.assertNotIn(token,str(saved.view()))
        with patch('direct.time.time',return_value=before['expires']):
            self.assertIsNone(saved.get(token))
            with self.assertRaises(DirectError):
                saved.renew(device['id'])
            self.assertFalse(Devices(self.state,DOMAIN,self.parent).view()['devices'])

    def test_renew_rejects_unknown_revoked_and_logged_out_devices(self):
        book=self.book
        for event in ('logout','revoke'):
            book.pair(False)
            token,device=book.login('direct',book.code,'::1',remember=True)
            with patch('direct.time.time',return_value=device['created']+60):
                book.renew(device['id'])
                if event=='logout':
                    book.logout(token)
                else:
                    book.revoke(device['id'])
                for ident in (device['id'],None,''):
                    with self.assertRaises(DirectError):
                        book.renew(ident)
                self.assertIsNone(Devices(self.state,DOMAIN,self.parent).get(token))

    def test_renew_write_failure_rolls_back_both_steps(self):
        book=self.book
        book.pair(False)
        token,device=book.login('direct',book.code,'::1',remember=True)
        book.command_approval(device['id'],True)
        with patch('direct.time.time',return_value=device['created']+30):
            with patch.object(book,'persist',side_effect=OSError), self.assertRaises(DirectError):
                book.renew(device['id'])
            self.assertNotIn('renewUntil',device)
            book.renew(device['id'])
            pending=device.copy()
            with patch.object(book,'persist',side_effect=OSError), self.assertRaises(DirectError):
                book.sync_renewal(device)
            self.assertEqual(device,pending)
            self.assertEqual(Devices(self.state,DOMAIN,self.parent).get(token),pending)
            book.sync_renewal(device)
            self.assertTrue(book.can_approve(device))
            self.assertEqual(device['expires'],pending['renewUntil'])
            self.assertNotIn('renewUntil',device)
            self.assertEqual(Devices(self.state,DOMAIN,self.parent).get(token),device)

    def test_command_permission_follows_only_the_same_trusted_browser(self):
        book=self.book
        book.pair(False)
        token,device=book.login('direct',book.code,'::1',remember=True)
        self.assertFalse(book.can_approve(device))
        book.command_approval(device['id'],True)
        self.assertTrue(book.can_approve(device))
        book.pair(False)
        other,_=book.login('direct',book.code,'::1',remember=True)
        book.close()
        self.assertFalse(book.can_approve(device))
        fresh=Devices(self.state,DOMAIN,self.parent)
        self.assertTrue(fresh.can_approve(fresh.get(token)))
        self.assertFalse(fresh.can_approve(device))
        self.assertFalse(fresh.can_approve(fresh.get(other)))
        fresh.command_approval(device['id'],False)
        self.assertFalse(fresh.can_approve(fresh.get(token)))
        fresh.close()
        again=Devices(self.state,DOMAIN,self.parent)
        self.assertFalse(again.can_approve(again.get(token)))
        again.command_approval(device['id'],True)
        original=again.get(token)
        again.revoke(device['id'])
        self.assertFalse(again.can_approve(original))
        self.assertIsNone(Devices(self.state,DOMAIN,self.parent).get(token))
        again.pair(False)
        _,new=again.login('direct',again.code,'::1',remember=True)
        self.assertFalse(again.can_approve(new))

    def test_temporary_grant_expires_and_read_only_cannot_opt_in(self):
        book=self.book
        book.pair(True)
        _,readonly=book.login('direct',book.code,'::1',remember=True)
        with self.assertRaises(DirectError):
            book.command_approval(readonly['id'],True)
        self.assertFalse(book.can_approve(readonly))
        book.pair(False)
        token,device=book.login('direct',book.code,'::1',remember=False)
        book.command_approval(device['id'],True)
        self.assertTrue(book.can_approve(device))
        book.persist()
        self.assertIsNone(Devices(self.state,DOMAIN,self.parent).get(token))
        book.close()
        self.assertFalse(book.can_approve(device))

    def test_trusted_approval_ends_on_logout_or_expiry(self):
        book=self.book
        for event in ('logout','expiry'):
            book.pair(False)
            token,device=book.login('direct',book.code,'::1',remember=True)
            book.command_approval(device['id'],True)
            if event=='logout':
                book.logout(token)
            with patch('direct.time.time',return_value=device['expires'] if event=='expiry' else device['created']):
                self.assertFalse(book.can_approve(device))
                with self.assertRaises(DirectError):
                    book.command_approval(device['id'],True)
                self.assertIsNone(Devices(self.state,DOMAIN,self.parent).get(token))

    def test_unsaved_browser_permission_does_not_change(self):
        book=self.book
        book.pair(False)
        token,device=book.login('direct',book.code,'::1',remember=True)
        for enabled in (True,False):
            with patch('direct.write_private',side_effect=OSError), self.assertRaises(DirectError):
                book.command_approval(device['id'],enabled)
            self.assertIs(book.can_approve(device),not enabled)
            fresh=Devices(self.state,DOMAIN,self.parent)
            self.assertIs(fresh.can_approve(fresh.get(token)),not enabled)
            book.command_approval(device['id'],enabled)

    def test_grant_can_be_switched_off_with_direct_listener_stopped(self):
        from desktop_host import Host, ActionError
        configure(self.state,dict(provider='dynv6',domain='phone.example.test',token='fixture-ddns-key',terms=TERMS))
        book=self.book
        book.pair(False)
        token,device=book.login('direct',book.code,'::1',remember=True)
        book.command_approval(device['id'],True)
        book.close()
        host=Host(self.state,port=0)
        self.addCleanup(host.stop)
        host.direct_action('direct_approval',{'id':device['id'],'enabled':False})
        with self.assertRaises(ActionError):
            host.direct_action('direct_approval',{'id':device['id'],'enabled':True})
        fresh=Devices(self.state,DOMAIN,self.parent)
        self.assertIsNotNone(fresh.get(token))
        self.assertFalse(fresh.can_approve(fresh.get(token)))

    def test_https_pair_revoke_and_isolation(self):
        ctx,verify=fixture_context(self.state)
        root=Mock(read_only=False,approval=None)
        root.native.list.return_value=([],None)
        root.native.desktop_mode.return_value='independent'
        root.native.desktop_switch.view.return_value={'phase':'idle'}
        root.native.desktop_switch.request.return_value={'switchConfirm':'direct-only'}
        root.native.picker.return_value=([],None)
        root.codex_home=self.state
        root.receipts.path=self.state/'receipts.sqlite'
        srv=DirectGateway(root,self.book,'::1',DOMAIN,ctx,port=0)
        thread=threading.Thread(target=srv.serve_forever,args=(.05,),daemon=True)
        thread.start()
        self.addCleanup(srv.server_close)
        self.addCleanup(srv.shutdown)
        host=f'{DOMAIN}:{srv.server_port}'
        def call(path,obj=None,cookie='',csrf='',target=host,origin=None,name=DOMAIN):
            raw=socket.create_connection(('::1',srv.server_port),timeout=4)
            with verify.wrap_socket(raw,server_hostname=name) as tls:
                self.assertIn(tls.version(),('TLSv1.2','TLSv1.3'))
                conn=http.client.HTTPConnection(DOMAIN)
                conn.sock=tls
                hdr={'Host':target,'Origin':origin or srv.url,'X-CSRF-Token':csrf,'Cookie':cookie,'Content-Type':'application/json'}
                if isinstance(obj,bytes):
                    hdr.update({'Content-Type':'application/octet-stream','X-File-Name':'notes.md'})
                    conn.request('POST',path,obj,hdr)
                else:
                    conn.request('GET' if obj is None else 'POST',path,None if obj is None else json.dumps(obj),hdr)
                response=conn.getresponse()
                return response.status,response.read(),response.headers
        self.assertIn(b'data-direct="true"',call('/')[1])
        quota_paths=('/api/quota','/api/quota/overview')
        root.native.quota.return_value=root.native.quota_overview.return_value={'windows':[]}
        for path in quota_paths:
            self.assertEqual(call(path)[0],401)
        self.assertEqual(call('/api/auth')[0],401)
        self.assertEqual(call('/api/threads')[0],401)
        self.assertEqual(call('/api/threads/00000000-0000-0000-0000-000000000000/file')[0],401)
        self.assertEqual(call('/',target='localhost')[0],403)
        with self.assertRaises((OSError,ssl.SSLError)):call('/',name='other.example.test')
        self.book.pair(False)
        login={'username':'direct','password':self.book.code,'remember':True}
        self.assertEqual(call('/api/login',login,origin='https://evil.example.com')[0],403)
        status,data,hdr=call('/api/login',login)
        self.assertEqual(status,200,data)
        self.assertEqual(call('/api/login',login)[0],403)
        for flag in ('__Host-','Secure','HttpOnly','SameSite=Strict','Max-Age='):
            self.assertIn(flag,hdr['Set-Cookie'])
        cookie=hdr['Set-Cookie'].split(';')[0]
        csrf=json.loads(data)['csrf']
        self.assertEqual(call('/api/threads',cookie=cookie)[0],200)
        self.assertTrue(json.loads(data)['quotaOverview'])
        switch='/api/desktop/share'
        self.assertTrue(json.loads(data)['desktopSwitch'])
        self.assertEqual(call(switch)[0],401)
        self.assertEqual(call(switch,{'prepare':'independent'},cookie,'wrong')[0],403)
        self.assertEqual(call(switch,{'prepare':'independent'},cookie,csrf,origin='https://evil.example.com')[0],403)
        self.assertEqual(call(switch,cookie=cookie)[0],200)
        root.native.desktop_switch.request.assert_not_called()
        self.assertEqual(json.loads(call(switch,{'prepare':'independent'},cookie,csrf)[1])['switchConfirm'],'direct-only')
        for path in quota_paths:
            self.assertEqual(call(path,cookie=cookie)[0],200)
        self.assertEqual(call('/api/attachments',b'no',cookie,'wrong')[0],403)
        self.assertEqual(call('/api/attachments',b'x'*150000,cookie,csrf)[0],200)
        self.assertEqual(call('/api/logout',{},cookie,'wrong')[0],403)
        self.assertEqual(call('/api/auth',cookie=cookie)[0],200)
        ident=self.book.view()['devices'][0]['id']
        self.assertFalse(json.loads(call('/api/auth',cookie=cookie)[1])['commandApproval'])
        self.book.command_approval(ident,True)
        self.assertTrue(json.loads(call('/api/auth',cookie=cookie)[1])['commandApproval'])
        # A browser cannot request more time. Only the local desktop grants it.
        original=json.loads(data)['deviceUntil']
        self.assertNotIn('Set-Cookie',call('/api/auth',cookie=cookie)[2])
        self.assertGreaterEqual(call('/api/renew',{'id':ident},cookie,csrf)[0],400)
        self.assertEqual(self.book.view()['devices'][0]['expires'],original)
        with patch('direct.time.time',return_value=original-120):
            self.book.renew(ident)
            target=original-120+30*86400
            self.assertEqual(call('/api/auth')[0],401)
            self.assertEqual(call('/api/auth',cookie=cookie,origin='https://evil.example.com')[0],403)
            self.assertEqual(call('/api/threads',cookie=cookie)[2]['X-RoamDeck-Until'],str(target))
            self.assertEqual(self.book.view()['devices'][0]['renewUntil'],target)
            status,renewed,headers=call('/api/auth',cookie=cookie)
            self.assertEqual(status,200)
            self.assertEqual(json.loads(renewed)['deviceUntil'],target)
            self.assertEqual(json.loads(renewed)['csrf'],csrf)
            self.assertTrue(json.loads(renewed)['commandApproval'])
            self.assertFalse(self.book.view()['devices'][0]['renewUntil'])
            self.assertEqual(headers['Set-Cookie'].split(';')[0],cookie)
            for flag in ('__Host-','Path=/','Secure','HttpOnly','SameSite=Strict','Max-Age=2592000'):
                self.assertIn(flag,headers['Set-Cookie'])
        with patch('direct.time.time',return_value=original+10):
            status,renewed,headers=call('/api/auth',cookie=cookie)
            self.assertEqual(status,200)
            self.assertEqual(json.loads(renewed)['deviceUntil'],target)
            self.assertIn('Max-Age=2591870',headers['Set-Cookie'])
            self.assertEqual(call('/api/threads',cookie=cookie)[0],200)
        self.book.command_approval(ident,False)
        self.assertFalse(json.loads(call('/api/auth',cookie=cookie)[1])['commandApproval'])
        self.book.revoke(ident)
        self.assertEqual(call('/api/auth',cookie=cookie)[0],401)
        self.assertEqual(call('/api/threads',cookie=cookie)[0],401)
        self.assertEqual(call(switch,{'confirm':'direct-only'},cookie,csrf)[0],401)
        for path in quota_paths:
            self.assertEqual(call(path,cookie=cookie)[0],401)
        self.book.pair(True)
        login.update(password=self.book.code,remember=False)
        status,data,hdr=call('/api/login',login)
        self.assertEqual(status,200)
        self.assertTrue(json.loads(data)['readOnly'])
        self.assertNotIn('Max-Age=',hdr['Set-Cookie'])
        cookie=hdr['Set-Cookie'].split(';')[0]
        csrf=json.loads(data)['csrf']
        with patch('direct.time.time',return_value=json.loads(data)['deviceUntil']-30):
            self.book.renew(self.book.view()['devices'][0]['id'])
            status,renewed,headers=call('/api/auth',cookie=cookie)
            self.assertEqual(status,200)
            self.assertEqual(json.loads(renewed)['deviceUntil'],json.loads(data)['deviceUntil']-30+6*3600)
            self.assertNotIn('Set-Cookie',headers)
        self.assertEqual(call('/api/models',cookie=cookie)[0],403)
        self.assertNotIn('desktopSwitch',json.loads(data))
        self.assertEqual(call(switch,{'prepare':'independent'},cookie,csrf)[0],403)
        self.assertEqual(call(switch,cookie=cookie)[0],403)
        root.native.desktop_switch.request.assert_called_once()
        self.assertFalse(json.loads(data).get('quotaOverview'))
        for path in quota_paths:
            self.assertEqual(call(path,cookie=cookie)[0],403)
        root.native.quota.assert_called_once()
        root.native.quota_overview.assert_called_once()
        self.assertEqual(call('/api/attachments',b'no',cookie,csrf)[0],403)
        self.assertEqual(call('/api/threads/00000000-0000-0000-0000-000000000000/file?preview=1',cookie=cookie)[0],403)
        self.assertEqual(call('/api/threads/new',cookie=cookie)[0],403)
        self.assertEqual(call('/api/threads/new',{},cookie,csrf)[0],403)
        self.assertEqual(call('/api/threads/00000000-0000-0000-0000-000000000000/send',{},cookie,csrf)[0],403)
        self.assertEqual(call('/api/threads/00000000-0000-0000-0000-000000000000/rename',
                              {'title':'新标题','previous':'旧标题'},cookie,csrf)[0],403)
        self.assertEqual(call('/api/logout',{},cookie,csrf)[0],200)
        self.assertEqual(call('/api/auth',cookie=cookie)[0],401)
        root.native.enqueue.assert_not_called()
