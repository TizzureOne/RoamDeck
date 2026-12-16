"""Compare a dropped mobile client and a stopped, disposable shared app-server."""
import time
from queue_runtime import Native, SharedReader, entered, finish, isolated, msg, op, seen
from native import NativeError
from queue_runtime import fixture_server


def exercise(shared):
    entered.clear()
    finish.clear()
    seen.clear()
    with isolated() as (exe, work):
        desk = SharedReader(exe) if shared else Native(exe)
        phone = Native(exe, desktop_shared=lambda: shared)
        try:
            with fixture_server(exe):
                data = desk._call('thread/start',{'cwd':str(work),'ephemeral':False})
                assert data['modelProvider'] == 'roamtest'
                sid = data['thread']['id']
                turn = desk._call('turn/start',{'threadId':sid,'clientUserMessageId':op(),
                                               'input':msg('ROAM-CONNECTION')})['turn']['id']
                assert entered.wait(5)
                for _ in range(2):
                    assert phone.thread(sid)['id'] == sid
                    assert phone.steer_source(sid,turn) == ('shared' if shared else None)
                    phone.close()
                    assert Native._active(desk,sid,turn)
                assert seen == [1]
                print('PASS shared =',shared,'desktop turn survived phone disconnect and reconnect')
            # Only the fixture app-server was stopped. Never restart a lost turn.
            try:
                active = Native._active(desk,sid,turn)
            except NativeError:
                active = False
            assert active != shared
            if not shared:
                finish.set()
                deadline = time.monotonic()+5
                while desk.turns(sid)['data'][0]['status'] != 'completed':
                    assert time.monotonic() < deadline
                    time.sleep(.05)
            print('PASS shared =',shared,'after stopping shared server, original connection active =',active)
        finally:
            finish.set()
            phone.close()
            desk.close()


if __name__ == '__main__':
    exercise(False)
    exercise(True)
