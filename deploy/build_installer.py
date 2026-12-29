"""Build the Windows installer from the clean, staged x64 distribution."""
import argparse
from hashlib import sha256
import json
from pathlib import Path
import subprocess
import sys
import tempfile

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT/'desktop'))
import updates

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


def patch_sources(payload, work):
    # Nothing used by a running shared launcher is present in this installer.
    # The embedded plan pins all the omitted files, including their names.
    plan = work/'PatchPlan.txt'
    include = work/'PatchFiles.iss'
    rows = updates.patch_plan(payload)
    plan.write_text(''.join(('+' if mutable else '=') + checksum + '  ' + name + '\n'
                            for mutable, checksum, name in rows), encoding='ascii')
    sources = [f'Source: "{plan}"; DestDir: "{{tmp}}"; Flags: dontcopy']
    for index, (mutable, _, name) in enumerate(rows):
        if mutable:
            sources.append(f'Source: "{{#Payload}}\\{Path(name)}"; DestDir: "{{tmp}}"; '
                           f'DestName: "patch-{index}"; Flags: dontcopy')
    sources.append('Source: "{#Payload}\\SHA256SUMS.txt"; DestDir: "{tmp}"; '
                   'DestName: "patch-list"; Flags: dontcopy')
    include.write_text('\n'.join(sources)+'\n', encoding='utf-8-sig')
    size = sum((payload/name).stat().st_size for _,_,name in rows) + (payload/'SHA256SUMS.txt').stat().st_size
    return ['-DPatchFiles='+str(include), '-DPlanHash='+updates.digest(plan), '-DPayloadSize='+str(size),
            '-DTargetHash='+updates.digest(payload/'SHA256SUMS.txt')]


def build(compiler, payload, version, output, *, test_root=None, incremental=False):
    check_payload(payload)
    output.mkdir(parents=True,exist_ok=True)
    installer=output/updates.filename(version, incremental=incremental)
    if installer.exists():
        raise FileExistsError(installer)
    args=[str(compiler),'-Qp','-O'+str(output),'-DVersion='+version,'-DPayload='+str(payload)]
    if test_root is not None:
        if test_root.resolve()!=test_root or not test_root.is_relative_to(WORK):
            raise ValueError('Test installation must stay under the build folder')
        args.append('-DTestRoot='+str(test_root))
    with tempfile.TemporaryDirectory(dir=output) as work:
        if incremental:
            args.extend(patch_sources(payload, Path(work).resolve()))
        subprocess.run([*args,str(ROOT/'deploy/RoamDeck.iss')],check=True,timeout=150)
    print(installer.name,sha256(installer.read_bytes()).hexdigest(),flush=True)
    return installer


if __name__=='__main__':
    parser=argparse.ArgumentParser()
    parser.add_argument('--compiler',type=Path,default=COMPILER)
    args=parser.parse_args()
    for incremental in (False, True):
        build(args.compiler.resolve(),PAYLOAD,VERSION,ROOT/'release',incremental=incremental)
