"""Exercise real MLPTY2 framing with a fake Codex and optional real tmux on Linux."""
from contextlib import contextmanager
import hashlib
import json
import os
from pathlib import Path
import runpy
import select
import shlex
import shutil
import struct
import subprocess
import sys
import tempfile
import time
import unittest
from unittest.mock import patch

PTY = (Path(__file__).resolve().parents[1] / "mosslab/remote_pty.py").read_bytes()
TMUX = shutil.which("tmux")
SLOT = "0123456789abcdef"
CONTROL = 1 << 31

CODEX = r'''#!/usr/bin/python3 -I
import json, os, sys
if sys.argv[1:] == ["--help"]:
    print("  --no-daemon")
    sys.exit()
if os.environ.get("CAPTURE_APPROVAL_ENV"):
    names = ("TMUX", "TMUX_PANE", "TMUX_TMPDIR", "MOSSLAB_PROJECT_ROOT",
             "MOSSLAB_SLOT", "MOSSLAB_LANE", "MOSSLAB_WECHAT", "MOSSLAB_TMUX")
    with open("approval-" + os.environ["MOSSLAB_LANE"] + ".json", "w") as f:
        json.dump({name: os.environ[name] for name in names}, f)
with open("started.jsonl", "a") as f:
    print(json.dumps([sys.argv[1:], os.getcwd(), os.environ["MOSSLAB_PROJECT_ROOT"],
                      os.environ.get("MOSSLAB_SLOT"), os.getpid()]), file=f)
print("codex-ready lane=" + os.environ["MOSSLAB_LANE"], flush=True)
for line in sys.stdin:
    if line.strip() == "quit":
        break
    if line.strip() == "history":
        for row in range(600):
            print("\x1b[32mhistory-%04d-%s\x1b[0m" % (row, "x" * 75))
    print("reply-" + line.strip(), flush=True)
'''

# Capture the exact argv. Run the pane's command as separate arguments, like tmux.
FAKE_TMUX = r'''#!/usr/bin/python3 -I
import json, os, sys
assert "TMUX" not in os.environ and "TMUX_PANE" not in os.environ
assert os.environ["PWD"] == os.getcwd()
with open("tmux.jsonl", "a") as f:
    print(json.dumps(sys.argv[1:]), file=f)
open("tmux-client-%d.log" % os.getpid(), "a").close()
if "capture-pane" in sys.argv:
    if os.environ.get("SLOW_CAPTURE"):
        import time
        time.sleep(30)
    if "CAPTURE_FIXTURE" in os.environ:
        with open(os.environ["CAPTURE_FIXTURE"], "rb") as f:
            sys.stdout.buffer.write(f.read())
        sys.exit()
    print(('完整行' + '"' * 90 + '\n') * 13000 + 'last-row\x07')
    sys.exit()
if "attach-session" in sys.argv:
    sys.exit(10)  # No server is held open by this mock.
assert sys.argv[sys.argv.index("-c") + 1] == "#{MOSSLAB_PROJECT_ROOT}"
os.chdir(os.environ["MOSSLAB_PROJECT_ROOT"])
os.environ["PWD"] = os.getcwd()
argv = sys.argv[sys.argv.index("--") + 1:sys.argv.index(";")]
os.execv(argv[0], argv)
'''


class Terminal:
    def __init__(self, process):
        self.process = process
        self.output = b""

    def read(self, size):
        data = bytearray()
        while len(data) < size:
            stream = self.process.stdout
            assert select.select([stream], [], [], 8)[0], self.output
            chunk = stream.read(size - len(data))
            assert chunk, self.output
            data += chunk
        return bytes(data)

    def until(self, marker=None):
        deadline = time.monotonic() + 10
        while marker is None or marker not in self.output:
            assert time.monotonic() < deadline, self.output[-1000:]
            length, = struct.unpack(">I", self.read(4))
            if not length:
                assert marker is None, self.output
                self.process.stdin.close()
                return self.process.wait(timeout=5)
            self.output += self.read(length)

    def send(self, text):
        self.process.stdin.write(struct.pack(">I", len(text)) + text)

    def request_history(self, number):
        payload = json.dumps({"scrollback": {"id": number}}).encode()
        self.process.stdin.write(struct.pack(">I", CONTROL | len(payload)) + payload)

    def read_history(self, number):
        while True:
            size, = struct.unpack(">I", self.read(4))
            if size & CONTROL:
                assert CONTROL < size <= CONTROL + 2 * 1024**2 + 128
                value = json.loads(self.read(size - CONTROL))
                assert list(value) == ["scrollback"] and value["scrollback"]["id"] == number
                return value["scrollback"]
            assert 0 < size <= 32768
            self.output += self.read(size)


@unittest.skipUnless(sys.platform.startswith("linux"), "Linux SSH PTY")
class PersistentPTY(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.base = Path(tmp.name)
        self.home = self.base / "home ' $(touch injected)"
        self.project = self.base / "项目 ' $(touch injected) #{session_name}"
        self.project.mkdir()
        self.logs = self.project / ".mosslab/tmux"
        self.home.mkdir()
        self.bin = self.base / "bin"
        self.bin.mkdir()
        self.env = dict(HOME=str(self.home), PATH=str(self.bin), LANG="C.UTF-8",
                        SHELL="/bin/bash", TMUX_TMPDIR=tmp.name, TMUX="old", TMUX_PANE="%99")
        (self.home / ".bashrc").write_text('export PATH="$HOME:/usr/bin:/bin"\n'
                                            'if [[ $MODE == shell ]]; then echo plain-shell; exit; fi\n')
        (self.home / "codex").write_text(CODEX)
        (self.home / "codex").chmod(0o700)

    @contextmanager
    def launch(self, mode="codex", slot=SLOT, persistent=True, wechat=False, root=None, **options):
        config = dict(root=str(root or self.project), rows=32, cols=120, mode=mode,
                      persistent=persistent, slot=slot, wechat=wechat, **options)
        cmd = [sys.executable, "-I", "-u", "-c", f"import sys;exec(sys.stdin.buffer.read({len(PTY)}))"]
        with subprocess.Popen(cmd, env=dict(self.env, MODE=mode), bufsize=0,
                              stdin=subprocess.PIPE, stdout=subprocess.PIPE) as p:
            try:
                p.stdin.write(PTY + json.dumps(config).encode() + b"\n")
                terminal = Terminal(p)
                self.assertEqual(terminal.read(7), b"MLPTY2\n")
                yield terminal
                if not p.stdin.closed:
                    p.stdin.close()  # simulate a dropped SSH channel
                    self.assertEqual(p.wait(timeout=5), 0)
            finally:
                if p.poll() is None:
                    p.kill()

    def fake_tmux(self):
        (self.bin / "tmux").write_text(FAKE_TMUX)
        (self.bin / "tmux").chmod(0o700)

    def records(self, file="started.jsonl", root=None):
        return [json.loads(line) for line in ((root or self.project) / file).read_text().splitlines()]

    def test_missing_tmux_and_invalid_slot_fail_closed_but_shell_is_unchanged(self):
        with self.launch() as t:
            self.assertNotEqual(t.until(), 0)
            self.assertIn(b"tmux", t.output)
        for slot in (None, 7, "a" * 15, "b" * 33, "A" * 16, "a" * 16 + "\n", "０" * 16):
            with self.launch(slot=slot, wechat=True) as t:
                self.assertNotEqual(t.until(), 0)
                self.assertIn(b"slot", t.output)
        with self.launch(mode="shell", wechat=True, slot="invalid") as t:
            self.assertEqual(t.until(), 0)
            self.assertIn(b"plain-shell", t.output)
        self.assertFalse((self.project / "started.jsonl").exists())
        self.assertFalse(self.logs.exists())

    def test_unsafe_tmux_log_directory(self):
        self.fake_tmux()
        outside = self.base / "outside"
        outside.mkdir(mode=0o700)
        for path in (self.logs.parent, self.logs):
            path.parent.mkdir(mode=0o700, exist_ok=True)
            path.symlink_to(outside)
            with self.launch() as t:
                self.assertNotEqual(t.until(), 0)
                self.assertIn(b".mosslab/tmux", t.output)
            path.unlink()
        self.assertFalse(list(outside.iterdir()))
        self.logs.mkdir()
        self.logs.chmod(0o755)
        with self.launch() as t:
            self.assertNotEqual(t.until(), 0)
            self.assertIn(b"0700", t.output)
        self.assertFalse((self.project / "started.jsonl").exists())

    def test_slot_root_binding_and_hook_quoting(self):
        self.fake_tmux()
        other = self.base / "other"
        other.mkdir()
        legacy = self.project / "tmux-server-1.log"
        legacy.write_text("existing log")
        for params in ({}, dict(wechat=True, mode="resume"), dict(slot="a" * 32),
                       dict(root=other), dict(persistent=False, wechat=True)):
            with self.launch(**params) as t:
                t.until(b"codex-ready")
                t.send(b"quit\r")
                self.assertEqual(t.until(), 0)
        self.assertEqual(list(self.project.glob("tmux-*.log")), [legacy])
        self.assertEqual(legacy.read_text(), "existing log")
        self.assertEqual(self.logs.stat().st_mode & 0o777, 0o700)
        self.assertEqual((self.logs / ".gitignore").read_text(), "*\n")
        self.assertEqual(len(list(self.logs.glob("tmux-client-*.log"))), 3)
        for log in self.logs.glob("tmux-client-*.log"):
            self.assertEqual(log.stat().st_mode & 0o777, 0o600)
        self.assertEqual((self.project / "started.jsonl").stat().st_mode & 0o777,
                         legacy.stat().st_mode & 0o777)
        one, two, three = self.records(".mosslab/tmux/tmux.jsonl")
        four, = self.records(".mosslab/tmux/tmux.jsonl", other)
        for argv in (one, two, three, four):
            self.assertRegex(argv[1], r"^mosslab-[a-f0-9]{24}$")
            self.assertEqual(argv[:11], ["-L", argv[1], "-f", "/dev/null", "new-session",
                                        "-A", "-s", argv[1], "-c", "#{MOSSLAB_PROJECT_ROOT}", "--"])
        self.assertEqual(one[1], two[1])
        self.assertEqual(len({one[1], three[1], four[1]}), 3)
        plain, resume, _, transient = self.records()
        self.assertFalse(any(item.startswith("hooks.") for item in plain[0]))
        self.assertIn('tui.notification_method="bel"', plain[0])
        self.assertIn('tui.notification_method="osc9"', transient[0])
        self.assertEqual(resume[0][-1], "resume")
        for args, cwd, root, slot, _ in (resume, transient):
            self.assertEqual([cwd, root, slot], [str(self.project), str(self.project), SLOT])
            self.assertEqual(args[args.index("-C") + 1], str(self.project))
            self.assertEqual(args[:2], ["--no-daemon", "--no-alt-screen"])
            override, = [item for item in args if item.startswith("hooks.")]
            prefix = 'hooks.PermissionRequest=[{matcher="^(Bash|apply_patch)$",hooks=[{type="command",command='
            suffix = ',timeout=330}]}]'
            self.assertTrue(override.startswith(prefix) and override.endswith(suffix))
            command = json.loads(override[len(prefix):-len(suffix)])
            script = self.home / ".local/share/mosslab-mobile/approval.py"
            self.assertEqual(shlex.split(command), ["python3", "-I", str(script), "hook"])
        self.assertFalse(any(self.base.rglob("injected")))

    def test_legacy_lane_identity_explicit_launch_and_wechat_target(self):
        self.fake_tmux()
        relay = self.home / ".local/share/mosslab-mobile/wechat_tasks.py"
        relay.parent.mkdir(parents=True)
        relay.write_text("import os, sys\n"
                         "with open('relay-lanes', 'a') as f: print(os.environ['MOSSLAB_LANE'], file=f)\n"
                         "os.execvp('codex', ['codex', *sys.argv[1:]])\n")
        thread = "0193b02a-1111-7777-8888-aabbccddeeff"
        for params in ({}, dict(lane=0, wechat=True),
                       dict(lane=1, intent="new", wechat=True, mode="resume", thread=thread),
                       dict(lane=1, intent="new", wechat=True, mode="fork", thread=thread)):
            with self.launch(**params) as t:
                t.until(("codex-ready lane=" + str(params.get("lane", 0))).encode())
                t.send(b"quit\r")
                self.assertEqual(t.until(), 0)
        with self.launch(lane=1, intent="attach") as t:
            self.assertEqual(t.until(), 10)
        with self.launch(lane=1, intent="attach", wechat=True) as t:
            self.assertEqual(t.until(), 10)
        self.assertEqual((self.project / "relay-lanes").read_text().splitlines(), ["0"])
        key = os.fsencode(self.project.resolve()) + b"\0" + SLOT.encode("ascii")
        primary = "mosslab-" + hashlib.sha256(key).hexdigest()[:24]
        extra = "mosslab-" + hashlib.sha256(key + b"\0" + b"1").hexdigest()[:24]
        legacy, zero, resume, fork, attach, checked = self.records(".mosslab/tmux/tmux.jsonl")
        self.assertEqual([legacy[1], zero[1], resume[1], fork[1]], [primary, primary, extra, extra])
        for args in (resume, fork):
            self.assertEqual(args[:8], ["-L", extra, "-f", "/dev/null", "new-session", "-s", extra, "-c"])
        self.assertEqual(attach, ["-L", extra, "-f", "/dev/null", "attach-session", "-t", "=" + extra])
        self.assertEqual(checked[:-5], attach)
        self.assertEqual(checked[-5:], zero[-5:])
        self.assertEqual(checked[-5:-1], [";", "if-shell", "-F", "#{!=:#{MOSSLAB_WECHAT},1}"])
        self.assertIn("/exit", checked[-1])
        _, _, first, second = self.records()
        for row, mode in [(first, "resume"), (second, "fork")]:
            self.assertEqual(row[3], SLOT)
            self.assertEqual(row[0][-2:], [mode, thread])
            self.assertTrue(any(s.startswith("hooks.PermissionRequest") for s in row[0]))

    def test_bad_lane_intent_and_thread_do_not_spawn_anything(self):
        self.fake_tmux()
        tid = "0193b02a-1111-7777-8888-aabbccddeeff"
        bad = [dict(lane=i) for i in (-1, 5, None, True, "1", "1; touch injected")]
        bad += [dict(intent="oops"), dict(intent="attach", persistent=False),
                dict(intent="attach", mode="resume"), dict(intent="new", mode="fork"),
                dict(intent="new", thread=tid), dict(mode="resume", thread=tid)]
        bad += [dict(intent="new", mode="resume", thread=i)
                for i in [tid + "\n", tid + "; touch injected", "--last", "", 33]]
        for options in bad:
            with self.subTest(options=options), self.launch(**options) as t:
                self.assertNotEqual(t.until(), 0)
                self.assertIn(b"MossLab:", t.output)
        self.assertFalse(self.logs.exists())
        self.assertFalse((self.project / "started.jsonl").exists())
        self.assertFalse(any(self.base.rglob("injected")))

    def real_tmux(self, verbose=False):
        launcher = self.bin / "tmux"
        launcher.write_text('#!/bin/sh\nexec ' + shlex.quote(TMUX) + (' -vv' if verbose else '') + ' "$@"\n')
        launcher.chmod(0o700)
        # Even on assertion failure, only clean up sockets under this fixture.
        def cleanup():
            for sock in self.base.glob("tmux-*/mosslab-*"):
                subprocess.run([TMUX, "-S", str(sock), "kill-server"], capture_output=True, timeout=5)
        self.addCleanup(cleanup)

    def test_large_utf8_snapshot_private_cwd_and_live_input(self):
        self.fake_tmux()
        with self.launch(lane=3) as t:
            t.until(b"codex-ready")
            t.request_history(999999999999)
            text = t.read_history(999999999999)["text"]
            self.assertTrue(1024**2 - 120 < len(text.encode()) <= 1024**2)
            self.assertTrue(text.startswith("完整行") and text.endswith("last-row\n"))
            t.send(b"still-live\r")
            t.until(b"reply-still-live")
            t.send(b"quit\r")
            self.assertEqual(t.until(), 0)
        start, read = self.records(".mosslab/tmux/tmux.jsonl")
        self.assertEqual(read, ["-L", start[1], "-f", "/dev/null", "capture-pane", "-p", "-e",
                                "-S", "-2000", "-t", "=" + start[1] + ":"])
        self.assertFalse(list(self.project.glob("tmux-*.log")))
        self.assertTrue(all(not f.stat().st_mode & 0o077 for f in self.logs.glob("tmux-*.log")))

    def capture(self, data):
        self.fake_tmux()
        path = self.base / "capture.bin"
        path.write_bytes(data)
        self.env["CAPTURE_FIXTURE"] = str(path)
        with self.launch() as t:
            t.until(b"codex-ready")
            t.request_history(42)
            return t.read_history(42)

    def test_snapshot_styles_are_utf16_ranges_without_terminal_controls(self):
        snapshot = self.capture((
            "a😀\x1b[1;3;4;2;9;38;5;246m标题😀"
            "\x1b[22;23;29;38;2;1;32;255;48;2;1;3;9m"
            "\x1b]8;;https://example.org/\x1b\\链接\x1b]8;;\x07"
            "\x1b[24;91mB\x1b[39m。\n\x1b[?25l\x00"
            "\x1b[1;38:2::255:0:0mX\x1b[m\t"
            "\x9d8;;hidden\x9c\x1bPsecret\x1b\\\x1b]unfinished"
        ).encode())
        self.assertEqual(snapshot, {
            "id": 42, "text": "a😀标题😀链接B。\nX\t",
            "styles": [[3, 7, 31, 246], [7, 9, 4, 256 + 0x0120FF],
                       [9, 10, 0, 9], [12, 13, 1, 256 + 0xFF0000]]
        })

    def test_snapshot_style_offsets_follow_utf8_replacement_and_truncation(self):
        data = b"\x1b[32m" + b"\xff" * 400000 + b"\n" + "😀末尾\x1b[0m\n".encode()
        self.assertEqual(self.capture(data), {
            "id": 42, "text": "😀末尾\n", "styles": [[0, 4, 0, 2]]})

    def test_snapshot_style_overflow_keeps_plain_text_and_frame_budget(self):
        styled = b'\x1b[1m"\x1b[m"'
        too_many = self.capture(styled * 4097)
        self.assertEqual(too_many, {"id": 42, "text": '"' * 8194})
        prefix = b'"' * (1024**2 - len(styled) * 4096)
        too_large = self.capture(prefix + styled * 4096)
        self.assertEqual(too_large, {"id": 42, "text": '"' * (len(prefix) + 8192)})

    def test_slow_snapshot_does_not_block_input_and_rejects_overlap(self):
        self.fake_tmux()
        self.env["SLOW_CAPTURE"] = "1"
        with self.launch() as t:
            t.until(b"codex-ready")
            t.request_history(1)
            t.request_history(2)
            self.assertEqual(t.read_history(2), {"id": 2, "error": True})
            t.send(b"during-capture\r")
            t.until(b"reply-during-capture")
            self.assertEqual(t.read_history(1), {"id": 1, "error": True})
            t.send(b"quit\r")
            self.assertEqual(t.until(), 0)
        self.assertEqual(len(self.records(".mosslab/tmux/tmux.jsonl")), 2)

    def test_shell_and_transient_do_not_launch_capture(self):
        self.fake_tmux()
        (self.home / ".bashrc").write_text('export PATH="$HOME:/usr/bin:/bin"\n'
                                            'if [[ $MODE == shell ]]; then echo plain-shell; fi\n')
        for options, marker in [({"mode": "shell"}, b"plain-shell"),
                                ({"persistent": False}, b"codex-ready")]:
            with self.launch(**options) as t:
                t.until(marker)
                t.request_history(3)
                self.assertEqual(t.read_history(3), {"id": 3, "error": True})
        self.assertFalse(self.logs.exists())

    @unittest.skipUnless(TMUX, "tmux not installed")
    def test_wechat_approval_route_follows_only_its_own_tmux_session(self):
        self.real_tmux()
        self.env["CAPTURE_APPROVAL_ENV"] = "1"
        script = Path(__file__).resolve().parents[1] / "mosslab/approval.py"
        with patch.object(sys, "path", [str(script.parent), *sys.path]):
            route = runpy.run_path(str(script))["session_route"]

        def check(env, expected):
            # Use the environment inherited by the pane, not the SSH client.
            with patch.dict(os.environ, env):
                actual = route(SLOT, str(self.project))
                # Closing the PTY can precede tmux noticing its client has left.
                deadline = time.monotonic() + 3
                while expected == "detached" and actual == "attached" and time.monotonic() < deadline:
                    time.sleep(.03)
                    actual = route(SLOT, str(self.project))
                self.assertEqual(actual, expected)

        with self.launch(wechat=True) as primary:
            primary.until(b"codex-ready lane=0")
            main = json.loads((self.project / "approval-0.json").read_text())
            with self.launch(lane=1, wechat=True) as secondary:
                secondary.until(b"codex-ready lane=1")
                extra = json.loads((self.project / "approval-1.json").read_text())
                check(main, "attached")
                check(extra, "attached")
            check(extra, "detached")
            check(dict(extra, TMUX=""), "detached")
            check(main, "attached")
            # An invalid identity must never borrow the other lane's route.
            check(dict(main, MOSSLAB_LANE="1"), "unknown")
            check(dict(extra, TMUX=main["TMUX"]), "unknown")
            with self.launch(lane=1, intent="attach", wechat=True) as again:
                again.until(b"codex-ready lane=1")
                check(extra, "attached")
                again.send(b"quit\r")
                self.assertEqual(again.until(), 0)
            check(extra, "unknown")
            primary.send(b"quit\r")
            self.assertEqual(primary.until(), 0)

    @unittest.skipUnless(TMUX, "tmux not installed")
    def test_diagnostics_check_each_original_server_without_reattaching(self):
        self.real_tmux()
        script = Path(__file__).resolve().parents[1] / "mosslab/mobile_setup.py"
        inspect = runpy.run_path(str(script))["session_diagnostic"]
        with patch.dict(os.environ, {"TMUX_TMPDIR": str(self.base)}):
            with self.launch() as first, self.launch(lane=1, wechat=True) as second:
                first.until(b"codex-ready")
                second.until(b"codex-ready lane=1")
                message = inspect(str(self.project), SLOT)
                self.assertIn("主会话未带微信启动参数", message)
                self.assertIn("Codex 2已带微信启动参数", message)
                self.assertIn("未检测到", inspect(str(self.project), "f" * 32))
                for terminal in (first, second):
                    terminal.send(b"quit\r")
                    self.assertEqual(terminal.until(), 0)

    @unittest.skipUnless(TMUX, "tmux not installed")
    def test_real_scrollback_after_reattach_is_private_and_read_only(self):
        self.real_tmux(verbose=True)
        with self.launch() as first:
            first.until(b"codex-ready")
            first.send(b"history\r")
            first.until(b"reply-history")
        with self.launch(lane=1, intent="new") as sibling:
            sibling.until(b"codex-ready lane=1")
            sibling.send(b"sibling-only\r")
            sibling.until(b"reply-sibling-only")
            with self.launch(intent="attach") as t:
                t.until(b"reply-history")
                self.assertNotIn(b"history-0000", t.output)
                t.send(b"unsent-draft")
                t.until(b"unsent-draft")
                t.request_history(11)
                snapshot = t.read_history(11)
                text = snapshot["text"]
                self.assertGreater(len(text), 32768)
                self.assertIn("history-0000", text)
                self.assertIn("unsent-draft", text)
                self.assertNotIn("sibling-only", text)
                self.assertNotIn("\x1b", text)
                self.assertTrue(any("history-0000" in text[a:b] and fg == 2
                                    for a, b, _, fg in snapshot["styles"]))
                t.send(b"-kept\r")
                t.until(b"reply-unsent-draft-kept")
                t.send(b"quit\r")
                self.assertEqual(t.until(), 0)
            sibling.send(b"quit\r")
            self.assertEqual(sibling.until(), 0)
        self.assertFalse(list(self.project.glob("tmux-*.log")))

    @unittest.skipUnless(TMUX, "tmux not installed")
    def test_two_real_lanes_attach_only_and_new_only(self):
        self.real_tmux()
        with self.launch(lane=1, intent="attach") as missing:
            self.assertNotEqual(missing.until(), 0)
        self.assertFalse((self.project / "started.jsonl").exists())
        with self.launch() as first:
            first.until(b"codex-ready lane=0")
            with self.launch(lane=1, intent="new") as other:
                other.until(b"codex-ready lane=1")
                with self.launch(lane=1, intent="new") as duplicate:
                    self.assertNotEqual(duplicate.until(), 0)
                other.send(b"second\r")
                other.until(b"reply-second")
            first.send(b"main\r")
            first.until(b"reply-main")
            self.assertNotIn(b"reply-second", first.output)
            with self.launch(lane=1, intent="attach", wechat=True) as again:
                again.until(b"/exit")
                again.until(b"reply-second")
                again.send(b"back\r")
                again.until(b"reply-back")
                self.assertNotIn(b"reply-main", again.output)
                again.send(b"quit\r")
                self.assertEqual(again.until(), 0)
            first.send(b"alive\r")
            first.until(b"reply-alive")
            first.send(b"quit\r")
            self.assertEqual(first.until(), 0)
        primary, extra = self.records()
        self.assertEqual((primary[3], extra[3]), (SLOT, SLOT))
        self.assertNotEqual(primary[4], extra[4])

    @unittest.skipUnless(TMUX, "tmux not installed")
    def test_real_disconnect_and_reattach(self):
        # Force verbose logging in this fixture only.
        self.real_tmux(verbose=True)
        with self.launch() as first:
            first.until(b"codex-ready")
        with self.launch(slot="b" * 16) as sibling:
            sibling.until(b"codex-ready")
            sibling.send(b"quit\r")
            self.assertEqual(sibling.until(), 0)
        with self.launch(mode="resume", wechat=True) as second:
            second.until(b"/exit")
            second.send(b"again\r")
            second.until(b"reply-again")
            second.send(b"quit\r")
            self.assertEqual(second.until(), 0)
        self.assertEqual([entry[3] for entry in self.records()], [SLOT, "b" * 16])
        self.assertFalse(list(self.project.glob("tmux-*.log")))
        for prefix in ("client", "server", "out"):
            self.assertTrue(list(self.logs.glob(f"tmux-{prefix}-*.log")), prefix)
        for log in self.logs.glob("tmux-*.log"):
            self.assertFalse(log.stat().st_mode & 0o077)


if __name__ == "__main__":
    unittest.main()
