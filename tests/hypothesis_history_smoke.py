"""Exercise hypothesis revisions offline, using a disposable pre-upgrade project."""
import argparse
from concurrent.futures import ThreadPoolExecutor
from contextlib import closing
import json
from pathlib import Path
import sqlite3
import tempfile
from uuid import uuid4

from storage_smoke import request, serve


PATH = "/api/research/hypothesis-history"


def item(response, ident):
    match, = [entry for entry in response["items"] if entry["id"] == ident]
    return match


def run(folder, python):
    folder = folder.resolve()
    project = 7
    question = "不同峰集的发育趋势是否一致？"
    old = dict(question=question, reason="一张旧图", test="比较两个峰集", counter="方向相反",
               sources=[dict(id=3, title="旧文献", page="第 2 页", quote="保留原文")], method="规则整理")
    content = json.dumps(old, ensure_ascii=False)
    with closing(sqlite3.connect(folder / "workspace.sqlite3")) as db, db:
        db.executescript("""
            CREATE TABLE project(id INTEGER PRIMARY KEY, name TEXT NOT NULL UNIQUE);
            INSERT INTO project VALUES(7,'旧课题');
            CREATE TABLE project_hypothesis(id INTEGER PRIMARY KEY, project INTEGER NOT NULL,
                content TEXT NOT NULL, UNIQUE(project,content));
            INSERT INTO project_hypothesis VALUES(41,7,'{broken');
        """)
        db.execute("INSERT INTO project_hypothesis VALUES(42,7,?)", (content,))

    def post(body, expected=200, path=PATH):
        status, raw = request(origin, path, body, {"Origin": origin})
        assert status == expected, (path, expected, status, raw[:250])
        return json.loads(raw)

    query = dict(project=project, action="list")
    with serve(folder, python) as (api, origin):
        other = api("projects", name="独立课题")["id"]
        other_query = dict(query, project=other)
        assert request(origin, PATH, query)[0] == 403
        assert request(origin, PATH, query, {"Origin": "https://other.example"})[0] == 403
        post(dict(query, project=9999), 400)
        post(dict(query, action="delete"), 400)
        api("memory", project, revision=0, memory="已确认的决定")
        api("save-hypothesis", project, content=content)
        imported, = post(query)["items"]
        assert imported["legacy_id"] == 42 and imported["legacy_content"] == content
        initial, = imported["versions"]
        assert initial["version"] == 1 and initial["created"] is None and initial["author"] == ""
        assert initial["prediction"] == "" and initial["rationale"] == old["reason"]
        assert post(query)["items"] == [imported]
        # The legacy research notebook may still add notes after the first import.
        later = json.dumps(dict(old, prediction="旧预测"), ensure_ascii=False)
        api("save-hypothesis", project, content=later)
        migrated = post(query)
        assert len(migrated["items"]) == 2 and item(migrated, imported["id"]) == imported
        assert any(row["versions"][0]["prediction"] == "旧预测" for row in migrated["items"])

        location = {"local": api("storage", project)["folder"]}
        figure = dict(action="save", project=project, path="旧图/轨迹.pdf",
                      location=location, question=question, parameters="all")
        results = "/api/research/results"
        v1, = post(figure, path=results)["records"]
        draft = dict(action="save", project=project, base=0, token=str(uuid4()), question=question,
                     prediction="方向一致", scope="同一阶段", rationale="原始图表", alternative="分组不同",
                     counter="方向相反", test="复查分组", reason="", author="研究者", results=[v1["id"]])
        for invalid in (dict(token=""), dict(token="a b"), dict(question=" "), dict(question="甲\n乙"),
                        dict(author="甲\n乙"), dict(prediction=""), dict(test="甲" * 4001),
                        dict(base=True), dict(parent=None), dict(question_id=None), dict(results=[True]),
                        dict(results=[99999]), dict(results=[v1["id"]] * 2)):
            post(dict(draft, **invalid), 400)
        assert post(query) == migrated
        restored = post(dict(draft, results=[], id=imported["id"], base=1, token=str(uuid4()), reason="补记预测"))
        restored_note = item(restored, imported["id"])
        assert restored_note["legacy_content"] == content
        revised_note, original_note = restored_note["versions"]
        assert revised_note["version"] == 2 and original_note == initial
        create = dict(draft, question_id=v1["question_id"])
        first = post(create)
        ident = first["saved_id"]
        original = item(first, ident)
        assert original["question_id"] == v1["question_id"]
        prediction, = original["versions"]
        assert prediction["version"] == 1 and prediction["created"]
        assert post(create) == first
        post(dict(create, prediction="改变同一次请求的内容"), 409)

        # Neither the title nor the linked file is a hypothesis identifier.
        independent = post(dict(draft, token=str(uuid4())))
        separate = item(independent, independent["saved_id"])
        assert separate["group_id"] != original["group_id"]
        grouped = post(dict(create, token=str(uuid4()), prediction="窗口期内一致"))
        assert item(grouped, grouped["saved_id"])["group_id"] == original["group_id"]
        alternative = post(dict(draft, token=str(uuid4()), parent=ident, prediction="方向相反"))
        sibling = item(alternative, alternative["saved_id"])
        assert sibling["id"] != ident and sibling["group_id"] == original["group_id"]
        assert sibling["question_id"] == original["question_id"]
        assert sibling["versions"][0]["results"] == prediction["results"] == [v1["id"]]
        for foreign in (dict(results=[v1["id"]]), dict(question_id=v1["question_id"]),
                        dict(parent=ident), dict(id=ident, base=1, reason="跨课题修改")):
            post({**draft, "token": str(uuid4()), "project": other, "results": [], **foreign}, 400)
        assert not post(other_query)["items"]

        v2, previous = post(dict(figure, base=v1["id"], parameters="filtered"), path=results)["records"]
        assert previous == v1
        edit = dict(draft, id=ident, base=1, question="换个标题", results=[v2["id"]], token=str(uuid4()))
        post(edit, 400)  # A revision must explain the change.
        writes = [dict(edit, token=str(uuid4()), reason=f"重新核对 {n}", prediction=f"预测 {n}") for n in (1, 2)]

        def submit(body):
            return request(origin, PATH, body, {"Origin": origin})[0]

        with ThreadPoolExecutor(max_workers=2) as pool:
            statuses = list(pool.map(submit, writes))
        assert sorted(statuses) == [200, 409], statuses
        winner = writes[statuses.index(200)]
        history = post(query)
        revised = item(history, ident)
        assert revised["group_id"] == sibling["group_id"] and item(history, sibling["id"]) == sibling
        current, prior = revised["versions"]
        assert prior == prediction and current["version"] == 2 and current["results"] == [v2["id"]]
        for key in ("question", "prediction", "scope", "rationale", "alternative", "counter", "test", "reason", "author"):
            assert current[key] == winner[key], key
        assert post(winner)["saved_id"] == post(create)["saved_id"] == ident
        assert post(query) == history

    # A release run also reopens the same database through the compatibility backend.
    for backend in ([True] if python else [False, True]):
        with serve(folder, backend) as (api, origin):
            assert post(query) == history
            assert post(winner)["saved_id"] == ident and post(query) == history
            assert not post(other_query)["items"]
            assert api("index", project)["hypotheses"] == [later, content, "{broken"]
            saved = api("storage", project)
            assert saved["revision"] == 1 and saved["memory"] == "已确认的决定"
    print("PASS hypothesis migration, exact result versions, concurrent revisions, isolation and restart")


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--python", action="store_true")
    with tempfile.TemporaryDirectory() as tmp:
        run(Path(tmp), parser.parse_args().python)
