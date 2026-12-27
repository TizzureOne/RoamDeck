"""Narrow client for the installed Windows Codex runtime. The desktop owns execution."""

import hashlib
import json
import os
import queue
import re
import subprocess
import threading
import time
import uuid
from pathlib import Path

from control import ControlPipe
from message_format import display_text
from phone_files import queued_files, skill_prefix
from quota_bridge import current, login_state, read_snapshot, same_windows
from interactions import COMMAND_TTL, Inbox, STALE


class NativeError(RuntimeError):
    pass


class NotSent(NativeError):
    """A failed precondition or a definitive rejection before submission."""


class RpcRejected(NativeError):
    pass


class WriterBusy(RpcRejected):
    """The desktop can still own an idle conversation."""


def quota_view(snapshot):
    """Only expose usage windows. Never pass account IDs, billing or credit records."""
    buckets = dict(snapshot.get('rateLimitsByLimitId') or {})
    fallback = snapshot.get('rateLimits') or {}
    if fallback:
        buckets.setdefault(fallback.get('limitId') or 'codex', fallback)
    windows = []
    for key in sorted(buckets, key=lambda k: k != 'codex'):
        bucket = buckets[key]
        name = bucket.get('limitName')
        label = (name if isinstance(name, str) and name else key)[:60]
        if key == 'codex':
            label = 'Codex'
        elif label == 'Codex':
            label = 'Codex（其他）'
        for field in ('primary','secondary'):
            limit = bucket.get(field) or {}
            used = limit.get('usedPercent')
            if type(used) is not int or not 0 <= used < 2**53:
                continue
            duration, reset = limit.get('windowDurationMins'), limit.get('resetsAt')
            windows.append({'name':label, 'remaining':max(0,100-used),
                            'minutes':duration if type(duration) is int and duration > 0 else None,
                            'resetsAt':reset if type(reset) is int and 0 < reset < 253402300800 else None})
    return {'windows':windows, 'restricted':snapshot.get('ordinaryUsageAllowed') is False,
            'checkedAt':int(time.time())}


def revision(value):
    return hashlib.sha256(json.dumps(value, sort_keys=True).encode()).hexdigest()


def input_parts(text):
    return text if isinstance(text,list) else [{'type':'text','text':text,'text_elements':[]}]


def skill_options(items, *, standalone=False):
    """Keep paths on this computer. Only enabled items supplied by Codex can be bound."""
    def clean(value):
        if not isinstance(value,str) or re.search(r'(?:[a-zA-Z]:[\\/]|\\\\|/(?:Users|home)/|://)',value):
            return ''
        return ' '.join(value.split())[:180]
    result = {}
    for item in items:
        name,path = item.get('name'),item.get('path')
        if (item.get('enabled') is not True or not isinstance(name,str)
                or not re.fullmatch(r'[\w][\w.+:-]{0,159}',name)
                or not isinstance(path,str) or not path or (standalone and item.get('scope')=='repo')):
            continue
        interface = item.get('interface') or {}
        scope = 'plugin' if item.get('pluginId') else item.get('scope','user')
        key = revision([name,path,scope])
        public = {'id':key,'name':name,'label':clean(interface.get('displayName')) or name,
                  'description':clean(interface.get('shortDescription')) or clean(item.get('shortDescription'))
                                 or clean(item.get('description')),
                  'scope':scope if scope in ('repo','user','plugin','system','admin') else 'user'}
        result[key] = (public,{'type':'skill','name':name,'path':path})
    return result


def queue_entry(row):
    parts = row['input']
    _, text, count = queued_files(parts)
    if len(parts) == 1 and not count and parts[0].get('type') == 'text':
        text = parts[0].get('text','')
    editable = (bool(text.strip()) and len(text) <= 16000 and display_text(text) == text
                and not parts[0].get('text_elements') and not parts[0].get('textElements')
                and not text.lstrip().startswith(('# Response annotations:', '<send_user_message_question_reply>')))
    return {'id':row['id'], 'client':row['clientUserMessageId'], 'revision':revision(parts),
            'text':text if editable else '请在电脑上查看这条消息', 'editable':editable,
            **({'attachments':count} if count and editable else {}),
            **({'skillPrefix':skill_prefix(parts)} if editable and parts[-1].get('type')=='skill' else {})}


class NativeReader:
    timeout = 20

    def __init__(self, executable):
        self.executable = str(executable)
        self.lock = threading.RLock()
        self.process = None
        self.codex_home = None
        self.serial = 0
        self.owned_turns = {}
        self.inbox = Inbox()

    def use_executable(self, executable):
        # Only future launches use this path. Keep active requests and their replies intact.
        self.executable = str(executable)

    def close(self):
        with self.lock:
            self.inbox.close()
            self.owned_turns.clear()
            proc, self.process = self.process, None
            if proc:
                try:
                    proc.stdin.close()
                except OSError:
                    pass
                try:
                    proc.wait(timeout=2)
                except subprocess.TimeoutExpired:
                    proc.kill()  # Only our own stdio reader, never the desktop.
                    proc.wait()

    @staticmethod
    def _reader(stream, replies, inbox):
        try:
            with stream:
                for line in stream:
                    msg = json.loads(line)
                    if not isinstance(msg, dict):
                        return
                    if 'id' in msg and ('result' in msg or 'error' in msg):
                        replies.put(msg)
                    else:
                        inbox.receive(msg)
        except (OSError, ValueError):
            pass
        finally:
            inbox.close()
            replies.put(None)

    def _write(self, obj):
        self.process.stdin.write(json.dumps(obj, ensure_ascii=False).encode('utf-8') + b'\n')
        self.process.stdin.flush()

    def _request(self, method, params):
        self.serial += 1
        self._write({'method': method, 'params': params, 'id': self.serial})
        # The short shared connection probe timeout is too tight for large threads.
        timeout = NativeReader.timeout if method in ('thread/resume','thread/start','turn/start') else self.timeout
        msg = self.replies.get(timeout=timeout)
        if msg is None or msg.get('id') != self.serial:
            raise ConnectionError('原生连接已断开')
        if 'error' in msg:
            error = msg['error']
            code = error.get('code', 'unknown')
            if (method == 'thread/resume' and code == -32600
                    and 'already has an active writer' in str(error.get('message', ''))):
                raise WriterBusy('另一个 Codex 连接正在管理这个会话。')
            raise RpcRejected(f'Codex 未完成 {method}（{code}）')
        return msg['result']

    def _start(self):
        self.process = subprocess.Popen(
            [self.executable, 'app-server', '--stdio'], stdin=subprocess.PIPE,
            stdout=subprocess.PIPE, stderr=subprocess.DEVNULL,
            creationflags=subprocess.CREATE_NO_WINDOW if os.name == 'nt' else 0,
        )
        threading.Thread(target=self._reader, args=(self.process.stdout, self.replies, self.inbox),
                         daemon=True).start()

    def _connect(self):
        if self.process is not None and self.process.poll() is None:
            return
        if self.process is not None:
            self.close()
        self.replies = queue.Queue()
        self.inbox = Inbox()
        try:
            self._start()
            info = self._request('initialize', {'clientInfo': {'name': 'roamdeck', 'version': '1.0'},
                                                'capabilities': {'experimentalApi': True}})
            self.codex_home = info.get('codexHome')
            self._write({'method': 'initialized'})
        except Exception:
            self.close()
            raise

    def _call(self, method, params):
        with self.lock:
            try:
                self._connect()
                return self._request(method, params)
            except (OSError, queue.Empty):
                self.close()
                raise NativeError('原生连接中断，请刷新确认进度') from None

    @staticmethod
    def is_desktop(row):
        return (row.get('threadSource') != 'subagent' and not isinstance(row.get('source'), dict)
                and (row.get('originator') in ('Codex Desktop', 'codex_work_desktop', 'codex_mobile_bridge', 'roamdeck')
                     or (row.get('source') == 'vscode'
                         and (not row.get('originator') or row.get('originator') == 'codex_antigravity_bridge'))))

    def list(self, cursor=None, thread_id=None, *, limit=24):
        return self._index_page(cursor, [thread_id] if thread_id else None, limit)

    def _index_page(self, cursor, ids, limit):
        params = {'limit': limit, 'sortKey': 'updated_at', 'currentAccountOnly': True,
                  'useStateDbOnly': True, 'archived': False}
        if cursor:
            params['cursor'] = cursor
        if ids:
            params['includedThreadIds'] = ids
        page = self._call('thread/list', params)
        return [row for row in page['data'] if self.is_desktop(row)], page.get('nextCursor')

    def picker(self, cursor=None):
        # Collect the desktop index, not individual transcripts. Keep a real cursor
        # on slower machines and large accounts so the user can continue manually.
        rows = {}
        start = time.monotonic()
        for _ in range(5):
            page, after = self.list(cursor, limit=100)
            rows.update((row['id'], row) for row in page)
            if after == cursor:
                after = None
            cursor = after
            if not cursor or time.monotonic() - start >= 4:
                break
        return list(rows.values()), cursor

    def thread(self, thread_id):
        rows, _ = self.list(thread_id=thread_id)
        if not rows or rows[0]['id'] != thread_id:
            raise KeyError('找不到此账号下的桌面会话')
        return rows[0]

    def turns(self, thread_id, cursor=None, *, limit=4):
        return self._call('thread/turns/list', {'threadId': thread_id, 'cursor': cursor,
                          'limit': limit, 'sortDirection': 'desc', 'itemsView': 'full'})

    def poll_turns(self, thread_id, known_head):
        # The phone merges an overlapping first turn with already loaded history.
        # A different head (including undo or a missed turn) needs a normal page.
        latest = self.turns(thread_id, limit=1)
        if latest['data'] and latest['data'][0]['id'] == known_head:
            return latest
        return self.turns(thread_id)

    def waiting(self, thread_id):
        page = self._call('thread/queue/list', {'threadId': thread_id, 'limit': 1})
        return bool(page['data'])


class SharedReader(NativeReader):
    """Attach to an existing local app-server only. Closing kills only our proxy."""
    timeout = 3

    def __init__(self, executable, *, socket_path=None):
        super().__init__(executable)
        self.joined = {}
        self.socket_path = socket_path

    def close(self):
        with self.lock:
            self.joined.clear()
            super().close()

    @staticmethod
    def _listen(pipe, replies, inbox):
        try:
            pipe.open()
            replies.put('ready')
            while True:
                value = pipe.receive()
                if not isinstance(value, dict):
                    return
                if 'id' in value and ('result' in value or 'error' in value):
                    replies.put(value)
                else:
                    inbox.receive(value)
        except (OSError, ValueError):
            pass
        finally:
            inbox.close()
            replies.put(None)

    def _start(self):
        command = [self.executable,'app-server','proxy']
        if self.socket_path is not None:
            command.extend(['--sock', str(self.socket_path)])
        self.process = subprocess.Popen(
            command, stdin=subprocess.PIPE,
            stdout=subprocess.PIPE, stderr=subprocess.DEVNULL,
            creationflags=subprocess.CREATE_NO_WINDOW if os.name == 'nt' else 0)
        self.pipe = ControlPipe(self.process)
        threading.Thread(target=self._listen, args=(self.pipe, self.replies, self.inbox), daemon=True).start()
        if self.replies.get(timeout=self.timeout) != 'ready':
            raise ConnectionError('共享服务未连接')

    def _write(self, obj):
        self.pipe.write(obj)


class Native(NativeReader):
    def __init__(self, executable, *, desktop_shared=lambda: False):
        super().__init__(executable)
        self.desktop_shared = desktop_shared
        # An app-server that has resumed a thread may auto-start even the next
        # ordinary queue submission. Keep the desktop queue client unloaded.
        self.live = {}
        self.shared = SharedReader(executable)
        home = Path(os.environ.get('CODEX_HOME') or Path.home()/'.codex')
        self.control_socket = home/'app-server-control'/'app-server-control.sock'
        self.socket_id = None
        self.retry_shared = 0
        self.quota_lock = threading.Lock()
        self.quota_state = None
        self.quota_cache = None
        self.quota_expiry = 0
        self.quota_account = None
        self.quota_floor = 0
        self.quota_shared = False

    def use_executable(self, executable):
        super().use_executable(executable)
        self.shared.use_executable(executable)

    def picker(self, cursor=None):
        rows, after = super().picker(cursor)
        # The independent index reports notLoaded even for running desktop turns.
        # Only enrich existing rows. Never import another server's list or titles.
        visible = {row['id']:row for row in rows}
        for sid, reader in self.live.copy().items():
            if sid not in visible:
                continue
            with reader.inbox.lock:
                latest = reader.inbox.latest_turn
                if not reader.inbox.closed and latest and latest[0] == sid and latest[2]:
                    visible.pop(sid)['status'] = {'type':'active'}
        if visible and self.shared_available():
            try:
                query = {'limit':100}
                for _ in range(5):
                    page = self.shared._call('thread/loaded/list', query)
                    ids = [sid for sid in page['data'] if sid in visible]
                    if ids:
                        loaded, _ = self.shared._index_page(None, ids, len(ids))
                        for row in loaded:
                            status = row.get('status') or {}
                            if row['id'] in ids and status.get('type') in ('active','idle'):
                                visible[row['id']]['status'] = status
                    cursor = page.get('nextCursor')
                    if not cursor or cursor == query.get('cursor'):
                        break
                    query = {'limit':100,'cursor':cursor}
            except (NativeError, OSError, KeyError, TypeError):
                pass  # The optional status lookup must not disable steering.
        return rows, after

    def has_hosted_tasks(self):
        # Status polling must not start a CLI or wait behind a long-running RPC.
        # Only dedicated readers live in this map, never the shared desktop.
        for sid, reader in self.live.copy().items():
            inbox = reader.inbox
            with inbox.lock:
                if inbox.closed:
                    continue
                latest = inbox.latest_turn
                if not latest or latest[0] != sid or latest[2]:
                    return True
        return False

    def close(self):
        with self.lock:
            for reader in self.live.values():
                reader.close()
            self.live.clear()
            self.shared.close()
            super().close()

    def _original_quota(self):
        if self.quota_cache and time.monotonic() < self.quota_expiry and current(self.quota_cache, 30):
            return self.quota_cache
        reader = NativeReader(self.executable)
        try:
            data = reader._call('account/rateLimits/read', {'excludeResetCreditDetails':True})
            self.quota_cache = self.quota_account = None
            result = quota_view(data)
            if not current(result, 30) or login_state(self.executable) != self.quota_state:
                raise NativeError('额度暂时不可用')
            account = data.get('accountId')
            _, home, stamp = self.quota_state
            if (stamp and isinstance(account, str) and account.strip() and reader.codex_home
                    and Path(reader.codex_home) == home):
                self.quota_account = hashlib.sha256(account.encode()).hexdigest()
            self.quota_cache = dict(result, source='native')
            self.quota_expiry = time.monotonic() + 30
            return self.quota_cache
        finally:
            reader.close()

    def quota_overview(self, *, refresh=False):
        return self.quota(overview=True, refresh=refresh)

    def quota(self, *, overview=False, refresh=False):
        # Remote quota checks can be slow. Keep the session and its queue responsive.
        with self.quota_lock:
            state = login_state(self.executable)
            if self.quota_state != state:
                self.quota_state = state
                self.quota_cache = self.quota_account = None
                self.quota_floor = 0
                self.quota_shared = False
            # Prove identity through our own CLI before calling the optional local service.
            proof = None
            failed = False
            if not self.quota_account or refresh:
                try:
                    proof = self._original_quota()
                except NativeError:
                    if not self.quota_account:
                        raise
                    failed = True
            snapshot = read_snapshot(overview) if self.quota_account else None
            if login_state(self.executable) != state:
                raise NativeError('额度暂时不可用')
            if snapshot and snapshot[0] == self.quota_account:
                view = snapshot[1]
                latest = self.quota_cache
                if latest and latest['checkedAt'] >= view['checkedAt']:
                    if not same_windows(latest, view):
                        # Seconds alone cannot order two conflicting readings in the same second.
                        self.quota_floor = latest['checkedAt'] + 1
                    elif refresh:
                        self.quota_floor = max(self.quota_floor, latest['checkedAt'])
                if view['checkedAt'] >= self.quota_floor:
                    self.quota_shared = True
                    return view
            elif snapshot and self.quota_shared and not proof:
                # The other app changed accounts. Never return a pre-switch cached result.
                self.quota_cache = self.quota_account = None
            self.quota_shared = False
            if failed:
                raise NativeError('额度暂时不可用')
            # A reset may have passed while waiting for the local response.
            result = self._original_quota()
            # Keep a newer manual reading separate until a whole new dashboard sample arrives.
            self.quota_floor = max(self.quota_floor, result['checkedAt'])
            return result

    def skills(self, cwd, *, standalone=False):
        if not cwd or not self.local_folder(cwd):
            raise NotSent('此会话的工作目录不可用。')
        try:
            entry, = self._call('skills/list',{'cwds':[str(cwd)],'forceReload':True})['data']
            if Path(entry['cwd']) != Path(cwd):
                raise ValueError
            return skill_options(entry['skills'],standalone=standalone)
        except (NativeError, KeyError, ValueError, TypeError, OSError):
            raise NotSent('未能读取此项目的技能，请稍后重试。') from None

    def model_options(self):
        models = []
        page = self._call('model/list', {'limit':100,'includeHidden':False})
        for item in page['data']:
            if item.get('hidden') or not item.get('model'):
                continue
            efforts = [e['reasoningEffort'] for e in item.get('supportedReasoningEfforts', [])]
            if not efforts:
                continue
            models.append({'id':item['model'], 'name':item.get('displayName') or item['model'],
                           'isDefault':item.get('isDefault') is True,
                           'default':item.get('defaultReasoningEffort'), 'efforts':efforts,
                           'tiers':[{'id':t['id'],'name':t['name']} for t in item.get('serviceTiers') or []]})
        return models

    def rename(self, thread_id, title):
        # Metadata writes don't require thread/resume or ownership of a turn.
        # Prefer the owner when available so it also gets the name notification.
        reader = self.live.get(thread_id)
        if reader is None:
            reader = self.shared if self.desktop_shared() and self.shared_available() else self
        try:
            reader._call('thread/name/set', {'threadId':thread_id, 'name':title})
        except RpcRejected:
            raise NotSent('Codex 未接受新名称，请核对会话后重试。') from None

    def _release_finished(self, thread_id):
        reader = self.live.get(thread_id)
        if reader is None:
            return
        state = reader._call('thread/read', {'threadId':thread_id,'includeTurns':False})['thread']
        if state['status']['type'] == 'active' or reader.waiting(thread_id):
            return
        # A queued follow-up may have started between the history read and
        # the queue becoming empty. Only release after checking the new head.
        rows = reader._call('thread/turns/list', {'threadId':thread_id, 'limit':1,
                            'sortDirection':'desc', 'itemsView':'summary'})['data']
        if rows and rows[0].get('completedAt') and rows[0]['status'] != 'inProgress':
            self.live.pop(thread_id).close()
            self.owned_turns.pop(thread_id,None)

    def turns(self, thread_id, cursor=None, *, limit=4):
        with self.lock:
            reader = self.live.get(thread_id)
            if reader is None:
                return super().turns(thread_id,cursor,limit=limit)
            result = reader.turns(thread_id,cursor,limit=limit)
            if not cursor and result['data'] and result['data'][0].get('completedAt'):
                self._release_finished(thread_id)
            return result

    def compaction(self, thread_id, turn_id):
        # Observe existing subscriptions only. Merely reading a thread must not
        # resume it, take over its writer, or alter its pending approvals.
        with self.lock:
            for reader in (self.live.get(thread_id), self.shared, self):
                if reader is not None:
                    with reader.inbox.lock:
                        event = reader.inbox.compactions.get((thread_id, turn_id))
                        if event:
                            return event

    def _turn_reader(self, thread_id=None):
        # A desktop can retain the write lock long after its last turn ended.
        # Reuse that server when connected, including newly created threads.
        if self.desktop_shared():
            if not self.shared_available():
                raise NotSent('共享后台正在重连，未发送。请稍后重试。')
            return self.shared
        if thread_id and self.shared_available():
            try:
                row = self.shared._call('thread/read', {'threadId':thread_id,'includeTurns':False})['thread']
                if row['id'] == thread_id and row['status']['type'] in ('idle','active'):
                    return self.shared
            except (NativeError, KeyError):
                pass
        return NativeReader(self.executable)

    def start_selected(self, thread_id, operation_id, text, selection, *, after, authorize):
        with self.lock:
            for sid in list(self.live):
                self._release_finished(sid)
            if thread_id in self.live or self.waiting(thread_id):
                raise NotSent('本轮尚未结束或有消息排队。未发送，请刷新。')
            reader = self._turn_reader(thread_id)
            try:
                step = '恢复原会话'
                resumed = reader._call('thread/resume', {'threadId':thread_id,'excludeTurns':True})
                step = '核对上一轮和队列'
                latest = reader._call('thread/turns/list', {'threadId':thread_id,'limit':1,
                                      'sortDirection':'desc','itemsView':'summary'})['data']
                if (resumed['thread']['id'] != thread_id or
                        (resumed['thread'].get('status') or {}).get('type') == 'active'
                        or (after is None and latest)
                        or (after is not None and (not latest or latest[0]['id'] != after
                            or not latest[0].get('completedAt') or latest[0]['status'] == 'inProgress'))
                        or reader.waiting(thread_id)):
                    raise NotSent('会话状态已变化，未启动新一轮，请核对原会话。')
                authorize()
            except NativeError as exc:
                if reader is not self.shared:
                    reader.close()
                if isinstance(exc,NotSent):
                    raise
                if isinstance(exc,WriterBusy):
                    raise NotSent('桌面仍独占此会话，未发送。请从托盘退出 Codex，再用漫游终端「共享启动」。也可改选「交给桌面」。') from None
                raise NotSent(f'未能{step}，消息未发送。请检查电脑连接后重试。') from None
            except Exception:
                if reader is not self.shared:
                    reader.close()
                raise
            self._begin_turn(reader,thread_id,operation_id,text,selection)

    def _begin_turn(self, reader, thread_id, operation_id, text, selection):
        params = {'threadId':thread_id,'clientUserMessageId':operation_id,
                  'input':input_parts(text)}
        if selection is not None:
            params.update(model=selection['model'],effort=selection['effort'],serviceTier=selection['tier'])
        if reader is not self.shared:
            self.live[thread_id] = reader
        try:
            result = reader._call('turn/start',params)
        except RpcRejected:
            if reader is not self.shared:
                self.live.pop(thread_id).close()
            raise NotSent('本轮未启动，请刷新后核对任务。') from None
        if not result.get('turn',{}).get('id'):
            raise NativeError('未收到启动回执，请核对原会话。')
        if reader is not self.shared:
            self.owned_turns[thread_id] = result['turn']['id']

    def _queue(self, thread_id):
        return self._call('thread/queue/list', {'threadId':thread_id,'limit':50})

    def queued(self, thread_id):
        return self._queue(thread_id)['data']

    def queue_view(self, thread_id):
        page = self._queue(thread_id)
        rows = page['data']
        return {'queued':bool(rows), 'queueItems':[queue_entry(q) for q in rows],
                'queueOrder':None if page.get('nextCursor') else revision([r['id'] for r in rows])}

    @staticmethod
    def _active_status(client, thread_id, turn):
        thread = client._call('thread/read', {'threadId':thread_id,'includeTurns':False})['thread']
        if thread['id'] != thread_id or thread['status']['type'] != 'active':
            return None
        latest = client._call('thread/turns/list', {'threadId':thread_id, 'limit':1,
                              'sortDirection':'desc', 'itemsView':'summary'})['data']
        if latest and latest[0]['id'] == turn and latest[0]['status'] == 'inProgress':
            return thread['status']
        return None

    @staticmethod
    def _active(client, thread_id, turn):
        return bool(Native._active_status(client, thread_id, turn))

    def shared_available(self):
        with self.lock:
            try:
                current = self.control_socket.stat().st_ino
            except OSError:
                return False
            if self.socket_id != current:
                if self.socket_id is not None:
                    self.shared.close()
                self.socket_id = current
                self.retry_shared = 0
            return time.monotonic() >= self.retry_shared

    def join_requests(self, thread_id, turn, *, approvals=False):
        # A list/read alone does not subscribe to pending requests. Rejoin only
        # an already active, matching turn on the existing shared server.
        client = self.shared
        with self.lock, client.lock:
            if not self.shared_available():
                return
            previous, retry_at = client.joined.get(thread_id, (None, 0))
            if previous == turn:
                if not approvals or time.monotonic() < retry_at:
                    return
                if client.inbox.cards(thread_id, turn, approvals=True):
                    return
            try:
                status = self._active_status(client, thread_id, turn)
                flags = (status or {}).get('activeFlags') or []
                # An expired card cannot be used again. Only a fresh server request
                # for the same, still waiting turn can create a new one.
                if previous == turn and 'waitingOnApproval' not in flags:
                    return
                if 'waitingOnApproval' in flags and not approvals and 'waitingOnUserInput' not in flags:
                    return 'computer'
                if 'waitingOnUserInput' not in flags and 'waitingOnApproval' not in flags:
                    return
                result = client._call('thread/resume', {'threadId':thread_id,'excludeTurns':True})
                if result['thread']['id'] == thread_id and result['thread']['status']['type'] == 'active':
                    client.inbox.wait_for_replay(thread_id, turn, approvals=approvals)
                    client.joined[thread_id] = (turn, time.monotonic() + COMMAND_TTL)
            except (NativeError, KeyError, OSError):
                return

    def waiting_flags(self, thread_id):
        client = self.live.get(thread_id)
        if client is None:
            if not self.shared_available():
                return []
            client = self.shared
        try:
            row = client._call('thread/read', {'threadId':thread_id,'includeTurns':False})['thread']
            if row['id'] == thread_id and row['status']['type'] == 'active':
                return row['status'].get('activeFlags') or []
        except RpcRejected:
            pass
        except (NativeError, KeyError, OSError):
            if client is self.shared:
                self.retry_shared = time.monotonic() + 30
        return []

    def steer_source(self, thread_id, turn):
        with self.lock:
            if not turn:
                return None
            if thread_id in self.owned_turns:
                if self.owned_turns[thread_id] == turn:
                    return 'bridge'
                # A queued follow-up can start automatically in the same process.
                try:
                    if self._active(self.live.get(thread_id,self), thread_id, turn):
                        self.owned_turns[thread_id] = turn
                        return 'bridge'
                except (NativeError, KeyError):
                    pass
            if not self.shared_available():
                return None
            try:
                if self._active(self.shared, thread_id, turn):
                    return 'shared'
            except RpcRejected:
                pass  # The shared server may own other threads, but not this one.
            except (NativeError, KeyError, OSError):
                self.retry_shared = time.monotonic() + 30
            return None

    def steer(self, thread_id, turn, op, parts):
        with self.lock:
            source = self.steer_source(thread_id, turn)
            if not source:
                raise NotSent('无法连接这一轮，消息未引导。请刷新或在电脑上处理。')
            target = self.live.get(thread_id,self) if source == 'bridge' else self.shared
            try:
                result = target._call('turn/steer', {'threadId':thread_id, 'expectedTurnId':turn,
                                      'clientUserMessageId':op, 'input':parts})
            except RpcRejected:
                raise NotSent('这一轮未接受引导，请刷新后核对任务状态。') from None
            if result.get('turnId') != turn:
                raise NativeError('原会话未确认引导，请核对进度。')

    def requests(self, thread_id, turn=None, *, approvals=False):
        return [card for client in (self.live.get(thread_id,self), self.shared)
                for card in client.inbox.cards(thread_id, turn, approvals=approvals)]

    def interrupt(self, thread_id, turn, authorize):
        with self.lock:
            source = self.steer_source(thread_id, turn)
            target = self.live.get(thread_id,self) if source == 'bridge' else self.shared
            if not source or not self._active(target, thread_id, turn):
                raise NotSent('这一轮已结束或无法控制，未发送中断。')
            authorize()
            try:
                target._call('turn/interrupt', {'threadId':thread_id,'turnId':turn})
            except RpcRejected:
                raise NotSent('本轮未接受中断，请核对最新进度。') from None

    def projects_for_creation(self):
        projects, cursor = [], None
        for _ in range(10):
            result = self._call('project/list', {'limit':100, 'cursor':cursor})
            projects.extend(result['data'])
            after = result.get('nextCursor')
            if not after or after == cursor:
                break
            cursor = after
        return projects

    @staticmethod
    def local_folder(value):
        root = Path(value)
        return (root.is_absolute() and not root.drive.startswith('\\') and
                root.is_dir() and not root.resolve().drive.startswith('\\'))

    def new_on_desktop(self, project_id, name, operation, text, save, authorize,
                       *, expected_roots=None, root_index=0, live=False, selection=None):
        # Starting and immediately queueing on one connection auto-starts the
        # first turn on that connection. Create metadata with a separate, short-
        # lived reader and close it before queueing. Only Desktop opens the turn.
        if project_id is None:
            # A fresh work folder for each unassigned thread. The browser
            # supplies no paths, even when there are no existing conversations.
            authorize()
            documents = Path.home() / 'Documents'
            root = documents / 'Codex' / 'RoamDeck' / (time.strftime('%Y-%m-%d-')+uuid.UUID(operation).hex[:12])
            try:
                if (not self.local_folder(documents) or
                        not root.resolve().is_relative_to(documents.resolve())):
                    raise NotSent('文档目录不可用，请选择已有项目。')
                root.mkdir(parents=True, exist_ok=False)
            except OSError:
                raise NotSent('无法创建独立工作目录，请选择已有项目。') from None
        else:
            try:
                project = self._call('project/read',{'projectId':project_id})['project']
                roots = tuple(item['path'] for item in project['roots'])
                if (project['id'] != project_id or project.get('name') != name
                        or (roots != expected_roots if expected_roots is not None else len(roots) != 1)):
                    raise NotSent('项目或工作目录已变化，请重新选择。')
                root = Path(roots[root_index])
                if not self.local_folder(root):
                    raise NotSent('项目目录已不可用，请重新选择。')
            except (RpcRejected, KeyError, IndexError, TypeError, OSError):
                raise NotSent('无法核对项目，请刷新列表或选择独立会话。') from None
        authorize()
        live = live or selection is not None
        creator = self._turn_reader() if live else NativeReader(self.executable)
        target = None
        try:
            params = {'cwd':str(root),'projectId':project_id,'ephemeral':False}
            if selection is not None:
                params.update(model=selection['model'], serviceTier=selection['tier'])
            row = creator._call('thread/start',params)['thread']
            if (row.get('projectId') != project_id or not row.get('cwd')
                    or Path(row['cwd']).resolve() != root.resolve()):
                raise NativeError('新会话的项目未确认，未发送消息。')
            target = str(uuid.UUID(row['id']))
            save(target)
            creator._call('thread/name/set',{'threadId':target,'name':' '.join(display_text(input_parts(text)[0]['text']).split())[:48] or '附件'})
            if live:
                # The creator already owns the new thread. Keep it through turn/start.
                with self.lock:
                    if creator.waiting(target):
                        raise NotSent('新会话已有排队消息。')
                    authorize()
                    return self._begin_turn(creator,target,operation,text,selection)
            authorize()
        except NotSent:
            # The thread has already been created. Keep its receipt on refusal.
            raise NativeError('新会话已创建，首条消息未发送，请核对。') from None
        finally:
            if creator is not self.shared and self.live.get(target) is not creator:
                creator.close()
        self.enqueue(target, operation, text)
        try:
            self.open_on_desktop(target)
        except NativeError:
            return 'checkQueue'

    def respond(self, thread_id, turn, fp, mode, values, authorize):
        with self.lock:
            for client in (self.live.get(thread_id,self), self.shared):
                with client.lock:
                    inbox = client.inbox
                    if not any(c['fingerprint'] == fp for c in inbox.cards(
                            thread_id, turn, approvals=mode == 'command')):
                        continue
                    if not self._active(client, thread_id, turn) or inbox is not client.inbox:
                        raise NotSent(STALE)
                    authorize()
                    try:
                        ack = inbox.submit(thread_id, turn, fp, mode, values, client._write)
                    except ValueError:
                        raise NotSent('请按原题逐项回答。') from None
                    except OSError:
                        client.close()
                        raise NativeError('连接已断开，请核对原会话。') from None
                    if ack is not None:
                        break
            else:
                raise NotSent(STALE)
        # A write to the transport is not proof that the other end resolved it.
        return 'resolved' if ack.wait(1.5) else 'submitted'

    @staticmethod
    def _match(rows, queued_id, client_id, expected):
        for pos, row in enumerate(rows):
            if (row['id'] == queued_id and row['clientUserMessageId'] == client_id
                    and revision(row['input']) == expected and queue_entry(row)['editable']):
                return pos
        raise NotSent('这条排队消息已变化，请刷新后再操作。')

    def change_queue(self, thread_id, action, queued_id, client_id, expected, *, text=None, order=None):
        with self.lock:
            page = self._queue(thread_id)
            pos = self._match(page['data'], queued_id, client_id, expected)
            params = {'threadId':thread_id,'queuedSubmissionId':queued_id}
            if action == 'edit':
                parts = page['data'][pos]['input']
                prefix, _, _ = queued_files(parts)
                names = skill_prefix(parts)
                if names and text != names and not text.startswith(names+' '):
                    raise NotSent('请保留开头的技能名称，或移除排队消息后重新选择。')
                params['input'] = [dict(parts[0],text=prefix+text), *parts[1:]]
                row = self._call('thread/queue/update',params)['queuedSubmission']
                if (row['id'] != queued_id or row['clientUserMessageId'] != client_id
                        or queue_entry(row)['text'] != text):
                    raise NativeError('修改未确认，请核对队列。')
            elif action == 'delete':
                if self._call('thread/queue/delete',params).get('deleted') is not True:
                    raise NotSent('消息已不在队列中，请刷新。')
            elif action in ('up','down'):
                ids = [r['id'] for r in page['data']]
                dest = pos + (-1 if action == 'up' else 1)
                if page.get('nextCursor') or order != revision(ids) or not 0 <= dest < len(ids):
                    raise NotSent('队列顺序已变化，请刷新后再调整。')
                ids[pos], ids[dest] = ids[dest], ids[pos]
                self._call('thread/queue/reorder', {'threadId':thread_id,'queuedSubmissionIds':ids})
            else:
                raise ValueError('未知队列操作')

    def guide_queued(self, thread_id, turn, queued_id, client_id, expected):
        with self.lock:
            rows = self.queued(thread_id)
            row = rows[self._match(rows, queued_id, client_id, expected)]
            if skill_prefix(row['input']):
                raise NotSent('技能需要在新一轮载入，请保留排队。')
            self.steer(thread_id,turn,client_id,row['input'])
            try:
                # Steering and deletion are separate RPCs. Never delete a concurrent edit.
                self.change_queue(thread_id,'delete',queued_id,client_id,expected)
            except NativeError:
                return 'checkQueue'

    def open_on_desktop(self, thread_id):
        # Same Windows URI as NEKORemote's open_in_desktop. No prompt in the URI.
        try:
            os.startfile('codex://threads/' + str(uuid.UUID(thread_id)))
        except OSError:
            raise NativeError('Windows 未能打开此 Codex 会话链接') from None

    def item(self, thread_id, turn_id, item_id):
        with self.lock:
            reader = self.live.get(thread_id,self)
            entries = reader._call('thread/items/read', {'threadId':thread_id,'turnId':turn_id,
                                                        'itemIds':[item_id]})['data']
        for entry in entries:
            if entry.get('turnId') == turn_id and entry['item'].get('id') == item_id:
                return entry['item']
        raise KeyError('附件消息已不可用')

    def enqueue(self, thread_id, operation_id, text):
        parts = input_parts(text)
        with self.lock:
            # The queue is shared on disk, but only the receiving server wakes
            # its idle threads. Pick once before writing, never replay on error.
            client = self
            if thread_id not in self.live and self.desktop_shared() and self.shared_available():
                # The shared pipe has an 8 MiB frame limit. A queue receipt can
                # include all images as base64. Keep large uploads on stdio.
                try:
                    size = sum(Path(p['path']).stat().st_size for p in parts if p['type']=='localImage')
                except OSError:
                    raise NotSent('附件已失效，请重新选择。') from None
                if size <= 5*1024*1024:
                    client = self.shared
            result = client._call('thread/queue/add', {
                'threadId': thread_id, 'clientUserMessageId': operation_id, 'input': parts,
            })
        if result['queuedSubmission'].get('clientUserMessageId') != operation_id:
            raise NativeError('尚未确认提交回执')
