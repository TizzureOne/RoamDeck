"""Two Codex processes, one synthetic workspace, no real model or account."""
import contextlib, http.server, json, os, tempfile, threading, sys, time, subprocess, uuid
from pathlib import Path
root = Path(__file__).resolve().parents[1]
sys.path[:0] = [str(root),str(root/'desktop')]
from windows_runtime import desktop_paths
from native import Native, NotSent, SharedReader

def msg(text):
    return [{'type':'text','text':text,'text_elements':[]}]

def op():return str(uuid.uuid4())

entered, finish = threading.Event(),threading.Event()
seen = []
class Stub(http.server.BaseHTTPRequestHandler):
    def log_message(self,*a):pass
    def do_GET(self):
        self.send_error(404)
    def do_POST(self):
        payload=self.rfile.read(int(self.headers.get('Content-Length','0')))
        if self.path.split('?')[0] not in ['/v1/responses','/responses']:
            self.send_error(404)
            return
        seen.append(payload.count(b'ROAM-'))
        self.send_response(200)
        self.send_header('Content-Type','text/event-stream')
        self.send_header('Cache-Control','no-cache')
        self.send_header('Connection','close')
        self.end_headers()
        def send(kind,**data):
            try:
                write(kind,**data)
            except OSError:
                pass  # A steer cancels the previous model stream.
        def write(kind,**data):
            self.wfile.write(('event: '+kind+'\ndata: '+json.dumps({'type':kind,**data})+'\n\n').encode())
            self.wfile.flush()
        number=len(seen)
        result={'id':'num_'+str(number),'object':'response','status':'in_progress','output':[]}
        send('response.created',response=result)
        entered.set()
        finish.wait(20)
        item={'type':'message','role':'assistant','id':'msg_'+str(number),'status':'completed','phase':'final_answer','content':[{'type':'output_text','text':'STUB-OK','annotations':[]}]}
        send('response.output_item.added',output_index=0,item={**item, 'status':'in_progress','content':[]})
        send('response.output_text.delta',output_index=0,content_index=0,item_id=item['id'],delta='STUB-OK')
        send('response.output_item.done',output_index=0,item=item)
        send('response.completed',response={**result,'status':'completed','output':[item]})

@contextlib.contextmanager
def isolated(handler=Stub):
    orig=dict(os.environ)
    exe=desktop_paths()[1]
    with tempfile.TemporaryDirectory(prefix='rdq-',ignore_cleanup_errors=True) as tmp:
        project=Path(tmp)/'demo'
        home=Path(tmp)/'isolated'
        project.mkdir();home.mkdir()
        with http.server.ThreadingHTTPServer(('127.0.0.1',0),handler) as fake:
            th=threading.Thread(target=fake.serve_forever,daemon=True)
            th.start()
            (home/'config.toml').write_text(f'''model_provider = "roamtest"
model = "gpt-5.4"
approval_policy = "never"
sandbox_mode = "read-only"
[model_providers.roamtest]
name = "Local fixture"
base_url = "http://127.0.0.1:{fake.server_port}/v1"
wire_api = "responses"
requires_openai_auth = false
supports_websockets = false
stream_max_retries = 0
request_max_retries = 0
[analytics]
enabled = false
''',encoding='utf8')
            os.environ.clear()
            os.environ.update({k:v for k,v in orig.items() if k.upper() in ('WINDIR','SYSTEMROOT','PATH','COMSPEC','PATHEXT','SYSTEMDRIVE','PROCESSOR_ARCHITECTURE','PROGRAMFILES','PROGRAMDATA','NUMBER_OF_PROCESSORS','USERNAME')})
            os.environ.update(CODEX_HOME=str(home),USERPROFILE=tmp,HOME=tmp,APPDATA=tmp,LOCALAPPDATA=tmp,TEMP=str(project),TMP=str(project),NO_PROXY='127.0.0.1,localhost',HTTP_PROXY='http://127.0.0.1:1',HTTPS_PROXY='http://127.0.0.1:1')
            try:yield exe,project
            finally:
                finish.set()
                fake.shutdown();th.join(timeout=2)
                os.environ.clear();os.environ.update(orig)


@contextlib.contextmanager
def fixture_server(cli):
    """No Windows setup in the disposable, signed-out model fixture."""
    home = Path(os.environ['CODEX_HOME'])
    assert home.name == 'isolated' and home.parent.name.startswith('rdq-')
    path = home/'app-server-control/app-server-control.sock'
    with subprocess.Popen([cli,'app-server','--listen','unix://'], stdin=subprocess.DEVNULL,
                          stdout=subprocess.DEVNULL,stderr=subprocess.DEVNULL,
                          creationflags=subprocess.CREATE_NO_WINDOW) as server:
        try:
            deadline = time.monotonic()+10
            while not path.exists():
                assert server.poll() is None and time.monotonic()<deadline
                time.sleep(.05)
            yield server
        finally:
            if server.poll() is None:
                server.terminate()


def exercise(shared):
    """The simulated desktop owns the turn, the phone always has its own stdio reader."""
    finish.clear()
    entered.clear()
    seen.clear()
    with isolated() as (exe, project):
        daemon = None
        owner = SharedReader(exe) if shared else Native(exe)
        phone = Native(exe,desktop_shared=lambda:shared)
        try:
            if shared:
                daemon = subprocess.Popen([exe,'app-server','--listen','unix://'],
                    stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL,
                    creationflags=subprocess.CREATE_NO_WINDOW)
                until = time.monotonic()+5
                while not phone.control_socket.exists() and time.monotonic()<until:
                    time.sleep(.1)
                assert phone.control_socket.exists()
            result = owner._call('thread/start', {'cwd':str(project),'approvalPolicy':'never',
                                                   'sandbox':'read-only','ephemeral':False})
            if result['modelProvider'] != 'roamtest':
                raise RuntimeError('Refusing to use a non-fixture provider')
            tid = result['thread']['id']
            thread = {'threadId':tid}
            turn = owner._call('turn/start',{**thread,'input':msg('ROAM-INITIAL'),
                                            'clientUserMessageId':op()})['turn']['id']
            assert entered.wait(7), 'local provider was not reached'
            assert phone.steer_source(tid, turn) == ('shared' if shared else None)
            assert not phone.steer_source(tid, op())
            for name in ('FIRST','SECOND','REMOVE'):
                phone.enqueue(tid,op(),'ROAM-'+name)
            view = phone.queue_view(tid)
            one,two,three = view['queueItems']
            def ref(item):
                return (item['id'],item['client'],item['revision'])
            phone.change_queue(tid,'up',*ref(two),order=view['queueOrder'])
            phone.change_queue(tid,'edit',*ref(one),text='ROAM-EDITED')
            phone.change_queue(tid,'delete',*ref(three))
            try:
                phone.change_queue(tid,'delete',*ref(one))
            except NotSent:
                pass
            else:
                raise AssertionError('stale queue edit deleted')
            def desktop_queue():
                return [r['input'][0]['text'] for r in owner._call('thread/queue/list',thread)['data']]
            assert desktop_queue()==['ROAM-SECOND','ROAM-EDITED']
            if shared:
                phone.steer(tid,turn,op(),msg('ROAM-GUIDANCE'))
                assert phone.guide_queued(tid,turn,*ref(two)) is None
                assert desktop_queue()==['ROAM-EDITED']
            else:
                try:
                    phone.guide_queued(tid,turn,*ref(two))
                except NotSent:
                    pass
                else:
                    raise AssertionError('private turn allowed cross-process steering')
                assert desktop_queue()==['ROAM-SECOND','ROAM-EDITED']
            finish.set()
            until = time.monotonic()+10
            while time.monotonic()<until:
                # The queue can be empty before the last turn has materialized.
                turns = owner.turns(tid)['data']
                if (len(turns)==(2 if shared else 3) and not desktop_queue()
                        and all(row.get('completedAt') and row['status']=='completed' for row in turns)):
                    break
                time.sleep(.1)
            else:
                raise AssertionError('last queued turn did not finish')
            messages = [[x['content'][0]['text'] for x in r['items'] if x['type']=='userMessage']
                        for r in reversed(turns)]
            print('shared' if shared else 'private',messages,flush=True)
            if shared:
                assert messages==[['ROAM-INITIAL','ROAM-GUIDANCE','ROAM-SECOND'],['ROAM-EDITED']]
            else:
                assert messages==[['ROAM-INITIAL'],['ROAM-SECOND'],['ROAM-EDITED']]
            assert not desktop_queue()
            if shared:
                # An idle desktop has no queue consumer in the phone's stdio
                # reader. The shared receiver should start exactly one turn.
                from phone_files import save_upload, with_uploads
                folder = project/'phone-files'
                png = (root/'web/icon.png').read_bytes()
                photos = [save_upload(folder,'demo',f'{i}.png',png) for i in range(3)]
                phone.enqueue(tid,op(),with_uploads(folder,'demo',photos,'ROAM-PHOTOS'))
                until = time.monotonic()+8
                while time.monotonic()<until:
                    latest = owner.turns(tid)['data']
                    if len(latest)==3 and latest[0]['status']=='completed':
                        break
                    time.sleep(.1)
                assert len(latest)==3 and latest[0]['status']=='completed' and not desktop_queue()
                prompt, = [x['content'] for x in latest[0]['items'] if x['type']=='userMessage']
                assert prompt[0]['text']=='ROAM-PHOTOS' and [i['type'] for i in prompt[1:]]==['image']*3
                print('PASS shared idle desktop consumed three screenshots once')
        finally:
            finish.set()
            phone.close()
            owner.close()
            if daemon:
                if daemon.poll() is None:
                    daemon.terminate()
                daemon.wait(timeout=5)


def live_followup():
    """A normal queued follow-up stays steerable on the same phone connection."""
    class HoldFollowup(Stub):
        def do_POST(self):
            if len(seen)==1:
                finish.clear()
            super().do_POST()

    entered.clear()
    finish.clear()
    seen.clear()
    with isolated(HoldFollowup) as (exe,project):
        phone = Native(exe)
        Path.home().joinpath('Documents').mkdir(exist_ok=True)
        created = []
        try:
            phone.new_on_desktop(None,None,op(),'ROAM-FIRST',created.append,lambda:None,live=True)
            tid, = created
            assert entered.wait(6)
            initial = phone.turns(tid)['data'][0]['id']
            phone.enqueue(tid,op(),'ROAM-SECOND')
            entered.clear()
            finish.set()
            until = time.monotonic()+8
            while time.monotonic()<until:
                latest = phone.turns(tid)['data'][0]
                if latest['id']!=initial and latest['status']=='inProgress':
                    break
                time.sleep(.03)
            assert latest['id']!=initial and entered.wait(3)
            assert phone.steer_source(tid,latest['id'])=='bridge'
            phone.steer(tid,latest['id'],op(),msg('ROAM-GUIDANCE'))
            finish.set()
            until = time.monotonic()+8
            while time.monotonic()<until:
                turns = phone.turns(tid)['data']
                if tid not in phone.live:
                    break
                time.sleep(.05)
            assert tid not in phone.live
            assert [r['status'] for r in turns]==['completed','completed']
            assert [x['content'][0]['text'] for x in turns[0]['items'] if x['type']=='userMessage']==[
                'ROAM-SECOND','ROAM-GUIDANCE']
            print('PASS live follow-up remains controllable through queue transition')
        finally:
            finish.set()
            phone.close()


if __name__ == '__main__':
    exercise(False)
    exercise(True)
    live_followup()
