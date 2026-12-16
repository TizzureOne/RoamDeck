"""Local acceptance on the existing synthetic Windows Desktop thread. Never start a turn."""
import argparse
import json
import secrets
import socket
import subprocess
import tempfile
import threading
from contextlib import contextmanager
from pathlib import Path
from unittest.mock import patch
from uuid import UUID

from desktop_smoke import Gateway, Phone, password_record
from mobile import Handler, load_auth
from native import Native, NativeReader
from vendor.bridge_auth import Auth


TITLE = '手机桥同会话验收'


@contextmanager
def local_gateway(config, native, read_only):
    with tempfile.TemporaryDirectory() as directory:
        state = Path(directory)
        with Gateway(0, state, config, native, read_only=read_only) as server:
            assert server.server_address[0] == '127.0.0.1'
            serving = threading.Thread(target=server.serve_forever)
            serving.start()
            try:
                yield server, state
            finally:
                server.shutdown()
                serving.join()
                server.server_close()
                native.close()
                with socket.socket() as probe:
                    assert probe.connect_ex(server.server_address) != 0, 'Test listener still open'
                print(f'Closed test gateway 127.0.0.1:{server.server_port}', flush=True)


def verify_read_only(server, state, config, password, sid, turn_id, reply):
    path = '/api/threads/' + sid
    phone = Phone(server.server_port)
    for route in ('/api/auth', '/api/threads', path):
        assert phone.request(route)[0] == 401, route
    phone.login(password)
    assert phone.request('/api/auth')[1]['readOnly'] is True
    token = phone.headers['Cookie'].split('=', 1)[1]
    assert Auth(config, state).get(token) is None, 'Read-only token accepted by writable auth'
    assert server.native.thread(sid).get('name') == TITLE
    status, page, _ = phone.request(path)
    assert status == 200
    turn = next(t for t in page['turns'] if t['id'] == turn_id)
    assert turn['status'] == 'completed'
    assert any(m['role'] == 'codex' and m['text'] == reply for m in turn['messages'])
    assert any(m['role'] == 'user' and reply in m['text'] for m in turn['messages'])
    # Exercise list pagination without listing any other real Desktop conversations.
    with patch.object(server.native, 'list', return_value=([{'id': sid, 'name': TITLE}], None)) as listing:
        status, rows, _ = phone.request('/api/threads?cursor=test-page')
        assert status == 200 and rows['threads'] == [{'id': sid, 'title': TITLE}]
        listing.assert_called_once_with('test-page', limit=100)
    denied = [
        (path + '/send', {'id': sid, 'text': 'read-only check'}),
        (path + '/open', {}), (path + '/decide', {'fingerprint': '0' * 64, 'choice': 'decline'}),
        ('/api/approval-login', {}), (path + '/requests', None), (path + '/receipt?id=' + sid, None),
        (path + '/file?turn=' + turn_id + '&item=test&index=0', None), ('/api/file?path=sample.txt', None),
        ('/api/raw', {'method': 'test/noop'}), ('/api/exec', {}), (path, {}), (path + '?path=sample.txt', None),
        ('/api/unlisted', None), ('/api/threads?mode=write', None), ('/unlisted.txt', None),
    ]
    with patch.object(server.native, 'thread') as native_thread, patch.object(Handler, 'file') as file_handler:
        for route, body in denied:
            assert phone.request(route, body)[0] == 403, route
        native_thread.assert_not_called()
        file_handler.assert_not_called()
    assert not (state / 'receipts.sqlite').exists()
    assert phone.request('/api/logout', {})[0] == 200
    assert phone.request(path)[0] == 401
    assert not (state / 'auth.json').exists()
    try:
        load_auth(state, existing_only=True)
    except ValueError:
        assert not (state / '首次登录.txt').exists()
    else:
        raise AssertionError('Read-only mode created a new bridge password')
    for settings in ({'origin': 'https://test.example'}, {'approval': object()}):
        try:
            with Gateway(0, state, config, server.native, read_only=True, **settings):
                raise AssertionError('Read-only mode accepted an external origin or approval connection')
        except ValueError:
            pass
    print(f'PASS read-only anonymous=401; progress=200; authenticated denials={len(denied)} x 403; '
          'no write receipt; read-only token rejected in writable mode', flush=True)
    print('PASS completed test turn and matching reply', flush=True)


def run(executable):
    fixture = Path(__file__).with_name('desktop-fixture.local.json')
    if not fixture.is_file():
        raise SystemExit('Missing tests/desktop-fixture.local.json. See docs/开发与测试.md')
    data = json.loads(fixture.read_text(encoding='utf-8-sig'))
    sid, turn_id, reply = str(UUID(data['thread'])), str(UUID(data['turn'])), data['reply']
    if not isinstance(reply, str) or not reply.strip():
        raise ValueError('Expected a nonempty test reply')
    path = '/api/threads/' + sid
    password = secrets.token_urlsafe(32)
    config = {'mode': 'password', 'username': 'smoke', **password_record(password)}
    with local_gateway(config, NativeReader(executable), True) as (reader, state):
        verify_read_only(reader, state, config, password, sid, turn_id, reply)
        with local_gateway(config, Native(executable), False) as (writer, _):
            phone = Phone(writer.server_port)
            assert phone.request(path)[0] == 401
            assert phone.request(path + '/send', {})[0] == 401
            # Only disposable bridge credentials cross stdin. No account changes or secrets on argv.
            harness = Path(__file__).with_name('mobile_layout.cjs')
            data = {'reader': reader.server_port, 'writer': writer.server_port,
                    'sid': sid, 'reply': reply, 'password': password}
            subprocess.run(['node', str(harness)], input=json.dumps(data), text=True, check=True, timeout=100)


if __name__ == '__main__':
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--codex', required=True)
    run(parser.parse_args().codex)
