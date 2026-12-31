"""Tailscale IPv4 entry. No real account, other machines or firewall required."""
import json
import socket
import struct
import subprocess
import sys
import unittest
from pathlib import Path
from unittest.mock import Mock, patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / 'desktop'))
import lan
from vendor.bridge_auth import Auth, LoginRejected


class SplitDNSTests(unittest.TestCase):
    name = b'\x02rd\x05phone\x07example\x04test\x00'

    def setUp(self):
        self.network = lan.TailscalePeers(('127.0.0.1', {'127.0.0.1':'test-node'}))
        self.dns = lan.TailscaleDNS(self.network, 'rd.phone.example.test', port=0)
        self.addCleanup(self.dns.close)
        self.dns.start()
        self.endpoint = ('127.0.0.1', self.dns.port)

    def query(self, kind=1, name=None, additional=b''):
        return (struct.pack('!6H', 321, 0x0100, 1, 0, 0, bool(additional)) +
                (name or self.name) + struct.pack('!HH', kind, 1) + additional)

    def udp(self, request):
        with socket.socket(socket.AF_INET, socket.SOCK_DGRAM) as client:
            client.settimeout(1)
            client.sendto(request, self.endpoint)
            return client.recv(4096)

    def test_original_hostname_resolves_only_to_private_listener_on_tailnet(self):
        request = self.query(name=self.name.upper())
        packet = self.udp(request)
        self.assertEqual(struct.unpack('!6H', packet[:12]), (321, 0x8500, 1, 1, 0, 0))
        self.assertEqual(packet[12:len(request)], request[12:])
        self.assertEqual(packet[len(request):], struct.pack('!HHHIH4s',
                         0xc00c, 1, 1, 15, 4, socket.inet_aton('127.0.0.1')))
        self.assertGreater(self.dns.last_query, 0)

    def test_dual_stack_phone_gets_immediate_nodata_and_edns_works(self):
        opt = struct.pack('!BHHIH', 0, 41, 4096, 0, 4) + b'\x00\x0c\x00\x00'
        for kind in (28, 65, 16):
            response = self.udp(self.query(kind, additional=opt))
            self.assertEqual(struct.unpack('!6H', response[:12]), (321, 0x8500, 1, 0, 1, 1))
            self.assertEqual(response[len(self.query(kind)):][:4], b'\xc0\x0c\x00\x06')
            self.assertEqual(response[-11:], struct.pack('!BHHIH', 0, 41, 1232, 0, 0))
        answer = self.udp(self.query(additional=opt))
        self.assertEqual(answer[-15:-11], socket.inet_aton('127.0.0.1'))

    def test_no_recursion_no_foreign_answers_and_no_replies_to_unknown_peers(self):
        foreign = self.udp(self.query(name=b'\x04else' + self.name))
        self.assertEqual(struct.unpack('!6H', foreign[:12]), (321, 0x8105, 1, 0, 0, 0))
        self.assertEqual(self.dns.last_query, 0)
        for packet in (b'', self.query(name=b'\xc0\x0c'), self.query(additional=b'\x00'),
                       self.query()+b'extra', self.query(name=b'\x20truncated'),
                       self.query()[:2]+b'\x81'+self.query()[3:]):
            self.assertIsNone(self.dns.answer(packet, '127.0.0.1'))
        self.assertIsNone(self.dns.answer(self.query(), '100.99.1.8'))
        self.network.error = 'offline'
        self.assertIsNone(self.dns.answer(self.query(), '127.0.0.1'))
        self.assertEqual(self.dns.last_query, 0)

    def test_tcp_and_udp_share_one_port_and_release_it_on_close(self):
        with socket.create_connection(self.endpoint, timeout=2) as client:
            with client.makefile('rb') as stream:
                for kind in (28, 1):
                    query = self.query(kind)
                    client.sendall(struct.pack('!H', len(query)) + query)
                    length = struct.unpack('!H', stream.read(2))[0]
                    self.assertEqual(stream.read(length), self.udp(query))
        self.dns.close()
        with self.assertRaises(OSError):
            socket.create_connection(self.endpoint, timeout=.2).close()
        with socket.socket(socket.AF_INET, socket.SOCK_DGRAM) as probe:
            probe.bind(self.endpoint)

    def test_occupied_tcp_port_does_not_leave_half_a_dns_server(self):
        with socket.socket() as taken:
            taken.bind(('127.0.0.1', 0))
            taken.listen()
            with self.assertRaises(OSError):
                lan.TailscaleDNS(self.network, 'rd.phone.example.test', taken.getsockname()[1])
            with socket.socket(socket.AF_INET, socket.SOCK_DGRAM) as probe:
                probe.bind(taken.getsockname())


def status():
    return {
        'BackendState':'Running',
        'Self':{'ID':'local-node', 'Online':True, 'TailscaleIPs':['fd7a:115c:a1e0::1', '100.99.1.7']},
        'Peer':{'key':{'ID':'phone-node', 'TailscaleIPs':['100.70.2.10', 'fd7a:115c:a1e0::2'],
                       'PrimaryRoutes':['192.168.1.0/24']}},
    }


class TailscaleTests(unittest.TestCase):
    def test_discovery_failures_do_not_echo_client_output_or_account_data(self):
        for error in (FileNotFoundError('private-name'), subprocess.TimeoutExpired('private-name', 5),
                      subprocess.CalledProcessError(1,'private-name',stderr=b'private-name')):
            with patch('lan.subprocess.run', side_effect=error), self.assertRaises(lan.TailscaleError) as caught:
                lan.tailscale_network()
            self.assertIn('Tailscale', str(caught.exception))
            self.assertNotIn('private-name', str(caught.exception))
        for raw in (b'{broken', b'null', b'{"BackendState":"Running","Self":null}'):
            with patch('lan.subprocess.run', return_value=Mock(stdout=raw)), self.assertRaises(lan.TailscaleError):
                lan.tailscale_network()

    def test_local_node_change_and_stale_snapshot_suspend_entry_and_hide_code(self):
        address, phone = '100.99.1.7', '100.70.2.10'
        peers = {address:'pc', phone:'phone'}
        parent = Auth({})
        pairing = lan.TailscalePairing(parent, (address, peers))
        self.assertTrue(pairing.permitted(phone))
        with patch('lan.time.monotonic', return_value=float('inf')):
            self.assertFalse(pairing.view()['code'])
            self.assertFalse(pairing.permitted(phone))
        for current in ((address, {**peers, address:'changed'}), ('100.99.1.8', {'100.99.1.8':'pc'})):
            with patch('lan.tailscale_network', return_value=current):
                pairing.network.refresh()
            self.assertFalse(pairing.view()['code'])
            self.assertFalse(pairing.permitted(phone))
        with patch('lan.tailscale_network', return_value=(address, peers)):
            pairing.network.refresh()
        self.assertTrue(pairing.permitted(phone))
        parent.manage({'action':'save','policy':{'blocklist':[phone]}})
        self.assertFalse(pairing.permitted(phone))

    def test_pairing_follows_one_node_even_when_an_address_is_reassigned(self):
        phone, other = '100.70.2.10', '100.70.2.11'
        peers = {'100.99.1.7':'pc', phone:'phone', other:'other'}
        parent = Auth({})
        pairing = lan.TailscalePairing(parent, ('100.99.1.7', peers))
        pin = pairing.view()['code']
        for foreign in ('192.168.0.12', '127.0.0.1', '100.70.2.12'):
            with self.assertRaises(LoginRejected):
                pairing.login('lan', pin, foreign)
        token, session = pairing.login('lan', pin, phone)
        self.assertTrue(pairing.get(token, {'ip':phone}))
        self.assertAlmostEqual(session['expires'] - session['created'], 6*3600)
        self.assertFalse(pairing.get(token, {'ip':other}))
        self.assertFalse(parent.get(token))
        with self.assertRaises(LoginRejected):
            pairing.login('lan', pin, phone)
        with patch('lan.tailscale_network', side_effect=lan.TailscaleError('连接中断')):
            pairing.network.refresh()
        self.assertTrue(pairing.view()['error'])
        self.assertFalse(pairing.get(token, {'ip':phone}))
        with patch('lan.tailscale_network', return_value=('100.99.1.7', peers)):
            pairing.network.refresh()
        self.assertTrue(pairing.get(token, {'ip':phone}))
        with patch('lan.tailscale_network', return_value=('100.99.1.7', {**peers, phone:'replacement'})):
            pairing.network.refresh()
        self.assertFalse(pairing.get(token, {'ip':phone}))
        self.assertTrue(pairing.view()['error'])

    def test_only_running_local_node_ipv4_and_actual_peers_are_eligible(self):
        def read(data):
            with patch('lan.subprocess.run', return_value=Mock(stdout=json.dumps(data).encode())):
                return lan.tailscale_network()

        address, peers = read(status())
        self.assertEqual(address, '100.99.1.7')
        self.assertEqual(peers, {'100.99.1.7':'local-node', '100.70.2.10':'phone-node'})
        for state in ('NeedsLogin', 'Stopped', 'Starting', 'NeedsMachineAuth'):
            with self.subTest(state=state), self.assertRaises(lan.TailscaleError):
                read({**status(), 'BackendState':state})
        for change in ({'ID':''}, {'Online':False}, {'TailscaleIPs':[]},
                       {'TailscaleIPs':['100.128.0.1', '0.0.0.0', '127.0.0.1', '192.168.0.1', 'fd7a::1']}):
            data = status()
            data['Self'].update(change)
            with self.subTest(node=change), self.assertRaises(lan.TailscaleError):
                read(data)
