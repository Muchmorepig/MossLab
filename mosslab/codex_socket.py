"""Short-lived synchronous Codex app-server client over a local Unix socket.

The caller owns the private socket directory and verifies the target. No URL
resolution, proxy, network fallback, reconnect or implicit request replay.
"""
import base64
import hashlib
import json
import os
import socket
import struct
import time


_TIMEOUT = 6.0
_MAX_HEADER = 8192
_MAX_MESSAGE = 4 * 1024 * 1024
_GUID = b"258EAFA5-E914-47DA-95CA-C5AB0DC85B11"


def _object(pairs):
    result = dict(pairs)
    if len(result) != len(pairs):
        raise ValueError("duplicate field")
    return result


def _bad_number(_):
    raise ValueError("invalid JSON number")


class CodexSocket:
    """One connection and one wall-clock budget, including initialization."""

    def __init__(self, path):
        try:
            self.path = os.fsdecode(path)
        except TypeError:
            raise ValueError("invalid socket path") from None
        if not self.path.startswith("/") or "\0" in self.path:
            raise ValueError("invalid socket path")
        self.sock = None

    def __enter__(self):
        if self.sock is not None:
            raise ValueError("already connected")
        self.deadline = time.monotonic() + _TIMEOUT
        self.buffer = bytearray()
        self.remaining = 2 * _MAX_MESSAGE + _MAX_HEADER
        self.frames = 256
        self.seq = 0
        self.sock = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
        try:
            self._timed().connect(self.path)
            self._upgrade()
            self.call("initialize", {
                "clientInfo": {"name": "mosslab_wechat", "title": "MossLab", "version": "0.2.0"},
                "capabilities": {"experimentalApi": True},
            })
            self._send(1, b'{"method":"initialized","params":{}}')
            return self
        except BaseException:
            self.sock.close()
            self.sock = None
            raise

    def __exit__(self, *args):
        try:
            self._send(8, b"\x03\xe8")  # Normal closure. Never wait for a reply.
        except OSError:
            pass
        finally:
            self.sock.close()
            self.sock = None
            self.buffer.clear()

    def _timed(self):
        if self.sock is None:
            raise OSError("socket is closed")
        left = self.deadline - time.monotonic()
        if left <= 0:
            raise TimeoutError("app-server deadline exceeded")
        self.sock.settimeout(left)
        return self.sock

    def _read_more(self):
        if self.remaining <= 0:
            raise ValueError("app-server input limit")
        data = self._timed().recv(min(65536, self.remaining))
        if not data:
            raise OSError("app-server disconnected")
        self.remaining -= len(data)
        self.buffer.extend(data)

    def _take(self, count):
        while len(self.buffer) < count:
            self._read_more()
        data = bytes(self.buffer[:count])
        del self.buffer[:count]
        return data

    def _upgrade(self):
        key = base64.b64encode(os.urandom(16))
        self._timed().sendall(
            b"GET /rpc HTTP/1.1\r\nHost: localhost\r\nConnection: Upgrade\r\nUpgrade: websocket\r\n"
            b"Sec-WebSocket-Version: 13\r\nSec-WebSocket-Key: " + key + b"\r\n\r\n")
        while b"\r\n\r\n" not in self.buffer and len(self.buffer) < _MAX_HEADER:
            self._read_more()
        end = self.buffer.find(b"\r\n\r\n")
        if end < 0 or end + 4 > _MAX_HEADER:
            raise ValueError("app-server header limit")
        lines = self._take(end + 4)[:-4].split(b"\r\n")
        headers = {}
        for line in lines[1:]:
            name, sep, value = line.partition(b":")
            name = name.lower()
            if not sep or not name or name in headers:
                raise ValueError("invalid upgrade header")
            headers[name] = value.strip()
        # RFC 6455, section 4.2.2. This is protocol validation, not peer authentication.
        accept = base64.b64encode(hashlib.sha1(key + _GUID).digest())
        if (lines[0].split()[:2] != [b"HTTP/1.1", b"101"]
                or b"upgrade" not in [s.strip() for s in headers.get(b"connection", b"").lower().split(b",")]
                or headers.get(b"upgrade", b"").lower() != b"websocket"
                or headers.get(b"sec-websocket-accept") != accept
                or b"sec-websocket-extensions" in headers or b"sec-websocket-protocol" in headers):
            raise ValueError("app-server upgrade rejected")

    def _send(self, opcode, data):
        n = len(data)
        if n > _MAX_MESSAGE:
            raise ValueError("app-server request too large")
        if n < 126:
            length = bytes([128 + n])
        elif n < 65536:
            length = b"\xfe" + struct.pack("!H", n)
        else:
            length = b"\xff" + struct.pack("!Q", n)
        mask = os.urandom(4)
        payload = bytes(v ^ mask[i % 4] for i, v in enumerate(data))
        self._timed().sendall(bytes([128 + opcode]) + length + mask + payload)

    def _receive(self):
        data = bytearray()
        expected = 1  # text, then continuation
        while self.frames > 0:
            self.frames -= 1
            flags, n = self._take(2)
            final, op = flags & 128, flags & 15
            if flags & 112 or n & 128 or (op >= 8 and (not final or n > 125)):
                raise ValueError("invalid app-server frame")
            if op == 8:
                raise OSError("app-server closed connection")
            if op == 9:
                self._send(10, self._take(n))
                continue
            if op == 10:
                self._take(n)
                continue
            if op != expected:
                raise ValueError("unexpected app-server frame")
            if n in (126, 127):
                width, minimum = (2, 126) if n == 126 else (8, 65536)
                n = int.from_bytes(self._take(width), "big")
                if n < minimum:
                    raise ValueError("invalid app-server length")
            if n > _MAX_MESSAGE - len(data):
                raise ValueError("app-server response too large")
            data.extend(self._take(n))
            if final:
                try:
                    obj = json.loads(data.decode("utf-8"), object_pairs_hook=_object,
                                     parse_constant=_bad_number)
                except (ValueError, RecursionError):
                    raise ValueError("invalid app-server JSON") from None
                if not isinstance(obj, dict):
                    raise ValueError("invalid app-server message")
                return obj
            expected = 0
        raise ValueError("app-server frame limit")

    def call(self, method, params):
        if self.sock is None:
            raise OSError("socket is closed")
        if not isinstance(method, str) or not method or not isinstance(params, dict):
            raise ValueError("invalid app-server request")
        self.seq += 1
        try:
            payload = json.dumps({"id": self.seq, "method": method, "params": params},
                                 ensure_ascii=False, allow_nan=False, separators=(",", ":")).encode()
        except (TypeError, ValueError, OverflowError, RecursionError):
            raise ValueError("invalid app-server request") from None
        self._send(1, payload)
        while True:
            message = self._receive()
            # An incoming approval request may have the same id as our request.
            # Never answer server requests or treat notifications as responses.
            if "method" in message:
                continue
            if type(message.get("id")) is not int or message["id"] != self.seq:
                raise ValueError("unexpected app-server response")
            if "error" in message or not isinstance(message.get("result"), dict):
                raise ValueError("app-server rejected request")
            self._timed()
            return message["result"]
