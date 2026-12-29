"""Publishing decisions use the latest signed release, independent of the local app."""
import base64
import contextlib
import hashlib
import io
import json
import sys
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

from cryptography.hazmat.primitives.asymmetric.ed25519 import Ed25519PrivateKey

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / 'deploy'))
import sign_update


class ReleaseVersionTests(unittest.TestCase):
    def setUp(self):
        self.key = Ed25519PrivateKey.generate()
        self.app = sign_update.updates
        self.enterContext(patch.object(self.app, 'PUBLIC_KEY', self.key.public_key().public_bytes_raw().hex()))
        self.root = Path(self.enterContext(tempfile.TemporaryDirectory()))
        self.enterContext(patch.object(sign_update, 'ROOT', self.root))
        self.build = self.root / 'desktop/src-tauri/tauri.conf.json'
        self.build.parent.mkdir(parents=True)
        self.feed = self.root / 'published.json'
        self.previous('0.27.0')
        self.key_reader = self.enterContext(patch.object(sign_update, 'publishing_key', return_value=self.key))

    def previous(self, version):
        release = dict(version=version, size=3, sha256=hashlib.sha256(b'old').hexdigest(), notes='')
        signature = base64.b64encode(self.key.sign(self.app.canonical(release))).decode()
        self.feed.write_bytes(self.app.canonical(dict(release=release, signature=signature)))

    def run_cli(self, *args):
        with patch.object(sys, 'argv', ['sign_update.py', *args]), contextlib.redirect_stdout(io.StringIO()) as out:
            sign_update.main()
        return out.getvalue()

    def test_plan_reads_signed_latest_without_key_or_local_build(self):
        with patch.object(self.app, 'download', side_effect=lambda url, cfg, cap, write: write(self.feed.read_bytes())) as get:
            self.assertIn('v0.27.0 -> v0.27.1', self.run_cli('--plan'))
        self.assertEqual(get.call_args.args[0], self.app.FEED)
        self.key_reader.assert_not_called()

    def test_patch_signs_only_next_patch_and_rejects_skipped_changed_or_same_versions_before_key(self):
        for desktop, updater in [('0.28.0','0.28.0'), ('0.27.0','0.27.0'), ('0.27.2','0.27.2'),
                                 ('0.26.3','0.26.3'), ('0.27.1','0.28.0')]:
            self.build.write_text(json.dumps(dict(version=desktop)))
            with patch.object(self.app, 'VERSION', updater), self.assertRaisesRegex(SystemExit, '预期 v0.27.1'):
                self.run_cli('--notes', 'fix', '--base-manifest', str(self.feed))
        self.key_reader.assert_not_called()
        version = '0.27.1'
        self.build.write_text(json.dumps(dict(version=version)))
        installer = self.root / 'release' / self.app.filename(version)
        installer.parent.mkdir()
        installer.write_bytes(b'new')
        with patch.object(self.app, 'VERSION', version):
            self.run_cli('--notes', 'fix', '--base-manifest', str(self.feed))
        self.assertEqual(self.app.verify((installer.parent/'v0.27.1/roamdeck-update.json').read_bytes())['version'], version)

    def test_minor_and_replacement_require_explicit_selection_and_a_valid_baseline(self):
        self.previous('0.27.9')
        self.assertEqual(sign_update.release_plan('patch', self.feed)[1], '0.27.10')
        self.assertEqual(sign_update.release_plan('minor', self.feed)[1], '0.28.0')
        self.assertEqual(sign_update.release_plan('replace', self.feed)[1], '0.27.9')
        self.feed.write_bytes(self.feed.read_bytes().replace(b'0.27.9', b'0.27.1'))
        with self.assertRaisesRegex(SystemExit, '签名清单'):
            self.run_cli('--notes', 'fix', '--base-manifest', str(self.feed))
        self.key_reader.assert_not_called()

    def test_both_installers_signed_from_one_verified_payload(self):
        v = '0.27.1'
        self.build.write_text(json.dumps({'version':v}))
        setup = self.root/'release'/self.app.filename(v)
        delta = setup.with_name(self.app.filename(v,incremental=True))
        setup.parent.mkdir()
        setup.write_bytes(b'complete')
        delta.write_bytes(b'patch')
        payload = self.root/'.build/setup-build/payload'/f'RoamDeck-v{v}-win-x64'
        rows = []
        for name in ('RoamDeck.exe','runtime/python.exe','runtime/pythonw.exe','bridge/shared_desktop.py',
                     'bridge/server_host.py','bridge/updates.py'):
            path = payload/name
            path.parent.mkdir(parents=True,exist_ok=True)
            path.write_bytes(name.encode())
            rows.append(f'{self.app.digest(path)}  {name}\n')
        (payload/'SHA256SUMS.txt').write_text(''.join(rows))
        with patch.object(self.app, 'VERSION', v):
            self.run_cli('--notes','incremental','--base-manifest',str(self.feed))
        published = self.app.verify((setup.parent/f'v{v}/roamdeck-update.json').read_bytes())
        self.assertEqual(published['sha256'], self.app.digest(setup))
        self.assertEqual(published['patch'],{'size':5,'sha256':self.app.digest(delta),
            'base':self.app.patch_base(self.app.patch_plan(payload))})
