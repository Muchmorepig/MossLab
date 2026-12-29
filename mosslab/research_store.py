"""Persistence shared with the native research workbench schema."""
if __package__:
    from . import chat, project_store, storage
else:
    import chat
    import project_store
    import storage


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


def conversation_id(db, pid, obj, action="chat-history"):
    if "conversation" in obj:
        cid = obj["conversation"]
        if type(cid) is not int or not 0 < cid < 2**63:
            raise ValueError("无效的对话编号")
        row = db.execute("SELECT id FROM project_chat_conversation WHERE project=? AND id=?", (pid, cid)).fetchone()
    elif action in ("chat-rename", "chat-delete"):
        raise ValueError("请选择对话")
    elif action == "chat-history" and obj.get("latest") is True:
        row = db.execute("""SELECT id FROM project_chat_conversation WHERE project=?
            ORDER BY activity DESC,id DESC LIMIT 1""", (pid,)).fetchone()
    else:
        # Old clients may only operate on the original conversation.
        row = db.execute("SELECT id FROM project_chat_conversation WHERE project=? AND legacy=1", (pid,)).fetchone()
    if not row:
        raise ValueError("此对话已删除或不属于当前课题，请刷新对话列表。")
    return row[0]


def conversation_list(db, pid, cid):
    rows = db.execute("""SELECT id,title,count,updated FROM project_chat_list WHERE project=?
        ORDER BY activity DESC,id DESC""", (pid,))
    return {"conversation": cid, "conversations": list(map(dict, rows))}


def chat_history(db, pid, obj, *, recent=False):
    last = 2**63 - 1
    if "before" in obj:
        before = obj["before"]
        if type(before) is not int or not 0 < before <= last:
            raise ValueError("无效的对话位置")
        last = before - 1
    cid = None if recent else conversation_id(db, pid, obj)
    # Only the local project review explicitly requests mixed recent turns.
    scope = "" if recent else " AND m.conversation=?"
    rows = db.execute("""SELECT t.id,t.provider,t.base_url,t.model,t.question,t.reply,
        COALESCE(p.items,0) AS personal,m.conversation,s.service_id FROM project_chat_turn t
        JOIN chat_turn_conversation m ON m.turn=t.id
        LEFT JOIN chat_turn_service s ON s.turn=t.id
        LEFT JOIN personal_chat_turn p ON p.turn=t.id WHERE t.project=? AND t.id<=?""" +
        scope + " ORDER BY t.id DESC LIMIT 51", (pid, last) if recent else (pid, last, cid)).fetchall()
    result = {"turns": [dict(row) for row in reversed(rows[:50])], "more": len(rows) > 50}
    if not recent:
        settings = db.execute("SELECT provider,base_url,model FROM project_chat_settings WHERE project=?", (pid,)).fetchone()
        result["settings"] = dict(settings) if settings else None
        result.update(conversation_list(db, pid, cid))
    return result


def change_chat(db, pid, action, obj, field):
    # Validate ownership under the same lock as the write and file export.
    if not db.in_transaction:
        db.execute("BEGIN IMMEDIATE")
    if action == "chat-create":
        cid = db.execute("""INSERT INTO project_chat_conversation(project,activity)
            SELECT ?,COALESCE(max(activity),0)+1 FROM project_chat_conversation WHERE project=?""", (pid, pid)).lastrowid
        return conversation_list(db, pid, cid)
    cid = conversation_id(db, pid, obj, action)
    result = {}
    if action == "chat-rename":
        title = field(obj, "title", 80)
        if any(ord(c) < 32 or 127 <= ord(c) <= 159 or c in "\u2028\u2029" for c in title):
            raise ValueError("对话标题应为单行文字")
        db.execute("UPDATE project_chat_conversation SET title=? WHERE project=? AND id=?", (title, pid, cid))
    elif action == "chat-turn":
        count = obj.get("personal", 0)
        if type(count) is not int or not 0 <= count <= 6:
            raise ValueError("个人记忆数量无效")
        provider, base_url, model = chat_settings(obj, field)
        service = obj.get("service_id")
        if service is not None and (type(service) is not int or not 0 < service < 2**63):
            raise ValueError("无效的服务编号")
        question = field(obj, "question", 12000)
        turn = db.execute("""INSERT INTO project_chat_turn(project,provider,base_url,model,question,reply)
            VALUES(?,?,?,?,?,?)""", (pid, provider, base_url, model, question, field(obj, "reply", 100000))).lastrowid
        if count:
            db.execute("INSERT INTO personal_chat_turn(turn,items) VALUES(?,?)", (turn, count))
        if service is not None:
            db.execute("""INSERT INTO chat_turn_service(turn,service_id)
                SELECT ?,id FROM chat_service WHERE id=? AND provider=? AND base_url=?""",
                (turn, service, provider, base_url))
        db.execute("INSERT INTO chat_turn_conversation(turn,conversation) VALUES(?,?)", (turn, cid))
        summary = " ".join(question.split())[:32].rstrip()
        db.execute("""UPDATE project_chat_conversation SET suggested=COALESCE(suggested,?)
            WHERE project=? AND id=?""", (summary, pid, cid))
        result["id"] = turn
    elif action in ("chat-clear", "chat-delete"):
        db.execute("""DELETE FROM project_chat_turn WHERE project=? AND id IN
            (SELECT turn FROM chat_turn_conversation WHERE conversation=?)""", (pid, cid))
        if action == "chat-clear":
            db.execute("UPDATE project_chat_conversation SET suggested=NULL WHERE project=? AND id=?", (pid, cid))
            result["cleared"] = True
        else:
            db.execute("DELETE FROM project_chat_conversation WHERE project=? AND id=?", (pid, cid))
            db.execute("""INSERT INTO project_chat_conversation(project,legacy) SELECT ?,1
                WHERE NOT EXISTS(SELECT 1 FROM project_chat_conversation WHERE project=?)""", (pid, pid))
            cid = conversation_id(db, pid, {"latest": True})
    result.update(conversation_list(db, pid, cid))
    return storage.changed(db, pid, action, result)


def run(db, path, obj, field):
    pid = obj.get("project")
    if type(pid) is not int or not 0 < pid < 2**63 or not db.execute("SELECT 1 FROM project WHERE id=?", (pid,)).fetchone():
        raise ValueError("请选择有效课题")
    if path in ("/api/research/storage", "/api/research/location", "/api/research/sync", "/api/research/default-location"):
        return storage.settings(db, pid, path.rsplit("/", 1)[1], obj, field)
    if path == "/api/research/project-state":
        return project_store.run(db, pid, obj)
    if path in ("/api/research/brief", "/api/research/memory"):
        kind = path.rsplit("/", 1)[1]
        result = project_store.save(db, pid, kind, obj, field)
        return storage.changed(db, pid, kind, result)
    if path in ("/api/research/chat-history", "/api/research/chat-recent"):
        if not db.in_transaction:
            db.execute("BEGIN")
        return chat_history(db, pid, obj, recent=path.endswith("/chat-recent"))
    if path == "/api/research/chat-settings":
        db.execute("""INSERT INTO project_chat_settings(project,provider,base_url,model) VALUES(?,?,?,?)
            ON CONFLICT(project) DO UPDATE SET provider=excluded.provider,base_url=excluded.base_url,model=excluded.model""",
            (pid, *chat_settings(obj, field)))
        return {"saved": True}
    if path in ("/api/research/chat-turn", "/api/research/chat-clear", "/api/research/chat-create",
                "/api/research/chat-rename", "/api/research/chat-delete"):
        return change_chat(db, pid, path.rsplit("/", 1)[1], obj, field)
    if path.endswith("/index"):
        q = field(obj, "query", 300, True)
        brief = db.execute("SELECT direction,plan,datasets,revision FROM project_brief WHERE project=?", (pid,)).fetchone()
        docs = db.execute("""SELECT id,title,source,scope FROM research_document WHERE project=?1 AND
            (?2='' OR instr(lower(title),lower(?2)) OR instr(lower(source),lower(?2)) OR instr(lower(body),lower(?2))) ORDER BY id DESC""", (pid, q))
        ideas = db.execute("SELECT content FROM project_hypothesis WHERE project=? ORDER BY id DESC", (pid,))
        return {"brief": dict(brief) if brief else None, "documents": list(map(dict, docs)), "hypotheses": [r[0] for r in ideas]}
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
