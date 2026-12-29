"""Install, upgrade and remove only a uniquely located Inno Setup test build."""
from pathlib import Path
from hashlib import sha256
import os
import shutil
from contextlib import contextmanager
import subprocess
import sys
import tempfile
import time
import winreg

sys.path.insert(0,str(Path(__file__).resolve().parents[1]/'deploy'))
from build_installer import COMPILER, PAYLOAD, ROOT, VERSION, WORK, build, check_payload, updates

KEY=r'Software\Microsoft\Windows\CurrentVersion\Uninstall\RoamDeck.InstallTest_is1'
TEST_STARTUP=r'Software\RoamDeck.InstallTest.Launch'
PREVIOUS=ROOT/'release/RoamDeck-v0.22.0-win-x64'


def version():
    try:
        with winreg.OpenKey(winreg.HKEY_CURRENT_USER,KEY) as k:
            return winreg.QueryValueEx(k,'DisplayVersion')[0]
    except FileNotFoundError:
        return None


def invoke(file, *, blocked=False, update=False, shared=False, logon=False):
    log=file.parent.parent/'test-install.log' if file.name=='unins000.exe' else file.parent/'test-install.log'
    args=[str(file),'/VERYSILENT','/SUPPRESSMSGBOXES','/NORESTART','/SP-','/LOG='+str(log)]
    if update:
        args.append('/ROAMDECKUPDATE=1')
    if shared:
        args.append('/ROAMDECKSHARED=1')
    if logon:
        args.append('/ROAMDECKLOGON=1')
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


@contextmanager
def running_helpers(app):
    # These TWO files are inert stand-ins in both isolated distributions.
    # Never run a production script or attach to the real shared desktop.
    jobs = []
    try:
        for image, script, flags in [('python.exe','shared_desktop.py','-I -B'),
                                     ('pythonw.exe','server_host.py','-I -B -S')]:
            program, source = app/'runtime'/image, app/'bridge'/script
            assert source.read_text('utf8') == STUB
            args = f'"{program}" {flags} "{source}"' + (' --automatic' if image=='python.exe' else ' ')
            jobs.append(subprocess.Popen(args, executable=str(program), creationflags=subprocess.CREATE_NO_WINDOW))
            deadline = time.monotonic()+12
            while not (app/(script+'.ready')).exists():
                assert jobs[-1].poll() is None and time.monotonic()<deadline
                time.sleep(.1)
        yield jobs
    finally:
        (app/'stop-fixture').touch()
        for job in jobs:
            job.wait(timeout=12)
        for file in ['stop-fixture','shared_desktop.py.ready','server_host.py.ready']:
            (app/file).unlink(missing_ok=True)


STUB = """from pathlib import Path
import time
root = Path(__file__).parents[1]
(root/(Path(__file__).name+'.ready')).touch()
for _ in range(1800):
    if (root/'stop-fixture').exists(): break
    time.sleep(.1)
"""


def patch_test(folder, previous, before, *, helpers):
    app = folder/'安装目录'
    restore = folder/'restore-test.txt'
    uninstall = app/'unins000.exe'

    def fixture(src):
        if not helpers:
            return src
        dst = folder/src.name
        shutil.copytree(src,dst)
        for script in ('shared_desktop.py','server_host.py'):
            (dst/'bridge'/script).write_text(STUB, encoding='utf8')
        manifest = dst/'SHA256SUMS.txt'
        names = [row.split('  ',1)[1] for row in manifest.read_text('utf8').splitlines()]
        manifest.write_text(''.join(updates.digest(dst/n)+'  '+n+'\n' for n in names),encoding='utf8')
        return dst

    previous, current = fixture(previous), fixture(PAYLOAD)
    assert version() is None
    assert updates.patch_base(updates.patch_plan(previous)) == updates.patch_base(updates.patch_plan(current))
    old = build(COMPILER,previous,before,folder,test_root=folder)
    patch = build(COMPILER,current,VERSION,folder,test_root=folder,incremental=True)
    assert patch.stat().st_size < old.stat().st_size
    try:
        invoke(patch,blocked=True)
        assert version() is None
        invoke(old)
        assert version() == before and check_payload(app,installed=True)==check_payload(previous)
        files = {n:(app/n).stat().st_mtime_ns for _,_,n in updates.patch_plan(current)
                 if updates.digest(previous/n)==updates.digest(current/n)}
        if helpers:
            with running_helpers(app) as jobs:
                invoke(patch,update=True,shared=True,blocked=True)
                assert not restore.exists()
                invoke(patch,update=True)
                assert version()==VERSION and all(job.poll() is None for job in jobs)
                assert restore.read_text('ascii').splitlines()==['normal']
                invoke(uninstall,blocked=True)
                assert all(job.poll() is None for job in jobs)
                print('PASS two active shared helpers survived upgrade and blocked uninstall',flush=True)
        else:
            with subprocess.Popen([str(app/'runtime/python.exe'),'-I','-B','-c',
                    'import sys;print("test",flush=True);sys.stdin.readline()'],
                    stdin=subprocess.PIPE,stdout=subprocess.PIPE,creationflags=subprocess.CREATE_NO_WINDOW) as other:
                try:
                    assert other.stdout.readline().strip()==b'test'
                    invoke(patch,blocked=True)
                    assert other.poll() is None and version()==before
                finally:
                    other.stdin.close()
            protected=app/'bridge/native.py'
            data=protected.read_bytes()
            protected.write_bytes(data+b'# test')
            invoke(patch,blocked=True)
            assert version()==before and not restore.exists()
            protected.write_bytes(data)
            files.pop('bridge/native.py')
            fail=folder/'simulate-failure'
            fail.touch()
            invoke(patch,update=True,blocked=True)
            assert version()==before and restore.read_text('ascii').splitlines()==['recovered normal']
            assert check_payload(app,installed=True)==check_payload(previous)
            fail.unlink()
            restore.unlink()
            print('PASS unknown busy runtime, tampered dependency, interrupted update rollback',flush=True)
            invoke(patch,update=True,logon=True)
            assert restore.read_text('ascii').splitlines()==['--autostart']
        assert version()==VERSION and check_payload(app,installed=True)==check_payload(current)
        assert all((app/n).stat().st_mtime_ns==stamp for n,stamp in files.items())
        invoke(patch,blocked=True)
        print('PASS exact patch, retained',len(files),'unchanged files',flush=True)
    finally:
        if uninstall.exists() and version() is not None:
            invoke(uninstall)
    assert version() is None and not any(p.is_file() for p in app.rglob('*'))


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
                assert restored.read_text('ascii').splitlines()==['recovered normal']
                restored.unlink()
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
    if '--patch-from' in sys.argv:
        previous = Path(sys.argv[sys.argv.index('--patch-from')+1]).resolve()
        before = previous.name.removeprefix('RoamDeck-v').removesuffix('-win-x64')
        assert updates.version_tuple(before)<updates.version_tuple(VERSION)
        for helpers in (False, True):
            with tempfile.TemporaryDirectory(prefix='patch-test-',dir=WORK) as temp:
                patch_test(Path(temp).resolve(),previous,before,helpers=helpers)
    else:
        with tempfile.TemporaryDirectory(prefix='setup-test-',dir=WORK) as temp:
            test(Path(temp).resolve())
