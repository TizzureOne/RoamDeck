"""Isolated browser entry for live question tests. Only connect to the test TLS server."""
import json
import os
from pathlib import Path
import socket
import ssl
import subprocess
import threading
from unittest.mock import patch

import mobile
from test_direct import DOMAIN, Devices, DirectGateway, fixture_context


# Resolve Edge's system paths before Codex moves into a separate temporary home.
# Playwright starts a fresh temporary browser profile.
MODULES = Path.home()/'.cache/codex-runtimes/codex-primary-runtime/dependencies/node/node_modules'
PATHS = {k:os.environ[k] for k in ('TEMP','TMP','ProgramFiles(x86)','USERPROFILE','LOCALAPPDATA',
    'APPDATA','HOME','ProgramW6432','CommonProgramFiles','CommonProgramFiles(x86)','HOMEDRIVE',
    'HOMEPATH','ALLUSERSPROFILE','PUBLIC','USERDOMAIN','COMPUTERNAME') if k in os.environ}
PATHS['NODE_PATH'] = os.pathsep.join(filter(None,(os.environ.get('NODE_PATH'),str(MODULES))))


def tap(server, verify, sid, mode, package=None, *, dns_port=None):
    assert server.server_address[0]=='::1'
    with socket.create_connection(('::1',server.server_port),timeout=3) as raw:
        with verify.wrap_socket(raw,server_hostname=DOMAIN) as tls:
            certificate=ssl.DER_cert_to_PEM_cert(tls.getpeercert(binary_form=True))
    server.auth.pair(False)
    fixture={'origin':server.url,'sid':sid,'certificate':certificate,'code':server.auth.code,'mode':mode,'dnsPort':dns_port}
    with patch.object(mobile,'ROOT',package/'bridge' if package else mobile.ROOT):
        subprocess.run(['node',str(Path(__file__).with_suffix('.cjs'))],input=json.dumps(fixture).encode(),
                       env={**os.environ,**PATHS},timeout=18,check=True)
    assert not server.auth.code


def verify_card(gateway, project, sid, mode, package=None):
    ctx,verify=fixture_context(project)
    devices=Devices(project,DOMAIN,gateway.auth)
    if mode in ('cancel','accept'):
        # Only the synthetic browser on this isolated loopback server.
        login=devices.login
        def fixture_login(*args,**kwargs):
            token,session=login(*args,**kwargs)
            assert not devices.can_approve(session)
            devices.command_approval(session['id'],True)
            return token,session
        devices.login=fixture_login
    with DirectGateway(gateway,devices,'::1',DOMAIN,ctx,port=0) as server:
        worker=threading.Thread(target=server.serve_forever,args=(.03,),daemon=True)
        worker.start()
        try:
            tap(server,verify,sid,mode,package)
        finally:
            server.shutdown()
            worker.join(3)
