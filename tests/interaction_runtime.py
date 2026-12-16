"""Use the installed app-server and a loopback Responses fixture, never a user account."""

import argparse
import json
from pathlib import Path
import subprocess
import threading
import time
from unittest.mock import patch

from queue_runtime import Stub, isolated, msg, op
from desktop_smoke import Gateway, Phone, password_record
from native import Native, SharedReader
from interactions import Inbox


events = []
calls = []
done = threading.Event()


class QuestionStub(Stub):
    def first_call(self):
        return 'request_user_input', {'questions':[{'id':'style','header':'配色','question':'用哪种配色？',
            'options':[{'label':'海蓝','description':'使用蓝色'},{'label':'松绿','description':'使用绿色'}]}]}

    def hold(self, number):
        return False

    def do_POST(self):
        payload = self.rfile.read(int(self.headers.get('Content-Length', '0')))
        if self.path.split('?')[0] not in ['/v1/responses', '/responses']:
            self.send_error(404)
            return
        calls.append(payload)
        self.send_response(200)
        self.send_header('Content-Type', 'text/event-stream')
        self.send_header('Connection', 'close')
        self.end_headers()

        def send(kind, **data):
            self.wfile.write(('event: '+kind+'\ndata: '+json.dumps({'type':kind, **data})+'\n\n').encode())
            self.wfile.flush()

        number = len(calls)
        result = {'id':'fixture_'+str(number), 'object':'response', 'status':'in_progress', 'output':[]}
        send('response.created', response=result)
        if self.hold(number):
            return
        if number == 1:
            name, params = self.first_call()
            item = {'type':'function_call','call_id':'call_rd_sample','id':'fc_1',
                    'name':name,'arguments':json.dumps(params),'status':'completed'}
            send('response.output_item.added', output_index=0, item={**item,'status':'in_progress','arguments':''})
            send('response.function_call_arguments.delta', output_index=0, item_id='fc_1',delta=item['arguments'])
            send('response.function_call_arguments.done', output_index=0, item_id='fc_1',arguments=item['arguments'])
        else:
            item = {'type':'message', 'role':'assistant', 'id':'msg_2', 'status':'completed',
                    'phase':'final_answer', 'content':[{'type':'output_text','text':'FIXTURE-RESUMED','annotations':[]}]}
            send('response.output_item.added', output_index=0, item={**item,'status':'in_progress','content':[]})
            send('response.output_text.delta', output_index=0, content_index=0, item_id=item['id'],delta='FIXTURE-RESUMED')
        send('response.output_item.done', output_index=0, item=item)
        send('response.completed', response={**result,'status':'completed','output':[item]})
        if number > 1:
            done.set()


def exercise(connection,browser=None,package=None):
    calls.clear()
    events.clear()
    done.clear()
    original = Inbox.receive

    def trace(inbox, packet):
        if packet.get('method') in ('serverRequest/resolved','turn/completed') or 'id' in packet:
            events.append(packet.get('method'))
        return original(inbox, packet)

    with isolated(QuestionStub) as (exe, project), patch.object(Inbox, 'receive', trace):
        client = Native(exe)
        daemon = None
        owner = client if connection == 'bridge' else (SharedReader(exe) if connection == 'shared' else Native(exe))
        try:
            if connection == 'shared':
                daemon = subprocess.Popen([exe, 'app-server', '--listen', 'unix://'],
                    stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL,
                    creationflags=subprocess.CREATE_NO_WINDOW)
                deadline = time.monotonic()+6
                while time.monotonic() < deadline and not client.control_socket.exists():
                    time.sleep(.1)
                assert client.control_socket.exists()
            result = owner._call('thread/start', {'cwd':str(project),'approvalPolicy':'never',
                                  'sandbox':'read-only','ephemeral':False})
            assert result['modelProvider'] == 'roamtest', 'refusing any non-fixture provider'
            sid = result['thread']['id']
            turn = owner._call('turn/start', {'threadId':sid,'input':msg('ROAM-QUESTION'),
                  'clientUserMessageId':op(),'collaborationMode':{'mode':'plan','settings':{'model':'gpt-5.4'}}})['turn']['id']
            if client is owner:
                client.owned_turns[sid] = turn
            end = time.monotonic()+8
            while time.monotonic() < end and not done.is_set() and not owner.inbox.cards(sid,turn):
                time.sleep(.05)
            print(connection,'origin',result['thread'].get('originator'),'events',events,'provider calls',len(calls),flush=True)
            assert owner.inbox.cards(sid, turn), 'app-server did not issue a native question'
            key = op()
            cfg = {'mode':'password','username':'smoke',**password_record(key)}
            with Gateway(0, project, cfg, client) as gateway:
                worker = threading.Thread(target=gateway.serve_forever,daemon=True)
                worker.start()
                try:
                    phone = Phone(gateway.server_port)
                    phone.login(key)
                    path = '/api/threads/'+sid
                    status, page, _ = phone.request(path)
                    assert status == 200, status
                    if connection == 'private':
                        assert not page.get('canSteer') and not page.get('actions')
                        assert owner.inbox.cards(sid,turn) and not client.requests(sid,turn)
                        print('PASS private connection never claims control of desktop question',flush=True)
                        return
                    until = time.monotonic()+3
                    while not page.get('actions') and time.monotonic()<until:
                        time.sleep(.1)
                        _, page, _ = phone.request(path)
                    card, = page['actions']
                    assert card['kind'] == 'native' and card['turn'] == turn
                    body = {'fingerprint':card['fingerprint'],'mode':'native','turn':turn,'values':{'style':'松绿'}}
                    if browser:
                        browser(gateway,project,sid,'native',package)
                        assert done.wait(5)
                    code, answer, _ = phone.request(path+'/respond',body)
                    print('reply',code,answer,flush=True)
                    assert code == 200 and answer['status'] in ('resolved','submitted')
                    assert phone.request(path+'/respond',body)[:2] == (code,answer)
                    assert done.wait(8)
                    assert len(calls) == 2 and '松绿' in json.dumps(json.loads(calls[1]),ensure_ascii=False)
                    until = time.monotonic()+5
                    while time.monotonic() < until:
                        status, after, _ = phone.request(path)
                        if status == 200 and after['turns'][0]['status'] == 'completed':
                            break
                        time.sleep(.1)
                    assert not after.get('actions') and after['turns'][0]['id'] == turn
                    assert not owner.inbox.cards(sid, turn)
                    assert any(m['text']=='FIXTURE-RESUMED' for m in after['turns'][0]['messages'])
                    assert not client.waiting(sid)
                    print('PASS original turn resumed once, no queue, no repeated action',events,flush=True)
                finally:
                    gateway.shutdown()
                    worker.join(3)
        finally:
            client.close()
            if owner is not client:
                owner.close()
            if daemon:
                daemon.terminate()
                daemon.wait(timeout=5)


if __name__ == '__main__':
    parser=argparse.ArgumentParser()
    parser.add_argument('package',nargs='?',type=Path)
    parser.add_argument('--browser',action='store_true')
    args=parser.parse_args()
    verify_card=None
    if args.browser:
        from phone_question_browser import verify_card
    for connection in ('bridge', 'private', 'shared'):
        exercise(connection,verify_card,args.package.resolve() if args.package else None)
