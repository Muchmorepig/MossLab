"""The same SSH helper, using private fixtures only, no real Codex profile."""
from contextlib import closing
import hashlib
import json
import os
from pathlib import Path
import shutil
import socket
import sqlite3
import subprocess
import sys
import tempfile
import unittest
import uuid

SCRIPT = (Path(__file__).resolve().parents[1] / "mosslab/codex_sessions.py").read_bytes()
SLOT = "a" * 32
TMUX = shutil.which("tmux")


@unittest.skipUnless(sys.platform.startswith("linux"), "Linux SSH helper")
class SessionDiagnostics(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.base = Path(tmp.name)
        self.root = self.base / "课题 $(echo x)"
        self.home = self.base / "codex #?"
        self.locks = self.home / "thread-writer-locks"
        self.db = self.home / "state_5.sqlite"
        self.root.mkdir()
        self.locks.mkdir(parents=True)
        self.env = dict(HOME=tmp.name, CODEX_HOME=str(self.home), TMUX_TMPDIR=tmp.name,
                        PATH="/usr/bin:/bin", LANG="C.UTF-8")

    def check(self, root=None, slot=SLOT):
        payload = dict(root=str(root or self.root), slot=slot)
        cmd = [sys.executable, "-I", "-u", "-c", f"import sys;exec(sys.stdin.buffer.read({len(SCRIPT)}))"]
        p = subprocess.run(cmd, env=self.env, input=SCRIPT + json.dumps(payload).encode() + b"\n",
                           capture_output=True, timeout=8)
        self.assertEqual(p.returncode, 0, p.stderr)
        self.assertLess(len(p.stdout), 200000)
        self.assertNotIn(b"SENSITIVE", p.stdout)
        return json.loads(p.stdout)

    def control(self, action, **fields):
        # Match the production SSH wire format, including the separate module namespace.
        package = Path(__file__).resolve().parents[1] / "mosslab"
        agent = b"".join((package / name).read_bytes() + b"\n"
                         for name in ("codex_socket.py", "managed_codex.py"))
        cmd = [sys.executable, "-I", "-u", "-c",
               'import sys;agent=dict(__name__="mosslab_agent");'
               f'exec(sys.stdin.buffer.read({len(agent)}),agent);exec(sys.stdin.buffer.read({len(SCRIPT)}))',
               "codex-sessions"]
        payload = dict(action=action, root=str(self.root), slot=SLOT, lane=2, **fields)
        result = subprocess.run(cmd, env=self.env, input=agent + SCRIPT + json.dumps(payload).encode() + b"\n",
                                capture_output=True, timeout=8, check=True)
        return json.loads(result.stdout)

    def test_ssh_control_without_a_registered_pane(self):
        self.assertFalse(self.control("inspect")["lanes"])
        self.assertFalse(self.control("summary")["managed"])
        self.assertIn("error", self.control("peek", instance="old"))
        self.assertIn("error", self.control("add", generation="old", threadId="old", text="test"))

    def test_unlocked_file_and_actual_writers(self):
        import fcntl
        tid = str(uuid.uuid4())
        with closing(sqlite3.connect(self.db)) as db, db:
            db.execute("CREATE TABLE threads(id,title,cwd,updated_at,archived,source,first_user_message)")
            db.execute("INSERT INTO threads VALUES (?,?,?,12,0,'cli','SENSITIVE')",
                       (tid, "  地钱\nPCA\u202e ", str(self.root)))
        before = self.db.read_bytes()
        lock = self.locks / (tid + ".lock")
        with lock.open("xb") as f:
            fcntl.flock(f, fcntl.LOCK_EX)
            result = self.check()
            self.assertTrue(result["diagnostics"])
            row, = result["history"]
            self.assertEqual((row["id"], row["title"], row["updated"]), (tid, "地钱 PCA", 12))
            self.assertEqual((row["locked"], row["pid"], row["lane"]), (True, os.getpid(), None))
            fcntl.flock(f, fcntl.LOCK_UN)
            self.assertIs(self.check()["history"][0]["locked"], False)
        child = ("import sys,fcntl; f=open(sys.argv[1], 'rb');"
                 "fcntl.flock(f,fcntl.LOCK_EX); print('locked',flush=True); sys.stdin.read()")
        for lane, flags, name in [(3, [], "MossLab"), (None, ["app-server", "--managed-daemon"], "Codex 后台服务")]:
            flags += ["SENSITIVE"]
            env = dict(self.env, MOSSLAB_SLOT=SLOT, MOSSLAB_LANE="3", SECRET_TEST="SENSITIVE")
            with subprocess.Popen([sys.executable, "-I", "-c", child, str(lock), *flags], env=env,
                                  stdin=subprocess.PIPE, stdout=subprocess.PIPE) as process:
                try:
                    self.assertEqual(process.stdout.readline(), b"locked\n")
                    row, = self.check()["history"]
                    self.assertEqual((row["owner"], row["pid"], row["lane"]), (name, process.pid, lane))
                finally:
                    process.communicate(timeout=4)
        self.assertTrue(lock.exists())
        self.assertEqual(self.db.read_bytes(), before)
        self.assertEqual(set(self.home.iterdir()), {self.db, self.locks})
        lock.unlink()
        lock.symlink_to(self.db)
        self.assertIsNone(self.check()["history"][0]["locked"])

    def test_active_wal_exact_project_hidden_helpers_and_limit(self):
        with closing(sqlite3.connect(self.db)) as db:
            db.execute("PRAGMA journal_mode=WAL")
            db.execute("CREATE TABLE threads(id,cwd,archived,thread_source,updated_at_ms,name,title)")
            def put(root, archived=0, kind="user", updated=999999, name="SENSITIVE"):
                db.execute("INSERT INTO threads VALUES (?,?,?,?,?,?,?)",
                           (str(uuid.uuid4()), str(root), archived, kind, updated, name, "SENSITIVE"))
            for i in range(65):
                put(self.root, updated=i * 1000, name="entry " + str(i))
            put(self.root / "subdir")
            put(self.root.parent)
            put(self.root, archived=1)
            put(self.root, kind="subagent")
            db.commit()
            result = self.check()
            self.assertTrue(result["partial"])
            self.assertEqual([r["updated"] for r in result["history"]], list(range(64, 4, -1)))
            self.assertEqual(result["history"][0]["title"], "entry 64")
            self.assertEqual(self.check(self.home)["history"], [])
            self.assertEqual(db.execute("SELECT count(*) FROM threads").fetchone()[0], 69)

    def test_metadata_only_fallback_and_symlink_exclusion(self):
        folder = self.home / "sessions" / "2026" / "12" / "24"
        folder.mkdir(parents=True)
        def add(cwd, link=False):
            tid = str(uuid.uuid4())
            first = dict(type="session_meta", payload=dict(id=tid, cwd=str(cwd), source="cli", instructions="SENSITIVE"))
            path = folder / ("rollout-2026-12-24T15-39-38-" + tid + ".jsonl")
            if link:
                path.symlink_to(self.home / "elsewhere")
                path = self.home / "elsewhere"
            path.write_text(json.dumps(first) + '\n{"text":"SENSITIVE"}\n')
            return tid
        chosen = add(self.root)
        add(self.root, link=True)
        add(self.home)
        row, = self.check()["history"]
        self.assertEqual(row["id"], chosen)
        self.assertEqual(row["title"], "未命名对话")
        self.locks.rmdir()
        self.assertIsNone(self.check()["history"][0]["locked"])

    def server_name(self, lane):
        identity = os.fsencode(self.root) + b"\0" + SLOT.encode("ascii")
        if lane:
            identity += b"\0" + str(lane).encode("ascii")
        return "mosslab-" + hashlib.sha256(identity).hexdigest()[:24]

    def test_tmux_only_owned_sockets_for_project_even_without_history(self):
        self.env.update(PATH=str(self.base), CODEX_HOME=str(self.base / "empty"))
        program = self.base / "tmux"
        program.write_text("#!" + sys.executable + " -I\n"
                           "import os,sys\n"
                           "assert os.getcwd()=='/' and sys.argv[1]=='-S' and sys.argv[3]=='display-message'\n"
                           "print(os.path.basename(sys.argv[2]),'1 111 222')\n")
        program.chmod(0o700)
        folder = self.base / ("tmux-%d" % os.getuid())
        folder.mkdir(mode=0o700)
        for lane in [0, 2, 5]:
            try:
                sock = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
            except PermissionError:
                self.skipTest("Unix sockets unavailable")
            self.addCleanup(sock.close)
            sock.bind(str(folder / self.server_name(lane)))
        result = self.check()
        self.assertTrue(result["tmux"])
        self.assertEqual(result["history"], [])
        self.assertEqual(result["lanes"], [dict(lane=i, attached=True, pid=111, created=222) for i in (0, 2)])
        self.assertEqual(self.check(slot="b" * 32)["lanes"], [])
        self.assertEqual(self.check(self.home)["lanes"], [])
        self.assertFalse(list(self.root.iterdir()))

    @unittest.skipUnless(TMUX, "tmux not installed")
    def test_live_detached_server(self):
        name = self.server_name(2)
        opts = [TMUX, "-L", name, "-f", "/dev/null"]
        self.env["MOSSLAB_WECHAT"] = "1"
        subprocess.run(opts + ["new-session", "-d", "-s", name, "sh", "-c", "echo test-marker && sleep 25"],
                       env=self.env, check=True, timeout=5)
        try:
            lane, = self.check()["lanes"]
            self.assertEqual(lane["lane"], 2)
            self.assertIs(lane["attached"], False)
            self.assertGreater(lane["pid"], 0)
            before, = self.control("inspect")["lanes"]
            self.assertTrue(before["wechat"])
            self.assertEqual(before["clients"], 0)
            snapshot = self.control("peek", instance=before["instance"])
            self.assertIn("test-marker", snapshot["text"])
            self.assertIn("error", self.control("peek", instance="stale"))
            self.assertEqual(self.control("inspect")["lanes"], [before])
        finally:
            subprocess.run(opts + ["kill-server"], env=self.env, timeout=4)


if __name__ == "__main__":
    unittest.main()
