import base64
import hashlib
import hmac
import json
import os
import re
import sqlite3
import time
from contextlib import closing
from pathlib import Path
from urllib.parse import quote, unquote, urlsplit

from native import NotSent
from message_format import display_text, quiet_heartbeat
from phone_files import MIMES, document_refs, recorded_image, trusted_image, uploaded_reference, work_image_root
from interactions import desktop_reply
from preview import DOCUMENTS, PLAYABLE, RestrictedDocument, check_linked
from reports import PRIVATE_NAME, REPORT_ANCHOR, protected_part


class OutsideProject(KeyError):
    pass


class MissingAttachment(KeyError):
    pass


class MissingSnapshot(MissingAttachment):
    pass


class Conflict(ValueError):
    pass


class Receipts:
    """Only this gateway's receipts. Never opens a Codex database."""

    def __init__(self, directory):
        self.undo_checks = {}
        self.edit_secret = os.urandom(32)
        self.path = directory / 'receipts.sqlite'
        with closing(sqlite3.connect(self.path)) as conn, conn:
            conn.execute('CREATE TABLE IF NOT EXISTS receipts '
                         '(id TEXT PRIMARY KEY, thread TEXT, digest TEXT, state TEXT)')
            conn.execute('CREATE TABLE IF NOT EXISTS created_threads '
                         '(id TEXT PRIMARY KEY, source TEXT, target TEXT)')
            conn.execute('CREATE TABLE IF NOT EXISTS last_sends '
                         '(thread TEXT PRIMARY KEY, sent_at REAL NOT NULL)')

    def edit_key(self, thread):
        return hmac.digest(self.edit_secret, thread.encode(), 'sha256')

    def sent_times(self, threads):
        """A queued message has a receipt before it appears in the desktop transcript."""
        if not threads:
            return {}
        placeholders = ','.join('?' for _ in threads)
        with closing(sqlite3.connect(self.path)) as conn:
            return dict(conn.execute(f'SELECT thread,sent_at FROM last_sends WHERE thread IN ({placeholders})',
                                     threads))

    def created(self, source, key, target=None):
        with closing(sqlite3.connect(self.path)) as conn, conn:
            if target is not None:
                conn.execute('INSERT INTO created_threads VALUES (?,?,?)',(key,source,target))
            row = conn.execute('SELECT target FROM created_threads WHERE id=? AND source=?',
                               (key,source)).fetchone()
        return row[0] if row else None

    def get(self, thread, key):
        with closing(sqlite3.connect(self.path)) as conn:
            row = conn.execute('SELECT state FROM receipts WHERE id=? AND thread=?',
                               (key, thread)).fetchone()
        return row[0] if row else 'missing'

    def submit(self, thread, key, payload, dispatch):
        digest = hashlib.sha256(json.dumps(payload, sort_keys=True).encode()).hexdigest()
        with closing(sqlite3.connect(self.path)) as conn, conn:
            conn.execute('BEGIN IMMEDIATE')
            old = conn.execute('SELECT thread,digest,state FROM receipts WHERE id=?', (key,)).fetchone()
            if old:
                if old[:2] != (thread, digest):
                    raise Conflict('提交编号已用于另一项操作')
                return old[2]
            # Commit before dispatch. If the process or the response is lost, never replay.
            conn.execute('INSERT INTO receipts VALUES (?,?,?,?)', (key, thread, digest, 'unknown'))
        try:
            result = dispatch()
        except NotSent:
            # This attempt never reached a turn. Only a definite refusal permits retry.
            with closing(sqlite3.connect(self.path)) as conn, conn:
                conn.execute("DELETE FROM receipts WHERE id=? AND state='unknown'", (key,))
            raise
        state = result if result in ('checkQueue', 'submitted', 'resolved', 'reverted') else 'accepted'
        with closing(sqlite3.connect(self.path)) as conn, conn:
            conn.execute("UPDATE receipts SET state=? WHERE id=?", (state,key))
            # Commit the timestamp with the first successful receipt. Rechecking
            # an operation, editing a queue or approving a command isn't a send.
            kind = payload[0] if isinstance(payload, list) and payload else None
            if state in ('accepted', 'resolved') and (
                    kind in ('send', 'steer', 'live', 'edit', 'new', 'new-live') or
                    (kind == 'respond' and len(payload) > 3 and payload[3] != 'command')):
                if kind in ('new', 'new-live'):
                    created = conn.execute('SELECT target FROM created_threads WHERE id=? AND source=?',
                                           (key,thread)).fetchone()
                    thread = created[0] if created else None
                if thread:
                    conn.execute('INSERT OR REPLACE INTO last_sends VALUES (?,?)', (thread, time.time()))
        return state


INLINE = re.compile(r'`[^`\n]*`|!?\[([^\[\]\n]*)\]\((?:<([^>\n]+)>|((?:[^()<>\r\n]++|\([^()\r\n]*\))+))\)')
VISUALIZE = '\ue200visualize\ue202'
AGENT_INLINE = re.compile(INLINE.pattern + '|' + VISUALIZE + r'(?P<visual>[^\ue201\r\n]*)\ue201?')
FENCE = re.compile(r'^ {0,3}(`{3,}|~{3,})')
DATA = re.compile(r'data:([-\w.+/]+);base64,([a-zA-Z0-9+/=_-]+)', re.I)


ANNOTATION_REF = re.compile(
    r'`[^`\n]*`|(?<!\\):codex-annotation\{index="[1-9]\d*"(?:\s+id="[a-zA-Z0-9_-]+")?\}')


def annotated_request(raw):
    """Decode only a complete desktop envelope. Quoted text never adds attachments."""
    if '# Response annotations:' not in raw or '<response-annotations>' not in raw:
        return raw, []
    text = raw.replace('\r\n','\n')
    prefix, _, rest = text.partition('# Response annotations:\n')
    if not rest or (prefix and not prefix.endswith('\n')) or '```' in prefix or '~~~' in prefix:
        return raw, []
    _, sep, body = rest.partition('\n<response-annotations>')
    if not sep:
        return raw, []
    body = body.lstrip()
    try:
        rows, end = json.JSONDecoder().raw_decode(body)
        if not isinstance(rows, list) or not rows:
            return raw, []
        tail = re.fullmatch(r'\s*</response-annotations>\s*## My request:[ \t]*\n?(.*)',body[end:],re.S)
        if not tail:
            return raw, []
        notes = []
        for row in rows:
            if not isinstance(row,dict):
                return raw, []
            quote, comment = row.get('text'), row.get('annotation') or ''
            if not isinstance(quote,str) or not isinstance(comment,str):
                return raw, []
            if not (quote.strip() or comment.strip()):
                return raw, []
            # Reject unpaired surrogates before encoding the page as UTF-8.
            (quote+comment).encode()
            notes.append({'quote':DATA.sub('〔附件〕',display_text(quote)),'comment':DATA.sub('〔附件〕',display_text(comment))})
        return prefix + tail[1], notes
    except (ValueError, RecursionError):
        return raw, []


def visualization_ref(payload):
    """Decode a desktop fragment reference, without turning its JSON into Markdown."""
    try:
        data = json.loads(payload)
        if not isinstance(data, dict) or not isinstance(data.get('path'), str):
            return None
        path = data['path'].strip()
        path.encode()
        local = attachment_path(path).replace('\\','/')
        if (not path.lower().endswith(('.html','.htm')) or local.startswith('//')
                or '..' in local.split('/') or re.search(r'[\x00-\x1f\x7f?#]',local)):
            return None
        title = data.get('title')
        if not isinstance(title,str) or re.search(r'[\x00-\x1f\ue000-\ue2ff/\\]', title):
            title = ''
        title.encode()
        return title.strip()[:180] or '交互图', path
    except (ValueError, RecursionError):
        return None


def present(item, notes=None, file_spans=None, question_replies=None, *, visualizations=None):
    """Return display text and attachment descriptors, without opening any file."""
    role = item.get('type', '')
    refs = []

    def add(label, value):
        if isinstance(value, str) and value:
            refs.append((str(label or '附件')[:180], value))

    def format_text(raw):
        raw = display_text(raw)
        # Store positions in the final plain text, never URLs or computer paths.
        spans = []
        offset = 0
        def link(m):
            nonlocal offset
            if m.lastgroup == 'visual':
                # A streamed partial marker must not expose even part of the path.
                ref = visualization_ref(m['visual']) if m[0].endswith('\ue201') else None
                label, target = ref or ('〔交互图暂不可用〕', None)
                if target and visualizations is not None:
                    visualizations.add(len(refs))
            elif m[1] is None:  # Inline code is literal, including Markdown examples.
                return m[0]
            else:
                label, target = m[1] or '附件', (m[2] or m[3]).strip()
            if target:
                start = offset + m.start()
                spans.append([start,start+len(label),len(refs)])
                add(label,target)
            offset += len(label)-len(m[0])
            return label

        def inline(m):
            add('内嵌附件', m[0])
            return '〔附件〕'

        visuals = role == 'agentMessage' and VISUALIZE in raw
        if visuals or '](' in raw or (role == 'agentMessage' and (':codex-annotation' in raw or '::' in raw)):
            tokens = AGENT_INLINE if visuals else INLINE
            lines = raw.splitlines(keepends=True)
            fence = None
            for index, line in enumerate(lines):
                if fence:
                    if line.strip() == fence:
                        fence = None
                elif opening := FENCE.match(line):
                    fence = opening[1]
                else:
                    if role == 'agentMessage':
                        if ':codex-annotation' in line:
                            line = ANNOTATION_REF.sub(lambda m: m[0] if m[0].startswith('`') else '',line)
                            if '`' not in line:
                                line = re.sub(r'(?<!\\):codex-annotation(?:\{[^}\n]*)?$', '', line)
                        if line.lstrip().startswith(('::inbox-item{','::archive-thread{','::browser-complete{')):
                            fields = dict(re.findall(r'(title|summary)="([^"\n]*)"',line))
                            line = (fields.get('summary') or fields.get('title') or '') + '\n' if line.rstrip().endswith('}') else ''
                    lines[index] = tokens.sub(link, line)
                offset += len(line)
            raw = ''.join(lines)
        result = DATA.sub(inline, raw)
        if file_spans is not None and spans and raw == result:
            base = sum(len(part)+1 for part in parts)
            file_spans.extend([a+base,b+base,i] for a,b,i in spans)
        return result

    parts = []
    if role == 'userMessage':
        for part in item.get('content', []):
            if part.get('type') == 'text':
                raw, annotations = annotated_request(part.get('text', ''))
                if notes is not None:
                    notes.extend(annotations)
                refs.extend(document_refs(raw))
                replies = desktop_reply(raw)
                if replies:
                    if question_replies is not None:
                        question_replies.extend({'question': q, 'answer': a} for _, _, q, a in replies)
                    parts.append('\n\n'.join(q + '\n我的回答是 ' + a for _, _, q, a in replies))
                else:
                    parts.append(format_text(raw))
            elif part.get('type') in ('image', 'localImage', 'file', 'localAudio', 'audio'):
                label = Path(part['path']).name if (part.get('path') and Path(part['path']).parent.parent.name == 'phone-files') else '附件'
                add(part.get('name') or label, part.get('path') or part.get('url') or part.get('dataUrl'))
    elif role == 'agentMessage':
        parts.append(format_text(item.get('text', '')))
    elif role in ('imageGeneration', 'imageView'):
        result = item.get('result')
        data = result if isinstance(result,str) else ''
        if data and not data.startswith('data:'):
            data = 'data:image/png;base64,' + data
        add('查看图片', item.get('savedPath') or item.get('path') or item.get('url') or data)
    return '\n'.join(parts), refs


def ref_path(raw):
    if raw.lower().startswith('file:'):
        uri = urlsplit(raw)
        if uri.netloc not in ('', 'localhost'):
            raise ValueError('此附件请在桌面查看')
        raw = uri.path
    # Markdown references to a source line still open the original file.
    raw = re.sub(r'#L\d+(?:-L?\d+)?$', '', raw)
    raw = unquote(raw)
    return re.sub(r'(?i)(\.html?)[?#].*$',r'\1',re.sub(r':\d+(?::\d+)?$', '', raw))


def external_url(raw):
    if any(ord(c) < 32 or ord(c) == 127 for c in raw) or '\\' in raw:
        raise ValueError('链接无效')
    parts = urlsplit(raw)
    if not parts.hostname or parts.username is not None:
        raise ValueError('链接无效')
    host = parts.hostname.encode('idna').decode('ascii')
    if not re.fullmatch(r'[a-zA-Z0-9.:\-]+', host):
        raise ValueError('链接无效')
    authority = f'[{host}]' if ':' in host else host
    if parts.port is not None:
        authority += f':{parts.port}'
    target = parts._replace(netloc=authority).geturl()
    return authority, quote(target, safe="/:?#[]@!$&'()*+,;=%")


def computer_link(raw):
    host = (urlsplit(raw).hostname or '').rstrip('.').lower()
    return host in ('localhost','::1','0.0.0.0') or bool(re.fullmatch(r'127(?:\.\d{1,3}){1,3}',host))


def file_hint(raw):
    """Classify a label without opening any local or remote resource."""
    try:
        target = re.fullmatch(r'codex://threads/([a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12})/?',raw,re.I)
        if target:
            return {'kind':'thread','id':target[1].lower()}
        if raw.startswith(('https://', 'http://')):
            host = external_url(raw)[0]
            return {'kind':'computer'} if computer_link(raw) else {'kind':'link','host':host}
        if raw[:5].lower() == 'data:':
            image = raw[5:64].partition(';')[0].lower() in MIMES.values()
        else:
            suffix = Path(ref_path(raw)).suffix.lower()
            if suffix in PLAYABLE:
                return {'kind':PLAYABLE[suffix].split('/')[0],'format':suffix[1:].upper()}
            if suffix in DOCUMENTS:
                hint = {'kind':'document','format':suffix[1:].upper()}
                if suffix in ('.htm','.html'):
                    anchor = unquote(raw.partition('#')[2])
                    if REPORT_ANCHOR.fullmatch(anchor):
                        hint['jump'] = anchor
                return hint
            image = suffix in MIMES
        return {'kind':'image' if image else 'file'}
    except ValueError:
        return {'kind':'unavailable'}


def file_hints(refs):
    hints = [file_hint(raw) for _, raw in refs]
    for i, hint in enumerate(hints):
        # A desktop-only preview may supply the title for its adjacent local
        # chapter. Keep both original indices and never forward the preview URL.
        if (i and hint.get('jump') and hints[i-1]['kind'] == 'computer'
                and refs[i][0] in ('离线原件','本地永久版','永久网页')):
            preview = unquote(refs[i-1][1].partition('#')[2])
            if not preview or preview == hint['jump']:
                hint['previewIndex'] = i-1
    return hints


ACTIVITY_TYPES = {
    'commandExecution':'命令', 'fileChange':'文件操作', 'webSearch':'搜索',
    'mcpToolCall':'工具调用', 'dynamicToolCall':'工具调用', 'collabAgentToolCall':'协作',
}


def change_name(cwd, raw):
    """Display only project-relative labels. Never open a path from a patch."""
    if not cwd or not isinstance(raw,str) or not raw or len(raw)>1024:
        return None
    root, path = Path(str(cwd).removeprefix('\\\\?\\')), Path(raw.removeprefix('\\\\?\\'))
    if (not root.is_absolute() or root in (root.parent,Path.home())
            or str(root).startswith(('\\\\','//')) or path.anchor and not path.is_absolute()):
        return None
    try:
        local = (root / path).relative_to(root)
    except ValueError:
        return None
    if not local.parts or local.suffix.lower() in ('.key','.pem','.pfx','.p12','.kdbx','.jks'):
        return None
    if any((p.startswith('.') and p != '.work') or p.endswith((' ','.')) or PRIVATE_NAME.search(p)
           or re.search(r'[:\\\x00-\x1f\x7f\u202a-\u202e\u2066-\u2069]',p) for p in local.parts):
        return None
    return local.as_posix()


def file_change(cwd, item, index):
    """Read native patch data only, never command output or the working tree."""
    changes = item.get('changes') or []
    if (item.get('type') != 'fileChange' or item.get('status') != 'completed'
            or not 0 <= index < len(changes)):
        return None
    change = changes[index]
    kind = change.get('kind') or {}
    action = kind.get('type')
    move = kind.get('move_path') or kind.get('movePath')
    name = change_name(cwd,change.get('path'))
    if move and name:
        name = change_name(cwd,move)
    diff = change.get('diff')
    if not name or action not in ('add','delete','update') or not isinstance(diff,str) or '\0' in diff:
        return None
    # Updates contain unified hunks. Added/deleted files may carry the whole text.
    start = re.search(r'(?m)^@@ -\d+(?:,\d+)? \+\d+(?:,\d+)? @@',diff)
    if start and (action == 'update' or not start.start() or diff.startswith(('--- ','diff --git '))):
        lines = diff[start.start():].splitlines()
    elif action in ('add','delete'):
        prefix = '+' if action == 'add' else '-'
        lines = [prefix+line for line in diff.splitlines()]
    elif move and not diff:
        lines = []
    else:
        return None
    return {'name':name,'kind':'move' if move else action,'plus':sum(line.startswith('+') for line in lines),
            'minus':sum(line.startswith('-') for line in lines),'diff':'\n'.join(lines)}


def change_summary(items, cwd):
    files = {}
    for item in items:
        if (item['type'] != 'fileChange' or item.get('status') != 'completed'
                or not re.fullmatch(r'[\w.-]{1,200}',item.get('id',''))):
            continue
        for index in range(len(item.get('changes') or [])):
            edit = file_change(cwd,item,index)
            if not edit:
                continue
            key = Path(edit['name'])
            row = files.setdefault(key,{'name':edit['name'],'refs':[],'plus':0,'minus':0})
            row['refs'].append([item['id'],index])
            row['plus'] += edit['plus']
            row['minus'] += edit['minus']
    return list(files.values())


STEP_KINDS = {
    'reasoning':'thinking', 'commandExecution':'command', 'fileChange':'edit', 'webSearch':'web',
    'mcpToolCall':'tool', 'dynamicToolCall':'tool', 'collabAgentToolCall':'collaborate',
}


def public_summary(item):
    # App Server separates the readable summary from the private content blocks.
    parts = item.get('summary')
    if item.get('type')!='reasoning' or not isinstance(parts,list):
        return ''
    return DATA.sub('〔附件〕','\n\n'.join(p.strip() for p in parts if isinstance(p,str) and p.strip()))


def activity_step(item):
    kind = STEP_KINDS[item['type']]
    step = {'kind':kind}
    if kind=='thinking':
        if re.fullmatch(r'[\w.-]{1,200}',item.get('id','')) and public_summary(item):
            step['summary'] = item['id']
    elif kind=='command':
        actions = {a.get('type') for a in item.get('commandActions') or [] if isinstance(a,dict)}
        if len(actions)==1 and actions <= {'read','listFiles','search'}:
            step['kind'] = actions.pop()
    state = item.get('status')
    if state in ('completed','inProgress','failed','declined','cancelled','interrupted'):
        step['state'] = state
    ms = item.get('durationMs')
    if type(ms) is int and 0<=ms<2**53:
        step['ms'] = ms
    return step


def compaction_message(item_id, state):
    label = {'inProgress': '正在压缩上下文…', 'completed': '上下文已压缩',
             'failed': '上下文压缩失败', 'interrupted': '上下文压缩已中断'}[state]
    return {'id': item_id, 'role': 'compaction', 'state': state, 'text': label, 'files': []}


def edit_token(key, turn, item):
    # Bind the displayed turn opener and its original input, including private
    # attachments. The phone never supplies a path or a native input object.
    data = json.dumps([turn, item['id'], item['content']], sort_keys=True).encode()
    return hmac.digest(key, data, 'sha256').hex()


def page_view(source, *, read_only=False, cwd=None, media_copy=None, edit_key=None):
    turns = []
    for turn in source['data']:
        rows = []
        # Reverting a turn also removes any steering messages inside it.
        # Never offer those later inputs as independent edit points.
        opener = next((i for i in turn['items'] if i['type'] == 'userMessage'), None)
        counts, steps = {}, []
        for item in turn['items']:
            if item['type'] == 'contextCompaction':
                # A historical checkpoint may have no timestamps. An explicit
                # completion remains valid even when later work in this turn fails.
                state = item.get('status')
                if state not in ('failed', 'interrupted', 'completed'):
                    if item.get('completedAtMs') or turn['status'] == 'completed':
                        state = 'completed'
                    elif turn.get('completedAt') or turn['status'] == 'failed':
                        state = 'failed' if turn['status'] == 'failed' else 'interrupted'
                    elif state == 'inProgress' or item.get('startedAtMs'):
                        state = 'inProgress'
                    else:
                        state = 'completed'
                rows.append(compaction_message(item['id'], state))
                continue
            # Keep the timeline lightweight. No arguments, logs, raw reasoning,
            # search queries or summary text in the synchronized transcript.
            if item['type'] in STEP_KINDS and not read_only:
                if not steps:
                    summary = {'id':item['id'], 'role':'activity', 'files':[]}
                    rows.append(summary)
                activity = ACTIVITY_TYPES.get(item['type'])
                if activity:
                    counts[activity] = counts.get(activity,0) + 1
                steps.append(activity_step(item))
                continue
            if item['type'] == 'plan' and not read_only and item.get('text'):
                rows.append({'id':item['id'], 'role':'plan', 'text':DATA.sub('〔附件〕',item['text']), 'files':[]})
                continue
            notes, spans, replies, visualizations = [], [], [], set()
            text, refs = present(item, notes, spans, replies, visualizations=visualizations)
            if text or refs or notes:
                rows.append({'id': item['id'], 'role': 'user' if item['type'] == 'userMessage' else 'codex',
                             'text': text, 'files': [name for name, _ in refs]})
                if (not read_only and edit_key and item is opener and not replies and (text or notes)
                        and sum(p.get('type') == 'text' for p in item['content']) == 1):
                    rows[-1]['editToken'] = edit_token(edit_key, turn['id'], item)
                if notes:
                    rows[-1]['annotations'] = notes
                # Only a complete reply gets special treatment. Never hide a user's
                # additional text, or promote a similarly worded draft to an answer.
                if replies and not notes and text == '\n\n'.join(
                        r['question'] + '\n我的回答是 ' + r['answer'] for r in replies):
                    rows[-1]['questionReplies'] = replies
                if refs and not read_only:
                    rows[-1]['fileHints'] = file_hints(refs)
                    for index in visualizations:
                        rows[-1]['fileHints'][index]['visualization'] = True
                    if media_copy and item.get('type')=='agentMessage':
                        for hint,(_,raw) in zip(rows[-1]['fileHints'],refs):
                            if hint['kind'] not in ('image','audio','video') or raw.startswith('data:'):
                                continue
                            try:
                                path = Path(attachment_path(raw))
                                if path.is_absolute() and media_copy(path):
                                    hint['previewOnly'] = True
                            except (OSError,ValueError):
                                pass
                    if spans:
                        rows[-1]['fileSpans'] = spans
        if steps:
            summary['text'] = ' · '.join(f'{label} {count} 次' for label,count in counts.items()) or '思考'
            summary['steps'] = steps[-100:]
            if len(steps)>100:
                summary['earlier'] = len(steps)-100
            start,end = turn.get('startedAt'),turn.get('completedAt')
            if type(start) is int and type(end) is int and 0<start<=end:
                summary['seconds'] = end-start
        if rows:
            start, end = turn.get('startedAt'), turn.get('completedAt')
            if rows[0]['role'] == 'user' and type(start) is int and start > 0:
                rows[0]['at'] = start
            if rows[-1]['role'] == 'codex' and type(end) is int and end > 0:
                rows[-1]['at'] = end
        view = {'id': turn['id'], 'status': turn['status'], 'messages': rows}
        if turn['status'] == 'completed' and not any(r['role'] == 'user' for r in rows):
            last_reply = next((i.get('text') for i in reversed(turn['items']) if i['type'] == 'agentMessage'), None)
            if quiet_heartbeat(last_reply):
                view.update(messages=[],silent=True)
        # A separate desktop reader can reconstruct an active turn as interrupted.
        # Only a recorded end time confirms an interruption.
        if turn['status'] == 'interrupted':
            ended = turn.get('completedAt')
            view['ended'] = type(ended) is int and ended > 0
            if not view['ended'] and turn['items']:
                last = turn['items'][-1]
                stamp = last.get('completedAtMs') or last.get('startedAtMs')
                if type(stamp) is int and stamp > 0:
                    view['activityAt'] = stamp
                if last.get('status') == 'inProgress':
                    view['status'] = 'inProgress'
        if cwd and not read_only and turn['status']=='completed' and not view.get('silent'):
            edits = change_summary(turn['items'],cwd)
            if edits:
                view['changes'] = edits
        turns.append(view)
    return {'turns': turns, 'next': source.get('nextCursor')}


LINKED_DOCUMENTS = {'.md','.markdown','.txt','.rst','.csv','.tsv','.html','.htm','.pdf','.docx','.pptx','.xlsx'}


def linked_document(path, item, codex_home, project_roots):
    # The path comes only from a stored assistant Markdown link, never from a URL parameter.
    if (item.get('type') != 'agentMessage' or not path.is_absolute() or '..' in path.parts
            or path.suffix.lower() not in LINKED_DOCUMENTS):
        return False
    if path == codex_home / 'AGENTS.md':
        return True
    if any(p.startswith('.') or PRIVATE_NAME.search(p) for p in path.parts):
        return False
    return any(root in path.parents and root != Path.home() and root != root.parent
               for root in project_roots())


def attachment_root(thread):
    cwd = thread['cwd']
    extended = '\\\\?\\'
    root = Path(cwd[4:] if cwd.startswith(extended) and re.match(r'^[A-Za-z]:[/\\]', cwd[4:]) else cwd)
    if not root.is_absolute() or str(root).startswith(('//', '\\\\')) or '..' in root.parts:
        raise ValueError('此工程附件请在桌面查看')
    return root


def attachment_path(raw):
    path = ref_path(raw)
    extended = '\\\\?\\'
    if path.startswith(extended) and re.match(r'^[A-Za-z]:[/\\]', path[4:]):
        path = path[4:]
    if re.match(r'^/[A-Za-z]:[/\\]', path):
        path = path[1:]
    if path.startswith(('//', '\\\\')) or ':' in re.sub(r'^[A-Za-z]:[/\\]', '', path):
        raise ValueError('此附件请在桌面查看')
    return path


def mobile_preview_path(codex_home, sid, original):
    """A desktop-prepared copy belongs to one account, thread and absolute link."""
    if not re.fullmatch(r'[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}',sid):
        raise ValueError('会话编号无效')
    key = hashlib.sha256(os.path.normcase(str(original)).encode()).hexdigest()
    return codex_home / 'mobile-previews' / sid / (key+original.suffix.lower())


def attachment(thread, item, index, codex_home, uploads=None, *, preview_roots=None, turn_id=None, media_preview=False):
    refs = present(item)[1]
    if not 0 <= index < len(refs):
        raise KeyError('找不到附件')
    name, raw = refs[index]
    match = DATA.fullmatch(raw)
    if match:
        mime = match[1].lower()
        if mime not in MIMES.values() or len(match[2]) > 64 * 1024 * 1024:
            raise ValueError('此内嵌附件请在桌面查看')
        return name, mime, base64.b64decode(match[2], validate=True)
    if raw.startswith(('http://', 'https://')):
        if computer_link(raw):
            raise OutsideProject('这个链接只能在电脑上打开。')
        return name, 'external', external_url(raw)[1]
    path = attachment_path(raw)
    root = attachment_root(thread)
    html = Path(path).suffix.lower() in ('.html','.htm')
    if html:
        if '..' in Path(path).parts or protected_part(Path(path).name):
            raise OutsideProject('此报告不在可预览范围内。')
        # A relative Codex visualization reference is scoped to the current
        # thread by the same dated and undated checks as an absolute link.
        match = re.fullmatch(r'(?:~/)?\.codex/visualizations/(.+)',path.replace('\\','/'),re.I)
        if match and item.get('type')=='agentMessage':
            path = str(codex_home/'visualizations'/match[1])
    roots = [root.resolve(), (codex_home / 'visualizations' / thread['id']).resolve(),
             (codex_home / 'generated_images' / thread['id']).resolve()]
    original = root / path
    resolved = original.resolve()
    if html and original != resolved:
        raise OutsideProject('报告路径包含重定向，请在电脑上查看。')
    relative = next((resolved.relative_to(r) for r in roots if r in resolved.parents), None)
    visuals = (codex_home / 'visualizations').resolve()
    if visuals in resolved.parents and (relative is None or html):
        dated = resolved.relative_to(visuals)
        if re.match(r'^(?:\d{4}/\d{2}/\d{2}/)?'+re.escape(thread['id'])+'/',dated.as_posix()):
            relative = dated
        elif html:
            raise OutsideProject('报告属于其他会话。')
    # The phone cannot nominate a path or create a copy. A published preview
    # never grants read access to the external file or its parent directory.
    ext = original.suffix.lower()
    if (item.get('type')=='agentMessage' and original==resolved and '..' not in original.parts
            and ((html and preview_roots is not None) or (media_preview and (ext in PLAYABLE or ext in MIMES)))):
        try:
            copy = mobile_preview_path(codex_home,thread['id'],original)
            if copy.is_file():
                check_linked(copy,codex_home/'mobile-previews')
                return original.name, 'mobile-report' if html else MIMES.get(ext,'application/octet-stream'), copy
        except (ValueError,OSError,RestrictedDocument):
            pass
    if (html and relative and preview_roots is not None and item.get('type')=='agentMessage'
            and relative.parts[0]=='.work' and len(relative.parts)>1 and root.resolve() in resolved.parents
            and not any(p.startswith('.') or protected_part(p) for p in relative.parts[1:])):
        return name, 'preview-report', original
    outside = (relative is None or any(p.startswith('.') for p in relative.parts)
               or resolved == codex_home / 'AGENTS.md')
    # Reading a verified snapshot grants no access to an external file or
    # directory. A final answer may link the same path as an earlier tool view.
    typed = item.get('type') == 'imageView' and item.get('path') == raw and Path(raw) == original
    external = (relative is None and original == resolved and ext in MIMES
                and not any(p.startswith('.') or protected_part(p) for p in original.parts))
    project_view = (relative is not None and original == resolved and root.resolve() in resolved.parents
                    and not any(protected_part(p) for p in relative.parts))
    eligible = typed and (not outside or external or project_view or work_image_root(original,root))
    final_link = (external and item.get('type') == 'agentMessage'
                  and item.get('phase') == 'final_answer' and Path(path).is_absolute())
    if turn_id and '..' not in original.parts and (eligible or final_link):
        saved = recorded_image(codex_home,thread,turn_id,item,original)
        if saved:
            return saved
    if outside and preview_roots is not None and linked_document(Path(path),item,codex_home,preview_roots):
        # Keep the original path so preview() can reject redirected links before reading.
        return name, 'preview-only', Path(path)
    if outside or not resolved.is_file():
        if resolved.is_file():
            if uploaded_reference(uploads,item,raw):
                return resolved.name, MIMES.get(resolved.suffix.lower(),'application/octet-stream'), resolved
            image = trusted_image(item,raw,Path(path),root)
            if image:
                return image
        if (item.get('type') == 'imageGeneration' and isinstance(item.get('result'),str)
                and item['result'] and (item.get('path') or item.get('savedPath') or item.get('url'))):
            return attachment(thread, {'type':'imageGeneration','result':item['result']},0,codex_home)
        if turn_id and eligible:
            raise MissingSnapshot('未找到可验证的会话图片副本。')
        if outside:
            raise OutsideProject('此文件不在可预览范围内，请在电脑上打开。')
        raise MissingAttachment('电脑上找不到原文件，可能已移动或删除。')
    return resolved.name, MIMES.get(resolved.suffix.lower(), 'application/octet-stream'), resolved
