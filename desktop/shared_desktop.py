"""Opt-in Windows launcher. Use one local app-server for Desktop and RoamDeck.

The desktop URL is scoped to the new process. The named pipe passes bytes to
the bundled app-server proxy, without parsing or recording any desktop traffic.
"""
import asyncio
import _winapi
from asyncio.windows_utils import PipeHandle
import contextlib
import ctypes as c
from ctypes import wintypes as w
import os
from pathlib import Path
import secrets
import stat
import subprocess
import sys
import time

from native import NativeError, SharedReader
from windows_runtime import SHARED_EVENT, desktop_paths, desktop_running, function, kernel, process_handle


HIDDEN = subprocess.CREATE_NO_WINDOW
NO_IO = dict(stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
close_handle = function(kernel, 'CloseHandle', w.BOOL, w.HANDLE)
create_pipe = function(kernel, 'CreateNamedPipeW', w.HANDLE, w.LPCWSTR, w.DWORD, w.DWORD,
                       w.DWORD, w.DWORD, w.DWORD, w.DWORD, c.c_void_p)
disconnect = function(kernel, 'DisconnectNamedPipe', w.BOOL, w.HANDLE)
pipe_pid = function(kernel, 'GetNamedPipeClientProcessId', w.BOOL, w.HANDLE, c.POINTER(w.DWORD))
open_process = function(kernel, 'OpenProcess', w.HANDLE, w.DWORD, w.BOOL, w.DWORD)
image_name = function(kernel, 'QueryFullProcessImageNameW', w.BOOL, w.HANDLE, w.DWORD,
                      w.LPWSTR, c.POINTER(w.DWORD))


def client_matches(handle, expected):
    pid = w.DWORD()
    if not pipe_pid(handle, c.byref(pid)):
        return False
    proc = open_process(0x1000, False, pid.value)
    if not proc:
        return False
    try:
        path, size = c.create_unicode_buffer(32768), w.DWORD(32768)
        return bool(image_name(proc, 0, path, c.byref(size))) and Path(path.value) == expected
    finally:
        close_handle(proc)


def stop(process):
    if process is not None and process.poll() is None:
        process.terminate()
        process.wait(timeout=6)


class DesktopPipe:
    def __init__(self, desktop, cli, *, signal=False):
        self.desktop, self.cli = desktop, cli
        name = 'RoamDeck-' + secrets.token_hex(24)
        # The desktop's ws client combines URL pathname and search, then splits
        # at the colon. //?/pipe/ is the local Win32 pipe path, with no TCP port.
        self.url = 'ws+unix://localhost//?/pipe/' + name + ':/rpc'
        # Duplex, overlapped, first instance only, byte mode, no remote clients.
        handle = create_pipe('\\\\.\\pipe\\' + name, 3 | 0x40000000 | 0x80000, 8, 1, 65536, 65536, 0, None)
        if handle == w.HANDLE(-1).value:
            raise c.WinError(c.get_last_error())
        self.pipe = PipeHandle(handle)
        self.connected = asyncio.Event()
        self.signal = None
        if signal:
            self.signal = function(kernel, 'CreateEventW', w.HANDLE, c.c_void_p, w.BOOL, w.BOOL, w.LPCWSTR)(
                None, True, False, SHARED_EVENT)
            if not self.signal:
                self.pipe.close()
                raise c.WinError(c.get_last_error())

    def close(self):
        self.pipe.close()
        if self.signal:
            close_handle(self.signal)

    async def serve(self):
        # Same overlapped I/O primitives as CPython's Windows pipe server. Keep
        # the original handle across reconnects so the name stays reserved.
        io = asyncio.get_running_loop()._proactor
        while True:
            try:
                await io.accept_pipe(self.pipe)
                if client_matches(self.pipe.fileno(), self.desktop):
                    await self.relay(io)
            except (ConnectionError, asyncio.IncompleteReadError):
                pass
            finally:
                self.connected.clear()
                if self.signal:
                    function(kernel, 'ResetEvent', w.BOOL, w.HANDLE)(self.signal)
                disconnect(self.pipe.fileno())

    async def relay(self, io):
        proxy = await asyncio.create_subprocess_exec(self.cli, 'app-server', 'proxy',
            stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL, creationflags=HIDDEN)

        async def upstream():
            while data := await io.recv(self.pipe, 65536):
                proxy.stdin.write(data)
                await proxy.stdin.drain()

        async def downstream():
            prefix = await proxy.stdout.readuntil(b'\r\n\r\n')
            if not prefix.startswith(b'HTTP/1.1 101 '):
                return
            await io.send(self.pipe, prefix)
            while data := await proxy.stdout.read(65536):
                await io.send(self.pipe, data)
                if not self.connected.is_set() and data[0] & 15 in (1, 2):
                    self.connected.set()
                    if self.signal:
                        function(kernel, 'SetEvent', w.BOOL, w.HANDLE)(self.signal)

        pumps = [asyncio.create_task(upstream()), asyncio.create_task(downstream())]
        try:
            done, _ = await asyncio.wait(pumps, return_when=asyncio.FIRST_COMPLETED)
            for task in done:
                task.result()
        finally:
            for task in pumps:
                task.cancel()
            await asyncio.gather(*pumps, return_exceptions=True)
            proxy.stdin.close()
            if proxy.returncode is None:
                with contextlib.suppress(ProcessLookupError):
                    proxy.terminate()
            await proxy.communicate()


def socket_id(path):
    try:
        return path.stat().st_ino
    except FileNotFoundError:
        return None


# Running the same EXE by its WindowsApps path alone loses the MSIX identity
# required by Codex's Windows sandbox service. Only activate the registered
# package's own app-server. Neither the command nor its arguments come from HTTP.
_START_SERVER = r"""
$ErrorActionPreference = 'Stop'
$package = Appx\Get-AppxPackage -Name 'OpenAI.Codex' |
    Where-Object { $_.PackageFamilyName -eq 'OpenAI.Codex_2p2nqsd0c76g0' } | Select-Object -First 1
$cli = Join-Path $package.InstallLocation 'app\resources\codex.exe'
if ($cli -ne $env:ROAMDECK_EXPECTED_CLI) { exit 2 }
$scriptArgs = '-I -B -S ' + [char]34 + $env:ROAMDECK_HOST + [char]34 + ' ' + $env:ROAMDECK_SOCKET
Appx\Invoke-CommandInDesktopPackage -PackageFamilyName $package.PackageFamilyName -AppId App -Command $env:ROAMDECK_PYTHONW -Args $scriptArgs
"""


def created(handle):
    times = [w.FILETIME() for _ in range(4)]
    get_times = function(kernel, 'GetProcessTimes', w.BOOL, w.HANDLE, *([c.POINTER(w.FILETIME)]*4))
    if not get_times(handle, *(c.byref(t) for t in times)):
        raise c.WinError(c.get_last_error())
    return (times[0].dwHighDateTime << 32) + times[0].dwLowDateTime


class PackagedServer:
    """Own only the new child of our short-lived, non-elevated Appx launcher."""
    def __init__(self, cli, endpoint):
        powershell = Path(os.environ['SystemRoot'])/'System32/WindowsPowerShell/v1.0/powershell.exe'
        # The Appx cmdlet creates a fresh console for console executables,
        # regardless of the PowerShell parent's CREATE_NO_WINDOW flag.
        helper = Path(sys.executable).with_name('pythonw.exe')
        script = Path(__file__).resolve().with_name('server_host.py')
        env = dict(os.environ, ROAMDECK_EXPECTED_CLI=str(cli), ROAMDECK_SOCKET=endpoint.name if endpoint else '',
                   ROAMDECK_PYTHONW=str(helper), ROAMDECK_HOST=str(script))
        with subprocess.Popen([powershell, '-NoProfile', '-NonInteractive', '-WindowStyle', 'Hidden',
                               '-Command', _START_SERVER], env=env, **NO_IO, creationflags=HIDDEN) as launcher:
            try:
                launcher.wait(timeout=15)
            except subprocess.TimeoutExpired:
                stop(launcher)
            # Match parent, full executable and creation time. Never stop an
            # existing daemon, even if Windows recycled its old parent's PID.
            worker = process_handle(helper, parent=launcher.pid, access=0x1000 | 0x100000)
            if not worker:
                raise RuntimeError('未能在 Codex 应用包内启动共享后台。请从原图标启动 Codex。')
            try:
                started = created(worker)
                if started < created(int(launcher._handle)):
                    raise RuntimeError('未确认共享后台的进程，已保留原进程。')
                pid = function(kernel, 'GetProcessId', w.DWORD, w.HANDLE)(worker)
                until = time.monotonic() + 8
                while pid and _winapi.WaitForSingleObject(worker, 0) != 0 and time.monotonic() < until:
                    handle = process_handle(cli, parent=pid, access=0x1000 | 0x100000 | 1)
                    if handle:
                        try:
                            if created(handle) < started:
                                raise RuntimeError('未确认共享后台的进程，已保留原进程。')
                            self.handle = handle
                            return
                        except Exception:
                            close_handle(handle)
                            raise
                    time.sleep(.05)
                raise RuntimeError('未能启动无窗口共享后台。请从原图标启动 Codex。')
            finally:
                close_handle(worker)

    def poll(self):
        if not self.handle or _winapi.WaitForSingleObject(self.handle, 0) == 0:
            return 0
        return None

    def close(self):
        try:
            if self.poll() is None:
                with contextlib.suppress(ProcessLookupError, PermissionError):
                    _winapi.TerminateProcess(self.handle, 0)
                _winapi.WaitForSingleObject(self.handle, 6000)
        finally:
            close_handle(self.handle)
            self.handle = None


def require_sandbox(cli, endpoint=None):
    reader = SharedReader(cli, socket_path=endpoint)
    try:
        state = reader._call('windowsSandbox/readiness', None).get('status')
        expected = Path(os.environ.get('CODEX_HOME') or Path.home()/'.codex')
        if not reader.codex_home or not expected.samefile(reader.codex_home):
            raise RuntimeError('共享后台使用了不同的 Codex 资料目录，已停止。请从原图标打开 Codex。')
        if state != 'ready':
            raise RuntimeError('Windows 沙箱尚未就绪。请从原图标打开 Codex，完成 Windows 设置后再共享启动。')
    except (NativeError, OSError):
        raise RuntimeError('无法确认 Windows 沙箱状态，未打开共享桌面。请从原图标启动 Codex。') from None
    finally:
        reader.close()


@contextlib.contextmanager
def shared_server(cli, *, endpoint=None):
    home = Path(os.environ.get('CODEX_HOME') or Path.home()/'.codex')
    path = endpoint or home/'app-server-control'/'app-server-control.sock'
    before = socket_id(path)
    # Let the official binary own its startup lock and stale socket cleanup.
    with contextlib.closing(PackagedServer(cli, endpoint)) as server:
        until = time.monotonic() + 12
        while socket_id(path) in (None, before):
            if server.poll() is not None or time.monotonic() >= until:
                raise RuntimeError('无法启动共享后台。已有后台占用或此版本不支持本机连接。')
            time.sleep(.05)
        if server.poll() is not None:
            raise RuntimeError('共享后台已退出。')
        require_sandbox(cli, endpoint)
        yield server


def desktop_entry(desktop):
    """Use the registered app entry when enabled, with the installed EXE as fallback."""
    alias = (Path(os.environ['LOCALAPPDATA'])/'Microsoft/WindowsApps'/
             'OpenAI.Codex_2p2nqsd0c76g0'/'chatgpt-desktop.exe')
    try:
        if alias.lstat().st_reparse_tag == stat.IO_REPARSE_TAG_APPEXECLINK:
            return alias
    except OSError:
        pass
    return desktop


def desktop_command(desktop):
    command = [desktop_entry(desktop)]
    # On Owl, the Windows execution alias selects web/chatgpt-desktop,
    # while shell launches and notification clicks use web/Codex. Electron
    # keys its single-instance lock by this directory. Keep custom profiles.
    owl = desktop.parent/'resources/owl-app.ini'
    if not os.environ.get('CODEX_ELECTRON_USER_DATA_PATH', '').strip() and owl.is_file():
        if 'UserDataDirectoryName=Codex' in owl.read_text(encoding='utf-8-sig').splitlines():
            profile = Path(os.environ['APPDATA'])/'Codex/web/Codex'
            command.append('--user-data-dir='+str(profile))
    return command


async def launch():
    paths = desktop_paths()
    if not paths:
        raise RuntimeError('未找到 Windows 版 Codex。')
    desktop, cli = paths
    if desktop_running(desktop):
        raise RuntimeError('Codex 已在运行。请等任务结束后从托盘退出，再打开共享入口。')
    if os.environ.get('CODEX_APP_SERVER_WS_URL') or os.environ.get('CODEX_APP_SERVER_FORCE_CLI') == '1':
        raise RuntimeError('已配置其他桌面连接方式，未覆盖现有设置。')
    with shared_server(cli) as server, contextlib.closing(DesktopPipe(desktop, cli, signal=True)) as pipe:
        if desktop_running(desktop):
            raise RuntimeError('Codex 已从其他入口打开。已保留原窗口，请先退出再试。')
        env = dict(os.environ, CODEX_APP_SERVER_WS_URL=pipe.url)
        app = subprocess.Popen(desktop_command(desktop), env=env, cwd=desktop.parent, **NO_IO)
        until = time.monotonic() + 35
        task = asyncio.create_task(pipe.serve())
        try:
            connected = False
            while app.poll() is None:
                if task.done():
                    task.result()
                if server.poll() is not None:
                    raise RuntimeError('共享后台已退出，请重新启动。')
                if pipe.connected.is_set():
                    connected = True
                elif not connected and time.monotonic() >= until:
                    raise RuntimeError('桌面未接入共享后台。请退出 Codex 后从原图标启动。')
                await asyncio.sleep(.2)
            if not connected:
                raise RuntimeError('未检测到桌面接入，请确认 Codex 已完全退出。')
        finally:
            task.cancel()
            await asyncio.gather(task, return_exceptions=True)


def main(*, automatic):
    try:
        asyncio.run(launch())
    except (RuntimeError, OSError, subprocess.SubprocessError) as exc:
        # Host.resume reports a failed automatic launch in the startup status.
        # A modal here would keep poll() pending until someone got to the PC.
        if not automatic:
            c.windll.user32.MessageBoxW(None, str(exc), '漫游终端 · 共享启动', 0x30)
        raise SystemExit(1)


if __name__ == '__main__':
    main(automatic='--automatic' in sys.argv[1:])
