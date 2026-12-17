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
sys.path.insert(0, str(ROOT / 'desktop'))
from windows_runtime import protect


def publishing_key(path, create):
    if create:
        path.parent.mkdir(exist_ok=True, parents=True)
        key = Ed25519PrivateKey.generate()
        sealed = protect(key.private_bytes_raw())
        with path.open('xb') as out:
            out.write(sealed)
    return Ed25519PrivateKey.from_private_bytes(protect(path.read_bytes(), decrypt=True))


def main():
    parser = argparse.ArgumentParser()
    options = parser.add_mutually_exclusive_group(required=True)
    options.add_argument('--init', action='store_true', help='create a new account-protected publisher key once')
    options.add_argument('--notes', help='short plain text release notes')
    args = parser.parse_args()
    key = publishing_key(Path(os.environ['LOCALAPPDATA']) / 'RoamDeckPublisher' / 'update-key.dpapi', args.init)
    public = key.public_key().public_bytes_raw().hex()
    if args.init:
        print('Ed25519 public key:', public)
        return
    import updates
    if public != updates.PUBLIC_KEY:
        raise SystemExit('Publisher key does not match the application')
    version = json.loads((ROOT / 'desktop/src-tauri/tauri.conf.json').read_text('utf8'))['version']
    if version != updates.VERSION:
        raise SystemExit('Release version mismatch')
    installer = ROOT / 'release' / updates.filename(version)
    payload = {'version':version, 'size':installer.stat().st_size, 'sha256':updates.digest(installer),
               'notes':args.notes}
    signature = base64.b64encode(key.sign(updates.canonical(payload))).decode('ascii')
    document = updates.canonical({'release':payload, 'signature':signature})
    assert updates.verify(document) == payload
    target = installer.parent / ('v' + version) / 'roamdeck-update.json'
    target.parent.mkdir(exist_ok=True)
    with target.open('xb') as out:
        out.write(document + b'\n')
    print(target.name, hashlib.sha256(target.read_bytes()).hexdigest())


if __name__ == '__main__':
    main()
