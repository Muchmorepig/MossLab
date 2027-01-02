"""The phone can submit text to the selected Codex queue, never type into a PTY."""
import hashlib
import os
import sqlite3
import stat
import sys
import time
from types import SimpleNamespace
import unittest
from unittest.mock import patch

import test_mobile_approval as fixture

sys.path.insert(0, str(fixture.SRC))
import approval as a
import wechat_tasks as tasks
import wechat_ilink as wx


class SocketGuardTest(unittest.TestCase):
    def test_private_socket_and_codex_0180_alias(self):
        uid = os.geteuid()
        base = "/tmp/mosslab-sample"
        path = base + "/codex.sock"
        protected = f"/tmp/codex-daemon-{uid}"
        expected = protected + "/" + hashlib.sha256(os.fsencode(path)).hexdigest()
        def node(mode, owner=uid):
            return SimpleNamespace(st_mode=mode, st_uid=owner)
        files = {base: node(stat.S_IFDIR | 0o700), protected: node(stat.S_IFDIR | 0o700),
                 path: node(stat.S_IFSOCK | 0o600), expected: node(stat.S_IFSOCK | 0o600)}
        with patch.object(os, "lstat", side_effect=files.__getitem__), \
             patch.object(os.path, "realpath", side_effect=lambda x: x), \
             patch.object(os, "readlink", return_value=expected) as link:
            self.assertTrue(tasks.safe_socket(path))
            files[path] = node(stat.S_IFLNK | 0o777)
            self.assertTrue(tasks.safe_socket(path))
            link.return_value = protected + "/another"
            self.assertFalse(tasks.safe_socket(path))
            link.return_value = expected
            for bad in (node(stat.S_IFSOCK | 0o600, uid + 1), node(stat.S_IFLNK | 0o777),
                        node(stat.S_IFREG | 0o600), node(stat.S_IFSOCK | 0o666)):
                files[expected] = bad
                self.assertFalse(tasks.safe_socket(path))
            files[expected] = node(stat.S_IFSOCK | 0o600)
            files[protected] = node(stat.S_IFDIR | 0o755)
            self.assertFalse(tasks.safe_socket(path))


class RPC:
    def __init__(self, root):
        self.items = [{"id": "pc", "clientUserMessageId": "desktop"}]
        self.user = dict(id="user", threadSource="user", ephemeral=False,
                         canAcceptDirectInput=True, cwd=root,
                         environments=[dict(environmentId="local", cwd=root)],
                         status=dict(type="active", activeFlags=["waitingOnApproval"]))
        self.open = {"user": self.user, "summary": dict(self.user, id="summary", ephemeral=True)}
        self.calls = []
        self.lose_reply = False

    def __enter__(self):
        return self

    def __exit__(self, *args):
        pass

    def call(self, method, params):
        self.calls.append((method,params))
        if method == "thread/loaded/list":
            return {"data": list(self.open)}
        if method == "thread/read":
            assert params["includeTurns"] is False
            return {"thread":self.open[params["threadId"]]}
        assert params["threadId"] == "user"
        if method == "thread/queue/list":
            return {"data":list(self.items)}
        if method == "thread/queue/add":
            assert set(params)=={"threadId", "input", "clientUserMessageId"}
            item=dict(params, id=str(len(self.items)))
            self.items.append(item)
            if self.lose_reply:
                raise TimeoutError()
            return {"queuedSubmission":item}
        if method == "thread/queue/delete":
            target=params["queuedSubmissionId"]
            assert target != "pc"
            self.items=[x for x in self.items if x["id"]!=target]
            return {"deleted":True}
        raise AssertionError(method)


class TasksTest(unittest.TestCase):
    def setUp(self):
        db=self.db=sqlite3.connect(":memory:", isolation_level=None)
        self.addCleanup(db.close)
        db.executescript(a.SCHEMA)
        root="/tmp/demo project"
        self.rpc=RPC(root)
        self.pane=dict(slot=fixture.SLOT, root=root, socket="/tmp/mosslab-private/codex.sock",
                       since=int(time.time()*1000)-5000)
        db.execute("INSERT INTO projects VALUES(?,?)",(fixture.SLOT,root))
        a.put(db,"epoch","now")
        a.put(db,"account",dict(user_id="owner"))
        tasks.configure(db,fixture.SLOT,True)
        a.put(db,tasks.PANE,self.pane)
        for target, value in [("CodexSocket",self.rpc),("safe_socket",True)]:
            guard=patch.object(tasks,target,return_value=value)
            guard.start()
            self.addCleanup(guard.stop)
        self.seq=0

    def send(self,text,**extra):
        self.seq+=1
        msg=dict(text=text, sender="owner", context="test", id=str(self.seq),sent_ms=int(time.time()*1000))
        msg.update(extra)
        with a.transaction(self.db):
            result=a.handle_message(self.db,"now",msg)
        if isinstance(result,tasks.Action):
            return tasks.dispatch(self.db,"now",result)
        return result

    def test_existing_primary_keeps_task_target_across_workspace_upgrade(self):
        candidate = dict(self.pane, socket="/tmp/mosslab-next/codex.sock")
        with tasks.task_pane(self.db, candidate):
            self.assertEqual(a.read(self.db, tasks.PANE), self.pane)
        self.assertEqual(a.read(self.db, tasks.PANE), self.pane)
        with patch.object(tasks, "safe_socket", side_effect=lambda path: path == candidate["socket"]):
            with tasks.task_pane(self.db, candidate):
                self.assertEqual(a.read(self.db, tasks.PANE), candidate)
            self.assertIsNone(a.read(self.db, tasks.PANE))

    def test_owner_queue_and_cancel_only_own(self):
        prompt="请把图另存为 a.pdf；不要运行 $(exit) ; /exit"
        self.assertIn("已接收", self.send("任务 "+prompt))
        self.assertEqual(self.rpc.items[-1]["input"],[dict(type="text",text=prompt,text_elements=[])])
        self.assertIn("等待审批", self.send("任务状态"))
        self.assertIn("其中微信任务 1",self.send("任务状态"))
        self.assertIn("撤回",self.send("取消排队"))
        self.assertIn("没有可撤回",self.send("取消排队"))
        self.assertEqual([x["id"] for x in self.rpc.items],["pc"])
        self.assertNotIn(prompt,str(self.db.execute("SELECT * FROM state").fetchall()))
        self.rpc.user["status"]={"type":"idle"}
        self.rpc.items.clear()  # the local task has since completed
        self.assertIn("当前会话",self.send("任务：分析上次的结果"))
        self.assertEqual(self.rpc.items[-1]["input"][0]["text"],"分析上次的结果")

    def test_no_implicit_routing_or_retry(self):
        self.send("普通文字")
        self.send("任务 伪造",sender="other")
        self.send("任务 伪造",quote="1")
        self.send("任务 已过期",sent_ms=0)
        self.send("任务 无时间",sent_ms=None)
        self.send("任务 "+"界"*2100)
        self.send("同意")
        self.assertEqual(self.rpc.calls,[])
        self.rpc.open["other"]=dict(self.rpc.user,id="other")
        self.assertIn("无法唯一",self.send("任务 请处理"))
        del self.rpc.open["other"]
        self.rpc.user["cwd"]="/different"
        self.assertIn("无法唯一",self.send("任务 请处理"))
        self.rpc.user["cwd"]=self.pane["root"]
        self.rpc.lose_reply=True
        self.assertIn("未确认",self.send("任务 已提交",id="1000"))
        self.assertIsNone(self.send("任务 已提交",id="1000"))
        self.assertEqual(len(self.rpc.items),2)
        action=tasks.prepare(self.db,dict(text="任务状态"))
        a.revoke(self.db,fixture.SLOT)
        self.assertIn("已变化",tasks.dispatch(self.db,"now",action))
        self.assertIsNone(a.read(self.db,tasks.PANE))

    def test_transport_time_and_no_quote_or_shell(self):
        acc=dict(user_id="user",bot_id="bot")
        item=dict(type=1,text_item=dict(text="任务 新图"),create_time_ms="1798000000000")
        message=dict(from_user_id="user",to_user_id="bot",message_type=1,message_state=2,
                     message_id="123",context_token="ok",item_list=[item])
        self.assertEqual(wx._message(acc,message)["sent_ms"],1798000000000)
        item["ref_msg"]=dict(svr_id="222")
        self.assertIsNone(wx._message(acc,message))
        flags=["--no-daemon","--no-alt-screen","-c","hooks.PermissionRequest=[]","-C","/project","resume"]
        server,tui=tasks.split_args(flags)
        self.assertEqual(server,["-c","hooks.PermissionRequest=[]"])
        self.assertEqual(tui,["--no-alt-screen","-C","/project","resume"])


class SetupTest(unittest.TestCase):
    def test_install_one_receiver_and_revoke(self):
        c=fixture.ApprovalTest()
        c.setUp()
        self.addCleanup(c.doCleanups)
        c.pair()
        self.assertFalse(c.call("status")["tasks"])
        self.assertTrue(c.call("enable",tasks=True,native=True)["ok"])
        self.assertTrue(c.call("status")["tasks"])
        self.assertIn("error",c.call("enable",tasks=True,slot=fixture.OTHER))
        c.message("任务 仅当会话准备好后才能接收")
        fixture.wait_for(lambda:any("继续会话" in x for x in c.notices()))
        self.assertTrue(c.call("enable",tasks=True,native=False)["ok"])
        self.assertTrue(c.call("status")["tasks"])
        self.assertTrue(c.call("disable")["ok"])
        self.assertFalse(c.call("status")["tasks"])
        self.assertTrue(c.call("enable",tasks=True,slot=fixture.OTHER)["ok"])
        self.assertTrue(c.call("unbind")["ok"])
        self.assertFalse(c.call("status",slot=fixture.OTHER)["tasks"])
