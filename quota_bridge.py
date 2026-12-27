"""Opt-in Codex 额度台 snapshots. No URL, headers or request body come from the phone."""

from http.client import HTTPConnection, HTTPException
import json
import os
import re
import socket
import threading
import time
from pathlib import Path


def login_state(executable):
    home = Path(os.environ.get('CODEX_HOME') or Path.home()/'.codex').absolute()
    try:
        entry = (home/'auth.json').stat()
        stamp = entry.st_ino, entry.st_size, entry.st_mtime_ns, entry.st_ctime_ns
    except OSError:
        stamp = None
    return executable, home, stamp


def current(data, seconds):
    now = int(time.time())
    age = now - data['checkedAt']
    return (0 <= age <= seconds and (data['windows'] or data['restricted'])
            and all(w['resetsAt'] is None or w['resetsAt'] > now for w in data['windows']))


def same_windows(a, b):
    # Independent CLI reads can round the same reset boundary a second or two apart.
    # Only compare after verifying identity. Always return one complete sample.
    if a['restricted'] != b['restricted'] or len(a['windows']) != len(b['windows']):
        return False
    for left, right in zip(a['windows'], b['windows']):
        if any(left[k] != right[k] for k in ('name','minutes','remaining')):
            return False
        x, y = left['resetsAt'], right['resetsAt']
        if x != y and (x is None or y is None or abs(x-y) > 2):
            return False
    return True


def require(condition):
    if not condition:
        raise ValueError('Invalid quota snapshot')


def percent(value):
    require(type(value) in (int, float) and 0 <= value <= 100)
    return value


def window(item):
    name, remaining = item['name'], item['remaining']
    minutes, reset = item['minutes'], item['resetsAt']
    require(isinstance(name, str) and 1 <= len(name) <= 60 and name.isprintable())
    require(type(remaining) is int and 0 <= remaining <= 100)
    require(minutes is None or type(minutes) is int and 0 < minutes <= 525600)
    require(reset is None or type(reset) is int and 0 < reset < 253402300800)
    return {'name':name, 'remaining':remaining, 'minutes':minutes, 'resetsAt':reset}


def series(rows, start, end):
    result = []
    for row in rows:
        require(isinstance(row, list) and len(row) == 2)
        at, left = row
        require(type(at) is int and start <= at <= end)
        result.append([at, percent(left)])
        start = at
    return result


def trend(item, period, checked, restricted):
    reason = item['reason']
    require(reason in (None, 'missing', 'insufficient', 'gap', 'restricted', 'empty'))
    actual, forecast, breaks = item['actual'], item['forecast'], item['breaks']
    require(all(isinstance(v, list) for v in (actual, forecast, breaks)))
    require(len(actual) + len(forecast) <= 96 and len(breaks) <= len(actual))
    require(all(type(i) is int and 0 < i < len(actual) for i in breaks))
    remaining, exhausts = item['remainingAtReset'], item['exhaustsAt']
    reset, minutes = period['resetsAt'], period['minutes']
    if actual:
        require(reset and minutes)
        actual = series(actual, reset - minutes*60, checked)
        require(actual[-1] == [checked, period['remaining']])
    if reason is None:
        require(actual and forecast and not restricted and period['remaining'])
        forecast = series(forecast, checked, reset)
        require(forecast[0] == actual[-1] and forecast[-1] == [reset, percent(remaining)])
        if exhausts is not None:
            require(type(exhausts) is int and [exhausts, 0] in forecast and remaining == 0)
    else:
        require(not forecast and remaining is None and exhausts is None)
    return {'actual':actual, 'forecast':forecast, 'breaks':breaks, 'remainingAtReset':remaining,
            'exhaustsAt':exhausts, 'reason':reason}


def phone_view(data, overview):
    """Rebuild the public schema even if a local version returns extra private fields."""
    checked, restricted, rows = data['checkedAt'], data['restricted'], data['windows']
    require(type(checked) is int and type(restricted) is bool)
    require(isinstance(rows, list) and 1 <= len(rows) <= 32)
    windows = [window(row) for row in rows]
    result = {'windows':windows, 'restricted':restricted, 'checkedAt':checked, 'source':'desktop'}
    require(current(result, 360))
    if overview:
        trends = data['trends']
        require(isinstance(trends, list) and len(trends) == len(windows))
        result['trends'] = [trend(row, w, checked, restricted) for row, w in zip(trends, windows)]
    return result


def _interrupt(sock):
    try:
        sock.shutdown(socket.SHUT_RDWR)
    except OSError:
        pass


def read_snapshot(overview):
    # HTTPConnection uses a direct socket, ignores proxy settings and never follows redirects.
    path = '/api/roam/v1/overview' if overview else '/api/roam/v1/summary'
    timeout, limit = (2, 128*1024) if overview else (.4, 16*1024)
    deadline = time.monotonic() + timeout
    conn = HTTPConnection('127.0.0.1', 43127, timeout=timeout)
    timer = None
    try:
        conn.connect()
        # A per-read timeout alone cannot bound a slow trickle of headers or body.
        timer = threading.Timer(max(0, deadline - time.monotonic()), _interrupt, (conn.sock,))
        timer.daemon = True
        timer.start()
        conn.request('GET', path)
        with conn.getresponse() as response:
            require(response.status == 200 and response.headers.get_content_type() == 'application/json')
            require(not response.getheader('Transfer-Encoding') and not response.getheader('Content-Encoding'))
            size = int(response.getheader('Content-Length', '0'))
            require(0 < size <= limit)
            marker = response.getheader('X-Quota-Account', '')
            require(re.fullmatch('[0-9a-f]{64}', marker))
            body = response.read(size)
            require(len(body) == size and time.monotonic() <= deadline)
            return marker, phone_view(json.loads(body.decode('utf-8')), overview)
    except (OSError, HTTPException, ValueError, TypeError, KeyError, RecursionError):
        return None
    finally:
        if timer:
            timer.cancel()
        conn.close()
