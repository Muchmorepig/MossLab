"""Persistence shared with the native research workbench schema."""
def run(db, path, obj, field):
    pid = obj.get("project")
    if type(pid) is not int or not db.execute("SELECT 1 FROM project WHERE id=?", (pid,)).fetchone():
        raise ValueError("请选择有效课题")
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
        return {"revision":rev + 1}
    if path.endswith("/import"):
        fields = [field(obj, k, lim) for k,lim in (("fingerprint",128),("title",1000),("source",3000),("scope",80),("body",1000000))]
        cur = db.execute("INSERT INTO research_document(project,fingerprint,title,source,scope,body) VALUES(?,?,?,?,?,?) ON CONFLICT(project,fingerprint) DO NOTHING",[pid,*fields])
        return {"added":bool(cur.rowcount)}
    if path.endswith("/document"):
        row = db.execute("SELECT id,title,source,scope,body FROM research_document WHERE project=? AND id=?", (pid,obj.get("id"))).fetchone()
        if not row:
            raise ValueError("此课题中没有该文献")
        return dict(row)
    if path.endswith("/save-hypothesis"):
        db.execute("INSERT OR IGNORE INTO project_hypothesis(project,content) VALUES(?,?)", (pid,field(obj,"content",24000)))
        return {"saved":True}
    raise ValueError("未知操作")
