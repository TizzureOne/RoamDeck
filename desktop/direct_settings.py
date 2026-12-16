"""Configuration shared by the local setup screen and the desktop host."""
import json
import os
import re
import secrets
from pathlib import Path

from windows_runtime import protect


TERMS = 'https://letsencrypt.org/documents/LE-SA-v1.8-July-06-2026.pdf'
PORT = 48673
PROVIDERS = {'dynv6': 'dynv6', 'duckdns': 'Duck DNS'}


class DirectError(ValueError):
    """A safe, actionable message for the desktop. No upstream responses or secrets."""


def read_private(path, default=None):
    try:
        data = path.read_bytes()
    except FileNotFoundError:
        return default
    except OSError:
        raise DirectError('无法读取直连配置。请检查当前账户的访问权限。') from None
    try:
        record = json.loads(protect(data, decrypt=True))
        if not isinstance(record,dict):
            raise ValueError
        return record
    except (OSError, ValueError):
        raise DirectError('无法读取直连配置。请使用保存设置时的 Windows 账户。') from None


def write_private(path, obj):
    path.parent.mkdir(parents=True, exist_ok=True)
    temp = path.with_name(path.name + '.' + secrets.token_hex(8) + '.tmp')
    try:
        data = protect(json.dumps(obj, ensure_ascii=True).encode())
        with temp.open('xb') as f:
            f.write(data)
            f.flush()
            os.fsync(f.fileno())
        os.replace(temp, path)
    finally:
        temp.unlink(missing_ok=True)


def checked_config(provider, domain, token, accepted):
    if not isinstance(provider,str) or provider not in PROVIDERS or not isinstance(domain, str) or not isinstance(token, str):
        raise DirectError('请填写专用域名和令牌。')
    domain, token = domain.lower().strip().rstrip('.'), token.strip()
    if provider == 'duckdns' and '.' not in domain:
        domain += '.duckdns.org'
    if (not re.fullmatch(r'[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)+',domain)
            or len(domain) > 200 or domain.count('.') < 2 or not domain[-1].isalpha()):
        raise DirectError('请填完整的专用域名，不含 https、端口和斜杠。')
    if provider == 'duckdns' and (not domain.endswith('.duckdns.org') or domain.count('.') != 2):
        raise DirectError('请填写名称.duckdns.org。')
    if not re.fullmatch(r'[a-zA-Z0-9_.~+=/-]{12,512}',token):
        raise DirectError('请粘贴完整的域名更新令牌，不要填账号密码。')
    if accepted != TERMS:
        raise DirectError('申请证书前，请阅读并同意 Let’s Encrypt 订户协议。')
    return {'domain':domain, 'provider':provider, 'token':token, 'terms':TERMS}


def read_config(state):
    data = read_private(Path(state)/'direct-settings.bin')
    return checked_config(data.get('provider'),data.get('domain'),data.get('token'),data.get('terms')) if data is not None else None


def configure(state, fields):
    old = read_config(state)
    previous = old and fields.get('provider') == old['provider'] and fields.get('domain') == old['domain']
    value = checked_config(fields.get('provider'),fields.get('domain'),
                           fields.get('token') or (old['token'] if previous else ''),fields.get('terms'))
    write_private(Path(state)/'direct-settings.bin',value)
    return value
