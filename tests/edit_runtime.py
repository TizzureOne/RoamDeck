"""Edit actual synthetic Codex turns through the phone API. No real account or model."""
from contextlib import nullcontext
from pathlib import Path
import threading

from queue_runtime import Native, SharedReader, isolated, fixture_server, entered, finish, seen, msg, op
from model_runtime import wait_complete
from desktop_smoke import Gateway, Phone, password_record


def exercise(shared):
    entered.clear()
    seen.clear()
    finish.set()
    with isolated() as (exe, work), (fixture_server(exe) if shared else nullcontext()):
        desk = SharedReader(exe) if shared else Native(exe)
        bridge = Native(exe, desktop_shared=lambda: shared)
        try:
            source = desk._call('thread/start', {'cwd':str(work), 'ephemeral':False})
            assert source['modelProvider'] == 'roamtest'
            sid = source['thread']['id']
            path = '/api/threads/'+sid
            def append(label, *files):
                desk._call('turn/start', {'threadId':sid, 'input':msg('ROAM-'+label)+list(files), 'clientUserMessageId':op()})
                wait_complete(desk, sid)
            append('FIRST')
            image = work/'sample.png'
            image.write_bytes((Path(__file__).resolve().parents[1]/'web/icon.png').read_bytes())
            append('MIDDLE', {'type':'localImage','path':str(image)})
            cfg = {'mode':'password', 'username':'smoke', **password_record('fixture')}
            with Gateway(0, work, cfg, bridge) as gateway:
                worker = threading.Thread(target=gateway.serve_forever, args=(.03,), daemon=True)
                worker.start()
                try:
                    phone = Phone(gateway.server_port)
                    phone.login('fixture')
                    def history():
                        code, data, _ = phone.request(path)
                        assert code == 200, (code, data)
                        return data['turns']
                    def change(rows, index, text):
                        turn = rows[index]
                        item = turn['messages'][0]
                        return {'id':op(), 'text':text, 'edit':{'turn':turn['id'], 'item':item['id'],
                                'token':item['editToken'], 'latest':rows[0]['id']}}
                    def rejected(body):
                        code, data, _ = phone.request(path+'/send', body)
                        assert code == 409 and data.get('notSent'), (code,data)
                        return data['error']
                    before = history()
                    body = change(before, 0, 'ROAM-REPLACEMENT')
                    append('LAST')
                    after = history()
                    if not shared:
                        assert '共享后台' in rejected(body)
                        desk.close()
                    assert '新消息' in rejected(body)
                    assert [row['id'] for row in history()] == [row['id'] for row in after]
                    body = change(after, 1, 'ROAM-REPLACEMENT')
                    rejected({**body,'edit':{**body['edit'],'token':'0'*64}})
                    assert phone.request(path+'/send',{**body,'queueOnly':True})[0] == 400
                    assert seen == [1,2,3]
                    marker = work/'workspace.txt'
                    marker.write_text('keep this', encoding='utf8')
                    finish.clear()
                    entered.clear()
                    for _ in range(2):
                        code, data, _ = phone.request(path+'/send', body)
                        assert code == 200 and data['status']=='accepted', (code, data)
                    assert entered.wait(5) and seen == [1,2,3,2], seen
                    assert not bridge.waiting(sid) and bool(bridge.live) != shared
                    rejected(change(history(), -1, 'ROAM-BUSY'))
                    finish.set()
                    wait_complete(desk if shared else bridge, sid)
                    rows = history()
                    assert [t['messages'][0]['text'] for t in rows] == ['ROAM-REPLACEMENT','ROAM-FIRST']
                    assert len(rows[0]['messages'][0]['files']) == 1 and str(work) not in str(rows)
                    assert rows[-1]['id'] == before[-1]['id']
                    assert phone.request(path+'/receipt?id='+body['id'])[1]['status'] == 'accepted'
                    assert phone.request(path+'/send', change(rows,-1,'ROAM-ONLY'))[0] == 200
                    wait_complete(desk if shared else bridge, sid)
                    assert [t['messages'][0]['text'] for t in history()] == ['ROAM-ONLY']
                    assert seen == [1,2,3,2,1] and marker.read_text(encoding='utf8')=='keep this'
                    print('PASS', 'shared' if shared else 'private', 'same thread, history, workspace, stale and duplicate edits')
                finally:
                    finish.set()
                    gateway.shutdown()
                    worker.join(2)
        finally:
            bridge.close()
            desk.close()


if __name__=='__main__':
    for mode in (True, False):
        exercise(mode)
