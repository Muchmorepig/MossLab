"""Exercise result provenance offline, with synthetic SSH and NAS bindings."""
import argparse
import base64
import hashlib
from concurrent.futures import ThreadPoolExecutor
from contextlib import closing
import json
from pathlib import Path
import sqlite3
import tempfile
import urllib.request

PATH = "/api/research/results"


def check_fingerprints(base, headers, project, request):
    """Run only against the native binary and its launch-authorized preview API."""
    route = "/api/remote/preview"
    status, raw = request(base, "/api/research/storage", {"project": project}, headers)
    assert status == 200, raw[:300]
    local = json.loads(raw)["folder"]
    folder = Path(local)
    script = folder / "处理 样本.R"
    script.write_bytes(b"sample_a")

    def parts(*names):
        return [base64.b64encode(s.encode()).decode() for s in names]

    def preview(body):
        req = urllib.request.Request(base + route, data=json.dumps(body).encode(),
                                     headers={**headers, "Content-Type": "application/json"})
        with urllib.request.urlopen(req, timeout=10) as response:
            return response.headers.get("X-File-Fingerprint"), response.read()

    def fingerprint(body):
        status, raw = request(base, route, {**body, "fingerprint": True}, headers)
        assert status == 200, raw[:300]
        data = json.loads(raw)
        assert set(data) == {"fingerprint"}
        return data["fingerprint"]

    body = dict(project=project, local=local, parts=parts(script.name))
    stamp, content = preview(body)
    assert content == b"sample_a"
    assert stamp == "sha256:" + hashlib.sha256(content).hexdigest() == fingerprint(body)
    script.write_bytes(b"sample_b")  # Same size; a metadata-only stamp could miss this edit.
    changed = fingerprint(body)
    assert changed != stamp and changed == "sha256:" + hashlib.sha256(b"sample_b").hexdigest()
    query = dict(body, fingerprint=True)
    assert request(base, route, query, {"Origin": base})[0] == 403
    assert request(base, route, query, {"X-MossLab-SSH": headers["X-MossLab-SSH"]})[0] == 403
    (folder / ".hidden.txt").write_bytes(b"hidden")
    for invalid in (dict(local=str(folder.parent)), dict(project=13), dict(parts=parts(".hidden.txt")),
                    dict(parts=parts("..", script.name)), dict(host="lab"), dict(nas="wrong")):
        assert request(base, route, {**query, **invalid}, headers)[0] == 400

    large = folder / "large.txt"
    size = 64 * 1024**2 + 1
    with large.open("wb") as stream:
        stream.truncate(size)
    big = dict(body, parts=parts(large.name))
    assert fingerprint(big).startswith(f"stat:{size}:")
    stamp, content = preview(big)
    assert stamp is None and len(content) == 1024**2  # No false full digest on a partial preview.
    large.unlink()
    print("PASS preview fingerprints, changed sources, metadata fallback and permissions")


def run(python=False):
    from storage_smoke import request, serve

    with tempfile.TemporaryDirectory() as tmp:
        data = Path(tmp).resolve()
        database = data / "workspace.sqlite3"
        with serve(data, python) as (api, origin):
            p = api("projects", name="地钱发育")["id"]
            other = api("projects", name="其他课题")["id"]
            local = {"local": api("storage", p)["folder"]}
            query = dict(action="list", project=p)
            assert request(origin, PATH, query)[0] == 403
            assert request(origin, PATH, query, {"Origin": "https://other.example"})[0] == 403

            def post(body, expected=200):
                status, raw = request(origin, PATH, body, {"Origin": origin})
                assert status == expected, (status, raw[:300])
                return json.loads(raw).get("records")

            first = dict(action="save", project=p, location=local, path="旧图/ATAC 热图.pdf")
            for bad in (dict(project=-1), dict(project=other), dict(location={"local": tmp}),
                        dict(location={**local, "host": "server"}), dict(action="run"),
                        dict(script="../test.R"), dict(input="/absolute"), dict(path="C:/drive"),
                        dict(path=r"a\..\file"), dict(path=".hidden/file"), dict(path="a//b"),
                        dict(input_fingerprint="orphan"), dict(base=True), dict(question="a\nb")):
                post({**first, **bad}, 400)
            assert post(query) == []

            v1, = post(first)
            assert v1["version"] == 1 and v1["question_id"] is None and v1["question"] == ""
            assert v1["bound"] and v1["location"] == local and v1["created"].endswith("Z")
            assert not v1["fingerprint"] and v1["path"] == first["path"]
            edit = dict(first, base=v1["id"], question="峰集筛选是否影响趋势？", fingerprint="sha256:abc",
                        input="metadata/samples.tsv", input_fingerprint="meta:42:11", script="run.R",
                        script_fingerprint="sha256:xyz", command="Rscript run.R", parameters="--all",
                        note="保留全部峰作对照", extra="do-not-persist")
            v2, original = post(edit)
            assert v1 == original and v2["version"] == 2 and v2["question_id"] > 0
            assert v2["script"] == edit["script"] and v2["parameters"] == "--all" and "extra" not in v2
            assert post(edit) == [v2, v1]
            post(dict(edit, note="旧版本冲突"), 409)
            assert not post(dict(query, project=other))

            def update(note):
                fields = dict(edit, base=v2["id"], note=note)
                return request(origin, PATH, fields, {"Origin": origin})[0]

            with ThreadPoolExecutor(max_workers=2) as pool:
                assert sorted(pool.map(update, ("甲", "乙"))) == [200, 409]
            latest, *earlier = post(query)
            assert latest["version"] == 3 and earlier == [v2, v1]

            # No SSH process, network share or server file is needed to record an
            # existing result. A later unbind must never resolve to a new directory.
            with closing(sqlite3.connect(database)) as db, db:
                db.execute("INSERT INTO project_directory VALUES(?, 'lab', '/data')", (p,))
                db.execute("INSERT INTO project_nas VALUES(?, 'old-binding', '/share', NULL)", (p,))
            remote = dict(first, location={"host": "lab", "root": "/data"}, question=edit["question"])
            ssh = post(remote)[0]
            assert ssh["version"] == 1 and ssh["question_id"] == v2["question_id"]
            nas = dict(first, location={"nas": "old-binding"})
            assert post(nas)[0]["version"] == 1
            with closing(sqlite3.connect(database)) as db, db:
                db.execute("UPDATE project_directory SET host='other' WHERE project=?", (p,))
                db.execute("UPDATE project_nas SET binding='new-binding' WHERE project=?", (p,))
            post(nas, 400)
            post(remote, 400)
            history = post(query)
            assert len(history) == 5 and history[1] == dict(ssh, bound=False)
            assert not history[0]["bound"] and "old-binding" not in json.dumps(history)
            assert history[2:] == [latest, v2, v1]

        with serve(data, python) as (_, origin):
            assert post(query) == history
        if not python:
            with serve(data, True) as (_, origin):
                assert post(query) == history
                revised = dict(edit, base=latest["id"], note="复核图表来源")
                updated = post(revised)
                assert updated[0]["version"] == 4 and updated[1:] == history
            with serve(data, False) as (_, origin):
                # Rust must recognize a Python record even with different JSON formatting.
                assert post(revised) == updated
    print("PASS offline research results, source history, concurrent edits, isolation and restart")


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--python", action="store_true")
    run(parser.parse_args().python)
