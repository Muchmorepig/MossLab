"""Exercise the exact wire client offline, including a real AF_UNIX pair when permitted."""
import base64
import errno
import hashlib
import importlib.util
import json
from pathlib import Path
import socket
import struct
import tempfile
import threading
import unittest
from unittest.mock import patch


spec = importlib.util.spec_from_file_location("codex_socket", Path(__file__).resolve().parents[1] /
                                              "mosslab" / "codex_socket.py")
client = importlib.util.module_from_spec(spec)
spec.loader.exec_module(client)
PATH = Path("/tmp/mosslab-fixture/socket")


def upgrade(request):
    assert request.startswith(b"GET /rpc HTTP/1.1\r\nHost: localhost\r\n")
    key = request.split(b"Sec-WebSocket-Key: ")[1].split(b"\r\n")[0]
    assert len(base64.b64decode(key)) == 16
    proof = hashlib.sha1(key + b"258EAFA5-E914-47DA-95CA-C5AB0DC85B11").digest()
    return (b"HTTP/1.1 101 Switching Protocols\r\nConnection: keep-alive, Upgrade\r\nUpgrade: websocket\r\n"
            b"Sec-WebSocket-Accept: " + base64.b64encode(proof) + b"\r\n\r\n")


def frame(data, flags=129):
    size = len(data)
    if size < 126:
        return bytes([flags, size]) + data
    if size < 65536:
        return bytes([flags, 126]) + struct.pack("!H", size) + data
    return bytes([flags, 127]) + struct.pack("!Q", size) + data


def decode(packet):
    assert packet[1] & 128
    length = packet[1] & 127
    n = {126: 2, 127: 8}.get(length, 0)
    if n:
        length = int.from_bytes(packet[2:2+n], "big")
    mask = packet[n+2:n+6]
    body = bytes(b ^ mask[i%4] for i,b in enumerate(packet[n+6:]))
    assert len(body) == length
    return packet[0], body


INIT = frame(b'{"id":1,"result":{"userAgent":"codex/test"}}')
ANSWER = frame(b'{"id":2,"result":{"data":["thread1"]}}')


class Wire:
    def __init__(self, replies=INIT + ANSWER, *, chunk=65536, bad_header=None):
        self.replies = replies
        self.chunk = chunk
        self.bad_header = bad_header
        self.incoming = bytearray()
        self.sent = []
        self.closed = False
        self.timeouts = []

    def connect(self, path):
        assert path == str(PATH)

    def settimeout(self, seconds):
        self.timeouts.append(seconds)
        assert 0 < seconds <= 6.0

    def sendall(self, request):
        if request.startswith(b"GET "):
            self.incoming.extend(self.bad_header or upgrade(request))
            self.incoming.extend(self.replies)
        else:
            self.sent.append(decode(request))

    def recv(self, size):
        n = min(size, self.chunk)
        result = bytes(self.incoming[:n])
        del self.incoming[:n]
        return result

    def close(self):
        self.closed = True


class CodexSocketTests(unittest.TestCase):
    def run_wire(self, wire):
        self.addCleanup(lambda: self.assertTrue(wire.closed))
        with patch.object(socket, "socket", return_value=wire) as factory:
            with client.CodexSocket(PATH) as api:
                factory.assert_called_once_with(socket.AF_UNIX, socket.SOCK_STREAM)
                return api.call("thread/loaded/list", {})

    def test_upgrade_mask_initialization_fragmentation_and_interleaved_requests(self):
        data = '{"id":2,"result":{"data":["目录"]}}'.encode()
        parts = [INIT, frame(b'{"method":"thread/started","params":{}}'),
                 frame(b'{"id":2,"method":"item/commandExecution/requestApproval","params":{}}'),
                 frame(data[:-6], 1), frame(b"health", 137), frame(b"", 138), frame(data[-6:], 128)]
        for chunk in (1, 65536):
            wire = Wire(b"".join(parts), chunk=chunk)
            self.assertEqual(self.run_wire(wire), {"data": ["目录"]})
            self.assertEqual([kind for kind, _ in wire.sent], [129, 129, 129, 138, 136])
            init, ready, call = [json.loads(payload) for _, payload in wire.sent[:3]]
            self.assertEqual(init["method"], "initialize")
            self.assertEqual(init["id"], 1)
            self.assertTrue(init["params"]["capabilities"]["experimentalApi"])
            self.assertTrue(init["params"]["clientInfo"]["name"])
            self.assertEqual(ready["method"], "initialized")
            self.assertNotIn("id", ready)
            self.assertEqual(call, {"id": 2, "method": "thread/loaded/list", "params": {}})
            self.assertEqual(wire.sent[3][1], b"health")

    def test_extended_lengths_round_trip(self):
        for n in (150, 66000):
            data = "x" * n
            wire = Wire(INIT + frame(json.dumps({"id":2, "result":{"value":data}}).encode()))
            with patch.object(socket, "socket", return_value=wire):
                with client.CodexSocket(PATH) as api:
                    self.assertEqual(api.call("thread/read", {"value": data}), {"value": data})
            self.assertEqual(json.loads(wire.sent[2][1])["params"]["value"], data)

    def test_no_tcp_redirect_or_invalid_upgrade(self):
        with patch.object(socket, "socket") as factory:
            for path in ("relative", "ws://localhost/rpc", "unix:///path", "\0abc", "/tmp/ab\0cd", None):
                with self.assertRaises(ValueError):
                    client.CodexSocket(path)
            factory.assert_not_called()
        for header in (b"HTTP/1.1 302 Found\r\nLocation: https://example.invalid\r\n\r\n",
                       b"HTTP/1.1 101 X\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: no\r\n\r\n",
                       b"x"*9000):
            wire = Wire(bad_header=header)
            with self.assertRaises(ValueError):
                self.run_wire(wire)
            self.assertFalse(wire.sent)

    def test_overflow_eof_control_frames_and_invalid_responses(self):
        for reply in (b"", b"\x88\x00", b"\x81\x7f" + (client._MAX_MESSAGE+1).to_bytes(8, "big"),
                      frame(b"pong", 138)*256, frame(b"x", 9), frame(b"{}", 130),
                      b"\x81\x80" + b"xxxx", frame(b"{}", 193), frame(b"{}", 128),
                      b"\x81\x7e\x00\x01x", frame(b'{"id":2,"result":{"x":NaN}}'),
                      frame(b"\xff"), frame(b"{}"), frame(b'{"id":3,"result":{}}'),
                      frame(b'{"id":3,"id":2,"result":{}}'), frame(b'{"id":2,"result":null}'),
                      frame(b'{"id":2,"error":{"code":-123,"message":"private text"}}')):
            with self.assertRaises((ValueError, OSError)) as err:
                self.run_wire(Wire(INIT + reply))
            self.assertNotIn("private text", str(err.exception))

    def test_deadline_does_not_restart_on_arrival(self):
        ticks = iter(range(100))
        wire = Wire(chunk=1)
        with patch.object(client.time, "monotonic", side_effect=lambda: next(ticks)):
            with self.assertRaises(TimeoutError):
                self.run_wire(wire)
        self.assertLess(wire.timeouts[-1], wire.timeouts[0])

    @unittest.skipUnless(hasattr(socket, "AF_UNIX"), "Unix sockets unavailable")
    def test_local_unix_socket(self):
        # An isolated control socket, no account, CLI or network needed.
        with tempfile.TemporaryDirectory() as tmp:
            path = str(Path(tmp) / "app.sock")
            try:
                server = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
            except OSError as exc:
                if exc.errno in (errno.EPERM, errno.EACCES):
                    self.skipTest("Unix sockets unavailable in this environment")
                raise
            with server:
                server.settimeout(4)
                server.bind(path)
                server.listen(1)
                received = []
                def peer():
                    stream, _ = server.accept()
                    with stream:
                        stream.settimeout(4)
                        f = stream.makefile("rb")
                        with f:
                            request = b""
                            while not request.endswith(b"\r\n\r\n"):
                                line = f.readline(2048)
                                if not line or len(request) > 8192:
                                    return
                                request += line
                            stream.sendall(upgrade(request))
                            for response in (INIT, None, ANSWER):
                                head = f.read(2)
                                size = head[1] & 127
                                extra = f.read({126: 2, 127: 8}.get(size, 0))
                                size = int.from_bytes(extra, "big") if extra else size
                                kind, body = decode(head + extra + f.read(4 + size))
                                received.append((kind, json.loads(body)["method"]))
                                if response:
                                    stream.sendall(response)
                            f.read(8)  # close frame
                thread = threading.Thread(target=peer, daemon=True)
                thread.start()
                try:
                    with client.CodexSocket(path) as api:
                        self.assertEqual(api.call("thread/loaded/list", {}), {"data": ["thread1"]})
                finally:
                    thread.join(5)
                self.assertFalse(thread.is_alive())
                self.assertEqual(received, [(129, "initialize"), (129, "initialized"),
                                            (129, "thread/loaded/list")])


if __name__ == "__main__":
    unittest.main()
