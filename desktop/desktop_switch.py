"""Guarded exits of the registered Codex Desktop for sharing and local updates."""
import os
import secrets
import threading
import time
from contextlib import closing, contextmanager
from pathlib import Path

from native import NativeReader, NotSent, SharedReader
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


def check_shared_tasks(cli):
    """Inspect the actual shared server. The independent picker can miss live work."""
    deadline = time.monotonic() + 12

    def call(method, params):
        if time.monotonic() >= deadline:
            raise NotSent('核对任务超时，未退出 Codex。请稍后重试。')
        return reader._call(method, params)

    def loaded():
        ids, cursors, query = set(), set(), {}
        while True:
            page = call('thread/loaded/list', query)
            rows = page['data']
            if not isinstance(rows, list) or not all(isinstance(s, str) and s for s in rows):
                raise ValueError
            ids.update(rows)
            cursor = page.get('nextCursor')
            if cursor is None:
                return ids
            if not isinstance(cursor, str) or not cursor or cursor in cursors:
                raise ValueError
            cursors.add(cursor)
            query = {'cursor':cursor}

    try:
        with closing(SharedReader(cli)) as reader:
            original = loaded()
            home = Path(os.environ.get('CODEX_HOME') or Path.home()/'.codex')
            if not reader.codex_home or not home.samefile(reader.codex_home):
                raise ValueError
            for sid in original:
                # A queued turn may become active as the queue empties. Read status last.
                queue = call('thread/queue/list', {'threadId':sid, 'limit':1})
                if not isinstance(queue['data'], list):
                    raise ValueError
                if queue['data'] or queue.get('nextCursor'):
                    raise NotSent('共享后台还有排队消息。请等队列处理完再安装。')
                row = call('thread/read', {'threadId':sid, 'includeTurns':False})['thread']
                if row['id'] != sid:
                    raise ValueError
                if row['status']['type'] == 'active':
                    raise NotSent('Codex 还有进行中的任务。请等任务完成再安装。')
                if row['status']['type'] != 'idle':
                    raise ValueError
            if original != loaded():
                raise NotSent('共享会话已变化，未退出 Codex。请重新检查。')
    except NotSent:
        raise
    except Exception:
        raise NotSent('无法确认共享后台空闲，未退出 Codex。请稍后重试。') from None


class DesktopSwitch:
    def __init__(self, host):
        self.host = host
        self.lock = threading.RLock()
        self.pending = {}
        self.update_pending = None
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

    def _shared_target(self):
        paths, desktop, shared, starting = self.host.desktop_state()
        if not paths or desktop != 'running' or not shared or starting:
            raise NotSent('共享状态已变化，请重新检查。')
        try:
            return paths, desktop_identity(paths[0])
        except OSError:
            raise NotSent('无法唯一确认共享的 Codex 窗口，未退出。') from None

    @contextmanager
    def _updating(self):
        # The mobile authorization callback checks this flag before writes. Wait
        # for an in-flight send to finish before taking the final task snapshot.
        with self.lock:
            if self.state.get('running'):
                raise NotSent('请等 Codex 切换完成。')
            self._guard()
            self.pending.clear()
            self._set('checking', '正在核对应用更新，请稍后再发送。')
        acquired = False
        try:
            bridge = self.host.gateway
            lock = bridge.native.lock if bridge else None
            if lock:
                acquired = lock.acquire(timeout=2)
                if not acquired:
                    raise NotSent('手机请求还在处理，请稍后再安装。')
            self._guard()
            yield
        finally:
            if acquired:
                lock.release()
            if self.host.updater.state != 'installing':
                self._set('idle', '')

    def shared_update(self, prepare, fields, snapshot):
        """Only desktop stdio dispatch can request an update. Never accept a PID or command."""
        saved, self.update_pending = self.update_pending, None
        keys = {'version'} if prepare else {'version','confirm'}
        if set(fields) != keys or (not prepare and (not saved or saved[0] <= time.monotonic()
                                                   or fields['confirm'] != saved[1])):
            raise NotSent('请重新确认共享模式下的更新。')
        version = {'version':fields['version']}
        updater = self.host.updater
        digest = updater.action('update_prepare', version)
        target = self._shared_target()
        incremental = updater.incremental
        scope = (digest, incremental, target, snapshot['bridge'], snapshot['activeEntries'],
                 snapshot['startup'].get('armed'))
        paths, identity = target
        if prepare:
            if not incremental:
                check_shared_tasks(paths[1])
            if self._shared_target() != target:
                raise NotSent('Codex 已重新打开，请重新检查。')
            token = secrets.token_hex(16)
            self.update_pending = time.monotonic()+60, token, scope
            return token
        if scope != saved[2]:
            raise NotSent('更新包、Codex 或连接已变化，请重新检查。')
        with self._updating():
            if incremental:
                # Neither the server nor its launchers will be replaced. A live
                # shared turn (or queue) is safe; a bridge-owned one is not.
                if self._shared_target() != target or saved[0] <= time.monotonic():
                    raise NotSent('窗口已变化或确认已过期，请重新检查。')
                updater.action('update_install', version)
                return
            check_shared_tasks(paths[1])
            # A slow task check should not allow a replaced package to close Desktop.
            if updater.action('update_prepare', version) != digest:
                raise NotSent('更新包已变化，请重新检查。')
            self._guard()
            if self._shared_target() != target or saved[0] <= time.monotonic():
                raise NotSent('窗口已变化或确认已过期，请重新检查。')
            try:
                request_desktop_exit(identity)
            except OSError:
                raise NotSent('Codex 未同意退出。请检查保存提示，稍后重试。') from None
            until = time.monotonic()+12
            while self.host.desktop_mode() != 'stopped':
                if time.monotonic() >= until:
                    raise NotSent('未能确认 Codex 已退出。请检查窗口或保存提示后重试。')
                time.sleep(.2)
            try:
                # Re-open the signed manifest and hash the installer again after shutdown.
                updater.action('update_install', version, restore_shared=True)
            except Exception:
                try:
                    self.host.start_shared(automatic=True)
                except (OSError, ValueError):
                    raise NotSent('安装程序未启动，自动恢复也未完成。请手动共享启动 Codex。') from None
                raise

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
