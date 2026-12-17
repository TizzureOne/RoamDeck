"""Build the Windows installer from the clean, staged x64 distribution."""
import argparse
from hashlib import sha256
import json
from pathlib import Path
import subprocess

ROOT = Path(__file__).resolve().parents[1]
WORK = ROOT / '.build' / 'setup-build'
VERSION = json.loads((ROOT/'desktop/src-tauri/tauri.conf.json').read_text('utf8'))['version']
PAYLOAD = WORK / 'payload' / f'RoamDeck-v{VERSION}-win-x64'
COMPILER = WORK / 'compiler' / 'ISCC.exe'


def check_payload(path, *, installed=False, retained=None):
    """Never include settings, local caches, or other unlisted files."""
    manifest = path/'SHA256SUMS.txt'
    allowed = {manifest}
    for line in manifest.read_text('utf8').splitlines():
        digest, name = line.split('  ', 1)
        item = path/name
        if (item in allowed or not item.is_relative_to(path) or item.resolve()!=item
                or sha256(item.read_bytes()).hexdigest()!=digest):
            raise ValueError(f'Unexpected file or checksum: {name}')
        allowed.add(item)
    for item in path.rglob('*'):
        if item.resolve()!=item:
            raise ValueError(f'Unexpected link: {item}')
        if item.is_file() and item not in allowed:
            if installed and item.parent==path and item.name in ('unins000.exe','unins000.dat'):
                continue
            if installed and retained and retained.get(item.relative_to(path)) == sha256(item.read_bytes()).hexdigest():
                continue
            raise ValueError(f'Unexpected file: {item}')
    return sha256(manifest.read_bytes()).hexdigest()


def build(compiler, payload, version, output, *, test_root=None):
    check_payload(payload)
    output.mkdir(parents=True,exist_ok=True)
    installer=output/f'RoamDeck-v{version}-Setup-x64.exe'
    if installer.exists():
        raise FileExistsError(installer)
    args=[str(compiler),'-Qp','-O'+str(output),'-DVersion='+version,'-DPayload='+str(payload)]
    if test_root is not None:
        if test_root.resolve()!=test_root or not test_root.is_relative_to(WORK):
            raise ValueError('Test installation must stay under the build folder')
        args.append('-DTestRoot='+str(test_root))
    subprocess.run([*args,str(ROOT/'deploy/RoamDeck.iss')],check=True,timeout=150)
    print(installer.name,sha256(installer.read_bytes()).hexdigest(),flush=True)
    return installer


if __name__=='__main__':
    parser=argparse.ArgumentParser()
    parser.add_argument('--compiler',type=Path,default=COMPILER)
    args=parser.parse_args()
    build(args.compiler.resolve(),PAYLOAD,VERSION,ROOT/'release')
