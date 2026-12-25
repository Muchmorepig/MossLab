"""Real hook processes and listener, with an offline, instrumented iLink mailbox."""
import json
import unittest
from unittest.mock import patch

import test_mobile_approval as fixture


TRANSPORT = fixture.TRANSPORT + '''
read_batch = receive

def receive(account, cursor, report=None):
    cursor, messages = read_batch(account, cursor, report)
    if any("quote" in msg for msg in messages):
        Path(__file__).with_name("quote-polled").touch()
    return cursor, messages

def send(account, context, text):
    folder = Path(__file__).parent
    # Simulate a refusal on reuse only for the designated test context.
    if context == "one-reply":
        if (folder / "used").exists():
            raise IlinkError("微信服务拒绝了请求（-2）")
        (folder / "used").touch()
    # A second attempt would succeed and appear in deliveries, making any
    # automatic retry distinguishable from a later, explicit user query.
    failed = folder / "failed-once"
    if context == "fail-second" and "ls -lah" in text and not failed.exists():
        failed.touch()
        error = IlinkError("微信服务请求超时")
        error.query_recoverable = True
        raise error
    mid = str(time.time_ns())
    with (folder / "deliveries").open("a") as out:
        print(json.dumps(dict(context=context, text=text, mid=mid)), file=out)
    # The phone can display the message before the HTTPS response arrives.
    deadline = time.monotonic() + 4
    while "pwd" in text and (folder / "hold-receipt").exists():
        if time.monotonic() >= deadline:
            raise IlinkError("未在测试回执返回前收到引用")
        time.sleep(.02)
    return mid
'''


class ApprovalSequenceTest(unittest.TestCase):
    def setUp(self):
        self.client = fixture.ApprovalTest()
        self.client.setUp()
        self.addCleanup(self.client.doCleanups)
        with patch.object(fixture, "TRANSPORT", TRANSPORT):
            self.client.pair()
        fixture.wait_for(self.deliveries)  # initial 待审批 query has been answered

    def deliveries(self):
        path = self.client.folder / "deliveries"
        return [json.loads(x) for x in path.read_text().split("\n")[:-1]] if path.exists() else []

    def first_reply(self, context):
        return fixture.wait_for(lambda: next((m for m in self.deliveries() if m["context"] == context), None))

    def answer_first(self, context, verb):
        client = self.client
        first = client.hook("pwd")
        one = client.pending()
        fixture.wait_for(lambda: any("同意" + one in m["text"] for m in self.deliveries()))
        client.message(verb + one, context=context)
        client.outcome(first, "allow" if verb == "同意" else "deny")
        return one, client.hook("ls -lah")

    def test_next_hook_precedes_standalone_confirmation(self):
        client = self.client
        one, second = self.answer_first("one-reply", "同意")
        reply = self.first_reply("one-reply")
        self.assertIn("ls -lah", reply["text"])
        two = client.pending()
        self.assertNotEqual(one, two)
        self.assertIn("拒绝" + two, reply["text"])
        client.message("拒绝" + two, context="second-answer")
        client.outcome(second, "deny")

    def failed_followup(self):
        _, second = self.answer_first("fail-second", "拒绝")
        fixture.wait_for((self.client.folder / "failed-once").exists)
        return second, self.client.pending()

    def test_failed_followup_waits_for_query_without_automatic_resend(self):
        client = self.client
        second, code = self.failed_followup()
        client.message("待审批", context="query")
        summary = self.first_reply("query")
        self.assertIn("ls -lah", summary["text"])
        self.assertIn("同意" + code, summary["text"])
        self.assertIn("拒绝" + code, summary["text"])
        self.assertEqual([m for m in self.deliveries() if "ls -lah" in m["text"]], [summary])
        client.message("同意" + code, context="recovered")
        client.outcome(second, "allow")

    def test_revoked_followup_cannot_be_retrieved_or_approved(self):
        client = self.client
        second, code = self.failed_followup()
        self.assertTrue(client.call("disable")["ok"])
        client.outcome(second)
        client.message("待审批", context="after-disable")
        self.assertIn("暂无待审批", self.first_reply("after-disable")["text"])
        client.message("同意" + code, context="stale")
        self.first_reply("stale")
        self.assertFalse(any("ls -lah" in m["text"] for m in self.deliveries()))
        history = client.call("status")["history"]
        self.assertEqual([row["decision"] for row in history if row["code"] == code], ["已撤销"])

    def test_fast_quote_arrives_before_send_returns_receipt(self):
        client = self.client
        gate = client.folder / "hold-receipt"
        gate.touch()
        try:
            proc = client.hook("pwd")
            original = fixture.wait_for(lambda: next((m for m in self.deliveries() if "pwd" in m["text"]), None))
            client.message("1", quote=original["mid"], context="fast-quote")
            fixture.wait_for((client.folder / "quote-polled").exists)
            self.assertIsNone(proc.poll())
        finally:
            gate.unlink()
        client.outcome(proc, "allow")

    def test_reconnect_does_not_wait_for_in_flight_receipt(self):
        client = self.client
        gate = client.folder / "hold-receipt"
        gate.touch()
        try:
            proc = client.hook("pwd")
            card = fixture.wait_for(lambda: next((m for m in self.deliveries() if "pwd" in m["text"]), None))
            client.desktop(True)
            proc.wait(timeout=2)  # simulated HTTPS is still waiting on the gate
            client.outcome(proc)
            status = client.call("status")
            self.assertFalse(status["pending"])
            self.assertEqual(status["history"][0]["decision"], "交回 Codex")
        finally:
            gate.unlink()
        client.message("1", quote=card["mid"], context="too-late")
        self.first_reply("too-late")
        self.assertEqual(client.call("status")["history"][0]["decision"], "交回 Codex")

    def test_no_duplicate_reminder_and_original_cannot_be_replayed(self):
        client = self.client
        first = client.hook("pwd")
        second = client.hook("ls -lah data")

        def submitted():
            pending = client.call("status")["pending"]
            if len(pending) == 2 and all("已提交" in row.get("delivery", "") for row in pending):
                return {row["command"]: row["code"] for row in pending}

        codes = fixture.wait_for(submitted)
        one, two = codes["pwd"], codes["ls -lah data"]
        self.assertNotEqual(one, two)
        for code in (one, two):
            self.assertRegex(code, r"^[0-9]{4}$")
            self.assertEqual(sum("同意" + code in m["text"] for m in self.deliveries()), 1)
        client.message("同意" + one, context="after-first")
        client.outcome(first, "allow")
        original, = [m for m in self.deliveries() if "同意" + two in m["text"]]
        client.message("2", quote=original["mid"], context="after-second")
        client.outcome(second, "deny")
        receipt = self.first_reply("after-second")
        self.assertIn("已收到「拒绝 " + two, receipt["text"])
        self.assertEqual(sum("ls -lah data" in m["text"] for m in self.deliveries()), 1)
        self.assertFalse(any(m["context"] == "after-first" for m in self.deliveries()))

        third = client.hook("date")
        three = client.pending()
        client.message("1", quote=original["mid"], context="replay")
        self.first_reply("replay")
        self.assertEqual([row["code"] for row in client.call("status")["pending"]], [three])
        client.message("拒绝" + three, context="last-answer")
        client.outcome(third, "deny")


if __name__ == "__main__":
    unittest.main()
