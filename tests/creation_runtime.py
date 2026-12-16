"""Creation from the HTTPS UI into a temporary local project or independent workspace."""
import json
import os
from pathlib import Path
import sqlite3
import sys
import time
from contextlib import closing
from unittest.mock import patch

from queue_runtime import Native, isolated, entered, finish, seen, op
from desktop_smoke import Gateway, password_record
from phone_question_browser import verify_card


def exercise(mode, package):
    entered.clear()
    finish.clear()
    seen.clear()
    with isolated() as (exe, work):
        home=Path(os.environ['CODEX_HOME'])
        documents=Path.home()/'Documents'
        assert documents.parent == home.parent
        documents.mkdir(exist_ok=True)
        desktop,phone=Native(exe),Native(exe)
        opened=[]
        try:
            project_id=None
            member=op()
            if mode=='new-project':
                second=work/'extra'
                second.mkdir()
                roots=[str(work),str(second)]
                project_id=desktop._call('project/create',{'name':'临时项目','roots':[{'path':p} for p in roots],
                    'idempotencyKey':op()})['project']['id']
                state={'project-order':['legacy'],'local-projects':{'legacy':{'name':'临时项目','rootPaths':roots}},
                    'thread-project-assignments':{member:{'projectKind':'local','projectId':'legacy'}},
                    'app-server-project-id-by-legacy-project-id-by-host':{'client':{'legacy':project_id}}}
                with closing(sqlite3.connect(home/'.codex-global-state.sqlite')) as db, db:
                    db.execute('CREATE TABLE settings(scope TEXT,key TEXT,value TEXT)')
                    db.executemany('INSERT INTO settings VALUES ("global",?,?)',[(k,json.dumps(v)) for k,v in state.items()])
                # Reproduce a desktop list member without projectId, common on Windows.
                phone.picker=lambda cursor=None:([{'id':member,'name':'本机已有会话'}],None)

            def reopen(target):
                opened.append(target)
                assert not seen and desktop.waiting(target)
                data=desktop._call('thread/resume',{'threadId':target,'excludeTurns':True})
                assert data['modelProvider']=='roamtest'
                assert data['thread'].get('projectId')==project_id
                folder=Path(data['thread']['cwd']).resolve()
                if project_id:
                    assert folder==second.resolve()
                else:
                    assert folder.parent==(documents/'Codex/RoamDeck').resolve()
                assert entered.wait(6)
                finish.set()

            config={'mode':'password','username':'fixture',**password_record(op())}
            with patch.object(phone,'open_on_desktop',side_effect=reopen):
                with Gateway(0,work,config,phone) as gateway:
                    verify_card(gateway,work,member,mode,package)
            if mode=='new-live':
                assert not opened
                target,=phone.live
                finish.set()
                until=time.monotonic()+6
                while time.monotonic()<until:
                    turns=phone.turns(target)['data']
                    if target not in phone.live:
                        break
                    time.sleep(.1)
                assert target not in phone.live
                assert [row['status'] for row in turns]==['completed','interrupted']
                messages=[[part['content'][0]['text'] for part in row['items'] if part['type']=='userMessage']
                          for row in reversed(turns)]
                assert messages==[['ROAM-NEW 新建会话测试','ROAM-STEER','ROAM-QUEUED'],
                                  ['ROAM-RESUME','ROAM-SECOND']],messages
                assert not phone.waiting(target)
                entered.clear()
                phone.enqueue(target,op(),'ROAM-DESKTOP')
                assert not entered.wait(.3) and desktop.waiting(target)
                desktop._call('thread/resume',{'threadId':target,'excludeTurns':True})
                assert entered.wait(6) and not desktop.waiting(target)
                print('PASS live create, steer, promote, interrupt, resume, steer, return to desktop')
                return
            assert len(opened)==1 and opened[0]!=member
            assert seen==[1] and not phone.waiting(opened[0])
            print('PASS',mode,'one queued item, expected directory, one original execution')
        finally:
            finish.set()
            phone.close()
            desktop.close()


if __name__=='__main__':
    package=Path(sys.argv[1]).resolve() if len(sys.argv)>1 else None
    for mode in ('new-independent','new-project','new-live'):
        exercise(mode,package)
