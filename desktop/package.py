"""Build an x64 portable folder and a matching, hash-checked ZIP using staged dependencies."""
import argparse
import hashlib
import os
import shutil
import sys
import tomllib
from pathlib import Path
from zipfile import ZIP_DEFLATED, ZipFile

HERE = Path(__file__).resolve().parent
ROOT = HERE.parent
NAME = 'RoamDeck-v0.27.2-win-x64'
EXE = 'RoamDeck.exe'
UI_FONT = Path('C:/Windows/Fonts/SourceHanSansCN-Regular.otf')
BASE_ZIP_SHA256 = 'e139957ab6fa53cdd7543e70b09369bc49cb267871c18463df2a11eb5c9a4b68'
WHEELS = {
    'ngrok-1.8.0-cp310-abi3-win_amd64.whl': 'b12dd8a0f8b11f189ade25aed923c4783f82d599c4011d383c6255d5f226fdde',
    'segno-1.6.6-py3-none-any.whl': '28c7d081ed0cf935e0411293a465efd4d500704072cdb039778a2ab8736190c7',
}


def digest(path):
    return hashlib.sha256(path.read_bytes()).hexdigest()


def frontend():
    dist = HERE / 'dist'
    dist.mkdir(exist_ok=True)
    for path in (HERE / 'ui').iterdir():
        shutil.copyfile(path, dist / path.name)
    shutil.copyfile(HERE / 'src-tauri/icons/icon.png', dist / 'icon.png')
    shutil.copyfile(UI_FONT, dist / 'deskfont.otf')


def mobile_font():
    """Only needed when changing mobile copy. The prebuilt WOFF ships with source."""
    from fontTools import subset
    from fontTools.ttLib import TTFont

    files = [ROOT / name for name in ('web/index.html', 'web/unavailable.html', 'web/report-frame.html', 'web/app.js','desktop/direct.py','desktop/desktop_switch.py',
                                      'mobile.py', 'message_format.py', 'phone_files.py', 'chat.py', 'turn_edits.py', 'preview.py', 'reports.py', 'report_assets.py', 'approvals.py', 'native.py', 'quota_bridge.py', 'sidebar.py', 'control.py', 'interactions.py')]
    text = ''.join(path.read_text(encoding='utf-8') for path in files) + '年月日周今天昨'
    glyphs = set(map(ord, text)) | set(range(32, 127))
    font = TTFont(UI_FONT, recalcTimestamp=False)
    options = subset.Options()
    options.name_IDs = [0, 1, 2, 3, 4, 5, 6, 13, 14]
    worker = subset.Subsetter(options=options)
    worker.populate(unicodes=glyphs)
    worker.subset(font)
    # Retain the copyright and OFL. Give the subset its own family name.
    family, ps = 'RoamDeck Mobile UI', 'RoamDeckMobileUI-Regular'
    for record in font['name'].names:
        if record.nameID in (1, 3, 4, 6):
            record.string = (ps if record.nameID in (3, 6) else family).encode(record.getEncoding())
    cff = font['CFF '].cff
    cff.fontNames[0] = ps
    cff.topDictIndex[0].FamilyName = cff.topDictIndex[0].FullName = family
    font.flavor = 'woff'
    target = ROOT / 'web/ui.woff'
    font.save(target)
    with TTFont(target) as result:
        missing = {chr(c) for c in glyphs.difference(result.getBestCmap()) if not chr(c).isspace()}
        if missing:
            raise RuntimeError(f'Missing UI characters: {missing!r}')
        print(result['name'].getDebugName(1), len(result.getBestCmap()), 'characters', target.stat().st_size, 'bytes')


def runtime_files(out, base, downloads):
    runtime = out / 'runtime'
    runtime.mkdir()
    if not (base / 'python312.dll').is_file():
        raise RuntimeError('Use the 64-bit CPython 3.12 runtime')
    for name in ['python.exe', 'python312.dll', 'python3.dll', 'vcruntime140.dll', 'vcruntime140_1.dll', 'LICENSE.txt']:
        shutil.copyfile(base / name, runtime / name)
    dlls = runtime / 'DLLs'
    dlls.mkdir()
    for path in (base / 'DLLs').glob('*'):
        if path.suffix.lower() in ('.pyd', '.dll') and not path.name.lower().startswith(('tk', 'tcl', '_tk', '_test')):
            shutil.copyfile(path, dlls / path.name)
    ignored = {'site-packages', '__pycache__', 'test', 'tests', 'tkinter', 'turtledemo', 'idlelib', 'ensurepip', 'venv'}
    with ZipFile(runtime / 'python312.zip', 'w', ZIP_DEFLATED) as lib:
        for directory, folders, names in os.walk(base / 'Lib'):
            folders[:] = [name for name in folders if name not in ignored]
            for name in names:
                if name.endswith('.py'):
                    path = Path(directory) / name
                    lib.write(path, path.relative_to(base / 'Lib').as_posix())
    (runtime / 'python312._pth').write_text('python312.zip\n.\nDLLs\npackages\n../bridge\n', encoding='ascii')
    for name, sha in WHEELS.items():
        wheel = downloads / name
        if digest(wheel) != sha:
            raise RuntimeError('Package checksum mismatch: ' + name)
        with ZipFile(wheel) as archive:
            archive.extractall(runtime / 'packages')


def notices(out, cargo_home):
    locked = tomllib.loads((HERE / 'src-tauri/Cargo.lock').read_text(encoding='utf-8'))
    registry = cargo_home / 'registry/src'
    with (out / 'licenses/Rust-notices.txt').open('w', encoding='utf-8') as stream:
        for package in locked['package']:
            key = package['name'] + '-' + package['version']
            for folder in registry.glob('*/' + key):
                files = sorted(p for p in folder.iterdir() if p.is_file() and p.name.upper().startswith(('LICENSE','COPYING','NOTICE')))
                stream.write('\n' + key + '\n')
                for file in files:
                    stream.write(file.read_text(encoding='utf-8', errors='replace') + '\n')


def reuse_runtime(archive, out):
    """Reuse the runtime and notices only. The old shell embeds the old name."""
    if digest(archive) != BASE_ZIP_SHA256:
        raise RuntimeError('Expected the verified original Neko Relay 1.0.0 ZIP')
    with ZipFile(archive) as source:
        for entry in source.namelist():
            name = entry.split('/', 1)[1]
            if not name.startswith(('licenses/', 'runtime/')):
                continue
            path = out / name
            path.parent.mkdir(parents=True, exist_ok=True)
            path.write_bytes(source.read(entry))


def package(destination, base, executable, downloads, cargo_home, reuse=None):
    if not executable.is_file():
        raise FileNotFoundError(f'Build the RoamDeck desktop app first: {executable}')
    out = destination / NAME
    out.mkdir(parents=True, exist_ok=False)
    shutil.copyfile(executable, out / EXE)
    if reuse:
        reuse_runtime(reuse, out)
    else:
        (out / 'licenses').mkdir()
        runtime_files(out, base, downloads)
        notices(out, cargo_home)
    # The original embedded ssl.py reads an additional X.509 distrust file
    # relative to __file__. Both files have to be real filesystem siblings.
    runtime = out/'runtime'
    # GUI launcher for the same CPython 3.12 ABI, staged from the local Windows runtime.
    gui = downloads/'pythonw.exe'
    if digest(gui) != '15e1b36b408003c9fa2d302f30ecb2b854729c34856afd7ac6342e8393c12c8c':
        raise RuntimeError('Unexpected CPython 3.12 windowless launcher')
    shutil.copyfile(gui,runtime/gui.name)
    with ZipFile(runtime/'python312.zip') as library:
        ssl_source = library.read('ssl.py')
    if b'codex-rejected-cas.pem' in ssl_source:
        pem = HERE/'codex-rejected-cas.pem'
        if digest(pem) != 'c916ce1b14ed8ca69e9b5c9fab22799a900dd610d6d4ec9b1347f4fd48e53718':
            raise RuntimeError('Unexpected SSL trust policy file')
        (runtime/'ssl.py').write_bytes(ssl_source)
        shutil.copyfile(pem,runtime/pem.name)
        (runtime/'python312._pth').write_text('.\npython312.zip\nDLLs\npackages\n../bridge\n',encoding='ascii')
    for row in (HERE/'acme-wheels.sha256').read_text(encoding='ascii').splitlines():
        sha,name = row.split('  ',1)
        wheel = downloads.parent/'acme-wheels'/name
        if digest(wheel) != sha:
            raise RuntimeError('Certificate dependency checksum mismatch: ' + name)
        with ZipFile(wheel) as package_files:
            # ACME ships sample private keys and certificates for its own test suite.
            members = [n for n in package_files.namelist() if not n.startswith('acme/_internal/tests/')]
            package_files.extractall(out/'runtime/packages', members=members)
    bridge = out / 'bridge'
    bridge.mkdir()
    for path in [ROOT / p for p in ('mobile.py','native.py','quota_bridge.py','chat.py','turn_edits.py','approvals.py','sidebar.py','control.py',
                                   'interactions.py','sync_view.py','preview.py','reports.py','report_assets.py','message_format.py','phone_files.py')] + [
            HERE / p for p in ('desktop_host.py','desktop_switch.py','ngrok_link.py','windows_runtime.py','shared_desktop.py','server_host.py','lan.py',
                                'direct.py','direct_cert.py','direct_network.py','direct_settings.py','phone_question.py','updates.py','startup.py')]:
        shutil.copyfile(path, bridge / path.name)
    shutil.copytree(ROOT / 'web', bridge / 'web')
    (bridge / 'vendor').mkdir()
    shutil.copyfile(ROOT / 'vendor/bridge_auth.py', bridge / 'vendor/bridge_auth.py')
    for file in (ROOT / 'vendor').glob('LICENSE*'):
        shutil.copyfile(file, out / 'licenses' / file.name)
    manifest = out / 'SHA256SUMS.txt'
    files = sorted(p for p in out.rglob('*') if p.is_file())
    manifest.write_text(''.join(digest(p)+'  '+p.relative_to(out).as_posix()+'\n' for p in files), encoding='utf-8')
    archive = destination / (NAME + '.zip')
    with ZipFile(archive, 'x', ZIP_DEFLATED) as zipout:
        for file in files + [manifest]:
            zipout.write(file, file.relative_to(destination).as_posix())
    print(len(files), 'manifest entries; zip SHA256', digest(archive))


if __name__ == '__main__':
    p = argparse.ArgumentParser()
    p.add_argument('action', choices=('front','font','pack'))
    p.add_argument('--out', type=Path, default=ROOT/'release')
    p.add_argument('--python-home', type=Path, default=Path(sys.base_prefix))
    p.add_argument('--exe', type=Path, default=ROOT/'.build/target/release/roamdeck.exe')
    p.add_argument('--wheels', type=Path, default=ROOT/'.build/downloads')
    p.add_argument('--cargo-home', type=Path, default=ROOT/'.build/cargo')
    p.add_argument('--reuse-1.0.0', dest='reuse', type=Path, help='Reuse runtime and licenses from the original 1.0.0 ZIP')
    args = p.parse_args()
    if args.action == 'front':
        frontend()
    elif args.action == 'font':
        mobile_font()
    else:
        package(args.out, args.python_home, args.exe, args.wheels, args.cargo_home, args.reuse)
