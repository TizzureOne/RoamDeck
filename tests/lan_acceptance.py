"""Run only via the packaged runtime with an explicit, locally assigned private IP."""
import argparse
import http.client
import json
import secrets
import socket
import sys
import tempfile
from contextlib import closing, contextmanager
from pathlib import Path
from unittest.mock import Mock, patch

from desktop_host import ActionError, Host
from lan import candidate, private_networks


def request(address, port, path, body=None, **headers):
    with closing(http.client.HTTPConnection(address,port,timeout=5)) as conn:
        conn.request('GET' if body is None else 'POST',path,json.dumps(body).encode() if body is not None else None,
                     {'Content-Type':'application/json','Origin':f'http://{address}:{port}',**headers})
        response = conn.getresponse()
        return response.status, response.getheader('Set-Cookie','').split(';')[0], response.read()


@contextmanager
def occupied(ip, port):
    with socket.socket() as blocker:
        blocker.setsockopt(socket.SOL_SOCKET,socket.SO_EXCLUSIVEADDRUSE,1)
        blocker.bind((ip,port))
        yield


def run(address):
    assert address in private_networks()
    ip = str(candidate(address).ip)
    with tempfile.TemporaryDirectory() as directory, \
            patch('desktop_host.desktop_paths',return_value=(None,Path(sys.executable))), \
            patch('desktop_host.desktop_running',return_value=True), \
            patch('desktop_host.Native',return_value=Mock(list=Mock(return_value=([],None)))), \
            patch('desktop_host.private_networks',return_value=[address]):
        host = Host(Path(directory) / 'state')
        password = secrets.token_urlsafe(30)
        host.setup({'password':password})
        try:
            assert host.status()['lan'] is None
            info = host.dispatch('lan_start',{'address':address})['lan']
            assert info['port']==8791 and info['url']==f'http://{ip}:8791'
            assert info['qr'].startswith('data:image/png;base64,')
            assert info['code'] not in info['url']
            assert request(ip,8791,'/api/threads')[0]==401
            assert request(ip,8791,'/',Host='127.0.0.1:8791')[0]==403
            assert request(ip,8791,'/api/login',{},Origin='https://untrusted.invalid')[0]==403
            assert request(ip,8791,'/api/login',{'username':'admin','password':password})[0]==403
            user={'username':'lan','password':info['code']}
            code,cookie,data=request(ip,8791,'/api/login',user)
            assert code==200 and cookie
            assert request(ip,8791,'/api/login',user)[0]==403
            assert host.status()['lan']['paired']
            assert request(ip,8791,'/api/threads',Cookie=cookie)[0]==200
            assert request(ip,8791,'/api/logout',{},Cookie=cookie)[0]==403
            assert request('127.0.0.1',host.gateway.server_port,'/api/auth',Cookie=cookie)[0]==401
            assert host.gateway.origins=={f'127.0.0.1:{host.gateway.server_port}':f'http://127.0.0.1:{host.gateway.server_port}'}
            print('PASS exact LAN address and QR, one-time pairing, host/origin, CSRF, isolated cookie. Loopback port',host.gateway.server_port)
            host.stop_lan()
            assert request('127.0.0.1',host.gateway.server_port,'/')[0]==200
            with occupied(ip,8791):
                info=host.dispatch('lan_start',{'address':address})['lan']
                assert info['port']==8792 and info['url']==f'http://{ip}:8792'
                assert request(ip,8792,'/')[0]==200
                assert request(ip,8792,'/api/auth',Cookie=cookie)[0]==401
                with patch('desktop_host.firewall') as mock_rule:
                    host.dispatch('lan_allow',{'address':address})
                    mock_rule.assert_called_once_with(address,8792,True)
                host.stop_lan()
                with occupied(ip,8792):
                    try:
                        host.start_lan(address)
                    except ActionError as err:
                        assert '8791' in str(err) and '8792' in str(err)
                    else:
                        raise AssertionError('Unexpected third port')
                    assert not host.lan and host.gateway
            print('PASS actual primary port collision -> 8792, both unavailable -> no third port, local bridge unchanged')
            host.start_lan(address)
            assert host.lan.server_port==8791
        finally:
            host.stop()
        with occupied(ip,8791), occupied(ip,8792):
            pass
        print('PASS stop releases both addresses, no firewall change, no real conversation')


if __name__=='__main__':
    parser=argparse.ArgumentParser()
    parser.add_argument('address')
    run(parser.parse_args().address)
