"""Offline integration: real setup stream, hook subprocesses and detached listener.

Only the iLink HTTPS transport is replaced. All state lives in a temporary HOME.
"""
import hashlib
import json
import os
from pathlib import Path
import sqlite3
import stat
import subprocess
import sys
import tempfile
import time
import unittest

SRC = Path(__file__).resolve().parents[1] / "mosslab"
WORKSPACE = (SRC / "workspace.py").read_bytes() + b"\n"
BOOT = WORKSPACE + (SRC / "mobile_setup.py").read_bytes()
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
    if Path("transient").exists():
        Path("transient").unlink()
        raise IlinkError("轮询中断")
    rows = Path("inbox").read_text().splitlines() if Path("inbox").exists() else []
    return str(len(rows)), [json.loads(x) for x in rows[int(cursor or "0"):]]

def send(account,context,text):
    if Path(__file__).with_name("offline").exists():
        raise IlinkError()
    folder = Path(__file__).parent
    if (folder / "busy-test").exists():
        # Delayed acknowledgements and concurrent hooks share one channel.
        gate = folder / "sending"
        try:
            gate.touch(exist_ok=False)
        except FileExistsError:
            (folder / "collision").touch()
            raise IlinkError("拥挤")
        try:
            time.sleep(.45)
            if "单次审批" in text:
                with (folder/"contexts").open("a") as out:
                    print(context, file=out)
        finally:
            gate.unlink()
    if "单次审批" in text and (folder/"limit-once").exists():
        (folder/"limit-once").unlink()
        error = IlinkError("微信服务限制发送频率")
        error.rate_limited = True
        raise error
    with Path(__file__).with_name("outbox").open("a") as log:
        print(json.dumps(text),file=log)
    receipt = Path(__file__).with_name("fixture-receipt")
    if receipt.exists() and "单次审批" in text:
        return receipt.read_text() or None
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
        self.env["TMUX_TMPDIR"] = str(self.home)
        self.sockets = self.home / ("tmux-%d" % os.getuid())
        self.sockets.mkdir(mode=0o700)
        # Model the private socket and tmux format response. Keep the actual
        # hook subprocess, ownership checks and session lookup in this test.
        tmux = self.home / "tmux"
        tmux.write_text(r"""#!/bin/sh
set -eu
name=${2##*/}
count=0
if test -e "$2.attached"; then count=1; fi
echo "$name 4567 \$0 $count"
""")
        tmux.chmod(0o700)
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
            obj["scripts"] = {n: (SRC/n).read_text() for n in
                              ("approval.py", "wechat_tasks.py", "codex_socket.py")}
            obj["scripts"]["wechat_ilink.py"] = TRANSPORT
        response = subprocess.check_output(
            [sys.executable, "-I", "-u", "-c", f"import sys;exec(sys.stdin.buffer.read({len(BOOT)}))"],
            input=BOOT+json.dumps(obj).encode(), env=self.env, timeout=6)
        self.assertNotIn(b"synthetic-secret", response)
        self.assertNotIn(b"opaque", response)
        return json.loads(response)

    def message(self, text, sender="owner", mid=None, context="synthetic", **metadata):
        self.counter += 1
        with (self.folder/"inbox").open("a") as stream:
            print(json.dumps(dict(text=text, sender=sender, context=context, id=mid or str(self.counter),
                                  **metadata)),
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

    def server(self, slot=SLOT, lane=0):
        key = os.fsencode(self.project) + b"\0" + slot.encode()
        if lane:
            key += b"\0" + str(lane).encode()
        sock = self.sockets / ("mosslab-" + hashlib.sha256(key).hexdigest()[:24])
        if not sock.exists():
            os.mknod(sock, stat.S_IFSOCK | 0o600)  # inert fixture, no listening server
        return sock

    def desktop(self, attached, slot=SLOT, lane=0):
        flag = self.server(slot, lane).with_suffix(".attached")
        if attached:
            flag.touch()
        else:
            flag.unlink(missing_ok=True)

    def hook(self, command="ls -lah", slot=SLOT, lane=0, pane_env=None, **changes):
        obj = dict(hook_event_name="PermissionRequest",tool_name="Bash",
                   cwd=str(self.project),session_id="session-q",turn_id="turn-1",
                   tool_input={"command":command,"description":"DO_NOT_SEND"})
        obj.update(changes)
        env = dict(self.env, MOSSLAB_SLOT=slot, MOSSLAB_LANE=str(lane))
        env.update(pane_env or {"TMUX": str(self.server(slot, lane)) + ",4567,0"})
        p = subprocess.Popen([sys.executable,"-I",str(self.folder/"approval.py"),"hook"],
                             cwd=self.project,env=env,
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
        row = wait_for(lambda: self.call("status",slot=slot)["pending"])[0]
        return row.get("code") or row["id"]

    def notices(self):
        # The hook and listener append to the mailbox from different processes.
        # Only inspect records that end in a complete newline.
        log = self.folder / "outbox"
        return [json.loads(row) for row in log.read_text().split("\n")[:-1]] if log.exists() else []

    def test_connected_pdf_approval_never_queues_and_does_not_wait_for_wechat(self):
        import fcntl
        self.pair()
        self.assertTrue(self.call("enable", native=True, tasks=True)["ok"])
        self.desktop(True)
        with (self.folder/"outbound.lock").open("a") as lock:
            fcntl.flock(lock, fcntl.LOCK_EX)
            proc = self.hook("mutool draw -o private-page.png private.pdf")
            self.outcome(proc)
        status = self.call("status")
        self.assertTrue(status["tasks"] and status["enabled"] and status["fastDelivery"])
        self.assertIn("电脑已连接", status["diagnostics"]["hook"])
        self.assertFalse(status["pending"] or status["history"])
        self.assertNotIn("private.pdf", json.dumps(status) + str(self.notices()))
        # Switching tabs is not detaching. A different, detached lane is independent.
        second = self.hook("pwd", lane=1)
        code = self.pending()
        wait_for(lambda: any("同意"+code in text for text in self.notices()))
        self.message("拒绝"+code)
        self.outcome(second, "deny")

    @unittest.skipUnless(sys.platform.startswith("linux"), "tmux viewer markers require Linux /proc")
    def test_workspace_approvals_follow_the_exact_pane_not_the_session(self):
        self.pair()
        # Simulate the explicit update of an existing installation. The old
        # login and the pending-approval contract remain valid across upgrades.
        self.assertFalse(self.call("status")["workspaceRouting"])
        scripts = {"approval.py": WORKSPACE.decode() + (SRC / "approval.py").read_text(),
                   "wechat_ilink.py": TRANSPORT}
        self.assertTrue(self.call("repair", scripts=scripts)["ok"])
        self.assertTrue(self.call("status")["workspaceRouting"])
        key = os.fsencode(self.project) + b"\0" + SLOT.encode()
        sock = self.sockets / ("mosslab-ws-" + hashlib.sha256(key).hexdigest()[:24])
        os.mknod(sock, stat.S_IFSOCK | 0o600)
        # Use real per-process viewer identities. Only tmux's two read-only
        # commands are mocked here; test_shell_integration covers live tmux.
        sibling = subprocess.Popen(["/bin/sleep", "60"], env={"MOSSLAB_VIEW_PANE": "%17"})
        target = subprocess.Popen(["/bin/sleep", "60"], env={"MOSSLAB_VIEW_PANE": "%42"})
        for viewer in (sibling, target):
            self.addCleanup(viewer.wait, timeout=3)
            self.addCleanup(viewer.terminate)
        (self.home / "tmux").write_text(r"""#!/bin/sh
set -eu
case "$5" in
  list-clients)
    echo "$SIBLING|1"
    if test -f "$HOME/view"; then echo "$TARGET|1"; fi ;;
  list-panes)
    n=1
    if test -f "$HOME/view"; then n=2; fi
    echo "$2|4567|\$0|900|$n|@0|%17|812|0|1|1|0|0|80|20|0|1"
    echo "$2|4567|\$0|900|$n|@5|%42|834|31|1|1|0|0|80|20|0|1" ;;
  *) exit 1 ;;
esac
""")
        self.env.update(SIBLING=str(sibling.pid), TARGET=str(target.pid))
        pane = dict(MOSSLAB_TMUX=str(sock) + ",4567,0", MOSSLAB_TMUX_PANE="%42")
        status = self.call("status")
        self.assertIn("Shell 32", status["diagnostics"]["session"])
        # No conflicting lane, pane or server identity may send a request.
        self.outcome(self.hook("pwd", lane=0, pane_env=pane))
        self.outcome(self.hook("pwd", lane=31, pane_env=dict(pane, TMUX_PANE="%17")))
        self.outcome(self.hook("pwd", lane=31, pane_env=dict(pane, TMUX=str(sock) + ",4568,0")))
        self.assertFalse(self.call("status")["pending"])
        pending = self.hook("pwd", lane=31, pane_env=pane)
        code = self.pending()
        self.assertEqual(self.call("status")["pending"][0]["lane"], 31)
        wait_for(lambda: any("同意"+code in text for text in self.notices()))
        (self.home / "view").touch()
        self.outcome(pending)
        self.assertEqual(self.call("status")["history"][0]["decision"], "交回 Codex")

    def test_reconnect_returns_unanswered_approval_to_codex_and_invalidates_code(self):
        self.pair()
        proc = self.hook("pwd")
        code = self.pending()
        wait_for(lambda: any("同意"+code in text for text in self.notices()))
        self.desktop(True)
        self.outcome(proc)
        status = self.call("status")
        self.assertFalse(status["pending"])
        self.assertEqual(status["history"][0]["decision"], "交回 Codex")
        self.desktop(False)
        next_proc = self.hook("ls")
        next_code = self.pending()
        self.message("同意"+code)
        wait_for(lambda: any("已处理或已过期" in text for text in self.notices()))
        self.assertIsNone(next_proc.poll())
        self.message("拒绝"+next_code)
        self.outcome(next_proc, "deny")

    def test_unknown_session_and_reconnect_before_send_stay_local(self):
        import fcntl
        self.pair()
        self.outcome(self.hook("pwd", lane=9))
        self.assertIn("无法核实", self.call("status")["diagnostics"]["hook"])
        with (self.folder/"outbound.lock").open("a") as lock:
            fcntl.flock(lock, fcntl.LOCK_EX)
            proc = self.hook("pwd")
            code = self.pending()
            self.desktop(True)
        self.outcome(proc)
        self.assertFalse(any(code in text for text in self.notices()))
        self.assertFalse(self.call("status")["pending"])

    def test_burst_same_turn_ack_and_other_hooks_share_sender(self):
        self.pair()
        wait_for(self.notices)
        (self.folder/"busy-test").touch()
        first = self.hook("pwd")
        one = self.pending()
        wait_for(lambda: any(one in msg for msg in self.notices()))
        self.message("同意" + one, context="fresh")
        wait_for((self.folder/"sending").exists)
        self.outcome(first, "allow")
        # Even identical commands in one turn must each have a separate target.
        procs = [self.hook("ls") for _ in range(3)]
        def approvals():
            return [msg for msg in self.notices() if "单次审批" in msg]
        wait_for(lambda: len(approvals()) >= 4 or (self.folder/"collision").exists())
        self.assertFalse((self.folder/"collision").exists())
        pending = self.call("status")["pending"]
        codes = {row["code"] for row in pending}
        self.assertEqual(len(codes), 3)
        wait_for(lambda: all("已提交" in row.get("delivery", "")
                             for row in self.call("status")["pending"]))
        for code in codes:
            self.assertEqual(sum("同意" + code in msg for msg in approvals()), 1)
        self.assertEqual((self.folder/"contexts").read_text().splitlines(), ["synthetic"]+["fresh"]*3)
        # In a single poll batch, all decisions are committed before any
        # acknowledgement leaves the listener.
        with (self.folder / "inbox").open("a") as stream:
            stream.write("".join(json.dumps(dict(text="拒绝"+code, sender="owner", context="fresh",
                                                  id=str(100+i)))+"\n" for i, code in enumerate(codes)))
        for proc in procs:
            self.outcome(proc, "deny")
        receipt = wait_for(lambda: next((x for x in self.notices() if "已收到「拒绝" in x), None))
        for code in codes:
            self.assertIn("拒绝 " + code, receipt)
        self.assertEqual(sum("已收到「拒绝" in x for x in self.notices()), 1)

    def test_revocation_during_backoff_cancels_retry(self):
        self.pair()
        (self.folder/"limit-once").touch()
        proc = self.hook("pwd")
        code = self.pending()
        wait_for(lambda: any("等待重试" in row.get("delivery", "") for row in self.call("status")["pending"]))
        self.call("disable")
        self.outcome(proc)
        self.assertEqual(self.call("status")["history"][0]["delivery"], "未发送")
        self.assertFalse(any("同意" + code in msg for msg in self.notices()))

    def test_transient_poll_and_rate_limit_do_not_drop_next_request(self):
        self.pair()
        (self.folder/"transient").touch()
        wait_for(lambda: "轮询中断" in self.call("status")["diagnostics"]["poll"])
        self.assertTrue(self.call("status")["online"])
        (self.folder/"limit-once").touch()
        proc = self.hook("pwd")
        code = self.pending()
        wait_for(lambda: any("同意" + code in msg for msg in self.notices()))
        self.assertEqual(sum("同意" + code in msg for msg in self.notices()), 1)
        self.message("拒绝" + code)
        self.outcome(proc, "deny")

    def test_revoked_while_waiting_for_sender(self):
        import fcntl
        self.pair()
        wait_for(self.notices)
        with (self.folder/"outbound.lock").open("a") as lock:
            fcntl.flock(lock, fcntl.LOCK_EX)
            proc = self.hook("pwd")
            code = self.pending()
            self.call("disable")
        self.outcome(proc)
        self.assertFalse(any("同意" + code in msg for msg in self.notices()))

    def test_escalated_pwd_and_native_compound_request(self):
        self.pair()
        status = self.call("status")
        self.assertTrue(status["nativeAvailable"])
        self.assertFalse(status["native"])
        # Codex 0.180 adds sandbox_permissions to explicitly escalated requests.
        tool = dict(command="pwd", description="DO_NOT_SEND", sandbox_permissions="require_escalated")
        proc = self.hook(tool_input=tool)
        first = self.pending()
        self.message("同意 " + first)
        self.outcome(proc, "allow")

        # A sandbox retry can contain a whole sequence. Preserve the full text
        # and answer exactly once for the original PermissionRequest.
        command = ("ls -la demo; sha256sum plots/sample.pdf demo/sample.pdf original/sample.pdf; "
                   "head -3 stats/variance.tsv; wc -l stats/values.tsv; "
                   "mutool draw -F txt -o - demo/sample.pdf")
        tool["command"] = command
        self.outcome(self.hook(tool_input=tool))
        self.assertFalse(any(command in text for text in self.notices()))
        self.assertTrue(self.call("enable", native=True)["ok"])
        self.assertTrue(self.call("status")["native"])
        proc = self.hook(tool_input=tool)
        ident = self.pending()
        self.assertNotEqual(ident, first)
        self.assertEqual(len(self.call("status")["pending"]), 1)
        wait_for(lambda: any(ident in text and command in text for text in self.notices()))
        self.message("待审批")
        wait_for(lambda: sum(ident in text and command in text for text in self.notices()) >= 2)
        self.assertNotIn("DO_NOT_SEND", "".join(self.notices()))
        self.message("同意 " + first)  # an old decision cannot resolve a later request
        self.message("拒绝 " + ident)
        self.outcome(proc, "deny")
        self.assertFalse(self.call("status")["pending"])

    def test_native_file_requests_and_patch(self):
        self.pair()
        self.assertTrue(self.call("enable", native=True)["ok"])
        patch = "*** Begin Patch\n*** Update File: demo.txt\n@@\n-old title\n+新标题\n*** End Patch"
        for tool, command, reply, decision in (
            ("Bash", "touch demo.txt", "同意", "allow"),
            ("Bash", "rm demo.txt", "拒绝", "deny"),
            ("apply_patch", patch, "拒绝", "deny"),
        ):
            with self.subTest(tool=tool, decision=decision):
                proc = self.hook(tool_name=tool, tool_input={"command": command})
                ident = self.pending()
                wait_for(lambda: any(ident in text and command in text.replace("\n│ ", "\n")
                                     for text in self.notices()))
                self.message(reply + " " + ident)
                self.outcome(proc, decision)
                self.assertFalse(self.call("status")["pending"])
        self.assertFalse((self.project / "demo.txt").exists())

    def test_native_query_never_truncates_an_operation(self):
        self.pair()
        self.assertTrue(self.call("enable", native=True)["ok"])
        cmds = ["echo " + letter * 1760 + "; pwd" for letter in "AB"]
        a = self.hook(cmds[0])
        first = self.pending()
        b = self.hook(cmds[1])
        wait_for(lambda: len(self.call("status")["pending"]) == 2)
        second, = [r["code"] for r in self.call("status")["pending"] if r["code"] != first]
        self.message("待审批")
        summary = wait_for(lambda: next((x for x in self.notices() if "还有其他申请" in x), None))
        self.assertLessEqual(len(summary.encode("utf-8")), 4096)
        self.assertIn(cmds[0], summary)
        self.assertNotIn(second, summary)
        self.assertNotIn("BBBBB", summary)
        self.message("拒绝 " + first)
        self.outcome(a, "deny")
        self.message("待审批")
        wait_for(lambda: sum(cmds[1] in x and second in x for x in self.notices()) >= 2)
        self.message("拒绝 " + second)
        self.outcome(b, "deny")

    def test_native_scope_and_revocation(self):
        self.pair()
        self.assertTrue(self.call("enable", native=True)["ok"])
        self.assertTrue(self.call("enable", slot=OTHER)["ok"])
        self.assertFalse(self.call("status", slot=OTHER)["native"])
        self.outcome(self.hook("touch separate.txt", slot=OTHER))
        self.assertNotIn("separate.txt", "".join(self.notices()))
        proc = self.hook("touch demo.txt")
        ident = self.pending()
        self.assertFalse(self.call("status", slot=OTHER)["pending"])
        self.assertTrue(self.call("enable", native=False)["ok"])
        self.message("同意 " + ident)
        self.outcome(proc)
        status = self.call("status")
        self.assertTrue(status["enabled"])
        self.assertFalse(status["native"])
        self.assertFalse(status["pending"])
        self.outcome(self.hook("touch demo.txt"))

    def test_native_unsafe_inputs_stay_local_without_disclosure(self):
        self.pair()
        self.assertTrue(self.call("enable", native=True)["ok"])
        initial = self.call("status")["diagnostics"]["hook"]
        cmd = "echo CANARY_57"
        for change in (
            dict(tool_input=dict(command=cmd, unknown=True)),
            dict(tool_input=dict(command=cmd, sandbox_permissions="with_additional_permissions")),
            dict(command="curl -H 'Authorization: Bearer CANARY_57' https://example.invalid"),
            dict(command=cmd + "字" * 600),  # over 1800 bytes, under 1800 characters
            dict(command=cmd + "\x1b[2J"),
            dict(command=cmd + "\u202e"),
            dict(command=cmd, cwd=str(self.home)),
            dict(command=cmd, networkApprovalContext={}),
            dict(tool_input=dict(command=cmd, description="network-access example.invalid")),
        ):
            with self.subTest(change=repr(change)[:80]):
                self.outcome(self.hook(**change))
                status = self.call("status")
                self.assertFalse(status["pending"] or status["history"])
                self.assertNotEqual(status["diagnostics"]["hook"], initial)
                self.assertNotIn("CANARY_57", json.dumps(status))
        self.outcome(self.hook(cmd, hook_event_name="PreToolUse"))
        self.assertNotIn("CANARY_57", "".join(self.notices()))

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

    def test_shortcodes_are_scoped_and_no_target_is_guessed(self):
        self.pair()
        self.assertTrue(self.call("status")["quickReplies"])
        self.call("enable", slot=OTHER)
        a, b = self.hook(), self.hook("pwd", slot=OTHER)
        first, second = self.pending(), self.pending(OTHER)
        self.assertRegex(first, r"^[0-9]{4}$")
        self.assertRegex(second, r"^[0-9]{4}$")
        self.assertGreaterEqual(sum(x != y for x,y in zip(first, second)), 2)
        self.assertNotEqual(sorted(first), sorted(second))
        internal = self.call("status")["pending"][0]["id"]
        body = wait_for(lambda: next((x for x in self.notices() if "同意" + first in x), None))
        self.assertIn("拒绝" + first, body)
        self.assertNotIn("session-", body)
        self.assertNotIn(internal, body)
        self.message("1")
        self.message("同意")
        self.message("同意" + second, sender="stranger")
        self.message("1", quote="456")  # no receipt issued
        self.message("同意" + first, quote="567")  # no fallback from invalid quote
        self.message("同意" + first[:-1] + str((int(first[-1]) + 1) % 10))
        self.message("拒绝" + first)
        self.outcome(a, "deny")
        self.assertIsNone(b.poll())
        self.message("同意" + first)  # stale code, only one other request pending
        self.message("2")
        self.message("拒绝")
        self.message("同意" + second)
        self.outcome(b, "allow")
        c = self.hook()
        third = self.pending()
        self.assertNotIn(third, (first, second))
        old = self.call("status")["pending"][0]["id"]
        self.assertEqual(len(old), 10)
        self.message("拒绝 " + old)
        self.outcome(c, "deny")

    def test_quoted_original_only_and_duplicate_receipts(self):
        self.pair()
        control = self.folder / "fixture-receipt"
        def sent(mid):
            db = sqlite3.connect(self.folder/"mobile.sqlite3")
            try:
                return db.execute("SELECT request_id FROM approval_receipts WHERE mid=?", (mid,)).fetchone()
            finally:
                db.close()
        self.call("enable", slot=OTHER)
        control.write_text("701")
        a = self.hook()
        first = self.pending()
        self.assertTrue(wait_for(lambda: sent("701"))[0])
        control.write_text("702")
        b = self.hook("pwd", slot=OTHER)
        second = self.pending(OTHER)
        self.assertTrue(wait_for(lambda: sent("702"))[0])
        control.write_text("703")
        self.message("待审批")
        self.assertIsNone(wait_for(lambda: sent("703"))[0])
        self.assertTrue(any(first in x and second in x for x in self.notices()))
        control.write_text("")
        self.message("1", quote="703")
        self.message("同意", quote="701", sender="impostor")
        self.message("同意", quote="702", mid="890")
        self.message("1", quote="701", mid="890")
        self.outcome(b, "allow")
        self.assertIsNone(a.poll())
        self.message("1", quote="702")
        self.message("2", quote="701")
        self.outcome(a, "deny")
        # The hook can finish before the listener submits its acknowledgement.
        # Only change the transport's next fake receipt once that send is over.
        wait_for(lambda: any("已收到「拒绝 " + first in x for x in self.notices()))
        control.write_text("704")
        c = self.hook()
        code = self.pending()
        self.assertTrue(wait_for(lambda: sent("704"))[0])
        d = self.hook("pwd", slot=OTHER)
        extra = self.pending(OTHER)
        wait_for(lambda: sent("704") == (None,))
        control.write_text("")
        self.message("1", quote="704")
        self.message("拒绝" + code)
        self.message("拒绝" + extra)
        self.outcome(c, "deny")
        self.outcome(d, "deny")

    def test_unforwarded_and_missing_hook_have_distinct_diagnostics(self):
        self.pair()
        info = self.call("status")["diagnostics"]
        self.assertIn("/hooks", info["hook"])
        self.assertIn("入队 0 条", info["delivery"])
        self.outcome(self.hook("ls && echo PRIVATE_CONTENT"))
        status = self.call("status")
        self.assertEqual(status["pending"], [])
        self.assertIn("白名单", status["diagnostics"]["delivery"])
        self.message("待审批")
        wait_for(lambda: any("白名单" in text for text in self.notices()))
        self.assertNotIn("PRIVATE_CONTENT", json.dumps(self.notices())+json.dumps(status))
        self.env.pop("MOSSLAB_PROJECT_ROOT")
        self.outcome(self.hook("pwd"))
        self.assertEqual(self.call("status")["pending"], [])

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
            ref = {"ref_msg":{"svr_id":data["quote"]}} if "quote" in data else {}
            msgs.append(dict(message_id=data["id"], from_user_id="owner@im.wechat",
                to_user_id="bot@im.bot", group_id="", session_id="", message_type=1,
                message_state=2, delete_time_ms=0, context_token="private-context",
                item_list=[dict(type=1, is_completed=True, msg_id="v1:"+data["id"],
                                button_item_list=[], at_bot_username_list=[],
                                text_item={"text":data["text"]}, **ref)]))
        return dict(msgs=msgs,get_updates_buf=str(len(rows)))
    assert endpoint == "sendmessage"
    with (folder/"outbox").open("a") as log:
        print(json.dumps(payload["msg"]["item_list"][0]["text_item"]["text"]),file=log)
    return {"message_id":"18446744073709551614" if "Codex 单次审批" in payload["msg"]["item_list"][0]["text_item"]["text"] else "99999"}
'''
        self.assertIn("error", self.call("enable"))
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
        wait_for(lambda: any(ident in x for x in self.notices()))
        self.message("1", quote="18446744073709551614")
        self.outcome(proc,"allow")
        status = self.call("status")
        self.assertTrue(status["contact"])
        self.assertIn("已提交",status["diagnostics"]["outbound"])
        self.assertIn("已同意一次",status["diagnostics"]["hook"])
        for secret in ("private-context","owner@im.wechat","synthetic-secret"):
            self.assertNotIn(secret,json.dumps(status))

    def test_timeout_and_expired_login(self):
        self.pair()
        p=self.hook()
        ident=self.pending()
        db=sqlite3.connect(self.folder/"mobile.sqlite3")
        with db:
            expired = db.execute("UPDATE requests SET expires=0 WHERE id=(SELECT id FROM approval_codes WHERE code=?)",
                                 (ident,))
            self.assertEqual(expired.rowcount, 1)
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
