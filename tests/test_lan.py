import errno
import ipaddress
import secrets
import sys
import unittest
from pathlib import Path
from unittest.mock import Mock, patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / 'desktop'))
from desktop_host import bind_bridge
from lan import LanGateway, Pairing, candidate, private_networks, rule_args
from vendor.bridge_auth import Auth, LoginRejected


class LanTests(unittest.TestCase):
    def test_inbound_rule_is_constrained_to_the_active_port_and_program(self):
        program = Path('C:/Portable apps/RoamDeck/runtime/python.exe')
        address = '192.168.50.10/24'
        for port in (8791,8792):
            add = rule_args(address,port,program,True)
            remove = rule_args(address,port,program,False)
            self.assertEqual(add[4:-3],remove[4:])
            self.assertEqual(add[5:-3],['dir=in','profile=private','protocol=TCP','localip=192.168.50.10',
                                         'remoteip=192.168.50.0/24',f'localport={port}',f'program={program}'])
            self.assertEqual(add[-3:],['action=allow','enable=yes','edge=no'])
        with self.assertRaises(ValueError):
            rule_args(address,8793,program,True)

    def test_candidates_are_private_hosts_on_their_own_subnet(self):
        valid = ['192.168.50.10/24','172.16.4.6/22','10.51.200.7/24']
        invalid = ['127.0.0.1/8','0.0.0.0/0','::1/128','100.70.194.63/32','169.254.2.4/16',
                   '192.168.50.10/8','172.32.1.6/24','192.168.50.255/24','10.0.0.0/24','bad']
        for value in invalid:
            with self.assertRaises(ValueError):
                candidate(value)
        with patch('lan.subprocess.run', return_value=Mock(stdout='\n'.join(invalid+valid+valid).encode())):
            self.assertEqual(private_networks(),valid)

    def test_listener_excludes_nonlocal_peers_and_respects_manual_blocks(self):
        server = LanGateway.__new__(LanGateway)
        server.interface = ipaddress.ip_interface('192.168.50.10/24')
        server.stopping = Mock()
        server.stopping.is_set.return_value = False
        server.auth = Mock()
        server.auth.parent = Auth({})
        for ip in ('10.2.3.4','192.168.32.2','127.0.0.1','192.168.50.0','192.168.50.255'):
            self.assertFalse(server.verify_request(None,(ip,3000)))
        self.assertTrue(server.verify_request(None,('192.168.50.64',3000)))
        server.auth.parent.manage({'action':'save','policy':{'blocklist':['192.168.50.64']}})
        self.assertFalse(server.verify_request(None,('192.168.50.64',3000)))

    def test_only_one_device_can_pair_codes_rotate_and_sessions_do_not_transfer(self):
        parent = Auth({})
        lan = Pairing(parent)
        ip, other = '192.168.50.64','192.168.50.65'
        first = lan.code
        self.assertRegex(first,r'^[0-9]{8}$')
        with self.assertRaises(LoginRejected):
            lan.login('admin',secrets.token_urlsafe(),ip)
        token,_ = lan.login('lan',first,ip)
        self.assertTrue(lan.view()['paired'])
        self.assertNotEqual(first,lan.code)
        self.assertFalse(parent.get(token))
        self.assertFalse(lan.get(token,{'ip':other}))
        self.assertTrue(lan.get(token,{'ip':ip}))
        with self.assertRaises(LoginRejected):
            lan.login('lan',first,ip)
        with self.assertRaises(LoginRejected):
            lan.login('lan',lan.code,other)
        lan.logout(token)
        self.assertFalse(lan.view()['paired'])
        self.assertFalse(lan.get(token,{'ip':ip}))
        self.assertIsNone(lan.path)
        self.assertFalse(parent.sessions)

    def test_readonly_and_upstream_approval_bridges_are_never_exported(self):
        for readonly,approval in [(True,None),(False,object())]:
            with self.assertRaises(ValueError):
                LanGateway(Mock(read_only=readonly,approval=approval),'192.168.50.10/24',0)

    def test_only_one_approved_fallback_port(self):
        ports=[]
        def collision(port):
            ports.append(port)
            raise OSError(errno.EADDRINUSE,'port taken')
        with self.assertRaises(OSError):
            bind_bridge(collision,8791,True)
        self.assertEqual(ports,[8791,8792])
        ports.clear()
        with self.assertRaises(OSError):
            bind_bridge(collision,8791,False)
        self.assertEqual(ports,[8791])
        self.assertEqual(bind_bridge(lambda port:port,8791,True),8791)
