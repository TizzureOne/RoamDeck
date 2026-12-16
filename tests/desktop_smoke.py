"""Run only against a synthetic Desktop conversation seeded with NEKO-BASE-71."""
import argparse
import http.client
import json
import secrets
import shutil
import sys
import tempfile
import threading
import time
import uuid
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
from mobile import Gateway
from native import Native
from vendor.bridge_auth import password_record


class Phone:
    def __init__(self, port):
        self.port = port
        self.headers = {'Origin': f'http://127.0.0.1:{port}', 'Content-Type': 'application/json',
                        'User-Agent': 'Android mobile browser integration test'}

    def request(self, path, body=None, *, drop=False, extra=None):
        conn = http.client.HTTPConnection('127.0.0.1', self.port, timeout=30)
        try:
            conn.request('POST' if body is not None else 'GET', path,
                         json.dumps(body).encode() if body is not None else None,
                         {**self.headers, **(extra or {})})
            if drop:
                return
            r = conn.getresponse()
            raw = r.read()
            return r.status, (json.loads(raw) if raw else {}), dict(r.getheaders())
        finally:
            conn.close()

    def login(self, password):
        status, result, headers = self.request('/api/login', {'username':'smoke','password':password})
        assert status == 200, status
        self.headers['Cookie'] = headers['Set-Cookie'].split(';')[0]
        self.headers['X-CSRF-Token'] = result['csrf']


def main(sid, executable):
    sid = str(uuid.UUID(sid))
    native = Native(executable)
    if native.thread(sid).get('name') != '手机桥同会话验收':
        native.close()
        raise SystemExit('Select the dedicated Desktop smoke thread.')
    cursor = None
    while True:
        page = native.turns(sid, cursor)
        if any(i.get('text') == 'NEKO-BASE-71' for turn in page['data'] for i in turn['items']):
            break
        cursor = page.get('nextCursor')
        if cursor:
            continue
        native.close()
        raise SystemExit('The dedicated test seed is missing.')
    marker = 'NEKO-WEB-' + secrets.token_hex(3).upper()
    password = secrets.token_urlsafe(32)
    auth = {'mode':'password','username':'smoke', **password_record(password)}
    path = '/api/threads/' + sid
    op = str(uuid.uuid4())
    body = {'id':op, 'text':'这是手机网页链路验收，只回复 ' + marker + '，勿使用工具。'}
    with tempfile.TemporaryDirectory() as directory:
        with Gateway(0, Path(directory), auth, native) as gateway:
            thread = threading.Thread(target=gateway.serve_forever, daemon=True)
            thread.start()
            try:
                phone = Phone(gateway.server_port)
                assert phone.request(path)[0] == 401
                assert phone.request(path + '/send', body)[0] == 401
                phone.login(password)
                assert phone.request(path + '/send', body, extra={'X-CSRF-Token':'invalid'})[0] == 403
                assert phone.request(path + '/send', body, extra={'Origin':'https://invalid.example'})[0] == 403
                phone.request(path + '/send', body, drop=True)
                receipt = path + '/receipt?id=' + op
                deadline = time.monotonic() + 30
                while phone.request(receipt)[1]['status'] != 'accepted' and time.monotonic() < deadline:
                    time.sleep(.35)
                assert phone.request(receipt)[1]['status'] == 'accepted', 'gateway did not confirm queue/add'
                assert phone.request(path + '/send', body)[:2] == (200, {'status':'accepted'})
                deadline = time.monotonic() + 55
                while time.monotonic() < deadline:
                    status, body_page, headers = phone.request(path)
                    assert status == 200, status
                    messages = [(t, m) for t in body_page['turns'] for m in t['messages']]
                    answers = [t for t,m in messages if m['role']=='codex' and m['text']==marker and t['status']=='completed']
                    if answers:
                        assert len(answers) == 1
                        assert sum(m['role']=='user' and marker in m['text'] for _,m in messages) == 1
                        assert phone.request(path, extra={'If-None-Match':headers['ETag']})[0] == 304
                        print('PASS anonymous GET/POST=401; wrong CSRF/origin=403; lost response + duplicate id; conditional GET=304')
                        print('thread=' + sid, 'turn=' + answers[0]['id'], 'reply=' + marker, 'user_messages=1')
                        return
                    time.sleep(1)
                raise SystemExit('Queued, but original thread completion has not been confirmed. Do not resend.')
            finally:
                gateway.shutdown()
                thread.join()
                native.close()


if __name__ == '__main__':
    parser = argparse.ArgumentParser()
    parser.add_argument('thread')
    parser.add_argument('--codex', default=shutil.which('codex.exe'))
    args = parser.parse_args()
    main(args.thread, args.codex)
