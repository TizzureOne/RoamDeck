import base64
import hashlib
import json
import re
import sqlite3
from contextlib import closing
from pathlib import Path
from urllib.parse import quote, unquote, urlsplit

from native import NotSent
from message_format import display_text, quiet_heartbeat
from phone_files import MIMES, document_refs, trusted_image, uploaded_reference
from interactions import desktop_reply
from preview import DOCUMENTS
from reports import PRIVATE_NAME


class OutsideProject(KeyError):
    pass


class MissingAttachment(KeyError):
    pass


class Conflict(ValueError):
    pass


class Receipts:
    """Only this gateway's receipts. Never opens a Codex database."""

    def __init__(self, directory):
        self.path = directory / 'receipts.sqlite'
        with closing(sqlite3.connect(self.path)) as conn, conn:
            conn.execute('CREATE TABLE IF NOT EXISTS receipts '
                         '(id TEXT PRIMARY KEY, thread TEXT, digest TEXT, state TEXT)')
            conn.execute('CREATE TABLE IF NOT EXISTS created_threads '
                         '(id TEXT PRIMARY KEY, source TEXT, target TEXT)')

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
        state = result if result in ('checkQueue', 'submitted', 'resolved') else 'accepted'
        with closing(sqlite3.connect(self.path)) as conn, conn:
            conn.execute("UPDATE receipts SET state=? WHERE id=?", (state,key))
        return state


INLINE = re.compile(r'`[^`\n]*`|!?\[([^\[\]\n]*)\]\((?:<([^>\n]+)>|((?:[^()<>\r\n]++|\([^()\r\n]*\))+))\)')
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


def present(item, notes=None, file_spans=None):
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
            if m[1] is None:  # Inline code is literal, including Markdown examples.
                return m[0]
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

        if '](' in raw or (role == 'agentMessage' and (':codex-annotation' in raw or '::' in raw)):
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
                    lines[index] = INLINE.sub(link, line)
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
    return re.sub(r':\d+(?::\d+)?$', '', unquote(raw))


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


def file_hint(raw):
    """Classify a label without opening any local or remote resource."""
    try:
        if raw.startswith(('https://', 'http://')):
            return {'kind':'link', 'host':external_url(raw)[0]}
        if raw[:5].lower() == 'data:':
            image = raw[5:64].partition(';')[0].lower() in MIMES.values()
        else:
            suffix = Path(ref_path(raw)).suffix.lower()
            if suffix in DOCUMENTS:
                return {'kind':'document','format':suffix[1:].upper()}
            image = suffix in MIMES
        return {'kind':'image' if image else 'file'}
    except ValueError:
        return {'kind':'unavailable'}


ACTIVITY_TYPES = {
    'commandExecution':'命令', 'fileChange':'文件操作', 'webSearch':'搜索',
    'mcpToolCall':'工具调用', 'dynamicToolCall':'工具调用', 'collabAgentToolCall':'协作',
}


def page_view(source, *, read_only=False):
    turns = []
    for turn in source['data']:
        rows = []
        counts = {}
        for item in turn['items']:
            # Only send category totals, never tool arguments, output or reasoning.
            activity = ACTIVITY_TYPES.get(item['type'])
            if activity and not read_only:
                if not counts:
                    summary = {'id':item['id'], 'role':'activity', 'files':[]}
                    rows.append(summary)
                counts[activity] = counts.get(activity,0) + 1
                continue
            if item['type'] == 'plan' and not read_only and item.get('text'):
                rows.append({'id':item['id'], 'role':'plan', 'text':DATA.sub('〔附件〕',item['text']), 'files':[]})
                continue
            notes, spans = [], []
            text, refs = present(item, notes, spans)
            if text or refs or notes:
                rows.append({'id': item['id'], 'role': 'user' if item['type'] == 'userMessage' else 'codex',
                             'text': text, 'files': [name for name, _ in refs]})
                if notes:
                    rows[-1]['annotations'] = notes
                if refs and not read_only:
                    rows[-1]['fileHints'] = [file_hint(raw) for _, raw in refs]
                    if spans:
                        rows[-1]['fileSpans'] = spans
        if counts:
            summary['text'] = ' · '.join(f'{label} {count} 次' for label,count in counts.items())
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


def attachment(thread, item, index, codex_home, uploads=None, *, preview_roots=None):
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
        return name, 'external', external_url(raw)[1]
    path = ref_path(raw)
    extended = '\\\\?\\'
    if path.startswith(extended) and re.match(r'^[A-Za-z]:[/\\]', path[4:]):
        path = path[4:]
    if re.match(r'^/[A-Za-z]:[/\\]', path):
        path = path[1:]
    if path.startswith(('//', '\\\\')) or ':' in re.sub(r'^[A-Za-z]:[/\\]', '', path):
        raise ValueError('此附件请在桌面查看')
    cwd = thread['cwd']
    root = Path(cwd[4:] if cwd.startswith(extended) and re.match(r'^[A-Za-z]:[/\\]', cwd[4:]) else cwd)
    if not root.is_absolute() or str(root).startswith(('//', '\\\\')):
        raise ValueError('此工程附件请在桌面查看')
    roots = [root.resolve(), (codex_home / 'visualizations' / thread['id']).resolve(),
             (codex_home / 'generated_images' / thread['id']).resolve()]
    resolved = (root / path).resolve()
    relative = next((resolved.relative_to(r) for r in roots if r in resolved.parents), None)
    visuals = (codex_home / 'visualizations').resolve()
    if relative is None and visuals in resolved.parents:
        dated = resolved.relative_to(visuals)
        if re.match(r'^\d{4}/\d{2}/\d{2}/' + re.escape(thread['id']) + '/', dated.as_posix()):
            relative = dated
    outside = (relative is None or any(p.startswith('.') for p in relative.parts)
               or resolved == codex_home / 'AGENTS.md')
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
        if outside:
            raise OutsideProject('此文件不在可预览范围内，请在电脑上打开。')
        raise MissingAttachment('电脑上找不到原文件，可能已移动或删除。')
    return resolved.name, MIMES.get(resolved.suffix.lower(), 'application/octet-stream'), resolved
