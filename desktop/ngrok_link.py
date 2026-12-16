"""Private child process. The only destination is the authenticated loopback bridge."""
import asyncio
import json
import os
import re
import sys
import threading
from urllib.parse import urlsplit


UPSTREAM = 'http://127.0.0.1:8791'
LABEL = r'[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?'


def account_settings(domain, email, token):
    if not all(isinstance(s, str) for s in (domain, email, token)):
        raise ValueError('请填写固定域名、Google 邮箱和 ngrok Authtoken')
    host = domain.strip().lower()
    url = urlsplit(host if '://' in host else 'https://' + host)
    if (url.scheme != 'https' or url.path not in ('', '/') or url.query or url.fragment or
            not re.fullmatch(LABEL + r'\.ngrok(?:-free)?\.(?:app|dev)', url.netloc)):
        raise ValueError('请填写 ngrok 分配的单一 HTTPS 域名')
    email = email.strip().lower()
    if len(email) > 254 or not re.fullmatch(r'[a-z0-9_+%-]+(?:\.[a-z0-9_+%-]+)*@' + LABEL + r'(?:\.' + LABEL + r')+', email):
        raise ValueError('请填写唯一允许登录的完整 Google 邮箱')
    if not re.fullmatch(r'[\w.-]{16,256}', token, flags=re.ASCII):
        raise ValueError('请核对 ngrok Authtoken')
    return {'domain': url.netloc, 'email': email, 'token': token}


def traffic_policy(email):
    identity = 'actions.ngrok.oauth.identity.email'
    return {'on_http_request': [
        {'actions': [{'type': 'oauth', 'config': {'provider': 'google'}}]},
        {'expressions': ['!(' + identity + ' in [' + json.dumps(email) + '])'],
         'actions': [{'type': 'deny', 'config': {'status_code': 403}}]},
    ]}


async def connect(config, sdk, report):
    settings = account_settings(**config)
    ready = False
    def heartbeat(*_):
        if ready:
            report('online')
    session = await (sdk.SessionBuilder().authtoken(settings['token'])
                     .handle_disconnection(lambda *_: report('reconnecting'))
                     .handle_heartbeat(heartbeat).connect())
    listener = None
    try:
        builder = session.http_endpoint().scheme('HTTPS').domain(settings['domain'])
        builder = builder.traffic_policy(json.dumps(traffic_policy(settings['email'])))
        listener = await builder.listen_and_forward(UPSTREAM)
        if listener.url() != 'https://' + settings['domain']:
            raise ValueError('入口域名不符')
        ready = True
        report('online')
        # A live session heartbeat alone does not mean this forwarder is still running.
        await listener.join()
        raise ConnectionError('转发已结束')
    finally:
        ready = False
        try:
            if listener is not None:
                await listener.close()
        finally:
            await session.close()


if __name__ == '__main__':
    import ngrok
    config = json.loads(sys.stdin.buffer.readline(8192))
    def parent_watch():
        sys.stdin.buffer.read()
        os._exit(0)
    threading.Thread(target=parent_watch, daemon=True).start()
    try:
        asyncio.run(connect(config, ngrok, lambda state: print(state, flush=True)))
    except Exception:
        print('failed', flush=True)
        sys.exit(1)
