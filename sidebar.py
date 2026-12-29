"""Read-only projection of the local Codex sidebar. Never serve paths or raw settings."""
import hashlib
import json
import os
import re
import sqlite3
import threading
import time
from datetime import datetime
from functools import lru_cache

from message_format import quiet_heartbeat
from pathlib import Path
from contextlib import closing

GLOBAL = ('local-projects', 'project-order', 'thread-project-assignments',
          'thread-project-membership-host-ids', 'projectless-thread-ids',
          'app-server-project-id-by-legacy-project-id-by-host', 'pinned-thread-ids')
OWNER = ('sidebar-custom-sections-v3', 'unified-sidebar-project-order-v1',
         'flat-project-sidebar-preferences-v1', 'unified-sidebar-pinned-order-v1',
         'sidebar-collapsed-sections-v1')
IDENTIFIER = re.compile(r'[a-zA-Z0-9_-]{1,96}')


def settings(home):
    path = home / '.codex-global-state.sqlite'
    if not path.is_file():
        return {}
    result, owners = {}, {}
    fields = GLOBAL + OWNER
    query = 'SELECT scope,key,value FROM settings WHERE key IN (' + ','.join('?' * len(fields)) + ')'
    with closing(sqlite3.connect(path.as_uri()+'?mode=ro', uri=True, timeout=.2)) as db:
        db.execute('PRAGMA query_only=ON')
        for scope, key, raw in db.execute(query, fields):
            if scope == 'global' and key in GLOBAL:
                result[key] = json.loads(raw)
            elif scope.startswith('electron-owner-atoms:') and key in OWNER:
                owners.setdefault(scope, {})[key] = json.loads(raw)
    # Never mix settings from separate signed-in profiles.
    if len(owners) == 1:
        result.update(next(iter(owners.values())))
    return result


def label(value):
    if not isinstance(value, str):
        return ''
    value = ' '.join(value.split())
    if '\\' in value or value.startswith('/') or re.match(r'^[a-zA-Z]:/', value):
        return ''
    return value[:100]


def project_sidebar(data, rows):
    """Only publish a project or custom section if this account has a visible member."""
    projects = data.get('local-projects', {})
    ordered = {p:label(projects[p].get('name')) for p in data.get('project-order', [])
               if p in projects and IDENTIFIER.fullmatch(p)}
    assignments = data.get('thread-project-assignments', {})
    hosts = data.get('thread-project-membership-host-ids', {})
    projectless = set(data.get('projectless-thread-ids', []))
    aliases = {new:old for pairs in data.get('app-server-project-id-by-legacy-project-id-by-host', {}).values()
               for old,new in pairs.items() if old in ordered}
    by_thread = {}
    visible = set()
    for row in rows:
        tid = row['id']
        if hosts.get(tid, 'local') != 'local':
            continue
        visible.add(tid)
        member = assignments.get(tid, {})
        project = member.get('projectId') if member.get('projectKind') == 'local' else None
        if not project and tid not in projectless:
            raw = row.get('projectId')
            project = aliases.get(raw,raw)
        if ordered.get(project):
            by_thread[tid] = project
    used = set(by_thread.values())
    if not used:
        return {}, None

    project_order = [k[14:] for k in data.get('unified-sidebar-project-order-v1', [])
                     if k.startswith('codex:project:')]
    project_order = list(dict.fromkeys(p for p in [*project_order,*ordered] if p in used))
    section_data = data.get('sidebar-custom-sections-v3', {})
    custom = next(iter(section_data.values())) if len(section_data) == 1 else {}
    collapsed = set(custom.get('collapsedSectionIds', []))
    builtins = data.get('sidebar-collapsed-sections-v1', {})
    sections, claimed = {}, set()

    def section(key, title, items, folded=False):
        selected = []
        for item in items:
            if item.startswith('codex:project:') and item[14:] in used:
                token = 'p:' + item[14:]
            elif item.startswith('codex:thread:local:') and item[19:] in visible:
                token = 't:' + item[19:]
            else:
                continue
            if token not in claimed:
                claimed.add(token)
                selected.append(token)
        if selected:
            sections[key] = {'id':key, 'name':title, 'items':selected, 'collapsed':bool(folded)}

    pins = data.get('unified-sidebar-pinned-order-v1')
    if pins is None:
        pins = ['codex:thread:local:'+tid for tid in data.get('pinned-thread-ids', [])]
    section('pinned', '置顶', pins, builtins.get('pinned'))
    for group in custom.get('sections', []):
        key, title = group.get('id'), label(group.get('name'))
        if title and isinstance(key, str) and IDENTIFIER.fullmatch(key):
            section('custom:'+key, title, group.get('itemKeys', []), key in collapsed or 'custom:'+key in collapsed)
    section('threads', '项目', ('codex:project:'+p for p in project_order), builtins.get('threads'))
    section('chats', '未归入项目', ('codex:thread:local:'+row['id'] for row in rows
            if row['id'] not in by_thread), builtins.get('chats'))
    order = list(dict.fromkeys(['pinned',*custom.get('sectionOrder', []),*sections]))
    prefs = data.get('flat-project-sidebar-preferences-v1', {})
    return by_thread, {
        'mode': 'recent' if prefs.get('mode') == 'list' else 'project',
        'projects': [{'id':p,'name':ordered[p]} for p in project_order],
        'sections': [sections[k] for k in order if k in sections],
    }


def sidebar(home, rows):
    try:
        return project_sidebar(settings(home), rows)
    except (OSError, sqlite3.Error, ValueError, KeyError, TypeError, AttributeError):
        # Unsupported desktop version or a busy preferences store: keep Recents working.
        return {}, None


def creation_projects(home, rows, native_projects):
    """Resolve only projects with a visible local member of this signed-in account.

    Desktop can store the assignment in its sidebar even when thread/list
    omits projectId. A legacy identifier alone never grants access to a path.
    """
    data = settings(home)
    assignments, layout = project_sidebar(data, rows)
    if not layout:
        return
    aliases = data.get('app-server-project-id-by-legacy-project-id-by-host', {})
    available = {p['id']: p for p in native_projects}
    for item in layout['projects']:
        old, name = item['id'], item['name']
        expected = data['local-projects'][old].get('rootPaths', [])
        raw = {row['projectId'] for row in rows
               if assignments.get(row['id']) == old and row.get('projectId')}
        candidates = {old, *(mapping.get(old) for mapping in aliases.values())}
        ids = candidates.intersection(available)
        if len(ids) != 1 or raw and raw != ids:
            continue
        pid = next(iter(ids))
        project = available[pid]
        roots = tuple(root['path'] for root in project['roots'])
        if not roots or label(project.get('name')) != name or not expected:
            continue
        if [Path(p) for p in expected] != [Path(p) for p in roots]:
            continue
        yield old, name, pid, project['name'], roots


def _session_header(path, tid):
    """Read only a local segment's identity and its explicit history boundary."""
    try:
        with path.open('rb') as f:
            info = os.fstat(f.fileno())
            if info.st_nlink != 1 or not os.path.samestat(info, path.lstat()):
                return
            row = json.loads(f.readline(2*1024*1024))
        meta = row['payload']
        if row['type'] == 'session_meta' and meta['id'] == tid and meta['session_id'] == tid:
            return meta
    except (OSError, ValueError, KeyError, TypeError, RecursionError):
        return


def session_log(home, row):
    """Use only the account-filtered row's own transcript, inside CODEX_HOME."""
    tid = row.get('id', '')
    if not row.get('path') or not re.fullmatch(r'[0-9a-f-]{36}', tid):
        return None
    path = Path(str(row['path']).removeprefix('\\\\?\\')).resolve()
    if not path.is_relative_to((home/'sessions').resolve()):
        return None
    if path.name.endswith('-'+tid+'.jsonl'):
        return path
    # The desktop can continue the same thread in a suffixed rollout.
    if (re.search('-'+re.escape(tid)+r'_[a-f0-9-]{36}\.jsonl\Z', path.name)
            and _session_header(path, tid)):
        return path
    return None


def history_prefix(path, tid):
    """Only a bounded prefix of the same thread's original rollout can be inherited."""
    if path.name.endswith('-'+tid+'.jsonl'):
        return
    meta = _session_header(path, tid) or {}
    base = meta.get('history_base')
    if not isinstance(base, dict) or base.get('thread_id') != tid:
        return
    end = base.get('end_byte_offset')
    if type(end) is not int or end <= 0:
        return
    matches = list(path.parent.glob('rollout-*-'+tid+'.jsonl'))
    if len(matches) != 1 or matches[0].resolve() != matches[0]:
        return
    parent = matches[0]
    previous = _session_header(parent, tid)
    if not previous or any(previous.get(k) != meta.get(k) for k in
                           ('account_scoped','creator_account_id','creator_user_id')):
        return
    if meta.get('account_scoped') and not meta.get('creator_account_id'):
        return
    with parent.open('rb') as f:
        if end > os.fstat(f.fileno()).st_size:
            return
        f.seek(end-1)
        if f.read(1) == b'\n':
            return parent, end


_STATES = {'task_started':'inProgress', 'task_complete':'completed', 'turn_aborted':'interrupted'}


def _recent_lines(stream, size, minimum):
    """Yield complete JSONL rows newest first without buffering large attachments."""
    edge, suffix = size, None
    while edge > minimum:
        start = max(minimum, edge - (16384 if edge == size else 262144))
        stream.seek(start)
        block = stream.read(edge-start)
        if len(block) != edge-start:
            raise OSError('session log changed during read')
        parts = block.split(b'\n')
        offset = edge
        for i in range(len(parts)-1, -1, -1):
            part = parts[i]
            offset -= len(part)
            if suffix is not None:
                suffix = part + suffix if len(part) + len(suffix) <= 2*1024*1024 else None
                if suffix and (i or start == minimum):
                    yield offset, suffix
            if i:
                suffix = b''
                offset -= 1
        edge = start


def _sent_at(line):
    """Recognize actual user input, including steering and answers, in both log formats."""
    try:
        row = json.loads(line)
        item = row.get('payload') or {}
        if row.get('type') == 'response_item' and item.get('type') == 'message' and item.get('role') == 'user':
            parts = item.get('content') or []
            text = next((part['text'].lstrip() for part in parts if part.get('type') == 'input_text'
                         and part.get('text')), '')
            images = any(part.get('type') == 'input_image' for part in parts)
        elif row.get('type') == 'event_msg' and item.get('type') == 'user_message':
            text = (item.get('message') or '').lstrip()
            images = item.get('images') or item.get('local_images')
        else:
            return 0
        # These envelopes also have role=user but are generated by the desktop.
        if (not text and not images) or text.startswith((
                '# AGENTS.md instructions', '<environment_context>', '<turn_aborted>', '<skill>',
                '<subagent_notification>', '<heartbeat>', '<context_summary>', '<permissions instructions>')):
            return 0
        stamp = datetime.fromisoformat(row['timestamp'])
        return stamp.timestamp() if stamp.tzinfo else 0
    except (ValueError, TypeError, KeyError, AttributeError, RecursionError, OverflowError, OSError):
        return 0


def _read_turn(stream, size, minimum, previous=None):
    """Only a user send or a visible final reply moves the row. Only replies can be unread."""
    questions = []
    event = None
    sent = 0
    for offset, line in _recent_lines(stream, size, minimum):
        if not sent and (b'"user"' in line or b'"user_message"' in line):
            sent = _sent_at(line)
        if b'"event_msg"' in line and any(tag in line for tag in (
                b'"task_started"', b'"task_complete"', b'"turn_aborted"')):
            try:
                record = json.loads(line)
                payload = record.get('payload') or {}
                if record.get('type') != 'event_msg' or payload.get('type') not in _STATES:
                    continue
                state = _STATES[payload['type']]
                turn = payload.get('turn_id')
                message = payload.get('last_agent_message')
                silent = state == 'completed' and quiet_heartbeat(message)
                if event is None:
                    event = {'state':state, 'turn':turn}
                    if silent:
                        event['silent'] = True
                at = payload.get('completed_at')
                if (state == 'completed' and not silent and isinstance(message,str) and message.strip()
                        and type(at) is int and at > 0 and isinstance(turn,str) and 0 < len(turn) <= 160):
                    event.update(replyAt=at,replyTurn=turn)
                    break
                continue
            except (ValueError, TypeError, AttributeError, RecursionError):
                continue
        if (event is None and len(line) < 262144 and b'"response_item"' in line and
                (b'request_user_input_async' in line or b'send_user_message_question_reply' in line)):
            questions.append(offset)
    if event:
        if previous and 'replyAt' not in event and 'replyAt' in previous[0]:
            event.update(replyAt=previous[0]['replyAt'],replyTurn=previous[0]['replyTurn'])
        pending = tuple(reversed(questions)) if event['state'] == 'inProgress' else ()
    else:
        event, pending = previous or ({}, ())
        if event.get('state') == 'inProgress':
            pending += tuple(reversed(questions))
    if not sent and previous:
        sent = previous[0].get('sentAt', 0)
    if sent > event.get('replyAt', 0):
        event = {**event, 'sentAt':sent}
    return event, pending


class _TurnIndex:
    def __init__(self):
        self.lock = threading.Lock()
        self.end = 0
        self.snapshot = None

    def read(self, stream, size, modified, recent):
        with self.lock:
            if self.end and self.end == size and self.modified == modified:
                return self.snapshot
            minimum = 0 if recent else max(0, size-262144)
            previous = None
            if 0 < self.end < size and self.end >= minimum:
                stream.seek(max(0, self.end-128))
                if hashlib.sha256(stream.read(min(self.end, 128))).digest() == self.anchor:
                    minimum, previous = self.end, self.snapshot
            if minimum and not previous:
                stream.seek(minimum-1)
                stream.readline(size-minimum+1)
                minimum = stream.tell()
            result = _read_turn(stream, size, minimum, previous)
            # Reuse an append-only prefix only at a complete record boundary.
            stream.seek(max(0, size-128))
            anchor = stream.read(min(size, 128))
            if anchor.endswith(b'\n') and (previous or not minimum or result[0]):
                self.end, self.modified = size, modified
                self.anchor, self.snapshot = hashlib.sha256(anchor).digest(), result
            return result


@lru_cache(maxsize=512)
def _index(path, inode):
    return _TurnIndex()


def turn_snapshot(path, stream, stat, *, recent=True):
    return _index(path, stat.st_ino).read(stream, stat.st_size, stat.st_mtime_ns, recent)


def lifecycle(home, row, *, extended=False, require_recent_start=False):
    """Unloaded desktop turns can look interrupted even when still working."""
    path = session_log(home, row)
    if not path:
        return {}
    with path.open('rb') as stream:
        stat = os.fstat(stream.fileno())
        # The desktop index can lag behind streamed output, or change on a rename.
        # Check the transcript itself before treating a start as ongoing work.
        fresh = time.time() - stat.st_mtime < 900
        event, _ = turn_snapshot(path, stream, stat, recent=extended or fresh)
        result = event.copy()
        if require_recent_start and not fresh and event.get('state') == 'inProgress':
            result = {k:v for k,v in event.items() if k in ('replyAt','replyTurn','sentAt')}
    if 'replyAt' not in result:
        prefix = history_prefix(path,row['id'])
        if prefix:
            parent,end = prefix
            with parent.open('rb') as stream:
                info = os.fstat(stream.fileno())
                older,_ = _index(parent,info.st_ino).read(stream,end,info.st_mtime_ns,True)
                if 'replyAt' in older:
                    result.update(replyAt=older['replyAt'],replyTurn=older['replyTurn'])
    return result


def work_status(home, row, turn=None):
    silent = False
    result = {}
    live = row.get('status') or {}
    mode = row.get('reasoningEffort') == 'persistent' or row.get('daybreakEnabled') is True
    state = 'inProgress' if live.get('type') == 'active' else None
    updated = row.get('updatedAt') or 0
    recent = turn is not None or (isinstance(updated, int) and time.time() - updated < 86400)
    if recent or row.get('path'):
        try:
            event = lifecycle(home, row, require_recent_start=True)
            if 'sentAt' in event:
                result['sentAt'] = event['sentAt']
            if 'replyAt' in event:
                result.update(replyAt=event['replyAt'],replyTurn=event['replyTurn'])
            if recent and event.get('state') and (turn is None or turn['id'] == event['turn']):
                if event['state'] != 'inProgress' or live.get('type') not in ('idle','systemError'):
                    state = state or event['state']
                    silent = state == 'completed' and event.get('silent')
                    if state == 'interrupted' and isinstance(event['turn'], str) and 0 < len(event['turn']) <= 160:
                        result['interruptedTurn'] = event['turn']
        except (OSError, RuntimeError, ValueError, AttributeError, TypeError, KeyError):
            pass
    if state:
        result['workState'] = state
        if silent:
            result['silent'] = True
    if mode is True:
        result['continuous'] = True
    return result
