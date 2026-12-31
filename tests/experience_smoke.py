"""Exercise the same private experience and grant boundary on both servers."""
import argparse
from concurrent.futures import ThreadPoolExecutor
import json
from pathlib import Path
import tempfile
from uuid import uuid4

from storage_smoke import request, serve

PATH = "/api/research/experience"


def run(folder, python):
    def post(project, expected=200, **fields):
        body = dict(action="read", project=project)
        body.update(fields)
        status, raw = request(origin, PATH, body, {"Origin": origin})
        assert status == expected, (status, raw[:300])
        return json.loads(raw)

    def save(revision, row, expected=200, **changes):
        data = dict(schema=1, mode=1, scope=[True, False, True], rows=[row])
        data.update(changes)
        response = post(owner, expected, action="write", data=data, revision=revision)
        if expected == 200:
            assert response == {"revision": revision + 1}
            assert post(owner) == {"data": data, "revision": revision + 1, "shared": []}

    with serve(folder, python) as (api, origin):
        owner, other, private = [api("projects", name=name)["id"] for name in ("发育", "再生", "其他")]
        empty = {"revision": 0, "data": None, "shared": []}
        body = dict(action="read", project=owner)
        assert request(origin, PATH, body)[0] == 403
        assert request(origin, PATH, body, {"Origin": "https://example.org"})[0] == 403
        for pid in (False, "1", 9999):
            post(pid, 400)
        post(owner, 400, action="delete")
        assert post(owner) == post(other) == empty

        source = {"kind": "chat", "quote": "不共享的原话"}
        fields = {"title": "核对分组", "reminder": "记录样本阶段", "when": "比较表达量",
                  "except": "", "recheck": "增加样本", "category": 1}
        version = dict(fields, src=source, created="2026-01-01T00:00:00Z")
        pending = dict(version, key=str(uuid4()), versions=[], grants=[], paused=False, group=0,
                       private="不共享的草稿")
        granted = [str(other)]
        accepted = dict(pending, group=1, versions=[version])
        shared = dict(accepted, grants=granted)
        for invalid in (dict(mode=True), dict(scope=[1, 1, 1]), dict(scope=[]), dict(schema=2),
                        dict(rows=[pending, pending]), dict(rows=[None])):
            save(0, pending, 400, **invalid)
        for row in (shared, dict(pending, src=None), dict(pending, category=3), dict(pending, group=True),
                    dict(pending, grants=granted), dict(pending, group=1), dict(accepted, title="不同")):
            save(0, row, 400)
        save(0, pending, 413, large="x" * 4194304)
        assert post(owner) == empty
        save(0, pending)
        save(1, dict(pending, group=2, grants=granted), 400)
        save(1, shared, 400)  # approval cannot simultaneously grant
        save(1, dict(accepted, versions=[version, version]), 400)
        save(1, accepted)
        for grants in ([str(owner)], ["99999"], [other], granted * 2):
            save(2, dict(accepted, grants=grants), 400)
        assert post(other) == empty
        save(2, shared)
        summary = dict(fields, owner=str(owner), key=pending["key"], version=1)
        assert post(other) == dict(empty, shared=[summary])
        assert post(private) == empty

        updated = dict(version, reminder="记录样本的形态阶段")
        revised = dict(accepted, **updated, versions=[version, updated])
        # No direct API operation may drop or silently rewrite accepted history.
        save(3, pending, 400)
        save(3, pending, 400, rows=[])
        save(3, dict(accepted, key=str(uuid4())), 400)
        save(3, dict(accepted, **updated, versions=[updated]), 400)
        save(3, dict(revised, versions=[dict(version, created="重写日期"), updated]), 400)
        save(3, dict(revised, versions=[dict(version, src={"quote": "篡改来源"}), updated]), 400)
        save(3, dict(revised, versions=[version, updated, updated]), 400)
        save(3, dict(revised, grants=granted), 400)
        save(3, dict(shared, paused=True), 400)
        assert post(other) == dict(empty, shared=[summary])  # rollback preserves prior grant
        save(3, revised)
        assert post(other) == empty
        save(4, accepted, 400)
        save(4, dict(revised, grants=granted))
        assert post(other)["shared"] == [dict(summary, reminder=updated["reminder"], version=2)]
        save(5, dict(revised, paused=True))
        assert post(other) == empty
        save(6, revised)
        assert post(other) == empty  # resuming a reminder never re-grants
        save(7, dict(revised, grants=granted))
        save(8, revised)
        assert post(other) == empty

        def compete(mode):
            data = dict(schema=1, mode=mode, scope=[True] * 3, rows=[revised])
            return request(origin, PATH, dict(action="write", project=owner, revision=9, data=data),
                           {"Origin": origin})[0]

        with ThreadPoolExecutor(max_workers=2) as writers:
            codes = list(writers.map(compete, [0, 2]))
            assert sorted(codes) == [200, 409], codes
        final = post(owner)
        assert final["revision"] == 10 and final["data"]["rows"] == [revised]
        assert api("storage", owner)["revision"] == 0

    with serve(folder, python) as (_, origin):
        assert post(owner) == final and post(other) == empty
    print("PASS project experience: isolation, revisions, summary-only grants, revocation, restart")


if __name__ == "__main__":
    parser = argparse.ArgumentParser()
    parser.add_argument("--python", action="store_true")
    args = parser.parse_args()
    with tempfile.TemporaryDirectory() as tmp:
        run(Path(tmp).resolve(), args.python)
