"""Tailscale IPv4 entry. No real account, other machines or firewall required."""
import json
import subprocess
import sys
import unittest
from pathlib import Path
from unittest.mock import Mock, patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / 'desktop'))
import lan
from vendor.bridge_auth import Auth, LoginRejected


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
