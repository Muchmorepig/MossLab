"""Offline integration: real setup stream, hook subprocesses and detached listener.

Only the iLink HTTPS transport is replaced. All state lives in a temporary HOME.
"""
import json
import os
from pathlib import Path
import stat
import subprocess
import sys
import tempfile
import time
import unittest

SRC = Path(__file__).resolve().parents[1] / "mosslab"
BOOT = (SRC / "mobile_setup.py").read_bytes()
SLOT = "ab" * 16
OTHER = "03" * 16
TRANSPORT = '''
from pathlib import Path
import json
import time

class IlinkError(Exception): pass
class IlinkExpired(IlinkError): pass

def begin():
    return dict(qrcode="opaque",url="https://example.invalid/test-qr")

def poll(qrcode,verify_code="",base_url=""):
    if not base_url:
        return dict(status="scaned_but_redirect",base_url="https://example.invalid")
    if not verify_code:
        return dict(status="need_verifycode")
    assert qrcode=="opaque" and verify_code=="0342"
    return dict(status="confirmed",account=dict(user_id="owner",token="synthetic-secret"))

def receive(account,cursor,report=None):
    time.sleep(.025)
    if Path("expired").exists():
        raise IlinkExpired()
    rows = Path("inbox").read_text().splitlines() if Path("inbox").exists() else []
    return str(len(rows)), [json.loads(x) for x in rows[int(cursor or "0"):]]

def send(account,context,text):
    if Path(__file__).with_name("offline").exists():
        raise IlinkError()
    with Path(__file__).with_name("outbox").open("a") as log:
        print(json.dumps(text),file=log)
'''


def wait_for(probe):
    limit = time.monotonic() + 8
    while time.monotonic() < limit:
        value = probe()
        if value:
            return value
        time.sleep(.1)
    raise AssertionError("timed out")


class ApprovalTest(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.home = Path(tmp.name)
        self.folder = self.home / ".local/share/mosslab-mobile"
        self.project = self.home / "测试目录 ' $HOME"
        self.project.mkdir()
        self.env = dict(os.environ, HOME=str(self.home), PATH=str(self.home)+":/usr/bin:/bin",
                        MOSSLAB_PROJECT_ROOT=str(self.project), MOSSLAB_SLOT=SLOT)
        (self.home / "tmux").symlink_to("/bin/true")
        self.counter = 0
        self.addCleanup(self.shutdown)

    def shutdown(self):
        if self.folder.exists():
            self.call("unbind")
            # Wait for the background process to observe the revoked epoch.
            import fcntl
            def closed():
                with (self.folder/"listener.lock").open("a") as lock:
                    try:
                        fcntl.flock(lock, fcntl.LOCK_EX|fcntl.LOCK_NB)
                        return True
                    except BlockingIOError:
                        return False
            wait_for(closed)

    def call(self, action, slot=SLOT, **kwargs):
        obj = dict(root=str(self.project), slot=slot, action=action, **kwargs)
        if action in ("begin", "enable"):
            obj["scripts"] = {"approval.py": (SRC / "approval.py").read_text(), "wechat_ilink.py": TRANSPORT}
        response = subprocess.check_output(
            [sys.executable, "-I", "-u", "-c", f"import sys;exec(sys.stdin.buffer.read({len(BOOT)}))"],
            input=BOOT+json.dumps(obj).encode(), env=self.env, timeout=6)
        self.assertNotIn(b"synthetic-secret", response)
        self.assertNotIn(b"opaque", response)
        return json.loads(response)

    def message(self, text, sender="owner", mid=None):
        self.counter += 1
        with (self.folder/"inbox").open("a") as stream:
            print(json.dumps(dict(text=text, sender=sender, context="synthetic", id=mid or str(self.counter))),
                  file=stream)

    def pair(self):
        self.assertFalse(self.call("status")["bound"])
        self.assertFalse(self.folder.exists())
        self.assertIn("error", self.call("enable"))
        nonce = self.call("begin")["nonce"]
        self.assertEqual(self.call("poll",nonce=nonce)["status"], "scaned")
        self.assertEqual(self.call("poll",nonce=nonce)["status"], "need_verifycode")
        self.assertEqual(self.call("poll",nonce=nonce,verify_code="0342")["status"], "confirmed")
        self.assertEqual(self.call("poll",nonce=nonce)["status"], "expired")
        self.assertTrue(self.call("enable")["ok"])
        self.message("待审批")
        wait_for(lambda: self.call("status")["contact"])
        self.assertEqual(stat.S_IMODE(self.folder.stat().st_mode), 0o700)
        self.assertEqual(stat.S_IMODE((self.folder/"mobile.sqlite3").stat().st_mode), 0o600)

    def hook(self, command="ls -lah", slot=SLOT, **changes):
        obj = dict(hook_event_name="PermissionRequest",tool_name="Bash",
                   cwd=str(self.project),session_id="session-q",turn_id="turn-1",
                   tool_input={"command":command,"description":"DO_NOT_SEND"})
        obj.update(changes)
        p = subprocess.Popen([sys.executable,"-I",str(self.folder/"approval.py"),"hook"],
                             cwd=self.project,env=dict(self.env,MOSSLAB_SLOT=slot),
                             stdin=subprocess.PIPE,stdout=subprocess.PIPE, stderr=subprocess.PIPE)
        def close():
            if p.poll() is None:
                p.kill()
            p.wait()
            p.stdout.close()
            p.stderr.close()
        self.addCleanup(close)
        p.stdin.write(json.dumps(obj).encode())
        p.stdin.close()
        return p

    def outcome(self, proc, expected=None):
        self.assertEqual(proc.wait(timeout=5),0)
        self.assertEqual(proc.stderr.read(),b"")
        value = proc.stdout.read()
        if expected is None:
            self.assertEqual(value,b"")
        else:
            self.assertEqual(json.loads(value), {"hookSpecificOutput":{
                "hookEventName":"PermissionRequest","decision":{"behavior":expected}}})

    def pending(self, slot=SLOT):
        return wait_for(lambda: self.call("status",slot=slot)["pending"])[0]["id"]

    def test_pair_cancel_and_replacement(self):
        first = self.call("begin")["nonce"]
        self.assertEqual(self.call("poll", slot=OTHER, nonce=first)["status"], "expired")
        second = self.call("begin")["nonce"]
        self.assertEqual(self.call("poll",nonce=first)["status"], "expired")
        self.call("cancel", nonce=second)
        self.assertEqual(self.call("poll",nonce=second)["status"], "expired")
        self.assertFalse(self.call("status")["bound"])

    def test_concurrent_scopes_replay_and_revoke(self):
        self.pair()
        self.call("enable",slot=OTHER)
        a,b = self.hook(),self.hook("pwd",slot=OTHER)
        first,second = self.pending(),self.pending(OTHER)
        self.assertNotEqual(first,second)
        self.message("同意 "+first, "impostor")
        self.message("同意 "+first+" 好")
        self.message("拒绝 "+second, mid="777")
        self.message("同意 "+first, mid="777")
        self.outcome(b,"deny")
        self.assertIsNone(a.poll())
        self.message("同意 "+first)
        self.message("拒绝 "+first)
        self.outcome(a,"allow")
        self.assertEqual(self.call("status")["history"][0]["decision"],"已同意一次")
        self.assertNotIn("DO_NOT_SEND", (self.folder/"outbox").read_text())
        c = self.hook()
        third = self.pending()
        self.message("同意 "+first)
        self.call("disable")
        self.outcome(c)
        self.message("同意 "+third)
        self.outcome(self.hook())
        self.assertTrue(self.call("status",slot=OTHER)["enabled"])
        d = self.hook(slot=OTHER)
        self.pending(OTHER)
        self.call("unbind")
        self.outcome(d)
        self.assertFalse(self.call("status",slot=OTHER)["enabled"])

    def test_no_implicit_approval(self):
        self.pair()
        for command in ("rm -rf /", "ls; pwd", "ls\n", "pwd && date", "ls > a", "ls $(date)",
                        "sh -c pwd", "Rscript scripts/plot.R", "ls /etc", "ls .env", "ls ../"):
            self.outcome(self.hook(command))
        for change in (dict(slot=OTHER), dict(tool_name="apply_patch"), dict(session_id=None),
                       dict(cwd="/"),dict(networkApprovalContext={}),dict(hook_event_name="PreToolUse")):
            self.outcome(self.hook(**change))
        self.assertEqual(self.call("status")["history"],[])
        (self.folder/"offline").touch()
        self.outcome(self.hook())
        self.assertFalse(self.call("status")["pending"])

    def test_repaired_transport_receives_realistic_query_then_approval(self):
        # Keep the actual HTTP payload building, response parsing, listener and
        # hook. Replace only the HTTPS endpoint with a local synthetic mailbox.
        source = (SRC/"wechat_ilink.py").read_text() + r'''
from pathlib import Path
import time

def _request(base_url, endpoint, payload=None, token=None, long_poll=False):
    folder = Path(__file__).parent
    if endpoint == "getupdates":
        time.sleep(.03)
        path = folder/"inbox"
        rows = path.read_text().splitlines() if path.exists() else []
        msgs = []
        for row in rows[int(payload["get_updates_buf"] or "0"):]:
            data = json.loads(row)
            msgs.append(dict(message_id=data["id"], from_user_id="owner@im.wechat",
                to_user_id="bot@im.bot", group_id="", session_id="", message_type=1,
                message_state=2, delete_time_ms=0, context_token="private-context",
                item_list=[dict(type=1, is_completed=True, msg_id="v1:"+data["id"],
                                button_item_list=[], at_bot_username_list=[],
                                text_item={"text":data["text"]})]))
        return dict(msgs=msgs,get_updates_buf=str(len(rows)))
    assert endpoint == "sendmessage"
    with (folder/"outbox").open("a") as log:
        print(json.dumps(payload["msg"]["item_list"][0]["text_item"]["text"]),file=log)
    return {"message_id":"99999"}
'''
        self.assertIn("error", self.call("enable"))
        import sqlite3
        db = sqlite3.connect(self.folder/"mobile.sqlite3")
        with db:
            account=dict(user_id="owner@im.wechat", bot_id="bot@im.bot",
                         token="synthetic-secret", base_url="https://ilinkai.weixin.qq.com")
            for k,v in {"account":account,"epoch":"before"}.items():
                db.execute("INSERT INTO state VALUES(?,?)",(k,json.dumps(v)))
            db.execute("INSERT INTO projects VALUES(?,?)",(SLOT,str(self.project)))
        db.close()
        scripts={"wechat_ilink.py":source,"approval.py":(SRC/"approval.py").read_text()}
        self.assertEqual(self.call("repair",scripts=scripts), {"ok":True})
        self.message("待审批")
        log = self.folder/"outbox"
        wait_for(lambda: log.exists() and log.stat().st_size)
        self.assertIn("暂无待审批请求",json.loads(log.read_text().splitlines()[0]))
        proc = self.hook("pwd")
        ident = self.pending()
        self.message("同意 "+ident)
        self.outcome(proc,"allow")
        status = self.call("status")
        self.assertTrue(status["contact"])
        self.assertIn("已提交",status["diagnostics"]["outbound"])
        self.assertIn("已同意一次",status["diagnostics"]["hook"])
        for secret in ("private-context","owner@im.wechat","synthetic-secret"):
            self.assertNotIn(secret,json.dumps(status))

    def test_timeout_and_expired_login(self):
        self.pair()
        import sqlite3
        p=self.hook()
        ident=self.pending()
        db=sqlite3.connect(self.folder/"mobile.sqlite3")
        with db:
            db.execute("UPDATE requests SET expires=0 WHERE id=?", (ident,))
        db.close()
        self.message("同意 "+ident)
        self.outcome(p)
        self.assertEqual(self.call("status")["history"][0]["decision"], "已超时")
        p=self.hook()
        self.pending()
        (self.folder/"expired").touch()
        self.outcome(p)
        self.assertTrue(self.call("status")["expired"])


if __name__ == "__main__":
    unittest.main()
