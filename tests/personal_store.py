"""Personal Context migration, privacy and concurrent saves on either backend."""
import argparse
from concurrent.futures import ThreadPoolExecutor
from contextlib import closing
import json
from pathlib import Path
import sqlite3
import tempfile
import urllib.request

from native_smoke import request
from storage_smoke import serve


def run(folder, python):
    path = "/api/personal"
    query = {"action": "read"}
    marker = "只留在个人空间 🪴"
    initial = {"schema": 1, "settings": {}, "entries": [{"text": marker}]}

    with serve(folder, python) as (_, base):
        headers = {"Origin": base}

        def read():
            status, body = request(base, path, query, headers)
            assert status == 200, (status, body[:100])
            return json.loads(body)

        def write(revision, data):
            status, raw = request(base, path, dict(action="write", revision=revision, data=data), headers)
            outcome = json.loads(raw)
            if status == 200:
                assert outcome == {"revision": revision + 1}
            else:
                assert outcome.get("error")
            return status

        assert read() == {"revision": 0, "data": None}  # no project or model required
        assert request(base, path, query)[0] == 403
        assert request(base, path, query, {"Origin": "https://example.org"})[0] == 403
        assert request(base, path, query, {**headers, "Content-Type": "text/plain"})[0] == 415
        assert request(base, path)[0] == 404
        assert request(base, path, {"action": "other"}, headers)[0] == 400
        for invalid in [None, -1, False, 0.1, 2**53, "0"]:
            assert write(invalid, initial) == 400
        for invalid in [None, {}, dict(initial, schema=True), dict(initial, schema=2),
                        dict(initial, settings=[]), dict(initial, entries={})]:
            assert write(0, invalid) == 400
        assert write(0, dict(initial, entries=["a" * (4 * 1024**2)])) == 413
        assert write(1, initial) == 409
        # Race both the first insert and the update.
        for revision in (0, 1):
            options = [dict(initial, settings={"test": n}) for n in [1, 2]]
            with ThreadPoolExecutor(max_workers=2) as workers:
                statuses = list(workers.map(lambda data: write(revision, data), options))
            assert sorted(statuses) == [200, 409], statuses
            saved = {"revision": revision + 1, "data": options[statuses.index(200)]}
            assert read() == saved

    with serve(folder, python) as (api, base):
        req = urllib.request.Request(base + path, data=json.dumps(query).encode(),
                                     headers={"Origin": base, "Content-Type": "application/json"})
        with urllib.request.urlopen(req, timeout=10) as response:
            assert response.headers["Cache-Control"] == "no-store"
            assert json.load(response) == saved
        for asset in ("personal-core.js", "personal-chat.js", "personal-space.js", "personal.css"):
            status, content = request(base, "/" + asset)
            assert status == 200 and content, asset
        project = api("projects", name="独立课题")["id"]
        state = api("storage", project)
        assert not state["memory"]
        assert marker not in json.dumps(api("workspace"), ensure_ascii=False)
        for file in Path(state["folder"]).rglob("*"):
            if file.is_file():
                assert marker.encode() not in file.read_bytes()
        assert api("memory", project, memory="课题笔记", revision=0)["revision"] == 1
        status, raw = request(base, path, query, {"Origin": base})
        assert status == 200 and json.loads(raw) == saved

    # Simulate opening an older workspace with projects but no personal table.
    with closing(sqlite3.connect(folder / "workspace.sqlite3")) as db:
        db.execute("DROP TABLE personal_context")
        db.commit()
    with serve(folder, python) as (api, base):
        assert api("storage", project)["memory"] == "课题笔记"
        status, raw = request(base, path, query, {"Origin": base})
        assert status == 200 and json.loads(raw) == {"revision": 0, "data": None}
    print("PASS personal context migration, isolation, concurrency and restart")


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--python", action="store_true")
    with tempfile.TemporaryDirectory() as temp:
        run(Path(temp), parser.parse_args().python)
