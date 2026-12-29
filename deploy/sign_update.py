"""Create a signed Windows update manifest. Never bundle this tool or its key."""
import argparse
import base64
import hashlib
import json
import os
import sys
from pathlib import Path

from cryptography.hazmat.primitives.asymmetric.ed25519 import Ed25519PrivateKey

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / 'deploy'))
sys.path.insert(0, str(ROOT / 'desktop'))
from windows_runtime import protect
import updates


def release_plan(change, manifest=None):
    """Use the published, signed baseline even when the installed app is older."""
    if manifest is None:
        raw = bytearray()
        updates.download(updates.FEED, updates.DEFAULTS, updates.MAX_MANIFEST, raw.extend)
    else:
        with manifest.open('rb') as stream:
            raw = stream.read(updates.MAX_MANIFEST + 1)
    previous = updates.verify(raw)['version']
    major, minor, patch = updates.version_tuple(previous)
    target = {'patch': f'{major}.{minor}.{patch + 1}', 'minor': f'{major}.{minor + 1}.0',
              'replace': previous}[change]
    return previous, target


def publishing_key(path, create):
    if create:
        path.parent.mkdir(exist_ok=True, parents=True)
        key = Ed25519PrivateKey.generate()
        sealed = protect(key.private_bytes_raw())
        with path.open('xb') as out:
            out.write(sealed)
    return Ed25519PrivateKey.from_private_bytes(protect(path.read_bytes(), decrypt=True))


def signed_manifest(key, release, patch=None):
    def sign(value):
        return base64.b64encode(key.sign(updates.canonical(value))).decode('ascii')
    document = {'release':release, 'signature':sign(release)}
    if patch is not None:
        document.update(patch=patch, patchSignature=sign({'release':release, 'patch':patch}))
    raw = updates.canonical(document) + b'\n'
    updates.verify(raw)
    return raw


def main():
    parser = argparse.ArgumentParser()
    options = parser.add_mutually_exclusive_group(required=True)
    options.add_argument('--init', action='store_true', help='create a new account-protected publisher key once')
    options.add_argument('--plan', action='store_true', help='show the next version without opening the publisher key')
    options.add_argument('--notes', help='short plain text release notes')
    parser.add_argument('--change', choices=('patch', 'minor', 'replace'), default='patch')
    parser.add_argument('--base-manifest', type=Path, help='verified copy of the latest signed feed for offline builds')
    args = parser.parse_args()
    if not args.init:
        try:
            previous, target = release_plan(args.change, args.base_manifest)
        except Exception:
            raise SystemExit('无法核对最新正式版签名清单。请检查连接或使用已核对的 --base-manifest。') from None
        print(f'{args.change}: v{previous} -> v{target}')
        if args.plan:
            return
        version = json.loads((ROOT / 'desktop/src-tauri/tauri.conf.json').read_text('utf8'))['version']
        if version != target or updates.VERSION != target:
            raise SystemExit(f'版本与发布计划不符。预期 v{target}，桌面 v{version}，更新器 v{updates.VERSION}。')
    key = publishing_key(Path(os.environ['LOCALAPPDATA']) / 'RoamDeckPublisher' / 'update-key.dpapi', args.init)
    public = key.public_key().public_bytes_raw().hex()
    if args.init:
        print('Ed25519 public key:', public)
        return
    if public != updates.PUBLIC_KEY:
        raise SystemExit('Publisher key does not match the application')
    installer = ROOT / 'release' / updates.filename(version)
    payload = {'version':version, 'size':installer.stat().st_size, 'sha256':updates.digest(installer),
               'notes':args.notes}
    patch_file = installer.parent / updates.filename(version, incremental=True)
    patch = None
    if patch_file.is_file():
        from build_installer import check_payload
        folder = ROOT/'.build/setup-build/payload'/f'RoamDeck-v{version}-win-x64'
        check_payload(folder)
        patch = {'size':patch_file.stat().st_size, 'sha256':updates.digest(patch_file),
                 'base':updates.patch_base(updates.patch_plan(folder))}
    document = signed_manifest(key, payload, patch)
    target = installer.parent / ('v' + version) / 'roamdeck-update.json'
    target.parent.mkdir(exist_ok=True)
    with target.open('xb') as out:
        out.write(document)
    print(target.name, hashlib.sha256(target.read_bytes()).hexdigest())


if __name__ == '__main__':
    main()
