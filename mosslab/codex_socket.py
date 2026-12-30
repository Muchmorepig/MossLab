"""Short-lived synchronous Codex app-server client over a local Unix socket.

The caller owns the private socket directory and verifies the target. No URL
resolution, proxy, network fallback, reconnect or implicit request replay.
"""
from contextlib import contextmanager
import base64
import hashlib
import json
import os
import re
import signal
import socket
import stat
import subprocess
import tempfile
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


def safe_socket(address):
    # Only the private socket created by run_pane, never an endpoint in a message.
    if not isinstance(address, str) or not re.fullmatch(r"/tmp/mosslab-[A-Za-z0-9_-]+/codex\.sock", address):
        return False
    try:
        uid = os.geteuid()
        def private(path):
            parent = os.lstat(path)
            return stat.S_ISDIR(parent.st_mode) and parent.st_uid == uid and not parent.st_mode & 0o077
        directory = os.path.dirname(address)
        if not private(directory):
            return False
        sock = os.lstat(address)
        if stat.S_ISLNK(sock.st_mode):
            # Codex 0.180 places the physical socket in a private per-UID
            # directory. Accept only its exact, path-specific rendezvous link.
            canonical = os.path.join(os.path.realpath(directory), "codex.sock")
            protected = os.path.join(os.path.realpath("/tmp"), f"codex-daemon-{uid}")
            target = os.path.join(protected, hashlib.sha256(os.fsencode(canonical)).hexdigest())
            if sock.st_uid != uid or os.readlink(address) != target or not private(protected):
                return False
            sock = os.lstat(target)
        return stat.S_ISSOCK(sock.st_mode) and sock.st_uid == uid and not sock.st_mode & 0o077
    except OSError:
        return False


class NoTarget(Exception):
    pass


def active_thread(rpc, root):
    # A dedicated socket still contains helper/subagent threads. A TUI /new
    # can leave multiple user threads loaded. Never guess which is in focus.
    listing = rpc.call("thread/loaded/list", {"limit": 32})
    if listing.get("nextCursor") or len(listing["data"]) > 32:
        raise NoTarget
    users = []
    for tid in listing["data"]:
        thread = rpc.call("thread/read", {"threadId": tid, "includeTurns": False})["thread"]
        if (thread["id"] != tid or thread.get("ephemeral") is not False
                or thread.get("threadSource") != "user" or thread.get("parentThreadId")
                or thread.get("attachedToThreadId")):
            continue
        users.append(thread)
    if len(users) != 1:
        raise NoTarget
    thread = users[0]
    if (thread.get("canAcceptDirectInput") is not True or thread.get("cwd") != root
            or thread.get("status", {}).get("type") not in ("active", "idle")
            or any(e.get("environmentId") != "local" or e.get("cwd") != root
                   for e in thread.get("environments") or [])):
        raise NoTarget
    return thread


def latest_turns(rpc, tid, limit=1):
    """Read a bounded recent page without subscribing or taking an approval."""
    return rpc.call("thread/turns/list", {
        "threadId": tid, "limit": limit, "itemsView": "full"
    })["data"]


def split_args(args):
    server, tui = [], []
    parts = iter(args)
    for part in parts:
        if part == "-c":
            server.extend([part, next(parts)])
        elif part != "--no-daemon":
            tui.append(part)
    return server, tui


def stop(child):
    if child and child.poll() is None:
        child.terminate()
        try:
            child.wait(timeout=3)
        except subprocess.TimeoutExpired:
            child.kill()
            child.wait()


@contextmanager
def app_server(args):
    """Own a private per-pane server, not the user's shared daemon."""
    overrides, tui = split_args(args)
    # Keep socket paths short even on servers with long network-mounted homes.
    with tempfile.TemporaryDirectory(prefix="mosslab-", dir="/tmp") as directory:
        path = os.path.join(directory, "codex.sock")
        url = "unix://" + path
        child = server = None
        def close(*_):
            raise SystemExit(1)
        signals = (signal.SIGHUP, signal.SIGTERM)
        previous = {sig: signal.signal(sig, close) for sig in signals}
        try:
            server = subprocess.Popen(["codex", "app-server", *overrides, "--listen", url],
                                      stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL,
                                      stderr=subprocess.DEVNULL, start_new_session=True)
            until = time.monotonic() + 12
            while not safe_socket(path):
                if server.poll() is not None or time.monotonic() >= until:
                    raise TimeoutError("Codex socket unavailable")
                time.sleep(.05)
            child = subprocess.Popen(["codex", "--remote", url, *tui])
            yield path, child
        finally:
            for sig, handler in previous.items():
                signal.signal(sig, handler)
            stop(child)
            stop(server)
