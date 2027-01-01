"""Offline agenda storage and source boundary checks against either HTTP implementation."""
import argparse
from concurrent.futures import ThreadPoolExecutor
from contextlib import closing
import json
from pathlib import Path
import sqlite3
import tempfile

from storage_smoke import request, serve

PATH = "/api/research/agenda"


def run(folder, python):
    def post(action, status=200, pid=7, endpoint="agenda", **fields):
        code, raw = request(origin, "/api/research/" + endpoint, dict(project=pid, action=action, **fields),
                            {"Origin": origin})
        assert code == status, (action, code, raw[:200])
        return json.loads(raw)

    def one(rows, kind):
        row, = [r for r in rows if r["kind"] == kind]
        return row

    # A pre-upgrade project is valid. Source reads must not trigger migrations
    # of old hypotheses, change approved memory or inspect terminal files.
    database = folder / "workspace.sqlite3"
    with closing(sqlite3.connect(database)) as db, db:
        db.executescript("""
          CREATE TABLE project(id INTEGER PRIMARY KEY, name TEXT NOT NULL UNIQUE);
          INSERT INTO project VALUES(7,'研究议程旧课题');
          CREATE TABLE project_hypothesis(id INTEGER PRIMARY KEY, project INTEGER NOT NULL,
              content TEXT NOT NULL, UNIQUE(project,content));
          INSERT INTO project_hypothesis VALUES(10,7,'{broken');
        """)
        db.execute("INSERT INTO project_hypothesis VALUES(11,7,?)",
                   (json.dumps(dict(question="旧研究问题", reason="当时的依据", sources=["原始引文未授权"])),))
    scope = dict(results=True, hypotheses=True, notes=True, papers=False)
    data = dict(schema=1, mode=1, items=[], plans=[], scope=scope, interests="发育")
    empty = dict(data=None, revision=0)
    with serve(folder, python) as (api, origin):
        other = api("projects", name="另一课题")["id"]
        body = dict(action="sources", project=7)
        assert request(origin, PATH, body)[0] == 403
        assert request(origin, PATH, body, {"Origin": "https://example.org"})[0] == 403
        for pid in [False, "7", -1, 99999]:
            post("read", 400, pid)
        post("delete", 400)
        assert post("read") == post("read", pid=other) == empty
        for invalid in (dict(mode=True), dict(mode=4), dict(scope={}), dict(scope=dict(scope, notes=1)),
                        dict(schema=True), dict(schema=2), dict(items=None), dict(items=[42]), dict(plans={})):
            post("write", 400, data=dict(data, **invalid), revision=0)
        post("write", 400, data=data, revision=False)
        post("write", 413, data=dict(data, large="x" * 4194304), revision=0)
        assert post("read") == empty
        original = one(post("sources")["sources"], "hypothesis")
        assert original["ref"]["rationale"] == "当时的依据" and not original["created"]
        with closing(sqlite3.connect(database)) as db:
            assert not db.execute("SELECT * FROM hypothesis_record").fetchall()

        api("brief", 7, revision=0, direction="发育方向", datasets="分期样本", plan="验证表达趋势")
        api("brief", other, revision=0, direction="其他课题")
        api("memory", 7, revision=0, memory="禁止复制的记忆")
        api("chat-turn", 7, provider="ollama", model="test", base_url="http://127.0.0.1:11434",
            question="禁止复制的提问", reply="禁止复制的回答")
        api("import", 7, title="未授权的文献", fingerprint="doc1", source="https://doi.org/10.1234/Study", scope="摘要",
            body="文献内容" + "长" * 3500)
        doc, = api("index", 7)["documents"]
        location = dict(local=api("storage", 7)["folder"])
        note = dict(id="n1", title="已保存笔记", body="时间点对比", refs=[], updatedAt="2026-06-01T13:00:00Z")
        state = dict(schema=1, enabled=True, suggestions=[dict(text="禁止复制的建议")], notes=[note])
        post("write", endpoint="project-state", data=state, revision=0)
        entry = dict(title="核对分期", reminder="检查发育状态", category=1, when="比较组间差异",
                     recheck="表型不一致时", src=dict(quote="禁止复制的经验原文"), **{"except": ""})
        adopted = dict(entry, key="keep", paused=False, versions=[entry], grants=[], group=1)
        exp = dict(schema=1, mode=1, scope=[True] * 3, rows=[adopted, dict(adopted, paused=True, key="paused"),
            dict(adopted, versions=[], group=0, key="draft")])
        post("write", endpoint="experience", revision=0, data=exp)
        fingerprint = "sha256:" + "b" * 64
        result = dict(endpoint="results", location=location, question="两批数据一致吗？",
                      path="图表/不存在的图.pdf", input="table.tsv", input_fingerprint=fingerprint,
                      command="禁止复制的命令", note="第一版")
        r1, = post("save", **result)["records"]
        r2, _ = post("save", **dict(result, base=r1["id"], note="第二版"))["records"]
        h = dict(endpoint="hypothesis-history", question=r1["question"], prediction="方向一致",
                 counter="出现反转", results=[r1["id"]], base=0, token="v1")
        hid = post("save", **h)["saved_id"]
        evidence = dict(kind="result", ref=r1["id"], source="同一批样本", relation="partial", basis="部分重叠",
                        stance="refute", interpretation="后期不一致")
        paper = dict(evidence, kind="document", ref=doc["id"], quote="文献内容", locator="摘要", stance="support")
        review = dict(endpoint="evidence-reviews", hypothesis=hid, version=1, base=0, token="rev1",
                      title="需核对", decision="dissent", opinion="暂不支持", reason="样本有重叠",
                      unresolved="阶段是否一致？", evidence=[evidence, paper])
        post("save", **review)
        post("save", **dict(h, id=hid, base=1, reason="更正范围", token="v2", prediction="早期一致"))
        first = post("sources", scope=dict(scope, papers=True))
        rows = first["sources"]
        assert first["revision"] == 0 and not first["truncated"]
        assert len(rows) == len({r["id"] for r in rows}) == 9, rows
        assert {r["kind"] for r in rows} == {"hypothesis", "result", "brief", "review", "experience", "note"}
        assert original["id"] in {r["id"] for r in rows}  # migration preserves source identity
        assert not any(s in json.dumps(rows, ensure_ascii=False)
                       for s in ("其他课题", "禁止复制", "未授权", "文献内容", location["local"]))
        assert one(rows, "experience")["ref"]["key"] == "keep"
        assert one(rows, "note")["text"] == note["body"]
        assert one(rows, "brief")["created"]
        a, b = [r for r in rows if r["kind"] == "result"]
        assert a["group"] == b["group"] == fingerprint and a["ref"]["latest"] and not b["ref"]["latest"]
        assert a["ref"]["id"] == r2["id"] and b["ref"]["id"] == r1["id"]
        new, old = [r["ref"] for r in rows if r["kind"] == "hypothesis" and r["ref"]["id"] == hid]
        assert new["latest"] and not old["latest"] and old["results"] == [r1["id"]]
        v = one(rows, "review")["ref"]
        assert v["excluded"] == 1 and len(v["evidence"]) == 1 and not v["current"] and v["latest"]
        assert v["decision"] == "dissent" and v["opinion"] == review["opinion"]
        assert v["evidence"][0]["relation"] == "partial" and v["evidence"][0]["stance"] == "refute"

        saved = dict(data, items=[dict(title="问题一")], plans=[dict(title="方案")], scope=dict(scope, papers=True))
        assert post("write", revision=0, data=saved) == post("read") == dict(revision=1, data=saved)
        post("write", 409, revision=0, data=data)
        post("write", 413, revision=1, data=dict(saved, large="x" * 4194304))
        assert post("read") == dict(revision=1, data=saved)
        full = post("sources")
        assert full["truncated"] and full["revision"] == 1
        article = one(full["sources"], "paper")
        assert article["truncated"] and len(article["text"]) == 3000
        assert len(one(full["sources"], "review")["ref"]["evidence"]) == 2
        api("import", 7, title="同一篇文献的全文", fingerprint="doc2", source="https://doi.org/10.1234/study",
            scope="开放正文", body="另一段文字")
        papers = [r for r in post("sources")["sources"] if r["kind"] == "paper"]
        assert len(papers) == 2 and papers[0]["group"] == papers[1]["group"]
        assert post("read", pid=other) == empty and len(post("sources", pid=other)["sources"]) == 1

        def race(mode):
            value = dict(saved, mode=mode, scope=dict.fromkeys(scope, False))
            return request(origin, PATH, dict(project=7, action="write", revision=1, data=value), {"Origin": origin})[0]

        with ThreadPoolExecutor(max_workers=2) as writers:
            assert sorted(writers.map(race, (0, 2))) == [200, 409]
        assert post("sources") == dict(revision=2, sources=[], truncated=False)
        assert api("storage", 7)["memory"] == "禁止复制的记忆"
        final = post("read")

        # The per-kind bound must not silently hide skipped rows.
        temp = api("projects", name="只用于移除测试")["id"]
        notes = [dict(note, id=f"n{i}") for i in range(101)]
        post("write", pid=temp, endpoint="project-state", data=dict(state, notes=notes), revision=0)
        post("write", pid=temp, data=data, revision=0)
        many = post("sources", pid=temp)
        assert len(many["sources"]) == 100 and many["truncated"]
        # Exercise SQLite's cascade directly. There is no public project-delete route.
        with closing(sqlite3.connect(database)) as db, db:
            db.execute("PRAGMA foreign_keys=ON")
            db.execute("DELETE FROM project WHERE id=?", (temp,))
            assert not db.execute("SELECT * FROM project_agenda WHERE project=?", (temp,)).fetchall()
        post("read", 400, pid=temp)
        post("sources", 400, pid=temp)
        post("write", 400, pid=temp, data=data, revision=0)
        with closing(sqlite3.connect(database)) as db, db:
            db.execute("INSERT INTO project VALUES(?,?)", (temp, "新课题复用原编号"))
        assert post("read", pid=temp) == empty and not post("sources", pid=temp)["sources"]
        assert post("read") == final
    with serve(folder, python) as (_, origin):
        assert post("read") == final and post("read", pid=other) == empty
        assert post("sources")["sources"] == []
    print("PASS agenda storage, origin, migration, CAS, restart, scope and source provenance")


if __name__ == "__main__":
    parser = argparse.ArgumentParser()
    parser.add_argument("--python", action="store_true")
    with tempfile.TemporaryDirectory() as tmp:
        run(Path(tmp).resolve(), parser.parse_args().python)
