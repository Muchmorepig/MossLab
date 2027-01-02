"""Local agenda snapshots and explicit, bounded source projections. See src/agenda.rs."""
import hashlib
import json
import re

from project_store import RevisionConflict, StateTooLarge

DEFAULT = {"results": True, "hypotheses": True, "papers": False, "notes": True}
PER_KIND = 768 * 1024


def _encode(value):
    return json.dumps(value, ensure_ascii=False, allow_nan=False, separators=(",", ":"))


def _validate(data):
    if not (isinstance(data, dict) and type(data.get("schema")) is int and data["schema"] == 1
            and type(data.get("mode")) is int and data["mode"] in (0, 1, 2)
            and isinstance(data.get("scope"), dict)
            and all(type(data["scope"].get(k)) is bool for k in DEFAULT)
            and all(isinstance(data.get(k), list) and len(data[k]) <= 4096
                    and all(isinstance(item, dict) for item in data[k]) for k in ("items", "plans"))):
        raise ValueError("研究议程格式或版本无效。")
    snapshot = _encode(data)
    if len(snapshot.encode()) > 4 * 1024**2:
        raise StateTooLarge("课题研究议程超过 4 MiB，请整理记录。")
    return snapshot


def _text(obj, key):
    return obj[key] if isinstance(obj.get(key), str) else ""


def _join(obj, *keys):
    return "\n".join(_text(obj, k) for k in keys if _text(obj, k))


class _Sources:
    """A type cannot exhaust the space for other types. A skipped row is reported."""
    def __init__(self):
        self.rows = []
        self.truncated = False
        self.sizes = {}
        self.counts = {}

    def add(self, kind, title, text, created, ref, group="", *, cut=False):
        key = ref["id"]
        if kind == "hypothesis" and ref["legacy_id"] is not None:
            # Reading old notebook entries must neither migrate nor duplicate them.
            key = f"legacy-{ref['legacy_id']}"
        version = ref.get("seq", ref["version"])
        cut = cut or len(title) > 500 or len(text) > 3000
        item = dict(id=f"{kind}:{key}:v{version}", kind=kind, title=title[:500], text=text[:3000],
                    created=created or "", group=group, ref=ref, truncated=cut)
        size = self.sizes.get(kind, 0) + len(_encode(item).encode())
        if self.counts.get(kind, 0) >= 100 or size > PER_KIND:
            self.truncated = True
            return False
        self.sizes[kind] = size
        self.counts[kind] = self.counts.get(kind, 0) + 1
        self.truncated |= cut
        self.rows.append(item)
        return True

    def results(self, db, pid):
        for row in db.execute("SELECT * FROM agenda_result WHERE project=? ORDER BY id DESC LIMIT 101", (pid,)):
            raw = json.loads(row["sources"])
            ref = {k: row[k] for k in ("id", "version", "question", "question_id", "path")}
            ref["latest"] = bool(row["latest"])
            for k in ("script", "input", "note", "parameters"):
                ref[k] = _text(raw, k)
            # A path or matching filename is not evidence of shared samples.
            fp = _text(raw, "input_fingerprint").lower()
            group = fp if re.fullmatch("sha256:[0-9a-f]{64}", fp) else ""
            if not self.add("result", ref["question"] or ref["path"], _join(ref, "note", "parameters", "path"),
                            row["created"], ref, group):
                break

    def hypotheses(self, db, pid, scope):
        # Read only the fields used by the notebook. Do not copy its embedded source quotes.
        query = """SELECT * FROM agenda_hypothesis WHERE project=?
                   ORDER BY created DESC,id DESC,version DESC LIMIT 101"""
        for row in db.execute(query, (pid,)):
            data = json.loads(row["content"])
            ref = {k: row[k] for k in ("id", "group_id", "question_id", "legacy_id", "version")}
            ref.update(latest=bool(row["latest"]), results=json.loads(row["results"]) if scope["results"] else [])
            if not self.hypothesis(data, row["created"], ref):
                break
        for row in db.execute("SELECT id,content FROM untracked_hypothesis WHERE project=? ORDER BY id DESC LIMIT 101", (pid,)):
            try:
                data = json.loads(row["content"])
                if not isinstance(data, dict) or not _text(data, "question").strip():
                    continue
                key = f"legacy-{row['id']}"
                if not self.hypothesis(data, "", dict(id=key, version=1, group_id=key, question_id=None,
                                                     legacy_id=row["id"], latest=True, results=[])):
                    break
            except (ValueError, RecursionError):
                continue

    def hypothesis(self, data, created, ref):
        for k in ("question", "prediction", "scope", "rationale", "alternative", "counter", "test", "reason"):
            ref[k] = _text(data, k)
        if isinstance(ref["id"], str):
            ref.update(rationale=ref["rationale"] or ref["reason"], reason="")
        return self.add("hypothesis", ref["question"], _join(ref, "prediction", "counter", "alternative",
                        "test", "rationale", "scope", "reason"), created, ref)

    def reviews(self, db, pid, scope):
        for row in db.execute("SELECT * FROM agenda_review WHERE project=? ORDER BY id DESC LIMIT 101", (pid,)):
            raw = json.loads(row["content"])
            ref = {k: row[k] for k in ("id", "hypothesis", "version", "seq")}
            ref.update(latest=bool(row["latest"]), current=bool(row["current"]))
            for k in ("decision", "opinion", "unresolved", "reason"):
                ref[k] = _text(raw, k)
            evidence = []
            cut = False
            for item in raw["evidence"]:
                if ((item["kind"] == "document" and not scope["papers"])
                        or (item["kind"] == "result" and not scope["results"])):
                    continue
                record = {k: item[k] for k in ("kind", "ref", "source", "relation", "stance")}
                for k in ("label", "locator", "quote", "basis", "interpretation"):
                    cut |= len(item[k]) > 500
                    record[k] = item[k][:500]
                evidence.append(record)
            ref.update(evidence=evidence, excluded=len(raw["evidence"]) - len(evidence))
            groups = {item["source"] for item in evidence}
            group = "review:" + next(iter(groups)) if len(groups) == 1 and not ref["excluded"] else ""
            if not self.add("review", raw["title"], _join(ref, "opinion", "unresolved", "reason"),
                            row["created"], ref, group, cut=cut):
                break

    def papers(self, db, pid):
        for row in db.execute("SELECT * FROM agenda_paper WHERE project=? ORDER BY id DESC LIMIT 101", (pid,)):
            ref = dict(id=row["id"], version=1, source=row["source"], scope=row["scope"])
            if not self.add("paper", row["title"], row["excerpt"], "", ref, row["source_group"]):
                break

    def notes(self, db, pid):
        brief = db.execute("""SELECT b.revision,b.direction,b.plan,b.datasets,h.created FROM project_brief b
            LEFT JOIN project_history h ON h.project=b.project AND h.kind='brief' AND h.revision=b.revision
            WHERE b.project=?""", (pid,)).fetchone()
        if brief:
            parts = [brief[k] for k in ("direction", "plan", "datasets") if brief[k]]
            if parts:
                self.add("brief", "课题概况", "\n".join(s[:1000] for s in parts), brief["created"],
                         dict(id=pid, version=brief["revision"]), cut=any(len(s) > 1000 for s in parts))
        state = db.execute("SELECT snapshot FROM project_state WHERE project=?", (pid,)).fetchone()
        if state:
            for note in json.loads(state[0])["notes"]:
                key, title, body = (_text(note, k) for k in ("id", "title", "body"))
                if not key or len(key) > 120 or not body.strip():
                    continue
                updated = _text(note, "updatedAt")
                version = hashlib.sha256((title + "\0" + body).encode()).hexdigest()[:16]
                if not self.add("note", title, body, updated, dict(id=key, version=version)):
                    break
        # Only approved summaries, never their private drafts, source excerpts or grants.
        saved = db.execute("SELECT snapshot FROM project_experience WHERE project=?", (pid,)).fetchone()
        if saved:
            for exp in json.loads(saved[0])["rows"]:
                if exp["group"] != 1 or exp["paused"] or not exp["versions"]:
                    continue
                ref = dict(id=exp["key"], key=exp["key"], version=len(exp["versions"]))
                cut = False
                for k in ("when", "except", "reminder", "recheck"):
                    cut |= len(exp[k]) > 1000
                    ref[k] = exp[k][:1000]
                if not self.add("experience", exp["title"], _join(ref, "reminder", "when", "except", "recheck"),
                                _text(exp["versions"][-1], "created"), ref, cut=cut):
                    break


def run(db, obj):
    pid, action = obj.get("project"), obj.get("action")
    if type(pid) is not int or not 0 < pid < 2**53 or action not in ("read", "write", "sources"):
        raise ValueError("请核对课题或研究议程操作。")
    db.execute("BEGIN IMMEDIATE" if action == "write" else "BEGIN")
    if not db.execute("SELECT 1 FROM project WHERE id=?", (pid,)).fetchone():
        raise ValueError("课题不存在。")
    old = db.execute("SELECT revision,snapshot FROM project_agenda WHERE project=?", (pid,)).fetchone()
    revision, data = (old[0], json.loads(old[1])) if old else (0, None)
    if action == "sources":
        scope = data["scope"] if data else DEFAULT
        out = _Sources()
        if scope["results"]:
            out.results(db, pid)
        if scope["hypotheses"]:
            out.hypotheses(db, pid, scope)
            out.reviews(db, pid, scope)
        if scope["papers"]:
            out.papers(db, pid)
        if scope["notes"]:
            out.notes(db, pid)
        return dict(revision=revision, sources=out.rows, truncated=out.truncated)
    if action == "write":
        if type(obj.get("revision")) is not int or not 0 <= obj["revision"] < 2**53:
            raise ValueError("请核对研究议程版本。")
        if obj["revision"] != revision:
            raise RevisionConflict("研究议程已在其他窗口更新，请保留草稿并刷新后再试。")
        data = obj.get("data")
        revision += 1
        db.execute("""INSERT INTO project_agenda(project,revision,snapshot) VALUES(?,?,?)
                      ON CONFLICT(project) DO UPDATE SET revision=excluded.revision,snapshot=excluded.snapshot""",
                   (pid, revision, _validate(data)))
    return dict(revision=revision, data=data)
