"""Drive real app-server requests from a phone with a local-only Responses fixture."""
import contextlib
import io
import json
from pathlib import Path
import sys
import threading
import time
from unittest.mock import patch

from queue_runtime import Native, SharedReader, Stub, isolated, entered, finish, seen, msg, op
from desktop_smoke import Gateway, Phone, password_record
from phone_question_browser import verify_card
from queue_runtime import fixture_server


class SettingsStub(Stub):
    settings=[]

    def do_POST(self):
        raw=self.rfile.read(int(self.headers.get('Content-Length','0')))
        payload=json.loads(raw)
        self.settings.append((payload.get('model'),(payload.get('reasoning') or {}).get('effort'),
                              payload.get('service_tier')))
        self.rfile=io.BytesIO(raw)
        super().do_POST()


def wait_complete(reader, sid):
    until=time.monotonic()+6
    while time.monotonic()<until:
        rows=reader.turns(sid)['data']
        if rows and rows[0].get('completedAt'):
            return rows
        time.sleep(.05)
    raise AssertionError('synthetic turn did not finish')


def check_running(phone, path):
    model, effort, speed = SettingsStub.settings[-1]
    until = time.monotonic()+5
    while time.monotonic()<until:
        turn = phone.request(path)[1]['turns'][0]
        if turn.get('modelSettings'):
            assert turn['status']=='inProgress'
            assert turn['modelSettings']=={'model':model,'effort':effort,'tier':speed or 'default'}, turn['modelSettings']
            return
        time.sleep(.1)
    raise AssertionError('no model settings for the running turn')


def exercise(mode, package=None):
    shared=mode in ('shared','new-shared')
    entered.clear()
    seen.clear()
    finish.set()
    SettingsStub.settings.clear()
    with isolated(SettingsStub) as (exe, work), (fixture_server(exe) if shared else contextlib.nullcontext()):
        desk,bridge=(SharedReader(exe) if shared else Native(exe)), Native(exe)
        bridge.desktop_shared=lambda: shared
        try:
            (Path.home()/'Documents').mkdir(exist_ok=True)
            cfg={'mode':'password','username':'smoke',**password_record('fixture')}
            with Gateway(0,work,cfg,bridge) as gateway, patch.object(bridge,'open_on_desktop') as opened:
                if mode.startswith('new-'):
                    # Inspect ownership while the first response is still streaming.
                    finish.clear()
                    verify_card(gateway,work,op(),'new-model',package)
                    opened.assert_not_called()
                    assert entered.wait(5)
                    assert len(SettingsStub.settings) == 1
                    model,effort,speed=SettingsStub.settings[0]
                    assert model and model!='gpt-5.4' and effort=='high' and speed=='priority',SettingsStub.settings
                    assert bool(bridge.live) != shared
                    print('PASS',mode,'selected model, high, priority on first request, one turn',flush=True)
                    return
                origin=desk._call('thread/start',{'cwd':str(work),'ephemeral':False})
                assert origin['modelProvider']=='roamtest'
                sid=origin['thread']['id']
                desk._call('turn/start',{'threadId':sid,'input':msg('ROAM-BASE'),'clientUserMessageId':op()})
                assert entered.wait(5)
                wait_complete(desk,sid)
                entered.clear()
                worker=threading.Thread(target=gateway.serve_forever,args=(.03,),daemon=True)
                worker.start()
                try:
                    phone=Phone(gateway.server_port)
                    phone.login('fixture')
                    path='/api/threads/'+sid
                    models=phone.request('/api/models')[1]['models']
                    model=next(m for m in models if m['id']!='gpt-5.4' and 'high' in m['efforts']
                               and any(t['id']=='priority' for t in m['tiers']))
                    assert phone.request(path)[1].get('canStartLive')
                    body={'id':op(),'text':'ROAM-CHANGE',
                          'selection':{'model':model['id'],'effort':'high','tier':'priority'}}
                    if not shared:
                        code,data,_=phone.request(path+'/send',body)
                        assert code==409 and data['notSent'] and '切换到共享后台' in data['error'],(code,data)
                        assert not desk.waiting(sid) and not entered.is_set()
                        desk.close()
                    finish.clear()
                    for _ in range(2):
                        code,data,_=phone.request(path+'/send',body)
                        assert code==200 and data['status']=='accepted',(code,data)
                    assert entered.wait(5)
                    check_running(phone,path)
                    finish.set()
                    rows=wait_complete(desk if shared else bridge,sid)
                    assert len(rows)==2 and not bridge.waiting(sid)
                    assert len(SettingsStub.settings)==2
                    assert SettingsStub.settings[-1]==(model['id'],'high','priority'),SettingsStub.settings
                    if shared:
                        assert not bridge.live
                        body['id']=op()
                        body['selection'].update(tier=None,effort='medium')
                        entered.clear()
                        finish.clear()
                        code,data,_=phone.request(path+'/send',body)
                        assert code==200 and entered.wait(5),(code,data)
                        check_running(phone,path)
                        finish.set()
                        assert len(wait_complete(desk,sid))==3
                        assert SettingsStub.settings[-1]==(model['id'],'medium',None),SettingsStub.settings
                    opened.assert_not_called()
                    print('PASS',mode,'same thread, selected settings at provider, no duplicate or queued copy',flush=True)
                finally:
                    gateway.shutdown()
                    worker.join(2)
        finally:
            finish.set()
            bridge.close()
            desk.close()


if __name__=='__main__':
    package=Path(sys.argv[1]).resolve() if len(sys.argv)>1 else None
    for mode in ('shared','private','new-shared','new-local'):
        exercise(mode,package)
