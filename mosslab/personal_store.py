"""Workspace snapshot storage shared with the desktop app (src/personal.rs)."""
import json

SCHEMA = """
CREATE TABLE IF NOT EXISTS personal_context(
    id INTEGER PRIMARY KEY CHECK(id=1),
    revision INTEGER NOT NULL CHECK(revision>0),
    snapshot TEXT NOT NULL
);
"""


def run(db, obj):
    if obj.get("action") == "read":
        row = db.execute("SELECT revision,snapshot FROM personal_context WHERE id=1").fetchone()
        if not row:
            return 200, {"revision": 0, "data": None}
        return 200, {"revision": row[0], "data": json.loads(row[1])}
    if obj.get("action") != "write":
        raise ValueError("无效的个人空间操作")

    revision, data = obj.get("revision"), obj.get("data")
    if type(revision) is not int or not 0 <= revision < 2**53 - 1:
        raise ValueError("无效的个人空间版本")
    if not (isinstance(data, dict) and type(data.get("schema")) is int and data["schema"] == 1
            and isinstance(data.get("settings"), dict) and isinstance(data.get("entries"), list)):
        raise ValueError("个人空间数据格式或版本无效")
    text = json.dumps(data, ensure_ascii=False, allow_nan=False, separators=(",", ":"))
    if len(text.encode("utf-8")) > 4 * 1024**2:
        return 413, {"error": "个人空间数据超过 4 MiB，请先导出并整理"}
    if revision == 0:
        cursor = db.execute("INSERT INTO personal_context(id,revision,snapshot) VALUES(1,1,?) "
                            "ON CONFLICT(id) DO NOTHING", (text,))
    else:
        cursor = db.execute("UPDATE personal_context SET snapshot=?, revision=revision+1 "
                            "WHERE id=1 AND revision=?", (text, revision))
    if cursor.rowcount != 1:
        return 409, {"error": "个人空间已在其他窗口更新，请重新打开后再试"}
    return 200, {"revision": revision + 1}
