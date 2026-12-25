"""Upgrade a running pre-diagnostics listener without QR login or network access."""
from contextlib import closing
import json
import sqlite3
import subprocess
import sys
import time
import unittest

import test_mobile_approval as fixture


# Model the old worker's shutdown contract, including an outstanding long poll.
# It owns the same advisory lock as the real listener and exits cooperatively.
LEGACY = """
from pathlib import Path
import fcntl, json, sqlite3, time
db = sqlite3.connect("mobile.sqlite3")
with open("listener.lock", "a") as lock:
    fcntl.flock(lock, fcntl.LOCK_EX)
    Path("ready").touch()
    until = time.monotonic() + 10
    while not Path("stop").exists() and time.monotonic() < until:
        row = db.execute("SELECT value FROM state WHERE key='epoch'").fetchone()
        if not row or not json.loads(row[0]):
            time.sleep(.15)
            Path("retired").touch()
            break
        time.sleep(.02)
"""

# The old status response had no diagnostics or worker version. Simulate that
# response without keeping an entire copy of the original server in the tests.
LEGACY_STATUS = """
def status(db, slot):
    return dict(bound=True, contact=True, online=True, enabled=True,
                expired=False, pending=[], history=[])
"""


class ListenerUpgradeTest(unittest.TestCase):
    def setUp(self):
        self.client = fixture.ApprovalTest()
        self.client.setUp()
        self.addCleanup(self.client.doCleanups)
        self.folder = self.client.folder
        self.assertIn("error", self.client.call("enable"))  # create an unbound store
        self.store = self.folder / "mobile.sqlite3"
        self.saved = {
            "account": {"user_id": "owner", "token": "synthetic-secret"},
            "context": "prior-conversation",
            "cursor": "1",
        }
        with closing(sqlite3.connect(self.store)) as db, db:
            # The previous listener could queue and pace pushes but blocked during replies.
            state = dict(self.saved, epoch="old-login", heartbeat=time.time(),
                         native_worker="old-login", quick_worker="old-login", paced_worker="old-login",
                         queue_worker="old-login")
            db.executemany("INSERT OR REPLACE INTO state VALUES(?,?)",
                           [(k, json.dumps(v)) for k, v in state.items()])
            db.execute("INSERT INTO projects VALUES(?,?)", (fixture.SLOT, str(self.client.project)))
        # Message 1 is already behind the cursor and must not be fetched again.
        self.client.message("待审批")
        self.old_transport = fixture.TRANSPORT.replace('"outbox"', '"legacy-outbox"')
        self.old_script = (fixture.SRC / "approval.py").read_text() + LEGACY_STATUS
        (self.folder / "wechat_ilink.py").write_text(self.old_transport)
        (self.folder / "approval.py").write_text(self.old_script)

    def repair(self):
        scripts = {"approval.py": (fixture.SRC / "approval.py").read_text(),
                   "wechat_ilink.py": fixture.TRANSPORT}
        result = self.client.call("repair", scripts=scripts)
        self.assertTrue(result.get("ok"), result)
        self.assertTrue(self.client.call("status")["queuedDelivery"])
        self.assertTrue(self.client.call("status")["fastDelivery"])
        self.assertEqual((self.folder / "wechat_ilink.py").read_text(), fixture.TRANSPORT)
        self.assertEqual((self.folder / "approval.py").read_text(), scripts["approval.py"])
        with closing(sqlite3.connect(self.store)) as db:
            fields = {k: json.loads(v) for k, v in db.execute("SELECT key,value FROM state")}
            for key, value in self.saved.items():
                self.assertEqual(fields[key], value)
        self.assertFalse((self.folder / "outbox").exists())

    def test_repair_retires_listener_and_preserves_binding(self):
        process = subprocess.Popen([sys.executable, "-I", "-c", LEGACY], cwd=self.folder,
                                   env=self.client.env)
        try:
            fixture.wait_for((self.folder / "ready").exists)
            status = self.client.call("status")
            self.assertTrue(status["bound"] and status["enabled"] and status["online"])
            self.assertFalse(status["queuedDelivery"])
            self.assertEqual((self.folder / "approval.py").read_text(), self.old_script)
            self.assertEqual((self.folder / "wechat_ilink.py").read_text(), self.old_transport)
            self.repair()
            self.assertEqual(process.wait(timeout=2), 0)
            self.assertTrue((self.folder / "retired").exists())
        finally:
            (self.folder / "stop").touch()
            process.wait(timeout=2)

        self.client.message("待审批")
        outbox = self.folder / "outbox"
        fixture.wait_for(lambda: outbox.exists() and outbox.stat().st_size)
        self.assertIn("暂无待审批", json.loads(outbox.read_text()))
        status = self.client.call("status")
        for field in ("bound", "online", "contact", "enabled"):
            self.assertTrue(status[field])
        self.assertIsInstance(status["diagnostics"], dict)
        self.assertNotIn("prior-conversation", json.dumps(status))
        p = self.client.hook("pwd")
        ident = self.client.pending()
        self.client.message("拒绝 " + ident)
        self.client.outcome(p, "deny")

    def test_repair_restarts_dead_listener_despite_recent_heartbeat(self):
        self.repair()
        self.client.message("待审批")
        fixture.wait_for((self.folder / "outbox").exists)
        self.assertTrue(self.client.call("status")["online"])

    def test_repair_does_not_report_success_with_stale_status_script(self):
        scripts = {"approval.py": self.old_script, "wechat_ilink.py": fixture.TRANSPORT}
        result = self.client.call("repair", scripts=scripts)
        self.assertIn("未确认连续审批", result["error"])
        self.assertFalse(self.client.call("status")["queuedDelivery"])
        self.repair()

    def test_enable_native_upgrades_shared_listener_once(self):
        proc = subprocess.Popen([sys.executable, "-I", "-c", LEGACY], cwd=self.folder,
                                env=self.client.env)
        try:
            fixture.wait_for((self.folder / "ready").exists)
            self.assertTrue(self.client.call("enable", native=True)["ok"])
            self.assertEqual(proc.wait(timeout=2), 0)
            self.assertTrue((self.folder / "retired").exists())
        finally:
            (self.folder / "stop").touch()
            proc.wait(timeout=2)
        fixture.wait_for(lambda: self.client.call("status")["online"])
        status = self.client.call("status")
        self.assertTrue(all(status[k] for k in ("bound", "contact", "enabled", "native", "queuedDelivery")))
        with closing(sqlite3.connect(self.store)) as db:
            fields = {k: json.loads(v) for k, v in db.execute("SELECT key,value FROM state")}
            self.assertNotEqual(fields["epoch"], "old-login")
            self.assertEqual(fields["queue_worker"], fields["epoch"])
            self.assertEqual(fields["fast_worker"], fields["epoch"])
            for key, value in self.saved.items():
                self.assertEqual(fields[key], value)
        p = self.client.hook("ls -la demo; wc -l demo/sample.tsv")
        ident = self.client.pending()
        # Enabling a second project must not restart the updated worker and
        # disturb the first project's already pending request.
        self.assertTrue(self.client.call("enable", slot=fixture.OTHER, native=True, tasks=True)["ok"])
        with closing(sqlite3.connect(self.store)) as db:
            self.assertEqual(json.loads(db.execute("SELECT value FROM state WHERE key='epoch'").fetchone()[0]),
                             fields["epoch"])
        self.client.message("拒绝 " + ident)
        self.client.outcome(p, "deny")
        self.assertNotIn("sample.tsv", json.dumps(self.client.call("status")["history"]))


if __name__ == "__main__":
    unittest.main()
