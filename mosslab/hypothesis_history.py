"""Local, append-only hypothesis versions shared with the desktop application."""
import json
import re

from project_store import RevisionConflict

CONFLICT = "假设已在其他窗口更新，请保留草稿并核对最新版本。"
TOKEN_CONFLICT = "保存编号已用于另一项修改，请核对历史记录。"
FIELDS = ("question", "prediction", "scope", "rationale", "alternative", "counter", "test", "reason", "author")


def _number(value, minimum=1):
    if type(value) is not int or not minimum <= value < 2**53:
        raise ValueError("无效的版本或记录编号。")
    return value


def _content(obj, revision):
    # Persist only known hypothesis fields, never the raw request.
    data = {}
    for key in FIELDS:
        value = obj.get(key, "")
        limit = {"question": 500, "author": 120}.get(key, 4000)
        if not isinstance(value, str) or len(value) > limit or "\0" in value:
            raise ValueError("假设字段类型错误、过长或含空字符。")
        value = value.strip()
        if key in ("question", "author") and re.search(r"[\x00-\x1f\x7f-\x9f]", value):
            raise ValueError("问题和记录人应为单行文字。")
        data[key] = value
    if not data["question"] or not data["prediction"] or revision and not data["reason"]:
        raise ValueError("请填写研究问题和预测，修订时还需填写修订理由。")
    return data


def _import_notes(db, pid):
    # Older app versions and the existing notebook can still append new notes.
    notes = db.execute("SELECT id,content FROM untracked_hypothesis WHERE project=? ORDER BY id", (pid,)).fetchall()
    for legacy, raw in notes:
        try:
            note = json.loads(raw)
        except (ValueError, RecursionError):
            continue
        if not isinstance(note, dict) or not isinstance(note.get("question"), str) or not note["question"].strip():
            continue
        data = {k: note[k] if isinstance(note.get(k), str) else "" for k in FIELDS}
        # The old 'reason' meant supporting rationale, not a revision note.
        data.update(author="", rationale=data["rationale"] or data["reason"], reason="")
        # json.loads can accept unpaired surrogates that SQLite cannot encode.
        if any(re.search(r"[\ud800-\udfff]", value) for value in data.values()):
            continue
        hid = db.execute("INSERT INTO hypothesis_record(project,legacy_id) VALUES(?,?)", (pid, legacy)).lastrowid
        db.execute("""INSERT INTO hypothesis_version(project,hypothesis,version,content,created)
                      VALUES(?,?,1,?,NULL)""", (pid, hid, json.dumps(data, ensure_ascii=False)))


def _new_record(db, pid, parent, question_id):
    root = None
    if parent is not None:
        row = db.execute("""SELECT COALESCE(root_id,id),question_id FROM hypothesis_record
                            WHERE project=? AND id=?""", (pid, parent)).fetchone()
        if not row:
            raise ValueError("本课题中没有该假设。")
        root, question_id = row
    elif question_id is not None:
        if not db.execute("SELECT 1 FROM result_question WHERE project=? AND id=?", (pid, question_id)).fetchone():
            raise ValueError("本课题中没有该研究问题。")
        row = db.execute("""SELECT COALESCE(root_id,id) FROM hypothesis_record
                            WHERE project=? AND question_id=? ORDER BY id LIMIT 1""", (pid, question_id)).fetchone()
        root = row[0] if row else None
    return db.execute("""INSERT INTO hypothesis_record(project,root_id,parent,question_id)
                         VALUES(?,?,?,?)""", (pid, root, parent, question_id)).lastrowid


def _save(db, pid, obj):
    hid, parent, qid = (_number(obj[k]) if k in obj else None for k in ("id", "parent", "question_id"))
    base = _number(obj.get("base"), 0)
    if bool(hid) != bool(base) or sum(bool(n) for n in (hid, parent, qid)) > 1:
        raise ValueError("请检查假设编号、版本和关联方式。")
    token = obj.get("token")
    if not isinstance(token, str) or not re.fullmatch(r"[A-Za-z0-9_-]{1,100}", token):
        raise ValueError("保存编号无效。")
    data = _content(obj, bool(hid))
    results = obj.get("results")
    if not isinstance(results, list) or len(results) > 64 or len({_number(n) for n in results}) != len(results):
        raise ValueError("每版最多关联 64 项不同的研究结果。")
    # A lost response may be retried even after another window has saved again.
    prior = db.execute("SELECT * FROM hypothesis_history WHERE project=? AND token=?", (pid, token)).fetchone()
    if prior:
        if (prior["version"] != base + 1 or (hid and hid != prior["id"])
                or (not hid and (parent != prior["parent"] or (not parent and qid != prior["question_id"])))
                or json.loads(prior["content"]) != data or json.loads(prior["results"]) != results):
            raise RevisionConflict(TOKEN_CONFLICT)
        return prior["id"]
    for rid in results:
        if not db.execute("SELECT 1 FROM result_version WHERE project=? AND id=?", (pid, rid)).fetchone():
            raise ValueError("本课题中没有该成果版本。")
    if hid:
        current = db.execute("SELECT MAX(version) FROM hypothesis_version WHERE project=? AND hypothesis=?",
                             (pid, hid)).fetchone()[0]
        if current is None:
            raise ValueError("本课题中没有该假设。")
        if current != base:
            raise RevisionConflict(CONFLICT)
    else:
        hid = _new_record(db, pid, parent, qid)
    db.execute("INSERT INTO hypothesis_version(project,hypothesis,version,content,token) VALUES(?,?,?,?,?)",
               (pid, hid, base+1, json.dumps(data, ensure_ascii=False), token))
    db.executemany("""INSERT INTO hypothesis_result(project,hypothesis,version,position,result_id)
                      VALUES(?,?,?,?,?)""", ((pid, hid, base+1, pos, rid) for pos, rid in enumerate(results)))
    return hid


def run(db, obj):
    pid = _number(obj.get("project"))
    if obj.get("action") not in ("list", "save"):
        raise ValueError("未知的假设操作。")
    db.execute("BEGIN IMMEDIATE")
    if not db.execute("SELECT 1 FROM project WHERE id=?", (pid,)).fetchone():
        raise ValueError("该课题不存在。")
    _import_notes(db, pid)
    response = {"items": []}
    if obj["action"] == "save":
        response["saved_id"] = _save(db, pid, obj)
    items = response["items"]
    for row in db.execute("SELECT * FROM hypothesis_history WHERE project=? ORDER BY id DESC, version DESC", (pid,)):
        if not items or items[-1]["id"] != row["id"]:
            record = {k: row[k] for k in ("id", "group_id", "question_id", "legacy_id", "legacy_content")}
            items.append(dict(record, versions=[]))
        version = dict(json.loads(row["content"]), results=json.loads(row["results"]),
                       version=row["version"], created=row["created"])
        items[-1]["versions"].append(version)
    return response
