"""The Python fallback shares the native application's append-only result history."""
import json

from project_store import RevisionConflict

CHANGED = "文件目录已更改，请从当前课题重新打开文件。"
CONFLICT = "研究结果已在其他窗口更新，请保留草稿并重新打开。"
INVALID_PATH = "请填写课题目录内的相对路径，使用 / 分隔，不含隐藏目录。"


def _control(s):
    return any(ord(c) < 32 or 127 <= ord(c) <= 159 for c in s)


def _relative(obj, key):
    value = obj.get(key, "")
    if key != "path" and value == "":
        return ""
    if (not isinstance(value, str) or not value.strip() or len(value) > 4096 or _control(value)
            or "\\" in value or ":" in value or value.count("/") > 256
            or any(not p or p.startswith(".") or len(p.encode()) > 255 for p in value.split("/"))):
        raise ValueError(INVALID_PATH)
    return value


def _text(obj, key, limit):
    value = obj.get(key, "")
    if not isinstance(value, str) or len(value) > limit or "\0" in value:
        raise ValueError(f"请检查字段 {key}")
    return value.strip()


def _sources(obj):
    data = {key: _relative(obj, key) for key in ("script", "input")}
    for key, path in (("fingerprint", "path"), ("script_fingerprint", "script"), ("input_fingerprint", "input")):
        value = _text(obj, key, 256)
        if value and (not data.get(path, True) or not all(33 <= ord(c) <= 126 for c in value)):
            raise ValueError("请检查文件路径和指纹。")
        data[key] = value
    for key in ("parameters", "command", "note"):
        data[key] = _text(obj, key, 4000)
    return data


def _location_id(db, project, loc):
    if not isinstance(loc, dict) or not all(isinstance(v, str) for v in loc.values()):
        raise ValueError(CHANGED)
    if loc.keys() == {"host", "root"}:
        args = (project, "ssh", loc["host"], loc["root"])
    elif loc.keys() == {"local"}:
        args = (project, "local", "", loc["local"])
    elif loc.keys() == {"nas"}:
        args = (project, "nas", "", loc["nas"])
    else:
        raise ValueError(CHANGED)
    where = "WHERE project=? AND kind=? AND host=? AND root=?"
    if not db.execute("SELECT 1 FROM current_result_location " + where, args).fetchone():
        raise ValueError(CHANGED)
    db.execute("""INSERT INTO result_location(project,kind,host,root)
                  VALUES(?,?,?,?) ON CONFLICT(project,kind,host,root) DO NOTHING""", args)
    return db.execute("SELECT id FROM result_location " + where, args).fetchone()[0]


def _save(db, project, obj):
    path = _relative(obj, "path")
    data = _sources(obj)
    title = _text(obj, "question", 240)
    if _control(title):
        raise ValueError("研究问题应为单行文字。")
    base = obj.get("base", 0)
    if type(base) is not int or not 0 <= base < 2**63:
        raise ValueError("无效的结果版本。")
    location = _location_id(db, project, obj.get("location"))
    prev = db.execute("""SELECT id,version,question,sources FROM result_history
        WHERE project=? AND location=? AND path=? ORDER BY version DESC LIMIT 1""",
        (project, location, path)).fetchone()
    if prev and prev["question"] == title and json.loads(prev["sources"]) == data:
        return
    if base != (prev["id"] if prev else 0):
        raise RevisionConflict(CONFLICT)
    question = None
    if title:
        db.execute("""INSERT INTO result_question(project,title) VALUES(?,?)
                      ON CONFLICT(project,title) DO NOTHING""", (project, title))
        question = db.execute("SELECT id FROM result_question WHERE project=? AND title=?",
                              (project, title)).fetchone()[0]
    db.execute("""INSERT INTO result_version(project,location,path,version,question_id,sources)
        VALUES(?,?,?,?,?,?)""", (project, location, path, prev["version"]+1 if prev else 1,
                                question, json.dumps(data, ensure_ascii=False)))


def _history(db, project):
    for row in db.execute("SELECT * FROM result_history WHERE project=? ORDER BY id DESC", (project,)):
        if row["kind"] == "local":
            loc = {"local": row["root"]}
        elif row["kind"] == "nas":
            loc = {"nas": row["root"] if row["bound"] else f"archived-{row['location']}"}
        else:
            loc = {"host": row["host"], "root": row["root"]}
        result = json.loads(row["sources"])
        for key in ("project", "id", "version", "question_id", "question", "path", "created"):
            result[key] = row[key]
        yield dict(result, location=loc, bound=bool(row["bound"]))


def run(db, obj):
    project, action = obj.get("project"), obj.get("action")
    if type(project) is not int or not 0 < project < 2**63:
        raise ValueError("请选择课题。")
    if action not in ("list", "save"):
        raise ValueError("未知的研究结果操作。")
    db.execute("BEGIN IMMEDIATE" if action == "save" else "BEGIN")
    if not db.execute("SELECT 1 FROM project WHERE id=?", (project,)).fetchone():
        raise ValueError("该课题不存在。")
    if action == "save":
        _save(db, project, obj)
    return {"records": list(_history(db, project))}
