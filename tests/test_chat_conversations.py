"""Check multi-conversation migration, scoping and the readable project export."""
from pathlib import Path
import sqlite3
import sys
import tempfile
import unittest

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / "mosslab"))
import app
import research_store

SCHEMA = (ROOT / "mosslab/research.sql").read_text(encoding="utf-8")
TURN = dict(provider="ollama", model="demo", base_url="http://127.0.0.1:11434",
            question="第一行\n  第二行", reply="回答", api_key="never-save-this")


class Conversations(unittest.TestCase):
    def setUp(self):
        self.db = sqlite3.connect(":memory:")
        self.addCleanup(self.db.close)
        self.db.row_factory = sqlite3.Row
        self.db.executescript("PRAGMA foreign_keys=ON;" + app.SCHEMA + SCHEMA)
        with self.db:
            for name in ["研究课题", "另一个课题"]:
                self.db.execute("INSERT INTO project(name) VALUES(?)", (name,))

    def call(self, action, **fields):
        with self.db:
            return research_store.run(self.db, "/api/research/chat-" + action,
                                      {"project": 1, **fields}, app.field)

    def test_upgrade_and_restart(self):
        # Recreate pre-migration projects with existing turn IDs and metadata.
        self.db.executescript("""
            DELETE FROM project_chat_conversation;
            INSERT INTO project_chat_turn VALUES(73,1,'ollama','http://localhost','model','旧问题','旧回答');
            INSERT INTO personal_chat_turn VALUES(73,2);
            INSERT INTO chat_turn_service VALUES(73,8);
            INSERT INTO project_chat_turn VALUES(82,2,'ollama','http://localhost','other','其他','回答');
        """)
        self.db.executescript(SCHEMA)
        original = self.call("history")
        self.assertEqual(original["conversations"][0]["title"], "历史对话")
        turn, = original["turns"]
        self.assertEqual((turn["id"], turn["personal"], turn["service_id"]), (73, 2, 8))
        new = self.call("create")["conversation"]
        self.call("turn", conversation=new, **TURN)
        self.db.executescript(SCHEMA)
        self.assertEqual(self.call("history")["turns"], [turn])
        self.assertEqual(self.call("history", latest=True)["conversation"], new)
        self.assertEqual([item["id"] for item in self.call("recent")["turns"]], [73, 83])
        self.assertEqual(len(self.call("history")["conversations"]), 2)
        self.assertEqual(self.db.execute("PRAGMA foreign_key_check").fetchall(), [])

    def test_older_writer_after_original_conversation_deleted(self):
        first = self.call("history")["conversation"]
        second = self.call("create")["conversation"]
        self.call("turn", conversation=second, **TURN)
        self.call("delete", conversation=first)
        self.db.executescript(SCHEMA)
        self.assertEqual(len(self.call("history", latest=True)["conversations"]), 1)
        self.db.execute("INSERT INTO project_chat_turn VALUES(73,1,'ollama','http://localhost','model','旧版提问','旧版回答')")
        self.db.executescript(SCHEMA)
        recovered = self.call("history")
        self.assertGreater(recovered["conversation"], second)
        self.assertEqual([t["id"] for t in recovered["turns"]], [73])
        self.assertEqual(len(self.call("history", conversation=second)["turns"]), 1)

    def test_title_order_and_pagination(self):
        first = self.call("history")["conversation"]
        second = self.call("create")["conversation"]
        self.call("turn", conversation=second, **TURN)
        for i in range(51):
            self.call("turn", conversation=first, **dict(TURN, question="轮次 " + str(i)))
        page = self.call("history", latest=True)
        self.assertEqual(page["conversation"], first)
        self.assertEqual([(c["title"], c["count"]) for c in page["conversations"]],
                         [("轮次 0", 51), ("第一行 第二行", 1)])
        self.assertEqual(len(page["turns"]), 50)
        self.assertTrue(page["more"])
        previous = self.call("history", conversation=first, before=page["turns"][0]["id"])
        self.assertFalse(previous["more"])
        self.assertEqual([t["question"] for t in previous["turns"]], ["轮次 0"])
        self.assertNotIn(TURN["api_key"], "\n".join(self.db.iterdump()))

    def test_invalid_or_foreign_target(self):
        other = self.call("history", project=2)["conversation"]
        for invalid in [other, 0, True, -1, None, str(other), 2**63]:
            for action in ("turn", "history", "rename", "delete", "clear"):
                with self.subTest(action=action, conversation=invalid), self.assertRaises(ValueError):
                    self.call(action, conversation=invalid, title="错误", **TURN)
        first = self.call("history")["conversation"]
        for title in ["   ", "a\nb", "x"*81]:
            with self.assertRaises(ValueError):
                self.call("rename", conversation=first, title=title)
        self.assertEqual(self.call("recent")["turns"], [])
        self.assertEqual(self.call("recent", project=2)["turns"], [])

    def test_delete_clear_stale_replies(self):
        first = self.call("history")["conversation"]
        second = self.call("create")["conversation"]
        self.call("turn", **TURN)  # Existing clients only address the original.
        self.call("turn", conversation=second, personal=1, **TURN)
        self.call("clear", latest=True)
        self.assertFalse(self.call("history")["turns"])
        self.assertEqual(len(self.call("history", conversation=second)["turns"]), 1)
        self.call("delete", conversation=first)
        with self.assertRaises(ValueError):
            self.call("clear")
        deleted = self.call("delete", conversation=second)
        self.assertGreater(deleted["conversation"], second)
        self.assertEqual(len(deleted["conversations"]), 1)
        self.assertEqual(deleted["conversations"][0]["count"], 0)
        with self.assertRaises(ValueError):
            self.call("turn", conversation=second, **TURN)
        self.assertFalse(self.call("history", latest=True)["turns"])
        self.assertFalse(self.db.execute("SELECT * FROM personal_chat_turn").fetchall())

    def test_grouped_markdown(self):
        with tempfile.TemporaryDirectory() as tmp:
            with self.db:
                result = research_store.run(self.db, "/api/research/location",
                                            {"project": 1, "location": tmp}, app.field)
            path = Path(result["folder"]) / "memory" / "对话记录.md"
            first = self.call("history")["conversation"]
            self.call("turn", conversation=first, **dict(TURN, question="A1"))
            second = self.call("create")["conversation"]
            self.call("turn", conversation=second, **dict(TURN, question="B1"))
            self.call("turn", conversation=first, **dict(TURN, question="A2"))
            self.call("rename", conversation=first, title="自定义")
            text = path.read_text(encoding="utf-8")
            self.assertLess(text.index("自定义"), text.index("A1"))
            self.assertLess(text.index("A2"), text.index("B1"))
            self.assertNotIn(TURN["api_key"], text)
            self.call("delete", conversation=second)
            self.assertNotIn("B1", path.read_text(encoding="utf-8"))
            self.call("clear", conversation=first)
            self.assertEqual(path.read_text(encoding="utf-8"), "# 对话记录\n")
            self.assertEqual(self.call("history")["conversations"][0]["title"], "自定义")


if __name__ == "__main__":
    unittest.main()
