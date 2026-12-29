"""Windows account-bound settings and package/process discovery. No shell or elevation."""
import ctypes as c
from ctypes import wintypes as w
from pathlib import Path
from xml.etree import ElementTree


kernel = c.WinDLL('kernel32', use_last_error=True)
crypt = c.WinDLL('crypt32', use_last_error=True)


def function(lib, name, restype, *args):
    fn = getattr(lib, name)
    fn.restype, fn.argtypes = restype, args
    return fn


# This session-local signal is only a UI indicator. Every phone operation
# still checks the exact active thread and turn on the shared server.
SHARED_EVENT = r'Local\RoamDeck.SharedDesktop.v1'


def desktop_shared():
    event = function(kernel, 'OpenEventW', w.HANDLE, w.DWORD, w.BOOL, w.LPCWSTR)(
        0x100000, False, SHARED_EVENT)
    if not event:
        return False
    try:
        return function(kernel, 'WaitForSingleObject', w.DWORD, w.HANDLE, w.DWORD)(event, 0) == 0
    finally:
        function(kernel, 'CloseHandle', w.BOOL, w.HANDLE)(event)


class Blob(c.Structure):
    _fields_ = [('size', w.DWORD), ('data', c.c_void_p)]


def protect(data, *, decrypt=False):
    buf = c.create_string_buffer(data)
    source, output = Blob(len(data), c.addressof(buf)), Blob()
    method = 'CryptUnprotectData' if decrypt else 'CryptProtectData'
    call = function(crypt, method, w.BOOL, c.POINTER(Blob), c.c_void_p, c.c_void_p,
                    c.c_void_p, c.c_void_p, w.DWORD, c.POINTER(Blob))
    if not call(c.byref(source), None, None, None, None, 1, c.byref(output)):
        raise OSError('Windows 无法访问当前用户的加密设置')
    try:
        return c.string_at(output.data, output.size)
    finally:
        c.memset(output.data, 0, output.size)
        function(kernel, 'LocalFree', c.c_void_p, c.c_void_p)(output.data)


def desktop_paths():
    # Ask Windows on every check. An old app-server may keep its own
    # codex.exe on disk long after the registered Desktop package changes.
    family = 'OpenAI.Codex_2p2nqsd0c76g0'
    uint = c.c_uint32
    packages = function(kernel, 'GetPackagesByPackageFamily', w.LONG, w.LPCWSTR, c.POINTER(uint),
                        c.POINTER(w.LPWSTR), c.POINTER(uint), w.LPWSTR)
    count, length = uint(), uint()
    if packages(family, c.byref(count), None, c.byref(length), None) != 122:
        return None
    names, buf = (w.LPWSTR * count.value)(), c.create_unicode_buffer(length.value)
    if packages(family, c.byref(count), names, c.byref(length), buf) != 0:
        return None
    path_of = function(kernel, 'GetPackagePathByFullName', w.LONG, w.LPCWSTR, c.POINTER(uint), w.LPWSTR)
    installed = None
    for name in names:
        if not name:
            continue
        length = uint()
        if path_of(name, c.byref(length), None) != 122:
            continue
        buf = c.create_unicode_buffer(length.value)
        if path_of(name, c.byref(length), buf):
            continue
        root = Path(buf.value)
        binary = root / 'app/resources/codex.exe'
        if not binary.is_file():
            continue
        try:
            manifest = ElementTree.parse(root / 'AppxManifest.xml')
        except (OSError, ElementTree.ParseError):
            # The updater may remove a package during enumeration.
            continue
        app = next((a for a in manifest.findall('.//{*}Application') if a.get('Id') == 'App'), None)
        if app is not None and app.get('Executable'):
            launcher = root / app.get('Executable')
            if launcher.is_file():
                if count.value == 1 or desktop_running(launcher):
                    return launcher, binary
                installed = installed or (launcher, binary)
    return installed


class ProcessEntry(c.Structure):
    _fields_ = [('size', w.DWORD), ('usage', w.DWORD), ('pid', w.DWORD), ('heap', c.c_size_t),
                ('module', w.DWORD), ('threads', w.DWORD), ('parent', w.DWORD), ('priority', w.LONG),
                ('flags', w.DWORD), ('name', w.WCHAR * 260)]


def _matching_processes(exe, *, parent=None, access=0x1000):
    """Yield (pid, parent, handle). The caller owns each returned handle."""
    snapshot = function(kernel, 'CreateToolhelp32Snapshot', w.HANDLE, w.DWORD, w.DWORD)(2, 0)
    if snapshot == c.c_void_p(-1).value:
        return None
    close = function(kernel, 'CloseHandle', w.BOOL, w.HANDLE)
    first = function(kernel, 'Process32FirstW', w.BOOL, w.HANDLE, c.POINTER(ProcessEntry))
    following = function(kernel, 'Process32NextW', w.BOOL, w.HANDLE, c.POINTER(ProcessEntry))
    open_process = function(kernel, 'OpenProcess', w.HANDLE, w.DWORD, w.BOOL, w.DWORD)
    image = function(kernel, 'QueryFullProcessImageNameW', w.BOOL, w.HANDLE, w.DWORD, w.LPWSTR, c.POINTER(w.DWORD))
    row = ProcessEntry()
    row.size = c.sizeof(row)
    try:
        more = first(snapshot, c.byref(row))
        while more:
            if row.name.lower() == exe.name.lower() and (parent is None or row.parent == parent):
                handle = open_process(access, False, row.pid)
                if handle:
                    buf, size = c.create_unicode_buffer(2048), w.DWORD(2048)
                    if image(handle, 0, buf, c.byref(size)) and Path(buf.value) == exe:
                        yield row.pid, row.parent, handle
                    else:
                        close(handle)
            more = following(snapshot, c.byref(row))
    finally:
        close(snapshot)


def process_handle(exe, *, parent=None, access=0x1000):
    for _, _, handle in _matching_processes(exe, parent=parent, access=access):
        return handle
    return None


def desktop_running(exe):
    handle = process_handle(exe)
    if not handle:
        return False
    function(kernel, 'CloseHandle', w.BOOL, w.HANDLE)(handle)
    return True


def _logon_id(handle):
    # TOKEN_STATISTICS starts with TokenId and AuthenticationId (two LUIDs).
    adv = c.WinDLL('advapi32', use_last_error=True)
    token = w.HANDLE()
    if not function(adv, 'OpenProcessToken', w.BOOL, w.HANDLE, w.DWORD, c.POINTER(w.HANDLE))(
            handle, 8, c.byref(token)):
        raise c.WinError(c.get_last_error())
    try:
        data, length = c.create_string_buffer(128), w.DWORD()
        if not function(adv, 'GetTokenInformation', w.BOOL, w.HANDLE, w.DWORD, c.c_void_p, w.DWORD,
                        c.POINTER(w.DWORD))(token, 10, data, c.sizeof(data), c.byref(length)):
            raise c.WinError(c.get_last_error())
        return data.raw[8:16]
    finally:
        function(kernel, 'CloseHandle', w.BOOL, w.HANDLE)(token)


def desktop_identity(exe):
    """Identify the single application root for this Windows logon, never a renderer."""
    account = _logon_id(function(kernel, 'GetCurrentProcess', w.HANDLE)())
    get_times = function(kernel, 'GetProcessTimes', w.BOOL, w.HANDLE, *([c.POINTER(w.FILETIME)] * 4))
    found = {}
    for pid, parent, handle in _matching_processes(exe):
        try:
            if _logon_id(handle) != account:
                continue
            times = [w.FILETIME() for _ in range(4)]
            if not get_times(handle, *(c.byref(t) for t in times)):
                raise c.WinError(c.get_last_error())
            found[pid] = (parent, times[0].dwLowDateTime, times[0].dwHighDateTime)
        finally:
            function(kernel, 'CloseHandle', w.BOOL, w.HANDLE)(handle)
    roots = [(pid, low, high) for pid, (parent, low, high) in found.items() if parent not in found]
    if len(roots) != 1:
        raise OSError('无法唯一确认 Codex 主进程')
    return roots[0]


class _UniqueProcess(c.Structure):
    _fields_ = [('pid', w.DWORD), ('started', w.FILETIME)]


class _ProcessInfo(c.Structure):
    _fields_ = [('process', _UniqueProcess), ('name', w.WCHAR * 256), ('service', w.WCHAR * 64),
                ('kind', w.DWORD), ('status', w.DWORD), ('session', w.DWORD), ('restartable', w.BOOL)]


def request_desktop_exit(identity):
    """Ask exactly one application to quit. No force, no file resources, no automatic restart."""
    rm = c.WinDLL('rstrtmgr', use_last_error=True)
    session, key = w.DWORD(), c.create_unicode_buffer(33)
    ptr = c.POINTER(w.DWORD)
    target = _UniqueProcess(identity[0], w.FILETIME(*identity[1:]))

    def check(status):
        if status:
            raise c.WinError(status)

    check(function(rm, 'RmStartSession', w.DWORD, ptr, w.DWORD, w.LPWSTR)(c.byref(session), 0, key))
    try:
        register = function(rm, 'RmRegisterResources', w.DWORD, w.DWORD, w.UINT, c.c_void_p,
                            w.UINT, c.POINTER(_UniqueProcess), w.UINT, c.c_void_p)
        check(register(session, 0, None, 1, c.byref(target), 0, None))
        affected = function(rm, 'RmGetList', w.DWORD, w.DWORD, ptr, ptr, c.POINTER(_ProcessInfo), ptr)
        needed, count, reboot, info = w.DWORD(), w.DWORD(1), w.DWORD(), _ProcessInfo()
        check(affected(session, c.byref(needed), c.byref(count), c.byref(info), c.byref(reboot)))
        if reboot.value or count.value != 1 or bytes(info.process) != bytes(target):
            raise OSError('无法确认退出范围')
        check(function(rm, 'RmShutdown', w.DWORD, w.DWORD, w.DWORD, c.c_void_p)(session, 0, None))
    finally:
        function(rm, 'RmEndSession', w.DWORD, w.DWORD)(session)
