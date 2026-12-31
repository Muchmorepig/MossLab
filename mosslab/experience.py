"""Versioned, project-private experience and explicit, version-bound grants."""
import json

from project_store import RevisionConflict, StateTooLarge

PUBLIC = ("category", "title", "reminder", "when", "except", "recheck")


def _number(value, minimum=0, maximum=2**53 - 1):
    if type(value) is not int or not minimum <= value <= maximum:
        raise ValueError("请核对研究经验编号和版本。")
    return value


def _encode(data):
    return json.dumps(data, ensure_ascii=False, allow_nan=False, sort_keys=True, separators=(",", ":"))


def _entry(row):
    if not isinstance(row, dict) or not isinstance(row.get("src"), dict):
        raise ValueError("请核对经验来源。")
    _number(row.get("category"), 0, 2)
    for field in PUBLIC[1:]:
        value = row.get(field)
        if not isinstance(value, str) or ("\0" in value) or (
                field in ("title", "reminder", "when") and not value.strip()):
            raise ValueError("请核对经验标题、提醒和适用条件。")


def _grants(db, project, data, prior):
    if not isinstance(data, dict) or not isinstance(data.get("rows"), list):
        raise ValueError("请核对研究经验格式。")
    _number(data.get("schema"), 1, 1)
    _number(data.get("mode"), 0, 2)
    scope = data.get("scope")
    if not isinstance(scope, list) or len(scope) != 3 or not all(type(s) is bool for s in scope):
        raise ValueError("请核对学习来源。")

    saved = {row["key"]: row for row in prior["rows"] if row["group"] == 1} if prior else {}
    targets = {str(r[0]) for r in db.execute("SELECT id FROM project WHERE id<>?", (project,))}
    seen = set()
    for row in data["rows"]:
        _entry(row)
        key, versions, grants = row.get("key"), row.get("versions"), row.get("grants")
        adopted = _number(row.get("group"), 0, 2) == 1
        if (not isinstance(key, str) or not key.strip() or len(key) > 120 or "\0" in key
                or key in seen or type(row.get("paused")) is not bool
                or not isinstance(versions, list) or bool(versions) != adopted
                or not isinstance(grants, list)):
            raise ValueError("请核对经验状态和版本。")
        seen.add(key)
        for version in versions:
            _entry(version)
        if adopted and (any(row[k] != versions[-1][k] for k in PUBLIC)
                        or _encode(row["src"]) != _encode(versions[-1]["src"])):
            raise ValueError("当前经验与版本记录不一致。")

        # Validate the full prior prefix including source snapshots and dates.
        # Canonical JSON distinguishes booleans from integer source IDs.
        old = saved.pop(key, None)
        history = old["versions"] if old else []
        if (len(versions) > len(history) + 1
                or _encode(versions[:len(history)]) != _encode(history)):
            raise ValueError("已采纳的经验不可删除或改写，每次只能新增一个版本。")
        if not grants:
            continue

        # Authorize only an already saved, active version. An edited reminder
        # cannot inherit grants, even if a stale client resubmits the list.
        if (not adopted or row["paused"] or not old or old["paused"] or len(history) != len(versions)
                or any(not isinstance(g, str) or g not in targets for g in grants)
                or len(set(grants)) != len(grants)):
            raise ValueError("请先保存并启用经验，再为当前版本单独授权其他课题。")
        summary = {k: row[k] for k in PUBLIC}
        summary.update(key=key, owner=str(project), version=len(versions))
        text = _encode(summary)
        for recipient in grants:
            yield int(recipient), project, key, text
    if saved:
        raise ValueError("已采纳的经验不可删除。")


def run(db, obj):
    project = _number(obj.get("project"), 1)
    action = obj.get("action")
    if action not in ("read", "write"):
        raise ValueError("未知的研究经验操作。")
    db.execute("BEGIN IMMEDIATE" if action == "write" else "BEGIN")
    if not db.execute("SELECT 1 FROM project WHERE id=?", (project,)).fetchone():
        raise ValueError("课题不存在。")
    old = db.execute("SELECT revision,snapshot FROM project_experience WHERE project=?", (project,)).fetchone()
    revision, prior = (old[0], json.loads(old[1])) if old else (0, None)
    if action == "read":
        rows = db.execute("SELECT summary FROM experience_grant WHERE recipient=? ORDER BY owner,entry", (project,))
        return {"revision": revision, "data": prior, "shared": [json.loads(row[0]) for row in rows]}

    if _number(obj.get("revision")) != revision:
        raise RevisionConflict("研究经验已在其他窗口更新，请保留草稿并刷新后再试。")
    data = obj.get("data")
    snapshot = _encode(data)
    if len(snapshot.encode("utf-8")) > 4 * 1024**2:
        raise StateTooLarge("课题研究经验超过 4 MiB，请整理记录。")
    db.execute("""INSERT INTO project_experience(project,revision,snapshot) VALUES(?,?,?)
        ON CONFLICT(project) DO UPDATE SET revision=excluded.revision,snapshot=excluded.snapshot""",
               (project, revision + 1, snapshot))
    db.execute("DELETE FROM experience_grant WHERE owner=?", (project,))
    db.executemany("INSERT INTO experience_grant(recipient,owner,entry,summary) VALUES(?,?,?,?)",
                   _grants(db, project, data, prior))
    return {"revision": revision + 1}
