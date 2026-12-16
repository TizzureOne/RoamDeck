"""One-shot, ordinary questions initiated by the current Desktop task.

Input and output are JSON on stdio. Pending files are Windows-user encrypted.
Only the live HTTPS gateway offers these questions to a writable browser.
"""
import json
import os
from pathlib import Path
import secrets
import sys
import time
import uuid

HERE = Path(__file__).resolve().parent
if __name__ == '__main__':
    sys.path.insert(0,str(HERE))
    if not (HERE/'native.py').is_file():
        sys.path.insert(0,str(HERE.parent))

from direct_settings import DirectError, read_private, write_private
from interactions import STALE, answers_for, fingerprint, questions
from native import NativeReader, NotSent
from sidebar import lifecycle
from windows_runtime import desktop_paths


class PhoneQuestions:
    def __init__(self, state):
        self.root = state/'phone-questions'

    def _paths(self, sid, key):
        name = str(uuid.UUID(sid))+'-'+str(uuid.UUID(key))
        return tuple(self.root/(name+suffix) for suffix in ('.ask', '.answer', '.ack'))

    def _active(self, sid, turn=None):
        if not self.root.is_dir():
            return
        for path in self.root.glob(str(uuid.UUID(sid))+'-*.ask'):
            try:
                record = read_private(path)
                if (not record or type(record.get('until')) is not int
                        or not time.time() < record['until'] <= time.time()+601
                        or (turn and record['turn'] != turn) or record['thread'] != sid):
                    continue
                source, response, ack = self._paths(sid, record['key'])
                if path != source or response.exists():
                    continue
                items = questions(record['questions'], desktop=True)
                yield ({'fingerprint':fingerprint('phone',record), 'kind':'phone',
                        'questions':items,'turn':record['turn']}, response, ack)
            except (TypeError, KeyError, ValueError, OSError):
                continue

    def cards(self, sid, turn=None):
        return [card for card,_,_ in self._active(sid,turn)][:4]

    def submit(self, sid, turn, fp, values, authorize):
        for card, response, ack in self._active(sid,turn):
            if card['fingerprint'] != fp:
                continue
            try:
                answers_for(card,values)
            except ValueError:
                raise NotSent('请按原题逐项回答。') from None
            authorize()
            receipt = secrets.token_hex(16)
            write_private(response,{'id':fp,'values':values,'receipt':receipt})
            end = time.monotonic()+1.5
            while time.monotonic()<end:
                if ack.is_file() and (read_private(ack) or {}).get('receipt')==receipt:
                    ack.unlink(missing_ok=True)
                    return 'resolved'
                time.sleep(.05)
            return 'submitted'
        raise NotSent(STALE)

    def ask(self, sid, turn, payload, still_current):
        if not isinstance(payload,dict) or set(payload) != {'questions'}:
            raise ValueError
        items = questions(payload['questions'], desktop=True)
        if any(set(q)-{'title','options','multiple'} or type(q.get('multiple',False)) is not bool
               for q in payload['questions']):
            raise ValueError
        if not still_current():
            return {'status':'expired'}
        key = str(uuid.uuid4())
        record = {'key':key,'thread':sid,'turn':turn,'until':int(time.time())+600,**payload}
        fp = fingerprint('phone',record)
        source, response, ack = self._paths(sid,key)
        self.root.mkdir(parents=True, exist_ok=True)
        try:
            write_private(source,record)
            check = time.monotonic()+3
            while time.time()<record['until']:
                if response.is_file():
                    reply = read_private(response)
                    if reply['id']!=fp or not still_current():
                        return {'status':'expired'}
                    answers_for({'questions':items},reply['values'])
                    result = [{'question':q['title'],'answer':reply['values'][q['key']]} for q in items]
                    write_private(ack,{'receipt':reply['receipt']})
                    return {'status':'answered','answers':result}
                if time.monotonic()>=check:
                    if not still_current():
                        return {'status':'expired'}
                    check = time.monotonic()+3
                time.sleep(.2)
            return {'status':'timeout'}
        finally:
            source.unlink(missing_ok=True)
            response.unlink(missing_ok=True)


def ask_current():
    sid = str(uuid.UUID(os.environ['CODEX_THREAD_ID']))
    state = Path(os.environ['LOCALAPPDATA'])/'NekoCodexMobile'
    if not (state/'direct-settings.bin').is_file():
        raise DirectError('本机还没有设置漫游终端直连。')
    payload = json.loads(sys.stdin.buffer.read(100001).decode('utf-8-sig'))
    home = Path(os.environ.get('CODEX_HOME') or Path.home()/'.codex')
    reader = NativeReader(desktop_paths()[1])
    try:
        row = reader.thread(sid)
    finally:
        reader.close()
    active = lifecycle(home,row)
    if active.get('state') != 'inProgress' or not active.get('turn'):
        raise DirectError('没有可核对的当前桌面轮次。')
    return PhoneQuestions(state).ask(sid,active['turn'],payload,lambda:lifecycle(home,row)==active)


if __name__ == '__main__':
    try:
        result = ask_current()
    except (KeyError, ValueError, RuntimeError, OSError, TypeError):
        result = {'status':'unavailable','message':'请核对本机 Codex 会话、直连配置和输入格式。未收到用户回答。'}
    sys.stdout.buffer.write(json.dumps(result,ensure_ascii=False).encode('utf8')+b'\n')
