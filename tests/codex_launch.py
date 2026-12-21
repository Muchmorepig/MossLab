"""Exercise the SSH PTY bootstrap on Linux with a disposable Codex executable."""
import json
import os
from pathlib import Path
import select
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
print("\033]9;approval-requested\007", end="")
'''


def launch(project, mode, version):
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


def check_launch():
    with tempfile.TemporaryDirectory() as directory:
        home = Path(directory)
        project = home / "课题's $(touch injected)"
        project.mkdir()
        program = home / "codex"
        program.write_text(CODEX)
        program.chmod(0o700)
        (home / ".bashrc").write_text('export PATH="$HOME:$PATH"\n'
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
    print("PASS PTY Codex and resume, embedded mode detection, approval flags, fallback and plain shell")


if __name__ == "__main__":
    check_launch()
