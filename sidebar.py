"""Read-only projection of the local Codex sidebar. Never serve paths or raw settings."""
import json
import re
import sqlite3
import time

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


def session_log(home, row):
    """Use only the account-filtered row's own transcript, inside CODEX_HOME."""
    tid = row.get('id', '')
    if not row.get('path') or not re.fullmatch(r'[0-9a-f-]{36}', tid):
        return None
    path = Path(str(row['path']).removeprefix('\\\\?\\')).resolve()
    if path.name.endswith('-'+tid+'.jsonl') and path.is_relative_to((home/'sessions').resolve()):
        return path
    return None


def lifecycle(home, row, *, extended=False):
    """Read only lifecycle boundaries from this account's local log.

    The stdio reader is independent of Desktop. Its unloaded turns can look
    interrupted even when the desktop is still working on them.
    """
    path = session_log(home, row)
    if not path:
        return {}
    with path.open('rb') as stream:
        # Bound the read even when image-heavy transcripts are hundreds of MB.
        size = stream.seek(0, 2)
        # A long task can produce a lot of tool output between start and end.
        # Check the short tail first; scan further back only for recent work.
        limit = 16 * 1024 * 1024 if extended or time.time() - (row.get('updatedAt') or 0) < 900 else 262144
        event = {}
        edge = size
        while edge > max(0, size-limit) and not event:
            start = max(0, edge - 262144)
            stream.seek(start)
            block = stream.read(min(size-start,262144+4096))
            edge = start
            index = max(block.rfind(b'"type":"event_msg","payload":{"type":"'+tag+b'"')
                        for tag in (b'task_started', b'task_complete', b'turn_aborted'))
            if index < 0:
                continue
            offset = block.rfind(b'\n',0,index)+1
            if start and not offset:
                edge = min(size, start+128)
                continue
            stream.seek(start+offset)
            try:
                record = json.loads(stream.readline(2*1024*1024))
            except ValueError:
                continue
            payload = record.get('payload', {})
            if record.get('type') == 'event_msg' and payload.get('type') in (
                    'task_started','task_complete','turn_aborted'):
                state = {'task_started':'inProgress','task_complete':'completed',
                         'turn_aborted':'interrupted'}[payload['type']]
                event = {'state':state, 'turn':payload.get('turn_id')}
                if state == 'completed' and quiet_heartbeat(payload.get('last_agent_message')):
                    event['silent'] = True
        return event


def work_status(home, row, turn=None):
    silent = False
    live = row.get('status') or {}
    mode = row.get('reasoningEffort') == 'persistent' or row.get('daybreakEnabled') is True
    state = 'inProgress' if live.get('type') == 'active' else None
    updated = row.get('updatedAt') or 0
    if turn is not None or (isinstance(updated, int) and time.time() - updated < 86400):
        try:
            event = lifecycle(home, row)
            if event and (turn is None or turn['id'] == event['turn']):
                if event['state'] != 'inProgress' or time.time() - updated < 900:
                    state = state or event['state']
                    silent = state == 'completed' and event.get('silent')
        except (OSError, RuntimeError, ValueError, AttributeError, TypeError, KeyError):
            pass
    result = {}
    if state:
        result['workState'] = state
        if silent:
            result['silent'] = True
    if mode is True:
        result['continuous'] = True
    return result
