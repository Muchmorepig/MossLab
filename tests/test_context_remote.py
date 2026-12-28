"""Exercise the exact isolated SSH stdin protocol, using only temporary roots."""
from concurrent.futures import ThreadPoolExecutor
import json
import os
from pathlib import Path
import stat
import subprocess
import sys
import tempfile
import unittest

SCRIPT = (Path(__file__).resolve().parents[1] / "mosslab/context_remote.py").read_bytes()
COMMAND = [sys.executable, "-I", "-u", "-c", f"import sys;exec(sys.stdin.buffer.read({len(SCRIPT)}))"]
NOTE = "仅供测试 ' $(touch marker)\n\n# ABCD\n"


@unittest.skipUnless(sys.platform.startswith("linux"), "Linux SSH receiver")
class Receiver(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.home = Path(temp.name)
        self.env = dict(os.environ, HOME=temp.name)
        self.root = self.home / "用户 ' $课题"
        self.root.mkdir()
        self.agents = self.root / "AGENTS.md"

    def call(self, action="status", state=None, root=None, content=NOTE, **opts):
        request = dict(root=str(root or self.root), action=action)
        if state is not None:
            request["expected"] = state["version"]
        if action == "publish":
            request["content"] = content
        result = subprocess.run(COMMAND, input=SCRIPT + json.dumps(request).encode() + b"\n",
                                capture_output=True, env=self.env, timeout=5, check=True, **opts)
        self.assertEqual(result.stderr, b"")
        reply = json.loads(result.stdout)
        self.assertNotIn("ABCD", str(reply))
        return reply

    def snapshot(self, state):
        self.assertRegex(state["path"], r"^~/\.mosslab/context/[0-9a-f]{24}/context\.md$")
        return self.home / state["path"][2:]

    def test_private_snapshot_and_launch_instructions(self):
        fresh = self.call()
        self.assertFalse(fresh["active"])
        self.assertFalse((self.home / ".mosslab").exists())
        self.assertFalse(self.agents.exists())
        state = self.call("publish", fresh)
        self.assertTrue(state["active"])
        self.assertEqual(state, self.call())
        self.assertRegex(state["version"], r"^[a-f0-9]{64}$")
        snap = self.snapshot(state)
        self.assertEqual(snap.read_text(), NOTE)
        for path, mode in ((snap, 0o600), (snap.parent, 0o700), (snap.parent.parent, 0o700)):
            self.assertEqual(stat.S_IMODE(path.stat().st_mode), mode)
        pointer = self.agents.read_text()
        self.assertNotIn("ABCD", pointer)
        self.assertNotIn(str(self.root), pointer)
        command = pointer.split("`")[1]
        other = self.root / "child"
        other.mkdir()

        def read(cwd, home):
            return subprocess.check_output(["/bin/sh", "-c", command], cwd=cwd,
                                           env=dict(self.env, HOME=str(home))).decode()

        self.assertEqual(read(self.root, self.home), NOTE)
        self.assertFalse((self.root / "marker").exists())
        self.assertEqual(read(other, self.home), "")
        self.assertEqual(read(self.root, other), "")
        different = self.call("publish", self.call(root=other), other, "第二个课题")
        self.assertNotEqual(state["path"], different["path"])
        self.assertEqual(read(other, self.home), "")
        self.assertFalse(self.call("revoke", state)["active"])
        self.assertFalse(self.agents.exists())
        self.assertFalse(snap.exists())
        self.assertEqual(self.snapshot(different).read_text(), "第二个课题")

    def test_preserve_user_guidance(self):
        for original in (b"", b"abc", b"abc\n", b"abc\r\n"):
            with self.subTest(original=original):
                self.agents.write_bytes(original)
                self.agents.chmod(0o640)
                state = self.call("publish", self.call())
                linked = self.agents.read_bytes()
                self.assertTrue(linked.startswith(original))
                renewed = self.call("publish", state, content="changed")
                self.assertEqual(self.agents.read_bytes(), linked)
                self.assertEqual(self.snapshot(renewed).read_text(), "changed")
                self.assertFalse(self.call("revoke", renewed)["active"])
                self.assertEqual(self.agents.read_bytes(), original)
                self.assertEqual(stat.S_IMODE(self.agents.stat().st_mode), 0o640)

    def test_concurrent_publish_and_user_edits(self):
        start = self.call()
        with ThreadPoolExecutor(max_workers=2) as pool:
            results = list(pool.map(lambda x: self.call("publish", start, content=x), ["one", "two"]))
        self.assertEqual(sum("error" in r for r in results), 1)
        state = self.call()
        self.assertIn("error", self.call("revoke", start))
        self.agents.write_bytes(b"before\n" + self.agents.read_bytes() + b"after")
        self.assertIn("error", self.call("publish", state))
        self.assertIn("error", self.call("revoke", state))
        self.assertFalse(self.call("revoke", self.call())["active"])
        self.assertEqual(self.agents.read_bytes(), b"before\nafter")

    def test_can_always_remove_snapshot_if_pointer_is_damaged_or_missing(self):
        for change in ("edit", "delete", "symlink"):
            snap = self.snapshot(self.call("publish", self.call()))
            if change == "edit":
                self.agents.write_bytes(self.agents.read_bytes().replace(b"cat --", b"user edit"))
            else:
                self.agents.unlink()
                if change == "symlink":
                    self.agents.symlink_to(self.home / "nonexistent")
            state = self.call()
            self.assertIn("warning", state)
            if change != "delete":
                self.assertIn("error", self.call("publish", state))
            self.assertFalse(self.call("revoke", state)["active"])
            self.assertFalse(snap.exists())
            if change == "edit":
                self.assertIn("user edit", self.agents.read_text())
            if change == "symlink":
                self.assertTrue(self.agents.is_symlink())
            if change != "delete":
                self.agents.unlink()

    def test_reject_unsafe_destinations(self):
        self.assertIn("error", self.call(root="/"))
        self.assertIn("error", self.call(root=self.home))
        self.assertIn("error", self.call(root="relative"))
        alias = self.home / "alias"
        alias.symlink_to(self.root)
        self.assertIn("error", self.call(root=alias))
        alias.unlink()
        target = self.home / "unrelated"
        target.write_text("untouched")
        for create in (lambda: self.agents.symlink_to(target), lambda: os.link(target, self.agents),
                       lambda: os.mkfifo(self.agents), lambda: self.agents.write_bytes(b"x" * 32768)):
            create()
            state = self.call()
            self.assertIn("warning", state)
            self.assertIn("error", self.call("publish", state))
            self.agents.unlink()
        (self.home / ".mosslab").symlink_to(self.root)
        self.assertIn("error", self.call())
        self.assertFalse(self.agents.exists())
        self.assertEqual(target.read_text(), "untouched")

    def test_bounds_and_override(self):
        state = self.call()
        for bad in ("", "\0", "x" * 65537, "多" * 21846):
            self.assertIn("error", self.call("publish", state, content=bad))
        self.assertIn("error", self.call("publish"))
        self.assertTrue(self.call("publish", state, content="x" * 65536)["active"])
        override = self.root / "AGENTS.override.md"
        override.write_text("override")
        state = self.call()
        self.assertIn("warning", state)
        self.assertIn("error", self.call("publish", state))
        self.assertFalse(self.call("revoke", state)["active"])
        self.assertFalse(self.agents.exists())
        self.assertEqual(override.read_text(), "override")

    def test_refuse_private_path_replacement(self):
        state = self.call("publish", self.call())
        snap = self.snapshot(state)
        snap.parent.chmod(0o755)
        self.assertIn("error", self.call("publish", state))
        self.assertEqual(snap.read_text(), NOTE)
        snap.parent.chmod(0o700)
        target = self.home / "unrelated"
        target.write_text("not a snapshot")
        snap.unlink()
        snap.symlink_to(target)
        self.assertIn("error", self.call("revoke", state))
        self.assertIn("error", self.call("publish", state))
        self.assertEqual(target.read_text(), "not a snapshot")
        command = self.agents.read_text().split("`")[1]
        self.assertEqual(subprocess.check_output(["/bin/sh", "-c", command],
                                                 cwd=self.root, env=self.env), b"")

    def test_write_failure_rolls_back_pointer(self):
        import resource

        def limit():
            resource.setrlimit(resource.RLIMIT_FSIZE, (1024, 1024))

        self.agents.write_text("user")
        state = self.call()
        reply = self.call("publish", state, content="x" * 4096, preexec_fn=limit)
        self.assertIn("error", reply)
        self.assertEqual(self.agents.read_text(), "user")
        self.assertFalse(self.snapshot(state).exists())
        self.assertEqual(list(self.root.iterdir()), [self.agents])


if __name__ == "__main__":
    unittest.main()
