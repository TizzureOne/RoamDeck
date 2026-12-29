"""Opt-in Windows sign-in and direct connection recovery. Desktop process only."""
import sys
import threading
import winreg
from pathlib import Path

from direct_settings import DirectError, read_private, write_private


RUN_KEY = r'Software\Microsoft\Windows\CurrentVersion\Run'
RUN_NAME = 'RoamDeck'


def launch_command():
    runtime = Path(sys.executable).resolve().parent
    program = runtime.parent / 'RoamDeck.exe'
    if runtime.name.lower() != 'runtime' or not program.is_file():
        raise ValueError('请从安装版或完整的便携版设置开机自启。')
    command = f'"{program}" --autostart'
    if len(command.encode('utf-16-le')) > 520:
        raise ValueError('程序路径过长，请使用默认安装目录。')
    return command


def logon_entry(enabled=None):
    """Use only this copy's exact entry. Never overwrite a different launch command."""
    command = launch_command()
    try:
        if enabled is True:
            key = winreg.CreateKeyEx(winreg.HKEY_CURRENT_USER, RUN_KEY, 0,
                                    winreg.KEY_QUERY_VALUE | winreg.KEY_SET_VALUE)
        else:
            access = winreg.KEY_QUERY_VALUE | (winreg.KEY_SET_VALUE if enabled is False else 0)
            key = winreg.OpenKey(winreg.HKEY_CURRENT_USER, RUN_KEY, 0, access)
    except FileNotFoundError:
        return False
    with key:
        try:
            value, kind = winreg.QueryValueEx(key, RUN_NAME)
        except FileNotFoundError:
            if enabled is True:
                winreg.SetValueEx(key, RUN_NAME, 0, winreg.REG_SZ, command)
                return True
            return False
        if kind != winreg.REG_SZ or value.casefold() != command.casefold():
            raise ValueError('已有其他同名启动项，请先在原版本中关闭开机自启。')
        if enabled is False:
            winreg.DeleteValue(key, RUN_NAME)
            return False
        return True


class Startup:
    def __init__(self, state):
        self.path = state / 'startup.bin'
        self.runtime = str(Path(sys.executable).resolve()).casefold()
        self.lock = threading.RLock()
        self.enabled = self.shared = self.login_shared = self.waiting = False
        self.host = self.live = self.error = self.read_error = ''
        try:
            saved = read_private(self.path)
            if saved is not None:
                login_shared = saved.get('loginShared', False)
                if (type(saved.get('enabled')) is not bool or type(saved.get('shared')) is not bool
                        or type(login_shared) is not bool or not isinstance(saved.get('host'), str)
                        or (not saved['enabled'] and (saved['host'] or saved['shared'] or not login_shared))):
                    raise ValueError
                if saved.get('runtime') != self.runtime:
                    self.error = '程序位置已变化，未自动恢复直连。请核对防火墙后重新开启恢复。'
                else:
                    self.enabled, self.shared, self.host = saved['enabled'], saved['shared'], saved['host']
                    self.login_shared = login_shared
        except (OSError, ValueError):
            self.read_error = '启动偏好无法读取，未自动开启直连。请核对 Windows 账户。'

    def _save(self, shared, host, *, enabled=True, login_shared=None):
        if login_shared is None:
            login_shared = self.login_shared
        if enabled or login_shared:
            write_private(self.path, dict(enabled=enabled, shared=shared, host=host,
                                          loginShared=login_shared, runtime=self.runtime))
        else:
            self.path.unlink(missing_ok=True)
        self.enabled, self.shared, self.host = enabled, shared, host
        self.login_shared = login_shared

    def configure(self, fields):
        if len(fields) != 1 or type(next(iter(fields.values()))) is not bool:
            raise ValueError('启动设置格式无效。')
        if 'autoStart' in fields:
            logon_entry(fields['autoStart'])
            return
        with self.lock:
            if self.read_error:
                raise ValueError(self.read_error)
            if 'loginShared' in fields:
                self._save(self.shared, self.host, enabled=self.enabled, login_shared=fields['loginShared'])
            elif 'restoreDirect' in fields:
                if not fields['restoreDirect']:
                    self._save(False, '', enabled=False)
                    self.waiting = False
                    self.error = ''
                elif not self.enabled:
                    self._save(False, self.live)
                    self.error = ''
            elif 'startShared' in fields and self.enabled:
                self._save(fields['startShared'], self.host)
            else:
                raise ValueError('请先开启恢复直连。')

    def listening(self, host):
        # Called by the HTTPS worker only after a successful bind, even with the
        # window hidden. Losing the network temporarily does not mean "off".
        with self.lock:
            self.live = host
            if self.enabled and self.host != host:
                try:
                    self._save(self.shared, host)
                    self.error = ''
                except (OSError, ValueError):
                    self.error = '本次直连已开启，但未能保存下次恢复设置。请检查账户和磁盘空间。'

    def forget(self):
        # Explicit Stop is different from application shutdown / Windows logoff.
        with self.lock:
            self.live = self.error = ''
            self.waiting = False
            if self.host:
                try:
                    self._save(self.shared, '')
                except (OSError, ValueError):
                    # If storage is full, removing the opt-in also prevents a
                    # previously armed endpoint from returning on next launch.
                    try:
                        self.path.unlink(missing_ok=True)
                        self.enabled = self.shared = self.login_shared = False
                        self.host = ''
                        self.error = '无法保存关闭状态，已关闭自动恢复和登录时共享启动。'
                    except OSError:
                        self.error = '直连已关闭，但无法清除恢复记录。请先关闭自动恢复再重启。'
                        raise DirectError(self.error) from None

    def view(self):
        auto, message = False, ''
        try:
            auto = logon_entry()
        except ValueError as exc:
            message = str(exc)
        except OSError:
            message = '暂时无法读取 Windows 启动项，请检查当前账户权限。'
        with self.lock:
            return dict(autoStart=auto, autoError=message, restoreDirect=self.enabled,
                        startShared=self.shared, loginShared=self.login_shared,
                        armed=bool(self.host), waiting=self.waiting,
                        error=self.error, readError=self.read_error)
