"""Per-project review drafts and immutable snapshots of approved versions."""
import json


class RevisionConflict(ValueError):
    pass


class StateTooLarge(ValueError):
    pass


def _integer(value, minimum=0):
    if type(value) is not int or not minimum <= value < 2**53 - 1:
        raise ValueError("无效的版本或记录编号")
    return value


def _history(db, pid, before=2**63 - 1):
    rows = db.execute("""SELECT id,kind,revision,source,created FROM project_history
        WHERE project=? AND id<? ORDER BY id DESC LIMIT 100""", (pid, before))
    return [dict(row) for row in rows]


def _write(db, pid, obj):
    if not isinstance(obj, dict):
        raise ValueError("缺少课题状态")
    rev = _integer(obj.get("revision"))
    data = obj.get("data")
    if not (isinstance(data, dict) and type(data.get("schema")) is int and data["schema"] == 1
            and isinstance(data.get("enabled"), bool)
            and all(isinstance(data.get(key), list) and all(isinstance(item, dict) for item in data[key])
                    for key in ("notes", "suggestions"))):
        raise ValueError("课题状态格式或版本无效")
    snapshot = json.dumps(data, ensure_ascii=False, allow_nan=False, separators=(",", ":"))
    if len(snapshot.encode("utf-8")) > 4 * 1024**2:
        raise StateTooLarge("课题状态超过 4 MiB，请整理研究笔记和待确认建议")
    if rev == 0:
        changed = db.execute("""INSERT INTO project_state(project,revision,snapshot) VALUES(?,1,?)
            ON CONFLICT(project) DO NOTHING""", (pid, snapshot))
    else:
        changed = db.execute("""UPDATE project_state SET revision=revision+1,snapshot=?
            WHERE project=? AND revision=?""", (snapshot, pid, rev))
    if not changed.rowcount:
        raise RevisionConflict("课题状态已在其他窗口更新，请保留当前草稿并重新打开课题")
    return rev + 1


def run(db, pid, obj):
    action = obj.get("action")
    if action == "write":
        return {"revision": _write(db, pid, obj)}
    if action == "read":
        before = _integer(obj["before"], 1) if "before" in obj else 2**63 - 1
        if not db.in_transaction:
            db.execute("BEGIN")
        row = db.execute("SELECT revision,snapshot FROM project_state WHERE project=?", (pid,)).fetchone()
        return {"revision": row[0] if row else 0, "data": json.loads(row[1]) if row else None,
                "history": _history(db, pid, before)}
    if action == "history":
        row = db.execute("""SELECT id,kind,revision,source,created,direction,plan,datasets,memory
            FROM project_history WHERE project=? AND id=?""", (pid, _integer(obj.get("id"), 1))).fetchone()
        if not row:
            raise ValueError("此课题中没有该历史记录")
        fields = ("memory",) if row["kind"] == "memory" else ("direction", "plan", "datasets")
        return {**{key: row[key] for key in ("id", "kind", "revision", "source", "created")},
                "content": {key: row[key] for key in fields}}
    raise ValueError("无效的课题状态操作")


def save(db, pid, kind, obj, field):
    """Commit the approval and the new version before publishing a Markdown copy."""
    rev = _integer(obj.get("revision"))
    source = field(obj, "source", 2000, True) or "手动编辑"
    if kind == "brief":
        names = ("direction", "plan", "datasets")
        values = tuple(field(obj, key, limit, True) for key, limit in zip(names, (12000, 30000, 30000)))
    else:
        if "memory" not in obj:
            raise ValueError("缺少记忆字段")
        names = ("memory",)
        values = (field(obj, "memory", 24000, True),)
    if not db.in_transaction:
        db.execute("BEGIN IMMEDIATE")
    # Only the two fixed column lists above and the routed kind are interpolated.
    columns = ",".join(names)
    table = "project_brief" if kind == "brief" else "project_memory"
    old = db.execute(f"SELECT revision,{columns} FROM {table} WHERE project=?", (pid,)).fetchone()
    if rev != (old[0] if old else 0):
        raise RevisionConflict("课题内容已在其他窗口更新，请保留当前草稿并重新打开课题")
    result = {}
    if "state" in obj:
        result["state_revision"] = _write(db, pid, obj["state"])
    if not old or old[1:] != values:
        rev += 1
        marks = ",".join("?" for _ in names)
        assignments = ",".join(f"{key}=excluded.{key}" for key in names)
        db.execute(f"""INSERT INTO {table}(project,revision,{columns}) VALUES(?,?,{marks})
            ON CONFLICT(project) DO UPDATE SET revision=excluded.revision,{assignments}""",
                   (pid, rev, *values))
        db.execute(f"""INSERT INTO project_history(project,kind,revision,source,{columns})
            VALUES(?,?,?,?,{marks})""", (pid, kind, rev, source, *values))
    return {**result, "revision": rev, "history": _history(db, pid)}
