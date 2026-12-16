"""Delegate individual decisions to an explicitly selected, password-protected local bridge."""

import hashlib
import http.client
import json
import re
from http.cookies import SimpleCookie

from chat import Conflict


class ApprovalOffline(RuntimeError):
    pass


class ApprovalBridge:
    # The old package's loopback listener. Browser requests cannot select a host or port.
    address = ('127.0.0.1', 8788)
    origin = 'http://127.0.0.1:8788'
    methods = {'item/commandExecution/requestApproval', 'item/fileChange/requestApproval',
               'item/permissions/requestApproval'}

    def __init__(self, instance):
        self.instance = instance

    def _http(self, path, body=None, session=None):
        connection = http.client.HTTPConnection(*self.address, timeout=8)
        headers = {'Origin': self.origin, 'Content-Type': 'application/json'}
        if session:
            headers.update({'Cookie': session[0], 'X-CSRF-Token': session[1]})
        try:
            connection.request('POST' if body is not None else 'GET', path,
                               json.dumps(body).encode() if body is not None else None, headers)
            resp = connection.getresponse()
            if not 200 <= resp.status < 300:
                raise ApprovalOffline(f'原桥返回 HTTP {resp.status}，请核对连接和登录')
            data = resp.read(12 * 1024 * 1024 + 1)
            if len(data) > 12 * 1024 * 1024:
                raise ApprovalOffline('原桥返回的会话数据过大')
            return json.loads(data), resp.getheader('Set-Cookie', '')
        except (OSError, http.client.HTTPException, ValueError):
            raise ApprovalOffline('无法确认原桥连接，请核对桌面状态') from None
        finally:
            connection.close()

    def login(self, username, password):
        info, _ = self._http('/api/auth')
        if (info.get('instanceId') != self.instance or info.get('passwordless') is not False
                or not re.fullmatch(r'codex_mobile_session_[a-zA-Z0-9]+', info.get('cookieName', ''))):
            raise ApprovalOffline('原桥身份或密码认证模式与配置不符')
        result, raw = self._http('/api/login', {'username': username, 'password': password})
        cookies = SimpleCookie()
        cookies.load(raw)
        name = info['cookieName']
        if name not in cookies or not isinstance(result.get('csrf'), str):
            raise ApprovalOffline('原桥登录未确认')
        return f'{name}={cookies[name].value}', result['csrf']

    def pending(self, sid, session):
        view, _ = self._http('/api/sessions/' + sid, session=session)
        if view.get('id') != sid or view.get('host', 'local') != 'local' or view.get('connected') is not True:
            raise ApprovalOffline('原桥尚未连接这个桌面会话')
        turns = view.get('turns') or []
        turn_id = turns[-1].get('id') if turns else None
        return [self.describe(req, turn_id) for req in view.get('requests', [])]

    @classmethod
    def describe(cls, request, turn_id):
        method = request.get('method', '')
        params = request.get('params', {})
        choices = []
        if turn_id and request.get('supported') and method in cls.methods:
            allowed = params.get('availableDecisions')
            choices = [d for d in ('accept', 'decline', 'cancel')
                       if (not allowed or d in allowed) and
                       (method != 'item/permissions/requestApproval' or d != 'cancel')]
        elif turn_id and request.get('supported'):
            if method == 'mcpServer/elicitation/request' and params.get('mode', 'form') == 'form':
                choices = ['accept', 'decline', 'cancel']
            elif method in ('item/tool/requestUserInput', 'tool/requestUserInput'):
                choices = ['answer']
            elif method == 'item/plan/requestImplementation':
                choices = ['implement', 'revise']
        record = {'id': request['id'], 'turn': turn_id, 'method': method, 'params': params, 'choices': choices}
        record['fingerprint'] = hashlib.sha256(json.dumps(record, sort_keys=True).encode()).hexdigest()
        return record

    def decide(self, sid, session, receipt, fingerprint, choice, fields=None):
        request = next((r for r in self.pending(sid, session) if r['fingerprint'] == fingerprint), None)
        if not request or choice not in request['choices']:
            raise Conflict('审批已变化或不支持此决定，请刷新')
        fields = fields or {}
        method = request['method']
        if method in self.methods:
            response = {'decision': choice}
        elif method == 'mcpServer/elicitation/request':
            response = {'action': choice}
            if choice == 'accept' and not request['params'].get('computerUse'):
                response['content'] = fields
        elif method == 'item/plan/requestImplementation':
            response = {'action': choice}
            if choice == 'revise':
                if not isinstance(fields.get('text'), str) or not fields['text'].strip():
                    raise ValueError('请填写修改意见')
                response['text'] = fields['text']
        else:
            ids = {q['id'] for q in request['params'].get('questions', [])}
            if set(fields) != ids or not all(isinstance(v, str) and v.strip() for v in fields.values()):
                raise ValueError('请回答所有问题')
            response = {'answers': {key: [value] for key, value in fields.items()}}
        payload = {'requestId': request['id'], 'response': response}
        # The original bridge rechecks the pending request and its allowed decisions at dispatch.
        return receipt(lambda: self._http('/api/sessions/' + sid + '/respond', payload, session))
