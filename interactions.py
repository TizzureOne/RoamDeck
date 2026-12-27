"""Questions visible to the phone. Desktop transcripts are read-only.

A logged asynchronous prompt is not a live RPC. Only a connection that actually
received a server request may send a result to it.
"""

import hashlib
import json
import os
import re
import secrets
import threading
import time
from datetime import datetime
from functools import lru_cache

from sidebar import lifecycle, session_log, turn_snapshot


QUESTION = 'item/tool/requestUserInput'
COMMAND = 'item/commandExecution/requestApproval'
COMMAND_TTL = 300
ASYNC = 'request_user_input_async'
REPLY = '<send_user_message_question_reply>'
END_REPLY = '</send_user_message_question_reply>'
STALE = '问题已处理、已失效或本轮已变化。请刷新。'


def fingerprint(*parts):
    return hashlib.sha256(json.dumps(parts, sort_keys=True).encode()).hexdigest()


def _text(value, limit=4096):
    if not isinstance(value, str) or not value.strip() or len(value) > limit:
        raise ValueError
    value.encode('utf8')
    return value


def questions(raw, *, desktop=False):
    if not isinstance(raw, list) or not 1 <= len(raw) <= 12:
        raise ValueError
    rows, ids = [], set()
    for index, question in enumerate(raw):
        if not isinstance(question, dict) or question.get('isSecret', False) is not False:
            raise ValueError
        title = _text(question.get('title' if desktop else 'question'))
        key = str(index) if desktop else _text(question.get('id'), 1024)
        if key in ids:
            raise ValueError
        ids.add(key)
        options = question.get('options')
        if options is None:
            options = []
        if not isinstance(options, list) or len(options) > 24:
            raise ValueError
        values = []
        for option in options:
            if desktop:
                label, description = option, ''
            elif isinstance(option, dict):
                label, description = option.get('label'), option.get('description', '')
            else:
                raise ValueError
            item = {'label': _text(label, 1500)}
            if description != '':
                item['description'] = _text(description, 2000)
            values.append(item)
        if len({v['label'] for v in values}) != len(values):
            raise ValueError
        row = {'key': key, 'title': title, 'options': values,
               'other': desktop or not values or question.get('isOther') is True}
        if desktop and question.get('multiple') is True:
            if len(values) < 2:
                raise ValueError
            row.update(multiple=True,other=False)
        rows.append(row)
    if len(json.dumps(rows, ensure_ascii=False)) > 32000:
        raise ValueError
    return rows


def answers_for(card, values):
    """Match every answer to the original question. Accept no extra fields."""
    rows = card['questions']
    if not isinstance(values, dict) or set(values) != {q['key'] for q in rows}:
        raise ValueError
    answers = {}
    total = 0
    for row in rows:
        key = row['key']
        if row.get('multiple'):
            chosen = values[key]
            if (not isinstance(chosen,list) or not 1 <= len(chosen) <= len(row['options'])
                    or not all(isinstance(s,str) for s in chosen) or len(set(chosen)) != len(chosen)
                    or not set(chosen).issubset({o['label'] for o in row['options']})):
                raise ValueError
            total += sum(map(len,chosen))
            answers[key] = {'answers':chosen}
            continue
        value = _text(values[key], 4000)
        if not row['other'] and value not in {o['label'] for o in row['options']}:
            raise ValueError
        answers[key] = {'answers': [value]}
        total += len(value)
    if total > 12000:
        raise ValueError
    return {'answers': answers}


def message_for(card, values):
    result = answers_for(card, values)['answers']
    # A regular user message, never a synthetic tool result or a reply envelope.
    text = '\n\n'.join(q['title'] + '\n我的回答是 ' + '、'.join(result[q['key']]['answers'])
                       for q in card['questions'])
    return _text(text, 16000)


def desktop_message(card, values):
    """Serialize the user's selections in the desktop's async reply format.

    The request ID and question text come from the current local turn only.
    This is a user message for turn/steer, never a tool result or approval.
    """
    answers = answers_for(card, values)['answers']
    replies = [{'questionItemId':json.dumps([ASYNC, card['call'], int(q['key'])],
                                             ensure_ascii=False, separators=(',', ':')),
                'question':q['title'], 'answer':'、'.join(answers[q['key']]['answers'])}
               for q in card['questions']]
    body = json.dumps(replies, ensure_ascii=False, separators=(',', ':'))
    return _text(REPLY + '\n' + body + '\n' + END_REPLY, 16000)


def desktop_reply(raw):
    """Recognize only a complete desktop reply in a user message."""
    if not isinstance(raw, str) or not raw.startswith(REPLY) or len(raw) > 96000:
        return []
    raw = raw.rstrip()
    if not raw.endswith(END_REPLY):
        return []
    replies = []
    try:
        values = json.loads(raw[len(REPLY):-len(END_REPLY)])
        if not isinstance(values, list) or not 1 <= len(values) <= 12:
            return []
        for value in values:
            tag = json.loads(value['questionItemId'])
            if (not isinstance(tag, list) or len(tag) != 3 or tag[0] != ASYNC
                    or type(tag[2]) is not int or not 0 <= tag[2] < 12):
                return []
            replies.append((_text(tag[1], 200), str(tag[2]), _text(value['question']), _text(value['answer'], 16000)))
        return replies
    except (ValueError, KeyError, TypeError, RecursionError):
        return []


def _scan(stream, size, snapshot):
    event, offsets = snapshot
    turn = event.get('turn')
    if not turn or event.get('state') != 'inProgress' or not size:
        return None, {}
    stream.seek(size-1)
    if stream.read(1) != b'\n':
        return None, {}
    pending = {}
    for offset in offsets:
        stream.seek(offset)
        line = stream.readline(min(size-offset, 262144))
        if not line.endswith(b'\n'):
            return None, {}
        try:
            event = json.loads(line)
            data = event.get('payload') or {}
            kind = data.get('type')
            if event.get('type') != 'response_item':
                continue
            if kind == 'function_call' and data.get('name') == ASYNC and data.get('status') in (None, 'completed'):
                call = _text(data.get('call_id'), 200)
                items = questions(json.loads(data['arguments'])['questions'], desktop=True)
                if len(pending) < 12:
                    pending[call] = items
            if kind == 'message' and data.get('role') == 'user':
                for part in data['content']:
                    if part.get('type') != 'input_text':
                        continue
                    for call, key, title, _ in desktop_reply(part.get('text')):
                        if call in pending:
                            pending[call] = [q for q in pending[call] if (q['key'], q['title']) != (key, title)]
                            if not pending[call]:
                                del pending[call]
        except (ValueError, KeyError, TypeError, AttributeError, RecursionError):
            continue
    return turn, pending


def _desktop_cards(path, tid):
    with path.open('rb') as stream:
        stat = os.fstat(stream.fileno())
        turn, pending = _scan(stream, stat.st_size, turn_snapshot(path, stream, stat))
    return [{'kind': 'desktop', 'turn': turn, 'questions': items, 'call': call,
             'fingerprint': fingerprint('desktop', tid, turn, call, items)}
            for call, items in pending.items() if items]


def desktop_cards(home, row, turn=None, *, include_call=False):
    try:
        path = session_log(home, row)
        if path:
            cards = _desktop_cards(path, row['id'])
            return [{k:v for k,v in c.items() if include_call or k != 'call'}
                    for c in cards if turn is None or c['turn'] == turn]
    except (OSError, RuntimeError, ValueError, TypeError):
        pass
    return []


# A private desktop does not publish its live approval RPC to other clients.
# Recognise only a literal escalation request, never evaluate logged JavaScript.
_JS_STRING = re.compile(r'''//[^\n]*|/\*.*?\*/|"(?:[^"\\]|\\.)*"|'(?:[^'\\]|\\.)*'|\x60(?:[^\x60\\]|\\.)*\x60''', re.S)


def _escalation(data):
    if data.get('type') == 'function_call' and data.get('name') in ('exec_command', 'shell_command'):
        args = json.loads(data['arguments'])
        if args.get('sandbox_permissions') == 'require_escalated':
            return args.get('justification') or ''
    elif data.get('type') == 'custom_tool_call' and data.get('name') == 'exec':
        # Mask command strings, comments and nested examples before looking up
        # sibling options. Only a literal justification can leave this function.
        if '\0' in data['input']:
            return None
        values = []

        def mask(match):
            raw = match[0]
            if raw.startswith('/'):
                return ' '
            value = raw[1:-1]
            if value in ('sandbox_permissions', 'justification', 'require_escalated'):
                return value
            values.append(raw)
            return '\0' + str(len(values)-1)

        code = _JS_STRING.sub(mask, data['input'])
        for options in re.findall(r'\{([^{}]*)\}', code):
            if not re.search(r'(?:^|,)\s*sandbox_permissions\s*:\s*require_escalated\s*(?:,|$)', options):
                continue
            reason = re.search(r'(?:^|,)\s*justification\s*:\s*\x00(\d+)\s*(?:,|$)', options)
            if not reason:
                return ''
            raw = values[int(reason[1])]
            return json.loads(raw) if raw.startswith('"') else raw[1:-1]
    return None


@lru_cache(maxsize=64)
def _last_approval(path, size, modified):
    with path.open('rb') as stream:
        start = max(0, size - 131072)
        stream.seek(start)
        tail = stream.read(size-start)
    if b'require_escalated' not in tail or not tail.endswith(b'\n'):
        return None
    # A result, a new message, a completed command or a turn boundary supersedes
    # the request. Do not hunt backwards for an older, already answered prompt.
    for line in reversed(tail.splitlines()):
        event = json.loads(line)
        data = event.get('payload') or {}
        if event.get('type') == 'token_usage_record' or (
                event.get('type') == 'event_msg' and data.get('type') == 'token_count'):
            continue
        if event.get('type') != 'response_item' or not data.get('call_id'):
            return None
        reason = _escalation(data)
        if reason is None:
            return None
        requested = datetime.fromisoformat(event['timestamp'])
        if not requested.tzinfo:
            return None
        notice = {'requestedAt':int(requested.timestamp())}
        if (isinstance(reason, str) and 0 < len(reason.strip()) <= 200
                and not re.search(r'[\x00-\x1f\x7f-\x9f\u202a-\u202e\u2066-\u2069<>\\@]|\$\{|://|[a-z]:/|'
                                  r'password|secret|token|api[_ -]?key|bearer|密码|密钥|口令|[a-z0-9_-]{28,}', reason, re.I)):
            notice['reason'] = reason.strip()
        return notice
    return None


def desktop_approval(home, row, turn=None):
    """Read-only evidence of a request, never a capability or a live decision."""
    try:
        now = time.time()
        if ((row.get('status') or {}).get('type') not in (None, 'notLoaded')
                or now - (row.get('updatedAt') or now) > 86400):
            return None
        path = session_log(home, row)
        if not path:
            return None
        stat = path.stat()
        note = _last_approval(path, stat.st_size, stat.st_mtime_ns)
        # Avoid flashing a warning for automatically reviewed / short commands.
        if not note or not 8 <= now - note['requestedAt'] <= 86400:
            return None
        event = lifecycle(home, row, extended=True)
        if (event.get('state') == 'inProgress' and event.get('turn')
                and (turn is None or event['turn'] == turn)):
            return note.copy()
    except (OSError, RuntimeError, ValueError, TypeError, KeyError, IndexError, AttributeError, OverflowError):
        pass
    return None


class Inbox:
    """Transient requests are scoped to one transport and one exact turn."""

    def __init__(self):
        self.lock = threading.RLock()
        self.changed = threading.Condition(self.lock)
        self.pending = {}
        self.compactions = {}
        self.closed = False
        self.latest_turn = None

    def close(self):
        with self.lock:
            self.closed = True
            self.pending.clear()
            self.compactions.clear()
            self.changed.notify_all()

    def _prune(self):
        now = time.monotonic()
        for rid, entry in list(self.pending.items()):
            if entry['until'] <= now:
                del self.pending[rid]

    def receive(self, packet):
        method, data = packet.get('method'), packet.get('params')
        if not isinstance(data, dict) or not isinstance(data.get('threadId'), str):
            return
        tid, rid = data['threadId'], packet.get('id')
        with self.lock:
            if self.closed:
                return
            if method in ('item/started', 'item/completed'):
                item, turn = data.get('item'), data.get('turnId')
                if (isinstance(item, dict) and item.get('type') == 'contextCompaction'
                        and isinstance(turn, str) and turn and isinstance(item.get('id'), str) and item['id']):
                    # An open compaction is absent from thread/turns/list. Keep only
                    # its identity and phase, never the replacement context.
                    key = (tid, turn)
                    state = 'completed' if method == 'item/completed' else 'inProgress'
                    self.compactions[key] = (item['id'], state)
                    if len(self.compactions) > 64:
                        self.compactions.pop(next(iter(self.compactions)))
                return
            if method == 'serverRequest/resolved':
                key = data.get('requestId')
                if type(key) in (str, int) and key in self.pending and self.pending[key]['thread'] == tid:
                    self.pending.pop(key)['resolved'].set()
                return
            if method in ('turn/started', 'turn/completed', 'thread/closed'):
                turn = data.get('turn') or {}
                current = turn.get('id') if isinstance(turn, dict) else None
                for key in list(self.compactions):
                    if key[0] == tid and (method == 'thread/closed' or
                            (current and (key[1] == current) == (method == 'turn/completed'))):
                        del self.compactions[key]
                # A dedicated turn reader owns one thread. Ignore a late completion
                # of its previous turn after a queued follow-up has already begun.
                if method == 'thread/closed' or (isinstance(current, str) and current and
                        (method == 'turn/started' or not self.latest_turn or
                         self.latest_turn[:2] == (tid, current) or not self.latest_turn[2])):
                    self.latest_turn = (tid, current, method == 'turn/started')
                for key, entry in list(self.pending.items()):
                    if entry['thread'] == tid and (method == 'thread/closed' or not current
                            or (entry['view']['turn'] == current) == (method == 'turn/completed')):
                        del self.pending[key]
                return
            if type(rid) not in (str, int):
                return
            self.pending.pop(rid, None)
            if method not in (QUESTION, COMMAND):
                return
            self._prune()
            if len(self.pending) >= 64:
                return
            try:
                _text(data.get('itemId'), 512)
                view = {'turn': _text(data.get('turnId'), 160),
                        'fingerprint': fingerprint(secrets.token_hex(16), rid, method, data)}
                if method == QUESTION:
                    view.update(kind='native', questions=questions(data.get('questions')))
                else:
                    # Only isolated, fully described, one-off command approvals.
                    # No policy edits, credentials, network, additional permissions or session grants.
                    choices = data.get('availableDecisions')
                    if (data.get('kind') not in (None, 'command') or data.get('additionalPermissions')
                            or data.get('networkApprovalContext') or data.get('environmentId') not in (None, 'local')
                            or (choices is not None and (not isinstance(choices, list)
                                                       or 'accept' not in choices
                                                       or not ('decline' in choices or 'cancel' in choices)))):
                        return
                    view.update(kind='command', command=_text(data.get('command'), 12000),
                                deny='decline' if choices is None or 'decline' in choices else 'cancel',
                                cwd=_text(data.get('cwd'), 1500),
                                reason=_text(data['reason'], 3000) if data.get('reason') else '')
                    if re.search(r'[\x00-\x08\x0b-\x1f\x7f\u202a-\u202e\u2066-\u2069]', view['command'] + view['cwd']):
                        return
                lifetime = COMMAND_TTL if method == COMMAND else 3600
                self.pending[rid] = {'thread': tid, 'view': view, 'resolved': threading.Event(),
                                     'until': time.monotonic() + lifetime}
                self.changed.notify_all()
            except (TypeError, ValueError, RecursionError):
                return

    def cards(self, tid, turn=None, *, approvals=False):
        with self.lock:
            self._prune()
            return [e['view'] for e in self.pending.values() if e['thread'] == tid
                    and not e.get('sent') and (not turn or e['view']['turn'] == turn)
                    and (approvals or e['view']['kind'] != 'command')]

    def wait_for_replay(self, tid, turn, *, approvals):
        # The resume reply and the pending request arrive on separate frames.
        # Wait only on first subscription, with the reader free to deliver it.
        with self.changed:
            self.changed.wait_for(lambda: self.closed or self.cards(tid, turn, approvals=approvals),
                                  timeout=.4)

    def submit(self, tid, turn, fp, mode, values, write):
        with self.lock:
            self._prune()
            for rid, entry in self.pending.items():
                view = entry['view']
                if (entry['thread'] != tid or view['turn'] != turn or view['fingerprint'] != fp
                        or entry.get('sent')):
                    continue
                if mode == 'native' and view['kind'] == 'native':
                    result = answers_for(view, values)
                elif mode == 'command' and view['kind'] == 'command' and values in ('accept', view['deny']):
                    result = {'decision': values}
                else:
                    raise ValueError
                entry['sent'] = True
                write({'id': rid, 'result': result})
                return entry['resolved']
        return None
