"""Replay a manual review in an isolated 2A workspace. No model or remote data."""
import argparse
from concurrent.futures import ThreadPoolExecutor
import json
from pathlib import Path
import tempfile
from uuid import uuid4

from storage_smoke import request, serve

PATH = "/api/research/evidence-reviews"
HYPOTHESES = "/api/research/hypothesis-history"
RESULTS = "/api/research/results"


def run(folder, python):
    folder = folder.resolve()

    def post(body, expected=200, path=PATH):
        status, raw = request(origin, path, body, {"Origin": origin})
        assert status == expected, (path, status, expected, raw[:200])
        return json.loads(raw)

    def race(bodies):
        def submit(body):
            return request(origin, PATH, body, {"Origin": origin})[0]

        with ThreadPoolExecutor(max_workers=2) as pool:
            codes = list(pool.map(submit, bodies))
        assert sorted(codes) == [200, 409], codes
        return bodies[codes.index(200)]

    with serve(folder, python) as (api, origin):
        project = api("projects", name="复评演示")["id"]
        other = api("projects", name="本机其他课题")["id"]
        query = dict(action="list", project=project)
        assert request(origin, PATH, query)[0] == 403
        assert request(origin, PATH, query, {"Origin": "https://other.example"})[0] == 403
        post(dict(query, action="delete"), 400)
        post(dict(query, project=99999), 400)
        assert post(query) == {"reviews": []}

        home = api("storage", project)["folder"]
        memory_file = Path(home) / "memory" / "MEMORY.md"
        question = "两种材料的响应差异是否能在其他背景复现？"
        hypothesis = dict(action="save", project=project, base=0, token=str(uuid4()), results=[],
                          question=question, prediction="不同背景中的方向一致")
        hid = post(hypothesis, path=HYPOTHESES)["saved_id"]
        foreign = post(dict(hypothesis, project=other), path=HYPOTHESES)["saved_id"]
        figure = dict(action="save", project=project, question=question, path="图表/响应.pdf",
                      location=dict(local=home), parameters="stage=1")
        v1, = post(figure, path=RESULTS)["records"]
        quote = "重新分析原来的样本。"
        api("import", project, title="演示论文", fingerprint="test-review", source="离线演示", scope="例子",
            body="〔第 6 页〕\n" + quote + "\n其他原文。")
        document, = api("index", project)["documents"]

        chart = dict(kind="result", ref=v1["id"], source="A", relation="independent", basis="原始样本",
                     stance="limit", interpretation="仅有一对材料", label="不可伪造原始路径")
        excerpt = dict(chart, kind="document", ref=document["id"], locator="第 6 页", quote=quote,
                       stance="support", interpretation="论文作者的解读")
        sample = dict(kind="sample", ref=0, label="样本表.tsv", locator="第 2 至 5 行，样本列",
                      quote="id\tstage\nA\t1d", source="B", relation="unknown", basis="尚未核对样本编号",
                      stance="unclear", interpretation="暂未确认样本独立性")
        evidence = [chart, excerpt, sample]
        draft = dict(action="save", project=project, hypothesis=hid, version=1, base=0, token=str(uuid4()),
                     title="仅限于原材料", reason="未覆盖其他独立背景", unresolved="阶段是否可比？",
                     author="研究者", decision="agree", evidence=evidence)
        # Reject invalid or repeated materials and inconsistent judgments of independence.
        for bad in (dict(token=""), dict(token="a b"), dict(version=True), dict(base=False),
                    dict(version=2), dict(hypothesis=foreign), dict(title="  "), dict(author="甲\n乙"),
                    dict(reason="a" * 4001), dict(decision="自动同意"), dict(decision="dissent"),
                    dict(decision="defer", opinion=" "), dict(evidence=[]), dict(evidence=[None]),
                    dict(evidence=[chart] * 65), dict(evidence=[chart, dict(chart, source="B")]),
                    dict(evidence=[excerpt, dict(excerpt, stance="refute")]), dict(evidence=[sample, sample]),
                    dict(evidence=[chart, dict(excerpt, relation="partial")]),
                    dict(evidence=[chart, dict(excerpt, basis="不一致")])):
            post(dict(draft, **bad), 400)
        for bad in (dict(chart, ref=99999), dict(chart, locator="1"), dict(chart, ref=True),
                    dict(excerpt, quote="伪造原文"), dict(excerpt, locator=""), dict(excerpt, ref=9999),
                    dict(sample, label=""), dict(sample, ref=1), dict(sample, quote=""), dict(sample, kind="remote"),
                    dict(sample, relation="yes"), dict(sample, basis=None), dict(sample, source="\0"),
                    dict(sample, stance="自动评级"), dict(sample, interpretation="")):
            post(dict(draft, evidence=[bad]), 400)
        for borrowed in (chart, excerpt):
            post(dict(draft, project=other, hypothesis=foreign, evidence=[borrowed]), 400)
        assert post(query)["reviews"] == []
        first = post(draft)
        original, = first["reviews"]
        assert original["id"] == first["saved_id"] and original["seq"] == 1 and original["created"]
        assert "token" not in original and original["memory_revision"] is None and original["opinion"] == ""
        assert original["evidence"] == [dict(chart, label="图表/响应.pdf · v1", locator="", quote=""),
                                         dict(excerpt, label="演示论文"), sample]
        assert len({e["source"] for e in original["evidence"] if e["relation"] == "independent"}) == 1
        assert post(draft) == first
        noop = dict(draft, base=1, token=str(uuid4()))
        assert post(noop) == first
        post(dict(noop, reason="旧令牌不可修改"), 409)
        post(dict(draft, base=1), 409)
        preview = dict(action="preview", project=project, id=original["id"])
        proposed = post(preview)
        assert proposed["memory"] == "" and proposed["revision"] == 0
        assert proposed["addition"] == proposed["new_memory"]
        post(dict(preview, project=other), 400)
        post(dict(preview, action="confirm", revision=0, confirmed=1), 400)
        post(dict(preview, action="confirm", revision=0), 400)
        assert api("storage", project)["revision"] == 0

        # Changing the interpretation or source grouping only affects the new review.
        v2, old = post(dict(figure, base=v1["id"], parameters="stage=2"), path=RESULTS)["records"]
        assert v1 == old
        opposing = dict(chart, ref=v2["id"], source="B", relation="partial", basis="有样本重叠",
                        stance="refute", interpretation="模拟的反向结果")
        edit = dict(noop, title="原预测受到挑战", decision="dissent", opinion="先核对阶段",
                    evidence=[chart, excerpt, opposing])
        writes = [dict(edit, token=str(uuid4()), reason=f"再次核对 {n}") for n in (1, 2)]
        winner = race(writes)
        second, older = post(query)["reviews"]
        assert older == original and second["seq"] == 2 and second["reason"] == winner["reason"]
        assert second["opinion"] == edit["opinion"] and second["evidence"][-1]["label"].endswith("v2")
        assert post(noop)["saved_id"] == post(draft)["saved_id"] == original["id"]
        post(preview, 409)
        post(dict(preview, action="confirm", revision=0, confirmed=True), 409)
        post(dict(preview, id=second["id"]), 400)
        post(dict(preview, id=second["id"], action="confirm", revision=0, confirmed=True), 400)
        regrouped = dict(sample, source="A", relation=chart["relation"], basis=chart["basis"])
        deferred = post(dict(edit, token=str(uuid4()), base=2, decision="defer", opinion="待补充样本表",
                             evidence=[chart, excerpt, regrouped]))
        assert deferred["reviews"][0]["evidence"][-1]["source"] == "A"
        assert deferred["reviews"][-1]["evidence"][-1] == sample
        post(dict(preview, id=deferred["saved_id"]), 400)
        post(dict(preview, id=deferred["saved_id"], action="confirm", revision=0, confirmed=True), 400)
        assert api("storage", project)["revision"] == 0

        # A later prediction starts a new sequence, without inheriting older evidence or opinions.
        revised = post(dict(hypothesis, id=hid, base=1, token=str(uuid4()), prediction="限定材料",
                            reason="范围调整"), path=HYPOTHESES)
        assert post(query)["reviews"] == deferred["reviews"]
        current = dict(draft, version=2, token=str(uuid4()), evidence=[chart])
        agreed = post(current)
        newest = agreed["reviews"][0]
        assert newest["seq"] == 1 and newest["version"] == 2
        assert agreed["reviews"][1:] == deferred["reviews"]
        preview["id"] = newest["id"]
        proposed = post(preview)
        addition = f"[H{hid:02d} · v2 · 第 1 次复评] 仅限于原材料\n依据　未覆盖其他独立背景\n待核对　阶段是否可比？"
        assert proposed["new_memory"] == addition
        confirm = dict(preview, action="confirm", revision=0, confirmed=True, memory="不可替换", state={})
        # An unrelated edit invalidates the preview. The saved review survives.
        api("memory", project, revision=0, memory="保留原记忆")
        post(confirm, 409)
        assert post(query)["reviews"] == agreed["reviews"]
        refreshed = post(preview)
        final_text = "保留原记忆\n\n" + addition
        assert refreshed == dict(memory="保留原记忆", revision=1, addition=addition, new_memory=final_text)
        confirm["revision"] = 1
        race([confirm, confirm])
        post(dict(confirm, revision=2), 409)
        saved = api("storage", project)
        assert saved["memory"] == final_text and saved["revision"] == 2
        assert memory_file.read_text(encoding="utf-8").strip() == final_text
        state = post(dict(query, action="read"), path="/api/research/project-state")
        latest, previous = state["history"]
        assert state["revision"] == 0 and latest["revision"] == 2 and previous["revision"] == 1
        assert latest["source"] == "假设复评"
        history = post(query)
        assert history["reviews"] == [dict(newest, memory_revision=2), *deferred["reviews"]]
        assert post(query, path=HYPOTHESES)["items"] == revised["items"]
        assert post(dict(query, project=other)) == {"reviews": []}

        # A full memory cannot be truncated to make room for a review.
        bounded = post(dict(draft, project=other, hypothesis=foreign, evidence=[sample]))
        api("memory", other, revision=0, memory="满" * 24000)
        target = dict(preview, project=other, id=bounded["saved_id"])
        post(target, 400)
        post(dict(target, action="confirm", revision=1, confirmed=True), 400)
        assert api("storage", other)["memory"] == "满" * 24000
        assert post(dict(query, project=other))["reviews"] == bounded["reviews"]

    # Reopen the very same database, including via the compatibility backend in native CI.
    for backend in ([True] if python else [False, True]):
        with serve(folder, backend) as (api, origin):
            assert post(query) == history
            assert post(noop)["saved_id"] == original["id"]
            assert post(current)["saved_id"] == newest["id"]
            post(confirm, 409)
            assert api("storage", project)["memory"] == final_text
            assert post(query, path=HYPOTHESES)["items"] == revised["items"]
    print("PASS evidence quotes, pinned results, grouping, dissent, concurrency and explicit memory confirmation")


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--python", action="store_true")
    with tempfile.TemporaryDirectory() as tmp:
        run(Path(tmp), parser.parse_args().python)
