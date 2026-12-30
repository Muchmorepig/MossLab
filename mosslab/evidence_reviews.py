"""Manual, project-local reviews. Only explicit confirmation appends to memory."""
import json
import re

import project_store
import storage


def _number(value, minimum=1):
    if type(value) is not int or not minimum <= value < 2**53:
        raise ValueError("无效的复评编号或版本。")
    return value


def _text(obj, key, limit, optional=False):
    value = obj.get(key, "")
    if not isinstance(value, str) or len(value) > limit or re.search(r"[\0\ud800-\udfff]", value):
        raise ValueError("复评字段类型错误、过长或包含无效字符。")
    value = value.strip()
    if not optional and not value:
        raise ValueError("请补全复评和证据资料。")
    if key in ("title", "author", "source", "locator", "label") and re.search(r"[\x00-\x1f\x7f-\x9f]", value):
        raise ValueError("标题、记录人、来源和位置应为单行文字。")
    return value


def _choice(obj, key, options):
    value = _text(obj, key, 32)
    if value not in options:
        raise ValueError("请检查复评意见、材料类型、数据关系或证据方向。")
    return value


def _material(db, project, item):
    """Resolve references inside the project, without reading or opening source files."""
    if not isinstance(item, dict):
        raise ValueError("请检查证据材料格式。")
    kind = _choice(item, "kind", ("result", "document", "sample"))
    ref = _number(item.get("ref"), 0 if kind == "sample" else 1)
    locator = _text(item, "locator", 200, optional=kind == "result")
    quote = _text(item, "quote", 4000, optional=kind == "result")
    if kind == "result":
        row = db.execute("SELECT path,version FROM result_version WHERE project=? AND id=?",
                         (project, ref)).fetchone()
        if not row or locator or quote:
            raise ValueError("请引用本课题中有效的成果版本。")
        label = f"{row[0]} · v{row[1]}"
    elif kind == "document":
        row = db.execute("SELECT title FROM research_document WHERE project=? AND id=? AND instr(body,?)>0",
                         (project, ref, quote)).fetchone()
        if not row:
            raise ValueError("请核对当前课题的文献和引文原文。")
        label = row[0]
    else:
        if ref != 0:
            raise ValueError("样本表快照不接受其他材料编号。")
        label = _text(item, "label", 500)
    return dict(kind=kind, ref=ref, label=label, locator=locator, quote=quote)


def _content(db, project, obj):
    decision = _choice(obj, "decision", ("agree", "dissent", "defer"))
    items = obj.get("evidence")
    if not isinstance(items, list) or not 1 <= len(items) <= 64:
        raise ValueError("每次复评请关联 1 至 64 条材料。")
    evidence, seen, groups = [], set(), {}
    for item in items:
        record = _material(db, project, item)
        identity = (record["kind"], record["ref"], record["label"], record["locator"], record["quote"])
        if identity in seen:
            raise ValueError("同一条材料只能关联一次。")
        seen.add(identity)
        source = _text(item, "source", 120)
        relation = _choice(item, "relation", ("independent", "partial", "unknown"))
        basis = _text(item, "basis", 500)
        if groups.setdefault(source, (relation, basis)) != (relation, basis):
            raise ValueError("同一来源的数据关系和分组依据必须一致。")
        evidence.append(dict(record, source=source, relation=relation, basis=basis,
                             stance=_choice(item, "stance", ("support", "refute", "limit", "unclear")),
                             interpretation=_text(item, "interpretation", 2000)))
    return dict(title=_text(obj, "title", 500), reason=_text(obj, "reason", 4000),
                unresolved=_text(obj, "unresolved", 2000, True), author=_text(obj, "author", 120, True),
                decision=decision, opinion=_text(obj, "opinion", 2000, decision == "agree"), evidence=evidence)


def _save(db, project, obj):
    hypothesis, version = _number(obj.get("hypothesis")), _number(obj.get("version"))
    base = _number(obj.get("base"), 0)
    token = obj.get("token")
    if not isinstance(token, str) or not re.fullmatch(r"[a-zA-Z0-9_-]{1,100}", token):
        raise ValueError("复评保存编号无效。")
    key = (project, hypothesis, version)
    if not db.execute("SELECT 1 FROM hypothesis_version WHERE project=? AND hypothesis=? AND version=?", key).fetchone():
        raise ValueError("本课题没有该假设版本。")
    data = _content(db, project, obj)
    # Both new reviews and unchanged retries have a durable idempotency token.
    prior = db.execute("""SELECT r.id,r.hypothesis,r.version,r.content,q.base
        FROM evidence_review_request q JOIN evidence_review r ON r.project=q.project AND r.id=q.review
        WHERE q.project=? AND q.token=?""", (project, token)).fetchone()
    if prior:
        if prior[1:3] != (hypothesis, version) or prior["base"] != base or json.loads(prior["content"]) != data:
            raise project_store.RevisionConflict("保存编号已用于另一项复评，请核对历史。")
        return prior["id"]
    previous = db.execute("""SELECT id,seq,content FROM evidence_review
        WHERE project=? AND hypothesis=? AND version=? ORDER BY seq DESC LIMIT 1""", key).fetchone()
    if base != (previous["seq"] if previous else 0):
        raise project_store.RevisionConflict("其他窗口已保存新的复评，请先核对。")
    if previous and json.loads(previous["content"]) == data:
        db.execute("INSERT INTO evidence_review_retry(project,token,review) VALUES(?,?,?)",
                   (project, token, previous["id"]))
        return previous["id"]
    return db.execute("""INSERT INTO evidence_review(project,hypothesis,version,seq,token,content)
        VALUES(?,?,?,?,?,?)""", (*key, base + 1, token, json.dumps(data, ensure_ascii=False))).lastrowid


def _memory(db, project, obj, field):
    review = _number(obj.get("id"))
    row = db.execute("""SELECT hypothesis,version,seq,content,memory_revision FROM evidence_review
        WHERE project=? AND id=?""", (project, review)).fetchone()
    if not row:
        raise ValueError("本课题没有该复评。")
    hid, version, seq, raw, confirmed = row
    data = json.loads(raw)
    if data["decision"] != "agree":
        raise ValueError("仅同意的复评可追加到课题记忆。")
    if confirmed is not None or db.execute("""SELECT 1 FROM evidence_review
        WHERE project=? AND hypothesis=? AND version=? AND seq>?""", (project, hid, version, seq)).fetchone():
        raise project_store.RevisionConflict("复评已确认或有更新，请刷新后核对。")
    memory, revision = db.execute("SELECT memory,revision FROM project_memory WHERE project=?",
                                  (project,)).fetchone() or ("", 0)
    # Rebuild from the saved review for both preview and confirmation. Client text
    # and the private evidence, citations and opinion are never copied implicitly.
    addition = f"[H{hid:02d} · v{version} · 第 {seq} 次复评] {data['title']}\n依据　{data['reason']}"
    if data["unresolved"]:
        addition += "\n待核对　" + data["unresolved"]
    new_memory = memory + ("\n\n" if memory else "") + addition
    if len(new_memory) > 24000:
        raise ValueError("追加后超过课题记忆的 24000 字上限，请先整理记忆。")
    if obj["action"] == "preview":
        return dict(memory=memory, revision=revision, addition=addition, new_memory=new_memory)
    if obj.get("confirmed") is not True:
        raise ValueError("请预览并明确确认追加到课题记忆。")
    change = dict(memory=new_memory, revision=_number(obj.get("revision"), 0), source="假设复评")
    result = project_store.save(db, project, "memory", change, field)
    db.execute("UPDATE evidence_review SET memory_revision=? WHERE project=? AND id=?",
               (result["revision"], project, review))
    return storage.changed(db, project, "memory", dict(result, memory=new_memory))


def run(db, obj, field):
    project = _number(obj.get("project"))
    action = obj.get("action")
    if action not in ("list", "save", "preview", "confirm"):
        raise ValueError("未知的复评操作。")
    db.execute("BEGIN IMMEDIATE" if action in ("save", "confirm") else "BEGIN")
    if not db.execute("SELECT 1 FROM project WHERE id=?", (project,)).fetchone():
        raise ValueError("该课题不存在。")
    if action in ("preview", "confirm"):
        return _memory(db, project, obj, field)
    response = {}
    if action == "save":
        response["saved_id"] = _save(db, project, obj)
    rows = db.execute("""SELECT id,project,hypothesis,version,seq,created,memory_revision,content
        FROM evidence_review WHERE project=? ORDER BY id DESC""", (project,))
    response["reviews"] = []
    for row in rows:
        review = dict(row)
        review.update(json.loads(review.pop("content")))
        response["reviews"].append(review)
    return response
