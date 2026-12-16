"""Read-only Windows integration check. Never use the desktop's active socket."""
import os
from pathlib import Path
import secrets
import sys

ROOT = Path(__file__).resolve().parents[1]
if not sys.flags.isolated:
    sys.path[:0] = [str(ROOT), str(ROOT/'desktop')]
from native import SharedReader
from shared_desktop import shared_server
from windows_runtime import desktop_paths


def check():
    _, cli = desktop_paths()
    home = Path(os.environ.get('CODEX_HOME') or Path.home()/'.codex')
    folder = home/'app-server-control'
    endpoint = folder/('rd-check-'+secrets.token_hex(6)+'.sock')
    assert folder.is_dir() and not endpoint.exists()
    try:
        with shared_server(cli, endpoint=endpoint) as server:
            for _ in range(2):
                reader = SharedReader(cli, socket_path=endpoint)
                try:
                    result = reader._call('windowsSandbox/readiness', None)
                    print('windowsSandbox/readiness', result['status'], flush=True)
                    assert result['status'] == 'ready', result['status']
                    assert server.poll() is None
                finally:
                    reader.close()
        assert server.poll() is not None
    finally:
        if endpoint.parent == folder and endpoint.exists() and (
                endpoint.is_socket() or getattr(endpoint.lstat(), 'st_reparse_tag', None) == 0x80000023):
            endpoint.unlink()
    print('PASS two independent clients, Windows sandbox ready, test server stopped')


if __name__ == '__main__':
    check()
