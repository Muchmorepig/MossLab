"""Exercise project revisions, reviewed changes, and research notes on both backends."""
import argparse
from concurrent.futures import ThreadPoolExecutor
from contextlib import closing
import json
from pathlib import Path
import sqlite3
import tempfile

from native_smoke import request
from storage_smoke import serve


def run(folder, python):
    db_path = folder / "workspace.sqlite3"
    with closing(sqlite3.connect(db_path)) as db:
        db.executescript("""
            CREATE TABLE project(id INTEGER PRIMARY KEY, name TEXT NOT NULL UNIQUE);
            INSERT INTO project VALUES(7,'旧课题');
            CREATE TABLE project_brief(project INTEGER PRIMARY KEY, direction TEXT NOT NULL,
                plan TEXT NOT NULL, datasets TEXT NOT NULL, revision INTEGER NOT NULL);
            CREATE TABLE project_memory(project INTEGER PRIMARY KEY, memory TEXT NOT NULL, revision INTEGER NOT NULL);
            INSERT INTO project_brief VALUES(7,'旧方向','旧计划','样本',3);
            INSERT INTO project_memory VALUES(7,'旧约定',5);
        """)
    path = "/api/research/project-state"
    blank = dict(schema=1, enabled=True, notes=[], suggestions=[])

    def call(action="read", project=7, expect=200, **extra):
        status, raw = request(base, path, dict(project=project, action=action, **extra), {"Origin": base})
        assert status == expect, (status, raw[:200])
        return json.loads(raw)

    with serve(folder, python) as (api, base):
        initial = call()
        assert initial["revision"] == 0 and initial["data"] is None
        prior = {row["kind"]: row for row in initial["history"]}
        assert len(initial["history"]) == 2 and prior["brief"]["revision"] == 3
        assert prior["memory"]["revision"] == 5
        saved = call("history", id=prior["brief"]["id"])
        assert saved["content"] == dict(direction="旧方向", plan="旧计划", datasets="样本")
        assert call("history", id=prior["memory"]["id"])["content"] == {"memory": "旧约定"}
        other = api("projects", name="其他课题")["id"]
        assert call(project=other) == {"revision": 0, "data": None, "history": []}
        call("history", project=other, id=prior["brief"]["id"], expect=400)
        call("read", project=123456, expect=400)
        call("delete", expect=400)
        assert request(base, path, {"project": 7, "action": "read"}, {"Origin": "https://example.org"})[0] == 403
        for invalid in [None, False, -1, "1", 0.5, 2**53]:
            call("write", revision=invalid, data=blank, expect=400)
        for invalid in [None, {}, dict(blank, schema=True), dict(blank, schema=2), dict(blank, enabled=1),
                        dict(blank, notes="bad"), dict(blank, suggestions=[False])]:
            call("write", revision=0, data=invalid, expect=400)
        call("write", revision=0, data=dict(blank, notes=[{"body": "a" * (4 * 1024**2)}]), expect=413)
        assert call() == initial

        # The first two clients may have opened the project before any snapshot existed.
        draft = dict(blank, suggestions=[{"text": "待确认草稿"}])
        for rev in (0, 1):
            choices = [dict(draft, notes=[{"text": f"个人研究笔记{i}"}]) for i in (1, 2)]

            def save(data):
                return request(base, path, dict(project=7, action="write", revision=rev, data=data))[0]

            with ThreadPoolExecutor(max_workers=2) as workers:
                statuses = list(workers.map(save, choices))
            assert sorted(statuses) == [200, 409], statuses
            current = choices[statuses.index(200)]
            assert call() == dict(revision=rev + 1, data=current, history=initial["history"])

        archives = Path(api("storage", 7)["folder"]) / "memory"
        approved = dict(current, suggestions=[])
        proposal = dict(project=7, revision=3, **saved["content"], source="采纳建议 · 对话 12",
                        state=dict(revision=2, data=approved))
        proposal["plan"] = "新版计划"
        # Reject either stale revision before touching the approved copy, history or drafts.
        for change in [dict(revision=2), dict(state=dict(revision=1, data=approved))]:
            status, _ = request(base, "/api/research/brief", {**proposal, **change})
            assert status == 409
            assert call() == dict(revision=2, data=current, history=initial["history"])
            assert api("index", 7)["brief"]["plan"] == "旧计划"
            assert "新版计划" not in (archives / "课题概况.md").read_text(encoding="utf-8")

        result = api("brief", **proposal)
        assert result["state_revision"] == 3 and result["revision"] == 4
        assert result["history"][0]["source"] == proposal["source"]
        assert call(before=result["history"][0]["id"])["history"] == initial["history"]
        assert call() == dict(revision=3, data=approved, history=result["history"])
        assert "新版计划" in (archives / "课题概况.md").read_text(encoding="utf-8")
        # Restoring the old snapshot creates a new revision instead of erasing newer evidence.
        restored = api("brief", 7, revision=4, source="恢复早期计划", **saved["content"])
        assert restored["revision"] == 5 and len(restored["history"]) == 4
        assert api("brief", 7, revision=5, **saved["content"]) == restored
        memory = api("memory", 7, revision=5, memory="研究决定", state=dict(revision=3, data=blank))
        assert memory["revision"] == 6 and memory["state_revision"] == 4
        assert memory["history"][0]["source"] == "手动编辑"
        assert call("history", id=memory["history"][0]["id"])["content"] == {"memory": "研究决定"}
        assert api("memory", 7, revision=6, memory="研究决定")["history"] == memory["history"]
        assert call("history", id=prior["memory"]["id"])["content"] == {"memory": "旧约定"}
        assert call("history", id=result["history"][0]["id"])["content"]["plan"] == "新版计划"
        for record in archives.glob("*.md"):
            text = record.read_text(encoding="utf-8")
            assert "个人研究笔记" not in text and "待确认草稿" not in text
        call("write", revision=4, data=approved)
        end = call()
        assert end["revision"] == 5 and end["data"] == approved
        assert call(project=other)["history"] == []
        status, raw = request(base, "/api/personal", {"action": "read"}, {"Origin": base})
        assert status == 200 and json.loads(raw) == {"revision": 0, "data": None}
        assert "个人研究笔记" not in json.dumps(api("workspace"), ensure_ascii=False)

    with serve(folder, python) as (api, base):
        assert call() == end
        assert api("index", 7)["brief"] == dict(saved["content"], revision=5)
        assert api("storage", 7)["memory"] == "研究决定"
        assert call(project=other) == {"revision": 0, "data": None, "history": []}
    print("PASS project history, migration, review atomicity, isolation, restart and concurrency")


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--python", action="store_true")
    with tempfile.TemporaryDirectory() as tmp:
        run(Path(tmp), parser.parse_args().python)
