"""Local project folders. SQLite holds the recoverable copy of each managed file."""
import base64
import json
import os
from pathlib import Path
import re
import stat
import tempfile

CATEGORIES = {"local": "本地", "online": "在线", "expanded": "扩展"}
EXTENSIONS = ("pdf", "docx", "txt", "md")
MAX_ORIGINAL = 40 * 1024**2
MARKER = ".mosslab-project"
WARNING = "资料已保存在本机数据库，课题文件夹尚未同步。请检查保存位置并重新同步。"


def default_location(db):
    row = db.execute("SELECT base FROM storage_setting WHERE id=1").fetchone()
    if row:
        return row[0]
    if "MOSSLAB_DATA_DIR" in os.environ:
        return os.path.abspath(os.path.join(os.environ["MOSSLAB_DATA_DIR"], "projects"))
    return str(Path.home() / "MossLab")


def _safe_name(name):
    clean = re.sub(r'[<>:"/\\|?*\x00-\x1f\x7f-\x9f]', "_", name)
    name = clean.strip(" .")[:48].strip(" .") or "课题"
    if re.fullmatch(r"CON|PRN|AUX|NUL|COM[1-9]|LPT[1-9]", name.partition(".")[0].rstrip().upper()):
        name = "_" + name
    return name


def _path(value):
    path = Path(value)
    if (not path.is_absolute() or value.replace("\\", "/").startswith("//") or
            re.search(r"[\x00-\x1f\x7f-\x9f]", value) or ".." in re.split(r"[/\\]", value)):
        raise ValueError("请填写本机文件夹的绝对路径，不能含有上级目录或网络路径")
    if os.name == "nt" and (not re.fullmatch("[A-Za-z]:", path.drive) or
            any(":" in item or item.endswith((".", " ")) for item in path.parts[1:])):
        raise ValueError("请使用有效的本地目录名")
    return path


def _check(path, directory=False):
    """lstat also catches dangling links. Do not follow junctions into user files."""
    try:
        info = path.lstat()
    except FileNotFoundError:
        return False
    if (getattr(info, "st_file_attributes", 0) & stat.FILE_ATTRIBUTE_REPARSE_POINT or
            not (stat.S_ISDIR if directory else stat.S_ISREG)(info.st_mode)):
        raise ValueError("无法使用链接、重解析点或类型不符的文件，请选择其他位置")
    return True


def _directory(path, create=True):
    if not _check(path, directory=True):
        if not create:
            raise ValueError("课题文件夹不存在，请检查保存位置")
        path.mkdir(mode=0o700)
    return path


def _parents(path, create=True):
    for parent in reversed(path.parents):
        _directory(parent, create)


def _owner(folder, owner, repair=False):
    _parents(folder, repair)
    if repair and not _check(folder, directory=True):
        folder.mkdir(mode=0o700)
        with (folder / MARKER).open("x", encoding="ascii") as marker:
            marker.write(owner)
    _directory(folder, create=False)
    marker = folder / MARKER
    if _check(marker):
        with marker.open("rb") as handle:
            if len(owner) == 32 and handle.read(33) == owner.encode("ascii"):
                return
    raise ValueError("无法核对文件夹归属，请为课题选择其他保存位置")


def _write(path, content, lines=()):
    """Replace one managed file atomically, leaving no partial file on a failed write."""
    _check(path)
    temp = tempfile.NamedTemporaryFile(dir=path.parent, delete=False)
    try:
        with temp:
            temp.write(content if isinstance(content, bytes) else content.encode("utf-8"))
            for line in lines:
                temp.write(line.encode("utf-8"))
        os.replace(temp.name, path)
    except BaseException:
        Path(temp.name).unlink(missing_ok=True)
        raise


def _kind(source, scope):
    local = source.startswith("本地") or "本地" in scope or scope in ("PDF 可提取文本", "Word 正文")
    return "local" if local else "online"


def _memory(db, pid):
    return db.execute("SELECT memory,revision FROM project_memory WHERE project=?", (pid,)).fetchone() or ("", 0)


def _hypothesis(content):
    """Render the workbench's structured record, preserving older free-form entries."""
    try:
        item = json.loads(content)
    except (ValueError, RecursionError):
        item = None

    def text(obj, key):
        value = obj.get(key) if isinstance(obj, dict) else None
        return value if isinstance(value, str) else ""

    question = text(item, "question")
    if not question:
        return f"\n{content}\n"
    lines = [f"\n## {question}\n"]
    for key, label in (("reason", "依据"), ("test", "验证方式"), ("counter", "可削弱假设的结果"), ("method", "整理方式")):
        value = text(item, key)
        if value:
            lines.append(f"\n**{label}**　{value}\n")
    sources = item.get("sources")
    if isinstance(sources, list):
        for source in sources:
            quote = text(source, "quote").replace("\n", "\n> ")
            if quote:
                title = text(source, "title")
                page = text(source, "page")
                lines.append(f"\n> {quote}\n\n{title}{' ' + page if page else ''}\n")
    return "".join(lines)


def _conversation_notes(db, pid):
    rows = db.execute("""SELECT c.id,c.title,t.question,t.reply FROM project_chat_list c
        JOIN chat_turn_conversation m ON m.conversation=c.id
        JOIN project_chat_turn t ON t.id=m.turn AND t.project=c.project
        WHERE c.project=? ORDER BY c.id,t.id""", (pid,))
    previous = None
    for cid, title, question, reply in rows:
        if cid != previous:
            yield f"\n## {title} · 对话 #{cid}\n"
            previous = cid
        yield f"\n### 提问\n\n{question}\n\n### 回复\n\n{reply}\n"


def _export(db, pid, folder, action=None, document=None):
    if action != "import":
        notes = _directory(folder / "memory")
        if action in (None, "memory"):
            _write(notes / "MEMORY.md", _memory(db, pid)[0])
        if action in (None, "brief"):
            row = db.execute("SELECT direction,plan,datasets FROM project_brief WHERE project=?", (pid,)).fetchone()
            direction, plan, datasets = row or ("", "", "")
            _write(notes / "课题概况.md", f"# 课题概况\n\n## 研究方向\n\n{direction}\n\n## 已有方案\n\n{plan}\n\n## 已有数据\n\n{datasets}\n")
        if action in (None, "chat-turn", "chat-clear", "chat-rename", "chat-delete"):
            _write(notes / "对话记录.md", "# 对话记录\n", _conversation_notes(db, pid))
        if action in (None, "save-hypothesis"):
            ideas = db.execute("SELECT content FROM project_hypothesis WHERE project=? ORDER BY id", (pid,))
            _write(notes / "研究方向.md", "# 研究方向\n", (_hypothesis(idea) for idea, in ideas))
    if action in (None, "import"):
        papers = _directory(folder / "文献")
        for section in (*CATEGORIES.values(), "原件"):
            _directory(papers / section)
        rows = db.execute("""SELECT id,title,source,scope,body,kind,extension,original
            FROM research_document LEFT JOIN document_archive ON document=id
            WHERE project=?1 AND (?2 IS NULL OR id=?2) ORDER BY id""", (pid, document))
        for doc, title, source, scope, body, kind, extension, original in rows:
            section = CATEGORIES.get(kind or _kind(source, scope))
            if not section:
                raise ValueError("无效的文献类别")
            target = _directory(papers / section) / f"{doc}-{_safe_name(title)}.md"
            _write(target, f"# {title}\n\n来源：{source}\n\n收录范围：{scope}\n\n{body}\n")
            if original is not None:
                if extension not in EXTENSIONS:
                    raise ValueError("无效的原件类型")
                stem = title[:-(len(extension)+1)] if title.lower().endswith("." + extension) else title
                _write(_directory(papers / "原件") / f"{doc}-{_safe_name(stem)}.{extension}", original)


def _location(db, pid):
    return db.execute("SELECT path,owner,dirty FROM project_storage WHERE project=?", (pid,)).fetchone()


def _assign(db, pid, base):
    name, owner = db.execute("SELECT name,lower(hex(randomblob(16))) FROM project WHERE id=?", (pid,)).fetchone()
    label = f"{_safe_name(name)} - {pid}"
    _parents(base)
    _directory(base)
    old = _location(db, pid)
    if old and Path(old[0]).parent == base:
        try:
            _owner(_path(old[0]), old[1])
        except (OSError, ValueError):
            # Never adopt a pre-existing folder when its ownership is uncertain.
            pass
        else:
            _sync(db, pid, old, repair=False)
            return
    for i in range(1, 10001):
        folder = base / (label if i == 1 else f"{label} ({i})")
        try:
            folder.mkdir(mode=0o700)
            break
        except FileExistsError:
            continue
    else:
        raise ValueError("保存位置中有太多同名目录，请更换位置")
    with (folder / MARKER).open("x", encoding="ascii") as marker:
        marker.write(owner)
    _owner(folder, owner)
    _export(db, pid, folder)
    db.execute("""INSERT INTO project_storage(project,path,owner) VALUES(?,?,?)
        ON CONFLICT(project) DO UPDATE SET path=excluded.path,owner=excluded.owner,dirty=0""",
        (pid, str(folder), owner))


def _sync(db, pid, row, repair):
    folder = _path(row[0])
    _owner(folder, row[1], repair)
    _export(db, pid, folder)
    db.execute("UPDATE project_storage SET dirty=0 WHERE project=?", (pid,))


def _default(db, base):
    db.execute("INSERT INTO storage_setting VALUES(1,?) ON CONFLICT(id) DO UPDATE SET base=excluded.base", (str(base),))


def assign(db, pid, obj, field, new=False):
    base = _path(field(obj, "location", 4096, new) or default_location(db))
    make_default = obj.get("make_default", False)
    if type(make_default) is not bool:
        raise ValueError("默认位置设置无效")
    _assign(db, pid, base)
    if make_default:
        _default(db, base)


def settings(db, pid, action, obj, field):
    # Serialize assignment, migration and rebuilds with writes to the same database.
    if not db.in_transaction:
        db.execute("BEGIN IMMEDIATE")
    row = _location(db, pid)
    warning = None
    if action == "default-location":
        base = _path(field(obj, "location", 4096))
        _parents(base)
        _directory(base)
        with tempfile.NamedTemporaryFile(dir=base):
            pass
        _default(db, base)
    elif action == "location":
        assign(db, pid, obj, field)
    elif action == "sync":
        if row:
            _sync(db, pid, row, repair=True)
        else:
            _assign(db, pid, _path(default_location(db)))
    elif not row:
        try:
            _assign(db, pid, _path(default_location(db)))
        except (OSError, ValueError) as error:
            warning = str(error) if isinstance(error, ValueError) else WARNING
    row = _location(db, pid)
    memory, revision = _memory(db, pid)
    result = {"folder": row[0] if row else "", "default_location": default_location(db),
              "memory": memory, "revision": revision}
    if row:
        try:
            _owner(_path(row[0]), row[1])
        except (OSError, ValueError) as error:
            db.execute("UPDATE project_storage SET dirty=1 WHERE project=?", (pid,))
            warning = str(error) if isinstance(error, ValueError) else WARNING
    if warning or (row and row[2]):
        result["storage_warning"] = warning or WARNING
    return result


def changed(db, pid, action, result, document=None):
    """Caller holds the SQLite write transaction until this snapshot is finished."""
    row = _location(db, pid)
    if row:
        path, owner, dirty = row
        try:
            folder = _path(path)
            _owner(folder, owner)
            _export(db, pid, folder, action, document)
        except (OSError, ValueError):
            db.execute("UPDATE project_storage SET dirty=1 WHERE project=?", (pid,))
            dirty = True
        if dirty:
            result["storage_warning"] = WARNING
    return result


def archive(db, pid, obj, field):
    fields = [field(obj, k, limit) for k, limit in
              (("fingerprint", 128), ("title", 1000), ("source", 3000), ("scope", 80), ("body", 1000000))]
    kind = field(obj, "kind", 16, True) or ("local" if "original" in obj else _kind(fields[2], fields[3]))
    if kind not in CATEGORIES:
        raise ValueError("无效的文献类别")
    extension = original = None
    if "original" in obj:
        extension = field(obj, "extension", 4)
        if extension not in EXTENSIONS:
            raise ValueError("文献原件只支持 PDF、DOCX、TXT 和 Markdown")
        encoded = obj["original"]
        if not isinstance(encoded, str) or not 0 < len(encoded) <= 4*((MAX_ORIGINAL+2)//3):
            raise ValueError("文献原件为空或超过 40 MiB")
        original = base64.b64decode(encoded, validate=True)
        if len(original) > MAX_ORIGINAL:
            raise ValueError("单份文献原件不能超过 40 MiB")
    cur = db.execute("""INSERT INTO research_document(project,fingerprint,title,source,scope,body)
        VALUES(?,?,?,?,?,?) ON CONFLICT(project,fingerprint) DO NOTHING""", [pid, *fields])
    doc = db.execute("SELECT id FROM research_document WHERE project=? AND fingerprint=?", (pid, fields[0])).fetchone()[0]
    db.execute("""INSERT INTO document_archive(document,kind,extension,original) VALUES(?,?,?,?)
        ON CONFLICT(document) DO UPDATE SET extension=excluded.extension,original=excluded.original
        WHERE original IS NULL AND excluded.original IS NOT NULL""", (doc, kind, extension, original))
    return changed(db, pid, "import", {"added": bool(cur.rowcount)}, doc)
