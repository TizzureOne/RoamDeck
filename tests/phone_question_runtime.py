"""Independent Codex owner + one-shot helper + real HTTPS on IPv6 loopback."""
import argparse
import http.client
import json
import os
from pathlib import Path
import socket
import subprocess
import sys
import threading
import time
from unittest.mock import Mock

from queue_runtime import Native, isolated, entered, finish, msg, op, root
from test_direct import DOMAIN, Devices, DirectGateway, fixture_context
from direct_settings import configure, TERMS
from desktop_smoke import Gateway, password_record
from phone_question_browser import tap, verify_card


def desktop_card(package=None):
    # A local, synthetic response_item in exactly the saved desktop format.
    with isolated() as (_, project):
        home=Path(os.environ['CODEX_HOME'])
        sid,turn=op(),op()
        log=home/'sessions'/('rollout-'+sid+'.jsonl')
        log.parent.mkdir(exist_ok=True)
        args={'questions':[{'title':'选哪种颜色？','options':['海蓝','松绿']},{'title':'补充说明'}]}
        records=[{'type':'event_msg','payload':{'type':'task_started','turn_id':turn}},
                 {'type':'response_item','payload':{'type':'function_call','name':'request_user_input_async',
                  'call_id':'only-a-fixture','arguments':json.dumps(args),'status':'completed'}}]
        log.write_text(''.join(json.dumps(r,separators=(',',':'))+'\n' for r in records),encoding='utf8')
        row={'id':sid,'name':'测试配色','path':str(log),'updatedAt':int(time.time())}
        reader=Native('unused')
        reader.picker=lambda cursor:([row],None)
        reader.thread=lambda ident:row
        reader.turns=lambda ident,cursor=None:{'data':[{'id':turn,'status':'inProgress','items':[]}]}
        reader.queue_view=lambda ident:{'queued':False}
        reader.steer_source=lambda *a:None
        reader.waiting_flags=lambda *a:[]
        reader.model_options=lambda:[]
        reader.quota=lambda:{'limits':[]}
        reader.enqueue=Mock()
        config={'mode':'password','username':'fixture',**password_record(op())}
        try:
            with Gateway(0,project,config,reader) as gateway:
                gateway.codex_home=home
                verify_card(gateway,project,sid,'desktop',package)
                reader.enqueue.assert_called_once()
                args=reader.enqueue.call_args.args
                assert args[0]==sid and args[2]=='选哪种颜色？\n我的回答是 松绿\n\n补充说明\n我的回答是 无'
        finally:
            reader.close()


def exercise(package=None, browser=False):
    entered.clear()
    finish.clear()
    with isolated() as (exe, project):
        owner,reader=Native(exe),Native(exe)
        state=Path(os.environ['LOCALAPPDATA'])/'NekoCodexMobile'
        configure(state,dict(provider='dynv6',domain='phone.example.test',token='fake-test-token',terms=TERMS))
        ctx,verify=fixture_context(state)
        config={'mode':'password','username':'fixture',**password_record(op())}
        process=None
        try:
            result=owner._call('thread/start',{'cwd':str(project),'approvalPolicy':'never',
                              'sandbox':'read-only','ephemeral':False})
            assert result['modelProvider']=='roamtest'
            sid=result['thread']['id']
            turn=owner._call('turn/start',{'threadId':sid,'input':msg('ROAM-TEST'),'clientUserMessageId':op()})['turn']['id']
            assert entered.wait(6)
            with Gateway(0,state,config,reader) as bridge:
                devices=Devices(state,DOMAIN,bridge.auth)
                with DirectGateway(bridge,devices,'::1',DOMAIN,ctx,port=0) as server:
                    worker=threading.Thread(target=server.serve_forever,args=(.03,),daemon=True)
                    worker.start()
                    try:
                        headers={'Host':f'{DOMAIN}:{server.server_port}','Origin':server.url,'Content-Type':'application/json'}
                        def call(path,data=None):
                            with socket.create_connection(('::1',server.server_port),timeout=5) as raw:
                                with verify.wrap_socket(raw,server_hostname=DOMAIN) as tls:
                                    conn=http.client.HTTPConnection(DOMAIN)
                                    conn.sock=tls
                                    conn.request('POST' if data else 'GET',path,json.dumps(data) if data else None,headers)
                                    r=conn.getresponse()
                                    obj=json.loads(r.read())
                                    assert r.status==200,(r.status,obj.get('error'))
                                    if r.headers.get('Set-Cookie'):
                                        headers.update({'Cookie':r.headers['Set-Cookie'].split(';')[0],
                                                        'X-CSRF-Token':obj['csrf']})
                                    return obj
                        devices.pair(False)
                        call('/api/login',{'username':'direct','password':devices.code,'remember':True})
                        script=package/'bridge/phone_question.py' if package else root/'desktop/phone_question.py'
                        python=str(package/'runtime/python.exe') if package else sys.executable
                        assert Path(python).is_file() and script.is_file(), (python,str(script))
                        process=subprocess.Popen([python,'-I','-B','-X','utf8',str(script)],env={**os.environ,'CODEX_THREAD_ID':sid},
                            cwd=package or root,stdin=subprocess.PIPE, stdout=subprocess.PIPE,stderr=subprocess.PIPE,
                            creationflags=subprocess.CREATE_NO_WINDOW)
                        payload={'questions':[{'title':'走哪条路？','options':['山路','湖边'],'multiple':True},{'title':'几点出发？'}]}
                        process.stdin.write(json.dumps(payload).encode())
                        process.stdin.close()
                        path='/api/threads/'+sid
                        until=time.monotonic()+9
                        while time.monotonic()<until:
                            page=call(path)
                            if page.get('actions'):
                                break
                            assert process.poll() is None,('unexpected return',process.stdout.read()[:200],process.stderr.read()[:300])
                            time.sleep(.15)
                        assert not page.get('canSteer')
                        card,=page['actions']
                        assert card['kind']=='phone' and card['turn']==turn
                        assert call('/api/threads')['threads'][0]['attention']=='question'
                        record,=(state/'phone-questions').glob('*.ask')
                        assert '走哪条路'.encode() not in record.read_bytes()
                        body={'turn':turn,'fingerprint':card['fingerprint'],'mode':'phone','values':{'0':['山路','湖边'],'1':'九点'}}
                        if browser:
                            tap(server,verify,sid,'phone',package)
                        for _ in range(2):
                            assert call(path+'/respond',body)=={'status':'resolved'}
                        process.wait(timeout=4)
                        received=json.loads(process.stdout.read())
                        assert received=={'status':'answered','answers':[{'question':'走哪条路？','answer':['山路','湖边']},
                                                   {'question':'几点出发？','answer':'九点'}]}
                        assert not call(path).get('actions')
                        assert not reader.waiting(sid)
                        assert not list((state/'phone-questions').iterdir())
                        print('PASS independent owner, verified HTTPS, encrypted prompt, one answer in original helper, no queue or leftover files')
                    finally:
                        server.shutdown()
                        worker.join(2)
        finally:
            finish.set()
            if process:
                if process.poll() is None:
                    process.terminate()
                process.wait(timeout=5)
                process.stdout.close()
                process.stderr.close()
            reader.close()
            owner.close()


if __name__=='__main__':
    parser=argparse.ArgumentParser()
    parser.add_argument('package',nargs='?',type=Path)
    parser.add_argument('--browser',action='store_true')
    args=parser.parse_args()
    package=args.package.resolve() if args.package else None
    if args.browser:
        desktop_card(package)
    exercise(package,args.browser)
