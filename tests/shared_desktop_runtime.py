"""Local-only interoperability checks, with disposable profiles and a fixture model."""
import argparse
import asyncio
import contextlib
import json
import os
from pathlib import Path
import subprocess
import time

from queue_runtime import (Native, SharedReader, Stub, desktop_paths, entered, finish, isolated,
                           msg, op, seen)
from interaction_runtime import QuestionStub, calls, done, Gateway, password_record
from interactions import ASYNC, desktop_cards, desktop_reply
from phone_question_browser import verify_card
from queue_runtime import fixture_server
from shared_desktop import DesktopPipe, NO_IO, desktop_command, stop
from desktop_switch import check_shared_tasks
from native import NotSent


class Approval(QuestionStub):
    def first_call(self):
        return 'exec_command', {'cmd':'Write-Output ROAM-FIXTURE','sandbox_permissions':'require_escalated',
                                'justification':'Test one harmless output in the temporary fixture?'}


class AsyncQuestion(QuestionStub):
    def first_call(self):
        return ASYNC, {'questions':[{'title':'用哪种配色？','options':['海蓝','松绿']},
                                    {'title':'选哪种材质？','options':['棉','麻']}]}

    def hold(self, number):
        if number == 2:
            entered.set()
            finish.wait(22)
            return True
        return False


class FixtureOwner(SharedReader):
    def _connect(self):
        if self.process is not None:
            return super()._connect()
        super()._connect()
        receive = self.inbox.receive

        def consume(packet):
            # The private fixture defines a notification-only dynamic tool.
            if (packet.get('method') == 'item/tool/call' and packet['params'].get('tool') == ASYNC
                    and packet['params'].get('callId') == 'call_rd_sample'):
                self._write({'id':packet['id'],'result':{'contentItems':[{'type':'inputText','text':'fixture'}]}})
                return
            receive(packet)
        self.inbox.receive = consume


def until(check):
    deadline = time.monotonic()+8
    while time.monotonic() < deadline:
        if check():
            return
        time.sleep(.08)
    raise AssertionError('fixture condition was not met')


def actions(mode, package=None):
    calls.clear()
    seen.clear()
    for event in (done,entered,finish):
        event.clear()
    stub = {'async':AsyncQuestion,'shared-steer':Stub,'shared-stop':Stub,'native':QuestionStub}.get(mode, Approval)
    with isolated(stub) as (exe, project), fixture_server(exe):
        owner = FixtureOwner(exe)
        phone = Native(exe)
        try:
            options = {'cwd':str(project),'sandbox':'read-only','ephemeral':False,
                       'approvalPolicy':'on-request','approvalsReviewer':'user'}
            if mode == 'async':
                options['dynamicTools'] = [{'type':'function','name':ASYNC,'description':'Fixture notification',
                                            'inputSchema':{'type':'object','properties':{'questions':{'type':'array'}}}}]
            start = owner._call('thread/start', options)
            assert start['modelProvider'] == 'roamtest'
            sid = start['thread']['id']
            params = {'threadId':sid,'input':msg('ROAM-INITIAL'),'clientUserMessageId':op()}
            if mode == 'native':
                params['collaborationMode']={'mode':'plan','settings':{'model':'gpt-5.4'}}
            turn = owner._call('turn/start', params)['turn']['id']
            if mode in ('async','shared-steer','shared-stop'):
                assert entered.wait(7)
            else:
                until(lambda:owner.inbox.cards(sid,turn,approvals=True))
            assert phone.steer_source(sid,turn) == 'shared'
            assert not phone.steer_source(sid,op())
            if mode == 'shared-stop':
                try:
                    check_shared_tasks(exe)
                except NotSent as exc:
                    assert '进行中的任务' in str(exc), str(exc)
                else:
                    raise AssertionError('A shared update accepted a running turn')
            if mode == 'async':
                until(lambda:desktop_cards(Path(os.environ['CODEX_HOME']),phone.thread(sid),turn))
            if stub is Approval:
                phone.join_requests(sid,turn,approvals=False)
                assert not phone.requests(sid,turn,approvals=True)
            cfg = {'mode':'password','username':'fixture',**password_record(op())}
            with Gateway(0, project, cfg, phone) as bridge:
                verify_card(bridge,project,sid,mode,package)
            assert not phone.waiting(sid)
            if mode == 'shared-steer':
                finish.set()
            until(lambda:owner.turns(sid)['data'][0]['status'] != 'inProgress')
            latest = owner.turns(sid)['data'][0]
            assert latest['id'] == turn
            assert latest['status'] == ('interrupted' if mode in ('cancel','shared-stop') else 'completed'), latest['status']
            assert not owner.inbox.cards(sid,turn,approvals=True)
            messages=[i['content'][0]['text'] for i in latest['items'] if i['type']=='userMessage']
            if mode == 'shared-steer':
                assert messages == ['ROAM-INITIAL','ROAM-STEER','ROAM-QUEUE'], messages
            elif mode == 'shared-stop':
                assert messages == ['ROAM-INITIAL'], messages
                check_shared_tasks(exe)
            elif mode == 'async':
                assert desktop_reply(messages[-1]) == [('call_rd_sample','0','用哪种配色？','松绿'),
                                                       ('call_rd_sample','1','选哪种材质？','丝绸')]
                assert not desktop_cards(Path(os.environ['CODEX_HOME']),phone.thread(sid),turn)
            elif mode == 'cancel':
                assert len(calls)==1
            else:
                outputs=[str(item['output']) for item in json.loads(calls[1])['input'] if 'output' in item]
                assert any(('松绿' if mode=='native' else 'ROAM-FIXTURE') in out for out in outputs)
            print('PASS original turn, no queued copy',mode,flush=True)
        finally:
            finish.set()
            owner.close()
            phone.close()


async def official_client():
    """Start a separate, signed-out Windows client. Never touch the current desktop session."""
    desktop, cli = desktop_paths()
    local = os.environ.get("LOCALAPPDATA")
    system = {k:v for k,v in os.environ.items() if k.upper() in (
        'HOMEDRIVE','PROGRAMW6432','PROGRAMFILES(X86)','COMMONPROGRAMFILES','COMMONPROGRAMFILES(X86)',
        'COMPUTERNAME','ALLUSERSPROFILE','OS','WINDIR','PUBLIC','USERDOMAIN','PROCESSOR_IDENTIFIER')}
    with isolated() as (exe, project), fixture_server(exe) as server, contextlib.closing(DesktopPipe(desktop,cli)) as pipe:
        root = project.parent
        profile = root/'AppData/Roaming/Codex/web/Codex'
        for group in ('Roaming','Local','LocalLow'):
            (root/'AppData'/group).mkdir(parents=True)
        env = {**os.environ, **system}
        env.update(HOMEPATH=str(root)[2:], APPDATA=str(root/'AppData/Roaming'),
                   LOCALAPPDATA=str(root/'AppData/Local'), CODEX_ELECTRON_START_IN_BACKGROUND='1')
        profile.mkdir(parents=True)
        # Use the registered alias, but only disposable directories for storage.
        # Deliberately use different data paths in the two environments below:
        # a shared test-only override would mask a missing production flag.
        os.environ.update(APPDATA=env['APPDATA'], LOCALAPPDATA=local)
        command = desktop_command(desktop)
        assert command[1:] == ['--user-data-dir='+str(profile)]
        entry = command[0]
        env.update(CODEX_ELECTRON_USER_DATA_PATH=str(project/'first'),
                   CODEX_APP_SERVER_WS_URL=pipe.url)

        startup = subprocess.STARTUPINFO()
        startup.dwFlags |= subprocess.STARTF_USESHOWWINDOW
        startup.wShowWindow = subprocess.SW_HIDE
        app = subprocess.Popen([*command,'--disable-background-networking',
                                '--proxy-server=http://127.0.0.1:1','--no-first-run'],
                               env=env,cwd=desktop.parent,startupinfo=startup,**NO_IO)
        relay = asyncio.create_task(pipe.serve())
        reader = SharedReader(exe)
        try:
            await asyncio.wait_for(pipe.connected.wait(),timeout=25)
            threads = await asyncio.to_thread(reader._call,'thread/loaded/list',{})
            assert 'data' in threads
            await asyncio.sleep(2)
            assert pipe.connected.is_set() and app.poll() is None and server.poll() is None
            assert any(profile.iterdir())
            # Replay the Windows notification activation shape using a fake tag
            # and an independent launcher with the standard, isolated Owl profile.
            ordinary = dict(env, CODEX_ELECTRON_USER_DATA_PATH=str(project/'second'))
            del ordinary['CODEX_APP_SERVER_WS_URL']
            assert 'CODEX_APP_SERVER_WS_URL' not in ordinary
            activation = subprocess.Popen([entry,'type=click&tag=00000000000000000000',
                '--user-data-dir='+str(profile),'--disable-background-networking',
                '--proxy-server=http://127.0.0.1:1','--no-first-run'], env=ordinary,
                cwd=desktop.parent,startupinfo=startup,**NO_IO)
            try:
                result = await asyncio.to_thread(activation.wait,timeout=12)
                assert result == 0, result
                assert pipe.connected.is_set() and app.poll() is None
                assert 'data' in await asyncio.to_thread(reader._call,'thread/loaded/list',{})
                print('PASS notification activation exited, original shared desktop still connected',flush=True)
            finally:
                stop(activation)
            print('PASS official Windows Desktop',entry.name,'on isolated profile, WebSocket upgrade and server data, '
                  'second client simultaneous RPC, no TCP app-server',flush=True)
        finally:
            reader.close()
            stop(app)
            relay.cancel()
            await asyncio.gather(relay,return_exceptions=True)
            await asyncio.sleep(.6)


if __name__ == '__main__':
    parser = argparse.ArgumentParser()
    parser.add_argument('--official',action='store_true')
    parser.add_argument('--package',type=Path)
    parser.add_argument('modes',nargs='*')
    args = parser.parse_args()
    if args.official:
        asyncio.run(official_client())
    for mode in args.modes or ([] if args.official else ['shared-steer','shared-stop','native','async','cancel','accept']):
        print('Checking',mode,flush=True)
        actions(mode,args.package.resolve() if args.package else None)
