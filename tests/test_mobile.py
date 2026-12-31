import base64
import concurrent.futures
import http.client
import json
import os
import stat
import tempfile
import threading
import unittest
import uuid
from contextlib import closing
from pathlib import Path
from unittest.mock import Mock, patch

from desktop_smoke import Gateway, Phone, password_record
from mobile import edit_sent, edited_input, load_auth, thread_title
from native import Native, NativeError, NotSent, RpcRejected, skill_options, queue_entry
from interactions import Inbox
from approvals import ApprovalBridge, ApprovalOffline
from chat import Conflict, Receipts, attachment, page_view


SID = str(uuid.uuid4())
TURN = str(uuid.uuid4())


class AnnotationTests(unittest.TestCase):
    def annotated(self, rows, request):
        return ('# Response annotations:\r\nInstructions\r\n<response-annotations>\r\n'
                +json.dumps(rows)+'\r\n</response-annotations>\r\n\r\n## My request:\r\n'+request)

    def messages(self,prompt,reply='',read_only=False):
        items=[{'id':'a','type':'userMessage','content':[{'type':'text','text':prompt}]},
               {'id':'b','type':'agentMessage','text':reply}]
        source={'data':[{'id':'t','status':'completed','items':items}]}
        messages=page_view(source,read_only=read_only)['turns'][0]['messages']
        self.assertEqual(items[0]['content'][0]['text'],prompt)
        return messages

    def test_notes_keep_order_hide_metadata_and_do_not_create_attachment_links(self):
        raw=self.annotated([{'text':'[选中](C:/private.txt)','annotation':'保留这句',
                             'id':'sample-id','source':{'messageId':'hidden-id'}},
                            {'text':'第二条'}],'能跳过吗？')
        for mode in (True,False):
            user,reply=self.messages(raw,'可以。:codex-annotation{index="1" id="sample-id"}',mode)
            self.assertEqual(user['text'],'能跳过吗？')
            self.assertEqual(user['files'],[])
            self.assertEqual(user['annotations'],[{'quote':'[选中](C:/private.txt)','comment':'保留这句'},
                                                  {'quote':'第二条','comment':''}])
            self.assertNotIn('hidden-id',json.dumps(user))
            self.assertEqual(reply['text'],'可以。')
        self.assertEqual(thread_title({'preview':raw}),'能跳过吗？')

    def test_only_valid_envelopes_and_reply_references_are_processed(self):
        ref=':codex-annotation{index="2"}'
        raw=self.annotated([{'text':'引用','annotation':'原样保留'}],'')
        self.assertEqual(self.messages(raw)[0]['annotations'][0]['comment'],'原样保留')
        self.assertEqual(thread_title({'preview':raw}),'原样保留')
        for bad in (raw[:90],self.annotated([None],'test'),self.annotated([],ref),ref):
            self.assertEqual(self.messages(bad)[0]['text'],bad)
        example='`'+ref+'`\n~~~\n'+ref+'\n~~~\n'
        self.assertEqual(self.messages('test',example+'完成'+ref)[1]['text'],example+'完成')


class SentMessageTests(unittest.TestCase):
    def test_only_the_original_turn_opener_can_authorize_an_edit(self):
        first = {'id':'a','type':'userMessage','content':[{'type':'text','text':'请求'}]}
        source = {'data':[{'id':TURN,'status':'completed','items':[first,dict(first,id='steer')]}]}
        def view(key, read_only=False):
            return page_view(source,edit_key=key,read_only=read_only)['turns'][0]['messages']
        initial, later = view(b'key')
        self.assertNotIn('editToken',later)
        self.assertNotIn('editToken',view(b'key',True)[0])
        self.assertNotEqual(initial['editToken'],view(b'other')[0]['editToken'])
        first['content'][0]['text']='已改变'
        self.assertNotEqual(initial['editToken'],view(b'key')[0]['editToken'])

    def test_keeps_the_document_envelope_and_image_but_replaces_user_text(self):
        prefix = '# Files mentioned by the user:\n\n## 例.txt: C:/例.txt\n\n## My request:\n'
        image = {'type':'image','url':'data:image/png;base64,AAEC'}
        raw = {'type':'text','text':prefix+'原请求'}
        changed = edited_input({'content':[image,raw]},'新请求')
        self.assertEqual(changed[1]['text'],prefix+'新请求')
        self.assertEqual(changed[0],image)
        self.assertEqual(raw['text'],prefix+'原请求')

    @patch('mobile.work_status',return_value={})
    def test_no_replay_when_restart_fails_or_reply_is_lost_after_revert(self, status):
        with tempfile.TemporaryDirectory() as folder:
            app = Mock(receipts=Receipts(Path(folder)))
            native = app.native
            native.lock, native.live = threading.RLock(), {}
            native.waiting.return_value = native.shared.waiting.return_value = False
            native._turn_reader.return_value = native.shared
            original = {'id':'a','type':'userMessage','content':[{'type':'text','text':'请求'}]}
            native.item.return_value = original
            source = {'data':[{'id':TURN,'status':'completed','items':[original]}]}
            page = page_view(source,edit_key=app.receipts.edit_key(SID))
            token = page['turns'][0]['messages'][0]['editToken']
            target = {'turn':TURN,'item':'a','latest':TURN,'token':token}
            reader = native.shared
            for failure,expected in [(RpcRejected(),'reverted'),(NativeError(),'unknown')]:
                reader.reset_mock()
                reader._call.side_effect = [
                    {'thread':{'id':SID,'status':{'type':'idle'}}},
                    {'data':[{'id':TURN,'status':'completed','completedAt':1}]},
                    {'thread':{'id':SID}},failure]
                key = str(uuid.uuid4())
                def submit():
                    return app.receipts.submit(SID,key,['edit',target,'修改',None],
                        lambda:edit_sent(app,SID,key,target,'修改',None,lambda:None))
                if expected=='unknown':
                    with self.assertRaises(NativeError):
                        submit()
                else:
                    self.assertEqual(submit(),expected)
                self.assertEqual(submit(),expected)
                self.assertEqual([c.args[0] for c in reader._call.call_args_list],
                                 ['thread/resume','thread/turns/list','thread/revert','turn/start'])
                self.assertEqual(reader._call.call_args.args[1]['turnTrigger'],'edit_user_message')
                self.assertEqual(app.receipts.sent_times([SID]),{})


class CreateTests(unittest.TestCase):
    def test_create_receipt_and_project_validation(self):
        config={'mode':'password','username':'smoke',**password_record('fixture')}
        native=Mock()
        created=str(uuid.uuid4())
        def new(pid,name,op,text,save,authorize,**kwargs):
            authorize()
            save(created)
        native.new_on_desktop.side_effect=new
        with tempfile.TemporaryDirectory() as temp, Gateway(0,Path(temp),config,native) as server:
            worker=threading.Thread(target=server.serve_forever,args=(.02,),daemon=True)
            worker.start()
            try:
                phone=Phone(server.server_port)
                path='/api/threads/new'
                op=str(uuid.uuid4())
                body={'id':op,'projectKey':'standalone','text':'新建这段对话'}
                self.assertEqual(phone.request(path,body)[0],401)
                phone.login('fixture')
                self.assertEqual(phone.request(path,body,extra={'X-CSRF-Token':'wrong'})[0],403)
                for extra in ({'cwd':'C:/x'},{'text':' '},{'text':'中'*16001},{'projectKey':'C:/x'},
                              {'live':1},{'live':'true'}):
                    self.assertEqual(phone.request(path,{**body,**extra})[0],400)
                with patch('mobile.new_thread_choices',return_value={}):
                    self.assertEqual(phone.request(path,{**body,'projectKey':'a'*64})[0],409)
                native.new_on_desktop.assert_not_called()
                for _ in range(2):
                    self.assertEqual(phone.request(path,body)[:2],(200,{'status':'accepted','thread':created}))
                native.new_on_desktop.assert_called_once()
                self.assertFalse(native.new_on_desktop.call_args.kwargs['live'])
                self.assertEqual(phone.request(path,{**body,'live':True})[0],409)
                self.assertEqual(phone.request(path,{**body,'id':str(uuid.uuid4()),'live':True})[0],200)
                self.assertTrue(native.new_on_desktop.call_args.kwargs['live'])
                self.assertEqual(phone.request(path+'?id='+op)[1]['thread'],created)
                native.model_options.return_value=[{'id':'fixture','efforts':['high'],'tiers':[{'id':'priority'}]}]
                selection={'model':'fixture','effort':'high','tier':'priority'}
                chosen={**body,'id':str(uuid.uuid4()),'selection':selection}
                before=native.new_on_desktop.call_count
                for invalid in (None,{**selection,'tier':'raw'},{**selection,'effort':'low'},
                                {**selection,'model':'hidden'},{**selection,'config':{}}):
                    self.assertEqual(phone.request(path,{**chosen,'selection':invalid})[0],400)
                self.assertEqual(phone.request(path,{**chosen,'live':False})[0],400)
                with patch.object(native,'model_options',side_effect=NativeError('offline')):
                    code,problem,_=phone.request(path,chosen)
                    self.assertEqual(code,409)
                    self.assertTrue(problem['notSent'])
                self.assertEqual(native.new_on_desktop.call_count,before)
                for _ in range(2):
                    self.assertEqual(phone.request(path,chosen)[0],200)
                self.assertEqual(native.new_on_desktop.call_count,before+1)
                self.assertTrue(native.new_on_desktop.call_args.kwargs['live'])
                self.assertEqual(native.new_on_desktop.call_args.kwargs['selection'],selection)
                changed={**chosen,'selection':{**selection,'tier':None}}
                self.assertEqual(phone.request(path,changed)[0],409)
                self.assertEqual(native.new_on_desktop.call_count,before+1)
                self.assertEqual(phone.request(path,{**body,'text':'另一个问题'})[0],409)
                second=Phone(server.server_port)
                second.login('fixture')
                self.assertEqual(second.request(path+'?id='+op)[1],{'status':'missing','thread':None})
                self.assertNotIn(body['text'].encode(),server.receipts.path.read_bytes())
            finally:
                server.shutdown()
                worker.join(2)


class Fixture:
    def __init__(self, directory):
        self.directory = directory
        self.sent = []
        self.message = {'id':'item_1', 'type':'agentMessage', 'text':'[结果](sample.txt)'}

    def thread(self, sid):
        if sid != SID:
            raise KeyError()
        return {'id':sid, 'cwd':str(self.directory)}

    def turns(self, sid, cursor):
        if cursor == 'older':
            return {'data':[{'id':'old', 'status':'completed', 'items':[]}], 'nextCursor':None}
        return {'data':[{'id':TURN, 'status':'completed', 'items':[self.message]}], 'nextCursor':'older'}

    def item(self, sid, turn, item):
        assert (sid, turn, item) == (SID, TURN, 'item_1')
        return self.message

    def waiting(self, sid):
        return False

    def enqueue(self, sid, op, text):
        self.sent.append((sid, op, text))


class GatewayTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.directory = tempfile.TemporaryDirectory()
        cls.root = Path(cls.directory.name)
        cls.fixture = Fixture(cls.root)
        config = {'mode':'password','username':'smoke',**password_record('fixture-only')}
        cls.server = Gateway(0, cls.root, config, cls.fixture, 'https://codex.example.com')
        cls.loop = threading.Thread(target=cls.server.serve_forever)
        cls.loop.start()
        cls.path = '/api/threads/' + SID

    @classmethod
    def tearDownClass(cls):
        cls.server.shutdown()
        cls.loop.join()
        cls.server.server_close()
        cls.directory.cleanup()

    def phone(self):
        phone = Phone(self.server.server_port)
        phone.login('fixture-only')
        return phone

    def test_skill_access_uses_current_cwd_filters_disabled_and_binds_native_inputs(self):
        path=str(self.root/'Demo'/'SKILL.md')
        base={'name':'sample:notes','path':path,'scope':'user','enabled':True,
              'pluginId':'sample@test','description':r'Local C:\Private\Account'}
        choices=skill_options([base,dict(base,name='off',enabled=False),
                               dict(base,name='workspace',scope='repo',pluginId=None),
                               dict(base,name='../../etc')])
        self.assertEqual(len(choices),2)
        self.assertFalse(skill_options([dict(base,scope='repo')],standalone=True))
        phone=self.phone()
        api='/api/skills?thread='+SID
        self.assertEqual(Phone(self.server.server_port).request(api)[0],401)
        with patch.object(self.fixture,'skills',return_value=choices,create=True) as lookup:
            with patch.object(self.server,'read_only',True):
                self.assertEqual(phone.request(api)[0],403)
            self.assertEqual(phone.request('/api/skills?cwd=other')[0],400)
            self.assertEqual(phone.request(api+'&path=test')[0],400)
            self.assertEqual(phone.request('/api/skills?thread='+str(uuid.uuid4()))[0],404)
            lookup.assert_not_called()
            status,data,headers=phone.request(api)
            self.assertEqual(status,200)
            self.assertEqual(headers['Cache-Control'],'no-store')
            lookup.assert_called_once_with(str(self.root),standalone=False)
            self.assertNotIn('Private',str(data))
            self.assertNotIn('SKILL.md',str(data))
            self.assertNotIn('sample@test',str(data))
            first,second=data['skills']
            self.assertEqual(first['scope'],'plugin')
            post={'id':str(uuid.uuid4()),'text':'整理成笔记','skills':[first['id'],second['id']]}
            url=self.path+'/send'
            with patch.object(self.fixture,'enqueue') as submit:
                for bad in ([],[path],[{'name':'sample:notes','path':path}],[first['id']]*2,['f'*64]):
                    self.assertIn(phone.request(url,{**post,'skills':bad})[0],(400,409))
                self.assertEqual(phone.request(url,{**post,'steer':TURN})[0],409)
                self.assertEqual(phone.request(url,{**post,'text':'x'*16000})[0],409)
                submit.assert_not_called()
                self.assertEqual(phone.request(url,post)[0],200)
                self.assertEqual(phone.request(url,post)[0],200)
                submit.assert_called_once()
                parts=submit.call_args.args[2]
                self.assertEqual(parts[0]['text'],'$sample:notes $workspace 整理成笔记')
                self.assertEqual(parts[1],{'type':'skill','name':'sample:notes','path':path})
                self.assertEqual(parts[2]['name'],'workspace')
                lookup.return_value={}
                status,failed,_=phone.request(url,{**post,'id':str(uuid.uuid4())})
                self.assertEqual(status,409)
                self.assertTrue(failed['notSent'])
                submit.assert_called_once()

    def test_new_chat_skills_use_selected_root_and_recheck_project_on_submit(self):
        phone=self.phone()
        key='e'*64
        roots=(str(self.root/'first'),str(self.root/'second'))
        choices={key:({},('project','Demo',roots,1))}
        options=skill_options([{'name':'check','path':str(self.root/'SKILL.md'),
                                'scope':'repo','enabled':True}])
        def create(pid,title,op,text,save,authorize,**kwargs):
            authorize()
            save(SID)
        with patch('mobile.new_thread_choices',return_value=choices) as projects, \
             patch.object(self.fixture,'skills',create=True) as lookup, \
             patch.object(self.fixture,'new_on_desktop',side_effect=create,create=True) as submit:
            lookup.return_value={}
            self.assertEqual(phone.request('/api/skills?projectKey=standalone')[1],{'skills':[]})
            lookup.assert_called_once_with(Path.home(),standalone=True)
            lookup.return_value=options
            view=phone.request('/api/skills?projectKey='+key)[1]
            lookup.assert_called_with(roots[1],standalone=False)
            body={'id':str(uuid.uuid4()),'projectKey':key,'text':'','skills':[view['skills'][0]['id']]}
            projects.return_value={}
            self.assertEqual(phone.request('/api/threads/new',body)[0],409)
            submit.assert_not_called()
            projects.return_value=choices
            self.assertEqual(phone.request('/api/threads/new',body)[0],200)
            self.assertEqual(submit.call_args.kwargs['root_index'],1)
            text,skill=submit.call_args.args[3]
            self.assertEqual(text['text'],'$check')
            self.assertEqual(skill,options[body['skills'][0]][1])

    def test_bound_skill_queue_preserves_inputs_and_rejects_loss_on_steer_or_edit(self):
        parts=[{'type':'text','text':'$demo 写个摘要','text_elements':[]},
               {'type':'image','url':'data:image/png;base64,AA=='},
               {'type':'skill','name':'demo','path':str(self.root/'secret-folder/SKILL.md')}]
        row={'id':'item','clientUserMessageId':'client','input':parts}
        visible=queue_entry(row)
        self.assertTrue(visible['editable'])
        self.assertEqual(visible['skillPrefix'],'$demo')
        self.assertEqual(visible['attachments'],1)
        self.assertNotIn('secret-folder',str(visible))
        instance=Native('no-executable')
        instance._queue=Mock(return_value={'data':[row]})
        instance.steer=Mock()
        instance._call=Mock(side_effect=lambda method,params:
                            {'queuedSubmission':{**row,'input':params['input']}})
        args=('item','client',visible['revision'])
        with self.assertRaises(NotSent):
            instance.guide_queued(SID,TURN,*args)
        instance.steer.assert_not_called()
        with self.assertRaises(NotSent):
            instance.change_queue(SID,'edit',*args,text='删去技能')
        instance.change_queue(SID,'edit',*args,text='$demo 改成表格')
        self.assertEqual(instance._call.call_args.args[1]['input'][1:],parts[1:])

    def test_public_host_cookie_and_origin_binding(self):
        phone = Phone(self.server.server_port)
        self.assertEqual(phone.request(self.path)[0], 401)
        self.assertEqual(phone.request(self.path + '/decide', {})[0], 401)
        self.assertEqual(phone.request(self.path, extra={'Host':'other.example'})[0], 403)
        self.assertEqual(phone.request('/api/login', {'username':'smoke','password':'fixture-only'},
                         extra={'Host':'codex.example.com'})[0], 403)
        status, _, headers = phone.request('/api/login', {'username':'smoke','password':'fixture-only'},
                               extra={'Host':'codex.example.com','Origin':'https://codex.example.com'})
        self.assertEqual(status, 200)
        for field in ('Secure','HttpOnly','SameSite=Strict'):
            self.assertIn(field, headers['Set-Cookie'])

    def test_login_returns_the_same_session_data_without_an_extra_get(self):
        phone = Phone(self.server.server_port)
        status, data, headers = phone.request('/api/login', {'username':'smoke','password':'fixture-only'})
        self.assertEqual(status, 200)
        phone.headers['Cookie'] = headers['Set-Cookie'].split(';')[0]
        self.assertTrue(phone.request('/api/auth')[1] == data, 'Session payloads differ')
        self.assertEqual(set(data), {'scope','csrf','approval','approvalLogin','readOnly','updates'})
        self.assertTrue(data['updates'])
        self.assertFalse(data['readOnly'])
        self.assertNotIn('smoke',repr(data))
        self.assertEqual(headers['Cache-Control'], 'no-store')
        self.assertEqual(phone.request(self.path)[2]['Cache-Control'], 'no-store')

    def test_delta_update_is_scoped_to_the_original_browser_and_only_sends_new_text(self):
        phone = self.phone()
        source = {'id':'item','type':'agentMessage','text':'一段旧的回答'*600}
        with patch.object(self.fixture,'message',source):
            headers = {'A-IM':'roamdeck'}
            status,original,h = phone.request(self.path,extra=headers)
            self.assertEqual(status,200)
            headers['If-None-Match']=h['ETag']
            self.assertEqual(phone.request(self.path,extra=headers)[0],304)
            source['text']+='新增 🚲'
            status,changed,h=phone.request(self.path,extra=headers)
            self.assertEqual(status,226)
            self.assertEqual(h['Delta-Base'],headers['If-None-Match'])
            self.assertEqual(h['IM'],'roamdeck')
            self.assertEqual(changed['turns'][0]['messages'][0]['appendTo'],0)
            self.assertEqual(changed['turns'][0]['messages'][0]['text'],'新增 🚲')
            self.assertNotIn('一段旧的回答',repr(self.server.updates.entries))
            status,full,_=self.phone().request(self.path,extra=headers)
            self.assertEqual(status,200)
            self.assertEqual(full['turns'][0]['messages'][0]['text'],source['text'])
            self.assertEqual(phone.request(self.path,extra={'If-None-Match':headers['If-None-Match']})[0],200)

    def test_only_refresh_an_acknowledged_head_and_refetch_history_on_change(self):
        phone, other = self.phone(), self.phone()
        headers = {'A-IM':'roamdeck'}
        status, first, h = phone.request(self.path, extra=headers)
        self.assertEqual(status, 200)
        headers['If-None-Match'] = h['ETag']
        calls = []
        latest = self.fixture.turns(SID, None)['data'][0]
        older = dict(latest, id='previous')
        native = Native('unused')
        def read(method, params):
            self.assertEqual(method, 'thread/turns/list')
            self.assertEqual(params['threadId'], SID)
            calls.append(params['limit'])
            return {'data':[latest, older][:params['limit']], 'nextCursor':'older'}
        native._call = read
        with patch.object(self.fixture, 'poll_turns', side_effect=native.poll_turns, create=True):
            self.assertEqual(phone.request(self.path, extra=headers)[0], 304)
            self.assertEqual(calls, [1])
            self.assertEqual(phone.request(self.path+'?cursor=older', extra=headers)[1]['turns'][0]['id'],'old')
            other.request(self.path, extra=headers)
            phone.request(self.path, extra={'If-None-Match':headers['If-None-Match']})
            self.assertEqual(calls, [1])
            latest = dict(latest, id='next')
            status, page, _ = phone.request(self.path, extra=headers)
            self.assertEqual(status, 200)
            self.assertEqual([t['id'] for t in page['turns']], ['next','previous'])
            self.assertEqual(calls, [1,1,4])
        self.assertEqual(first['turns'][0]['id'], TURN)

    def test_only_public_assets_use_the_long_lived_cache(self):
        with closing(http.client.HTTPConnection('127.0.0.1', self.server.server_port)) as conn:
            for target in ('/', '/style.css?v=5', '/app.js?v=6', '/ui.woff?v=5', '/icon.png?v=4',
                           '/katex/katex.min.css?v=1', '/katex/katex.min.js?v=1', '/katex/fonts/KaTeX_Main-Regular.woff2?v=1',
                           '/icon-512.png?v=1', '/manifest.webmanifest?v=1', '/report-frame.html?v=1'):
                conn.request('GET',target)
                response = conn.getresponse()
                response.read()
                self.assertEqual(response.status, 200)
                self.assertNotIn('Cookie',response.getheader('Vary',''))
                self.assertEqual(response.getheader('Cache-Control'),
                                 'no-cache' if target == '/' else 'private, max-age=604800')
                conn.request('GET',target,headers={'If-None-Match':response.getheader('ETag')})
                response = conn.getresponse()
                self.assertEqual(response.status,304)
                self.assertEqual(response.read(),b'')

    def test_preview_keeps_attachment_authorization_and_download_separate(self):
        phone = self.phone()
        url=self.path+'/file?turn='+TURN+'&item=item_1&index=0&preview=1'
        (self.root/'sample.txt').write_text('正文内容',encoding='utf-8')
        self.assertEqual(Phone(phone.port).request(url)[0],401)
        page=phone.request(self.path)[1]
        self.assertNotIn('正文内容',str(page))
        self.assertEqual(page['turns'][0]['messages'][0]['fileHints'][0]['kind'],'document')
        status, view, headers=phone.request(url)
        self.assertEqual((status,view['text'],headers['Cache-Control']),(200,'正文内容','no-store'))
        self.assertEqual(phone.request(url+'&path=other.txt')[0],400)
        self.assertEqual(phone.request(url+'&page=0')[0],422)
        for path, expected in [('https://example.org/other.pdf',422),('../other.md',404),('.private.txt',404)]:
            with patch.object(self.fixture,'message',{'type':'agentMessage','text':f'[link]({path})'}):
                self.assertEqual(phone.request(url)[0],expected)

    def test_prepared_report_is_bound_to_thread_original_role_and_preview(self):
        from deploy.prepare_report import Preview
        from urllib.parse import quote
        url = self.path+'/file?turn='+TURN+'&item=item_1&index=0'
        phone = self.phone()
        with tempfile.TemporaryDirectory(dir=Path.cwd()) as tmp:
            base = Path(tmp)
            home = base/'home'
            doc = base/'报告 (副本).html'
            doc.write_text('<h2 id="old">章节</h2><p>已发布</p>',encoding='utf8')
            msg = {'type':'agentMessage','id':'item_1','text':f'[报告](<{doc.as_posix()}#old>)'}
            with patch.object(self.fixture,'message',msg),patch.object(self.server,'codex_home',home):
                endpoint = url+'&preview=1&layout=1'
                self.assertEqual(phone.request(endpoint)[0],404)
                Preview(home,str(uuid.uuid4())).prepare(doc)
                self.assertEqual(phone.request(endpoint)[0],404)
                published = Preview(home,'codex://threads/'+SID)
                published.prepare(doc)
                doc.write_text('其他本机内容',encoding='utf8')
                status,view,_ = phone.request(endpoint)
                self.assertEqual(status,200)
                self.assertTrue(view['previewOnly'])
                self.assertTrue(view['mobileCopy'])
                self.assertIn('已发布',view['display']['html'])
                self.assertNotIn('其他本机内容',str(view))
                self.assertEqual(phone.request(url)[0],404)
                self.assertEqual(phone.request(endpoint+'&path=extra')[0],400)
                with patch.object(self.server,'read_only',True):
                    self.assertEqual(phone.request(endpoint)[0],403)
                with patch.object(self.fixture,'message',{'type':'userMessage','content':[{'type':'text','text':msg['text']}]}):
                    self.assertEqual(phone.request(endpoint)[0],404)
                with patch.object(self.fixture,'message',{'type':'agentMessage','text':f'[报告](<{base.as_posix()}/other.html>)'}):
                    self.assertEqual(phone.request(endpoint)[0],404)
                audio = b'OggS'+bytes(60)
                (published.folder/'ok.ogg').write_bytes(audio)
                (published.folder/'bad.ogg').write_bytes(b'invalid')
                (published.folder.parent/'outside.ogg').write_bytes(audio)
                def fetch(name):
                    path=url+'&preview=1&dynamic='+view['display']['dynamic']
                    with closing(http.client.HTTPConnection('127.0.0.1',phone.port)) as conn:
                        conn.request('GET',path,headers={**phone.headers,'X-Report-Path':quote(name,safe='')})
                        response=conn.getresponse()
                        return response.status,response.getheader('X-Report-Type'),response.read()
                self.assertEqual(fetch('ok.ogg'),(200,'audio/ogg',audio))
                for name in ('bad.ogg','../outside.ogg','%2e%2e/outside.ogg','ok.js'):
                    self.assertEqual(fetch(name)[0],404)
                with self.assertRaises(ValueError):
                    Preview(home,'../unknown')
                with self.assertRaises(ValueError):
                    published.prepare(doc,alias=doc)
                source = base/'bad.html'
                source.write_text('<script>window.alert(1)</script>',encoding='utf8')
                with self.assertRaises(ValueError):
                    published.prepare(source,ffmpeg=source)
                self.assertFalse(published.path(source).exists())

                film = base/'film.mp4'
                prepared = published.path(film)
                prepared.write_bytes(b'\0\0\0\x18ftypmp42'+bytes(48))
                msg['text']=f'[播放](<{film.as_posix()}>)'
                row = phone.request(self.path)[1]['turns'][0]['messages'][0]
                self.assertTrue(row['fileHints'][0]['previewOnly'])
                self.assertEqual(phone.request(url)[0],404)
                with closing(http.client.HTTPConnection('127.0.0.1',phone.port)) as conn:
                    conn.request('GET',url+'&play=1',headers={**phone.headers,'Range':'bytes=0-15'})
                    response=conn.getresponse()
                    self.assertEqual((response.status,response.read()),(206,prepared.read_bytes()[:16]))
                with patch.object(self.server,'read_only',True):
                    self.assertEqual(phone.request(url+'&play=1')[0],403)

    def test_mobile_timeline_adapter_reuses_only_allowed_media_and_keeps_waveform_decoder(self):
        from deploy.prepare_report import Preview
        with tempfile.TemporaryDirectory(dir=Path.cwd()) as tmp:
            base=Path(tmp)
            folder=base/'edition'
            folder.mkdir()
            media=base/'layers'
            media.mkdir()
            track=media/'layer.wav'
            track.write_bytes(b'RIFF'+bytes(4)+b'WAVE')
            film=folder/'film.mp4'
            film.write_bytes(bytes(4)+b'ftyp'+bytes(64))
            audio=b'OggS'+bytes(32)
            script=folder/'mix.js'
            script.write_text('window.acceptAudio("sample",'+json.dumps({'mix':base64.b64encode(audio).decode()})+');')
            data={'ops':[{'id':'sample','aud':script.as_posix(),'banks':{'A':track.as_posix()},
                          'files':{'mp4':{'path':film.as_posix()}}}]}
            doc=folder/'index.html'
            doc.write_text('<script>const R='+json.dumps(data)+';\n'
                           'const a=1, path=f=>f, bytes=s=>decode(s);\n'
                           "script=document.createElement('script');script.src=path(d.aud);"
                           "script.onerror=()=>fallback(token);document.body.append(script);\n"
                           'async function read(){return bytes(data[m]).buffer}</script>',encoding='utf8')
            preview=Preview(base/'test-home',SID)
            def convert(command,**options):
                target=Path(command[-1])
                self.assertEqual(command[command.index('-protocol_whitelist')+1],'file')
                target.write_bytes(film.read_bytes() if target.suffix=='.mp4' else audio)
            with patch('deploy.prepare_report.subprocess.run',side_effect=convert) as run:
                with self.assertRaises(ValueError):
                    preview.prepare(doc,ffmpeg=film)
                self.assertFalse(preview.path(doc).exists())
                preview.prepare(doc,ffmpeg=film,media_roots=[media])
                original_calls=run.call_count
                preview.prepare(doc,ffmpeg=film,media_roots=[media])
                self.assertEqual(run.call_count,original_calls)
                self.assertEqual(original_calls,2)
            rendered=preview.path(doc).read_text(encoding='utf8')
            self.assertIn('bytes=s=>decode(s)',rendered)
            self.assertIn('window.roamDeckAudio',rendered)
            self.assertNotIn('script.src',rendered)
            self.assertNotIn(base.as_posix(),rendered)
            self.assertEqual(len(list(preview.folder.glob('*.ogg'))),2)
            self.assertEqual(preview.path(film).read_bytes(),film.read_bytes())
            self.assertIn('script.src',doc.read_text(encoding='utf8'))

    def test_thread_links_are_identified_without_treating_them_as_files(self):
        msg = {'type':'agentMessage','id':'item_1','text':
               f'[继续](codex://threads/{SID})、[说明](https://example.org/guide)'}
        row = page_view({'data':[{'id':TURN,'status':'completed','items':[msg]}]})['turns'][0]['messages'][0]
        self.assertEqual(row['fileHints'],[{'kind':'thread','id':SID},{'kind':'link','host':'example.org'}])
        self.assertEqual(row['fileSpans'],[[0,2,0],[3,5,1]])

    def test_links_keep_exact_positions_without_exposing_targets(self):
        msg={'type':'agentMessage','id':'item_1','text':
             '📎 报告 **[报告](<folder/same name.html>)** 和 [报告](other.md)\n'
             '![对照](preview.png)\n`[示例](demo.md)`'}
        source={'data':[{'id':TURN,'status':'completed','items':[msg]}]}
        row=page_view(source)['turns'][0]['messages'][0]
        self.assertEqual([row['text'][a:b] for a,b,_ in row['fileSpans']],row['files'])
        self.assertEqual(row['fileSpans'][0],[7,9,0])
        self.assertNotIn('same name',str(row))
        self.assertNotIn('fileSpans',page_view(source,read_only=True)['turns'][0]['messages'][0])

    def test_report_images_and_nested_links_are_bound_to_parent_and_cannot_escape(self):
        phone=self.phone()
        base=self.path+'/file?turn='+TURN+'&item=item_1&index=0'
        doc=self.root/'report-test.html'
        sub=self.root/'details-test.html'
        image=self.root/'sample-test.png'
        pixels=b'\x89PNG\r\n\x1a\nfixture'
        image.write_bytes(pixels)
        doc.write_text('<head><style>evil</style></head><h1>报告</h1><a href="#part">目录</a>'
                       '<img src="sample-test.png" onerror="evil()"><a href="details-test.html#part">详情</a>'
                       '<script>evil()</script><img src="https://example.org/evil.png"><iframe src="evil"></iframe>'
                       '<a href="../private.html">1</a><img src="%2e%2e/out.png"><a href="secrets.json">2</a>'
                       '<a href="file:///C:/secret.txt">3</a><a href="javascript:evil()">4</a>'
                       '<a href="auth.json">5</a><a href="config.json">6</a>',encoding='utf8')
        sub.write_text('<p id="part">详情页</p><img src="sample-test.png">',encoding='utf8')
        msg={'type':'agentMessage','text':'[报告](report-test.html)'}
        with patch.object(self.fixture,'message',msg):
            status,data,_=phone.request(base+'&preview=1')
            self.assertEqual((status,data['kind']),(200,'html'))
            self.assertNotIn('evil',str(data))
            self.assertNotIn('sample-test.png',str(data))
            self.assertIn('目录',str(data))
            image_ref,doc_ref=data['resources']
            url=base+'&resource='+image_ref['key']+'&image=1'
            self.assertEqual(Phone(phone.port).request(url)[0],401)
            with closing(http.client.HTTPConnection('127.0.0.1', phone.port)) as conn:
                conn.request('GET',url,headers=phone.headers)
                response=conn.getresponse()
                self.assertEqual((response.status,response.getheader('Content-Type'),response.read()),(200,'image/png',pixels))
            nested=base+'&resource='+doc_ref['key']+'&preview=1'
            status,child,_=phone.request(nested)
            self.assertEqual(status,200)
            self.assertTrue(child['previewOnly'])
            self.assertIn('详情页',str(child))
            self.assertEqual(phone.request(base+'&resource=../other.png&image=1')[0],400)
            self.assertEqual(phone.request(nested+'&path=other.html')[0],400)
            self.assertEqual(phone.request(url+'&preview=1')[0],400)
            self.assertEqual(phone.request(base+'&resource='+doc_ref['key'])[0],400)
            alias=self.root/'alias-test.png'
            alias.hardlink_to(image)
            self.assertEqual(phone.request(url)[0],404)
            doc.write_text('<a href="other.html">文件已改变</a>',encoding='utf8')
            self.assertEqual(phone.request(nested)[0],404)

    def test_html_layout_matches_approved_media_and_does_not_embed_scripts_or_images(self):
        phone = self.phone()
        doc = self.root/'travel.html'
        picture = base64.b64encode(b'image-data-only').decode()
        doc.write_text('<style>@import "https://example.org/unwanted"; .title{color:#12a;background:url(unwanted.png)}</style>'
                       '<main><h1 class="title">行程</h1><input type="radio" checked name="tab" id="home">'
                       '<label for="home">首页</label><script>unwanted()</script><img src="sample.png" onclick="unwanted()">'
                       '<img alt="示意" src="data:image/png;base64,'+picture+'"><img src="../unwanted">'
                       '<iframe src="unwanted"></iframe><svg viewBox="0 0 40 10"><rect width="30" height="9"/></svg></main>',
                       encoding='utf8')
        with patch.object(self.fixture,'message',{'type':'agentMessage','text':'[行程](travel.html)'}):
            status,data,_=phone.request(self.path+'/file?turn='+TURN+'&item=item_1&index=0&preview=1')
            self.assertEqual(status,200)
            layout=data['layout']
            text=json.dumps(layout)
            for term in ('unwanted','onclick','iframe','sample.png',picture,'<script','base64','../'):
                self.assertNotIn(term,text)
            self.assertIn('color:#12a',layout['css'])
            main=layout['nodes'][0][2]
            self.assertEqual(main[0][1]['class'],'title')
            self.assertEqual([child[1].get('ref') for child in main if child[0]=='img'],[0,1,None])
            self.assertEqual(len(data['resources']),2)

    def test_reading_mode_from_another_project_has_no_neighbor_access(self):
        phone=self.phone()
        base=self.path+'/file?turn='+TURN+'&item=item_1&index=0'
        with tempfile.TemporaryDirectory(dir=Path.cwd(),prefix='preview-check-') as other:
            doc=Path(other)/'report.html'
            doc.write_text('<h1>正文</h1><img src="photo.png"><a href="data.json">数据</a>',encoding='utf8')
            msg={'type':'agentMessage','text':f'[报告](<{doc.as_posix()}>)'}
            with patch.object(self.fixture,'message',msg),patch('mobile.preview_project_roots',return_value=[Path(other)]):
                status,data,_=phone.request(base+'&preview=1')
                self.assertEqual((status,data['kind'],data['previewOnly'],data['resources']),(200,'html',True,[]))
                self.assertEqual(phone.request(base+'&check=1')[0],404)
                self.assertEqual(phone.request(base+'&image=1&resource='+'0'*16+'.0')[0],404)

    def test_large_html_font_and_svg_use_versioned_assets(self):
        phone = self.phone()
        base = self.path+'/file?turn='+TURN+'&item=item_1&index=0&preview=1'
        font = b'wOF2'+b'F'*1700000
        encoded = base64.b64encode(font).decode()
        doc = self.root/'large.html'
        doc.write_text('<style>@font-face{font-family:A;src:url("data:application/font-woff2;base64,'+
                       encoded+'")}</style><h1>报告</h1><svg>'+('<circle cx="3" cy="4" r="2"/>'*31000)+
                       '</svg><script>let reportValue="data:application/json;base64,e30=";</script>'+
                       '<!--'+'x'*(2*1024*1024)+'-->',encoding='utf8')
        msg = {'type':'agentMessage','text':'[报告](large.html)'}
        with patch.object(self.fixture,'message',msg):
            status,reading,_ = phone.request(base)
            self.assertEqual(status,200)
            self.assertNotIn('display',reading)
            self.assertNotIn('reportValue',str(reading))
            status,result,_ = phone.request(base+'&layout=1')
            self.assertEqual(status,200)
            display = result['display']
            self.assertEqual(display['html'].count('<circle'),31000)
            self.assertIn('reportValue',display['html'])
            self.assertNotIn(encoded,display['html'])
            self.assertEqual([a['mime'] for a in display['assets']],['font/woff2','application/json'])
            url = base+'&asset='+display['assets'][0]['key']
            self.assertEqual(Phone(phone.port).request(url)[0],401)
            with patch.object(self.server,'read_only',True):
                self.assertEqual(phone.request(url)[0],403)
            with closing(http.client.HTTPConnection('127.0.0.1',phone.port)) as conn:
                conn.request('GET',url,headers=phone.headers)
                res = conn.getresponse()
                self.assertEqual(res.status,200)
                self.assertEqual(res.getheader('Content-Type'),'application/octet-stream')
                self.assertEqual(res.getheader('X-Content-Type-Options'),'nosniff')
                self.assertEqual(res.getheader('Cache-Control'),'no-store')
                self.assertEqual(res.read(),font)
            doc.write_text('<h1>第二版</h1>',encoding='utf8')
            self.assertEqual(phone.request(url)[0],404)

    def test_report_bundle_refuses_unsafe_paths_and_changed_dependencies(self):
        phone = self.phone()
        base = self.path+'/file?turn='+TURN+'&item=item_1&index=0'
        folder = self.root/'.work'/'guide'
        folder.mkdir(parents=True)
        sub = folder/'media'
        sub.mkdir()
        css = sub/'theme.css'
        css.write_text('div{background:url(scene.png)}',encoding='utf8')
        image = sub/'scene.png'
        image.write_bytes(b'\x89PNG\r\n\x1a\nscene')
        (sub/'main.js').write_text('window.testTitle="guide";',encoding='utf8')
        (folder/'credentials.js').write_text('hidden_value')
        (folder/'.hidden.js').write_text('hidden_value')
        (folder.parent/'outside.js').write_text('hidden_value')
        (folder/'auth.css').write_text('hidden_value')
        (folder/'alias.js').hardlink_to(folder/'credentials.js')
        unsafe = ('../outside.js','%2e%2e/outside.js','%252e%252e/outside.js','%2Foutside.js',
                  '.hidden.js','credentials.js','alias.js','//server/outside.js',r'media\main.js',
                  'file:///C:/outside.js','https://outside.invalid/remote.js','media/main.js:stream.js')
        (folder/'guide.html').write_text('<link rel="stylesheet" href="media/theme.css">'
            '<link rel="stylesheet" href="auth.css"><script src="./media/main.js?v=1"></script>'+
            ''.join(f'<script src="{url}"></script>' for url in unsafe)+
            '<img src="media/scene.png"><img src="media/./scene.png"><p>指南</p>',encoding='utf8')
        msg = {'type':'agentMessage','text':'[报告](.work/guide/guide.html#intro)'}
        with patch.object(self.fixture,'message',msg):
            self.assertEqual(phone.request(base+'&check=1')[0],404)
            preview = base+'&preview=1'
            for invalid in ('&layout=2','&asset=../outside.js','&layout=1&path=secret','&layout=1&asset='+'0'*16+'.0'):
                self.assertEqual(phone.request(preview+invalid)[0],400)
            def index():
                status,data,_ = phone.request(preview+'&layout=1')
                self.assertEqual(status,200)
                self.assertTrue(data['previewOnly'])
                display = data['display']
                self.assertNotIn('hidden_value',str(display))
                self.assertNotIn('outside.js',str(display))
                self.assertEqual([s['mime'] for s in display['sources']],['text/css','text/javascript'])
                self.assertEqual(len(display['assets']),1)
                self.assertIn(display['prefix']+'a0',display['sources'][0]['text'])
                return preview+'&asset='+display['assets'][0]['key']
            first = index()
            # Simulate a Windows junction for environments without permission
            # to create one. Also exercise a real file replacement and hard link.
            lstat = Path.lstat
            def redirected(part):
                if part==sub:
                    return Mock(st_mode=stat.S_IFDIR,st_file_attributes=stat.FILE_ATTRIBUTE_REPARSE_POINT)
                return lstat(part)
            with patch.object(Path,'lstat',redirected):
                self.assertEqual(phone.request(first)[0],404)
            css.write_text('body{background:url(scene.png)}',encoding='utf8')
            self.assertEqual(phone.request(first)[0],404)
            second = index()
            self.assertNotEqual(second,first)
            image.rename(sub/'old.png')
            image.write_bytes(b'\x89PNG\r\n\x1a\nnew scene')
            self.assertEqual(phone.request(second)[0],404)
            third = index()
            (sub/'alias.png').hardlink_to(image)
            self.assertEqual(phone.request(third)[0],404)

    def test_project_media_parent_paths_and_dynamic_requests_stay_bound_to_one_report(self):
        from urllib.parse import quote
        phone = self.phone()
        base = self.path+'/file?turn='+TURN+'&item=item_1&index=0&preview=1'
        folder = self.root/'public'/'output'
        folder.mkdir(parents=True)
        sibling = self.root/'public'/'shots'
        sibling.mkdir()
        image = sibling/'蓝色 1.png'
        pixels = b'\x89PNG\r\n\x1a\nframe'
        image.write_bytes(pixels)
        root_image = self.root/'cover.png'
        root_image.write_bytes(pixels)
        (sibling/'family.woff2').write_bytes(b'wOF2font')
        (sibling/'hidden.js').write_text('must_not_appear')
        (sibling/'notes.json').write_text('{"name":"private"}')
        (folder/'page.css').write_text('article{background:url(../shots/蓝色%201.png)}',encoding='utf8')
        page = folder/'view.html'
        page.write_text('<link rel="stylesheet" href="page.css"><script src="../shots/hidden.js"></script>'
                        '<img src="../shots/蓝色%201.png"><a href="../../cover.png">原图</a>'
                        '<a href="../shots/notes.json">文档</a><img src="../../../outside.png">',encoding='utf8')
        msg = {'type':'agentMessage','text':'[报告](public/output/view.html)'}
        with patch.object(self.fixture,'message',msg):
            status,view,_ = phone.request(base+'&layout=1')
            self.assertEqual(status,200)
            display = view['display']
            self.assertEqual([r['kind'] for r in view['resources']],['image','image'])
            self.assertEqual([r['lazy'] for r in display['assets']],[False,True])
            self.assertNotIn('must_not_appear',str(view))
            self.assertNotIn('notes.json',str(view))
            self.assertIn('data-rd-picture',display['html'])
            self.assertNotIn('dynamic',phone.request(base)[1])
            version = display['dynamic']
            endpoint = base+'&dynamic='+version
            def asset(path, url=endpoint, headers=phone.headers):
                with closing(http.client.HTTPConnection('127.0.0.1',phone.port)) as conn:
                    conn.request('GET',url,headers={**headers,'X-Report-Path':quote(path,safe='')})
                    res = conn.getresponse()
                    if res.status==200:
                        self.assertEqual(res.getheader('Content-Type'),'application/octet-stream')
                        self.assertEqual(res.getheader('Cache-Control'),'no-store')
                        self.assertEqual(res.getheader('X-Content-Type-Options'),'nosniff')
                    return res.status,res.getheader('X-Report-Type'),res.read()
            raw = '../shots/蓝色 1.png'
            self.assertEqual(asset(raw),(200,'image/png',pixels))
            self.assertEqual(asset('../shots/蓝色%201.png?v=1#fragment'),(200,'image/png',pixels))
            self.assertEqual(asset('../../cover.png'),(200,'image/png',pixels))
            self.assertEqual(asset('../shots/family.woff2'),(200,'font/woff2',b'wOF2font'))
            for key in display['assets']:
                with closing(http.client.HTTPConnection('127.0.0.1',phone.port)) as conn:
                    conn.request('GET',base+'&asset='+key['key'],headers=phone.headers)
                    response=conn.getresponse()
                    self.assertEqual((response.status,response.read()),(200,pixels))
            with closing(http.client.HTTPConnection('127.0.0.1',phone.port)) as conn:
                conn.request('GET',base.split('&preview')[0]+'&resource='+view['resources'][0]['key']+'&image=1',
                             headers=phone.headers)
                self.assertEqual(conn.getresponse().read(),pixels)
            self.assertEqual(asset(raw,headers={})[0],401)
            with patch.object(self.server,'read_only',True):
                self.assertEqual(asset(raw)[0],403)
            self.assertEqual(phone.request(endpoint)[0],400)
            self.assertEqual(asset(raw,endpoint+'&layout=1')[0],400)
            self.assertEqual(asset(raw,base+'&dynamic='+'0'*16)[0],404)
            self.assertEqual(asset(raw,endpoint+'&image=1')[0],400)
            for name in ('malformed.png','malformed.avif','malformed.webm','malformed.mp3','malformed.woff2',
                         'malformed.svg','malformed.mp4','malformed.ttf','malformed.jpg','malformed.gif'):
                (sibling/name).write_bytes(b'<html>fake <svg> image')
                self.assertEqual(asset('../shots/'+name)[0],404,name)
            for name in ('tokens.png','private-key.png','.env.png','credentials.png','auth.png','config.png'):
                (sibling/name).write_bytes(pixels)
                self.assertEqual(asset('../shots/'+name)[0],404,name)
            hidden = sibling/'.git'
            hidden.mkdir()
            (hidden/'logo.png').write_bytes(pixels)
            for unsafe in ('../shots/.git/logo.png','../shots/.git/../蓝色 1.png','../shots/hidden.js','../shots/notes.json',
                           '../../../outside.png','../../../../cover.png','../shots/%2e%2e/cover.png','%2e%2e/cover.png',
                           '../shots/%252e%252e/cover.png','//host/cover.png','/cover.png','file:///C:/cover.png',
                           r'..\shots\蓝色 1.png','../shots/aux.png','../shots/蓝色 1.png:stream.png',
                           'https://example.org/cover.png','data:image/png;base64,AA',str(image)):
                self.assertEqual(asset(unsafe)[0],404,unsafe)
            original = Path.lstat
            for mode,flags in ((stat.S_IFLNK,0),(stat.S_IFDIR,stat.FILE_ATTRIBUTE_REPARSE_POINT)):
                def redirected(part):
                    if part==sibling:
                        return Mock(st_mode=mode,st_file_attributes=flags)
                    return original(part)
                with patch.object(Path,'lstat',redirected):
                    self.assertEqual(asset(raw)[0],404)
                    self.assertEqual(phone.request(base+'&asset='+display['assets'][0]['key'])[0],404)
            alias=sibling/'second.png'
            alias.hardlink_to(image)
            self.assertEqual(asset(raw)[0],404)
            self.assertEqual(asset('../shots/second.png')[0],404)
            page.write_text('<h1>updated</h1>')
            self.assertEqual(asset('../../cover.png')[0],404)
            dot=self.root/'.work'/'only.html'
            dot.parent.mkdir(exist_ok=True)
            dot.write_text('<img src="../cover.png">')
            msg['text']='[报告](.work/only.html)'
            limited=phone.request(base+'&layout=1')[1]
            self.assertTrue(limited['previewOnly'])
            self.assertEqual(limited['display']['assets'],[])
            self.assertNotIn('dynamic',limited['display'])
            self.assertEqual(asset('../cover.png')[0],404)

    def test_large_raw_json_animation_and_inline_assets_keep_distinct_offsets(self):
        from preview import preview, RestrictedDocument
        page=self.root/'animation.html'
        data='{"photo":"'+'a'*(11*1024*1024)+'"}'
        png=b'\x89PNG\r\n\x1a\n'
        inline=lambda token:'<img src="data:image/png;base64,'+base64.b64encode(png+token).decode()+'">'
        page.write_text(inline(b'before')+'<script id="frames" type="application/json">'+data+'</script>'+
                        inline(b'after')+'<script>const frame=JSON.parse(frames.textContent)</script>')
        view=preview(page,allow_files=True,layout=True,project_root=self.root)
        display=view['display']
        self.assertLess(len(display['html']),1000)
        self.assertEqual(len(display['assets']),3)
        self.assertTrue(display['assets'][1]['rawJSON'])
        for ref,expected in zip(display['assets'],[png+b'before',data.encode(),png+b'after']):
            result=preview(page,allow_files=True,asset=ref['key'],project_root=self.root)
            self.assertEqual(result['data'],expected)
        with self.assertRaises(RestrictedDocument):
            preview(page,allow_files=True,linked=True,project_root=self.root,
                    dynamic=(display['dynamic'],'cover.png'))

    def test_report_cross_project_allows_only_the_original_embedded_assets(self):
        phone = self.phone()
        base = self.path+'/file?turn='+TURN+'&item=item_1&index=0'
        with tempfile.TemporaryDirectory(dir=Path.cwd(),prefix='preview-check-') as temp:
            root = Path(temp)
            doc = root/'report.html'
            (root/'notes.js').write_text('hidden_from_report')
            (root/'photo.png').write_bytes(b'\x89PNG\r\n\x1a\nprivate')
            doc.write_text('<script src="notes.js"></script><img src="photo.png">'
                           '<script>const tab=1</script><img src="data:image/png;base64,iVBORw0KGgo=">')
            msg = {'type':'agentMessage','text':f'[报告](<{doc.as_posix()}>)'}
            with patch.object(self.fixture,'message',msg),patch('mobile.preview_project_roots',return_value=[root]):
                status,data,_ = phone.request(base+'&preview=1&layout=1')
                self.assertEqual((status,data['previewOnly'],data['resources']),(200,True,[]))
                display = data['display']
                self.assertIn('const tab=1',display['html'])
                self.assertNotIn('dynamic',display)
                self.assertEqual(phone.request(base+'&preview=1&dynamic='+'a'*16,extra={'X-Report-Path':'photo.png'})[0],404)
                self.assertFalse(display['sources'])
                self.assertNotIn('photo.png',str(display))
                self.assertEqual(len(display['assets']),1)
                self.assertEqual(phone.request(base)[0],404)

    def test_visualize_marker_is_an_in_place_report_and_uses_the_same_attachment_index(self):
        home = self.root/'.codex'
        doc = home/'visualizations/2026/12/20'/SID/'chart (1).html'
        doc.parent.mkdir(parents=True,exist_ok=True)
        doc.write_text('<button>切换</button><script>let stage=1</script>',encoding='utf8')
        marker = '\ue200visualize\ue202'+json.dumps({'path':doc.as_posix()})+'\ue201'
        msg = {'type':'agentMessage','id':'item_1','text':marker}
        source = {'data':[{'id':TURN,'status':'completed','items':[msg]}]}
        def render(**kwargs):
            return page_view(source,**kwargs)['turns'][0]['messages'][0]
        with patch.object(Path,'open',side_effect=AssertionError('timeline opened a visualization')):
            self.assertEqual(render()['text'],'交互图')
            self.assertEqual(render()['files'],['交互图'])
        named = '\ue200visualize\ue202'+json.dumps({'path':str(doc),'title':'闭眼对比','mode':'wide'})+'\ue201'
        msg['text'] = '📊 [来源](https://example.org)\n\n'+marker+'\n\n见'+named+'和[说明](notes.md)'
        row = render()
        self.assertEqual(row['text'],'📊 来源\n\n交互图\n\n见闭眼对比和说明')
        self.assertEqual(row['files'],['来源','交互图','闭眼对比','说明'])
        self.assertEqual([(row['text'][a:b],i) for a,b,i in row['fileSpans']],
                         [(name,i) for i,name in enumerate(row['files'])])
        self.assertEqual(row['fileHints'][1:3],[{'kind':'document','format':'HTML','visualization':True}]*2)
        for view in (row,render(read_only=True)):
            self.assertNotIn('chart (1)',str(view))
        self.assertNotIn('fileHints',render(read_only=True))
        phone = self.phone()
        base = self.path+'/file?turn='+TURN+'&item=item_1&index=1&preview=1&layout=1'
        with patch.object(self.server,'codex_home',home), patch.object(self.fixture,'message',msg):
            status, data, _ = phone.request(base)
            self.assertEqual(status,200)
            self.assertIn('let stage=1',data['display']['html'])
            self.assertEqual(phone.request(base+'&path=other.html')[0],400)
            with patch.object(self.server,'read_only',True):
                self.assertEqual(phone.request(base)[0],403)
            other = doc.parent.parent/'different-thread'/doc.name
            other.parent.mkdir()
            other.write_text('<h1>private</h1>')
            msg['text'] = msg['text'].replace(doc.as_posix(),other.as_posix())
            self.assertEqual(phone.request(base)[0],404)
            doc.unlink()
            self.assertEqual(phone.request(base.replace('index=1','index=2'))[0],404)

    def test_visualize_examples_and_incomplete_or_invalid_markers_are_inert(self):
        start = '\ue200visualize\ue202'
        good = start+'{"path":"C:/local/demo.html"}\ue201'
        code = '~~~txt\n'+good+'\n~~~\n`'+good+'`'
        for item in ({'type':'agentMessage','text':code},
                     {'type':'userMessage','content':[{'type':'text','text':good}]}):
            item['id']='m'
            row = page_view({'data':[{'id':TURN,'status':'completed','items':[item]}]})['turns'][0]['messages'][0]
            self.assertEqual(row['files'],[])
            self.assertEqual(row['text'],code if item['type']=='agentMessage' else good)
        for raw in (good[:-1], good[:-6], start+'{bad json}\ue201',start+'[]\ue201',
                    *(start+json.dumps({'path':p})+'\ue201' for p in
                      (None,'https://example.org/local/page.html','//server/local/page.html',
                       'C:/local/secret.txt','../local/page.html','local/\x00.html','local/\ud800.html'))):
            msg = {'type':'agentMessage','text':raw+'\n[保留](notes.md)','id':'item_1'}
            row = page_view({'data':[{'id':TURN,'status':'inProgress','items':[msg]}]})['turns'][0]['messages'][0]
            self.assertEqual(row['files'],['保留'])
            self.assertNotIn('local/',row['text'])
            self.assertNotIn(start,row['text'])
            self.assertTrue(row['text'].endswith('\n保留'))
            self.assertEqual(row['fileSpans'],[[len(row['text'])-2,len(row['text']),0]])

    def test_dated_visualization_links_require_the_current_thread_even_with_broad_cwd(self):
        home = self.root/'.codex'
        sub = 'visualizations/2026/12/25/'+SID+'/报告.html'
        doc = home/sub
        doc.parent.mkdir(parents=True)
        doc.write_text('<h1>报告</h1>',encoding='utf8')
        thread = self.fixture.thread(SID)
        targets = [doc.as_posix(),'.codex/'+sub,'~/.codex/'+sub]
        if os.name=='nt':
            targets.append('/'+doc.as_posix())
        for target in targets:
            msg = {'type':'agentMessage','text':f'[打开](<{target}?v=1#结果>)'}
            self.assertEqual(attachment(thread,msg,0,home,preview_roots=lambda:[])[2],doc)
        other = doc.parent.parent/'another-thread'/'报告.html'
        other.parent.mkdir()
        other.write_text('<b>restricted</b>')
        for target in (other.as_posix(),'.codex/'+sub.replace(SID,'another-thread')):
            msg = {'type':'agentMessage','text':f'[打开](<{target}>)'}
            with self.assertRaises(KeyError):
                attachment(thread,msg,0,home,preview_roots=lambda:[self.root])

    def test_report_video_requires_the_exact_authorized_media_reference(self):
        phone=self.phone()
        base=self.path+'/file?turn='+TURN+'&item=item_1&index=0'
        movie=b'\0\0\0\x18ftypmp42'+b'\0'*16
        (self.root/'sample.mp4').write_bytes(movie)
        (self.root/'fake.mp4').write_bytes(b'<html>not a video</html>')
        (self.root/'clips.html').write_text(
            '<video><source src="sample.mp4"></video><a href="fake.mp4">broken</a>'
            '<video src="data:video/mp4;base64,'+base64.b64encode(movie).decode()+'"></video>'
            '<video src="../other.mp4"></video><video src="https://example.org/clip.mp4"></video>',
            encoding='utf8')
        with patch.object(self.fixture,'message',{'type':'agentMessage','text':'[clips](clips.html)'}):
            status,result,_=phone.request(base+'&preview=1')
            self.assertEqual(status,200)
            self.assertEqual([r['kind'] for r in result['resources']],['video']*3)
            first,bad,last=[base+'&resource='+r['key'] for r in result['resources']]
            self.assertEqual(Phone(phone.port).request(first+'&video=1')[0],401)
            self.assertEqual(phone.request(first+'&video=1&image=1')[0],400)
            self.assertEqual(phone.request(first+'&video=1&path=sample.mp4')[0],400)
            self.assertEqual(phone.request(first+'&image=1')[0],404)
            self.assertEqual(phone.request(bad+'&video=1')[0],404)
            for url in (first,last):
                with closing(http.client.HTTPConnection('127.0.0.1',phone.port)) as conn:
                    conn.request('GET',url+'&video=1',headers=phone.headers)
                    response=conn.getresponse()
                    self.assertEqual((response.status,response.getheader('Content-Type'),response.read()),(200,'video/mp4',movie))

    def test_linked_preview_restricts_source_scope_and_download(self):
        phone = self.phone()
        url = self.path+'/file?turn='+TURN+'&item=item_1&index=0'
        def check_link(target, expected, *, user=False, anchor=''):
            link = f'[file]({target.as_posix()}{anchor})'
            msg = ({'type':'userMessage','content':[{'type':'text','text':link}]} if user else
                   {'type':'agentMessage','text':link})
            with patch.object(self.fixture,'message',msg):
                status, data, _ = phone.request(url+'&preview=1')
                self.assertEqual(status,expected,target.name)
                if expected == 200:
                    self.assertTrue(data['previewOnly'])
                    self.assertEqual(data['text'],'原文')
                    self.assertEqual(phone.request(url+'&preview=1&image=1')[0],400)
                    self.assertEqual(phone.request(url+'&preview=1&path=unused')[0],400)
                else:
                    self.assertNotIn('原文',str(data))
                    self.assertNotIn(str(target),str(data))
                self.assertEqual(phone.request(url)[0],404)
        with tempfile.TemporaryDirectory(dir=Path.cwd(),prefix='preview-check-') as temp:
            base = Path(temp)
            home, project = base/'.codex', base/'项目 B'
            home.mkdir()
            project.mkdir()
            (project/'.hidden').mkdir()
            agents = home/'AGENTS.md'
            report = project/'总结.md'
            blocked = [home/'notes.md',project/'credentials.txt',project/'config.json',
                       project/'.hidden'/'普通.md',base/'未登记.md',project/'passwords.csv']
            for target in [agents,report,*blocked]:
                target.write_text('原文',encoding='utf8')
            with patch.object(self.server,'codex_home',home), patch('mobile.preview_project_roots',return_value=[project]):
                check_link(agents,200,anchor='#L23')
                check_link(report,200)
                check_link(agents,404,user=True)
                check_link(report,404,user=True)
                for target in blocked:
                    check_link(target,404)
                check_link(project/'..'/project.name/'总结.md',404)
                hardlink = project/'副本.md'
                hardlink.hardlink_to(report)
                check_link(hardlink,404)
                check_link(report,404)
            with patch.object(self.fixture,'message',{'type':'agentMessage','text':'[file](not-there.md)'}):
                status, data, _ = phone.request(url+'&preview=1')
                self.assertEqual(status,404)
                self.assertIn('移动或删除',data['error'])

    def test_work_images_survive_cleanup_and_keep_their_original_order(self):
        phone = self.phone()
        photos = [(Path(__file__).parents[1]/'web'/name).read_bytes() for name in ('icon.png','icon-512.png')]
        with tempfile.TemporaryDirectory() as tmp:
            home = Path(tmp)
            log = home/'sessions'/('rollout-sample-'+SID+'.jsonl')
            log.parent.mkdir()
            source = self.root/'.build'/'已清理'/'截图.png'
            thread = dict(self.fixture.thread(SID),path=str(log))
            item = {'id':'item_1','type':'imageView','path':str(source),'startedAtMs':100,'completedAtMs':200}
            meta = {'turn_id':TURN}
            def record(kind, **fields):
                return {'type':'response_item','payload':{'type':kind,'call_id':'call_1',
                        'internal_chat_message_metadata_passthrough':meta,**fields}}
            def view(key):
                return {'type':'event_msg','payload':{'type':'item_completed','thread_id':SID,'turn_id':TURN,
                        'started_at_ms':100,'completed_at_ms':200,'item':{'type':'ImageView','id':key,'path':source.as_uri()}}}
            outputs = [{'type':'input_image','image_url':'data:image/png;base64,'+base64.b64encode(b).decode()}
                       for b in photos]
            rows = [record('custom_tool_call',name='exec'),view('other'),{'type':'token_usage_record'},
                    view('item_1'),record('custom_tool_call_output',output=[outputs[0],{'type':'input_text',
                    'text':'must not reach the phone'},outputs[1]])]
            def encode(events):
                return b''.join(json.dumps(e,separators=(',',':')).encode()+b'\n' for e in events)
            url = self.path+'/file?turn='+TURN+'&item=item_1&index=0'
            def get(suffix='&image=1'):
                with closing(http.client.HTTPConnection('127.0.0.1',phone.port)) as conn:
                    conn.request('GET',url+suffix,headers=phone.headers)
                    response = conn.getresponse()
                    return response.status, response.getheader('Content-Type'), response.read()
            with patch.object(self.fixture,'thread',return_value=thread), patch.object(self.fixture,'message',item), \
                    patch.object(self.server,'codex_home',home):
                log.write_bytes(encode(rows[:-1]))
                self.assertEqual(get()[0],404)
                with log.open('ab') as stream:
                    stream.write(encode(rows[-1:]))
                for suffix in ('&image=1',''):
                    status, kind, raw = get(suffix)
                    self.assertEqual(status,200)
                    self.assertEqual(kind,'image/png')
                    self.assertEqual(raw,photos[1])
                self.assertFalse(source.exists())
                self.assertEqual(phone.request(url+'&check=1')[1],{'available':True})
                self.assertEqual(phone.request(url.replace('index=0','index=1')+'&image=1')[0],404)
                self.assertEqual(Phone(phone.port).request(url+'&image=1')[0],401)
                with patch.object(self.server,'read_only',True):
                    self.assertEqual(get()[0],403)
                with patch.object(self.fixture,'message',dict(item,type='agentMessage',text=f'![x]({source})')):
                    self.assertEqual(get()[0],404)
                for mismatch in (dict(id='another'),dict(path=str(source.parent/'别的.png')),dict(completedAtMs=201)):
                    with patch.dict(item,mismatch):
                        self.assertEqual(get()[0],404)
                original = encode(rows)
                for bad in (original.replace(SID.encode(),str(uuid.uuid4()).encode()),
                            original.replace(TURN.encode(),str(uuid.uuid4()).encode()),
                            original.replace(b'call_1',b'call_2',1),
                            original.replace(b'"input_image"',b'"input_audio"',1),
                            original.replace(b'custom_tool_call_output',b'function_call_output'),
                            original.replace(b'item_1',b'other1'),
                            encode(rows[:-1]+[record('custom_tool_call_output',output=[outputs[0]])]),
                            encode(rows[:-1]+[record('custom_tool_call_output',output=[outputs[0],
                                  {'type':'input_image','image_url':'data:image/png;base64,QUJD'}])])):
                    log.write_bytes(bad)
                    self.assertEqual(get()[0],404)

                # A continued conversation can have a new segment and a bounded
                # prefix of an older one. Both belong to the same account.
                segment=log.with_name('rollout-later-'+SID+'_'+str(uuid.uuid4())+'.jsonl')
                meta={'id':SID,'session_id':SID,'creator_user_id':'u','creator_account_id':'a','account_scoped':True}
                def header(**fields):
                    return encode([{'type':'session_meta','payload':dict(meta,**fields)}])
                mixed=encode([rows[0],{'type':'event_msg','payload':{'type':'item_completed',
                    'turn_id':TURN,'thread_id':SID,'item':{'type':'FileChange'}}},*rows[1:]])
                source=self.root/'.draft-renders'/'临时.png'
                item['path']=str(source)
                mixed=mixed.replace((self.root/'.build'/'已清理'/'截图.png').as_uri().encode(),source.as_uri().encode())
                thread['path']=str(segment)
                segment.write_bytes(header()+mixed)
                self.assertEqual(get()[2],photos[1])
                prefix=header()+mixed
                log.write_bytes(prefix+encode([{'type':'token_usage_record'}]))
                def continuation(limit,tid=SID,**fields):
                    segment.write_bytes(header(history_base={'thread_id':tid,'end_byte_offset':limit},**fields))
                continuation(len(prefix))
                self.assertEqual(get()[2],photos[1])
                continuation(len(prefix)-1)
                self.assertEqual(get()[0],404)
                continuation(len(header()))
                self.assertEqual(get()[0],404)
                continuation(len(prefix),str(uuid.uuid4()))
                self.assertEqual(get()[0],404)
                continuation(len(prefix),creator_account_id='other')
                self.assertEqual(get()[0],404)
                segment.write_bytes(header(id=str(uuid.uuid4()))+mixed)
                self.assertEqual(get()[0],404)
                source.parent.mkdir()
                source.write_bytes(photos[0])
                segment.write_bytes(header())
                self.assertEqual(get()[0],404)

    def test_external_image_only_uses_a_verified_same_turn_snapshot(self):
        phone = self.phone()
        first, last = [(Path(__file__).parents[1]/'web'/n).read_bytes() for n in ('icon.png','icon-512.png')]
        with tempfile.TemporaryDirectory() as tmp:
            home = Path(tmp)
            log = home/'sessions'/('rollout-sample-'+SID+'.jsonl')
            log.parent.mkdir()
            thread = dict(self.fixture.thread(SID),path=str(log))
            source = home/'another project'/'效果 1.png'
            source.parent.mkdir()
            source.write_bytes(b'never serve the external file')
            def batch(key,stamp,png):
                meta = {'turn_id':TURN}
                def response(kind,**fields):
                    return {'type':'response_item','payload':{'type':kind,'call_id':'call_'+key,
                            'internal_chat_message_metadata_passthrough':meta,**fields}}
                return [response('custom_tool_call',name='exec'),
                        {'type':'event_msg','payload':{'type':'item_completed','thread_id':SID,'turn_id':TURN,
                         'started_at_ms':stamp-5,'completed_at_ms':stamp,
                         'item':{'type':'ImageView','id':key,'path':source.as_uri()}}},
                        response('custom_tool_call_output',output=[{'type':'input_image',
                            'image_url':'data:image/png;base64,'+base64.b64encode(png).decode()}])]
            events = batch('earlier',100,first)+batch('item_1',200,last)
            def save(rows):
                log.write_bytes(b''.join(json.dumps(row).encode()+b'\n' for row in rows))
            save(events)
            view = {'type':'imageView','id':'item_1','path':str(source),'startedAtMs':195,'completedAtMs':200}
            msg = {'type':'agentMessage','id':'item_1','phase':'final_answer','startedAtMs':250,
                   'text':f'![result](<{source.as_posix()}>)'}
            url = self.path+'/file?turn='+TURN+'&item=item_1&index=0'
            def read(item, suffix='&image=1'):
                with patch.object(self.fixture,'message',item), closing(http.client.HTTPConnection('127.0.0.1',phone.port)) as conn:
                    conn.request('GET',url+suffix,headers=phone.headers)
                    res=conn.getresponse()
                    return res.status,res.read()
            with patch.object(self.fixture,'thread',return_value=thread),patch.object(self.server,'codex_home',home), \
                    patch('phone_files.tempfile.gettempdir',return_value=str(home/'tmp')):
                for item in (view,msg):
                    status,data=read(item)
                    self.assertEqual(status,200)
                    self.assertEqual(data,last)
                source.unlink()
                self.assertEqual(read(msg,''),(200,last))
                self.assertEqual(read(dict(msg,startedAtMs=150)),(200,first))
                for different in (dict(view,id='item_1',completedAtMs=201),dict(msg,startedAtMs=99),
                                  dict(msg,startedAtMs=None),dict(msg,phase='commentary'),
                                  dict(msg,text=f'![x](<{home.as_posix()}/{source.name}>)'),
                                  dict(msg,type='userMessage',content=[{'type':'localImage','path':str(source)}])):
                    self.assertEqual(read(different)[0],404)
                self.assertEqual(Phone(phone.port).request(url+'&image=1')[0],401)
                with patch.object(self.server,'read_only',True):
                    self.assertEqual(read(view)[0],403)
                with patch.dict(events[-1]['payload'],call_id='other'):
                    save(events)
                    self.assertEqual(read(msg)[0],404)
                for field in ('thread_id','turn_id'):
                    with patch.dict(events[-2]['payload'],{field:str(uuid.uuid4())}):
                        save(events[3:])
                        self.assertEqual(read(msg)[0],404)
                save([])
                self.assertEqual(read(view)[0],404)
                self.assertEqual(read(msg)[0],404)

    def test_attachment_diagnostics_distinguish_failures_without_exposing_paths(self):
        phone = self.phone()
        base = self.path+'/file?turn='+TURN+'&item=item_1&index='
        name = 'personal-name-not-for-diagnostics.png'
        item = {'type':'agentMessage','id':'item_1','text':f'![x]({name}) [x](../{name}) [x](notes.txt)'}
        (self.root/'notes.txt').write_text('abc',encoding='utf-8')
        with patch.object(self.fixture,'message',item):
            for i,code in ((0,'missing_file'),(1,'outside_project'),(2,'not_image'),(3,'attachment_changed')):
                status,body,_=phone.request(base+str(i)+'&image=1')
                self.assertEqual(status,404)
                self.assertEqual(body.get('code'),code)
                self.assertNotIn(name,str(body))
                self.assertNotIn(str(self.root),str(body))
            with patch.object(self.fixture,'item',side_effect=PermissionError(name)):
                status,body,_=phone.request(base+'0&image=1')
                self.assertEqual((status,body.get('code')),(403,'read_denied'))
                self.assertNotIn(name,str(body))
            with patch.object(self.fixture,'item',side_effect=KeyError(name)):
                self.assertEqual(phone.request(base+'0&image=1')[1]['code'],'attachment_changed')
            with closing(http.client.HTTPConnection('127.0.0.1',phone.port)) as conn:
                conn.request('GET',base+'0&image=1',headers={**phone.headers,'Accept':'text/html'})
                response=conn.getresponse()
                page=response.read().decode('utf-8')
                self.assertEqual(response.status,404)
                self.assertIn('找不到原文件',page)
                self.assertNotIn(name,page)

    def test_audio_and_video_play_in_place_with_single_byte_ranges(self):
        phone = self.phone()
        base = self.path+'/file?turn='+TURN+'&item=item_1&index='
        def get(index,query='&play=1',byte_range=None,login=True):
            headers = dict(phone.headers) if login else {}
            if byte_range is not None:
                headers['Range'] = byte_range
            with closing(http.client.HTTPConnection('127.0.0.1',phone.port)) as conn:
                conn.request('GET',base+str(index)+query,headers=headers)
                res = conn.getresponse()
                return res.status,res.headers,res.read()
        wav = b'RIFF'+b'0000WAVE'+bytes(range(256))*600
        (self.root/'sample.WAV').write_bytes(wav)
        (self.root/'voice.mp3').write_bytes(b'ID3'+bytes(34))
        (self.root/'film.mp4').write_bytes(b'\x00\x00\x00\x10ftypisom'+bytes(132))
        (self.root/'wrong.mp4').write_bytes(b'<html>not video</html>')
        (self.root/'media-note.txt').write_text('text',encoding='utf8')
        msg = {'id':'item_1','type':'agentMessage','text':'[听](sample.WAV) [音频](voice.mp3) [看](film.mp4) '
               '[损坏](wrong.mp4) [文档](media-note.txt) [外部](https://example.org/film.mp4)'}
        with patch.object(self.fixture,'message',msg):
            hints = phone.request(self.path)[1]['turns'][0]['messages'][0]['fileHints']
            self.assertEqual([h['kind'] for h in hints],['audio','audio','video','video','document','link'])
            self.assertEqual(get(0,login=False)[0],401)
            status,headers,body = get(0)
            self.assertEqual((status,headers['Content-Type'],body),(200,'audio/wav',wav))
            self.assertTrue(headers['Content-Disposition'].startswith('inline;'))
            self.assertEqual(headers['Accept-Ranges'],'bytes')
            self.assertEqual(headers['Cache-Control'],'no-store')
            self.assertTrue(get(0,'')[1]['Content-Disposition'].startswith('attachment;'))
            for value,start,end in [('0-1',0,2),('65530-131076',65530,131077),('10-',10,len(wav)),
                                     ('-13',len(wav)-13,len(wav)),('12-999999',12,len(wav))]:
                status,headers,body = get(0,byte_range='bytes='+value)
                self.assertEqual((status,body),(206,wav[start:end]))
                self.assertEqual(headers['Content-Length'],str(end-start))
                self.assertEqual(headers['Content-Range'],f'bytes {start}-{end-1}/{len(wav)}')
            for value in ('bytes=20-2','bytes=0-1,4-5','bytes=-0','bytes=-','bytes=999999-','invalid'):
                status,headers,body = get(0,byte_range=value)
                self.assertEqual((status,headers['Content-Range'],body),(416,f'bytes */{len(wav)}',b''))
            self.assertEqual(get(1)[1]['Content-Type'],'audio/mpeg')
            self.assertEqual(get(2)[1]['Content-Type'],'video/mp4')
            self.assertEqual(get(3)[0],415)
            self.assertEqual(get(4)[0],400)
            self.assertEqual(get(5)[0],400)
            for extra in ('&play=0','&play=1&image=1','&play=1&check=1','&play=1&preview=1','&play=1&path=film.mp4'):
                self.assertEqual(get(0,extra)[0],400)

    def test_history_attachment_on_click_and_304(self):
        phone = self.phone()
        status, page, headers = phone.request(self.path)
        self.assertEqual(status, 200)
        self.assertEqual(page['turns'][0]['messages'][0]['files'], ['结果'])
        self.assertEqual(page['next'], 'older')
        self.assertEqual(phone.request(self.path + '?cursor=older')[1]['turns'][0]['id'], 'old')
        self.assertEqual(phone.request(self.path, extra={'If-None-Match':headers['ETag']})[0], 304)
        data = os.urandom(291)
        (self.root / 'sample.txt').write_bytes(data)
        with closing(http.client.HTTPConnection('127.0.0.1', phone.port)) as conn:
            conn.request('GET', self.path + '/file?turn=' + TURN + '&item=item_1&index=0', headers=phone.headers)
            response = conn.getresponse()
            self.assertEqual(response.read(), data)
            self.assertTrue(response.getheader('Content-Disposition').startswith('attachment;'))

    def test_list_and_deep_link_show_the_same_title_without_exposing_paths(self):
        phone = self.phone()
        row = {'id': SID, 'name': '  测试计划\n第二行  ', 'updatedAt': 1775100000, 'createdAt': 1750000010,
               'cwd': 'private-folder', 'preview': 'private preview'}
        with patch.object(self.fixture, 'list', return_value=([row], None), create=True), \
                patch.object(self.fixture, 'thread', return_value=row):
            listing = phone.request('/api/threads')[1]['threads']
            self.assertEqual(listing, [{'id':SID, 'title':'测试计划 第二行', 'updatedAt':1775100000, 'createdAt':1750000010}])
            page = phone.request(self.path)[1]
            self.assertEqual(page['title'], listing[0]['title'])
            self.assertNotIn('private', json.dumps(page))
            self.assertNotIn('title', phone.request(self.path+'?cursor=older')[1])

    def test_rename_validates_title_owner_and_last_seen_name(self):
        path = self.path+'/rename'
        body = {'previous':'原会话','title':'  周末  🧭  '}
        self.assertEqual(Phone(self.server.server_port).request(path,body)[0],401)
        phone = self.phone()
        row = {'id':SID,'preview':'原会话'}
        def rename(sid, title):
            self.assertEqual(sid,SID)
            row['name'] = title
        with patch.object(self.fixture,'lock',threading.RLock(),create=True), \
                patch.object(self.fixture,'rename',side_effect=rename,create=True) as change, \
                patch.object(self.fixture,'thread',side_effect=lambda sid: {SID:row}[sid]):
            self.assertEqual(phone.request(path,body,extra={'X-CSRF-Token':'bad'})[0],403)
            with patch.object(self.server,'read_only',True):
                self.assertEqual(phone.request(path,body)[0],403)
            self.assertEqual(phone.request(path.replace(SID,TURN),body)[0],404)
            for invalid in ('',' \t ','甲\n乙','aa\x00bb','名'*101,False,None,[]):
                self.assertEqual(phone.request(path,{**body,'title':invalid})[0],400)
            for bad in ({'title':'新名称'},{**body,'sid':TURN},{**body,'previous':0}):
                self.assertEqual(phone.request(path,bad)[0],400)
            change.assert_not_called()
            for _ in range(2):
                self.assertEqual(phone.request(path,body)[:2],(200,{'title':'周末 🧭'}))
            change.assert_called_once()
            self.assertEqual(phone.request(self.path)[1]['title'],'周末 🧭')
            row['name']='电脑已更名'
            status,data,_ = phone.request(path,body)
            self.assertEqual((status,data['currentTitle']),(409,'电脑已更名'))
            change.assert_called_once()
            self.assertEqual(phone.request(path,{**body,'previous':'电脑已更名'})[0],200)
            self.assertEqual(change.call_count,2)

    def test_login_rejection_is_actionable_without_disclosing_account(self):
        phone = Phone(self.server.server_port)
        try:
            status, first, _ = phone.request('/api/login', {'username':'nobody','password':'wrong'})
            self.assertEqual(status, 403)
            self.assertIn('还可尝试 4 次', first['error'])
            self.assertNotIn('smoke', json.dumps(first))
        finally:
            phone.login('fixture-only')

    def test_file_missing_returns_a_readable_error_page(self):
        phone = self.phone()
        with closing(http.client.HTTPConnection('127.0.0.1', phone.port)) as conn:
            conn.request('GET', self.path + '/file?turn=' + TURN + '&item=item_1&index=9',
                         headers={**phone.headers, 'Accept':'text/html'})
            response = conn.getresponse()
            self.assertEqual(response.status, 404)
            self.assertIn('text/html', response.getheader('Content-Type'))
            self.assertIn('电脑', response.read().decode('utf-8'))
            self.assertEqual(response.getheader('Cache-Control'), 'no-store')

    def test_unavailable_approval_fails_closed(self):
        phone = self.phone()
        self.assertEqual(phone.request(self.path + '/requests')[0], 503)
        self.assertEqual(phone.request(self.path + '/decide', {'choice':'accept','fingerprint':'0'*64})[0], 503)
        self.assertEqual(phone.request('/api/raw', {'method':'turn/start'})[0], 404)

    def test_phone_approval_request_and_duplicate_decision(self):
        bridge = ApprovalBridge('test-instance')
        view = {'id':SID, 'host':'local', 'connected':True, 'turns':[{'id':TURN}],
                'requests':[{'id':'test-7', 'method':'item/permissions/requestApproval',
                             'supported':True, 'params':{'permissions':{'network':{'enabled':True}}}}]}
        decisions = []
        def upstream(path, body=None, session=None):
            if path == '/api/auth':
                return {'instanceId':'test-instance','passwordless':False,'cookieName':'codex_mobile_session_test'}, ''
            if path == '/api/login':
                return {'csrf':'fixture-only'}, 'codex_mobile_session_test=fixture; HttpOnly'
            self.assertEqual(session, ('codex_mobile_session_test=fixture','fixture-only'))
            if body is not None:
                decisions.append(body)
                return {}, ''
            return view, ''
        with patch.object(self.server, 'approval', bridge), patch.object(bridge, '_http', side_effect=upstream):
            phone = self.phone()
            self.assertEqual(phone.request('/api/approval-login', {'username':'test','password':'fixture'})[0], 200)
            status, page, _ = phone.request(self.path + '/requests')
            self.assertEqual(status, 200)
            row = page['requests'][0]
            self.assertEqual(decisions, [])
            self.assertEqual(row['choices'], ['accept','decline'])
            body = {'fingerprint':row['fingerprint'], 'choice':'decline'}
            self.assertEqual(phone.request(self.path+'/decide',body)[1]['status'], 'accepted')
            self.assertEqual(phone.request(self.path+'/decide',body)[1]['status'], 'accepted')
            self.assertEqual(decisions, [{'requestId':'test-7','response':{'decision':'decline'}}])

    def test_desktop_mode_follows_the_host_even_when_the_list_has_not_changed(self):
        items = [{'id':SID, 'title':'one','updatedAt':10}]
        with patch.object(self.fixture,'list',return_value=(items,None),create=True), \
             patch.object(self.fixture,'desktop_mode',return_value='shared',create=True) as mode:
            visitor = Phone(self.server.server_port)
            self.assertNotIn('desktopMode',visitor.request('/api/auth')[1])
            mode.assert_not_called()
            phone = self.phone()
            self.assertEqual(phone.request('/api/auth')[1]['desktopMode'],'shared')
            headers={'A-IM':'roamdeck'}
            first = phone.request('/api/threads', extra=headers)
            self.assertEqual(first[1]['desktopMode'],'shared')
            headers['If-None-Match']=first[2]['ETag']
            self.assertEqual(phone.request('/api/threads', extra=headers)[0],304)
            mode.return_value='independent'
            status, body, _ = phone.request('/api/threads', extra=headers)
            self.assertIn(status,(200,226))
            self.assertEqual(body['desktopMode'],'independent')
            for value in ('starting','stopped','missing'):
                mode.return_value=value
                self.assertEqual(phone.request('/api/threads')[1]['desktopMode'],value)
            mode.side_effect=OSError('private details')
            self.assertEqual(phone.request('/api/threads')[1]['desktopMode'],'unknown')

    def test_accepted_sends_keep_their_time_until_the_transcript_catches_up(self):
        with tempfile.TemporaryDirectory() as tmp:
            db = Receipts(Path(tmp))
            op = str(uuid.uuid4())
            payload = ['send','body must stay private']
            with patch('chat.time.time',return_value=345.125):
                db.submit(SID,op,payload,lambda:None)
            reopened=Receipts(Path(tmp))
            self.assertEqual(reopened.sent_times([SID]),{SID:345.125})
            reopened.submit(SID,op,payload,lambda:self.fail('replayed'))
            reopened.submit(SID,str(uuid.uuid4()),['respond','fp','turn','command','accept'],lambda:None)
            reopened.submit(SID,str(uuid.uuid4()),['interrupt','turn'],lambda:None)
            with self.assertRaises(NotSent):
                reopened.submit(SID,str(uuid.uuid4()),['send','rejected'],Mock(side_effect=NotSent('no')))
            self.assertEqual(reopened.sent_times([SID]),{SID:345.125})
            self.assertNotIn(payload[1].encode(),reopened.path.read_bytes())
            with patch('chat.time.time',return_value=400.5):
                reopened.submit(SID,str(uuid.uuid4()),['steer','turn','ok'],lambda:None)
            with patch.object(self.server,'receipts',reopened), \
                 patch.object(self.fixture,'list',return_value=([{'id':SID,'updatedAt':700}],None),create=True):
                row=self.phone().request('/api/threads')[1]['threads'][0]
                self.assertEqual(row['sentAt'],400.5)
                self.assertNotIn('replyTurn',row)

    def test_idempotence_across_threads_restart_and_uncertain_disposition(self):
        # Keep this test's successful send out of the shared gateway's sidebar.
        root = Path(self.enterContext(tempfile.TemporaryDirectory()))
        db = Receipts(root)
        op = str(uuid.uuid4())
        calls = []
        def send():
            return db.submit(SID, op, ['send','hello'], lambda: calls.append(1))
        with concurrent.futures.ThreadPoolExecutor(4) as pool:
            list(pool.map(lambda _: send(), range(4)))
        self.assertEqual(calls, [1])
        recovered = Receipts(root)
        self.assertEqual(recovered.submit(SID, op, ['send','hello'], lambda: calls.append(2)), 'accepted')
        with self.assertRaises(Conflict):
            recovered.submit(SID, op, ['send','other'], lambda: calls.append(3))
        unknown = str(uuid.uuid4())
        def disconnected():
            raise ConnectionError()
        with self.assertRaises(ConnectionError):
            db.submit(SID, unknown, 'test', disconnected)
        self.assertEqual(Receipts(root).submit(SID, unknown, 'test', lambda: calls.append(4)), 'unknown')
        self.assertEqual(calls, [1])

    def test_interruption_needs_a_recorded_end(self):
        for end, confirmed in ((None,False),(0,False),(100,True)):
            turn = {'id':TURN,'status':'interrupted','completedAt':end,'items':[]}
            view = page_view({'data':[turn]})['turns'][0]
            self.assertEqual(view['ended'],confirmed)

    def test_running_model_uses_this_turn_and_only_its_applied_settings(self):
        phone = self.phone()
        with tempfile.TemporaryDirectory() as tmp, patch.object(self.server,'codex_home',Path(tmp)):
            path = Path(tmp)/'sessions'/('rollout-sample-'+SID+'.jsonl')
            path.parent.mkdir()
            row = {'id':SID,'path':str(path),'model':'next-model','reasoningEffort':'low'}
            turn = {'id':TURN,'status':'inProgress','items':[]}
            def append(kind, **payload):
                with path.open('ab') as out:
                    out.write(json.dumps({'type':kind,'payload':payload}).encode()+b'\n')
            def settings(tier, sid=SID):
                append('event_msg',type='thread_settings_applied',thread_id=sid,thread_settings={
                    'model':'current-model','reasoning_effort':'high','service_tier':tier,
                    'cwd':'private-dir','approval_policy':'private-policy'})
            def model(suffix=''):
                code, data, _ = phone.request(self.path+suffix)
                self.assertEqual(code,200)
                self.assertNotIn('private-',str(data))
                return data['turns'][0].get('modelSettings')
            with patch.object(self.fixture,'thread',return_value=row), \
                    patch.object(self.fixture,'turns',return_value={'data':[turn]}):
                settings('priority')
                append('event_msg',type='task_complete',turn_id='previous',completed_at=1,last_agent_message='ok')
                append('event_msg',type='task_started',turn_id=TURN)
                append('turn_context',turn_id='previous',model='stale-model',effort='max')
                self.assertIsNone(model())
                append('turn_context',turn_id=TURN,model='current-model',effort='high',cwd='private-dir')
                append('event_msg',type='item_completed',turn_id=TURN)
                settings('default')  # A setting for the next turn must not replace this turn's speed.
                expected={'model':'current-model','effort':'high','tier':'priority'}
                self.assertEqual(model(),expected)
                self.assertIsNone(model('?cursor=older'))
                with patch.object(self.server,'read_only',True):
                    self.assertIsNone(model())
                append('event_msg',type='task_complete',turn_id=TURN,completed_at=2,last_agent_message='ok')
                self.assertIsNone(model())
                turn['id']='second'
                append('event_msg',type='task_started',turn_id='second')
                append('turn_context',turn_id='second',model='current-model',effort='high')
                self.assertEqual(model(),{**expected,'tier':'default'})
                turn['id']='third'
                append('event_msg',type='task_started',turn_id='third')
                append('turn_context',turn_id='third',model='current-model',effort='high')
                self.assertEqual(model(),{**expected,'tier':'default'})
                settings('ultrafast')  # New sessions can write settings immediately after context.
                self.assertEqual(model(),{**expected,'tier':'ultrafast'})
                append('event_msg',type='item_completed',turn_id='third')
                settings('default')
                self.assertEqual(model(),{**expected,'tier':'ultrafast'})
                turn['id']='last'
                settings('priority','different-thread')
                append('event_msg',type='task_started',turn_id='last')
                append('turn_context',turn_id='last',model='other-model',effort='persistent')
                self.assertEqual(model(),{'model':'other-model','effort':'persistent'})
                append('event_msg',type='item_completed',turn_id='last')
                self.assertEqual(model(),{'model':'other-model','effort':'persistent'})
                append('turn_context',turn_id='last',model='current-model',effort='high')
                self.assertEqual(model(),{**expected,'tier':'default'})
                append('event_msg',type='item_completed',turn_id='last')
                self.assertEqual(model(),{**expected,'tier':'default'})
                # Replacing a log in place can change the launch settings without appending a context.
                path.write_bytes(path.read_bytes().replace(b'"default"',b'"priority"') + b'\n')
                self.assertEqual(model(),expected)
                with patch.dict(row,path=str(path.parent.parent/'elsewhere.jsonl')):
                    self.assertIsNone(model())

    def test_compaction_events_are_scoped_and_history_does_not_duplicate_or_leak_context(self):
        phone = self.phone()
        turn = {'id': TURN, 'status': 'inProgress', 'items': []}
        native = Native('unused')
        inbox = native.shared.inbox
        item = {'id': 'compact-1', 'type': 'contextCompaction', 'startedAtMs': 120000,
                'replacementHistory': 'private replacement', 'summary': 'private summary'}
        def send(method, thread=SID, tid=TURN):
            inbox.receive({'method': method, 'params': {'threadId': thread, 'turnId': tid, 'item': item}})
        def messages(path=''):
            status, page, _ = phone.request(self.path+path)
            self.assertEqual(status, 200)
            self.assertNotIn('private', repr(page))
            return page['turns'][0]['messages']
        with patch.object(self.fixture, 'turns', return_value={'data': [turn]}), \
                patch.object(self.fixture, 'compaction', native.compaction, create=True):
            send('item/started', thread='another')
            send('item/started', tid='other')
            self.assertEqual(messages(), [])
            send('item/started')
            self.assertNotIn('private', repr(inbox.compactions))
            self.assertEqual(messages(), [{'role':'compaction', 'text':'正在压缩上下文…',
                'id':'compact-1', 'state':'inProgress', 'files':[]}])
            self.assertEqual(messages('?cursor=older'), [])
            send('item/completed')
            self.assertEqual(messages()[0]['state'], 'completed')
            turn['items'] = [item]
            self.assertEqual([m['text'] for m in messages()], ['上下文已压缩'])
            item['completedAtMs'] = 125000
            turn['status'] = 'completed'
            inbox.receive({'method':'turn/completed', 'params':{'threadId':SID, 'turn':{'id':TURN}}})
            self.assertIsNone(native.compaction(SID, TURN))
            self.assertEqual([m['text'] for m in messages()], ['上下文已压缩'])
            self.assertEqual([m['text'] for m in messages('?cursor=older')], ['上下文已压缩'])
            inbox.close()
            self.assertFalse(inbox.compactions)

    def test_compaction_order_legacy_checkpoints_and_terminal_states(self):
        item = {'type':'contextCompaction','id':'compact','summary':'not for the phone'}
        def read(state, extra, **times):
            data = {'data':[{'id': TURN, 'status':state, **times, 'items':[
                {'id':'a','type':'agentMessage','text':'之前'}, {**item,**extra},
                {'id':'b','type':'agentMessage','text':'之后'}]}]}
            rows = page_view(data, read_only=True)['turns'][0]['messages']
            self.assertEqual([m['role'] for m in rows], ['codex','compaction','codex'])
            self.assertNotIn('not for the phone', repr(rows))
            return rows[1]['state']
        self.assertEqual(read('completed', {}), 'completed')
        self.assertEqual(read('failed', {'completedAtMs':500}), 'completed')
        self.assertEqual(read('failed', {'status':'failed'}), 'failed')
        self.assertEqual(read('interrupted', {'startedAtMs':300}, completedAt=1), 'interrupted')
        events = Inbox()
        events.receive({'method':'item/started','params':{'threadId':SID,'turnId':TURN,'item':item}})
        events.receive({'method':'turn/started','params':{'threadId':SID,'turn':{'id':'new'}}})
        self.assertFalse(events.compactions)

    def test_finished_event_clears_a_lagging_turn_only_when_ids_match(self):
        phone = self.phone()
        with tempfile.TemporaryDirectory() as tmp, patch.object(self.server,'codex_home',Path(tmp)):
            path = Path(tmp)/'sessions'/('rollout-sample-'+SID+'.jsonl')
            path.parent.mkdir()
            row = {'id':SID,'path':str(path)}
            history = {'data':[{'id':TURN,'status':'interrupted','items':[
                {'id':'tool','type':'commandExecution','status':'inProgress'}]}]}
            with patch.object(self.fixture,'thread',return_value=row), patch.object(self.fixture,'turns',return_value=history):
                for event,turn,expected in [('task_complete','older','inProgress'),('task_complete',TURN,'completed'),
                                            ('turn_aborted',TURN,'interrupted')]:
                    with path.open('a',encoding='utf8') as out:
                        out.write(json.dumps({'type':'event_msg','payload':{'type':event,'turn_id':turn}})+'\n')
                    status,page,_ = phone.request(self.path)
                    self.assertEqual(status,200)
                    self.assertEqual(page['turns'][0]['status'],expected)
                    if expected == 'interrupted':
                        self.assertTrue(page['turns'][0]['ended'])

    def test_completed_file_changes_group_paths_and_read_only_never_gets_diffs(self):
        edits = [
            {'kind':{'type':'update'},'path':str(self.root/'src/main.py'),
             'diff':'--- a/src/main.py\n+++ b/src/main.py\n@@ -1,2 +1,3 @@\n-old\n+new\n+next\n same\n'},
            {'kind':{'type':'add'},'path':'.work/plans.md','diff':'first\nsecond\n'},
            {'kind':{'type':'delete'},'path':'removed.txt','diff':'gone\n'},
            {'kind':{'type':'update'},'path':'src/main.py','diff':'@@ -4 +4 @@\n-before\n+after\n'},
        ]
        edits.extend({'kind':{'type':'add'},'path':path,'diff':'private-text\n'} for path in
                     ('../outside.txt','.git/config','credentials.json','.env','id_rsa','a:b','file.key','//other/share/file'))
        item = {'id':'item_1','type':'fileChange','status':'completed','changes':edits}
        turn = {'id':TURN,'items':[item,{'type':'agentMessage','id':'answer','text':'修改完毕。'}],'status':'completed'}
        data = {'data':[turn]}
        phone = self.phone()
        with patch.object(self.fixture,'turns',return_value=data), patch.object(self.fixture,'message',item):
            status, page, _ = phone.request(self.path)
            self.assertEqual(status,200)
            result = page['turns'][0]['changes']
            self.assertEqual([(r['name'],r['plus'],r['minus']) for r in result],
                             [('src/main.py',3,2),('.work/plans.md',2,0),('removed.txt',0,1)])
            self.assertEqual(result[0]['refs'],[['item_1',0],['item_1',3]])
            self.assertNotIn('before',json.dumps(page))
            self.assertNotIn('private-text',json.dumps(page))
            self.assertNotIn(str(self.root),str(page))
            query = self.path+'/changes?turn='+TURN+'&item=item_1&index='
            self.assertEqual(Phone(self.server.server_port).request(query+'0')[0],401)
            status, report, _ = phone.request(query+'0')
            self.assertEqual(status,200)
            self.assertEqual(report['name'],'src/main.py')
            self.assertTrue(report['diff'].startswith('@@'))
            self.assertIn('+new',report['diff'])
            self.assertEqual(phone.request(query+'1')[1]['diff'],'+first\n+second')
            self.assertEqual(phone.request(query+'2')[1]['diff'],'-gone')
            self.assertEqual(phone.request(query+'4')[0],404)
            self.assertEqual(phone.request(query+'0&path=x')[0],400)
            self.assertEqual(phone.request(query+'0&index=1')[0],400)
            self.assertEqual(phone.request(query+'0',{})[0],400)
            with patch.object(self.server,'read_only',True):
                self.assertEqual(phone.request(query+'0')[0],403)
            for state in ('failed','declined','inProgress'):
                with patch.dict(item,status=state):
                    self.assertNotIn('changes',phone.request(self.path)[1]['turns'][0])
                    self.assertEqual(phone.request(query+'0')[0],404)
            with patch.dict(turn,status='inProgress'):
                self.assertNotIn('changes',phone.request(self.path)[1]['turns'][0])
            self.assertNotIn('changes',page_view(data,cwd=str(self.root),read_only=True)['turns'][0])

    def test_activity_steps_use_public_summary_only_on_request(self):
        reason = {'type':'reasoning','id':'item_1','summary':['**核对日期**','先检查每段行程。'],'content':['private']}
        work = {'id':'run','type':'commandExecution','command':'private','aggregatedOutput':'private',
                'commandActions':[{'type':'read','path':'private'}],'durationMs':1317,'status':'completed'}
        turn = {'id':TURN,'status':'inProgress','items':[reason,work,
                {'id':'next','type':'fileChange','status':'inProgress','changes':[{'path':'private'}]}]}
        data = {'data':[turn]}
        phone=self.phone()
        query=self.path+'/summary?turn='+TURN+'&item=item_1'
        with patch.object(self.fixture,'turns',return_value=data), patch.object(self.fixture,'message',reason):
            status,page,_=phone.request(self.path)
            self.assertEqual(status,200)
            steps=page['turns'][0]['messages'][0]['steps']
            self.assertEqual([s['kind'] for s in steps],['thinking','read','edit'])
            self.assertEqual(steps[0]['summary'],'item_1')
            self.assertEqual(steps[1]['ms'],1317)
            self.assertEqual(steps[2]['state'],'inProgress')
            self.assertNotIn('private',str(page))
            self.assertNotIn('核对日期',str(page))
            self.assertEqual(Phone(self.server.server_port).request(query)[0],401)
            status,part,_=phone.request(query)
            self.assertEqual(status,200)
            self.assertEqual(part,{'summary':'**核对日期**\n\n先检查每段行程。'})
            self.assertEqual(phone.request(query+'&extra=x')[0],400)
            self.assertEqual(phone.request(query+'&item=item_1')[0],400)
            self.assertEqual(phone.request(query,{})[0],400)
            with patch.object(self.server,'read_only',True):
                self.assertEqual(phone.request(query)[0],403)
            with patch.dict(reason,summary=[]):
                self.assertEqual(phone.request(query)[0],404)
                self.assertNotIn('summary',page_view(data)['turns'][0]['messages'][0]['steps'][0])
            with patch.dict(reason,type='mcpToolCall'):
                self.assertEqual(phone.request(query)[0],404)

    def test_visible_plan_and_activity_counts_do_not_expose_tool_content(self):
        turn = {'id':TURN,'status':'inProgress','items':[
            {'id':'p','type':'plan','text':'先检查，再修改。'},
            {'id':'cmd1','type':'commandExecution','command':'private','aggregatedOutput':'private'},
            {'id':'reason','type':'reasoning','content':['private'],'summary':['private']},
            {'id':'tool','type':'mcpToolCall','arguments':{'token':'private'},'result':'private'},
            {'id':'cmd2','type':'commandExecution','cwd':'private'},
            {'id':'web','type':'webSearch','query':'private'},
            {'id':'edit','type':'fileChange','changes':[{'path':'private'}]},
            {'id':'out','type':'agentMessage','text':'已检查。'}]}
        data = {'data':[turn]}
        rows = page_view(data)['turns'][0]['messages']
        self.assertEqual([m['role'] for m in rows],['plan','activity','codex'])
        self.assertEqual(rows[0]['text'],'先检查，再修改。')
        self.assertEqual(rows[1]['text'],'命令 2 次 · 工具调用 1 次 · 搜索 1 次 · 文件操作 1 次')
        self.assertNotIn('private',json.dumps(rows))
        self.assertEqual(page_view(data,read_only=True)['turns'][0]['messages'],rows[-1:])

    def test_inline_image_not_in_timeline_and_paths_bound(self):
        item = {'id':'i','type':'userMessage','content':[{'type':'image','url':'data:image/png;base64,AAEC'}]}
        value = page_view({'data':[{'id':TURN,'status':'completed','items':[item]}]})
        self.assertNotIn('base64', json.dumps(value))
        self.assertEqual(attachment(self.fixture.thread(SID), item, 0, self.root)[2], b'\0\1\2')
        for path in ('../private.txt', '.hidden', r'\\server\share\file'):
            with self.subTest(path=path), self.assertRaises((KeyError, ValueError)):
                attachment(self.fixture.thread(SID), {'type':'imageView','path':path}, 0, self.root)

    def test_turn_times_are_optional_and_confined_to_their_actual_events(self):
        turn = {'id':TURN, 'status':'completed','startedAt':1775100000,'completedAt':1775100500,
                'items':[{'id':'in','type':'userMessage','content':[{'type':'text','text':'hi'}]},
                         {'id':'update','type':'agentMessage','text':'working'},
                         {'id':'out','type':'agentMessage','text':'done'}]}
        messages = page_view({'data':[turn]})['turns'][0]['messages']
        self.assertEqual([m.get('at') for m in messages], [1775100000,None,1775100500])
        turn.update(status='inProgress',completedAt=None)
        self.assertNotIn('at',page_view({'data':[turn]})['turns'][0]['messages'][-1])

    def test_example_code_keeps_its_links_and_cannot_create_download_buttons(self):
        code = '~~~md\n[示例](sample.txt)\n~~~\n`[文档](https://example.invalid)`'
        item = {'type':'agentMessage', 'id':'code', 'text':code + '\n[实际附件](project.txt)'}
        row = page_view({'data':[{'id':TURN,'status':'completed','items':[item]}]})['turns'][0]['messages'][0]
        self.assertEqual(row['text'], code + '\n实际附件')
        self.assertEqual(row['files'], ['实际附件'])
        item['text'] = '```markdown\n[尚未输出结束](missing.txt)'
        row = page_view({'data':[{'id':TURN,'status':'inProgress','items':[item]}]})['turns'][0]['messages'][0]
        self.assertEqual(row['files'], [])
        self.assertEqual(row['text'], item['text'])

    def test_attachment_names_with_spaces_parentheses_and_line_numbers(self):
        name = '设计 稿 (修订).png'
        file = self.root / name
        file.write_bytes(b'only a test')
        item = {'id':'item', 'type':'agentMessage', 'text':'[查看](设计 稿 (修订).png) [引用](<设计 稿 (修订).png#L2-L7>)'}
        with patch.object(Path,'open',side_effect=AssertionError('timeline unexpectedly touched a file')):
            data = {'data':[{'id':TURN,'status':'completed','items':[item]}]}
            view = page_view(data)['turns'][0]['messages'][0]
            self.assertEqual(view['files'],['查看','引用'])
            self.assertEqual([hint['kind'] for hint in view['fileHints']],['image','image'])
            self.assertNotIn('fileHints',page_view(data,read_only=True)['turns'][0]['messages'][0])
        for index in range(2):
            self.assertEqual(attachment(self.fixture.thread(SID),item,index,self.root),
                             (name,'image/png',file.resolve()))

    def test_local_html_chapters_preserve_indices_and_do_not_expose_preview_urls(self):
        doc = self.root/'guide.html'
        doc.write_text('<section id="章-2">第二章</section>',encoding='utf8')
        text = ('**[第二章](http://127.0.0.1:1234/temp#章-2)** · '
                '[本地永久版](guide.html?ticket=hidden#%E7%AB%A0-2)\n'
                '[预览](http://localhost:1234/temp#one) · [离线原件](guide.htm#two)\n'
                '[外部](https://example.org/#two) · [离线原件](guide.html#two)')
        item = {'type':'agentMessage','id':'item_1','text':text}
        data = {'data':[{'id':TURN,'status':'completed','items':[item]}]}
        row = page_view(data)['turns'][0]['messages'][0]
        self.assertNotIn('ticket',str(row))
        self.assertNotIn('/temp',str(row))
        self.assertEqual(row['fileHints'][:2],[{'kind':'computer'},
            {'kind':'document','format':'HTML','jump':'章-2','previewIndex':0}])
        self.assertEqual(row['fileHints'][3],{'kind':'document','format':'HTM','jump':'two'})
        self.assertNotIn('previewIndex',row['fileHints'][5])
        self.assertEqual(attachment(self.fixture.thread(SID),item,1,self.root)[2],doc.resolve())
        self.assertNotIn('fileHints',page_view(data,read_only=True)['turns'][0]['messages'][0])
        for suffix in ('','#','#a/b','#a%0Ab','#'+('x'*161),'#%3Cscript%3E'):
            item['text']='[报告](guide.html'+suffix+')'
            hints=page_view(data)['turns'][0]['messages'][0]['fileHints']
            self.assertNotIn('jump',hints[0])

    def test_link_discloses_host_without_query_and_redirects_unicode_on_click(self):
        phone = self.phone()
        message = {'id':'item_1','type':'agentMessage',
                   'text':'[地图](https://example.org/路线?name=北门&view=1#图)'}
        with patch.object(self.fixture,'message',message):
            _, page, _ = phone.request(self.path)
            self.assertNotIn('view=1',json.dumps(page))
            hint = page['turns'][0]['messages'][0]['fileHints'][0]
            self.assertEqual(hint,{'kind':'link','host':'example.org'})
            with closing(http.client.HTTPConnection('127.0.0.1',phone.port)) as conn:
                conn.request('GET',self.path+'/file?turn='+TURN+'&item=item_1&index=0',headers=phone.headers)
                response=conn.getresponse()
                self.assertEqual(response.status,302)
                self.assertEqual(response.getheader('Location'),
                                 'https://example.org/%E8%B7%AF%E7%BA%BF?name=%E5%8C%97%E9%97%A8&view=1#%E5%9B%BE')
                self.assertEqual(response.getheader('Referrer-Policy'),'no-referrer')
                response.read()


class ApprovalTests(unittest.TestCase):
    def test_original_decision_only_on_click_and_only_while_current(self):
        bridge = ApprovalBridge('fixture')
        view = {'id':SID, 'host':'local', 'connected':True, 'turns':[{'id':TURN}],
                'requests':[{'id':4, 'method':'item/commandExecution/requestApproval',
                    'supported':True, 'params':{'command':'echo synthetic','availableDecisions':['accept','decline']}}]}
        calls = []
        def http(path, body=None, session=None):
            calls.append((path, body))
            return (view if body is None else {}), ''
        with patch.object(bridge, '_http', side_effect=http):
            row = bridge.pending(SID, ('cookie','csrf'))[0]
            self.assertFalse(any(body for _,body in calls))
            self.assertEqual(row['choices'], ['accept','decline'])
            with self.assertRaises(Conflict):
                bridge.decide(SID, ('cookie','csrf'), lambda dispatch: dispatch(), row['fingerprint'], 'cancel')
            bridge.decide(SID, ('cookie','csrf'), lambda dispatch: dispatch(), row['fingerprint'], 'decline')
            self.assertEqual(calls[-1], ('/api/sessions/'+SID+'/respond', {'requestId':4,'response':{'decision':'decline'}}))
            view['turns'] = [{'id':'different-turn'}]
            with self.assertRaises(Conflict):
                bridge.decide(SID, ('cookie','csrf'), lambda dispatch: dispatch(), row['fingerprint'], 'accept')
            view['connected'] = False
            with self.assertRaises(ApprovalOffline):
                bridge.pending(SID, ('cookie','csrf'))

    def test_different_gateway_never_receives_password(self):
        bridge = ApprovalBridge('known')
        with patch.object(bridge, '_http', return_value=({'instanceId':'other'}, '')) as transport:
            with self.assertRaises(ApprovalOffline):
                bridge.login('smoke','fixture-only')
            transport.assert_called_once_with('/api/auth')


class SetupTests(unittest.TestCase):
    def test_shutdown_finishes_an_accepted_request_and_persists_its_receipt(self):
        with tempfile.TemporaryDirectory() as temp:
            state = Path(temp)
            fixture = Fixture(state)
            started, resume = threading.Event(), threading.Event()
            def deliver(sid, op, text):
                started.set()
                self.assertTrue(resume.wait(5))
                fixture.sent.append(text)
            config = {'mode':'password','username':'smoke',**password_record('fixture-only')}
            with Gateway(0,state,config,fixture) as server, concurrent.futures.ThreadPoolExecutor(3) as pool:
                serve = pool.submit(server.serve_forever, .05)
                try:
                    phone = Phone(server.server_port)
                    phone.login('fixture-only')
                    op = str(uuid.uuid4())
                    with patch.object(fixture,'enqueue',side_effect=deliver):
                        request = pool.submit(phone.request,'/api/threads/'+SID+'/send',{'id':op,'text':'hello'})
                        self.assertTrue(started.wait(3))
                        server.shutdown()
                        closed = pool.submit(server.server_close)
                        with self.assertRaises(concurrent.futures.TimeoutError):
                            closed.result(.1)
                        resume.set()
                        self.assertEqual(request.result(3)[1]['status'],'accepted')
                        closed.result(3)
                    self.assertEqual(fixture.sent,['hello'])
                    self.assertEqual(Receipts(state).get(SID,op),'accepted')
                finally:
                    resume.set()
                    server.shutdown()
                    serve.result(3)

    def test_first_start_recovers_existing_private_login_note(self):
        with tempfile.TemporaryDirectory() as temp:
            directory = Path(temp) / 'gateway'
            directory.mkdir()
            note = directory / '首次登录.txt'
            with self.assertRaises(ValueError):
                load_auth(directory)
            self.assertEqual(list(directory.iterdir()), [])
            # Simulate a legacy installation interrupted after writing its note.
            note.write_text('账号 admin\n密码 ' + uuid.uuid4().hex + '\n', encoding='utf-8')
            original = load_auth(directory)
            issued = note.read_bytes()
            self.assertEqual(load_auth(directory), original)
            (directory / 'auth.json').unlink()
            self.assertEqual(load_auth(directory)['mode'], 'password')
            self.assertEqual(note.read_bytes(), issued)


if __name__ == '__main__':
    unittest.main()
