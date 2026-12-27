"""Read-only desktop prompt parsing and live request isolation."""

import json
import tempfile
import threading
import time
import unittest
import uuid
from datetime import datetime, timezone
from pathlib import Path
from unittest.mock import Mock, patch

from chat import page_view, present
from desktop_smoke import Gateway, Phone, password_record
from interactions import (ASYNC, COMMAND, END_REPLY, QUESTION, REPLY, Inbox, answers_for,
                          desktop_approval, desktop_cards, desktop_message, desktop_reply, questions)
from mobile import attention
from native import Native, NotSent
from sidebar import lifecycle, work_status


def packet(tid, method=QUESTION, **fields):
    params = {'threadId':tid, 'turnId':'live', 'itemId':'item'}
    if method == QUESTION:
        params.update(isBlocking=True, questions=[
            {'id':'route','header':'路线','question':'怎么走？','options':[
                {'label':'A','description':'快'},{'label':'B','description':'慢'}]}])
    else:
        params.update(command='echo fixture',cwd='C:/demo',availableDecisions=['accept','decline'])
    return {'id':23,'method':method,'params':{**params,**fields}}


def resolved(tid):
    return {'method':'serverRequest/resolved','params':{'threadId':tid,'requestId':23}}


class InboxTests(unittest.TestCase):
    def test_expired_shared_command_requires_fresh_authorized_replay(self):
        phone=Native('unused')
        self.addCleanup(phone.close)
        client=phone.shared
        def deliver(method,params):
            self.assertEqual((method,params),('thread/resume',{'threadId':'t','excludeTurns':True}))
            client.inbox.receive(packet('t',COMMAND))
            return {'thread':{'id':'t','status':{'type':'active'}}}
        with patch.object(phone,'shared_available',return_value=True), \
             patch.object(phone,'_active_status',return_value={'activeFlags':['waitingOnApproval']}) as status, \
             patch('interactions.time.monotonic',return_value=10) as clock, \
             patch.object(client,'_call',side_effect=deliver) as rpc:
            self.assertEqual(phone.join_requests('t','live',approvals=False),'computer')
            rpc.assert_not_called()
            phone.join_requests('t','live',approvals=True)
            old,=phone.requests('t','live',approvals=True)
            clock.return_value=309
            phone.join_requests('t','live',approvals=True)
            self.assertEqual(rpc.call_count,1)
            clock.return_value=311
            phone.join_requests('t','live',approvals=False)
            self.assertFalse(phone.requests('t','live',approvals=True))
            self.assertEqual(rpc.call_count,1)
            phone.join_requests('t','live',approvals=True)
            new,=phone.requests('t','live',approvals=True)
            self.assertNotEqual(old['fingerprint'],new['fingerprint'])
            write=Mock()
            self.assertIsNone(client.inbox.submit('t','live',old['fingerprint'],'command','accept',write))
            write.assert_not_called()
            clock.return_value=620
            status.return_value=None
            phone.join_requests('t','live',approvals=True)
            self.assertFalse(phone.requests('t','live',approvals=True))
            self.assertEqual(rpc.call_count,2)


    def test_explicit_multiple_choice_has_no_unlisted_or_duplicate_values(self):
        card={'questions':questions([{'title':'选择','multiple':True,'options':['A','B']}],desktop=True)}
        for invalid in [[],['A','A'],['other'],'A',1]:
            with self.assertRaises(ValueError):
                answers_for(card,{'0':invalid})
        self.assertEqual(answers_for(card,{'0':['A','B']})['answers']['0']['answers'],['A','B'])

    def test_answer_once_only_original_scope_and_exact_choice(self):
        box = Inbox()
        box.receive(packet('t'))
        card, = box.cards('t', 'live')
        self.assertFalse(box.cards('different'))
        self.assertFalse(box.cards('t','old'))
        fp = card['fingerprint']
        write = Mock()
        for args in [('another','live',fp),('t','old',fp),('t','live','0'*64)]:
            self.assertIsNone(box.submit(*args,'native',{'route':'A'},write))
        for invalid in [{'route':'forged'},{'route':'B','extra':'data'},{'route':['A']},{}]:
            with self.assertRaises(ValueError):
                box.submit('t','live',fp,'native',invalid,write)
        with self.assertRaises(ValueError):
            box.submit('t','live',fp,'command','accept',write)
        write.assert_not_called()
        ack = box.submit('t','live',fp,'native',{'route':'B'},write)
        self.assertFalse(box.cards('t'))
        self.assertIsNone(box.submit('t','live',fp,'native',{'route':'B'},write))
        write.assert_called_once_with({'id':23,'result':{'answers':{'route':{'answers':['B']}}}})
        box.receive(resolved('other'))
        self.assertFalse(ack.is_set())
        box.receive(resolved('t'))
        self.assertTrue(ack.is_set())

    def test_new_turn_close_reuse_and_secret_questions_invalidate_card(self):
        box=Inbox()
        for event in [resolved('t'), {'method':'turn/started','params':{'threadId':'t','turn':{'id':'next'}}},
                      {'method':'turn/completed','params':{'threadId':'t','turn':{'id':'live'}}},
                      {'method':'thread/closed','params':{'threadId':'t'}}]:
            box.receive(packet('t'))
            box.receive(event)
            self.assertFalse(box.cards('t'))
        for invalid in [[{'question':'secret','id':'pass','isSecret':True}], [], [{}]]:
            box.receive(packet('t',questions=invalid))
            self.assertFalse(box.cards('t'))
        box.receive(packet('t'))
        old = box.cards('t')[0]['fingerprint']
        box.receive(packet('t',questions=[{'id':'new','question':'替换'}]))
        self.assertNotEqual(old,box.cards('t')[0]['fingerprint'])
        box.close()
        box.receive(packet('t'))
        self.assertFalse(box.cards('t'))

    def test_command_decisions_fail_closed_on_scope_change_expiry_and_missing_capability(self):
        box=Inbox()
        for fields in [dict(command=''),dict(networkApprovalContext={'host':'demo'}),
                dict(additionalPermissions={'read':['demo']}),dict(availableDecisions=['acceptForSession']),
                dict(kind='stdin'),dict(command='a\u202eb')]:
            box.receive(packet('t',COMMAND,**fields))
            self.assertFalse(box.cards('t',approvals=True))
        box.receive(packet('t',COMMAND))
        self.assertFalse(box.cards('t'))
        fp = box.cards('t',approvals=True)[0]['fingerprint']
        write = Mock()
        with self.assertRaises(ValueError):
            box.submit('t','live',fp,'command','acceptForSession',write)
        with patch('interactions.time.monotonic', return_value=10**30):
            self.assertIsNone(box.submit('t','live',fp,'command','accept',write))
        write.assert_not_called()
        for decision in ('decline','accept'):
            box.receive(packet('t',COMMAND))
            fp = box.cards('t',approvals=True)[0]['fingerprint']
            box.submit('t','live',fp,'command',decision,write)
            self.assertEqual(write.call_args.args[0],{'id':23,'result':{'decision':decision}})

    def test_desktop_resolved_between_turn_check_and_send_never_writes(self):
        client=Native('unused')
        client.shared.inbox.receive(packet('t'))
        card,=client.requests('t')
        with patch.object(client,'_active',return_value=True),patch.object(client.shared,'_write') as write:
            with self.assertRaises(NotSent):
                client.respond('t','live',card['fingerprint'],'native',{'route':'A'},
                               lambda:client.shared.inbox.receive(resolved('t')))
            write.assert_not_called()
        client.close()

    def test_windows_local_command_respects_cancel_instead_of_decline(self):
        decisions=['accept',{'acceptWithExecpolicyAmendment':{'execpolicy_amendment':['echo']}},'cancel']
        box, write = Inbox(), Mock()
        for env in ('remote', 'local', None):
            box.receive(packet('t',COMMAND,environmentId=env,availableDecisions=decisions))
            if env == 'remote':
                self.assertFalse(box.cards('t',approvals=True))
                continue
            card, = box.cards('t',approvals=True)
            self.assertEqual(card['deny'],'cancel')
            for wrong in ('decline', 'acceptForSession', decisions[1]):
                with self.assertRaises(ValueError):
                    box.submit('t','live',card['fingerprint'],'command',wrong,write)
            box.submit('t','live',card['fingerprint'],'command','cancel',write)
            self.assertEqual(write.call_args.args[0]['result'],{'decision':'cancel'})
        box.receive(packet('t', COMMAND))
        card, = box.cards('t',approvals=True)
        self.assertEqual(card['deny'],'decline')
        with self.assertRaises(ValueError):
            box.submit('t','live',card['fingerprint'],'command','cancel',write)


class DesktopTests(unittest.TestCase):
    def setUp(self):
        temp=tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.home=Path(temp.name)
        self.tid=str(uuid.uuid4())
        self.log=self.home/'sessions'/('rollout-'+self.tid+'.jsonl')
        self.log.parent.mkdir()
        self.row={'id':self.tid,'path':str(self.log)}
        self.add('event_msg',type='task_started',turn_id='live')
        self.ask()

    def add(self,category,**payload):
        with self.log.open('a', encoding='utf8') as stream:
            stream.write(json.dumps({'type':category,'payload':payload},ensure_ascii=False)+'\n')

    def escalation(self, age=3900, **data):
        stamp = int(time.time())-age
        self.row['updatedAt'] = stamp
        with self.log.open('w',encoding='utf8') as stream:
            for kind, payload in [
                    ('event_msg',{'type':'task_started','turn_id':'live'}),
                    ('response_item',{'type':'custom_tool_call','name':'exec','call_id':'test',
                        'input':'store("cmd","private");await eval(load("run"))("private",'
                                '{sandbox_permissions:"require_escalated",justification:"允许读取 NAS 主档吗？"})',
                        **data}),
                    ('token_usage_record',{})]:
                stream.write(json.dumps({'timestamp':datetime.fromtimestamp(stamp,timezone.utc).isoformat(),
                                         'type':kind,'payload':payload},separators=(',',':'))+'\n')
        return stamp

    def test_private_approval_older_than_activity_window_is_scoped_and_clears(self):
        app=Mock(codex_home=self.home)
        app.native.requests.return_value=[]
        app.native.waiting_flags.return_value=[]
        app.phone_questions.cards.return_value=[]
        for kind,payload in [
                ('response_item',dict(type='custom_tool_call_output',call_id='test')),
                ('event_msg',dict(type='item_completed',item={'type':'CommandExecution'})),
                ('event_msg',dict(type='turn_aborted')), ('event_msg',dict(type='task_complete')),
                ('event_msg',dict(type='task_started',turn_id='next'))]:
            stamp=self.escalation()
            self.assertEqual(desktop_approval(self.home,self.row,'live'),
                             {'requestedAt':stamp,'reason':'允许读取 NAS 主档吗？'})
            self.assertEqual(attention(app,self.row,None,True),'computer')
            self.assertIsNone(attention(app,self.row,'completed',True))
            self.assertIsNone(desktop_approval(self.home,{**self.row,'status':{'type':'idle'}}))
            self.assertIsNone(desktop_approval(self.home,self.row,'other'))
            self.assertIsNone(desktop_approval(self.home/'other',self.row))
            self.add(kind,**payload)
            self.assertIsNone(desktop_approval(self.home,self.row))
            self.assertIsNone(attention(app,self.row,None,True))

    def test_approval_does_not_expose_commands_or_parse_pasted_examples(self):
        for data in [dict(age=1),dict(age=90000),dict(name='unknown'),
                     dict(type='message',role='user'),
                     dict(input="""run({cmd:'{sandbox_permissions:"require_escalated",justification:"fake"}'})"""),
                     dict(input='// run({sandbox_permissions:"require_escalated"})')]:
            self.escalation(**data)
            self.assertIsNone(desktop_approval(self.home,self.row))
        for reason in ['访问 C:\\private\\project','secret value','https://example.test/','\u202etest','']:
            stamp=self.escalation(type='function_call',name='exec_command',arguments=json.dumps({
                'sandbox_permissions':'require_escalated','cmd':'PRIVATE','justification':reason}))
            self.assertEqual(desktop_approval(self.home,self.row),{'requestedAt':stamp})

    def test_desktop_approval_http_is_informational_and_disappears_on_result(self):
        stamp=self.escalation()
        native=Native('unused')
        native.thread=lambda sid:self.row
        native.picker=lambda cursor:([self.row],None)
        native.turns=lambda sid,cursor=None:{'data':[{'id':'live','status':'interrupted','items':[]}]}
        native.queue_view=lambda sid:{'queued':False}
        native.steer_source=lambda *a:None
        native.waiting_flags=lambda *a:[]
        cfg={'mode':'password','username':'smoke',**password_record('fixture')}
        with Gateway(0,self.home,cfg,native) as server:
            server.codex_home=self.home
            worker=threading.Thread(target=server.serve_forever,args=(.02,),daemon=True)
            worker.start()
            try:
                phone=Phone(server.server_port)
                phone.login('fixture')
                path='/api/threads/'+self.tid
                listing=phone.request('/api/threads')[1]['threads'][0]
                self.assertEqual(listing['attention'],'computer')
                self.assertNotIn('NAS',str(listing))
                page=phone.request(path)[1]
                self.assertTrue(page['desktopApproval'])
                self.assertEqual(page['approvalNotice'],{'confirmed':False,'reason':'允许读取 NAS 主档吗？',
                                                          'requestedAt':stamp})
                self.assertNotIn('actions',page)
                self.assertNotIn('private',str(page))
                self.assertFalse(page['canSteer'])
                self.add('response_item',type='custom_tool_call_output',call_id='test')
                self.assertNotIn('desktopApproval',phone.request(path)[1])
                self.assertNotIn('attention',phone.request('/api/threads')[1]['threads'][0])
                native.inbox.receive(packet(self.tid,COMMAND))
                page=phone.request(path)[1]
                self.assertEqual(page['approvalNotice'],{'confirmed':True})
                self.assertNotIn('actions',page)
                self.assertNotIn('echo fixture',str(page))
                native.inbox.receive(resolved(self.tid))
                self.assertNotIn('approvalNotice',phone.request(path)[1])
            finally:
                server.shutdown()
                worker.join(2)
                native.close()

    def ask(self,call='call_a'):
        args={'questions':[{'title':'处理方式','options':['A','B']},{'title':'补充说明'}]}
        self.add('response_item',type='function_call',name=ASYNC,call_id=call,
                 arguments=json.dumps(args),status='completed')

    def reply(self):
        raw=REPLY+'\n'+json.dumps([{'questionItemId':json.dumps([ASYNC,'call_a',0]),
                      'question':'处理方式','answer':'B'}])+'\n'+END_REPLY
        self.add('response_item',type='message',role='user',content=[{'type':'input_text','text':raw}])
        return raw

    def test_desktop_questions_survive_large_tool_output_and_clear_on_reply(self):
        self.row['updatedAt']=int(time.time())
        self.add('event_msg',type='task_started',turn_id='current')
        with self.log.open('ab') as out:
            out.write(b'{"type":"response_item","payload":{"type":"function_call_output","output":"')
            for _ in range(17):
                out.write(b'x'*(1024*1024))
            out.write(b'"}}\n')
        self.ask()
        cards=desktop_cards(self.home,self.row,'current',include_call=True)
        self.assertEqual([len(c['questions']) for c in cards],[2])
        self.assertEqual(work_status(self.home,self.row),{'workState':'inProgress'})
        self.assertEqual(lifecycle(self.home,self.row,extended=True)['turn'],'current')
        app=Mock(codex_home=self.home)
        app.native.requests.return_value=[]
        app.native.waiting_flags.return_value=[]
        app.phone_questions.cards.return_value=[]
        app.receipts.get.return_value='missing'
        app.native.steer_source.return_value=None
        self.assertEqual(attention(app,self.row,'inProgress',False),'desktop')
        app.native.steer_source.return_value='shared'
        self.assertEqual(attention(app,self.row,'inProgress',False),'question')
        app.native.steer_source.assert_called_with(self.tid,'current')
        answer=desktop_message(cards[0],{'0':'B','1':'补充'})
        self.add('response_item',type='message',role='user',content=[{'type':'input_text','text':answer}])
        self.assertFalse(desktop_cards(self.home,self.row))
        self.assertIsNone(attention(app,self.row,'inProgress',False))
        self.add('event_msg',type='task_complete',turn_id='current')
        self.assertEqual(work_status(self.home,self.row),{'workState':'completed'})

    def test_desktop_prompt_index_handles_partial_append_abort_and_rewrite(self):
        card,=desktop_cards(self.home,self.row,'live')
        with self.log.open('ab') as out:
            out.write(b'{"type":"event_msg","payload":{"type":"turn_aborted"')
        self.assertFalse(desktop_cards(self.home,self.row))
        with self.log.open('ab') as out:
            out.write(b',"turn_id":"live"}}\n')
        self.assertFalse(desktop_cards(self.home,self.row))
        self.log.write_bytes(b'')
        self.add('event_msg',type='task_started',turn_id='new')
        self.add('response_item',type='function_call_output',output='x'*300000)
        self.ask()
        self.assertFalse(desktop_cards(self.home,self.row,'live'))
        replacement,=desktop_cards(self.home,self.row,'new')
        self.assertNotEqual(replacement['fingerprint'],card['fingerprint'])

    def test_answered_desktop_groups_do_not_consume_pending_limit(self):
        for i in range(13):
            if i:
                self.ask('call_'+str(i))
            card,=desktop_cards(self.home,self.row,'live',include_call=True)
            answer=desktop_message(card,{'0':'A','1':'已答'})
            self.add('response_item',type='message',role='user',content=[{'type':'input_text','text':answer}])
        self.assertFalse(desktop_cards(self.home,self.row))

    def test_replies_have_question_answer_pairs_but_no_request_ids(self):
        card,=desktop_cards(self.home,self.row,'live',include_call=True)
        raw=desktop_message(card,{'0':'B','1':'具体说明\n第二行'})
        def view(*texts, read_only=False):
            item={'type':'userMessage','id':'r','content':[{'type':'text','text':s} for s in texts]}
            turn={'id':'t','status':'completed','items':[item]}
            return page_view({'data':[turn],'nextCursor':None},read_only=read_only)['turns'][0]['messages'][0]
        row=view(raw)
        self.assertEqual(row['role'],'user')
        self.assertEqual(row['questionReplies'],[{'question':'处理方式','answer':'B'},
                                                  {'question':'补充说明','answer':'具体说明\n第二行'}])
        self.assertEqual(row,view(raw,read_only=True))
        self.assertNotIn('questionItemId',repr(row))
        self.assertNotIn(card['call'],repr(row))
        self.assertNotIn('questionReplies',view(row['text']))
        self.assertNotIn('questionReplies',view(raw,'另外再说一句'))
        self.assertNotIn('questionReplies',view(raw[:-4]))

    def test_only_same_account_turn_and_unanswered_desktop_questions(self):
        card,=desktop_cards(self.home,self.row,'live')
        self.assertEqual(len(card['questions']),2)
        self.assertFalse(desktop_cards(self.home,self.row,'old'))
        self.assertFalse(desktop_cards(self.home/'other',self.row))
        self.assertFalse(desktop_cards(self.home,{**self.row,'id':str(uuid.uuid4())}))
        raw=self.reply()
        self.assertEqual(present({'type':'userMessage','content':[{'type':'text','text':raw}]}),
                         ('处理方式\n我的回答是 B',[]))
        current,=desktop_cards(self.home,self.row,'live')
        self.assertNotEqual(current['fingerprint'],card['fingerprint'])
        self.assertEqual(current['questions'][0]['key'],'1')
        self.add('event_msg',type='task_complete',turn_id='live')
        self.assertFalse(desktop_cards(self.home,self.row))
        self.add('event_msg',type='task_started',turn_id='new')
        self.add('response_item',type='message',role='assistant',content=[{'text':ASYNC}])
        self.assertFalse(desktop_cards(self.home,self.row))

    def test_async_answer_roundtrip_is_scoped_to_unanswered_items(self):
        self.reply()
        self.assertNotIn('call',desktop_cards(self.home,self.row)[0])
        card,=desktop_cards(self.home,self.row,'live',include_call=True)
        with self.assertRaises(ValueError):
            desktop_message(card,{'0':'旧答案','1':'新答案'})
        answer=desktop_message(card,{'1':'新答案'})
        self.assertEqual(desktop_reply(answer),[('call_a','1','补充说明','新答案')])
        self.add('response_item',type='message',role='user',content=[{'type':'input_text','text':answer}])
        self.assertFalse(desktop_cards(self.home,self.row,'live'))

    def test_http_queue_explicit_normal_text_no_replay_or_silent_fallback(self):
        native=Native('unused')
        native.thread=lambda sid:self.row
        native.turns=lambda sid,cursor=None:{'data':[{'id':'live','status':'inProgress','items':[]}]}
        native.queue_view=lambda sid:{'queued':False}
        native.steer_source=lambda *a:None
        native.enqueue=Mock()
        cfg={'mode':'password','username':'smoke',**password_record('fixture')}
        with Gateway(0,self.home,cfg,native) as server:
            server.codex_home=self.home
            worker=threading.Thread(target=server.serve_forever,args=(.02,),daemon=True)
            worker.start()
            try:
                phone=Phone(server.server_port)
                phone.login('fixture')
                path='/api/threads/'+self.tid
                card,=phone.request(path)[1]['actions']
                body={'turn':'live','mode':'queue','fingerprint':card['fingerprint'],'values':{'0':'A','1':'详细回复'}}
                respond=path+'/respond'
                self.assertEqual(phone.request(respond,body,extra={'X-CSRF-Token':'wrong'})[0],403)
                self.assertEqual(phone.request(respond,{**body,'mode':'command','values':'accept'})[0],403)
                self.assertEqual(phone.request(respond,{**body,'mode':'steer'})[0],409)
                self.assertEqual(phone.request(respond,{**body,'mode':'desktop'})[0],409)
                native.enqueue.assert_not_called()
                self.reply()
                self.assertEqual(phone.request(respond,body)[0],409)
                native.enqueue.assert_not_called()
                new,=phone.request(path)[1]['actions']
                body.update(fingerprint=new['fingerprint'], values={'1':'详细回复'})
                for _ in range(2):
                    self.assertEqual(phone.request(respond,body)[:2],(200,{'status':'accepted'}))
                self.assertEqual(native.enqueue.call_args.args[2],'补充说明\n我的回答是 详细回复')
                self.assertEqual(phone.request(respond,{**body,'values':{'1':'更改'}})[0],409)
                native.enqueue.assert_called_once()
                self.assertNotIn('actions',phone.request(path)[1])
                self.assertNotIn('详细回复'.encode(),server.receipts.path.read_bytes())
            finally:
                server.shutdown()
                worker.join(2)
                native.close()
