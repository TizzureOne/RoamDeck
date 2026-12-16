"""Verify extracted distribution and its runtime. Use --offline for a no-network host."""
import argparse
import hashlib
import json
import os
import re
import secrets
import subprocess
import tempfile
from pathlib import Path
from zipfile import ZipFile


def sha(data):
    return hashlib.sha256(data).hexdigest()


def check_backend(folder, state, previous=None):
    py = folder / 'runtime/python.exe'
    env = {**os.environ, 'LOCALAPPDATA': str(state)}
    password, token = secrets.token_hex(16), secrets.token_hex(24)
    settings = {'domain': 'fixture.ngrok-free.dev', 'email': 'owner@example.invalid', 'token': token}
    def run(actions, install=folder):
        payload = b''.join(json.dumps({'action': a, 'fields': f}).encode() + b'\n' for a, f in actions)
        result = subprocess.run([str(install/'runtime/python.exe'), '-I', '-B', '-u', str(install/'bridge/desktop_host.py')],
                                cwd=install, env=env, input=payload, capture_output=True, timeout=20, check=True)
        for secret in (password, token):
            assert secret.encode() not in result.stdout + result.stderr
        replies = [json.loads(line) for line in result.stdout.splitlines()]
        assert len(replies) == len(actions)
        assert all(r['ok'] and r['value']['bridge'] == r['value']['edge'] == 'off'
                   and not r['value']['url'] and not r['value']['qr'] for r in replies)
        return [r['value'] for r in replies]

    configure = [('status', {}), ('setup', {'password': password}), ('configure', settings)]
    initial, local, account = run(configure)
    assert not initial['setup'] and local['hasLogin'] and account['configured']
    saved = (state/'NekoCodexMobile/desktop-settings.bin').read_bytes()
    assert token.encode() not in saved and settings['email'].encode() not in saved
    assert run([('status', {})])[0] == account
    subprocess.run([str(py), '-I', '-B', '-c', '''
import base64, ngrok, ngrok_link, desktop_host
assert callable(ngrok.Listener.join)
assert ngrok_link.UPSTREAM == 'http://127.0.0.1:8791'
code = desktop_host.qr_for('https://fixture.ngrok-free.dev')
assert base64.b64decode(code.split(',')[1]).startswith(bytes.fromhex('89504e470d0a1a0a'))
'''], cwd=folder, env=env, check=True, timeout=15)
    print('PASS extracted stdio backend, DPAPI save/reload, SDK and QR generation, no published endpoint')
    if previous:
        # Generate an independent old profile. Verify it using both bundled runtimes.
        sandbox = state.parent / 'migration'
        env['LOCALAPPDATA'] = str(sandbox)
        original = run(configure, previous)[-1]
        data = sandbox / 'NekoCodexMobile'
        files = [data/'desktop-settings.bin', data/'auth.json']
        before = [sha(path.read_bytes()) for path in files]
        def receipt(install, stage):
            subprocess.run([str(install/'runtime/python.exe'), '-I', '-B', '-c', '''
import os, sys
from pathlib import Path
from chat import Receipts
store = Receipts(Path(os.environ["LOCALAPPDATA"]) / "NekoCodexMobile")
stage = int(sys.argv[1])
for number in range(1, min(stage,2)+1):
    sent = []
    op = "synthetic-" + str(number)
    assert store.submit("demo", op, ["send", op], lambda: sent.append(op)) == "accepted"
    assert sent == ([op] if stage == number else [])
''', str(stage)], cwd=install, env=env, check=True, timeout=15)
        receipt(previous,1)
        current = run([('status', {})])[0]
        for field in ('setup','hasLogin','username','configured','domain','email'):
            assert current[field] == original[field], field
        receipt(folder,2)
        assert run([('status', {})], previous)[0] == original
        receipt(previous,3)
        assert [sha(path.read_bytes()) for path in files] == before
        print('PASS upgrade and rollback, identical settings and password files, both versions recognise receipts')
        if (previous/'bridge/direct.py').is_file() and (folder/'bridge/direct.py').is_file():
            version=re.match(r'RoamDeck-v(\d+)\.(\d+)\.',previous.name)
            persistent=bool(version and tuple(map(int,version.groups())) >= (0,22))
            for stage, install in enumerate((previous,folder,previous,folder,previous),1):
                result = subprocess.run([str(install/'runtime/python.exe'), '-I', '-B', '-c', '''
import os,sys,secrets
from pathlib import Path
from direct import Devices
from direct_settings import configure,read_config,TERMS
from vendor.bridge_auth import Auth
from direct_cert import Provider
from acme import client
state=Path(os.environ["LOCALAPPDATA"])/"NekoCodexMobile"
step=int(sys.argv[1])
cfg=dict(provider="dynv6",domain="phone.example.test",token="fixture-ddns-key",terms=TERMS)
if step==1:
    configure(state,cfg)
assert read_config(state)==cfg
hostname=Provider(cfg,state).domain
assert hostname=="rd.phone.example.test"
book=Devices(state,hostname,Auth({}))
if step==1:
    book.pair(False)
    cookie,session=book.login("direct",book.code,"::1",client={"android":True},remember=True)
    assert cookie.encode() not in book.path.read_bytes()
    sys.stdout.buffer.write(cookie.encode())
else:
    cookie=sys.stdin.buffer.read().decode()
    session=book.get(cookie)
    if step==5:
        assert not session
    else:
        assert session["remember"] and not session["readOnly"] and "Android" in session["name"]
        if step==2:
            assert not book.can_approve(session)
            book.command_approval(session["id"],True)
        if step==3:
            # v0.22.0 introduced grants that last for the trusted pairing.
            assert book.can_approve(session) == (sys.argv[2] == 'trusted')
        if step==4:
            assert book.can_approve(session)
            book.command_approval(session["id"],False)
            book.close()
            book=Devices(state,hostname,Auth({}))
            session=book.get(cookie)
            assert session and not book.can_approve(session)
            book.revoke(session["id"])
''',str(stage),'trusted' if persistent else 'legacy'],cwd=install,env=env,input=b'' if stage==1 else synthetic,capture_output=True,timeout=15)
                assert result.returncode==0, ('direct migration',stage,result.stderr[-300:])
                if stage==1:
                    synthetic=result.stdout
                    assert synthetic
            print('PASS trusted Android login survives upgrade, approval requires opt-in and survives restart, disabling and revoking persist')


def verify(archive, offline=False, previous=None):
    folder = archive.with_suffix('')
    manifest = folder / 'SHA256SUMS.txt'
    expected = {name: digest for digest, name in (
        row.split('  ', 1) for row in manifest.read_text(encoding='utf-8').splitlines())}
    expected[manifest.name] = sha(manifest.read_bytes())
    assert {p.relative_to(folder).as_posix() for p in folder.rglob('*') if p.is_file()} == set(expected)
    prefix = folder.name + '/'
    with ZipFile(archive) as zipped, tempfile.TemporaryDirectory(prefix='roamdeck-delivery-') as tmp:
        assert len(zipped.namelist()) == len(expected)
        assert set(zipped.namelist()) == {prefix + name for name in expected}
        for name, digest in expected.items():
            file = folder / name
            assert file.resolve().is_relative_to(folder.resolve())
            assert sha(file.read_bytes()) == sha(zipped.read(prefix + name)) == digest, name
        zipped.extractall(tmp)
        extracted = Path(tmp) / folder.name
        if folder.name.startswith('NekoRelay-'):
            exe = extracted / ('NekoRelay.exe' if 'NekoRelay.exe' in expected else 'Neko Relay.exe')
        else:
            exe = extracted / 'RoamDeck.exe'
            assert '<title>漫游终端 · RoamDeck</title>' in (extracted/'bridge/web/index.html').read_text(encoding='utf-8')
        assert exe.is_file()
        check_backend(extracted, Path(tmp)/'profile', previous)
        if not offline:
            subprocess.run(['node', str(Path(__file__).with_name('desktop_window.cjs')), str(exe)], check=True, timeout=100)
    print(f'PASS {len(expected)-1} payload hashes and manifest, exact ZIP contents, size={archive.stat().st_size}, SHA256={sha(archive.read_bytes())}')


if __name__ == '__main__':
    parser = argparse.ArgumentParser()
    parser.add_argument('archive', type=Path)
    parser.add_argument('--offline', action='store_true', help='Skip the WebView and live desktop check')
    parser.add_argument('--upgrade-from', type=Path, help='Trusted previous extracted release to test with a temporary account')
    args = parser.parse_args()
    verify(args.archive.resolve(), args.offline, args.upgrade_from.resolve() if args.upgrade_from else None)
