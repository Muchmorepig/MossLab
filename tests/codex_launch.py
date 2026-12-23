"""Exercise the SSH PTY bootstrap on Linux with a disposable Codex executable."""
import base64
import json
import os
from pathlib import Path
import re
import select
import struct
import subprocess
import sys
import tempfile

PTY = (Path(__file__).resolve().parents[1] / "mosslab/remote_pty.py").read_bytes()
CODEX = r'''#!/usr/bin/python3 -I
import json, os, sys, time
from pathlib import Path

args = sys.argv[1:]
with Path("argv.jsonl").open("a") as log:
    print(json.dumps(args), file=log)
if args == ["--help"]:
    assert not os.isatty(0)
    version = os.environ["CLI"]
    if version == "slow":
        time.sleep(30)
    print("      --no-daemon-test")
    if version != "old":
        print("      --no-daemon")
    sys.exit(int(version == "broken"))
if os.environ["CLI"] == "images":
    print("ready", flush=True)
    print("input:" + input(), flush=True)
    sys.exit(0)
print("\033]9;approval-requested\007", end="")
'''


def launch(project, mode, version, exercise=None):
    # Only the interactive shell sees the fake CLI. Run the exact command used by Rust.
    env = dict(HOME=str(project.parent), SHELL="/bin/bash", PATH="/usr/bin:/bin",
               CLI=version, MODE=mode, LANG="C.UTF-8")
    config = dict(mode=mode, root=str(project), rows=30, cols=100)
    cmd = [sys.executable, "-I", "-u", "-c", f"import sys;exec(sys.stdin.buffer.read({len(PTY)}))"]
    with subprocess.Popen(cmd, env=env, stdin=subprocess.PIPE, stdout=subprocess.PIPE, bufsize=0) as p:
        try:
            p.stdin.write(PTY + json.dumps(config).encode() + b"\n")

            def read(size):
                data = b""
                while len(data) < size:
                    assert select.select([p.stdout], [], [], 8)[0], "Startup did not finish"
                    chunk = p.stdout.read(size - len(data))
                    assert chunk, "Unexpected end of PTY stream"
                    data += chunk
                return data

            assert read(7) == b"MLPTY2\n"
            if exercise:
                exercise(p, read)
                if p.stdin.closed:
                    assert p.wait(timeout=5) == 0
                    return
            output = b""
            while True:
                size = int.from_bytes(read(4), "big")
                if not size:
                    break
                output += read(size)
            p.stdin.close()
            assert p.wait(timeout=5) == 0, output
            return output
        finally:
            if p.poll() is None:
                p.kill()


def check_images(project):
    import resource

    hidden = project / ".mosslab"
    images = hidden / "images"
    saved = {}
    control = 1 << 31
    png = b"\x89PNG\r\n\x1a\n" + bytes(range(256)) * 100

    def check_saved():
        assert (images / ".gitignore").read_bytes() == b"*\n"
        assert {p: p.read_bytes() for p in images.iterdir() if p.name != ".gitignore"} == saved

    def exercise(process, read):
        def length():
            return int.from_bytes(read(4), "big")

        def send_frame(image):
            payload = json.dumps({"image": image}).encode()
            process.stdin.write((control | len(payload)).to_bytes(4, "big") + payload)

        def send(number, raw, fmt="png", offset=0, **overrides):
            image = dict(id=number, format=fmt, size=len(raw), offset=offset,
                         data=base64.b64encode(raw[offset:offset + 24576]).decode())
            send_frame({**image, **overrides})

        def reply():
            size = length()
            assert control < size <= control + 65536
            return json.loads(read(size - control))["image"]

        def received(number, data, fmt):
            result = reply()
            assert result["id"] == number and re.fullmatch(
                r"\.mosslab/images/[0-9]{8}-[0-9]{6}-[a-f0-9]{16}\." + fmt, result["path"])
            path = project / result["path"]
            assert path not in saved and path.read_bytes() == data
            assert hidden.stat().st_mode & 0o777 == 0o700
            assert images.stat().st_mode & 0o777 == 0o700
            assert path.stat().st_mode & 0o777 == 0o600
            saved[path] = data

        ready = b""
        while not ready.endswith(b"\n"):
            size = length()
            assert 0 < size <= 32768
            ready += read(size)
        assert ready == b"ready\r\n"
        if mode == "shell":
            send(1, png[:16])
            assert reply() == {"id": 1, "error": True}
            assert not hidden.exists()
        else:
            if mode == "codex":
                send(7, b"invalid")
                assert reply() == {"id": 7, "error": True}
                assert not hidden.exists()
                # Neither directory component may redirect a write outside the project.
                outside = project.parent / "outside"
                outside.mkdir(mode=0o700)
                for link in (hidden, images):
                    link.parent.mkdir(mode=0o700, exist_ok=True)
                    link.symlink_to(outside, target_is_directory=True)
                    send(8, png[:16])
                    assert reply() == {"id": 8, "error": True}
                    assert not list(outside.iterdir())
                    link.unlink()
                hidden.rmdir()
            send(1, png)
            send(1, png, offset=24576)
            received(1, png, "png")
            if mode == "resume":
                # A disconnect partway through the next upload preserves completed files.
                send(2, png)
                process.stdin.close()
                return
            send(2, png)
            send_frame({"id": 2, "cancel": True})
            send(2, png, offset=24576)
            assert reply() == {"id": 2, "error": True}
            send(3, png)
            send(3, png, offset=24575)
            assert reply() == {"id": 3, "error": True}
            for bad in ({"fmt": "jpg"}, {"size": 10 * 1024 * 1024 + 1},
                        {"size": len(png), "data": base64.b64encode(png).decode()},
                        {"size": 3}, {"data": "!"}, {"fmt": "../path"}):
                send(4, png[:16], **bad)
                assert reply() == {"id": 4, "error": True}
            # Fail the actual disk write without changing the test runner's limits.
            limits = resource.prlimit(process.pid, resource.RLIMIT_FSIZE)
            resource.prlimit(process.pid, resource.RLIMIT_FSIZE, (1, limits[1]))
            send(5, png[:16])
            assert reply() == {"id": 5, "error": True}
            resource.prlimit(process.pid, resource.RLIMIT_FSIZE, limits)
            check_saved()
            for fmt, data in [("jpg", b"\xff\xd8\xffjpeg"), ("webp", b"RIFF1234WEBP")]:
                send(6, data, fmt)
                received(6, data, fmt)
        # Only an explicit keystroke frame reaches the foreground program.
        process.stdin.write(struct.pack(">IHHI", 0, 30, 100, 6) + b"probe\r")

    for mode in ("shell", "codex", "resume"):
        output = launch(project, mode, "images", exercise)
        if mode != "resume":
            assert output == b"probe\r\ninput:probe\r\n", output
        if mode != "shell":
            check_saved()
    print("PASS PTY project image persistence, private files, symlink rejection, limits and cancellation")


def check_launch():
    with tempfile.TemporaryDirectory() as directory:
        home = Path(directory)
        project = home / "课题's $(touch injected)"
        project.mkdir()
        program = home / "codex"
        program.write_text(CODEX)
        program.chmod(0o700)
        (home / ".bashrc").write_text('export PATH="$HOME:$PATH"\n'
                                     'if [[ $CLI == images && $MODE == shell ]]; then exec codex; fi\n'
                                     'if [[ $MODE == shell ]]; then echo shell-ready; exit 0; fi\n')
        log = project / "argv.jsonl"
        assert b"shell-ready" in launch(project, "shell", "new")
        assert not log.exists()
        for mode, version in [("codex", "new"), ("resume", "new"), ("codex", "old"),
                              ("resume", "old"), ("codex", "broken"), ("codex", "slow")]:
            output = launch(project, mode, version)
            assert output == b"\x1b]9;approval-requested\x07", output
            args = ["--no-daemon"] if version == "new" else []
            args += ["--no-alt-screen", "-c", 'tui.notifications=["approval-requested"]',
                     "-c", 'tui.notification_method="osc9"', "-c", 'tui.notification_condition="always"',
                     "-C", str(project)]
            if mode == "resume":
                args.append("resume")
            assert [json.loads(s) for s in log.read_text().splitlines()] == [["--help"], args]
            assert not (project / "injected").exists()
            log.unlink()
        check_images(project)
    print("PASS PTY Codex and resume, embedded mode detection, approval flags, fallback and plain shell")


if __name__ == "__main__":
    check_launch()
