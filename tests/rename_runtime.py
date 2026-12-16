"""Rename an active synthetic desktop thread from a trusted mobile browser."""
import contextlib
from pathlib import Path
import sys

from queue_runtime import Native, SharedReader, isolated, entered, finish, seen, msg, op
from desktop_smoke import Gateway, password_record
from phone_question_browser import verify_card
from queue_runtime import fixture_server


def exercise(shared, package=None):
    entered.clear()
    seen.clear()
    finish.clear()
    with isolated() as (exe, work), (fixture_server(exe) if shared else contextlib.nullcontext()):
        desk = SharedReader(exe) if shared else Native(exe)
        bridge = Native(exe, desktop_shared=lambda: shared)
        try:
            row = desk._call('thread/start',{'cwd':str(work),'ephemeral':False})
            assert row['modelProvider'] == 'roamtest'
            sid = row['thread']['id']
            turn = desk._call('turn/start',{'threadId':sid,'input':msg('ROAM-RENAME'),
                                             'clientUserMessageId':op()})['turn']
            assert entered.wait(5)
            desk._call('thread/name/set',{'threadId':sid,'name':'待命名'})
            cfg = {'mode':'password','username':'smoke',**password_record('fixture')}
            with Gateway(0,work,cfg,bridge) as gateway:
                verify_card(gateway,work,sid,'rename',package)
            assert desk.thread(sid)['name'] == '周末旅行 🧭'
            current = desk._call('thread/read',{'threadId':sid,'includeTurns':False})['thread']
            assert current['name'] == '周末旅行 🧭' and current['status']['type'] == 'active'
            assert desk.turns(sid)['data'][0]['id'] == turn['id']
            assert not desk.waiting(sid) and seen == [1]
            print('PASS', 'shared' if shared else 'private', 'same title, original turn, no queue or extra request')
        finally:
            finish.set()
            bridge.close()
            desk.close()


if __name__ == '__main__':
    package = Path(sys.argv[1]).resolve() if len(sys.argv)>1 else None
    for shared in (False, True):
        exercise(shared,package)
