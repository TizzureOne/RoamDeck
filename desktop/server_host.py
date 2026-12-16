"""Windowless entry inside the registered Codex package. Never accepts a command."""
import ctypes
from ctypes import wintypes
from pathlib import Path
import re
import subprocess
import sys


def serve(args):
    size = wintypes.UINT(32768)
    buf = ctypes.create_unicode_buffer(size.value)
    if ctypes.windll.kernel32.GetCurrentPackagePath(ctypes.byref(size), buf):
        return 2
    package = Path(buf.value)
    if not re.fullmatch(r'OpenAI\.Codex_[^\\/]+__2p2nqsd0c76g0', package.name):
        return 2
    endpoint = ''
    if args:
        # Only the separate local sandbox regression test uses a named socket.
        if len(args) != 1 or not re.fullmatch(r'rd-check-[0-9a-f]{12}\.sock', args[0]):
            return 2
        endpoint = str(Path.home()/'.codex/app-server-control'/args[0])
    cli = package/'app/resources/codex.exe'
    return subprocess.run([cli, 'app-server', '--listen', 'unix://'+endpoint], cwd=cli.parent,
                          creationflags=subprocess.CREATE_NO_WINDOW, stdin=subprocess.DEVNULL,
                          stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL).returncode


if __name__ == '__main__':
    sys.exit(serve(sys.argv[1:]))
