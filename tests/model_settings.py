"""Exercise the native model catalog and, on Windows, real per-user credentials."""
from contextlib import contextmanager
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
import json
import os
from pathlib import Path
import tempfile
import threading


@contextmanager
def provider():
    calls = []

    class Model(BaseHTTPRequestHandler):
        def log_message(self, *args):
            pass

        def do_POST(self):
            body = json.loads(self.rfile.read(int(self.headers["Content-Length"])))
            calls.append((self.path, self.headers.get("Authorization"), body["model"]))
            self.send_response(200)
            self.send_header("Content-Type", "application/json")
            self.end_headers()
            self.wfile.write(b'{"choices":[{"message":{"content":"ok"}}]}')

    with ThreadingHTTPServer(("127.0.0.1", 0), Model) as server:
        thread = threading.Thread(target=server.serve_forever, daemon=True)
        thread.start()
        try:
            yield f"http://127.0.0.1:{server.server_port}/v1", calls
        finally:
            server.shutdown()
            thread.join()


def check_models(exe, launch, request):
    windows = os.name == "nt"
    original, rotated = "fixture-model-key-1", "fixture-model-key-2"

    def public(data):
        assert original.encode() not in data and rotated.encode() not in data

    def post(route, body, *, reject=False, authorized=True):
        headers = {"Origin": origin}
        if authorized:
            headers["X-MossLab-SSH"] = token
        status, raw = request(origin, "/api/" + route, body, headers)
        public(raw)
        assert (400 <= status < 500 if reject else status in (200, 201)), (route, status)
        return json.loads(raw)

    def settings(action, **fields):
        return post("chat/settings", dict(action=action, **fields))

    def send(model, key):
        before = len(calls)
        auth = {} if windows else {"api_key": key}
        assert post("chat/complete", dict(relay, model=model, **auth))["reply"] == "ok"
        assert calls[before:] == [("/v1/chat/completions", "Bearer " + key, model)]

    with tempfile.TemporaryDirectory() as folder, provider() as (url, calls):
        endpoint = dict(provider="openai", base_url=url)
        service_id = None
        for restart in (False, True):
            proc = launch(exe, folder)
            try:
                origin = proc.stdout.readline().strip().split()[-1]
                token = proc.stdout.readline().strip().split("#terminal=")[1]
                if not restart:
                    post("chat/settings", {"action": "list"}, authorized=False, reject=True)
                    first = post("projects", {"name": "First"})["id"]
                    auth = {"api_key": original} if windows else {"needs_key": True}
                    state = settings("save", project=first, use=True, name="Loopback",
                                     model="one", label="对话", **endpoint, **auth)
                    service_id = state["services"][0]["id"]
                    one = state["models"][0]["id"]
                    assert state["selected"] == one
                    state = settings("save", model="two", service_id=service_id)
                    two, = (m["id"] for m in state["models"] if m["model"] == "two")
                    assert len(state["services"]) == 1
                    settings("default", id=two)
                    second = post("projects", {"name": "Second"})["id"]
                    relay = dict(endpoint, service_id=service_id, model="one",
                                 messages=[{"role": "user", "content": "hello"}])
                    send("one", original)
                    continue

                state = settings("list", project=first)
                assert state["persistent"] is windows and state["services"][0]["has_key"] is windows
                assert state["selected"] == one and state["default_id"] == two
                assert settings("list", project=second)["selected"] == two
                ready = relay if windows else dict(relay, api_key=original)
                post("chat/complete", ready, authorized=False, reject=True)
                post("chat/complete", dict(ready, base_url=url + "/other"), reject=True)
                post("chat/complete", dict(ready, provider="ollama"), reject=True)
                if not windows:
                    post("chat/complete", relay, reject=True)
                assert len(calls) == 1
                send("two", original)
                if windows:
                    settings("key", service_id=service_id, api_key=rotated)
                send("one", rotated)
                send("two", rotated)
                public((Path(folder) / "workspace.sqlite3").read_bytes())
                state = settings("forget", service_id=service_id)
                assert state["services"][0]["needs_key"] and not state["services"][0]["has_key"]
                post("chat/complete", relay, reject=True)
                assert len(calls) == 4
                assert settings("select", project=first, id=two)["selected"] == two
                state = settings("delete", project=first, id=two)
                assert state["selected"] is None and state["default_id"] is None
                assert settings("list", project=second)["selected"] is None
                assert not settings("delete", id=one)["services"]
                service_id = None
            except Exception:
                if windows and service_id is not None and proc.poll() is None:
                    settings("forget", service_id=service_id)
                raise
            finally:
                proc.terminate()
                proc.wait(timeout=10)
                proc.stdout.close()
        for path in Path(folder).rglob("*"):
            if path.is_file():
                public(path.read_bytes())
    print("PASS model selection, defaults, restart, endpoint isolation and key lifecycle")


if __name__ == "__main__":
    from native_smoke import EXE, launch, request
    check_models(EXE, launch, request)
