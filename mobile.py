import argparse
import gzip
import hashlib
import hmac
import io
import json
import os
import re
import select
import shutil
import socket
import threading
import time
import uuid
import phone_files
import turn_edits
from message_format import display_text, FILES, REQUEST
from functools import lru_cache
from http.cookies import CookieError, SimpleCookie
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from urllib.parse import parse_qs, quote, unquote, urlsplit

from approvals import ApprovalBridge, ApprovalOffline
from chat import Conflict, MissingAttachment, MissingSnapshot, OutsideProject, Receipts, annotated_request, attachment, attachment_root, compaction_message, edit_token, file_change, mobile_preview_path, page_view, public_summary
from preview import PLAYABLE, RestrictedDocument, Unavailable, asset_signature, preview
from reports import KEY as REPORT_KEY
from interactions import STALE, desktop_approval, desktop_cards, desktop_message, message_for
from native import Native, NativeError, NativeReader, NotSent, RpcRejected, WriterBusy, input_parts
from quota_bridge import login_state
from sidebar import _recent_lines, creation_projects, history_prefix, label, lifecycle, session_log, sidebar, work_status
from sync_view import Updates, encoded
from vendor.bridge_auth import Auth, LoginRejected, password_record


ROOT = Path(__file__).resolve().parent
STATIC = {'/': ('index.html', 'text/html; charset=utf-8'),
          '/icon.png': ('icon.png', 'image/png'),
          '/icon-512.png': ('icon-512.png', 'image/png'),
          '/manifest.webmanifest': ('manifest.webmanifest', 'application/manifest+json; charset=utf-8'),
          '/report-frame.html': ('report-frame.html', 'text/html; charset=utf-8'),
          '/app.js': ('app.js', 'text/javascript; charset=utf-8'),
          '/katex/katex.min.js': ('katex/katex.min.js', 'text/javascript; charset=utf-8'),
          '/katex/katex.min.css': ('katex/katex.min.css', 'text/css; charset=utf-8'),
          '/notify.js': ('notify.js', 'text/javascript; charset=utf-8'),
          '/style.css': ('style.css', 'text/css; charset=utf-8'),
          '/ui.woff': ('ui.woff', 'font/woff')}
for font in (ROOT / 'web/katex/fonts').glob('KaTeX_*.woff2'):
    if re.fullmatch(r'KaTeX_[A-Za-z0-9-]+\.woff2', font.name):
        STATIC['/katex/fonts/' + font.name] = ('katex/fonts/' + font.name, 'font/woff2')
REPORT_POLICY = ("default-src 'none'; script-src 'unsafe-inline' blob:; style-src 'unsafe-inline' blob: data:; "
                 "img-src blob: data:; media-src blob: data:; font-src blob: data:; connect-src 'none'; "
                 "worker-src 'none'; frame-src 'none'; object-src 'none'; base-uri 'none'; form-action 'none'; "
                 "frame-ancestors 'self'; sandbox allow-scripts")
UUID = r'[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}'
THREAD = re.compile(rf'/api/threads/({UUID})(?:/(send|open|receipt|file|changes|summary|undo|requests|decide|guide|queue|respond|interrupt|rename))?')
READ_THREAD = re.compile(rf'/api/threads/{UUID}')


class ReadOnlyAuth(Auth):
    @staticmethod
    def key(token):
        # Outside the hash: no browser-supplied token can produce this key in writable mode.
        return 'read-only:' + Auth.key(token)


def playback_range(value, size):
    """Single inclusive byte range used by native audio and video controls."""
    match = re.fullmatch(r'bytes=([0-9]{0,20})-([0-9]{0,20})', value.strip(), re.I)
    if not match or not any(match.groups()):
        return None
    left, right = match.groups()
    start = int(left) if left else max(0, size-int(right))
    end = min(size-1,int(right)) if left and right else size-1
    return (start,end) if start<=end else None


def read_only_allows(method, path, query):
    if method == 'POST':
        return not query and path in ('/api/login', '/api/logout')
    if method != 'GET':
        return False
    if path in STATIC:
        return True
    if path == '/api/auth':
        return not query
    if path != '/api/threads' and not READ_THREAD.fullmatch(path):
        return False
    if not query:
        return True
    fields = parse_qs(query, keep_blank_values=True, strict_parsing=True, max_num_fields=1)
    return set(fields) == {'cursor'} and bool(fields['cursor'][0])


def action_key(sid, fp):
    return str(uuid.uuid5(uuid.UUID(sid), 'respond:' + fp))


def credit_view(snapshot):
    """Keep only a displayable Codex balance. Never forward a raw billing record."""
    buckets = snapshot.get('rateLimitsByLimitId') or {}
    if not isinstance(buckets, dict):
        return
    bucket = buckets.get('codex', snapshot.get('rateLimits'))
    if not isinstance(bucket, dict) or bucket.get('limitId') not in (None, 'codex'):
        return
    credits = bucket.get('credits')
    if not isinstance(credits, dict):
        return
    if credits.get('unlimited') is True:
        return {'unlimited':True}
    balance = credits.get('balance')
    if isinstance(balance, str) and re.fullmatch(r'[0-9]{1,18}(?:\.[0-9]{1,18})?', balance):
        whole, _, fraction = balance.partition('.')
        amount = (whole.lstrip('0') or '0') + '.' + fraction
        return {'balance':amount.rstrip('0').rstrip('.')}
    if balance is None and credits.get('hasCredits') is True:
        return {'available':True}


def phone_quota(native, overview, refresh):
    """Pair the existing usage/trend snapshot with separately timed, same-account credits."""
    state = login_state(native.executable) if isinstance(native, Native) else None
    fetch = native.quota_overview if overview else native.quota
    view = fetch(refresh=True) if refresh else fetch()
    if not state:
        return view
    # The desktop trend feed deliberately excludes balances. Reuse one private
    # account read across the drawer, detail page and concurrent phone tabs.
    with native.quota_lock:
        if state != login_state(native.executable):
            raise NativeError('额度暂时不可用')
        account = native.quota_account
        if not account:
            return view
        if state != native.quota_state:
            raise NativeError('额度暂时不可用')
        cached = getattr(native, 'phone_credits', None)
        if cached and cached[:2] == (state, account) and time.monotonic() < cached[2]:
            credits = cached[3]
        else:
            reader = NativeReader(native.executable)
            reader.timeout = 5
            try:
                data = reader._call('account/rateLimits/read', {'excludeResetCreditDetails':True})
            except (NativeError, OSError):
                data = {}
            finally:
                reader.close()
            if state != login_state(native.executable):
                raise NativeError('额度暂时不可用')
            owner = data.get('accountId') if isinstance(data,dict) else None
            credits = None
            if isinstance(owner, str) and owner and reader.codex_home:
                if hashlib.sha256(owner.encode()).hexdigest() != account or Path(reader.codex_home) != state[1]:
                    raise NativeError('额度暂时不可用')
                credits = credit_view(data)
                if credits:
                    credits['checkedAt'] = int(time.time())
            native.phone_credits = (state, account, time.monotonic()+30, credits)
        return {**view, 'credits':credits}


def preview_project_roots(app):
    # Apply the same account and local-project checks as the project picker.
    if not hasattr(app.native,'projects_for_creation') or not hasattr(app.native,'picker'):
        return
    rows, _ = app.native.picker()
    for *_, roots in creation_projects(app.codex_home,rows,app.native.projects_for_creation()):
        for value in roots:
            path = Path(value)
            if path.is_absolute() and not path.drive.startswith('\\'):
                yield path


def new_thread_choices(app):
    """Fetch on demand, never disclose a full path or accept one from a browser."""
    rows, _ = app.native.picker()
    if not rows:
        return {}
    result = {}
    projects = app.native.projects_for_creation()
    for old, name, pid, title, roots in creation_projects(app.codex_home, rows, projects):
        for index, path in enumerate(roots):
            if not app.native.local_folder(path):
                continue
            key = hashlib.sha256(encoded([old,pid,title,roots,index])).hexdigest()
            view = {'project':old,'name':name,'projectKey':key}
            if len(roots)>1:
                view['folder'] = str(index+1)+' · '+(label(Path(path).name) or '工作目录')
            result[key] = (view, (pid,title,roots,index))
    return result


def _model_records(stream, size, sid, minimum=0):
    """Read only typed settings and context records, never text from a message."""
    for offset, line in _recent_lines(stream, size, minimum):
        if b'"turn_context"' not in line and b'"thread_settings_applied"' not in line:
            continue
        try:
            row = json.loads(line)
            payload = row.get('payload')
            if not isinstance(payload, dict):
                continue
            if row.get('type') == 'turn_context':
                yield offset, offset+len(line)+1, payload, None
            elif (row.get('type') == 'event_msg' and payload.get('type') == 'thread_settings_applied'
                  and payload.get('thread_id') == sid and isinstance(payload.get('thread_settings'), dict)):
                yield offset, None, None, payload['thread_settings']
        except (ValueError, AttributeError, RecursionError):
            continue


def _turn_model(stream, size, path, sid, turn):
    """Pair a turn's own context with its launch settings, ignoring subsequent defaults."""
    context = settings = following = None
    for offset, end, record, applied in _model_records(stream, size, sid):
        if applied is not None:
            if context is not None:
                settings = applied
                break
            following = (offset, applied)
        elif context is None and record.get('turn_id') == turn:
            context, context_end = record, end
            # On a new thread the first snapshot can directly follow turn_context.
            if following and following[0] == end:
                settings = following[1]
                break
    if context is None:
        raise LookupError  # The writer may still be flushing the first records. Retry on the next poll.
    if settings is None:
        prefix = history_prefix(path, sid)
        if prefix:
            parent, end = prefix
            with parent.open('rb') as stream:
                settings = next((v for *_,v in _model_records(stream,end,sid) if v is not None), None)
    model, effort = context.get('model'), context.get('effort')
    if not isinstance(model,str) or not re.fullmatch(r'[\w.-][\w.:+-]{0,127}', model):
        raise ValueError
    result = {'model':model}
    if isinstance(effort,str) and re.fullmatch(r'[a-z0-9_-]{1,32}',effort):
        result['effort'] = effort
    if (settings and settings.get('model') == model and settings.get('reasoning_effort') == effort):
        tier = settings.get('service_tier')
        if tier in ('priority','fast','ultrafast','default','standard'):
            result['tier'] = tier
    return result, context_end


class _ModelIndex:
    """Retain just the three display fields while a long turn streams new records."""
    def __init__(self):
        self.lock = threading.Lock()
        self.end = 0

    def read(self, path, stream, info, sid, turn):
        with self.lock:
            size = info.st_size
            if self.end and self.end == size and self.modified == info.st_mtime_ns:
                return self.result
            reuse = False
            if 0 < self.end < size and self.end > self.context_end:
                # Only reuse a complete, append-only prefix. A context at EOF
                # may still be waiting for the adjacent settings record.
                stream.seek(max(0, self.end-128))
                if hashlib.sha256(stream.read(min(self.end,128))).digest() == self.anchor:
                    reuse = not any(record and record.get('turn_id') == turn
                                    for _,_,record,_ in _model_records(stream,size,sid,self.end))
            if not reuse:
                self.result, self.context_end = _turn_model(stream,size,path,sid,turn)
            stream.seek(max(0,size-128))
            anchor = stream.read(min(size,128))
            if anchor.endswith(b'\n'):
                self.end, self.modified = size, info.st_mtime_ns
                self.anchor = hashlib.sha256(anchor).digest()
            return self.result


@lru_cache(maxsize=64)
def _model_index(path, inode, sid, turn):
    return _ModelIndex()


def running_model(home, thread, turn):
    try:
        path = session_log(home,thread)
        if path:
            with path.open('rb') as stream:
                info = os.fstat(stream.fileno())
                if info.st_nlink == 1:
                    sid = thread['id']
                    return _model_index(path,info.st_ino,sid,turn).read(path,stream,info,sid,turn)
    except (OSError, LookupError, ValueError, TypeError, RuntimeError):
        pass


def action_cards(app, thread, turn, approvals):
    sid = thread['id']
    live = app.native.requests(sid, turn, approvals=approvals) if hasattr(app.native, 'requests') else []
    if hasattr(app,'phone_questions'):
        live.extend(app.phone_questions.cards(sid,turn))
    titles = {q['title'] for c in live for q in c.get('questions', ())}
    fallback = [card for card in desktop_cards(app.codex_home, thread, turn)
                if not any(q['title'] in titles for q in card['questions'])]
    return [card for card in live + fallback
            if app.receipts.get(sid, action_key(sid, card['fingerprint'])) == 'missing']


def attention(app, thread, state, approvals):
    sid = thread['id']
    if hasattr(app,'phone_questions') and app.phone_questions.cards(sid):
        return 'question'
    live = app.native.requests(sid, approvals=True) if hasattr(app.native, 'requests') else []
    flags = (thread.get('status') or {}).get('activeFlags') or []
    if not live and not flags and state in ('completed','interrupted','failed'):
        return None
    hint = desktop_approval(app.codex_home, thread) if not live and not flags else None
    if state != 'inProgress' and not live and not flags and not hint:
        return None
    if not flags and not live and hasattr(app.native, 'waiting_flags'):
        flags = app.native.waiting_flags(sid)
    if any(c['kind'] == 'command' for c in live) or 'waitingOnApproval' in flags:
        return 'command' if approvals else 'computer'
    if live or 'waitingOnUserInput' in flags:
        return 'question'
    if hint:
        return 'computer'
    for card in desktop_cards(app.codex_home, thread):
        if app.receipts.get(sid, action_key(sid, card['fingerprint'])) != 'missing':
            continue
        if hasattr(app.native, 'steer_source') and app.native.steer_source(sid, card['turn']) == 'shared':
            return 'question'
        return 'desktop'
    return None


def approval_notice(app, thread, turn, source, confirmed):
    # Only a live command card can grant authority. Unloaded private turns
    # can provide a timestamp and reason, but cannot confirm a decision.
    flags = (thread.get('status') or {}).get('activeFlags') or []
    if source and not confirmed and hasattr(app.native, 'waiting_flags'):
        flags = app.native.waiting_flags(thread['id'])
    if confirmed or 'waitingOnApproval' in flags:
        return {'confirmed':True}
    if not source and not flags:
        hint = desktop_approval(app.codex_home, thread, turn)
        if hint:
            return {'confirmed':False, **hint}
    return None


def thread_title(row):
    for field in ('name', 'preview'):
        value = row.get(field)
        if isinstance(value, str) and value.strip():
            value = display_text(value)
            if not value.strip():
                return '自动任务'
            if value.lstrip().startswith(FILES):
                return '含附件的会话'
            if field == 'preview':
                value, notes = annotated_request(value)
                if notes and not value.strip():
                    value = notes[0]['comment'] or notes[0]['quote']
                elif value.lstrip().startswith('# Response annotations:'):
                    return '引用回复'
            return ' '.join(value.split())[:100]
    return '未命名会话'


def thread_row(row):
    result = {'id': row['id'], 'title': thread_title(row)}
    for field in ('updatedAt','createdAt'):
        if type(row.get(field)) is int and row[field]>0:
            result[field] = row[field]
    return result


def checked_selection(native, choice):
    if (not isinstance(choice,dict) or set(choice) != {'model','effort','tier'}
            or not all(isinstance(x,str) for x in (choice['model'],choice['effort']))
            or not (choice['tier'] is None or isinstance(choice['tier'],str))):
        raise ValueError('模型设置无效')
    try:
        options = native.model_options()
    except NativeError:
        raise NotSent('暂时无法核对模型设置，未发送。请稍后重试。') from None
    for option in options:
        if (option['id'] == choice['model'] and choice['effort'] in option['efforts']
                and choice['tier'] in [None]+[tier['id'] for tier in option['tiers']]):
            return choice
    raise ValueError('所选组合已不可用')


def undo_id(sid,turn):
    return str(uuid.uuid5(uuid.UUID(sid),'undo:'+turn))


def undo_request(app,thread,session_key,body,authorize):
    sid = thread['id']
    turn,ticket = body.get('turn'),body.get('ticket')
    if (set(body) not in ({'turn'},{'turn','ticket'}) or not isinstance(turn,str)
            or not re.fullmatch(UUID,turn) or 'ticket' in body and
            (not isinstance(ticket,str) or not re.fullmatch(r'[0-9a-f]{32}',ticket))):
        raise ValueError
    key = undo_id(sid,turn)
    with app.native.lock:
        authorize()
        history = app.native.turns(sid,None)['data']
        if (not history or history[0]['id']!=turn or history[0]['status']!='completed'
                or not finished_turn(history[0]) or app.native.waiting(sid)
                or work_status(app.codex_home,thread,history[0]).get('workState')=='inProgress'):
            raise Conflict('只可撤销最近已完成的一轮，请先等当前任务和队列结束。')
        if app.receipts.get(sid,key)!='missing':
            raise Conflict('撤销已提交，请刷新会话确认结果。')
        checks = app.receipts.undo_checks
        now = time.monotonic()
        for owner in list(checks):
            if checks[owner][0]<now:
                del checks[owner]
        if ticket:
            prior = checks.pop(session_key,None)
            if not prior or prior[1:3]!=(key,ticket):
                raise Conflict('确认已失效，请重新核对文件。')
        try:
            files = turn_edits.plan(thread['cwd'],history[0])
        except (ValueError,OSError):
            raise Conflict('存在冲突或无法逐行核对的文件，整轮未撤销。') from None
        fingerprint = turn_edits.fingerprint(files)
        authorize()
        if not ticket:
            ticket = uuid.uuid4().hex
            checks[session_key] = (now+120,key,ticket,fingerprint)
            return {'ticket':ticket,'files':[file.summary() for file in files]}
        if fingerprint!=prior[3]:
            raise Conflict('确认期间文件已变化，整轮未撤销。')

        def recheck():
            latest = app.native.turns(sid,None)['data']
            current = app.native.thread(sid)
            if (not latest or latest[0]['id']!=turn or latest[0].get('status')!='completed'
                    or current.get('cwd')!=thread.get('cwd') or app.native.waiting(sid)
                    or work_status(app.codex_home,current,latest[0]).get('workState')=='inProgress'):
                raise NotSent('任务或队列已变化，整轮未撤销。')
            authorize()

        def restore():
            try:
                turn_edits.apply_plan(files,recheck)
            except NativeError:
                raise NotSent('无法确认任务状态，整轮未撤销。') from None
            except (ValueError,OSError):
                raise NotSent('有文件已变化或不可写，整轮未撤销。') from None
            except RuntimeError as err:
                raise Conflict(str(err)) from None

        status = app.receipts.submit(sid,key,['undo',turn,fingerprint],restore)
        return {'status':status}


def finished_turn(turn):
    return (turn.get('status') in ('completed','failed','interrupted')
            and type(turn.get('completedAt')) is int and turn['completedAt'] > 0)


def edited_input(item, replacement):
    """Replace the visible text. Keep the original rich input on the computer."""
    parts = input_parts(replacement)
    text = parts[0]['text']
    result = []
    for part in item['content']:
        kind = part['type']
        if kind == 'text':
            original = part['text'].lstrip()
            if original.startswith(FILES) and REQUEST in original and display_text(original) != original.strip():
                header, sep, _ = original.partition(REQUEST)
                if text.startswith(FILES) and REQUEST in text:
                    text = header + text[len(FILES):].lstrip()
                else:
                    text = header + sep + '\n' + text
            result.extend(input_parts(text))
        elif kind in ('localImage','localAudio','image','audio','skill','mention'):
            if kind == 'skill' and ('$'+part['name'] not in text or part in parts[1:]):
                continue
            if kind in ('localImage','localAudio') and not Path(part['path']).is_file():
                raise NotSent('原消息中的附件已失效，未修改会话。')
            result.append(part)
        else:
            raise NotSent('这条消息含有暂时无法保留的内容，请在电脑上编辑。')
    return result + parts[1:]


def edit_sent(app, sid, op, target, text, choice, authorize):
    """Use the same history boundary as Codex. Never apply a workspace undo."""
    native = app.native
    with native.lock:
        reader = None
        ready = False
        try:
            native._release_finished(sid)
            if sid in native.live or native.waiting(sid) or (
                    work_status(app.codex_home, native.thread(sid)).get('workState') == 'inProgress'):
                raise NotSent('请等本轮和排队消息结束后再发送修改。')
            item = native.item(sid, target['turn'], target['item'])
            if item.get('type') != 'userMessage' or not hmac.compare_digest(target['token'],
                    edit_token(app.receipts.edit_key(sid), target['turn'], item)):
                raise NotSent('原消息已变化，请刷新后重新编辑。')
            params = {'threadId':sid, 'turnTrigger':'edit_user_message', 'clientUserMessageId':op,
                      'input':edited_input(item, text)}
            if choice is not None:
                params.update(model=choice['model'], effort=choice['effort'], serviceTier=choice['tier'])
            reader = native._turn_reader(sid)
            if reader is native.shared and len(json.dumps(params, ensure_ascii=False).encode()) > 8*1024*1024-1024:
                raise NotSent('原消息的附件超过共享连接限制，未修改会话。')
            resumed = reader._call('thread/resume', {'threadId':sid, 'excludeTurns':True})['thread']
            if resumed['id'] != sid or resumed['status']['type'] != 'idle' or reader.waiting(sid):
                raise NotSent('请等本轮和排队消息结束后再发送修改。')
            # Compare the head again after resume, just before the destructive RPC.
            latest = reader._call('thread/turns/list', {'threadId':sid, 'limit':1,
                                  'sortDirection':'desc', 'itemsView':'summary'})['data']
            if not latest or latest[0]['id'] != target['latest'] or not finished_turn(latest[0]):
                raise NotSent('会话有新消息，请核对后再发送修改。')
            authorize()
            ready = True
        except WriterBusy:
            raise NotSent('电脑仍独占此会话，请切换到共享后台后再编辑。') from None
        except (NativeError, KeyError, OSError) as exc:
            if isinstance(exc, NotSent):
                raise
            raise NotSent('无法核对原消息，未修改会话。请刷新后重试。') from None
        finally:
            if not ready and reader is not None and reader is not native.shared:
                reader.close()

        try:
            try:
                result = reader._call('thread/revert', {'threadId':sid, 'beforeTurnId':target['turn']})
            except RpcRejected:
                raise NotSent('Codex 未接受这次编辑，请刷新后核对原会话。') from None
            if result.get('thread',{}).get('id') != sid:
                raise NativeError('未确认编辑结果，请先核对原会话。')
            # Once reverted, never report a simple send failure or retry the edit.
            if reader is not native.shared:
                native.live[sid] = reader
            try:
                started = reader._call('turn/start', params)
            except RpcRejected:
                if reader is not native.shared:
                    native.live.pop(sid)
                return 'reverted'
            turn = started.get('turn',{}).get('id')
            if not turn:
                raise NativeError('未收到新回复的启动回执，请先核对原会话。')
            if reader is not native.shared:
                native.owned_turns[sid] = turn
        finally:
            if reader is not native.shared and native.live.get(sid) is not reader:
                reader.close()


def wake_idle_desktop(app, sid, op, text, authorize):
    """Only the newly submitted, still-unclaimed message can open the chat."""
    native = app.native
    # Give a desktop already watching this chat time to claim it. Never hold
    # the connection lock during the wait. The send receipt is already durable.
    if app.stopping.wait(.6):
        return 'queued'
    try:
        with native.lock:
            view = native.queue_view(sid)
            items = view['queueItems']
            if not items:
                return 'checked'
            _, prompt, count = phone_files.queued_files(text) if isinstance(text,list) else ('',text,0)
            if (len(items) != 1 or view['queueOrder'] is None or items[0]['client'] != op
                    or not items[0]['editable'] or items[0]['text'] != prompt
                    or items[0].get('attachments',0) != count):
                return 'queued'
            latest = native.turns(sid, None)['data']
            if (not latest or not finished_turn(latest[0])
                    or work_status(app.codex_home, native.thread(sid)).get('workState') == 'inProgress'):
                return 'queued'
            authorize()
            native.open_on_desktop(sid)
            return 'requested'
    except (NativeError, KeyError, OSError, ValueError, TypeError):
        # An open failure cannot undo a successful submission or allow replay.
        return 'failed'


def origin_host(origin):
    if not re.fullmatch(r'https://(?=.{1,253}$)(?:[a-z0-9](?:[a-z0-9-]*[a-z0-9])?\.)+[a-z][a-z0-9-]*', origin):
        raise ValueError('公网来源须为固定 HTTPS 主机名')
    return urlsplit(origin).netloc


class Gateway(ThreadingHTTPServer):
    allow_reuse_address = False
    daemon_threads = False

    def server_bind(self):
        if os.name == 'nt':
            self.socket.setsockopt(socket.SOL_SOCKET, socket.SO_EXCLUSIVEADDRUSE, 1)
        super().server_bind()

    def __init__(self, port, state, auth_config, native, origin='', approval=None, *, read_only=False, pairing_only=False):
        if pairing_only:
            if auth_config is not None or origin or approval is not None or read_only:
                raise ValueError('仅配对模式不接受本机登录或转发')
            auth_config = {'mode': 'disabled'}
        elif not auth_config or auth_config.get('mode') != 'password' or not auth_config.get('hash'):
            raise ValueError('必须启用原桥密码认证')
        if read_only and (origin or approval is not None):
            raise ValueError('本地只读模式只接受回环来源，并禁用审批连接')
        self.read_only = read_only
        self.updates = Updates()
        self.scope = uuid.uuid4().hex  # Reuse in-memory drafts only for this running bridge.
        self.auth = (ReadOnlyAuth if read_only else Auth)(auth_config, state)
        self.cookie_name = self.auth.cookie_name + ('_ro' if read_only else '')
        self.native = native
        self.receipts = None if read_only else Receipts(state)
        self.approval = approval
        self.approval_sessions = {}
        self.stopping = threading.Event()
        self.codex_home = Path(os.environ.get('CODEX_HOME') or Path.home() / '.codex')
        super().__init__(('127.0.0.1', port), Handler)
        host = f'127.0.0.1:{self.server_port}'
        self.origins = {host: 'http://' + host}
        if origin:
            self.origins[origin_host(origin)] = origin

    def server_close(self):
        self.stopping.set()
        super().server_close()

    def handle_error(self, request, client_address):
        pass  # Neither request paths nor native errors belong in logs.

    def add_desktop_mode(self, result):
        # Only expose a label on authenticated views. A probe failure must
        # never prevent the phone from opening a conversation.
        probe = getattr(self.native, 'desktop_mode', None)
        if probe is not None:
            try:
                mode = probe()
            except (OSError, ValueError, RuntimeError):
                mode = None
            result['desktopMode'] = mode if mode in ('shared', 'independent', 'starting', 'stopped', 'missing') else 'unknown'

    def desktop_control(self):
        if not self.read_only and (getattr(self, 'lan', False) or getattr(self, 'direct', False)):
            return getattr(self.native, 'desktop_switch', None)

    def session_view(self, session, upstream=None):
        result = {'csrf': session['csrf'], 'scope': self.scope, 'readOnly': self.read_only, 'updates': True,
                  'approval': bool(self.approval), 'approvalLogin': bool(upstream)}
        if not self.read_only and hasattr(self.native, 'quota'):
            result['quota'] = True
        if getattr(self, 'lan', False):
            result['pairedUntil'] = int(session['expires'])
        if getattr(self, 'direct', False):
            result.update(readOnly=session['readOnly'], deviceUntil=session['expires'],
                          trusted=session['remember'], quota=bool(result.get('quota') and not session['readOnly']),
                          commandApproval=self.auth.can_approve(session))
        if result.get('quota') and hasattr(self.native, 'quota_overview'):
            result['quotaOverview'] = True
        switch = self.desktop_control()
        if not result['readOnly'] and switch is not None:
            result['desktopSwitch'] = True
            if switch.view().get('running') is True:
                result['switching'] = True
        self.add_desktop_mode(result)
        return result


# Only fixed, path-free hints may be shown in a standalone file error page.
FILE_ERRORS = {
    'missing_file': (404, '电脑上找不到原文件，可能已移动或删除。请恢复原文件，或重新发送图片。'),
    'snapshot_missing': (404, '没有可核对的会话图片副本，原图也无法读取。请让 Codex 在电脑上重新生成或附图。'),
    'outside_project': (404, '文件不在当前项目的可读范围内。请把文件复制到项目里，再让 Codex 重新附上。'),
    'report_scope': (404, '此文件不在可预览范围内，请在电脑上重新导出包含图片的报告。'),
    'attachment_changed': (404, '原消息或附件已变化，请在电脑上确认消息仍在，再刷新会话。'),
    'not_image': (404, '这份附件无法作为图片显示。请在电脑上检查文件类型。'),
    'read_denied': (403, '电脑无法读取该文件，请检查文件权限或占用。'),
    'read_failed': (503, '电脑读取附件失败，请确认文件所在磁盘或共享目录可用，再重试。'),
}


class Handler(BaseHTTPRequestHandler):
    server_version = 'RoamDeck'

    def setup(self):
        super().setup()
        self.connection.settimeout(20)

    def handle(self):
        # A browser may preconnect without sending any bytes. Only this idle
        # wait is interruptible. Started requests must finish their receipts.
        deadline = time.monotonic() + self.connection.gettimeout()
        while not self.server.stopping.is_set() and time.monotonic() < deadline:
            if select.select([self.connection], [], [], .2)[0]:
                return super().handle()

    def log_message(self, *args):
        pass

    def file_problem(self, code):
        status, hint = FILE_ERRORS[code]
        return self.reply(status, {'error':hint,'code':code})

    def reply(self, status, data, content_type='application/json; charset=utf-8', *,
              cache='no-store', cookie=None, etag=False, base=None, pages=None, preview_only=False,
              report_frame=False, frame_origin=None, asset_type=None):
        if status >= 400 and self.command == 'GET' and 'text/html' in self.headers.get('Accept', ''):
            match = THREAD.fullmatch(self.path.partition('?')[0])
            if match and match[2] == 'file':
                # Browser navigation opens a new tab. Never echo a path, response or filename.
                hint = ('登录已过期，请回到会话重新登录。' if status == 401 else
                        '请回到会话刷新后重试。如果文件已移动或不在工程内，请在电脑上查看。')
                code = data.get('code') if isinstance(data,dict) else None
                if code in FILE_ERRORS and FILE_ERRORS[code][0] == status:
                    hint = f'{FILE_ERRORS[code][1]} （HTTP {status} · {code}）'
                template = (ROOT / 'web' / 'unavailable.html').read_text(encoding='utf-8')
                data = template.replace('{hint}', hint).replace('{thread}', match[1]).encode()
                content_type = 'text/html; charset=utf-8'
        body = data if isinstance(data, bytes) else encoded(data)
        tag = etag if isinstance(etag, str) else '"' + hashlib.sha256(body).hexdigest() + '"' if etag else None
        if tag and self.headers.get('If-None-Match') == tag:
            status, body = 304, b''
        compress = (len(body) > 750 and 'gzip' in self.headers.get('Accept-Encoding', '')
                    and not content_type.startswith(('font/', 'image/', 'video/')) and not asset_type)
        if compress:
            body = gzip.compress(body, compresslevel=3, mtime=0)
        self.send_response(status)
        self.send_header('Content-Type', content_type)
        self.send_header('Cache-Control', cache)
        if asset_type:
            self.send_header('X-Report-Type',asset_type)
        if pages is not None:
            self.send_header('X-Preview-Pages', str(pages))
        if preview_only:
            self.send_header('X-Preview-Only', '1')
        self.send_header('X-Content-Type-Options', 'nosniff')
        self.send_header('Referrer-Policy', 'no-referrer')
        if report_frame:
            policy = REPORT_POLICY
            self.send_header('X-DNS-Prefetch-Control','off')
            self.send_header('Permissions-Policy','camera=(), microphone=(), geolocation=(), payment=(), '
                             'usb=(), display-capture=(), clipboard-read=(), clipboard-write=()')
        else:
            # Constrain navigations of the child itself, including same-site API URLs.
            # Use the validated origin, never the incoming Host header.
            frame = frame_origin+'/report-frame.html' if frame_origin else "'none'"
            policy = ("default-src 'self'; img-src 'self' blob:; media-src 'self' blob:; connect-src 'self'; "
                      "object-src 'none'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'; "
                      "manifest-src 'self'; frame-src "+frame)
        self.send_header('Content-Security-Policy',policy)
        if tag:
            self.send_header('ETag', tag)
        if compress:
            self.send_header('Content-Encoding', 'gzip')
        if status == 226:
            self.send_header('IM','roamdeck')
            self.send_header('Delta-Base',base)
        self.send_header('Vary', 'Accept-Encoding, Cookie, A-IM' if cache == 'no-store' else 'Accept-Encoding')
        if cookie:
            self.send_header('Set-Cookie', cookie)
        if status != 304:
            self.send_header('Content-Length', str(len(body)))
        self.end_headers()
        if body:
            self.wfile.write(body)

    def sync_reply(self, payload, session_key, view):
        if self.headers.get('A-IM') != 'roamdeck':
            return self.reply(200, payload, etag=True)
        base = self.headers.get('If-None-Match')
        status, body, tag = self.server.updates.response((session_key,view),payload,base)
        return self.reply(status, body, etag=tag, base=base)

    def body(self):
        lengths = self.headers.get_all('Content-Length', [])
        if (self.headers.get('Transfer-Encoding') or self.headers.get_content_type() != 'application/json'
                or len(lengths) != 1 or not lengths[0].isdigit() or not 0 < int(lengths[0]) <= 100_000):
            raise ValueError('请求长度或类型无效')
        raw = self.rfile.read(int(lengths[0]))
        if len(raw) != int(lengths[0]):
            raise ValueError('请求未收完整')
        obj = json.loads(raw)
        if not isinstance(obj, dict):
            raise ValueError('请求格式无效')
        return obj

    def cookie(self, token, secure, clear=False, *, expires=None):
        value = f'{self.server.cookie_name}={token}; Path=/; HttpOnly; SameSite=Strict'
        if secure:
            value += '; Secure'
        if clear or expires is not None:
            value += '; Max-Age=' + str(0 if clear else max(0, int(expires-time.time())))
        return value

    def upload(self, root, owner, authorize):
        lengths = self.headers.get_all('Content-Length', [])
        names = self.headers.get_all('X-File-Name', [])
        if (self.headers.get('Transfer-Encoding') or self.headers.get_content_type() != 'application/octet-stream'
                or len(lengths) != 1 or not re.fullmatch(r'[0-9]{1,8}',lengths[0])
                or not 0 < int(lengths[0]) <= phone_files.LIMIT or len(names) != 1):
            raise phone_files.UploadError('附件为空或大于 10 MB。')
        authorize()
        data = self.rfile.read(int(lengths[0]))
        if len(data) != int(lengths[0]):
            raise phone_files.UploadError('附件上传中断，请重试。')
        authorize()
        token = phone_files.save_upload(root,owner,unquote(names[0]),data)
        self.reply(200,{'id':token})

    def route(self, write):
        app = self.server
        hosts = self.headers.get_all('Host', [])
        if len(hosts) != 1 or hosts[0] not in app.origins:
            raise PermissionError('主机名不在允许范围')
        origin = app.origins[hosts[0]]
        supplied = self.headers.get_all('Origin', [])
        if (write or supplied) and supplied != [origin]:
            raise PermissionError('来源校验失败')
        secure = origin.startswith('https://')
        url = urlsplit(self.path)
        path = url.path
        if url.scheme or url.netloc or (self.headers.get('Sec-Fetch-Site') == 'cross-site' and path != '/'):
            raise PermissionError('来源校验失败')
        if app.read_only and not read_only_allows(self.command, path, url.query):
            return self.reply(403, {'error': '本地只读模式不开放此操作'})
        if not write and path in STATIC:
            if getattr(app.auth, 'config', {}).get('mode') == 'disabled':
                return self.reply(403, {'error': '本机预览未开启，请先设置本机访问密码。'})
            name, kind = STATIC[path]
            cache = 'no-cache' if path == '/' else 'private, max-age=604800' if url.query else 'private, max-age=3600'
            content = (ROOT / 'web' / name).read_bytes()
            if path == '/' and getattr(app, 'lan', False):
                marker = b'data-tailscale' if getattr(app, 'tailscale', False) else b'data-lan'
                content = content.replace(b'<html lang="zh-CN">', b'<html lang="zh-CN" '+marker+b'="true">', 1)
            if path == '/' and getattr(app, 'direct', False):
                marker = b' data-tailscale="true"' if getattr(app, 'tailscale', False) else b''
                content = content.replace(b'<html lang="zh-CN">', b'<html lang="zh-CN" data-direct="true"'+marker+b'>', 1)
            return self.reply(200, content, kind, etag=True, cache=cache, report_frame=path=='/report-frame.html',
                              frame_origin=origin if path=='/' else None)
        jar = SimpleCookie()
        jar.load(self.headers.get('Cookie', ''))
        morsel = jar.get(app.cookie_name)
        token = morsel.value if morsel else ''
        client = app.auth.client(self.client_address[0], self.headers, secure)
        session = app.auth.get(token, client) if token else None
        if write and path == '/api/login':
            body = self.body()
            user, password = body.get('username'), body.get('password')
            if not isinstance(user, str) or len(user) > 200 or not isinstance(password, str) or len(password) > 1000:
                raise ValueError('账号或密码格式不正确')
            extra = {'remember': body.get('remember', False)} if getattr(app, 'direct', False) else {}
            fresh, logged = app.auth.login(user, password, client['ip'], 'Browser', client, **extra)
            if token:
                app.auth.logout(token)
                app.approval_sessions.pop(app.auth.key(token), None)
            cookie = self.cookie(fresh, secure, expires=logged['expires'] if extra.get('remember') is True else None)
            return self.reply(200, app.session_view(logged), cookie=cookie)
        if not session:
            return self.reply(401, {'error': '请登录'})
        read_only = app.read_only or (getattr(app, 'direct', False) and session['readOnly'])
        approvals = getattr(app, 'direct', False) and not read_only and app.auth.can_approve(session)
        if read_only and not read_only_allows(self.command, path, url.query):
            return self.reply(403, {'error': '此设备仅可查看会话'})
        if app.stopping.is_set():
            return self.reply(503, {'error': '入口已关闭'})
        if write and not hmac.compare_digest(session['csrf'], self.headers.get('X-CSRF-Token', '')):
            raise PermissionError('登录校验已失效，请刷新')
        local_key = app.auth.key(token)
        upstream = app.approval_sessions.get(local_key)
        if not write and path == '/api/auth':
            cookie = None
            if getattr(app, 'direct', False) and session['remember']:
                if 'renewUntil' in session:
                    try:
                        app.auth.sync_renewal(session)
                    except ValueError:
                        return self.reply(503, {'error': '续期未同步，请刷新重试。'})
                # Re-send on subsequent auth checks in case the first response was lost.
                # The expiry is fixed by the desktop, never advanced by visiting.
                if session['expires'] > session['created'] + app.auth.TRUSTED_TTL:
                    cookie = self.cookie(token, secure, expires=session['expires'])
            return self.reply(200, app.session_view(session, upstream), cookie=cookie)
        if not write and getattr(app, 'direct', False):
            self.device_until = session.get('renewUntil', session['expires'])
        if write and path == '/api/logout':
            app.auth.logout(token)
            app.approval_sessions.pop(local_key, None)
            return self.reply(200, {}, cookie=self.cookie('', secure, True))
        if write and path == '/api/approval-login' and app.approval:
            body = self.body()
            user, password = body.get('username'), body.get('password')
            if not isinstance(user, str) or not isinstance(password, str) or len(user) > 200 or len(password) > 1000:
                raise ValueError('请输入原桥账号和密码')
            app.approval_sessions[local_key] = app.approval.login(user, password)
            return self.reply(200, {})
        query = parse_qs(url.query, max_num_fields=8)
        param = lambda key: query.get(key, [None])[0]
        switch = getattr(app.native, 'desktop_switch', None)
        def authorize(command=False):
            fresh = app.auth.get(token, client)
            if (not fresh or fresh.get('readOnly') or app.stopping.is_set()
                    or (command and not app.auth.can_approve(fresh))):
                raise NotSent('授权已失效，请重新连接。')
            if (write and path.startswith('/api/threads') and switch is not None
                    and switch.view().get('running') is True):
                raise NotSent('正在切换 Codex，请完成后再发送。')

        if path == '/api/desktop/share' and not url.query:
            if read_only or app.desktop_control() is None:
                return self.reply(403, {'error':'请使用已配对的收发设备。'})
            if write:
                value = switch.request(self.body(), (app.scope, local_key), authorize)
            else:
                value = switch.view()
            return self.reply(200, {**value, 'desktopMode':app.native.desktop_mode()})

        def upload_root():
            return app.receipts.path.parent / phone_files.FOLDER
        if write and path == '/api/attachments' and not url.query:
            return self.upload(upload_root(),local_key,authorize)

        def catalog(thread=None, project=None):
            if not hasattr(app.native,'skills'):
                raise NotSent('电脑端暂不支持选择技能。')
            standalone = project == 'standalone'
            if thread is not None:
                cwd = thread.get('cwd')
            elif standalone:
                # The fresh directory does not exist yet. Allow global skills only.
                cwd = Path.home()
            else:
                try:
                    _, (_, _, roots, index) = new_thread_choices(app)[project]
                    cwd = roots[index]
                except (IndexError, KeyError, ValueError, NativeError, OSError):
                    raise NotSent('项目或目录已变化，请重新选择。') from None
            options = app.native.skills(cwd,standalone=standalone)
            authorize()
            return options

        def message(body, text, *, thread=None, project=None):
            skills = []
            if 'skills' in body:
                ids = body['skills']
                if (not isinstance(ids,list) or not ids or
                        not all(isinstance(k,str) and re.fullmatch('[a-f0-9]{64}',k) for k in ids)
                        or len(set(ids))!=len(ids)):
                    raise ValueError
                if 'steer' in body:
                    raise NotSent('技能需要在新一轮载入，请选择排队。')
                options = catalog(thread,project)
                if any(k not in options for k in ids):
                    raise NotSent('所选技能已停用或不属于当前项目。请移除后重新选择。')
                skills = [options[k][1] for k in ids]
                text = (phone_files.skill_prefix(skills)+' '+text.strip()).strip()
                if len(text)>16000:
                    raise NotSent('包含技能名称后超过 16000 字，请缩短消息。')
            if 'attachments' in body:
                text = phone_files.with_uploads(upload_root(),local_key,body['attachments'],text or '请查看附件。')
            return [*input_parts(text),*skills] if skills else text

        if not write and path == '/api/skills' and not read_only:
            tid, ref = param('thread'), param('projectKey')
            if tid and query == {'thread':[tid]} and re.fullmatch(UUID,tid):
                options = catalog(thread=app.native.thread(tid))
            elif ref and query == {'projectKey':[ref]} and re.fullmatch(r'standalone|[a-f0-9]{64}',ref):
                options = catalog(project=ref)
            else:
                raise ValueError
            return self.reply(200,{'skills':[row for row,_ in options.values()]})

        if not write and path == '/api/models' and not read_only:
            return self.reply(200, {'models':app.native.model_options()})
        if path in ('/api/quota', '/api/quota/overview'):
            overview = path == '/api/quota/overview'
            if write or self.path not in (path, path + '?refresh=1'):
                return self.reply(400, {'error':'额度请求无效'})
            def allowed(device):
                flags = app.session_view(device)
                return (not flags['readOnly'] and flags.get('quota')
                        and (not overview or flags.get('quotaOverview')))
            if not allowed(session):
                return self.reply(403, {'error':'此设备无权查看额度'})
            try:
                result = phone_quota(app.native, overview, bool(url.query))
            except (NativeError, OSError, KeyError, ValueError, TypeError, AttributeError):
                result = None
            fresh = app.auth.get(token, client)
            if not fresh:
                return self.reply(401, {'error':'请登录'})
            if not allowed(fresh):
                return self.reply(403, {'error':'此设备无权查看额度'})
            if result is None or app.stopping.is_set():
                return self.reply(503, {'error':'额度暂时不可用'})
            return self.reply(200, result)
        if path == '/api/threads/new' and not read_only:
            if not hasattr(app.native, 'new_on_desktop'):
                raise NotSent('该连接暂不支持新建会话。')
            source = 'new:' + local_key
            if not write and not url.query:
                choices = new_thread_choices(app)
                authorize()
                return self.reply(200, {'projects':[row[0] for row in choices.values()]})
            if not write:
                key = param('id')
                if not key or not re.fullmatch(UUID,key) or query != {'id':[key]}:
                    raise ValueError
                status = app.receipts.get(source,key)
            else:
                body = self.body()
                key, ref, text = body.get('id'),body.get('projectKey'),body.get('text')
                live = body.get('live','selection' in body)
                if (url.query or set(body) - {'id','projectKey','text','live','selection','attachments','skills'} or type(live) is not bool
                        or ('selection' in body and not live)
                        or not isinstance(key,str) or not re.fullmatch(UUID,key)
                        or not isinstance(ref,str) or not re.fullmatch(r'standalone|[a-f0-9]{64}',ref)
                        or not isinstance(text,str) or len(text.strip()) > 16000 or not (text.strip() or body.get('attachments') or body.get('skills'))):
                    raise ValueError('新会话需要选择项目或独立会话，并输入 1 到 16000 字。')
                content = message(body,text.strip(),project=ref)
                payload = ['new-live' if live else 'new',ref,content]
                choice = None
                if 'selection' in body:
                    try:
                        choice = checked_selection(app.native,body['selection'])
                    except ValueError:
                        return self.reply(400, {'error':'当前账号不支持所选组合，请重新选择。'})
                    payload.append(choice)
                def create():
                    authorize()
                    pid = title = roots = None
                    index = 0
                    if ref != 'standalone':
                        try:
                            _, (pid,title,roots,index) = new_thread_choices(app)[ref]
                        except (KeyError, ValueError, OSError, NativeError):
                            raise NotSent('项目或目录已变化，请重新选择。') from None
                    return app.native.new_on_desktop(pid,title,key,content,
                        lambda target:app.receipts.created(source,key,target),authorize,
                        root_index=index,expected_roots=roots,live=live,selection=choice)
                status = app.receipts.submit(source,key,payload,create)
            return self.reply(200,{'status':status,'thread':app.receipts.created(source,key)})
        if not write and path == '/api/threads':
            rows, cursor = getattr(app.native, 'picker', app.native.list)(param('cursor'))
            assignments, layout = sidebar(app.codex_home, rows)
            sent = app.receipts.sent_times([row['id'] for row in rows]) if app.receipts else {}
            listing = []
            for row in rows:
                item = thread_row(row)
                if row['id'] in assignments:
                    item['project'] = assignments[row['id']]
                item.update(work_status(app.codex_home, row))
                if row['id'] in sent:
                    item['sentAt'] = max(item.get('sentAt', 0), sent[row['id']])
                if row.get('path') and row.get('createdAt'):
                    item.setdefault('replyAt',0)
                if not read_only:
                    kind = attention(app, row, item.get('workState'), approvals)
                    if kind:
                        item['attention'] = kind
                listing.append(item)
            payload = {'threads':listing, 'next':cursor}
            if layout:
                payload['sidebar'] = layout
            if not param('cursor'):
                app.add_desktop_mode(payload)
                return self.sync_reply(payload, local_key, 'list')
            return self.reply(200, payload)
        match = THREAD.fullmatch(path)
        if not match:
            return self.reply(404, {'error': '找不到接口'})
        sid, action = match.groups()
        if write and action == 'rename':
            body = self.body()
            title, previous = body.get('title'), body.get('previous')
            if (url.query or set(body) != {'title','previous'}
                    or not isinstance(previous,str) or not 1 <= len(previous) <= 100
                    or not isinstance(title,str) or not 1 <= len(title.strip()) <= 100
                    or re.search(r'[\x00-\x1f\x7f-\x9f\ud800-\udfff\u2028\u2029]',title)):
                return self.reply(400, {'error':'请输入 1 到 100 个字符的单行名称。'})
            title = ' '.join(title.split())
            # Compare the title the phone saw before writing. A repeated request
            # after a lost reply is safe when the requested name is already set.
            with app.native.lock:
                current = thread_title(app.native.thread(sid))
                authorize()
                if current == previous and title != current:
                    app.native.rename(sid,title)
                    current = thread_title(app.native.thread(sid))
            if current != title:
                return self.reply(409, {'error':'会话名称已变化，请核对后再保存。','currentTitle':current})
            return self.reply(200, {'title':current})
        thread = app.native.thread(sid)
        if write:
            authorize()
        if not write and not action:
            cursor = param('cursor')
            known = None
            if not cursor and self.headers.get('A-IM') == 'roamdeck' and hasattr(app.native, 'poll_turns'):
                known = app.updates.known_head((local_key, sid), self.headers.get('If-None-Match'))
            history = app.native.poll_turns(sid, known) if known else app.native.turns(sid, cursor)
            # Check only the local preview cache. Never probe the original
            # media paths or open a file while syncing a conversation.
            copies = None
            if not read_only and (app.codex_home/'mobile-previews'/sid).is_dir():
                copies = lambda src: mobile_preview_path(app.codex_home,sid,src).is_file()
            page = page_view(history, read_only=read_only, cwd=thread.get('cwd'),media_copy=copies,
                             edit_key=None if read_only else app.receipts.edit_key(sid))
            if not cursor:
                page['title'] = thread_title(thread)
                if not read_only and thread.get('model'):
                    page['model'] = thread['model']
                    page['effort'] = thread.get('reasoningEffort')
                if not read_only and hasattr(app.native, 'queue_view'):
                    page.update(app.native.queue_view(sid))
                else:
                    page['queued'] = app.native.waiting(sid)
                if page['turns']:
                    current = page['turns'][0]
                    activity = work_status(app.codex_home, thread, current)
                    if activity.get('sentAt'):
                        page['sentAt'] = activity['sentAt']
                    if 'replyAt' in activity:
                        page.update(replyAt=activity['replyAt'],replyTurn=activity['replyTurn'])
                    if current.get('changes') and not read_only:
                        previous = app.receipts.get(sid,undo_id(sid,current['id']))
                        if previous=='accepted':
                            current['undone'] = True
                        elif (previous=='missing' and not page['queued'] and finished_turn(history['data'][0])
                              and activity.get('workState')!='inProgress'):
                            current['canUndo'] = True
                    if (not read_only and not page['queued'] and hasattr(app.native,'start_selected')
                            and finished_turn(history['data'][0]) and activity.get('workState') != 'inProgress'):
                        page['canStartLive'] = True
                    if activity.get('continuous'):
                        page['continuous'] = True
                    # A replay can leave a tool running after the matching turn ended.
                    observed = activity.get('workState')
                    if ((current['status'] == 'interrupted' and not current.get('ended') and observed)
                            or (current['status'] == 'inProgress' and observed in ('completed','interrupted'))):
                        current['status'] = observed
                        current['ended'] = observed != 'inProgress'
                        if activity.get('silent'):
                            current['silent'] = True
                    source, computer = None, False
                    if (not read_only and hasattr(app.native,'steer_source')
                            and (current['status'] == 'inProgress' or
                                 (current['status'] == 'interrupted' and not current.get('ended')))):
                        source = app.native.steer_source(sid, current['id'])
                        if source:
                            current['status'] = 'inProgress'
                        page['canSteer'] = bool(source)
                        if source and hasattr(app.native,'interrupt'):
                            page['canInterrupt'] = True
                        page['steerSource'] = source or 'desktop'
                        if source == 'shared' and hasattr(app.native, 'join_requests'):
                            computer = app.native.join_requests(sid, current['id'], approvals=approvals) == 'computer'
                    if (not current.get('silent') and not current.get('ended')
                            and current['status'] in ('inProgress','interrupted') and hasattr(app.native, 'compaction')):
                        event = app.native.compaction(sid, current['id'])
                        if event:
                            marker = compaction_message(*event)
                            messages = current['messages']
                            for index, message in enumerate(messages):
                                if message['role'] == 'compaction' and message['id'] == marker['id']:
                                    if message['state'] == 'inProgress':
                                        messages[index] = marker
                                    break
                            else:
                                messages.append(marker)
                    if not read_only and (current['status'] == 'inProgress' or
                            (current['status'] == 'interrupted' and not current.get('ended'))):
                        cards = action_cards(app, thread, current['id'], approvals)
                        if cards:
                            page['actions'] = cards
                        if not any(c['kind'] == 'command' for c in cards):
                            if not approvals and hasattr(app.native, 'requests'):
                                computer = computer or any(c['kind'] == 'command' for c in
                                    app.native.requests(sid, current['id'], approvals=True))
                            notice = approval_notice(app, thread, current['id'], source, computer)
                            if notice:
                                if source and getattr(app, 'direct', False) and not approvals:
                                    notice['approvalDisabled'] = True
                                page['desktopApproval'] = True
                                page['approvalNotice'] = notice
                    if not read_only and (current['status'] == 'inProgress' or page.get('desktopApproval')):
                        settings = running_model(app.codex_home,thread,current['id'])
                        if settings:
                            current['modelSettings'] = settings
            if not cursor:
                return self.sync_reply(page, local_key, sid)
            return self.reply(200, page, etag=True)
        if write and action == 'interrupt':
            body = self.body()
            turn = body.get('turn')
            if set(body) != {'turn'} or not isinstance(turn,str) or not 0 < len(turn) <= 160:
                raise ValueError
            key = str(uuid.uuid5(uuid.UUID(sid),'interrupt:'+turn))
            status = app.receipts.submit(sid,key,['interrupt',turn],
                        lambda:app.native.interrupt(sid,turn,authorize))
            return self.reply(200,{'status':status})
        if write and action == 'respond':
            body = self.body()
            fp, turn = body.get('fingerprint'), body.get('turn')
            mode, values = body.get('mode'), body.get('values')
            if (set(body) != {'fingerprint', 'turn', 'mode', 'values'}
                    or not isinstance(fp, str) or not re.fullmatch(r'[0-9a-f]{64}', fp)
                    or not isinstance(turn, str) or not 0 < len(turn) <= 160
                    or mode not in ('native', 'command', 'steer', 'queue', 'phone', 'desktop')):
                raise ValueError
            if mode == 'command' and not approvals:
                return self.reply(403, {'error':'电脑未授权此浏览器审批命令。'})
            key = action_key(sid, fp)

            def respond():
                if mode == 'phone':
                    if (not hasattr(app,'phone_questions') or lifecycle(app.codex_home,thread)
                            != {'state':'inProgress','turn':turn}):
                        raise NotSent(STALE)
                    return app.phone_questions.submit(sid,turn,fp,values,authorize)
                if mode in ('native', 'command'):
                    if not hasattr(app.native, 'respond'):
                        raise NotSent(STALE)
                    return app.native.respond(sid, turn, fp, mode, values, lambda:authorize(mode == 'command'))
                with app.native.lock:
                    current = app.native.thread(sid)
                    latest = app.native.turns(sid)['data']
                    if (not latest or latest[0]['id'] != turn or latest[0].get('completedAt')
                            or latest[0]['status'] not in ('inProgress', 'interrupted')):
                        raise NotSent(STALE)
                    if mode == 'desktop' and app.native.steer_source(sid, turn) != 'shared':
                        raise NotSent(STALE)
                    card = next((c for c in desktop_cards(app.codex_home, current, turn, include_call=True)
                                 if c['fingerprint'] == fp), None)
                    if not card or any(q['title'] == d['title'] for c in app.native.requests(sid, turn)
                                       for q in c.get('questions', ()) for d in card['questions']):
                        raise NotSent(STALE)
                    try:
                        text = desktop_message(card, values) if mode == 'desktop' else message_for(card, values)
                    except ValueError:
                        raise NotSent('请按原题逐项回答，缩短过长的回复。') from None
                    authorize()
                    if mode in ('steer', 'desktop'):
                        app.native.steer(sid, turn, key, [{'type':'text','text':text,'text_elements':[]}])
                    else:
                        app.native.enqueue(sid, key, text)

            state = app.receipts.submit(sid, key, ['respond', fp, turn, mode, values], respond)
            return self.reply(200, {'status':state})
        if write and action == 'undo':
            if url.query:
                raise ValueError
            result = undo_request(app,thread,(app.scope,local_key),self.body(),authorize)
            return self.reply(200,result)
        if action == 'summary':
            turn, item = param('turn') or '', param('item') or ''
            if (write or set(query)!={'turn','item'} or any(len(v)!=1 for v in query.values())
                    or not re.fullmatch(UUID,turn) or not re.fullmatch(r'[\w.-]{1,200}',item)):
                raise ValueError
            authorize()
            summary = public_summary(app.native.item(sid,turn,item))
            if not summary:
                return self.reply(404,{'error':'这一步没有可读的思考摘要。'})
            if len(summary)>32768:
                return self.reply(422,{'error':'这段摘要过长，请在电脑上查看。'})
            authorize()
            return self.reply(200,{'summary':summary})
        if action == 'changes':
            turn, item = param('turn') or '', param('item') or ''
            if (write or set(query) != {'turn','item','index'} or any(len(v)!=1 for v in query.values())
                    or not re.fullmatch(UUID,turn) or not re.fullmatch(r'[\w.-]{1,200}',item)
                    or not re.fullmatch(r'[0-9]{1,6}',param('index') or '')):
                raise ValueError
            authorize()
            original = app.native.item(sid,turn,item)
            change = file_change(thread.get('cwd'),original,int(param('index')))
            if not change:
                return self.reply(404,{'error':'这项修改已不可用。'})
            if len(change['diff'])>256*1024 or change['diff'].count('\n')>5000:
                return self.reply(422,{'error':'本次差异过长，请在电脑上查看。'})
            authorize()
            return self.reply(200,change)
        if not write and action == 'file':
            turn, item = param('turn') or '', param('item') or ''
            if not re.fullmatch(UUID, turn) or not re.fullmatch(r'[\w.-]{1,200}', item):
                raise ValueError('附件编号无效')
            index = int(param('index') or '-1')
            if any(len(values) != 1 for values in query.values()):
                raise ValueError
            extra = set(query)-{'turn','item','index'}
            if 'preview' in query or 'resource' in query:
                resources = param('resource').split('~') if 'resource' in query else []
                media = 'video' if 'video' in query else 'image' if 'image' in query else None
                layout,asset = param('layout'),param('asset')
                version = param('dynamic')
                names = self.headers.get_all('X-Report-Path',[])
                if (names or version) and (extra!={'preview','dynamic'} or not re.fullmatch(r'[0-9a-f]{16}',version or '')
                        or len(names)!=1 or not 0<len(names[0])<=6144 or not names[0].isascii()):
                    raise ValueError
                if (len(resources)>4 or any(not REPORT_KEY.fullmatch(key) for key in resources)
                        or (media and (param(media)!='1' or extra != {media,'resource'}))
                        or (not media and (param('preview')!='1'
                            or extra-{'preview','page','sheet','resource','layout','asset','dynamic'}))
                        or (layout is not None and layout!='1')
                        or (asset is not None and (not REPORT_KEY.fullmatch(asset)
                            or extra-{'preview','resource','asset'}))):
                    raise ValueError
                authorize()
                linked = only = False
                try:
                    original = app.native.item(sid,turn,item)
                    _, kind, source = attachment(thread,original,index,app.codex_home,upload_root(),
                                                 preview_roots=lambda:preview_project_roots(app))
                    linked = kind == 'preview-only'
                    published = kind=='mobile-report'
                    only = linked or kind=='preview-report' or published or bool(resources)
                    agent = original.get('type')=='agentMessage'
                    if (asset and not agent) or (version and (not agent or (only and not published) or read_only)):
                        raise RestrictedDocument
                    root = None
                    if published:
                        root = source.parent
                    elif agent and not linked and kind!='preview-report':
                        root = attachment_root(thread)
                    view = preview(source, int(param('page') or '1'), int(param('sheet') or '1'),
                                   linked=linked, resources=resources, image=media=='image', video=media=='video',
                                   allow_files=agent,layout=bool(layout and agent),asset=asset,
                                   project_root=root,
                                   dynamic=(version,unquote(names[0],errors='strict')) if version else None)
                except (OutsideProject, RestrictedDocument):
                    return self.file_problem('report_scope')
                except (MissingAttachment, FileNotFoundError):
                    return self.file_problem('missing_file')
                except KeyError:
                    return self.file_problem('attachment_changed')
                except PermissionError:
                    return self.file_problem('read_denied')
                except OSError:
                    return self.file_problem('read_failed')
                except Unavailable as exc:
                    reason = str(exc)
                    if only or layout or asset or version:
                        reason = reason.replace('请下载原件查看','请在电脑上查看')
                    return self.reply(422, {'error':reason,'previewOnly':only,'code':'preview_unavailable'})
                authorize()
                if view['kind']=='asset':
                    return self.reply(200,view['data'],'application/octet-stream',preview_only=True,
                                      asset_type=view.get('mime'))
                if view['kind'] in ('image','video'):
                    return self.reply(200,view['image'],view['mime'])
                if view['kind'] == 'pdf':
                    return self.reply(200,view['image'],'image/png',pages=view['pages'],preview_only=linked)
                if only:
                    view['previewOnly'] = True
                if published:
                    view['mobileCopy'] = True
                return self.reply(200,view)
            if extra not in (set(),{'image'},{'check'},{'play'}):
                raise ValueError
            try:
                descriptor = attachment(thread, app.native.item(sid, turn, item), index, app.codex_home,
                                        upload_root(), turn_id=turn, media_preview=bool(extra & {'play','image'}))
            except OutsideProject:
                return self.file_problem('outside_project')
            except MissingSnapshot:
                return self.file_problem('snapshot_missing')
            except (MissingAttachment, FileNotFoundError):
                return self.file_problem('missing_file')
            except KeyError:
                return self.file_problem('attachment_changed')
            except PermissionError:
                return self.file_problem('read_denied')
            except OSError:
                return self.file_problem('read_failed')
            if 'play' in query:
                if (param('play')!='1' or descriptor[1]!='application/octet-stream'
                        or not isinstance(descriptor[2],Path) or descriptor[2].suffix.lower() not in PLAYABLE):
                    raise ValueError
                authorize()
                return self.file(*descriptor,play=True)
            if 'check' in query:
                if param('check') != '1' or descriptor[1] == 'external':
                    raise ValueError
                authorize()
                return self.reply(200,{'available':True})
            if 'image' in query:
                if param('image') != '1':
                    raise ValueError
                if descriptor[1] not in phone_files.MIMES.values():
                    return self.file_problem('not_image')
                authorize()
            return self.file(*descriptor)
        if not write and action == 'receipt':
            result = {'status': app.receipts.get(sid, param('id'))}
            if param('created') == '1':
                result['thread'] = app.receipts.created(sid,param('id'))
            return self.reply(200, result)
        if write and action == 'open':
            if self.body():
                raise ValueError('打开原会话仅需要会话编号')
            app.native.open_on_desktop(sid)
            return self.reply(200, {'status': 'requested'})
        if write and action in ('guide','queue'):
            body = self.body()
            queued, client, version = body.get('queued'),body.get('client'),body.get('revision')
            if (not all(isinstance(v,str) and 0 < len(v) <= 160 for v in (queued,client))
                    or not isinstance(version,str) or not re.fullmatch('[a-f0-9]{64}',version)):
                raise ValueError('缺少目标消息')
            if action == 'queue':
                change, text, order = body.get('action'),body.get('text'),body.get('order')
                if change not in ('edit','up','down','delete'):
                    raise ValueError('队列操作无效')
                if change == 'edit' and (not isinstance(text,str) or not text.strip() or len(text)>16000):
                    return self.reply(400, {'error':'排队消息请输入 1 至 16000 字。'})
                app.native.change_queue(sid,change,queued,client,version,text=text,order=order)
                return self.reply(200, {'status':'accepted'})
            turn = body.get('turn')
            if not isinstance(turn,str) or not 0 < len(turn) <= 160:
                raise ValueError('缺少目标轮次')
            key = str(uuid.uuid5(uuid.UUID(sid),'guide:'+queued))
            state = app.receipts.submit(sid,key,['guide',turn,queued,client,version],
                lambda:app.native.guide_queued(sid,turn,queued,client,version))
            return self.reply(200, {'status':state})
        if write and action == 'send':
            body = self.body()
            op, text = body.get('id'), body.get('text')
            if (not isinstance(op, str) or not re.fullmatch(UUID, op) or not isinstance(text, str)
                    or len(text.strip()) > 16000 or not (text.strip() or body.get('attachments') or body.get('skills'))):
                raise ValueError('请输入 1 至 16000 字和有效的提交编号')
            if ((set(body)-{'id','text','attachments','skills'}) not in (set(),{'steer'},{'selection'},{'liveAfter'},{'queueOnly'},{'edit'},{'edit','selection'})
                    or ('queueOnly' in body and body['queueOnly'] is not True)):
                raise ValueError('发送方式无效')
            text = message(body,text,thread=thread)
            if 'selection' in body:
                try:
                    choice = checked_selection(app.native, body['selection'])
                except ValueError:
                    return self.reply(400, {'error':'当前账号不支持所选组合，请重新选择。'})
            else:
                choice = None
            if 'edit' in body:
                target = body['edit']
                if (not isinstance(target, dict) or set(target) != {'turn','item','token','latest'}
                        or not all(isinstance(v,str) and 0 < len(v) <= 160 for v in target.values())
                        or not re.fullmatch('[0-9a-f]{64}',target['token'])):
                    raise ValueError('编辑目标无效')
                state = app.receipts.submit(sid, op, ['edit',target,text,choice],
                    lambda:edit_sent(app,sid,op,target,text,choice,authorize))
            elif 'steer' in body:
                turn = body['steer']
                if not isinstance(turn,str) or not 0 < len(turn) <= 160:
                    raise ValueError('目标轮次无效')
                state = app.receipts.submit(sid,op,['steer',turn,text],lambda:
                    app.native.steer(sid,turn,op,input_parts(text)))
            elif 'selection' in body or 'liveAfter' in body:
                after = body.get('liveAfter')
                if 'liveAfter' in body and (not isinstance(after,str) or not 0 < len(after) <= 160):
                    raise ValueError('需要核对上一轮')
                def start():
                    with app.native.lock:
                        latest = app.native.turns(sid)['data']
                        if (not latest or not finished_turn(latest[0]) or app.native.waiting(sid)
                                or (after and latest[0]['id'] != after)
                                or work_status(app.codex_home,app.native.thread(sid)).get('workState') == 'inProgress'):
                            raise NotSent('会话已变化或有消息排队。未发送，请刷新后核对。')
                        authorize()
                        app.native.start_selected(sid,op,text,choice,after=latest[0]['id'],authorize=authorize)
                payload = ['live',text,after] if after else ['send',text,choice]
                state = app.receipts.submit(sid,op,payload,start)
            else:
                sent = False
                def enqueue():
                    nonlocal sent
                    authorize()
                    app.native.enqueue(sid, op, text)
                    sent = True
                state = app.receipts.submit(sid,op,['send',text],enqueue)
                if sent and not body.get('queueOnly') and hasattr(app.native,'open_on_desktop'):
                    return self.reply(200,{'status':state,'desktop':wake_idle_desktop(app,sid,op,text,authorize)})
            return self.reply(200, {'status': state})
        if action in ('requests', 'decide'):
            if not app.approval or not upstream:
                raise ApprovalOffline('手机审批通道尚未连接')
            if not write and action == 'requests':
                return self.reply(200, {'requests': app.approval.pending(sid, upstream)}, etag=True)
            if write and action == 'decide':
                body = self.body()
                fp, choice = body.get('fingerprint'), body.get('choice')
                fields = body.get('fields', {})
                if (not isinstance(fp, str) or not re.fullmatch(r'[0-9a-f]{64}', fp)
                        or not isinstance(choice, str) or not isinstance(fields, dict)):
                    raise ValueError('审批决定无效')
                key = str(uuid.uuid5(uuid.UUID(sid), app.approval.instance + ':' + fp))
                state = app.approval.decide(sid, upstream,
                    lambda send: app.receipts.submit(sid, key, ['decision', fp, choice, fields], send),
                    fp, choice, fields)
                return self.reply(200, {'status': state})
        return self.reply(404, {'error': '找不到接口'})

    def file(self, name, kind, data, *, play=False):
        if kind == 'external':
            self.send_response(302)
            self.send_header('Location', data)
            self.send_header('Cache-Control', 'no-store')
            self.send_header('Referrer-Policy', 'no-referrer')
            self.end_headers()
            return
        try:
            stream = data.open('rb') if isinstance(data, Path) else None
        except FileNotFoundError:
            return self.file_problem('missing_file')
        except PermissionError:
            return self.file_problem('read_denied')
        except OSError:
            return self.file_problem('read_failed')
        try:
            size = os.fstat(stream.fileno()).st_size if stream else len(data)
            part = None
            if play:
                ext = data.suffix.lower()
                if not asset_signature(ext,stream.read(32)):
                    return self.reply(415,{'error':'无法识别此音视频文件。'})
                kind = PLAYABLE[ext]
                ranges = self.headers.get_all('Range',[])
                if ranges:
                    part = playback_range(ranges[0],size) if len(ranges)==1 else None
                    if part is None:
                        self.send_response(416)
                        self.send_header('Content-Range',f'bytes */{size}')
                        self.send_header('Cache-Control','no-store')
                        self.send_header('Content-Length','0')
                        self.end_headers()
                        return
                stream.seek(part[0] if part else 0)
            self.send_response(206 if part else 200)
            if play:
                self.send_header('Accept-Ranges','bytes')
                if part:
                    self.send_header('Content-Range',f'bytes {part[0]}-{part[1]}/{size}')
                    size = part[1]-part[0]+1
            self.send_header('Content-Type', kind)
            self.send_header('X-Content-Type-Options', 'nosniff')
            self.send_header('Content-Security-Policy', "sandbox; default-src 'none'")
            self.send_header('Cache-Control', 'no-store')
            disposition = 'inline' if play or kind.startswith('image/') else 'attachment'
            self.send_header('Content-Disposition', f"{disposition}; filename*=UTF-8''{quote(name, safe='')}")
            self.send_header('Content-Length', str(size))
            self.end_headers()
            if play:
                while size:
                    chunk = stream.read(min(size,65536))
                    if not chunk:
                        break
                    self.wfile.write(chunk)
                    size -= len(chunk)
            elif stream:
                shutil.copyfileobj(stream, self.wfile, length=65536)
            else:
                self.wfile.write(data)
        finally:
            if stream:
                stream.close()

    def dispatch(self, write=False):
        try:
            self.route(write)
        except (BrokenPipeError, ConnectionResetError, TimeoutError):
            pass
        except LoginRejected as exc:
            if self.server.auth.config.get('mode') == 'disabled':
                return self.reply(403, {'error': '本机密码登录未开启，请在漫游终端设置本机访问密码。'})
            if getattr(self.server, 'lan', False):
                entry = 'Tailscale 入口' if getattr(self.server, 'tailscale', False) else '局域网'
                hint = (f'该设备暂时无法配对。请在电脑上关闭{entry}，再重新开启。' if exc.status['blocked'] else
                        f"配对码不正确，请查看电脑上的最新号码。还可尝试 {exc.status['attemptsRemaining']} 次。")
                return self.reply(403, {'error': hint})
            hint = ('登录已锁定，请在电脑端检查连接设置。' if exc.status['blocked'] else
                    f"桥接账号或密码不正确，还可尝试 {exc.status['attemptsRemaining']} 次。")
            self.reply(403, {'error': hint})
        except PermissionError:
            self.reply(403, {'error': '无法验证登录或请求来源，请重新打开入口。'})
        except phone_files.UploadError as exc:
            self.reply(400, {'error':str(exc),'notSent':True})
        except Conflict as exc:
            self.reply(409, {'error': str(exc)})
        except NotSent as exc:
            self.reply(409, {'error':str(exc), 'notSent':True})
        except (NativeError, ApprovalOffline) as exc:
            self.reply(503, {'error': str(exc)})
        except (KeyError, FileNotFoundError):
            self.reply(404, {'error': '找不到会话或附件'})
        except (ValueError, CookieError, TypeError):
            self.reply(400, {'error': '请求格式无效'})
        except Exception:
            self.reply(500, {'error': '本机操作未确认，请刷新核对'})

    def do_GET(self):
        self.dispatch()

    def do_POST(self):
        # Windows can reset a short error response when the rejected
        # request still has an unread payload. Only buffer a single bounded body.
        lengths=self.headers.get_all('Content-Length',[])
        if (self.path == '/api/attachments' and len(lengths) == 1
                and lengths[0].isascii() and lengths[0].isdigit() and len(lengths[0]) <= 8
                and int(lengths[0]) > 100000):
            # Larger uploads use their own size cap and authenticate before reading.
            return self.dispatch(True)
        if (len(lengths)!=1 or not lengths[0].isascii() or not lengths[0].isdigit()
                or len(lengths[0])>6 or int(lengths[0])>100000 or self.headers.get('Transfer-Encoding')):
            return self.reply(400,{'error':'请求长度无效'})
        source=self.rfile
        try:
            self.rfile=io.BytesIO(source.read(int(lengths[0])))
            return self.dispatch(True)
        finally:
            self.rfile=source


def saved_auth(state):
    for path in (state / 'auth.json', state.parent / 'CodexMobileBridge/config.json'):
        try:
            raw = path.read_bytes()
        except FileNotFoundError:
            continue
        data = json.loads(raw.decode('utf-8-sig'))['auth']
        if (not isinstance(data, dict) or data.get('mode') != 'password'
                or not all(isinstance(data.get(k), str) and data[k] for k in ('username', 'hash', 'salt'))
                or type(data.get('iterations')) is not int or data['iterations'] <= 0
                or not bytes.fromhex(data['salt']) or len(bytes.fromhex(data['hash'])) != 32):
            raise ValueError('本机登录设置无法读取')
        return data
    return None


def load_auth(state, *, existing_only=False):
    saved = saved_auth(state)
    if saved is not None:
        return saved
    if existing_only:
        raise ValueError('只读模式需要已有的桥接密码配置')
    login_note = state / '首次登录.txt'
    if login_note.is_file():
        # Resume an interrupted first start using the password already given to this user.
        saved = re.fullmatch(r'账号 admin\n密码 ([A-Za-z0-9_-]{32})\n', login_note.read_text(encoding='utf-8'))
        if not saved:
            raise ValueError('首次登录文件无法核对')
        password = saved[1]
    else:
        raise ValueError('请先在漫游终端设置本机访问密码')
    auth = {'mode': 'password', 'username': 'admin', **password_record(password)}
    staged = state / (uuid.uuid4().hex + '.tmp')
    staged.write_text(json.dumps({'auth': auth}), encoding='utf-8')
    staged.replace(state / 'auth.json')
    return auth


def serve(args):
    state = Path(args.data)
    native = (NativeReader if args.read_only else Native)(args.codex)
    approval = ApprovalBridge(args.approval_instance) if args.approval_instance else None
    auth = load_auth(state, existing_only=args.read_only)
    with Gateway(8791, state, auth, native, args.origin, approval, read_only=args.read_only) as server:
        run = uuid.uuid4().hex
        ready = state / 'running.json'
        staged = state / (run + '.tmp')
        staged.write_text(json.dumps({'pid': os.getpid(), 'run': run, 'readOnly': args.read_only}), encoding='ascii')
        staged.replace(ready)
        stop = state / ('stop-' + run)
        server.timeout = 0.5
        try:
            while not stop.exists():
                server.handle_request()
        finally:
            server.server_close()
            ready.unlink(missing_ok=True)
            stop.unlink(missing_ok=True)
            native.close()


if __name__ == '__main__':
    parser = argparse.ArgumentParser()
    parser.add_argument('--data', required=True)
    parser.add_argument('--codex', required=True)
    parser.add_argument('--origin', default='')
    parser.add_argument('--approval-instance', default='')
    parser.add_argument('--read-only', action='store_true')
    serve(parser.parse_args())
