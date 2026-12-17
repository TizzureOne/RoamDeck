import tempfile
import threading
import unittest
import uuid
from pathlib import Path
from unittest.mock import patch

from chat import Receipts
from desktop_smoke import Gateway, Phone, password_record
from mobile import read_only_allows
from native import Native, NativeError, NativeReader, NotSent, RpcRejected, queue_entry, quota_view, revision


def queued(text='原内容'):
    return {'id':'queue-id','clientUserMessageId':'client-id',
            'input':[{'type':'text','text':text,'text_elements':[]}]}


class NativeTests(unittest.TestCase):
    def setUp(self):
        self.native = Native('unused')
        self.native.owned_turns['t'] = 'active'
        self.row = queued()
        self.version = revision(self.row['input'])

    def test_quota_reveals_only_usage_windows_with_no_double_counting(self):
        primary = {'windowDurationMins':300,'usedPercent':71,'resetsAt':2000000000}
        secondary = {'windowDurationMins':10080,'usedPercent':115}
        bucket = {'primary':primary, 'secondary':secondary, 'credits':{'balance':'secret'}}
        view = quota_view({'accountId':'secret','ordinaryUsageAllowed':False,'rateLimits':bucket,
                           'rateLimitsByLimitId':{'codex':bucket,'extra':{'limitName':'Demo',
                            'primary':{'usedPercent':0,'resetsAt':-1}}}})
        self.assertEqual(view['windows'],[
            {'name':'Codex','remaining':29,'minutes':300,'resetsAt':2000000000},
            {'name':'Codex','remaining':0,'minutes':10080,'resetsAt':None},
            {'name':'Demo','remaining':100,'minutes':None,'resetsAt':None}])
        self.assertTrue(view['restricted'])
        self.assertNotIn('secret',repr(view))
        self.assertEqual(quota_view({'rateLimits':bucket})['windows'],view['windows'][:2])
        for val in [None,'10',False,-4]:
            self.assertFalse(quota_view({'rateLimits':{'primary':{'usedPercent':val}}})['windows'])

    def test_quota_has_short_cache_and_does_not_take_chat_connection(self):
        data = {'rateLimits':{'primary':{'usedPercent':15}}}
        with patch.object(NativeReader,'_call',return_value=data) as rpc:
            self.assertEqual(self.native.quota()['windows'][0]['remaining'],85)
            self.native.quota()
            rpc.assert_called_once_with('account/rateLimits/read',{'excludeResetCreditDetails':True})
            self.native.quota_expiry = 0
            self.native.quota()
            self.assertEqual(rpc.call_count,2)

    def test_no_queue_change_after_concurrent_edit_or_reorder(self):
        page = {'data':[queued('已修改')]}
        with patch.object(self.native,'_call',return_value=page) as rpc:
            for action in ['edit','delete','up','down']:
                with self.assertRaises(NotSent):
                    self.native.change_queue('t',action,'queue-id','client-id',self.version,text='x')
            with self.assertRaises(NotSent):
                self.native.guide_queued('t','active','queue-id','client-id',self.version)
            page['data'] = [self.row,{**queued('2'),'id':'q2'}]
            for order in ['stale',revision(['q2','queue-id'])]:
                with self.assertRaises(NotSent):
                    self.native.change_queue('t','down','queue-id','client-id',self.version,order=order)
            page['nextCursor'] = 'more'
            with self.assertRaises(NotSent):
                self.native.change_queue('t','down','queue-id','client-id',self.version,order=revision(['queue-id','q2']))
            self.assertTrue(all(c.args[0]=='thread/queue/list' for c in rpc.call_args_list))

    def test_rich_queue_items_do_not_leak_paths_or_drop_structured_input(self):
        for part in [{'type':'localImage','path':'secret'},{'type':'text','text':'secret','text_elements':[{}]}]:
            row = queue_entry({**self.row,'input':[part]})
            self.assertFalse(row['editable'])
            self.assertNotIn('secret',repr(row))

    def test_normalized_queue_images_keep_prompt_without_sending_pixels_to_browser(self):
        image={'type':'image','url':'data:image/png;base64,iVBORw0KGgo=','detail':None}
        entry=queue_entry({**self.row,'input':[*self.row['input'],image,image,image]})
        self.assertTrue(entry['editable'])
        self.assertEqual((entry['attachments'],entry['text']),(3,'原内容'))
        self.assertNotIn('base64',str(entry))
        for url in ('https://example.org/example.png','data:text/html;base64,Zm9v'):
            other=queue_entry({**self.row,'input':[*self.row['input'],dict(image,url=url)]})
            self.assertFalse(other['editable'])

    def test_shared_desktop_receives_queue_directly_and_no_retry_on_lost_receipt(self):
        self.native.desktop_shared=lambda:True
        with patch.object(self.native,'shared_available',return_value=True), \
             patch.object(self.native.shared,'_call',side_effect=[{'queuedSubmission':self.row},NativeError('lost')]) as shared, \
             patch.object(self.native,'_call') as private:
            self.native.enqueue('idle','client-id','原内容')
            with self.assertRaises(NativeError):
                self.native.enqueue('idle','another','下一条')
            self.assertEqual(shared.call_count,2)
            private.assert_not_called()

    def test_guide_partial_failure_never_steers_twice(self):
        page = {'data':[self.row]}
        for outcome in [[page,{'deleted':False}], [page,NativeError('lost')], [{'data':[queued('edited')]}]]:
            with tempfile.TemporaryDirectory() as tmp, patch.object(self.native,'_call',
                    side_effect=[page,{'turnId':'active'},*outcome]) as rpc:
                receipts = Receipts(Path(tmp))
                def run():
                    return self.native.guide_queued('t','active','queue-id','client-id',self.version)
                for _ in range(2):
                    self.assertEqual(receipts.submit('t','op',['guide'],run),'checkQueue')
                self.assertEqual([c.args[0] for c in rpc.call_args_list].count('turn/steer'),1)
                if len(outcome)==1:
                    self.assertNotIn('thread/queue/delete',[c.args[0] for c in rpc.call_args_list])

    def test_definite_refusal_can_retry_ambiguous_failure_cannot(self):
        with tempfile.TemporaryDirectory() as tmp, patch.object(self.native,'_call',
                side_effect=[RpcRejected('ended'),NativeError('lost')]) as rpc:
            receipts = Receipts(Path(tmp))
            def run():
                return self.native.steer('t','active','op',self.row['input'])
            with self.assertRaises(NotSent):
                receipts.submit('t','op',['guide'],run)
            self.assertEqual(receipts.get('t','op'),'missing')
            with self.assertRaises(NativeError):
                receipts.submit('t','op',['guide'],run)
            self.assertEqual(receipts.submit('t','op',['guide'],run),'unknown')
            self.assertEqual(rpc.call_count,2)

    def test_auto_started_follow_up_is_steerable_only_if_live(self):
        state = {'thread':{'id':'t','status':{'type':'active'}}}
        active = {'data':[{'id':'next','status':'inProgress'}]}
        with patch.object(self.native,'_call',side_effect=[state,active]):
            self.assertEqual(self.native.steer_source('t','next'),'bridge')
        self.assertEqual(self.native.owned_turns['t'],'next')

    def test_resumed_thread_is_rechecked_and_no_settings_are_forced(self):
        # The mock sequence covers a private reader, even on a shared desktop.
        self.native.control_socket = Path(self.enterContext(tempfile.TemporaryDirectory()))/'absent.sock'
        end={'id':'last','completedAt':9,'status':'completed'}
        def start(check=lambda:None):
            self.native.start_selected('new','op','message',None,after='last',authorize=check)
        for change in ({'id':'newer'},{'completedAt':None},{'status':'inProgress'}):
            with patch.object(NativeReader,'_call',side_effect=[{'data':[]},{'thread':{'id':'new'}},
                    {'data':[{**end,**change}]}]) as rpc:
                with self.assertRaises(NotSent):
                    start()
                self.assertNotIn('turn/start',[call.args[0] for call in rpc.call_args_list])
        sequence=[{'data':[]},{'thread':{'id':'new'}},{'data':[end]},{'data':[]}]
        def revoked():
            raise NotSent('失效')
        with patch.object(NativeReader,'_call',side_effect=sequence):
            with self.assertRaises(NotSent):
                start(revoked)
            self.assertFalse(self.native.live)
        with patch.object(NativeReader,'_call',side_effect=sequence+[{'turn':{'id':'active'}}]) as rpc:
            start()
            self.assertEqual(rpc.call_args.args,('turn/start',{'threadId':'new','clientUserMessageId':'op',
                'input':queued('message')['input']}))
            self.assertEqual(self.native.steer_source('new','active'),'bridge')
        self.native.close()


class HttpTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.tmp = tempfile.TemporaryDirectory()
        cls.sid = str(uuid.uuid4())
        cls.path = '/api/threads/' + cls.sid
        cls.native = Native('unused')
        cls.native.thread = lambda sid: {'id':sid,'model':'demo'}
        cls.native.turns = lambda sid, cursor: {'data':[{'id':'active','status':'inProgress','items':[]}]}
        config = {'mode':'password','username':'smoke',**password_record('pass')}
        cls.server = Gateway(0,Path(cls.tmp.name),config,cls.native)
        cls.server.codex_home = Path(cls.tmp.name)
        cls.server.lan = True
        cls.worker = threading.Thread(target=cls.server.serve_forever)
        cls.worker.start()

    @classmethod
    def tearDownClass(cls):
        cls.server.shutdown()
        cls.worker.join()
        cls.server.server_close()
        cls.native.close()
        cls.tmp.cleanup()

    def test_quota_requires_login_and_write_capability(self):
        p = Phone(self.server.server_port)
        with patch.object(self.native,'quota',return_value={'windows':[]}) as get:
            self.assertEqual(p.request('/api/quota')[0],401)
            get.assert_not_called()
            p.login('pass')
            auth = p.request('/api/auth')[1]
            self.assertTrue(auth['quota'])
            self.assertGreater(auth['pairedUntil'],0)
            status,data,headers = p.request('/api/quota')
            self.assertEqual((status,data,headers['Cache-Control']),(200,{'windows':[]},'no-store'))
            get.assert_called_once()
        for path in ['/api/quota',self.path+'/queue',self.path+'/guide']:
            for verb in ('GET','POST'):
                self.assertFalse(read_only_allows(verb,path,''))

    def test_queue_edit_requires_csrf_and_exact_item_version(self):
        p = Phone(self.server.server_port)
        p.login('pass')
        page = {'data':[queued()]}
        with patch.object(self.native,'_call',side_effect=[page,page,page,{'queuedSubmission':queued('修改')}]) as rpc:
            data = p.request(self.path)[1]
            self.assertFalse(data['canSteer'])
            entry = data['queueItems'][0]
            body = {'action':'edit','queued':entry['id'],'client':entry['client'],'text':'修改','revision':entry['revision']}
            self.assertEqual(p.request(self.path+'/queue',body,extra={'X-CSRF-Token':'invalid'})[0],403)
            self.assertEqual(p.request(self.path+'/queue',{**body,'text':' '})[0],400)
            self.assertEqual(p.request(self.path+'/queue',{**body,'revision':'0'*64})[0],409)
            self.assertEqual(p.request(self.path+'/queue',body)[0],200)
            self.assertEqual(rpc.call_args.args[0],'thread/queue/update')
            self.assertEqual(rpc.call_args.args[1]['input'][0]['text'],'修改')

    def test_shared_guidance_uses_expected_turn_and_matching_receipt(self):
        p = Phone(self.server.server_port)
        p.login('pass')
        page = {'data':[queued()]}
        with patch.object(self.native,'steer_source',return_value='shared'), \
             patch.object(self.native.shared,'_call',return_value={'turnId':'active'}) as shared, \
             patch.object(self.native,'_call',side_effect=[page,page,page,{'deleted':True}]) as rpc:
            data = p.request(self.path)[1]
            self.assertTrue(data['canSteer'])
            entry = data['queueItems'][0]
            body = {'turn':'active','queued':entry['id'],'client':entry['client'],'revision':entry['revision']}
            for _ in range(2):
                self.assertEqual(p.request(self.path+'/guide',body)[:2],(200,{'status':'accepted'}))
            shared.assert_called_once_with('turn/steer',{'threadId':self.sid,'expectedTurnId':'active',
                                           'clientUserMessageId':'client-id','input':queued()['input']})
            self.assertEqual(rpc.call_args.args[0],'thread/queue/delete')

    def test_explicit_live_start_requires_same_finished_turn_and_never_falls_back(self):
        phone = Phone(self.server.server_port)
        phone.login('pass')
        done = {'id':'previous','status':'completed','items':[],'completedAt':123}
        body = {'id':str(uuid.uuid4()),'text':'检查这段','liveAfter':'previous'}
        path = self.path+'/send'
        with patch.object(self.native,'turns',return_value={'data':[done]}) as latest, \
             patch.object(self.native,'waiting',return_value=False) as waiting, \
             patch.object(self.native,'start_selected') as start, \
             patch.object(self.native,'enqueue') as enqueue:
            for change in ({'liveAfter':True},{'liveAfter':''},{'steer':'active'},{'selection':{}},{'live':True}):
                self.assertEqual(phone.request(path,{**body,**change})[0],400)
            waiting.return_value=True
            self.assertEqual(phone.request(path,body)[0],409)
            waiting.return_value=False
            for change in ({'status':'inProgress'},{'id':'different'},{'completedAt':None}):
                latest.return_value={'data':[{**done,**change}]}
                self.assertEqual(phone.request(path,body)[0],409)
            start.assert_not_called()
            latest.return_value={'data':[done]}
            for _ in range(2):
                self.assertEqual(phone.request(path,body)[:2],(200,{'status':'accepted'}))
            self.assertEqual(start.call_count,1)
            self.assertEqual(start.call_args.args,(self.sid,body['id'],body['text'],None))
            self.assertEqual(start.call_args.kwargs['after'],'previous')
            self.assertEqual(phone.request(path,{**body,'liveAfter':'changed'})[0],409)
            enqueue.assert_not_called()

    def test_idle_desktop_handoff_is_once_only_and_does_not_replay_on_open_failure(self):
        phone = Phone(self.server.server_port)
        phone.login('pass')
        path = self.path+'/send'
        body = {'id':str(uuid.uuid4()),'text':'请继续'}
        done = {'id':'last','status':'completed','items':[],'completedAt':123}
        item = {**queued(body['text']),'clientUserMessageId':body['id']}
        with patch.object(self.native,'turns',return_value={'data':[done]}), \
             patch.object(self.native,'_queue',return_value={'data':[item]}), \
             patch.object(self.native,'enqueue') as send, \
             patch.object(self.native,'open_on_desktop',side_effect=NativeError('URI unavailable')) as open_chat:
            status, result, _ = phone.request(path,body)
            self.assertEqual((status,result.get('status'),result.get('desktop')),(200,'accepted','failed'))
            self.assertEqual(phone.request(path,body)[1]['status'],'accepted')
            self.assertEqual(phone.request(self.path+'/receipt?id='+body['id'])[1]['status'],'accepted')
            send.assert_called_once_with(self.sid,body['id'],body['text'])
            open_chat.assert_called_once_with(self.sid)

    def test_no_desktop_switch_on_busy_unconfirmed_changed_or_consumed_queue(self):
        phone = Phone(self.server.server_port)
        phone.login('pass')
        done = {'id':'last','status':'completed','items':[],'completedAt':123}
        with patch.object(self.native,'turns') as latest, patch.object(self.native,'_queue') as queue, \
             patch.object(self.native,'enqueue') as send, patch.object(self.native,'open_on_desktop') as open_chat, \
             patch.object(self.server.stopping,'wait',return_value=False):
            for mode in ('busy','uncertain','edited','deleted','prior','other','explicit','new-task'):
                body = {'id':str(uuid.uuid4()),'text':'后续消息'}
                item = {**queued(body['text']),'clientUserMessageId':body['id']}
                if mode=='explicit':
                    body['queueOnly']=True
                latest.return_value={'data':[{'busy':{**done,'status':'inProgress'},
                    'uncertain':{**done,'status':'interrupted','completedAt':None}}.get(mode,done)]}
                queue.return_value={'data':{'edited':[{**item,'input':queued('changed')['input']}],
                    'deleted':[],'prior':[queued(),item],'other':[queued(body['text'])]}.get(mode,[item])}
                with patch('mobile.work_status',return_value={'workState':'inProgress'} if mode=='new-task' else {}):
                    self.assertEqual(phone.request(self.path+'/send',body)[1]['status'],'accepted',mode)
                open_chat.assert_not_called()
            self.assertEqual(send.call_count,8)
            for invalid in (1,'true',False,None):
                self.assertEqual(phone.request(self.path+'/send',{**body,'queueOnly':invalid})[0],400)
