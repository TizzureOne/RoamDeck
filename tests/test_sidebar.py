import json
import os
import sqlite3
import tempfile
import time
import unittest
import uuid
from contextlib import closing
from pathlib import Path
from unittest.mock import patch

from native import Native, NativeError, NativeReader, revision
from mobile import checked_selection
from sidebar import creation_projects, project_sidebar, sidebar, work_status


class SidebarTests(unittest.TestCase):
    def test_models_and_no_queue_deletion_before_confirmed_steering(self):
        client=Native('fake')
        client.control_socket=self.home/'absent.sock'
        model={'model':'demo','supportedReasoningEfforts':[{'reasoningEffort':'high'}],
               'serviceTiers':[{'id':'priority','name':'Fast'}]}
        selection={'model':'demo','effort':'high','tier':'priority'}
        with patch.object(client,'_call',return_value={'data':[model]}):
            self.assertEqual(checked_selection(client,selection),selection)
            for invalid in ({**selection,'tier':'unknown'},{**selection,'effort':'unknown'},
                            {**selection,'approvalPolicy':'any'}):
                with self.assertRaises(ValueError): checked_selection(client,invalid)
        ended={'id':'previous','completedAt':1,'status':'completed'}
        with patch.object(NativeReader,'_call',side_effect=[{'data':[]},{'thread':{'id':'test'}},
                {'data':[ended]},{'data':[]},{'turn':{'id':'turn'}}]) as rpc:
            client.start_selected('test','op','hello',selection,after='previous',authorize=lambda:None)
            self.assertEqual(rpc.call_args.args[1]['serviceTier'],'priority')
        client.live.pop('test').close()
        queue={'data':[{'id':'q','clientUserMessageId':'m','input':[{'type':'text','text':'hi'}]}]}
        version = revision(queue['data'][0]['input'])
        with patch.object(client,'_call',side_effect=[queue,{'turnId':'wrong'}]) as rpc:
            with self.assertRaises(NativeError):client.guide_queued('test','turn','q','m',version)
            self.assertEqual(rpc.call_count,2)
        with patch.object(client,'_call',side_effect=[queue,{'turnId':'turn'},queue,{'deleted':True}]) as rpc:
            client.guide_queued('test','turn','q','m',version)
            self.assertEqual(rpc.call_args.args[0],'thread/queue/delete')
        with self.assertRaises(NativeError):client.steer('test','stale','msg',[])

    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.home = Path(temp.name)
        self.ids = [str(uuid.uuid4()) for _ in range(5)]
        a, b, c, d, e = self.ids
        self.rows = [{'id':sid,'cwd':'C:/private/path'} for sid in self.ids]
        self.data = {
            'local-projects':{'p1':{'name':'同名','rootPaths':['C:/private/a','D:/private/b']},
                              'p2':{'name':'同名'},'other':{'name':'unrelated account'}},
            'project-order':['p2','p1','other'],
            'thread-project-assignments':{tid:{'projectKind':'local','projectId':project}
                    for tid, project in ((a,'p1'),(b,'p2'),(c,'p1'),('missing','other'))},
            'projectless-thread-ids':[d],
            'unified-sidebar-pinned-order-v1':['codex:thread:local:'+e],
            'sidebar-custom-sections-v3':{'owner':{'sections':[
                {'id':'work','name':'重要','itemKeys':['codex:project:p1','chatgpt:project:other',
                                                   'codex:thread:local:missing']}]}}}

    def test_explicit_memberships_no_path_guessing_or_cross_account_data(self):
        assignments, layout = project_sidebar(self.data, self.rows)
        a,b,c,d,e = self.ids
        self.assertEqual(assignments,{a:'p1',b:'p2',c:'p1'})
        self.assertEqual([s['items'] for s in layout['sections']],
                         [['t:'+e],['p:p1'],['p:p2'],['t:'+d]])
        self.assertEqual([x['id'] for x in layout['projects']],['p2','p1'])
        for word in ('private','unrelated','other','missing','rootPaths','owner'):
            self.assertNotIn(word,json.dumps(layout))

    def test_readonly_scoped_settings_and_corrupt_store(self):
        self.assertEqual(sidebar(self.home,self.rows),({},None))
        path = self.home/'.codex-global-state.sqlite'
        with closing(sqlite3.connect(path)) as db, db:
            db.execute('CREATE TABLE settings(scope TEXT,key TEXT,value TEXT)')
            for key,value in self.data.items():
                scope = 'electron-owner-atoms:one' if key.startswith(('sidebar-','unified-')) else 'global'
                db.execute('INSERT INTO settings VALUES (?,?,?)',(scope,key,json.dumps(value)))
        before=path.read_bytes()
        self.assertEqual(sidebar(self.home,self.rows),project_sidebar(self.data,self.rows))
        self.assertEqual(before,path.read_bytes())
        path.write_bytes(b'not a settings file')
        self.assertEqual(sidebar(self.home,self.rows),({},None))

    def test_creation_uses_membership_when_thread_lacks_id_and_checks_both_roots(self):
        data=self.data
        source=data['local-projects']['p1']
        data['app-server-project-id-by-legacy-project-id-by-host']={'host':{'p1':'native'}}
        catalog=[{'id':'native','name':source['name'],'roots':[{'path':p} for p in source['rootPaths']]}]
        def choices(rows):
            return list(creation_projects(self.home,rows,catalog))
        with patch('sidebar.settings',return_value=data):
            matches=choices(self.rows)
            self.assertEqual(len(matches),1)
            self.assertEqual(matches[0],('p1','同名','native','同名',tuple(source['rootPaths'])))
            self.assertFalse(choices([]))
            self.assertFalse(choices([{**self.rows[0],'projectId':'other'}]))
            catalog[0]['roots'].reverse()
            self.assertFalse(choices(self.rows))
            catalog[0]['roots'].reverse()
            catalog[0]['name']='changed'
            self.assertFalse(choices(self.rows))
            catalog[0]['name']=source['name']
            data['app-server-project-id-by-legacy-project-id-by-host']['other']={'p1':'another'}
            catalog.append({**catalog[0],'id':'another'})
            self.assertFalse(choices(self.rows))

    def test_lifecycle_checks_turn_id_and_mode_source(self):
        sid=self.ids[0]
        directory=self.home/'sessions'
        directory.mkdir()
        path=directory/('rollout-date-'+sid+'.jsonl')
        row={'id':sid,'path':str(path),'updatedAt':int(time.time())}
        def write(kind, **payload):
            with path.open('a',encoding='utf8') as out:
                out.write(json.dumps({'type':kind,'payload':payload},separators=(',',':'))+'\n')
        write('event_msg',type='task_started',turn_id='t')
        self.assertEqual(work_status(self.home,row),{'workState':'inProgress'})
        row['reasoningEffort']='persistent'
        write('response_item',role='user',content=[{'text':'x'*310000}])
        self.assertEqual(work_status(self.home,row,{'id':'t'}),{'workState':'inProgress','continuous':True})
        self.assertEqual(work_status(self.home,row,{'id':'older'}),{'continuous':True})
        row['reasoningEffort']='high'
        self.assertNotIn('continuous',work_status(self.home,row))
        write('event_msg',type='task_complete',turn_id='t')
        self.assertEqual(work_status(self.home,row),{'workState':'completed'})
        write('event_msg',type='task_complete',turn_id='u',
              last_agent_message='<heartbeat><decision>DONT_NOTIFY</decision></heartbeat>')
        self.assertEqual(work_status(self.home,row),{'workState':'completed','silent':True})
        self.assertEqual(work_status(self.home,row,{'id':'t'}),{})
        write('event_msg',type='turn_aborted',turn_id='stop')
        self.assertEqual(work_status(self.home,row),{'workState':'interrupted','interruptedTurn':'stop'})
        self.assertEqual(work_status(self.home,{**row,'status':{'type':'active'}}),{'workState':'inProgress'})
        self.assertEqual(work_status(self.home,row,{'id':'t'}),{})
        write('event_msg',type='turn_aborted',turn_id='next')
        self.assertEqual(work_status(self.home,row),{'workState':'interrupted','interruptedTurn':'next'})
        write('event_msg',type='turn_aborted')
        self.assertEqual(work_status(self.home,row),{'workState':'interrupted'})
        self.assertEqual(work_status(directory,row),{})
        self.assertEqual(work_status(self.home,{**row,'id':self.ids[1]}),{})
        self.assertEqual(work_status(self.home,{'id':sid,'daybreakEnabled':True}),{'continuous':True})

    def test_bridge_chats_reachable_by_picker_and_link_without_widening_access(self):
        reader=NativeReader('unused')
        chat={'id':self.ids[0],'originator':'codex_antigravity_bridge','source':'vscode','name':None}
        hidden=[{**chat,'id':self.ids[1],'threadSource':'subagent'},
                {**chat,'id':self.ids[2],'source':{'subAgent':{}}},
                {**chat,'id':self.ids[3],'originator':'unknown'},
                {**chat,'id':self.ids[4],'source':'cli'}]
        with patch.object(reader,'_call',return_value={'data':[chat,*hidden]}) as rpc:
            self.assertEqual(reader.picker(),([chat],None))
            self.assertEqual(reader.thread(chat['id']),chat)
            self.assertEqual(rpc.call_args.args[1]['includedThreadIds'],[chat['id']])
            for call in rpc.call_args_list:
                self.assertTrue(call.args[1]['currentAccountOnly'])
                self.assertFalse(call.args[1]['archived'])
            with self.assertRaises(KeyError):
                reader.thread(self.ids[1])

    def test_sends_move_the_sidebar_without_becoming_unread_replies(self):
        directory = self.home/'sessions'
        directory.mkdir()
        sid = self.ids[0]
        path = directory/('rollout-sends-'+sid+'.jsonl')
        row = {'id':sid, 'path':str(path), 'updatedAt':int(time.time())}
        def append(stamp, kind, **payload):
            with path.open('ab') as out:
                out.write(json.dumps(dict(timestamp=stamp,type=kind,payload=payload)).encode()+b'\n')
            return work_status(self.home,row)
        def user(stamp, text, role='user'):
            return append(stamp,'response_item',type='message',role=role,
                          content=[{'type':'input_text','text':text}])
        append(None,'event_msg',type='task_complete',turn_id='first',completed_at=100,last_agent_message='done')
        append(None,'event_msg',type='task_started',turn_id='second')
        for injected in ('# AGENTS.md instructions for x','<environment_context>x','<turn_aborted>',
                         '<subagent_notification>','<heartbeat>'):
            self.assertNotIn('sentAt', user('1970-01-01T00:03:00Z',injected))
        self.assertNotIn('sentAt',user('bad date','hello'))
        self.assertNotIn('sentAt',user('1970-01-01T00:03:01Z','progress','assistant'))
        sent = user('1970-01-01T00:03:02.125Z','steering')
        self.assertEqual(sent, {'workState':'inProgress','sentAt':182.125,'replyAt':100,'replyTurn':'first'})
        self.assertEqual(sent,append(None,'event_msg',type='agent_message',message='still running'))
        self.assertEqual(sent,append(None,'event_msg',type='context_compacted'))
        answer = user('1970-01-01T08:03:03+08:00','<send_user_message_question_reply>answer')
        self.assertEqual(answer['sentAt'],183)
        self.assertEqual(answer['replyTurn'],'first')
        image = append('1970-01-01T00:03:04Z','response_item',type='message',role='user',
                       content=[{'type':'input_image','image_url':'data:image/png;base64,...'}])
        self.assertEqual(image['sentAt'],184)
        idle = append(None,'event_msg',type='turn_aborted',turn_id='second')
        self.assertEqual(idle['sentAt'],184)
        cold=directory/('rollout-cold-'+sid+'.jsonl')
        cold.write_bytes(path.read_bytes())
        self.assertEqual(work_status(self.home,{**row,'path':str(cold)}),idle)
        again=append('1970-01-01T00:03:05Z','event_msg',type='user_message',message='another')
        self.assertEqual(again['sentAt'],185)
        done=append(None,'event_msg',type='task_complete',turn_id='third',completed_at=195,last_agent_message='ok')
        self.assertEqual(done,{'workState':'completed','replyAt':195,'replyTurn':'third'})

    def test_only_visible_completed_replies_advance_the_sidebar(self):
        directory=self.home/'sessions'
        directory.mkdir()
        sid=self.ids[0]
        path=directory/('rollout-date-'+sid+'.jsonl')
        row={'id':sid,'path':str(path),'updatedAt':int(time.time())}
        def append(kind,turn,**values):
            with path.open('ab') as out:
                out.write(json.dumps({'type':'event_msg','payload':dict(type=kind,turn_id=turn,**values)}).encode()+b'\n')
        def marker():
            info=work_status(self.home,row)
            self.assertNotIn('last_agent_message',info)
            return info.get('replyAt'),info.get('replyTurn')
        append('task_started','a')
        self.assertEqual(marker(),(None,None))
        append('task_complete','a',completed_at=101,last_agent_message='first')
        self.assertEqual(marker(),(101,'a'))
        append('task_started','b')
        append('agent_message','b',phase='commentary',message='progress')
        self.assertEqual(marker(),(101,'a'))
        append('turn_aborted','b')
        append('task_complete','background',completed_at=103,
               last_agent_message='<heartbeat><decision>DONT_NOTIFY</decision></heartbeat>')
        append('task_complete','empty',completed_at=104,last_agent_message=' ')
        self.assertEqual(marker(),(101,'a'))
        cold=directory/('rollout-cold-'+sid+'.jsonl')
        cold.write_bytes(path.read_bytes())
        row['path']=str(cold)
        self.assertEqual(marker(),(101,'a'))
        path=cold
        append('task_complete','c',completed_at=105,last_agent_message='second')
        self.assertEqual(marker(),(105,'c'))

    def test_list_tracks_activity_when_index_lags_and_ignores_stale_starts(self):
        directory=self.home/'sessions'
        directory.mkdir()
        sid=self.ids[0]
        path=directory/('rollout-date-'+sid+'.jsonl')
        started={'type':'event_msg','payload':{'type':'task_started','turn_id':'t'}}
        path.write_text(json.dumps(started)+'\n'+json.dumps({'text':'x'*310000})+'\n',encoding='utf8')
        old=int(time.time())-1800
        row={'id':sid,'path':str(path),'updatedAt':old,'status':{'type':'notLoaded'}}
        self.assertEqual(work_status(self.home,row),{'workState':'inProgress'})
        self.assertEqual(work_status(self.home,row,{'id':'t'}),{'workState':'inProgress'})
        self.assertEqual(work_status(self.home,row,{'id':'previous'}),{})
        self.assertEqual(work_status(self.home,{**row,'status':{'type':'idle'}}),{})
        os.utime(path,(old,old))
        self.assertEqual(work_status(self.home,{**row,'updatedAt':int(time.time())}),{})
        self.assertEqual(work_status(self.home,{**row,'status':{'type':'active'}}),{'workState':'inProgress'})
        with path.open('a',encoding='utf8') as out:
            out.write(json.dumps({'type':'event_msg','payload':{'type':'task_complete','turn_id':'t'}})+'\n')
        self.assertEqual(work_status(self.home,row),{'workState':'completed'})

    def test_picker_caps_pages_deduplicates_and_preserves_access_filter(self):
        reader = NativeReader('unused')
        data = [{'id':'first','originator':'Codex Desktop'},
                {'id':'child','originator':'Codex Desktop','threadSource':'subagent'}]
        pages = [{'data':data+[{'id':str(i),'originator':'Codex Desktop'}],'nextCursor':str(i+1)}
                 for i in range(6)]
        with patch.object(reader,'_call',side_effect=pages) as rpc:
            rows,cursor = reader.picker()
            self.assertEqual(cursor,'5')
            self.assertEqual([r['id'] for r in rows],['first','0','1','2','3','4'])
            for args in rpc.call_args_list:
                params = args.args[1]
                self.assertTrue(params['currentAccountOnly'])
                self.assertTrue(params['useStateDbOnly'])
                self.assertFalse(params['archived'])

    def test_picker_uses_owner_state_only_for_visible_chats_and_survives_disconnection(self):
        client=Native('unused',desktop_shared=lambda:True)
        self.addCleanup(client.close)
        a,b,c,hidden,other=self.ids
        def row(sid,state='notLoaded'):
            return {'id':sid,'originator':'Codex Desktop','status':{'type':state}}
        client.live[c]=NativeReader('unused')
        client.live[c].inbox.latest_turn=(c,'running',True)
        def index(*args):
            return {'data':[row(a),row(b),row(c),dict(row(hidden),threadSource='subagent')]}
        def shared(method,params):
            if method=='thread/loaded/list':
                return {'data':[a,b,hidden,other]}
            self.assertEqual(method,'thread/list')
            self.assertEqual(set(params['includedThreadIds']),{a,b})
            self.assertTrue(params['currentAccountOnly'])
            self.assertFalse(params['archived'])
            return {'data':[dict(row(a,'active'),name='ignore this title'),row(b,'idle'),row(other,'active')]}
        with patch.object(client,'_call',side_effect=index),patch.object(client,'shared_available',return_value=True), \
             patch.object(client.shared,'_call',side_effect=shared) as calls:
            rows,_=client.picker()
            self.assertEqual([r['id'] for r in rows],[a,b,c])
            self.assertEqual([r['status']['type'] for r in rows],['active','idle','active'])
            self.assertNotIn('name',rows[0])
            self.assertEqual(calls.call_count,2)
            calls.side_effect=NativeError('disconnected')
            rows,_=client.picker()
            self.assertEqual([r['status']['type'] for r in rows],['notLoaded','notLoaded','active'])


if __name__ == '__main__':
    unittest.main()
