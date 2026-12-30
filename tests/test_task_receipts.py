"""No real account or socket: check the exact association with a queued message."""
import unittest
from unittest.mock import patch
import test_wechat_tasks as fixture

tasks = fixture.tasks
a = fixture.a


class CompletionTests(unittest.TestCase):
    setUp = fixture.TasksTest.setUp
    send = fixture.TasksTest.send

    def setup_task(self):
        tasks.configure(self.db, self.pane["slot"], True, True)
        self.assertIn("已接收", self.send("任务 只在终端显示此内容"))
        mid = self.rpc.items[-1]["clientUserMessageId"]
        self.turn = dict(status="completed", items=[
            dict(type="userMessage", clientId=mid, content="private"),
            dict(type="agentMessage", text="secret data")])
        guard = patch("codex_socket.latest_turns", return_value=[self.turn])
        self.latest = guard.start()
        self.addCleanup(guard.stop)
        return mid

    def test_opt_in_and_no_content(self):
        self.send("任务 私密问题")
        self.assertIsNone(a.read(self.db, tasks.TRACKING))
        mid = self.setup_task()
        pane, notice = tasks.finished_tasks(self.db, "now")
        self.assertEqual(pane, self.pane)
        self.assertIn(mid[:8], notice)
        self.assertIn("本轮已完成", notice)
        for text in ("private", "secret", "只在终端", self.pane["root"]):
            self.assertNotIn(text, notice)
        self.assertIsNone(tasks.finished_tasks(self.db, "now"))
        self.assertIn("本轮已完成", self.send("任务状态"))

    def test_never_infer_from_queue_or_idle(self):
        self.setup_task()
        self.rpc.user["status"] = {"type": "idle"}
        self.rpc.items.clear()
        self.turn["status"] = "inProgress"
        self.assertIsNone(tasks.finished_tasks(self.db, "now"))
        self.turn["status"] = "failed"
        self.latest.return_value = [self.turn, self.turn]
        self.assertIsNone(tasks.finished_tasks(self.db, "now"))
        self.latest.return_value = [self.turn]
        self.assertIn("本轮失败", tasks.finished_tasks(self.db, "now")[1])

    def test_receipt_is_session_and_binding_scoped(self):
        self.setup_task()
        self.assertIsNone(tasks.finished_tasks(self.db, "other"))
        a.put(self.db, tasks.PANE, dict(self.pane, since=1))
        self.assertIsNone(tasks.finished_tasks(self.db, "now"))
        a.put(self.db, tasks.PANE, self.pane)
        tasks.configure(self.db, self.pane["slot"], True, False)
        self.assertIsNone(tasks.finished_tasks(self.db, "now"))
        self.assertIsNone(a.read(self.db, tasks.TRACKING))
        self.assertIsNone(a.read(self.db, tasks.NOTIFY))

    def test_unrelated_message_never_matched(self):
        self.setup_task()
        self.turn["items"][0]["clientId"] = "desktop"
        self.assertIsNone(tasks.finished_tasks(self.db, "now"))
        self.send("取消排队")
        self.assertEqual(a.read(self.db, tasks.TRACKING), [])


if __name__ == "__main__":
    unittest.main()
