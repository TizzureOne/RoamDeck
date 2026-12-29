"""Install, upgrade and remove only a uniquely located Inno Setup test build."""
from pathlib import Path
from hashlib import sha256
import os
import subprocess
import sys
import tempfile
import time
import winreg

sys.path.insert(0,str(Path(__file__).resolve().parents[1]/'deploy'))
from build_installer import COMPILER, PAYLOAD, ROOT, VERSION, WORK, build, check_payload

KEY=r'Software\Microsoft\Windows\CurrentVersion\Uninstall\RoamDeck.InstallTest_is1'
TEST_STARTUP=r'Software\RoamDeck.InstallTest.Launch'
PREVIOUS=ROOT/'release/RoamDeck-v0.22.0-win-x64'


def version():
    try:
        with winreg.OpenKey(winreg.HKEY_CURRENT_USER,KEY) as k:
            return winreg.QueryValueEx(k,'DisplayVersion')[0]
    except FileNotFoundError:
        return None


def invoke(file, *, blocked=False, update=False, shared=False):
    log=file.parent.parent/'test-install.log' if file.name=='unins000.exe' else file.parent/'test-install.log'
    args=[str(file),'/VERYSILENT','/SUPPRESSMSGBOXES','/NORESTART','/SP-','/LOG='+str(log)]
    if update:
        args.append('/ROAMDECKUPDATE=1')
    if shared:
        args.append('/ROAMDECKSHARED=1')
    ret=subprocess.run(args,cwd=file.parent,timeout=90,creationflags=subprocess.CREATE_NO_WINDOW)
    if (ret.returncode!=0)!=blocked:
        print(log.read_text('utf-8-sig',errors='replace')[-1200:])
        raise AssertionError((file.name,ret.returncode,blocked))
    if file.name=='unins000.exe' and not blocked:
        # The uninstaller's temporary copy can still be flushing the log after exit.
        deadline=time.monotonic()+10
        while True:
            try:
                log.unlink(missing_ok=True)
                break
            except PermissionError:
                if time.monotonic()>=deadline:
                    raise
                time.sleep(.1)


def test(folder):
    old=build(COMPILER,PREVIOUS,'0.22.0',folder,test_root=folder)
    current=build(COMPILER,PAYLOAD,VERSION,folder,test_root=folder)
    app=folder/'安装目录'
    restored=folder/'restore-test.txt'
    uninstall=app/'unins000.exe'
    links=[folder/name/'漫游终端 RoamDeck.lnk' for name in ('桌面','开始菜单')]
    if version() is not None:
        raise RuntimeError('An existing installer test registration must be reviewed first')
    try:
        with winreg.OpenKey(winreg.HKEY_CURRENT_USER,TEST_STARTUP):
            raise RuntimeError('An existing startup test key must be reviewed first')
    except FileNotFoundError:
        pass
    # A fresh setup omits ACME's sample credentials. In-place setup does not
    # erase legacy files. Only accept byte-identical fixtures from the old ZIP.
    samples = Path('runtime/packages/acme/_internal/tests')
    assert not (PAYLOAD/samples).exists()
    retained = {p.relative_to(PREVIOUS):sha256(p.read_bytes()).hexdigest()
                for p in (PREVIOUS/samples).rglob('*') if p.is_file()}

    def upgraded():
        return check_payload(app, installed=True, retained=retained)

    try:
        invoke(old)
        assert version()=='0.22.0' and all(p.is_file() for p in links)
        assert check_payload(app,installed=True)==check_payload(PREVIOUS)
        # Hold only a harmless test runtime, as a shared Codex launcher would do.
        with subprocess.Popen([str(app/'runtime/python.exe'),'-I','-B','-c',
                'import sys;print("ready",flush=True);sys.stdin.readline()'],
                stdin=subprocess.PIPE,stdout=subprocess.PIPE,creationflags=subprocess.CREATE_NO_WINDOW) as job:
            try:
                assert job.stdout.readline().strip()==b'ready'
                invoke(current,blocked=True,update=True,shared=True)
                assert not restored.exists()
                invoke(uninstall,blocked=True)
                assert job.poll() is None and version()=='0.22.0'
                assert check_payload(app,installed=True)==check_payload(PREVIOUS)
                print('PASS running program and backend protected',flush=True)
            finally:
                job.stdin.close()
        invoke(current,update=True,shared=True)
        assert version()==VERSION
        expected=check_payload(PAYLOAD)
        assert upgraded()==expected
        assert restored.read_text('ascii').splitlines()==['--restore-shared-once']
        print('PASS only a successful confirmed update requests shared startup',flush=True)
        invoke(old,blocked=True)
        assert version()==VERSION and upgraded()==expected
        print('PASS upgrade and downgrade guard',flush=True)
        # Redirect the packaged backend to a disposable, non-startup registry key.
        # Also check that repair preserves an enabled preference and registration.
        code = """
import startup, sys
startup.RUN_KEY = sys.argv[1]
assert not startup.logon_entry()
assert startup.logon_entry(True)
assert startup.logon_entry()
assert not startup.logon_entry(False)
assert not startup.logon_entry()
assert startup.logon_entry(True)
"""
        subprocess.run([str(app/'runtime/python.exe'),'-I','-B','-c',code,TEST_STARTUP],
                       check=True,timeout=30,creationflags=subprocess.CREATE_NO_WINDOW)
        (folder/'startup.bin').write_bytes(b'test only')
        (app/'bridge/web/index.html').write_text('test damage',encoding='utf8')
        invoke(current)
        assert upgraded()==expected and all(p.is_file() for p in links)
        assert restored.read_text('ascii').splitlines()==['--restore-shared-once']
        with winreg.OpenKey(winreg.HKEY_CURRENT_USER,TEST_STARTUP) as key:
            assert winreg.QueryValueEx(key,'RoamDeck')==(f'"{app / "RoamDeck.exe"}" --autostart',winreg.REG_SZ)
        assert (folder/'startup.bin').read_bytes()==b'test only'
        print('PASS same-version repair and both shortcuts',flush=True)
        if '--window' in sys.argv:
            subprocess.run(['node.exe',str(ROOT/'tests/desktop_window.cjs'),str(app/'RoamDeck.exe'),'--frame'],
                           check=True,timeout=80)
        (app/'user-owned.txt').write_text('keep',encoding='utf8')
    finally:
        if uninstall.exists() and version() is not None:
            invoke(uninstall)
        try:
            with winreg.OpenKey(winreg.HKEY_CURRENT_USER,TEST_STARTUP) as key:
                assert winreg.QueryInfoKey(key)[:2]==(0,0), 'test login entry not removed'
        except FileNotFoundError:
            pass
        else:
            winreg.DeleteKey(winreg.HKEY_CURRENT_USER,TEST_STARTUP)
    assert not (folder/'startup.bin').exists()
    print('PASS separate login entry enabled, disabled, retained on repair and removed on uninstall')
    for _ in range(50):
        if not uninstall.exists(): break
        time.sleep(.1)
    assert version() is None and not any(p.exists() for p in links)
    assert {f.name for f in app.rglob('*') if f.is_file()}=={'user-owned.txt'}
    print('PASS uninstall, unrelated file preserved, test registration and shortcuts removed')


if __name__=='__main__':
    with tempfile.TemporaryDirectory(prefix='setup-test-',dir=WORK) as temp:
        test(Path(temp).resolve())
