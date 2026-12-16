"""Minimal WebSocket framing over 'codex app-server proxy' for the user's local socket.

No TCP listener, remote address, browser-supplied endpoint, or fallback launch.
"""
import base64
import hashlib
import json
import os
import struct
import threading


_MAGIC = b'258EAFA5-E914-47DA-95CA-C5AB0DC85B11'
_LIMIT = 8 * 1024 * 1024


class ControlPipe:
    def __init__(self, process):
        self.process = process
        self.reader = process.stdout
        self.writer = process.stdin
        self.lock = threading.Lock()

    def open(self):
        key = base64.b64encode(os.urandom(16))
        self.writer.write(b'GET / HTTP/1.1\r\nHost: localhost\r\nUpgrade: websocket\r\n'
                          b'Connection: Upgrade\r\nSec-WebSocket-Key: ' + key +
                          b'\r\nSec-WebSocket-Version: 13\r\n\r\n')
        self.writer.flush()
        if not self.reader.readline(512).startswith(b'HTTP/1.1 101 '):
            raise ConnectionError('本机共享服务未接受连接')
        headers = {}
        for _ in range(32):
            line = self.reader.readline(4096)
            if line == b'\r\n':
                break
            name, _, value = line.partition(b':')
            headers[name.strip().lower()] = value.strip()
        else:
            raise ConnectionError('共享服务响应超出限制')
        accept = base64.b64encode(hashlib.sha1(key + _MAGIC).digest())
        if (headers.get(b'sec-websocket-accept') != accept or
                headers.get(b'upgrade', b'').lower() != b'websocket' or
                b'upgrade' not in headers.get(b'connection', b'').lower()):
            raise ConnectionError('无法验证本机共享服务响应')

    def _send(self, code, data):
        size = len(data)
        if size > _LIMIT:
            raise ValueError('请求过大')
        if size < 126:
            length = bytes([128 | size])
        elif size < 65536:
            length = b'\xfe'+struct.pack('!H',size)
        else:
            length = b'\xff'+struct.pack('!Q',size)
        mask = os.urandom(4)
        frame = bytes([128|code])+length+mask+bytes(v ^ mask[i%4] for i,v in enumerate(data))
        with self.lock:
            self.writer.write(frame)
            self.writer.flush()

    def write(self, value):
        self._send(1,json.dumps(value,ensure_ascii=False,separators=(',',':')).encode('utf-8'))

    def _read(self, count):
        data = self.reader.read(count)
        if len(data) != count:
            raise ConnectionError('本机共享连接已关闭')
        return data

    def receive(self):
        parts = bytearray()
        started = False
        while True:
            opcode, size = self._read(2)
            fin, code = bool(opcode & 128), opcode & 15
            if opcode & 112 or size & 128 or code not in (0,1,8,9,10):
                raise ConnectionError('本机共享连接数据无效')
            if size == 126:
                size = struct.unpack('!H',self._read(2))[0]
            elif size == 127:
                size = struct.unpack('!Q',self._read(8))[0]
            if size + len(parts) > _LIMIT or (code >= 8 and (not fin or size > 125)):
                raise ConnectionError('共享响应过大')
            data = self._read(size)
            if code == 8:
                raise ConnectionError('本机共享连接已断开')
            if code == 9:
                self._send(10,data)
                continue
            if code == 10:
                continue
            if (code == 0) != started:
                raise ConnectionError('共享响应顺序错误')
            started = True
            parts.extend(data)
            if fin:
                return json.loads(parts)
