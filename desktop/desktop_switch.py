"""One deliberate switch of the registered Codex Desktop, shared by the two UIs."""
import secrets
import threading
import time
from contextlib import closing
from pathlib import Path

from native import NativeReader, NotSent
from sidebar import lifecycle
from windows_runtime import desktop_identity, request_desktop_exit


def check_tasks(cli):
    # An independent app-server reports even a running desktop thread as notLoaded.
    # Use the same account-limited index and local activity markers as the sidebar.
    with closing(NativeReader(cli)) as reader:
        rows, _ = reader.picker()
        home = Path(reader.codex_home)
        for row in rows:
            if ((row.get('status') or {}).get('type') == 'active' or
                    (row.get('updatedAt', 0) > time.time() - 86400 and
                     lifecycle(home, row, require_recent_start=True).get('state') == 'inProgress')):
                raise NotSent('检测到进行中的任务。请等回复完成再切换。')


class DesktopSwitch:
    def __init__(self, host):
        self.host = host
        self.lock = threading.RLock()
        self.pending = {}
        self.state = {'phase': 'idle'}
        self.finished = 0

    def view(self):
        with self.lock:
            if self.finished and time.monotonic() - self.finished > 90:
                return {'phase': 'idle'}
            return self.state.copy()

    def _set(self, phase, message):
        with self.lock:
            running = phase in ('checking', 'closing', 'starting')
            self.state = dict(phase=phase, message=message, running=running)
            self.finished = 0 if running else time.monotonic()

    def _target(self, mode):
        paths, desktop, shared, starting = self.host.desktop_state()
        if shared or starting:
            raise NotSent('Codex 已共享或正在共享启动，无需再次切换。')
        if not paths or desktop != ('running' if mode == 'independent' else 'stopped'):
            raise NotSent('Codex 状态已变化，请刷新后重试。')
        try:
            return paths, desktop_identity(paths[0]) if desktop == 'running' else None
        except OSError:
            raise NotSent('无法唯一确认 Codex 主进程，请在电脑上检查已打开的窗口。') from None

    def _guard(self):
        if self.host.updater.state == 'installing' or self.host.startup.waiting or self.host.share_deadline:
            raise NotSent('请等漫游终端完成更新或启动后再操作。')
        bridge = self.host.gateway
        if bridge and getattr(bridge.native, 'has_hosted_tasks', lambda: False)():
            raise NotSent('漫游终端还有进行中的任务，请等完成再切换。')

    def request(self, fields, owner, authorize):
        with self.lock:
            authorize()
            if self.state.get('running'):
                raise NotSent('正在切换，请稍候。')
            self._guard()
            now = time.monotonic()
            self.pending = {k:v for k,v in self.pending.items() if v[0] > now}
            if set(fields) == {'prepare'} and fields['prepare'] in ('independent', 'stopped'):
                mode = fields['prepare']
                target = self._target(mode)
                token = secrets.token_hex(16)
                self.pending[owner] = (now + 60, token, mode, target)
                return {'switchConfirm': token}
            if set(fields) != {'confirm'} or not isinstance(fields['confirm'], str):
                raise NotSent('切换参数无效。')
            saved = self.pending.pop(owner, None)
            if not saved or saved[1] != fields['confirm']:
                raise NotSent('确认已失效，请重新操作。')
            _, _, mode, target = saved
            if self._target(mode) != target:
                raise NotSent('Codex 已重新打开，请重新确认。')
            self.pending.clear()
            self._set('checking', '正在核对 Codex 状态…')
            try:
                threading.Thread(target=self._run, args=(mode, target, authorize), daemon=False).start()
            except RuntimeError:
                self._set('failed', '未能开始切换，请稍后重试。')
            return self.view()

    def _run(self, mode, target, authorize):
        paths, identity = target
        problem = '无法核对当前任务，未关闭 Codex。请在电脑上检查后重试。'
        try:
            if identity:
                check_tasks(paths[1])
            if self._target(mode) != target:
                raise NotSent('Codex 已重新打开，未关闭新窗口。')
            self._guard()
            authorize()
            if identity:
                self._set('closing', '正在等待 Codex 正常退出…')
                problem = '未能确认 Codex 退出。请在电脑上检查保存提示或从托盘退出后重试。'
                request_desktop_exit(identity)
                until = time.monotonic() + 10
                while self.host.desktop_mode() != 'stopped':
                    if time.monotonic() >= until:
                        raise NotSent(problem)
                    time.sleep(.25)
            self._set('starting', '正在启动 Codex，等待接入共享后台…')
            problem = '未能确认共享启动。请检查电脑上的 Codex 窗口和登录状态。'
            self.host.start_shared(automatic=True)
            until = time.monotonic() + 55
            while time.monotonic() < until:
                current = self.host.desktop_mode()
                if current == 'shared':
                    self._set('shared', 'Codex 已接入共享后台。')
                    return
                if current != 'starting':
                    break
                time.sleep(.4)
        except NotSent as exc:
            problem = str(exc)
        except Exception:
            # Do not expose Windows account paths, app-server errors or process IDs.
            pass
        self._set('failed', problem)
