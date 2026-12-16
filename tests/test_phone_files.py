import http.client
import json
import os
import tempfile
import threading
import time
import unittest
import uuid
from pathlib import Path
from unittest.mock import patch
from urllib.parse import quote

from chat import attachment, page_view, present
from desktop_smoke import Gateway, Phone, password_record
from message_format import display_text
from mobile import thread_title
from native import Native, input_parts, queue_entry, revision
from phone_files import save_upload, with_uploads, UploadError
from test_mobile import Fixture, SID

SILENT = """<heartbeat>
  <automation_id>automation-4</automation_id>
  <decision>DONT_NOTIFY</decision>
  <message>未发现需要更新的文件。</message>
</heartbeat>"""
PNG = (Path(__file__).resolve().parents[1]/'web'/'icon.png').read_bytes()


class PhonePresentation(unittest.TestCase):
    def test_silent_envelope_and_partial_display(self):
        source = {'data':[{'id':'t','status':'completed','items':[
            {'id':'a','type':'commandExecution'},
            {'id':'b','type':'agentMessage','text':'正在检查'},
            {'id':'c','type':'agentMessage','text':SILENT}]}]}
        self.assertEqual(page_view(source)['turns'],[{'id':'t','status':'completed','messages':[],'silent':True}])
        self.assertEqual(thread_title({'preview':SILENT[:68]}),'自动任务')
        self.assertEqual(display_text(SILENT+'\n为什么？'),'为什么？')
        self.assertEqual(display_text('前言\n'+SILENT[:65]),'前言')
        self.assertEqual(display_text(SILENT.replace('DONT_NOTIFY','NOTIFY')),'未发现需要更新的文件。')
        for text in ('~~~xml\n'+SILENT+'\n~~~','普通文本 <heartbeat> 示例','<div>test</div>','<heartbeat>test</heartbeat>'):
            self.assertEqual(display_text(text),text)

    def test_reminders_show_only_the_human_message(self):
        reminder = '::inbox-item{title="检查" summary="本次有一个更新"}'
        item = {'id':'a','type':'agentMessage','text':reminder}
        self.assertEqual(present(item)[0].strip(),'本次有一个更新')
        self.assertEqual(present({**item,'text':'完成:codex-annotation{index='})[0],'完成')
        literal = '~~~\n'+reminder+'\n~~~'
        self.assertEqual(present({**item,'text':literal})[0],literal)
        for end in ('<heartbea', '<heartbeat>\n  <autom', '<heartbeat>\n  <decision>DONT_'):
            self.assertEqual(display_text('内容\n'+end),'内容')

    def test_typed_temp_only(self):
        with tempfile.TemporaryDirectory() as tmp, patch('phone_files.tempfile.gettempdir',return_value=tmp):
            root = Path(tmp)
            project = root/'project'
            project.mkdir()
            thread = {'id':SID,'cwd':str(project)}
            clip = root/('codex-clipboard-'+str(uuid.uuid4())+'.png')
            clip.write_bytes(PNG)
            user = {'id':'u','type':'userMessage','content':[
                {'type':'text','text':f'# Files mentioned by the user:\n\n## {clip.name}: {clip}\nImage attachment: true\n\n## My request:\n看图'},
                {'type':'localImage','path':str(clip)}]}
            self.assertEqual(present(user)[0],'看图')
            self.assertEqual(attachment(thread,user,0,root)[2],PNG)
            pic = root/'test.png'
            pic.write_bytes(PNG)
            view = {'id':'v','type':'imageView','path':str(pic),'completedAtMs':int(time.time()*1000)}
            self.assertEqual(attachment(thread,view,0,root)[2],PNG)
            for item in ({'id':'m','type':'agentMessage','text':f'![img]({pic})'},
                         {'id':'u','type':'userMessage','content':[{'type':'localImage','path':str(pic)}]},
                         {**view,'completedAtMs':1}, {**view,'id':None}):
                with self.assertRaises(KeyError):
                    attachment(thread,item,0,root)
            pic.write_bytes(b'wrong')
            with self.assertRaises(KeyError):
                attachment(thread,view,0,root)

    def test_size_type_and_expiry(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)/'phone-files'
            for name,raw in [('bad.exe',b'exe'),('fake.png',b'not png'),('blank.txt',b'')]:
                with self.assertRaises(UploadError):
                    save_upload(root,'one',name,raw)
            token = save_upload(root,'one','../笔记.md',b'test')
            with self.assertRaises(UploadError):
                with_uploads(root,'two',[token],'read')
            file = next(root.glob('*/*.md'))
            self.assertEqual(file.parent.parent,root)
            then = time.time()-8*86400
            os.utime(file,(then,then))
            save_upload(root,'one','ok.png',PNG)
            self.assertFalse(file.exists())

    def test_upload_submit_read_and_replay(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            (root/'project').mkdir()
            native = Fixture(root/'project')
            config = {'mode':'password','username':'smoke',**password_record('test-phone')}
            with Gateway(0,root,config,native) as server:
                worker = threading.Thread(target=server.serve_forever,args=(.02,),daemon=True)
                worker.start()
                try:
                    phone = Phone(server.server_port)
                    def upload(name,body,status=200):
                        conn = http.client.HTTPConnection('127.0.0.1',phone.port,timeout=5)
                        try:
                            conn.request('POST','/api/attachments',body,
                                {**phone.headers,'Content-Type':'application/octet-stream','X-File-Name':quote(name)})
                            result = conn.getresponse()
                            self.assertEqual(result.status,status)
                            return json.loads(result.read()).get('id')
                        finally:
                            conn.close()
                    upload('test.txt',b'hi',401)
                    phone.login('test-phone')
                    upload('bad.jpg',b'bad',400)
                    photo = upload('手机截图.png',PNG)
                    doc = upload('草稿.md',b'x'*160000)
                    path = '/api/threads/'+SID+'/send'
                    req = {'id':str(uuid.uuid4()),'text':'','attachments':[photo,doc]}
                    other = Phone(server.server_port)
                    other.login('test-phone')
                    self.assertEqual(other.request(path,req)[0],400)
                    self.assertEqual(phone.request(path,{**req,'attachments':['C:/file.txt']})[0],400)
                    for _ in range(2):
                        self.assertEqual(phone.request(path,req)[0],200)
                    self.assertEqual(len(native.sent),1)
                    parts = native.sent[0][2]
                    self.assertEqual(input_parts(parts)[1]['type'],'localImage')
                    row = {'id':'queued','clientUserMessageId':'client','input':parts}
                    entry = queue_entry(row)
                    self.assertEqual((entry['text'],entry['attachments']),('请查看附件。',2))
                    self.assertNotIn('phone-files',json.dumps(entry))
                    client = Native('unused')
                    def rpc(method, payload):
                        if method == 'thread/queue/list':
                            return {'data':[row]}
                        self.assertEqual(method,'thread/queue/update')
                        self.assertEqual(payload['input'][1],parts[1])
                        self.assertEqual(payload['input'][0]['text'],parts[0]['text'].replace('请查看附件。','改后'))
                        return {'queuedSubmission':dict(row,input=payload['input'])}
                    with patch.object(client,'_call',side_effect=rpc):
                        client.change_queue(SID,'edit','queued','client',revision(parts),text='改后')
                    client.owned_turns[SID] = 'active'
                    page = {'data':[row]}
                    with patch.object(client,'_call',side_effect=[page,{'turnId':'active'},page,{'deleted':True}]) as rpc_calls:
                        client.guide_queued(SID,'active','queued','client',revision(parts))
                        self.assertEqual(rpc_calls.call_args_list[1].args[1]['input'],parts)
                    item = {'id':'a','type':'userMessage','content':parts}
                    text,refs = present(item)
                    self.assertEqual(text,'请查看附件。')
                    self.assertEqual([label for label,_ in refs],['草稿.md','手机截图.png'])
                    for idx,expected in enumerate([b'x'*160000,PNG]):
                        _,_,file = attachment(native.thread(SID),item,idx,root,root/'phone-files')
                        self.assertEqual(file.read_bytes(),expected)
                finally:
                    server.shutdown()
                    worker.join()
