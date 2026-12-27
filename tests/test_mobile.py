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
from mobile import load_auth, thread_title
from native import Native, NativeError, NotSent, skill_options, queue_entry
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

    def test_idempotence_across_threads_restart_and_uncertain_disposition(self):
        db = self.server.receipts
        op = str(uuid.uuid4())
        calls = []
        def send():
            return db.submit(SID, op, ['send','hello'], lambda: calls.append(1))
        with concurrent.futures.ThreadPoolExecutor(4) as pool:
            list(pool.map(lambda _: send(), range(4)))
        self.assertEqual(calls, [1])
        recovered = Receipts(self.root)
        self.assertEqual(recovered.submit(SID, op, ['send','hello'], lambda: calls.append(2)), 'accepted')
        with self.assertRaises(Conflict):
            recovered.submit(SID, op, ['send','other'], lambda: calls.append(3))
        unknown = str(uuid.uuid4())
        def disconnected():
            raise ConnectionError()
        with self.assertRaises(ConnectionError):
            db.submit(SID, unknown, 'test', disconnected)
        self.assertEqual(Receipts(self.root).submit(SID, unknown, 'test', lambda: calls.append(4)), 'unknown')
        self.assertEqual(calls, [1])

    def test_interruption_needs_a_recorded_end(self):
        for end, confirmed in ((None,False),(0,False),(100,True)):
            turn = {'id':TURN,'status':'interrupted','completedAt':end,'items':[]}
            view = page_view({'data':[turn]})['turns'][0]
            self.assertEqual(view['ended'],confirmed)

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
