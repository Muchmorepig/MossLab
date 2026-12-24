"""Persistence shared with the native research workbench schema."""
if __package__:
    from . import chat, storage
else:
    import chat
    import storage


class RevisionConflict(ValueError):
    pass


def chat_settings(obj, field):
    # Only these three fields may be persisted, never the full provider payload.
    provider = field(obj, "provider", 16)
    if provider not in ("ollama", "openai"):
        raise ValueError("不支持的模型服务")
    base_url = field(obj, "base_url", 2000)
    chat.validate_url(base_url)
    model = field(obj, "model", 256)
    if not model.isprintable():
        raise ValueError("无效的模型名称")
    return provider, base_url, model


def chat_history(db, pid, obj):
    last = 2**63 - 1
    if "before" in obj:
        before = obj["before"]
        if type(before) is not int or not 0 < before <= last:
            raise ValueError("无效的对话位置")
        last = before - 1
    settings = db.execute("SELECT provider,base_url,model FROM project_chat_settings WHERE project=?", (pid,)).fetchone()
    rows = db.execute("""SELECT t.id,t.provider,t.base_url,t.model,t.question,t.reply,
        COALESCE(p.items,0) AS personal FROM project_chat_turn t LEFT JOIN personal_chat_turn p ON p.turn=t.id
        WHERE t.project=? AND t.id<=? ORDER BY t.id DESC LIMIT 51""", (pid, last)).fetchall()
    return {"settings": dict(settings) if settings else None,
            "turns": [dict(row) for row in reversed(rows[:50])], "more": len(rows) > 50}


def run(db, path, obj, field):
    pid = obj.get("project")
    if type(pid) is not int or not 0 < pid < 2**63 or not db.execute("SELECT 1 FROM project WHERE id=?", (pid,)).fetchone():
        raise ValueError("请选择有效课题")
    if path in ("/api/research/storage", "/api/research/location", "/api/research/sync", "/api/research/default-location"):
        return storage.settings(db, pid, path.rsplit("/", 1)[1], obj, field)
    if path == "/api/research/memory":
        rev = obj.get("revision")
        if type(rev) is not int or not 0 <= rev < 2**63-1:
            raise ValueError("请检查记忆版本")
        if "memory" not in obj:
            raise ValueError("缺少记忆字段")
        memory = field(obj, "memory", 24000, True)
        cur = (db.execute("INSERT OR IGNORE INTO project_memory VALUES(?,?,1)", (pid, memory)) if rev == 0 else
               db.execute("UPDATE project_memory SET memory=?,revision=revision+1 WHERE project=? AND revision=?",
                          (memory, pid, rev)))
        if not cur.rowcount:
            raise RevisionConflict("记忆已在其他窗口更新，请保留当前草稿并重新打开课题")
        return storage.changed(db, pid, "memory", {"revision": rev + 1})
    if path == "/api/research/chat-history":
        return chat_history(db, pid, obj)
    if path == "/api/research/chat-settings":
        db.execute("""INSERT INTO project_chat_settings(project,provider,base_url,model) VALUES(?,?,?,?)
            ON CONFLICT(project) DO UPDATE SET provider=excluded.provider,base_url=excluded.base_url,model=excluded.model""",
            (pid, *chat_settings(obj, field)))
        return {"saved": True}
    if path == "/api/research/chat-turn":
        cur = db.execute("""INSERT INTO project_chat_turn(project,provider,base_url,model,question,reply)
            VALUES(?,?,?,?,?,?)""", (pid, *chat_settings(obj, field), field(obj, "question", 12000), field(obj, "reply", 100000)))
        count = obj.get("personal", 0)
        if type(count) is not int or not 0 <= count <= 6:
            raise ValueError("个人记忆数量无效")
        if count:
            db.execute("INSERT INTO personal_chat_turn(turn,items) VALUES(?,?)", (cur.lastrowid, count))
        return storage.changed(db, pid, "chat-turn", {"id": cur.lastrowid})
    if path == "/api/research/chat-clear":
        db.execute("DELETE FROM project_chat_turn WHERE project=?", (pid,))
        return storage.changed(db, pid, "chat-clear", {"cleared": True})
    if path.endswith("/index"):
        q = field(obj, "query", 300, True)
        brief = db.execute("SELECT direction,plan,datasets,revision FROM project_brief WHERE project=?", (pid,)).fetchone()
        docs = db.execute("""SELECT id,title,source,scope FROM research_document WHERE project=?1 AND
            (?2='' OR instr(lower(title),lower(?2)) OR instr(lower(source),lower(?2)) OR instr(lower(body),lower(?2))) ORDER BY id DESC""", (pid, q))
        ideas = db.execute("SELECT content FROM project_hypothesis WHERE project=? ORDER BY id DESC", (pid,))
        return {"brief": dict(brief) if brief else None, "documents": list(map(dict, docs)), "hypotheses": [r[0] for r in ideas]}
    if path.endswith("/brief"):
        rev = obj.get("revision")
        if type(rev) is not int:
            raise ValueError("缺少课题版本")
        fields = [field(obj, key, limit, True) for key, limit in (("direction",12000), ("plan",30000), ("datasets",30000))]
        cur = (db.execute("INSERT OR IGNORE INTO project_brief VALUES(?,?,?,?,1)", [pid,*fields]) if rev == 0 else
               db.execute("UPDATE project_brief SET direction=?,plan=?,datasets=?,revision=revision+1 WHERE project=? AND revision=?", [*fields,pid,rev]))
        if not cur.rowcount:
            raise ValueError("课题已在其他窗口更新，请保留当前草稿并重新打开课题")
        return storage.changed(db, pid, "brief", {"revision":rev + 1})
    if path == "/api/research/import":
        return storage.archive(db, pid, obj, field)
    if path.endswith("/document"):
        row = db.execute("SELECT id,title,source,scope,body FROM research_document WHERE project=? AND id=?", (pid,obj.get("id"))).fetchone()
        if not row:
            raise ValueError("此课题中没有该文献")
        return dict(row)
    if path.endswith("/save-hypothesis"):
        db.execute("INSERT OR IGNORE INTO project_hypothesis(project,content) VALUES(?,?)", (pid,field(obj,"content",24000)))
        return storage.changed(db, pid, "save-hypothesis", {"saved":True})
    raise ValueError("未知操作")
