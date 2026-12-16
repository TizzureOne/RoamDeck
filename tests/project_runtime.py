"""Synthetic project handoff to a second app-server. No real desktop URI is opened."""
import time
import threading
from unittest.mock import patch
from queue_runtime import Native, NotSent, isolated, entered, finish, seen, op, msg
from desktop_smoke import Gateway, Phone, password_record


def background_send():
    """An idle, saved chat is not loaded by the desktop. Only its URI handler is simulated."""
    entered.clear()
    finish.set()
    seen.clear()
    with isolated() as (exe, project):
        seed, desktop, bridge = Native(exe), Native(exe), Native(exe)
        try:
            new = {'cwd':str(project),'ephemeral':False}
            response = seed._call('thread/start',new)
            assert response['modelProvider']=='roamtest'
            sid = response['thread']['id']
            seed._call('turn/start',{'threadId':sid,'input':msg('ROAM-SEED'),'clientUserMessageId':op()})
            assert entered.wait(5)
            until = time.monotonic()+4
            while not seed.turns(sid)['data'][0].get('completedAt'):
                assert time.monotonic()<until
                time.sleep(.05)
            seed.close()
            another = desktop._call('thread/start',new)['thread']['id']
            assert another != sid
            entered.clear()
            finish.clear()
            seen.clear()
            opened = []

            def reopen(uri):
                assert uri == 'codex://threads/'+sid and desktop.waiting(sid)
                opened.append(uri)
                desktop._call('thread/resume',{'threadId':sid,'excludeTurns':True})

            config={'mode':'password','username':'smoke',**password_record('fixture')}
            with patch('native.os.startfile',side_effect=reopen), Gateway(0,project,config,bridge) as gateway:
                worker=threading.Thread(target=gateway.serve_forever,args=(.03,),daemon=True)
                worker.start()
                try:
                    phone=Phone(gateway.server_port)
                    phone.login('fixture')
                    path='/api/threads/'+sid
                    status, view, _ = phone.request(path)
                    assert status==200 and view.get('canStartLive') and not view['queued'],(status,view.get('canStartLive'))
                    body={'id':op(),'text':'ROAM-FOLLOWUP'}
                    status, result, _=phone.request(path+'/send',body)
                    assert status==200 and result['status']=='accepted' and result.get('desktop')=='requested',(status,result)
                    started=entered.wait(1.2)
                    print('idle background chat: accepted, queued=',desktop.waiting(sid),
                          'open requests=',len(opened),'started=',started,flush=True)
                    assert started and not desktop.waiting(sid), 'idle message stranded in queue'
                    assert desktop.turns(sid)['data'][0]['status']=='inProgress'
                    assert phone.request(path+'/send',body)[1]['status']=='accepted'
                    assert len(seen)==len(opened)==1 and not bridge.waiting(sid)
                    assert not bridge.live
                finally:
                    gateway.shutdown()
                    worker.join(2)
        finally:
            finish.set()
            seed.close()
            bridge.close()
            desktop.close()


def exercise():
    entered.clear()
    finish.clear()
    seen.clear()
    with isolated() as (exe, project):
        desktop, phone = Native(exe), Native(exe)
        targets=[]
        try:
            pid=desktop._call('project/create',{'name':'fixture','roots':[{'path':str(project)}],
                                               'idempotencyKey':op()})['project']['id']

            def reopen(sid):
                assert targets==[sid]
                assert not seen, 'bridge started the work'
                assert desktop.waiting(sid)
                data=desktop._call('thread/resume',{'threadId':sid,'excludeTurns':True})
                assert data['modelProvider']=='roamtest'
                assert data['thread']['projectId']==pid
                assert entered.wait(6),'desktop did not start queued item'

            with patch.object(phone,'open_on_desktop',side_effect=reopen):
                try:
                    phone.new_on_desktop(pid,'different',op(),'wrong',targets.append,lambda:None)
                except NotSent:
                    pass
                else:
                    raise AssertionError('project rename ignored')
                phone.new_on_desktop(pid,'fixture',op(),'ROAM-FIRST',targets.append,lambda:None)
            sid,=targets
            assert not phone.waiting(sid)
            assert phone.thread(sid)['projectId']==pid
            turn=desktop.turns(sid)['data'][0]['id']
            assert phone.steer_source(sid,turn) is None
            desktop.owned_turns[sid]=turn
            try:
                desktop.interrupt(sid,op(),lambda:None)
            except NotSent:
                pass
            else:
                raise AssertionError('stale interruption allowed')
            desktop.interrupt(sid,turn,lambda:None)
            until=time.monotonic()+5
            while time.monotonic()<until:
                data=desktop.turns(sid)['data'][0]
                if data['status']=='interrupted':
                    break
                time.sleep(.1)
            assert data['status']=='interrupted' and data['id']==turn
            assert len(seen)==1
            print('PASS project, handoff, same ID, one invocation on the receiving side, stale and live interrupt')
        finally:
            finish.set()
            phone.close()
            desktop.close()


if __name__ == '__main__':
    background_send()
    exercise()
