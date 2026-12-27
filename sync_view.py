"""Short-lived hashes for conditional UI updates. No transcript body is retained."""

import hashlib
import json
import threading
from collections import OrderedDict


def encoded(value):
    return json.dumps(value, ensure_ascii=False, separators=(',', ':')).encode()


def digest(value):
    return hashlib.sha256(encoded(value)).digest()


def signature(page):
    if 'threads' in page:
        return {'sidebar': digest(page.get('sidebar')),
                'threads': {row['id']: (i, digest(row)) for i, row in enumerate(page['threads'])}}
    if sum(len(t['messages']) for t in page['turns']) > 4096:
        return None
    return {t['id']: [(digest(m), len(m['text']), hashlib.sha256(m['text'].encode()).digest())
                      for m in t['messages']] for t in page['turns']}


def delta(page, before, current):
    if 'threads' in page:
        rows = []
        for row in page['threads']:
            rid = row['id']
            prior = before['threads'].get(rid)
            rows.append(prior[0] if prior and prior[1] == current['threads'][rid][1] else row)
        changed = {**page, 'threads':rows}
        if 'sidebar' in page and before['sidebar'] == current['sidebar']:
            del changed['sidebar']
            changed['reuseSidebar'] = True
        return changed

    turns = []
    for turn in page['turns']:
        previous = before.get(turn['id'], [])
        messages = []
        for i, item in enumerate(turn['messages']):
            if i < len(previous):
                old, length, prefix = previous[i]
                if current[turn['id']][i][0] == old:
                    messages.append(i)
                    continue
                text = item['text']
                if (length >= 128 and len(text) > length
                        and hashlib.sha256(text[:length].encode()).digest() == prefix):
                    messages.append({**item, 'text':text[length:], 'appendTo':i})
                    continue
            messages.append(item)
        turns.append({**turn, 'messages':messages})
    return {**page, 'turns':turns}


class Updates:
    def __init__(self):
        self.entries = OrderedDict()
        self.lock = threading.Lock()

    def known_head(self, scope, base):
        """Only reuse a turn ID from this browser's acknowledged revision."""
        if not base:
            return None
        with self.lock:
            turns = self.entries.get((scope, base))
            return next(iter(turns), None) if turns else None

    def response(self, scope, page, base):
        full = encoded(page)
        tag = '"' + hashlib.sha256(full).hexdigest() + '"'
        if base == tag:
            return 304, b'', tag
        current = signature(page)
        if current is None:
            return 200, full, tag
        with self.lock:
            before = self.entries.get((scope,base)) if base else None
            # Keep two recent snapshots per view for parallel tabs. A single
            # streaming answer must not evict every other project's list.
            older = [key for key in self.entries if key[0] == scope and key[1] != tag]
            for key in older[:-1]:
                del self.entries[key]
            self.entries[scope,tag] = current
            self.entries.move_to_end((scope,tag))
            while len(self.entries) > 48:
                self.entries.popitem(last=False)
        if before and len(full) > 750:
            diff = encoded(delta(page, before, current))
            if len(diff) + 128 < len(full):
                return 226, diff, tag
        return 200, full, tag
