import os
from pathlib import Path
import tempfile
import threading
import time
import unittest
import uuid
from unittest.mock import patch

from test_mobile import Fixture, SID, TURN
from desktop_smoke import Gateway, Phone, password_record
from turn_edits import reverse_update, UndoConflict


class ReversalTests(unittest.TestCase):
    def test_hunks_are_not_fuzzy_and_eol_is_preserved(self):
        diff = "@@ -1,2 +1,3 @@\n keep\n-old\n+one\n+two\n@@ -5 +6 @@\n-aaa\n+bbb"
        self.assertEqual(reverse_update("keep\r\none\r\ntwo\r\nc\r\nd\r\nbbb\r\n",diff),
                         "keep\r\nold\r\nc\r\nd\r\naaa\r\n")
        self.assertEqual(reverse_update('a\nb\n','@@ -1,2 +1,2 @@\n a\n-c\n+b'),'a\nc\n')
        self.assertEqual(reverse_update('a\nc\n','@@ -2 +1,0 @@\n-b'),'a\nb\nc\n')
        self.assertEqual(reverse_update('a\nb\n','@@ -1,0 +2 @@\n+b'),'a\n')
        self.assertEqual(reverse_update('abc','@@ -1 +1 @@\n-def\n+abc\n\\ No newline at end of file'),'def\n')
        for bad in ('@@ -1 +1 @@\n-b\n+c','@@ -2 +2 @@\n-b\n+a','@@ -1,2 +1 @@\n-b\n+a',
                    '@@ -1 +1 @@\n-b\n+a\n@@ -1 +1 @@\n-z\n+a','not a patch'):
            with self.subTest(bad=bad),self.assertRaises(UndoConflict):
                reverse_update('a\n',bad)


class UndoTests(unittest.TestCase):
    def setUp(self):
        tmp=tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        root=Path(tmp.name)
        self.project=root/'project'
        self.project.mkdir()
        self.a,self.b,self.c=[self.project/name for name in ('a.md','b.md','c.md')]
        self.a.write_bytes(b'a\r\nnew\r\n')
        self.b.write_bytes(b'added\n')
        self.edits=[{'kind':{'type':'update'},'path':str(self.a),'diff':'@@ -1,2 +1,2 @@\n a\n-old\n+middle\n'},
                    {'kind':{'type':'add'},'path':'b.md','diff':'added\n'},
                    {'kind':{'type':'delete'},'path':'c.md','diff':'back\n'},
                    {'kind':{'type':'update'},'path':str(self.a),'diff':'@@ -1,2 +1,2 @@\n a\n-middle\n+new\n'}]
        self.turn={'id':TURN,'completedAt':int(time.time()),'status':'completed','items':[
            {'type':'fileChange','changes':self.edits,'status':'completed','id':'patch-1'},
            {'type':'agentMessage','id':'last','text':'done'}]}
        self.native=Fixture(self.project)
        self.native.lock=threading.RLock()
        self.native.turns=lambda sid,cursor=None:{'data':[self.turn]}
        config={'mode':'password','username':'smoke',**password_record('fixture')}
        self.server=Gateway(0,root,config,self.native)
        self.addCleanup(self.server.server_close)
        worker=threading.Thread(target=self.server.serve_forever,args=(.02,),daemon=True)
        worker.start()
        self.addCleanup(worker.join,2)
        self.addCleanup(self.server.shutdown)
        self.phone=Phone(self.server.server_port)
        self.phone.login('fixture')
        self.chat='/api/threads/'+SID
        self.path=self.chat+'/undo'

    def prepare(self):
        status,data,_=self.phone.request(self.path,{'turn':TURN})
        self.assertEqual(status,200,data)
        self.assertEqual([(f['name'],f['action']) for f in data['files']],
                         [('a.md','edit'),('b.md','remove'),('c.md','restore')])
        self.assertNotIn('new',str(data))
        return {'turn':TURN,'ticket':data['ticket']}

    def original(self):
        self.assertEqual(self.a.read_bytes(),b'a\r\nnew\r\n')
        self.assertEqual(self.b.read_bytes(),b'added\n')
        self.assertFalse(self.c.exists())
        self.assertEqual(len(list(self.project.iterdir())),2)

    def test_two_steps_and_no_replay(self):
        ticket=self.prepare()
        self.original()
        self.assertTrue(self.phone.request(self.chat)[1]['turns'][0]['canUndo'])
        status,answer,_=self.phone.request(self.path,ticket)
        self.assertEqual((status,answer),(200,{'status':'accepted'}))
        self.assertEqual(self.a.read_bytes(),b'a\r\nold\r\n')
        self.assertFalse(self.b.exists())
        self.assertEqual(self.c.read_bytes(),b'back\n')
        self.assertTrue(self.phone.request(self.chat)[1]['turns'][0]['undone'])
        self.a.write_bytes(b'unrelated\n')
        self.assertEqual(self.phone.request(self.path,ticket)[0],409)
        self.assertEqual(self.phone.request(self.path,{'turn':TURN})[0],409)
        self.assertEqual(self.a.read_bytes(),b'unrelated\n')

    def test_recheck_every_file_and_abort_before_writes(self):
        ticket=self.prepare()
        self.b.write_bytes(b'user edit\n')
        self.assertEqual(self.phone.request(self.path,ticket)[0],409)
        self.assertEqual(self.a.read_bytes(),b'a\r\nnew\r\n')
        self.assertEqual(self.b.read_bytes(),b'user edit\n')
        self.assertFalse(self.c.exists())
        self.assertEqual(self.phone.request(self.path,{'turn':TURN})[0],409)
        self.b.write_bytes(b'added\n')
        os.utime(self.b,(self.turn['completedAt'],)*2)
        ticket=self.prepare()
        self.c.write_text('other',encoding='utf8')
        self.assertEqual(self.phone.request(self.path,ticket)[0],409)
        self.assertEqual(self.c.read_text(encoding='utf8'),'other')

    def test_mid_batch_failure_restores_first_file_and_allows_new_confirmation(self):
        ticket=self.prepare()
        from turn_edits import install_file
        def fail_second(path,*args):
            if path==self.b:
                raise OSError('simulated')
            return install_file(path,*args)
        with patch('turn_edits.install_file',side_effect=fail_second):
            self.assertEqual(self.phone.request(self.path,ticket)[0],409)
        self.original()
        self.assertEqual(self.phone.request(self.path,self.prepare())[0],200)

    def test_reject_wrong_session_read_only_queue_and_untrusted_parameters(self):
        other=Phone(self.server.server_port)
        self.assertEqual(other.request(self.path,{'turn':TURN})[0],401)
        other.login('fixture')
        ticket=self.prepare()
        self.assertEqual(other.request(self.path,ticket)[0],409)
        self.assertEqual(self.phone.request(self.path,ticket,extra={'X-CSRF-Token':'bad'})[0],403)
        with patch.object(self.server,'read_only',True):
            self.assertEqual(self.phone.request(self.path,ticket)[0],403)
        for bad in ({**ticket,'path':'a.md'},{**ticket,'diff':'malicious'},{'turn':TURN,'ticket':''}):
            self.assertEqual(self.phone.request(self.path,bad)[0],400)
        for body in ({'turn':str(uuid.uuid4())},{**ticket,'ticket':'a'*32}):
            self.assertEqual(self.phone.request(self.path,body)[0],409)
        with patch.object(self.native,'waiting',return_value=True):
            self.assertEqual(self.phone.request(self.path,{'turn':TURN})[0],409)
        with patch.dict(self.turn,status='inProgress'):
            self.assertEqual(self.phone.request(self.path,{'turn':TURN})[0],409)
        self.original()

    def test_queue_can_change_while_staging_and_ticket_expires(self):
        ticket=self.prepare()
        with patch.object(self.native,'waiting',side_effect=[False,True]):
            self.assertEqual(self.phone.request(self.path,ticket)[0],409)
        self.original()
        ticket=self.prepare()
        key=next(iter(self.server.receipts.undo_checks))
        saved=self.server.receipts.undo_checks[key]
        self.server.receipts.undo_checks[key]=(0,*saved[1:])
        self.assertEqual(self.phone.request(self.path,ticket)[0],409)
        self.original()

    def test_file_has_to_match_the_reviewed_version_even_outside_patch_lines(self):
        self.a.write_bytes(b'a\r\nnew\r\nnotes\r\n')
        os.utime(self.a,(self.turn['completedAt'],)*2)
        ticket=self.prepare()
        self.a.write_bytes(b'a\r\nnew\r\nother\r\n')
        os.utime(self.a,(self.turn['completedAt'],)*2)
        self.assertEqual(self.phone.request(self.path,ticket)[0],409)
        self.assertEqual(self.a.read_bytes(),b'a\r\nnew\r\nother\r\n')
        self.assertFalse(self.c.exists())
        self.assertEqual(self.b.read_bytes(),b'added\n')

    def test_hard_link_refuses_the_whole_turn(self):
        other=self.project.parent/'linked-copy'
        os.link(self.a,other)
        self.assertEqual(self.phone.request(self.path,{'turn':TURN})[0],409)
        self.original()

    def test_skip_nothing_when_one_change_cannot_be_verified(self):
        for bad in ('../file','.git/config','.env','password.txt','file:extra','NUL','nonexistent/b.md'):
            with self.subTest(path=bad),patch.dict(self.edits[1],path=bad):
                self.assertEqual(self.phone.request(self.path,{'turn':TURN})[0],409)
        with patch.dict(self.edits[1]['kind'],move_path='moved.md'):
            self.assertEqual(self.phone.request(self.path,{'turn':TURN})[0],409)
        with patch.dict(self.turn,completedAt=int(time.time())-100):
            self.assertEqual(self.phone.request(self.path,{'turn':TURN})[0],409)
        self.original()
