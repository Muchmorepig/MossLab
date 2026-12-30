"""Local Unix integration test. No network services, sshd, or real Codex required."""
import base64
import hashlib
import json
import os
from pathlib import Path
import shutil
import socket
import subprocess
import tempfile
from urllib.parse import parse_qs, urlsplit
from urllib.request import Request, urlopen

from native_smoke import EXE, request


def session(base, key, target, mode):
    """Use the release binary's launch-authorized WebSocket and a real PTY."""
    url = urlsplit(base)
    with socket.create_connection((url.hostname, url.port), timeout=12) as sock, sock.makefile("rb") as stream:
        nonce = base64.b64encode(os.urandom(16)).decode()
        sock.sendall((f"GET /api/terminal HTTP/1.1\r\nHost: {url.netloc}\r\nOrigin: {base}\r\n"
                      "Connection: Upgrade\r\nUpgrade: websocket\r\nSec-WebSocket-Version: 13\r\n"
                      f"Sec-WebSocket-Key: {nonce}\r\nSec-WebSocket-Protocol: mosslab.{key}\r\n\r\n").encode())
        assert stream.readline().startswith(b"HTTP/1.1 101 ")
        while stream.readline().strip():
            pass

        def send(data, opcode=1):
            mask = os.urandom(4)
            length = len(data)
            header = bytes([128 | length]) if length < 126 else b"\xfe" + length.to_bytes(2, "big")
            sock.sendall(bytes([128 | opcode]) + header + mask + bytes(b ^ mask[i % 4] for i, b in enumerate(data)))

        send(json.dumps(dict(target, mode=mode, rows=30, cols=100)).encode())
        output = bytearray()
        while True:
            op, size = stream.read(2)
            if size == 126:
                size = int.from_bytes(stream.read(2), "big")
            assert size <= 32768 and op in (129, 130)
            data = stream.read(size)
            if op == 130:
                output.extend(data)
                send(json.dumps({"ack": size}).encode())
            else:
                event = json.loads(data)
                if event.get("ready"):
                    assert "persistent" not in event
                    if mode == "shell" and "script" not in target:
                        send(b"cat report.txt; exit\r", 2)
                else:
                    assert event == {"exit": 0}, (event, output)
                    return output


def check(base, key, folder):
    headers = {"Origin": base, "X-MossLab-SSH": key}

    def api(path, data, status=200):
        code, raw = request(base, "/api/" + path, data, headers)
        assert code == status, (path, code, raw)
        return json.loads(raw) if status == 200 else None

    for route, frame_policy in [("/", "DENY"), ("/mossterm-space.html", "SAMEORIGIN")]:
        with urlopen(base + route, timeout=8) as page:
            assert page.headers["X-Frame-Options"] == frame_policy
            assert (b"/term-child.js" in page.read()) == (route != "/")
    assert request(base, "/api/remote/save-script", {}, {"Origin": base})[0] == 403
    assert request(base, "/api/remote/save-script", {}, {"X-MossLab-SSH": key})[0] == 403
    assert api("mossterm", dict(action="display", layout={"rail": False}))["rail"] is False
    assert api("mossterm", dict(action="display", layout={"top": True}))["rail"] is False
    api("mossterm", dict(action="display", layout={"tools": ["invalid"]}), 400)
    local = dict(action="local", root=str(folder))
    assert request(base, "/api/mossterm", local, {"Origin": base})[0] == 403
    assert request(base, "/api/mossterm", local, {"X-MossLab-SSH": key})[0] == 403
    api("mossterm", dict(action="connect", host="@local", root=str(folder)), 400)
    assert api("mossterm", dict(action="list"))["local_supported"]
    saved = api("mossterm", local)
    rec = saved["target"]
    assert rec["id"] < 0 and rec["local_shell"] and rec["host"] == "@local"
    assert rec["root"] == str(folder.resolve())
    assert json.loads(request(base, "/api/workspace")[1])["projects"] == []
    target = dict(project=rec["id"], host=rec["host"], root=rec["root"])
    page = api("mossterm", dict(target, action="tree", parts=[]))
    assert saved["page"] == page
    keys = {item["name"]: item["key"] for item in page["entries"]}
    assert set(keys) == {"report.txt", "alias.txt"}
    query = dict(target, parts=[keys["report.txt"]])
    assert request(base, "/api/remote/preview", query, headers) == (200, b"LOCAL_MARKER\n")
    ticket = api("remote/prepare", query)["ticket"]
    assert request(base, "/api/remote/download/" + ticket) == (200, b"LOCAL_MARKER\n")
    api("remote/preview", dict(target, parts=[keys["alias.txt"]]), 400)
    api("remote/preview", dict(query, root="/"), 400)
    api("remote/preview", dict(query, project=1), 400)
    assert api("remote/search", dict(target, query="report"))["results"][0]["names"] == ["report.txt"]
    assert api("remote/codex-status", target)["available"] is True
    assert b"LOCAL_MARKER" in session(base, key, target, "shell")
    assert b"MOCK_CODEX" in session(base, key, target, "codex")
    assert b"MOCK_RESUME" in session(base, key, target, "resume")
    script = folder / "run.py"
    script.write_text("print(1)\n", encoding="utf-8")
    parts = [base64.b64encode(script.name.encode()).decode()]
    preview = Request(base + "/api/remote/preview",
                      data=json.dumps(dict(target, parts=parts)).encode(),
                      headers={**headers, "Content-Type": "application/json"})
    with urlopen(preview, timeout=12) as result:
        assert result.read() == script.read_bytes()
        spec = dict(parts=parts, revision=result.headers["X-File-Revision"],
                    fingerprint=result.headers["X-File-Fingerprint"])
    body = dict(target, **spec, text='print("RUN_FROM_SNAPSHOT")\n')
    api("remote/save-script", dict(body, root="/"), 400)
    saved = api("remote/save-script", body)
    api("remote/save-script", dict(body, text="stale"), 400)
    assert script.read_text() == body["text"]
    assert saved["fingerprint"] == "sha256:" + hashlib.sha256(script.read_bytes()).hexdigest()
    run = dict(parts=parts, revision=saved["revision"], fingerprint=saved["fingerprint"])
    assert b"RUN_FROM_SNAPSHOT" in session(base, key, dict(target, script=run), "shell")
    assert not api("mossterm", dict(target, action="forget"))["targets"]
    api("remote/preview", query, 400)
    assert api("mossterm", local)["target"]["id"] != rec["id"]


def fixture(home):
    folder = home / "地钱 'local' & analysis"
    folder.mkdir()
    (folder / "report.txt").write_text("LOCAL_MARKER\n")
    (folder / "alias.txt").symlink_to("report.txt")
    (folder / ".hidden").touch()
    (home / ".zshrc").touch()
    (home / "codex").write_text("""#!/bin/sh
test "$1" != --help || exit 0
test "$PWD" = "$MOSSLAB_PROJECT_ROOT" && test -f report.txt && test -t 0 || exit 1
case "$*" in *resume*) echo MOCK_RESUME;; *) echo MOCK_CODEX;; esac
""")
    (home / "ssh").write_text('#!/bin/sh\ntouch "$HOME/unexpected-ssh"\nexit 1\n')
    for name in ("ssh", "codex"):
        (home / name).chmod(0o700)
    env = dict(os.environ, MOSSLAB_DATA_DIR=str(home / "data"), HOME=str(home), ZDOTDIR=str(home),
               PATH=str(home) + os.pathsep + os.environ["PATH"], SHELL=shutil.which("zsh") or "/bin/bash")
    return folder, env


if __name__ == "__main__":
    with tempfile.TemporaryDirectory() as tmp:
        home = Path(tmp).resolve()
        folder, env = fixture(home)
        with subprocess.Popen([EXE, "--mossterm", "--port", "0"], env=env,
                              stdout=subprocess.PIPE, encoding="utf-8") as proc:
            try:
                base = proc.stdout.readline().strip().split()[-1]
                link = proc.stdout.readline().strip().split()[-1]
                check(base, parse_qs(urlsplit(link).fragment)["terminal"][0], folder)
                assert not (home / "unexpected-ssh").exists()
            finally:
                proc.terminate()
                proc.wait(timeout=10)
    print("PASS local folder, search, preview, download, interactive Shell and Codex without SSH")
