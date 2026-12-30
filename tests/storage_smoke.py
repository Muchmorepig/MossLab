"""Check project folders against the release binary or the --python fallback."""
import argparse
import base64
from concurrent.futures import ThreadPoolExecutor
from contextlib import closing, contextmanager
import json
import os
from pathlib import Path
import sqlite3
import subprocess
import sys
import tempfile

from native_smoke import EXE, ROOT, request


@contextmanager
def serve(data, python, *, desktop=False):
    command = [sys.executable, "-B", str(ROOT / "mosslab/app.py")] if python else [str(EXE)]
    env = dict(os.environ, MOSSLAB_DATA_DIR=str(data), PYTHONIOENCODING="utf-8")
    proc = subprocess.Popen([*command, "--port", "0"], cwd=data, env=env,
                            stdout=subprocess.PIPE, text=True, encoding="utf-8")
    try:
        line = proc.stdout.readline().strip()
        base = line[line.index("http://"):]

        def api(action, project=None, *, reject=False, **fields):
            path = "/api/" + (action if project is None else "research/" + action)
            body = dict(project=project, **fields) if project is not None else fields or None
            status, raw = request(base, path, body)
            assert (status >= 400 if reject else status in (200, 201)), (path, status, raw[:300])
            return json.loads(raw)

        # The ordinary HTTP page intentionally hides native settings.
        # Keep the private launch URL separate from the API origin.
        if desktop:
            assert not python
            url = proc.stdout.readline().strip().split()[-1]
            assert url.startswith(base + "/#terminal=")
            yield api, url
        else:
            yield api, base
    finally:
        proc.terminate()
        proc.wait(timeout=10)
        proc.stdout.close()


def check_materials(folder, original):
    for category, expected in (("本地", "解析文本"), ("在线", "在线摘要"), ("扩展", "补充摘要")):
        record, = (folder / "文献" / category).glob("*.md")
        text = record.read_text(encoding="utf-8")
        assert expected in text and "文献来源" in text and "文献范围" in text
    source, = (folder / "文献/原件").glob("*.pdf")
    assert source.read_bytes() == original
    for filename, phrases in (("课题概况", ("方向甲", "方案甲", "数据甲")),
                              ("对话记录", ("问题甲", "回答甲")), ("研究方向", ("假设甲",))):
        snapshot = (folder / f"memory/{filename}.md").read_text(encoding="utf-8")
        assert all(p in snapshot for p in phrases)
    for path in folder.rglob("*"):
        if path.is_file():
            content = path.read_bytes()
            assert b"private-key" not in content and b"private-model" not in content and b"private-url" not in content


def check_recovery(api, pid, folder):
    memory = folder / "memory/MEMORY.md"
    marker = folder / ".mosslab-project"
    owner = marker.read_bytes()
    marker.write_bytes(b"other-owner")
    assert api("storage", pid)["storage_warning"]
    assert api("memory", pid, memory="待同步", revision=1)["storage_warning"]
    api("sync", pid, reject=True)
    assert memory.read_text(encoding="utf-8") != "待同步"
    marker.write_bytes(owner)
    assert api("storage", pid)["memory"] == "待同步"
    assert not api("sync", pid).get("storage_warning")
    assert memory.read_text(encoding="utf-8") == "待同步"

    outside = folder.parent / "external.txt"
    outside.write_bytes(b"untouched")
    memory.unlink()
    try:
        memory.symlink_to(outside)
    except OSError:  # Windows runners may lack Create symbolic links.
        pass
    else:
        api("sync", pid, reject=True)
        assert memory.is_symlink() and outside.read_bytes() == b"untouched"
        memory.unlink()
    next((folder / "文献/原件").glob("*.pdf")).unlink()
    api("sync", pid)
    assert memory.read_text(encoding="utf-8") == "待同步"


def run(data, python):
    # An existing project and an unrelated directory with the same expected name.
    with closing(sqlite3.connect(data / "workspace.sqlite3")) as db:
        db.executescript("""
            CREATE TABLE project(id INTEGER PRIMARY KEY, name TEXT NOT NULL UNIQUE);
            INSERT INTO project VALUES(7,'旧课题');
            CREATE TABLE research_document(id INTEGER PRIMARY KEY, project INTEGER, fingerprint TEXT,
              title TEXT, source TEXT, scope TEXT, body TEXT, UNIQUE(project,fingerprint));
            INSERT INTO research_document VALUES(1,7,'old','旧文献','本地导入','全文','旧正文');
        """)
    base = data / "projects"
    occupied = base / "旧课题 - 7"
    occupied.mkdir(parents=True)
    custom, changed = data / "我的 课题", data / "未来课题"
    with serve(data, python) as (api, url):
        assert Path(api("workspace")["default_location"]) == base
        legacy = Path(api("storage", 7)["folder"])
        assert legacy.parent == base and legacy != occupied and not list(occupied.iterdir())
        assert "旧正文" in next((legacy / "文献/本地").glob("*.md")).read_text(encoding="utf-8")
        assert not list((legacy / "文献/原件").iterdir())

        for unsafe in ("relative", str(data / "nested/../escape")):
            api("projects", name="课题甲", location=unsafe, make_default=True, reject=True)
        assert Path(api("workspace")["default_location"]) == base
        pid = api("projects", name="课题甲", location=str(custom), make_default=True)["id"]
        other = api("projects", name="乙:项目/实验")["id"]
        folder = Path(api("storage", pid)["folder"])
        isolated = Path(api("storage", other)["folder"])
        assert folder.parent == isolated.parent == custom and folder != isolated and ":" not in isolated.name
        api("default-location", pid, location=str(changed))
        assert Path(api("storage", 7)["folder"]) == legacy
        assert Path(api("storage", pid)["folder"]) == folder
        assert Path(api("storage", api("projects", name="课题丙")["id"])["folder"]).parent == changed

        # Two windows editing revision zero must not silently overwrite one another.
        def edit(value):
            return request(url, "/api/research/memory", dict(project=pid, revision=0, memory=value))[0]

        with ThreadPoolExecutor(max_workers=2) as writers:
            statuses = list(writers.map(edit, ["记忆甲", "记忆乙"]))
        assert sorted(statuses) in ([200, 400], [200, 409]), statuses
        state = api("storage", pid)
        assert state["memory"] == ("记忆甲" if statuses[0] == 200 else "记忆乙")
        assert state["revision"] == 1 and state["memory"] == (folder / "memory/MEMORY.md").read_text(encoding="utf-8")
        assert not api("storage", other)["memory"]
        api("brief", pid, direction="方向甲", plan="方案甲", datasets="数据甲", revision=0)
        api("save-hypothesis", pid, content="假设甲")
        api("chat-turn", pid, provider="openai", model="private-model", base_url="https://private-url.example/v1",
            api_key="private-key", question="问题甲", reply="回答甲")
        common = dict(title="文献:甲/乙", source="文献来源", scope="文献范围")
        local = dict(**common, kind="local", fingerprint="first", body="解析文本")
        original = b"%PDF-1.4\n" + b" " * (4 * 1024**2) + b"\n%%EOF"
        payload = base64.b64encode(original).decode()
        api("import", pid, **local, original="YQ==", extension="exe", reject=True)
        assert api("import", pid, **local, original=payload, extension="pdf")["added"]
        duplicate = base64.b64encode(b"%PDF-1.4\nreplacement\n%%EOF").decode()
        assert not api("import", pid, **local, original=duplicate, extension="pdf")["added"]
        for kind, body in (("online", "在线摘要"), ("expanded", "补充摘要")):
            api("import", pid, **common, kind=kind, fingerprint=kind, body=body)
        check_materials(folder, original)
        assert not list((isolated / "文献").rglob("*.*"))
        assert "问题甲" not in (isolated / "memory/对话记录.md").read_text(encoding="utf-8")

        blocked = data / "not-a-directory"
        blocked.write_bytes(b"keep")
        api("location", pid, location=str(blocked), make_default=True, reject=True)
        assert blocked.read_bytes() == b"keep" and Path(api("storage", pid)["folder"]) == folder
        target = data / "新位置"
        moved = Path(api("location", pid, location=str(target))["folder"])
        assert moved.parent == target and Path(api("workspace")["default_location"]) == changed
        check_materials(moved, original)
        check_recovery(api, pid, moved)
        check_materials(moved, original)
        api("chat-clear", pid)
        assert "问题甲" not in (moved / "memory/对话记录.md").read_text(encoding="utf-8")
        check_materials(folder, original)
    with serve(data, python) as (api, _):
        restored = api("storage", pid)
        assert Path(restored["folder"]) == moved and restored["memory"] == "待同步"
        assert Path(restored["default_location"]) == changed and not restored.get("storage_warning")
    print("PASS project storage, legacy migration, archives, memory, relocation, isolation and recovery")


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--python", action="store_true")
    with tempfile.TemporaryDirectory() as tmp:
        run(Path(tmp), parser.parse_args().python)
