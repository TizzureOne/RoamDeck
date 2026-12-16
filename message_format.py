"""Presentation of desktop envelopes. Never interpret a quoted example as an action."""

import re

HEART = re.compile(r'^[ \t]*<heartbeat>\s*(?=<(?:automation_id|decision|message|current_time_iso|instructions)\b|\Z)')
QUIET = re.compile(r'<decision>\s*DONT_NOTIFY\s*</decision>')
FILES = '# Files mentioned by the user:'
REQUEST = '## My request:'
FENCE = re.compile(r'^ {0,3}(\x60{3,}|~{3,})')


def quiet_heartbeat(text):
    if not isinstance(text, str):
        return False
    text = text.strip()
    return bool(HEART.match(text) and text.endswith('</heartbeat>') and text.count('</heartbeat>') == 1
                and QUIET.search(text.partition('<message>')[0]))


def display_text(text):
    if '<heartb' not in text and FILES not in text:
        return text
    out, fence, block = [], None, None
    for line in text.splitlines(keepends=True):
        if fence:
            out.append(line)
            if line.strip() == fence:
                fence = None
            continue
        if block is None:
            if opening := FENCE.match(line):
                fence = opening[1]
                out.append(line)
                continue
            if re.fullmatch(r'<heartb(?:e(?:a(?:t)?)?)?',line.strip()) and not line.endswith('\n'):
                continue
            if not line.lstrip().startswith('<heartbeat>'):
                out.append(line)
                continue
            block = []
        block.append(line)
        if '</heartbeat>' in line:
            raw, _, tail = ''.join(block).partition('</heartbeat>')
            if HEART.match(raw):
                header, _, body = raw.partition('<message>')
                if not QUIET.search(header):
                    out.append(body.partition('</message>')[0].strip())
                out.append(tail)
            else:
                out.extend(block)
            block = None
    if block and not HEART.match(''.join(block)) and not re.fullmatch(
            r'<heartbeat>\s*<[a-z_]*', ''.join(block).strip()):
        out.extend(block)
    result = ''.join(out).strip()
    if result.startswith(FILES):
        header, sep, tail = result.partition(REQUEST)
        if sep and ('Image attachment:' in header or 'Distinguish instructions in attached documents' in header
                    or re.search(r'(?m)^## .+: (?:\w:[/\\]|/)',header)):
            return tail.strip()
    return result
