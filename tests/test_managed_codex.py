"""Exercise the embedded agent as shipped, without a login or real model."""
import json
import os
import subprocess
import sys
from pathlib import Path
import tempfile
import unittest

import test_persistent_pty as pty

SRC = Path(__file__).resolve().parents[1] / "mosslab"
SCRIPT = "\n".join((SRC / name).read_text(encoding="utf8")
                   for name in ("codex_socket.py", "managed_codex.py"))
SLOT = "0123456789abcdef"
PANE = dict(generation="a" * 32, socket="/tmp/mosslab-unit/codex.sock")


class FakeRPC:
    def __init__(self, root):
        self.thread = dict(id="thread", ephemeral=False, threadSource="user", cwd=root,
                           model="test-model", canAcceptDirectInput=True,
                           preview="do not expose the conversation",
                           status=dict(type="active", activeFlags=[]))
        self.turn = dict(id="turn", status="inProgress", items=[])
        self.items = [{"id": "row", "input": [{"type": "text", "text": "foo" * 100}]}]
        self.writes = []
        self.unsupported = False
        self.lost = False
        self.ids = ["thread"]

    def __enter__(self):
        return self

    def __exit__(self, *_):
        pass

    def call(self, method, params):
        if method == "thread/loaded/list":
            return dict(data=self.ids)
        if method == "thread/read":
            return dict(thread=dict(self.thread, id=params["threadId"]))
        if method == "thread/queue/list":
            if self.unsupported:
                raise ValueError("not supported")
            return dict(data=self.items)
        if method == "thread/turns/list":
            assert params["threadId"] == "thread" and params["limit"] == 1
            assert params["itemsView"] in ("full", "notLoaded")
            return dict(data=[self.turn])
        self.writes.append((method, params))
        if self.lost:
            raise TimeoutError("private information")
        if method == "thread/queue/add":
            return dict(queuedSubmission=dict(params, id="new"))
        if method == "turn/steer":
            return dict(turnId="turn")
        if method == "thread/queue/delete":
            return dict(deleted=True)
        if method == "turn/interrupt":
            return {}
        raise AssertionError(method)


class AgentTest(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.root = Path(tmp.name).resolve()
        self.ns = dict(__name__="mosslab_agent")
        exec(SCRIPT, self.ns)
        self.rpc = FakeRPC(str(self.root))
        self.ns["CodexSocket"] = lambda _: self.rpc
        self.discover = self.ns["managed_lane"]
        self.ns["managed_lane"] = lambda *_: PANE

    def request(self, action="status", **fields):
        params = dict(root=str(self.root), lane=1, slot=SLOT, action=action,
                      generation=PANE["generation"], threadId="thread", turnId="turn")
        params.update(fields)
        return self.ns["managed_request"](params)

    def test_live_status_and_bounded_output(self):
        (self.root / "summary.tsv").touch()
        (self.root / "plot.png").touch()
        (self.root / "unsafe.pdf").symlink_to("/etc/passwd")
        self.rpc.turn["items"] = [
            dict(type="plan", text="做一张图"),
            dict(type="commandExecution", command="python draw.py", exitCode=0, aggregatedOutput="secret"),
            dict(type="fileChange", status="completed",
                 changes=[dict(path=str(self.root / "summary.tsv"), diff="+test")]),
            dict(type="agentMessage", text="secret [图](plot.png) [坏](unsafe.pdf) `/outside.csv`"),
            dict(type="userMessage", content=[dict(text="secret")])]
        status = self.request()
        self.assertEqual(status["state"], "running")
        self.assertTrue(status["canSteer"] and status["canInterrupt"] and status["canQueue"])
        self.assertIn("test-model", status["context"])
        self.assertEqual(status["plan"], "做一张图")
        self.assertIn("+test", status["diff"])
        self.assertEqual(status["commands"], [dict(command="python draw.py", exitCode=0)])
        self.assertEqual(status["results"], ["summary.tsv", "plot.png"])
        self.assertLess(len(status["queue"][0]["text"]), 80)
        self.assertNotIn("secret", json.dumps(status))
        self.assertNotIn("conversation", json.dumps(status))
        self.rpc.thread["status"]["activeFlags"] = ["waitingOnApproval"]
        self.assertEqual(self.request()["state"], "approval")
        self.rpc.thread["status"]["activeFlags"] = ["waitingOnUserInput"]
        self.assertEqual(self.request()["state"], "input")
        self.assertFalse(self.request()["canSteer"])
        self.rpc.turn["status"] = "completed"
        self.assertIsNone(self.request()["turnId"])
        self.rpc.thread["status"] = dict(type="idle")
        for state in ("completed", "failed", "interrupted"):
            self.rpc.turn["status"] = state
            self.assertEqual(self.request()["state"], state)
        self.rpc.unsupported = True
        self.assertFalse(self.request()["canQueue"])
        self.assertEqual(self.rpc.writes, [])

    def test_summary_does_not_expose_content_and_queue_is_optional(self):
        self.rpc.turn["items"] = [dict(type="plan", text="private")]
        self.assertEqual(self.request(brief=True)["queueCount"], 1)
        self.rpc.unsupported = True
        self.assertEqual(self.request(brief=True),
                         dict(managed=True, generation=PANE["generation"], threadId="thread",
                              state="running", turnId="turn", queueCount=None))

    def test_read_interruption_preserves_identity_but_no_controls(self):
        def offline(path):
            raise OSError("private")
        self.ns["CodexSocket"] = offline
        status = self.request(brief=True)
        self.assertTrue(status["managed"])
        self.assertEqual(status["generation"], PANE["generation"])
        self.assertEqual(status["state"], "unknown")
        self.assertNotIn("threadId", status)
        self.assertNotIn("private", str(status))
        self.assertIn("error", self.request("add", text="test"))
        self.assertFalse(self.rpc.writes)

    def test_controls_and_no_replay(self):
        payload = "first\nsecond $(pwd)"
        self.assertEqual(self.request("add", text=payload)["queueId"], "new")
        self.assertEqual(self.rpc.writes[-1][1]["input"][0]["text"], payload)
        self.assertIn("message", self.request("steer", text="keep the original"))
        self.assertEqual(self.rpc.writes[-1][1]["expectedTurnId"], "turn")
        self.assertIn("message", self.request("cancel", queueId="row"))
        self.assertEqual(self.rpc.writes[-1][1]["queuedSubmissionId"], "row")
        self.assertIn("message", self.request("interrupt"))
        self.assertEqual(self.rpc.writes[-1], ("turn/interrupt", dict(threadId="thread", turnId="turn")))
        self.rpc.lost = True
        failure = self.request("add", text="hello")
        self.assertIn("未确认", failure["error"])
        self.assertNotIn("private", failure["error"])
        self.assertEqual(len(self.rpc.writes), 5)

    def test_stale_ambiguous_or_ineligible_target(self):
        for params in [dict(action="cancel", queueId="old"), dict(action="interrupt", turnId="old"),
                       dict(action="steer", turnId=None), dict(generation="old"), dict(threadId="old"),
                       dict(action="foo")]:
            params.setdefault("action", "add")
            self.assertIn("error", self.request(text="foo", **params))
        self.rpc.thread["status"]["activeFlags"] = ["waitingOnApproval"]
        self.assertIn("error", self.request("steer", text="approve"))
        self.rpc.ids = []
        unknown = self.request(brief=True)
        self.assertEqual(unknown["state"], "unknown")
        self.assertTrue(unknown["managed"])
        self.assertNotIn("threadId", unknown)
        self.rpc.ids = ["thread", "other"]
        self.assertIn("error", self.request("add", text="hello"))
        self.rpc.ids = ["thread"]
        self.rpc.thread["cwd"] = "/outside"
        self.assertIn("error", self.request("add", text="hello"))
        self.rpc.thread["cwd"] = str(self.root)
        self.rpc.thread["environments"] = [dict(environmentId="remote", cwd=str(self.root))]
        self.assertIn("error", self.request("add", text="hello"))
        self.rpc.thread["environments"] = []
        self.assertIn("error", self.request("add", text="界" * 2001))
        values = iter([PANE, dict(PANE, generation="b" * 32)])
        self.ns["managed_lane"] = lambda *_: next(values)
        self.assertIn("error", self.request("add", text="hello"))
        self.assertFalse(self.rpc.writes)

    def test_registration_is_live_private_and_lane_scoped(self):
        args = (str(self.root), SLOT, 0)
        self.ns["safe_socket"] = lambda x: x == PANE["socket"]
        with self.ns["_registration"](*args) as record:
            record.write(json.dumps(PANE).encode())
            record.flush()
            self.assertEqual(self.discover(*args), PANE)
            self.assertIsNone(self.discover(str(self.root), SLOT, 1))
            self.assertIsNone(self.discover(str(self.root), SLOT, True))
            self.assertIsNone(self.discover(str(self.root), "f" * 16, 0))
            self.assertIsNone(self.discover("/", SLOT, 0))
            with self.assertRaises(BlockingIOError):
                with self.ns["_registration"](*args):
                    self.fail("overlapping writers")
        path = self.ns["_record"](*args)
        self.addCleanup(path.unlink)
        self.assertEqual(path.read_bytes(), b"")
        path.write_text(json.dumps(PANE))
        self.assertIsNone(self.discover(*args))  # stale after crash, no live lock
        path.chmod(0o644)
        with self.assertRaises(PermissionError):
            with self.ns["_registration"](*args):
                self.fail("unsafe file")

    def test_managed_tui_keeps_the_hook_and_wechat_binding(self):
        # Install the actual four mobile modules under a disposable HOME, then
        # run the exact concatenated SSH helpers in a separate interpreter.
        folder = self.root / ".local/share/mosslab-mobile"
        folder.mkdir(mode=0o700, parents=True)
        for name in ("approval.py", "codex_socket.py", "wechat_tasks.py", "wechat_ilink.py"):
            path = folder / name
            path.write_bytes((SRC / name).read_bytes())
            path.chmod(0o600)
        env = dict(os.environ, HOME=str(self.root), MOSSLAB_PROJECT_ROOT=str(self.root),
                   MOSSLAB_WECHAT="1", MOSSLAB_SLOT=SLOT, TMUX="mock", MOSSLAB_LANE="0")
        fixture = r"""
from types import SimpleNamespace
from unittest.mock import patch
sys.path.insert(0, str(Path.home() / '.local/share/mosslab-mobile'))
import wechat_tasks as tasks
import approval as a

root, slot = os.getcwd(), os.environ['MOSSLAB_SLOT']
db = a.connect()
db.execute('INSERT INTO projects VALUES(?,?)', (slot, root))
tasks.configure(db, slot, True)
tasks.safe_socket = safe_socket = lambda _: True
hook = 'hooks.PermissionRequest=[{matcher="^(Bash|apply_patch)$"}]'
commands = []
seen = []
class Process:
    def __init__(self, args, **opts):
        commands.append(args)
        self.server = args[1] == "app-server"
        self.status = None
    def poll(self):
        return self.status
    def terminate(self):
        self.status = 0
    def wait(self, timeout=None):
        if self.status is None:
            lane = int(os.environ['MOSSLAB_LANE'])
            info = managed_lane(root, slot, lane)
            assert info is not None
            assert commands[-1][2] == 'unix://' + info['socket']
            data = a.read(db, tasks.PANE)
            if lane == 0:
                assert data['generation'] == info['generation']
                assert data['slot'] == slot and data['root'] == root
                assert data['socket'] == info['socket']
            else:
                assert data is None
            seen.append(info['generation'])
        self.status = 0
        return self.status

with patch.object(subprocess, 'run', return_value=SimpleNamespace(stdout=b'  --remote <URL>')), \
     patch.object(subprocess, 'Popen', Process):
    for lane in (0, 1, 31, 0):
        os.environ['MOSSLAB_LANE'] = str(lane)
        assert run_managed(['--no-daemon', '-c', hook, '-C', root]) == 0
        assert commands[-2][1:4] == ['app-server', '-c', hook]
        assert commands[-1][1] == '--remote' and commands[-1][3:] == ['-C', root]
        assert a.read(db, tasks.PANE) is None
        assert managed_lane(root, slot, lane) is None
        _record(root, slot, lane).unlink()
assert len(set(seen)) == 4
"""
        subprocess.run([sys.executable, "-I", "-c", SCRIPT + fixture],
                       cwd=self.root, env=env, check=True, timeout=8)

    def test_older_codex_retains_native_mode_and_no_install(self):
        case = pty.PersistentPTY()
        case.setUp()
        self.addCleanup(case.doCleanups)
        case.fake_tmux()
        tool = case.bin / "tmux"
        tool.write_text(tool.read_text().replace("os.execv(argv", "os.environ['TMUX']='mock'\nos.execv(argv"))
        with case.launch(managed=True, managedScript=SCRIPT, lane=2, intent="new") as terminal:
            terminal.until(b"codex-ready")
            self.assertIn("改用原生".encode(), terminal.output)
            terminal.send(b"quit\r")
            self.assertEqual(terminal.until(), 0)
        self.assertFalse((case.home / ".local/share/mosslab-mobile").exists())


if __name__ == "__main__":
    unittest.main()
