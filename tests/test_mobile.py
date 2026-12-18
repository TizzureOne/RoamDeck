import base64
import concurrent.futures
import http.client
import json
import os
import tempfile
import threading
import unittest
import uuid
from contextlib import closing
from pathlib import Path
from unittest.mock import Mock, patch

from desktop_smoke import Gateway, Phone, password_record
from mobile import load_auth, thread_title
from native import NativeError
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

    def test_only_public_assets_use_the_long_lived_cache(self):
        with closing(http.client.HTTPConnection('127.0.0.1', self.server.server_port)) as conn:
            for target in ('/', '/style.css?v=5', '/app.js?v=6', '/ui.woff?v=5', '/icon.png?v=4'):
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

    def test_html_from_another_project_is_static_without_neighbor_access(self):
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
        row = {'id': SID, 'name': '  测试计划\n第二行  ', 'updatedAt': 1775100000,
               'cwd': 'private-folder', 'preview': 'private preview'}
        with patch.object(self.fixture, 'list', return_value=([row], None), create=True), \
                patch.object(self.fixture, 'thread', return_value=row):
            listing = phone.request('/api/threads')[1]['threads']
            self.assertEqual(listing, [{'id':SID, 'title':'测试计划 第二行', 'updatedAt':1775100000}])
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
