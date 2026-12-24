"""Offline wire checks for the Python compatibility chat relay."""
import http.client
import importlib.util
import io
import json
from pathlib import Path
import unittest
from unittest.mock import patch


spec = importlib.util.spec_from_file_location("chat", Path(__file__).resolve().parents[1] / "mosslab/chat.py")
chat = importlib.util.module_from_spec(spec)
spec.loader.exec_module(chat)
DONE = b"data: [DONE]\r\n\r\n"


def sse(text):
    data = json.dumps({"choices": [{"delta": {"content": text}}]}, ensure_ascii=False)
    return ("data: " + data + "\r\n\r\n").encode()


class ChatStreamTests(unittest.TestCase):
    def request(self, body, provider="openai", mime="text/event-stream", stream=True, chunk=65536):
        class Fragments(io.BytesIO):
            def read1(self, n):
                return super().read1(min(n, chunk))

        self.output = []
        request = dict(provider=provider, model="fixture", base_url="http://localhost:1122", api_key="fixture-key",
                       messages=[{"role": "user", "content": "hello"}], stream=stream)
        headers = f"HTTP/1.0 200 OK\r\nContent-Type: {mime}\r\nContent-Length: {len(body)}\r\n\r\n"
        with patch("http.client.HTTPConnection") as connection:
            client = connection.return_value
            client.sock.makefile.return_value = Fragments(headers.encode() + body)
            response = http.client.HTTPResponse(client.sock)
            response.begin()
            client.getresponse.return_value = response
            result = chat.handle("/api/chat/complete", request, lambda obj, name, *_: obj[name],
                                 (lambda: self.output.append) if stream else None)
            self.assertEqual(client.request.call_count, 1)
            self.assertEqual(json.loads(client.request.call_args.args[2])["stream"], stream)
            return self.output if stream else result

    def test_fragmented_utf8_and_markers(self):
        wire = b": heartbeat\n\n" + sse("样本") + sse("🌱") + b'data: {"choices":[{"finish_reason":"stop"}]}\n\n'
        self.assertEqual(self.request(wire + DONE, chunk=1), ["样本", "🌱"])
        local = b'{"message":{"content":"abc"},"done":false}\n'
        self.assertEqual(self.request(local + b'{"done":true}', "ollama", "application/x-ndjson"), ["abc"])
        for body, provider in ((wire, "openai"), (local, "ollama"), (wire + b"event: error\n" + DONE, "openai"),
                               (wire + b'data: {"choices":[{"finish_reason":"length"}]}\n\n' + DONE, "openai")):
            with self.subTest(body=body), self.assertRaises(chat.ModelError):
                self.request(body, provider)

    def test_ordinary_json_and_legacy(self):
        wire = b'{\n "choices":[{"message":{"content":"abc"}}]\n}'
        self.assertEqual(self.request(wire, mime="application/json"), ["abc"])
        self.assertEqual(self.request(wire, stream=False), {"reply": "abc"})
        self.assertEqual(self.request(b'{"message":{"content":"xyz"}}', "ollama", "application/json"), ["xyz"])

    def test_key_and_error_sanitization(self):
        with self.assertRaises(chat.ModelError):
            self.request(sse("ok fixt") + sse("ure-") + sse("key") + DONE)
        self.assertEqual(self.output, ["ok "])
        with self.assertRaises(chat.ModelError) as err:
            self.request(b'data: {"error":"private prompt"}\n\n' + DONE)
        self.assertNotIn("private", str(err.exception))

    def test_reply_and_frame_limits(self):
        self.assertEqual(self.request(sse("🌱"*100000) + DONE), ["🌱"*100000])
        for body in (sse("x"*100000) + sse("a") + DONE, sse("  ") + DONE, b":"*(chat.BODY_LIMIT + 1) + DONE):
            with self.assertRaises(chat.ModelError):
                self.request(body)


if __name__ == "__main__":
    unittest.main()
