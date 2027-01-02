"""Session discovery and explicit controls for one SSH binding. Sent on stdin."""
import hashlib
from datetime import datetime, timezone
import json
import os
from pathlib import Path
import re
import shutil
import stat
import subprocess
import sys
import time
import unicodedata

LIMIT = 60
THREAD = re.compile(r"[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}")
LANES = range(32)


def owned(path, test):
    meta = path.lstat()
    if not test(meta.st_mode) or meta.st_uid != os.getuid():
        raise PermissionError("Unexpected file owner or type")
    return meta


def legacy_name(root, slot, lane):
    suffix = b"\0" + str(lane).encode("ascii") if lane else b""
    key = os.fsencode(root) + b"\0" + slot.encode("ascii") + suffix
    return "mosslab-" + hashlib.sha256(key).hexdigest()[:24]


# Snapshot the entire private server. Only validated identifiers and numeric
# flags enter the final tmux format expression, never project paths or titles.
_LEGACY_FORMAT = "|".join("#{%s}" % field for field in (
    "session_name", "pid", "pane_id", "pane_pid", "session_created", "session_attached",
    "session_windows", "window_panes", "window_linked", "pane_dead", "pane_in_mode",
    "alternate_on", "MOSSLAB_SLOT", "MOSSLAB_LANE", "MOSSLAB_WECHAT", "MOSSLAB_SHELL"))


def legacy_has_jobs(pid):
    # A disowned descendant may still share the tty after its parent exits.
    # Check session membership, not just the foreground process group.
    try:
        if (Path("/proc") / str(pid) / "task" / str(pid) / "children").read_bytes().strip():
            return True
        fallback = False
    except FileNotFoundError:
        # Some kernels omit the children file. Check owned PPIDs instead.
        fallback = True
    deadline = time.monotonic() + .10
    with os.scandir("/proc") as entries:
        for entry in entries:
            if time.monotonic() >= deadline:
                raise TimeoutError
            if not entry.name.isdigit() or int(entry.name) == pid:
                continue
            try:
                if os.getsid(int(entry.name)) == pid:
                    return True
                if fallback and entry.stat().st_uid == os.getuid():
                    fields = (Path(entry.path) / "stat").read_bytes().rsplit(b") ", 1)[-1].split()
                    if len(fields) < 2 or int(fields[1]) == pid:
                        return True
            except (ProcessLookupError, FileNotFoundError):
                continue
    return False


def legacy_guard(tmux, root, slot, lane, instance):
    """Return a reason, or a validated pane identity for a second check."""
    name = legacy_name(root, slot, lane)
    meta = _ws_socket(name)
    if not meta or not instance.startswith("%d-%d-" % meta):
        return "changed", None
    rows = _ws_query(tmux, name, "list-panes", "-a", "-F", _LEGACY_FORMAT).splitlines()
    if len(rows) != 1:
        return "protected", None
    (label, server, pane, pid, created, attached, windows, panes, linked, dead,
     mode, alt, binding, number, wechat, shell) = rows[0].split("|")
    if (label != name or binding != slot or number != str(lane)
            or not all(n.isdigit() for n in (server, pid, created, attached))
            or not re.fullmatch("%[0-9]+", pane) or wechat not in ("0", "1")):
        return "unknown", None
    if instance != "%d-%d-%s-%s" % (*meta, pid, created):
        return "changed", None
    if attached != "0":
        return "attached", None
    if (shell != "1" or (lane == 0 and wechat == "1") or (windows, panes, linked, dead) != ("1", "1", "0", "0")
            or "agent" not in globals() or agent["managed_lane"](root, slot, lane)):
        return "protected", None
    if (mode != "0" or alt != "0" or not idle_shell(int(pid), parent=int(server))
            or legacy_has_jobs(int(pid))):
        return "busy", None
    # A shell invoked with -c, a script, or a replaced foreground process is
    # not the old interactive Shell that MossTerm launched.
    proc = Path("/proc") / pid
    args = (proc / "cmdline").read_bytes().rstrip(b"\0").split(b"\0")[1:]
    if args != [b"-i"] and not (len(args) == 3 and args[0] == b"--rcfile" and args[2] == b"-i"):
        return "protected", None
    with (proc / "environ").open("rb") as stream:
        env = stream.read(262144).split(b"\0")
    if (b"MOSSLAB_PROJECT_ROOT=" + os.fsencode(root) not in env
            or b"TMUX_PANE=" + pane.encode("ascii") not in env or _ws_socket(name) != meta):
        return "unknown", None
    return "", (pane, rows[0])


def end_legacy(tmux, root, slot, lane, instance, confirmed):
    """Explicit close only. Never attach to, type into or stop a busy pane."""
    if (confirmed is not True or lane not in range(5) or not tmux
            or not isinstance(instance, str) or not re.fullmatch(r"[0-9]+(?:-[0-9]+){3}", instance)):
        return dict(released=False, reason="unknown")
    enter_workspace_lock_dir(root)
    with workspace_lock():
        reason, first = legacy_guard(tmux, root, slot, lane, instance)
        if reason:
            return dict(released=False, reason=reason)
        time.sleep(.12)
        reason, second = legacy_guard(tmux, root, slot, lane, instance)
        if reason or first != second:
            return dict(released=False, reason=reason or "changed")
        pane, snapshot = second
        # Recheck the original process, topology and absence of clients in
        # tmux's command queue before addressing this single, immutable pane.
        result = _ws_query(tmux, legacy_name(root, slot, lane), "if-shell", "-F", "-t", pane,
                           "#{==:" + _LEGACY_FORMAT + "," + snapshot + "}",
                           "kill-pane -t " + pane, "display-message -p changed")
        return dict(released=not result, reason="changed" if result else "")


def tmux_sessions(root, slot, only=None, detail=False, assess=False):
    # Use an absolute PATH entry, never a program relative to the project.
    path = os.pathsep.join(p for p in os.get_exec_path() if os.path.isabs(p))
    tmux = shutil.which("tmux", path=path)
    if not tmux:
        return False, [], False
    folder = Path(os.environ.get("TMUX_TMPDIR") or "/tmp") / ("tmux-%d" % os.getuid())
    try:
        if not folder.is_absolute() or owned(folder, stat.S_ISDIR).st_mode & 0o007:
            return True, [], True
    except FileNotFoundError:
        return True, [], False
    except OSError:
        return True, [], True
    result, partial = [], False
    if 'workspace_panes' in globals():
        try:
            for pane in workspace_panes(tmux, workspace_name(root, slot)):
                if only is not None and only != pane["lane"]:
                    continue
                if detail and "agent" in globals():
                    info = agent["managed_lane"](root, slot, pane["lane"])
                    if info:
                        pane.update(managed=True, generation=info["generation"])
                result.append(pane)
        except (OSError, ValueError, subprocess.SubprocessError):
            partial = True
    for lane in range(5):
        if only is not None and only != lane:
            continue
        name = legacy_name(root, slot, lane)
        sock = folder / name
        try:
            # Never probe a default tmux server or create a directory/socket.
            meta = owned(sock, stat.S_ISSOCK)
            args = [tmux, "-S", str(sock), "display-message", "-p", "-t", "=" + name + ":",
                    "#{session_name} #{session_attached} #{pane_pid} #{session_created} #{MOSSLAB_WECHAT} #{MOSSLAB_SHELL}"]
            try:
                reply = subprocess.run(args, cwd="/", stdin=subprocess.DEVNULL, stdout=subprocess.PIPE,
                                       stderr=subprocess.DEVNULL, timeout=0.65, check=True)
            except subprocess.CalledProcessError:
                if '_ws_stale' in globals() and _ws_stale(sock):
                    continue
                raise
            label, attached, pid, created, *flag = reply.stdout.decode("ascii").split()
            if label != name or not all(s.isdigit() for s in (attached, pid, created)):
                raise ValueError("Invalid tmux response")
            pane = dict(lane=lane, attached=bool(int(attached)), pid=int(pid), created=int(created))
            if any(p["lane"] == lane for p in result):
                partial = True
                continue
            if detail:
                pane.update(legacy=True, workspace=False, instance=f"{meta.st_dev}-{meta.st_ino}-{pid}-{created}",
                            clients=int(attached), wechat=flag[:1] == ["1"], shell=flag[1:] == ["1"], managed=False)
                if "agent" in globals():
                    info = agent["managed_lane"](root, slot, lane)
                    if info:
                        pane.update(managed=True, generation=info["generation"])
                if assess:
                    try:
                        reason, _ = legacy_guard(tmux, root, slot, lane, pane["instance"])
                    except (OSError, ValueError, subprocess.SubprocessError):
                        reason = "unknown"
                    pane.update(canEndLegacy=not reason, endLegacyReason=reason)
            result.append(pane)
        except FileNotFoundError:
            continue
        except (OSError, ValueError, subprocess.SubprocessError):
            partial = True
    return True, sorted(result, key=lambda p: p["lane"]), partial


def entry(tid, title, updated):
    if not isinstance(tid, str) or not THREAD.fullmatch(tid):
        return None
    # No prompt/preview, transcript, commands or arbitrary process labels.
    title = title if isinstance(title, str) else ""
    title = " ".join(title[:320].split())
    title = "".join(c for c in title if not unicodedata.category(c).startswith("C"))
    updated = int(updated) if isinstance(updated, (int, float)) and 0 <= updated <= 253402300799 else 0
    return dict(id=tid, title=title[:96] or "未命名对话", updated=updated,
                locked=None, owner="", pid=None, lane=None)


def index_history(db_path, roots, paths=None):
    import sqlite3
    owned(db_path, stat.S_ISREG)
    # A read-only connection must see the live WAL, but must never create
    # sidecars beside an inactive database.
    uri = db_path.as_uri() + "?mode=ro"
    wal = Path(str(db_path) + "-wal")
    if wal.exists():
        owned(wal, stat.S_ISREG)
        owned(Path(str(db_path) + "-shm"), stat.S_ISREG)
    else:
        uri += "&immutable=1"
    db = sqlite3.connect(uri, uri=True, timeout=0.25)
    try:
        db.execute("PRAGMA query_only=ON")
        db.execute("PRAGMA trusted_schema=OFF")
        stop = time.monotonic() + 1.5
        db.set_progress_handler(lambda: int(time.monotonic() > stop), 2000)
        columns = {row[1] for row in db.execute("PRAGMA table_info(threads)")}
        if not {"id", "cwd"}.issubset(columns):
            raise ValueError("Unsupported Codex index")
        # SQL identifiers below are constants, never values from the request.
        conditions = ["cwd COLLATE BINARY IN (?, ?)"]
        for field, clause in [
            ("archived", "coalesce(archived, 0)=0"),
            ("archived_at", "archived_at IS NULL"),
            ("agent_role", "agent_role IS NULL"),
            ("attached_thread_parent_id", "attached_thread_parent_id IS NULL"),
            ("thread_source", "coalesce(thread_source, 'user')='user'"),
            ("source", "coalesce(source,'') NOT LIKE '%subagent%'"),
        ]:
            if field in columns:
                conditions.append(clause)
        titles = ["NULLIF(trim(" + s + "), '')" for s in ("name", "title") if s in columns]
        title = "coalesce(" + ", ".join(titles) + ", '')" if titles else "''"
        times = [s + ("/1000" if s.endswith("_ms") else "")
                 for s in ("updated_at_ms", "updated_at", "created_at_ms", "created_at") if s in columns]
        updated = "coalesce(" + ", ".join(times) + ", 0)" if times else "0"
        # The pathname is only needed for an explicit read, never in the
        # metadata response. Some old indexes have no rollout_path column.
        path = "substr(rollout_path,1,4097)" if paths is not None and "rollout_path" in columns else "NULL"
        sql = ("SELECT id,substr(" + title + ",1,320)," + updated + "," + path + " FROM threads WHERE "
               + " AND ".join(conditions) + " ORDER BY 3 DESC, id DESC LIMIT ?")
        rows = []
        for tid, name, stamp, location in db.execute(sql, (*roots, LIMIT + 1)):
            rows.append(entry(tid, name, stamp))
            if paths is not None and location:
                paths[tid] = location
        return [r for r in rows[:LIMIT] if r], len(rows) > LIMIT or None in rows
    finally:
        db.close()


def rollout_history(folder, roots, paths=None, only=None):
    # Fallback only when the index cannot be used. Never scan transcripts.
    rows, count, budget = {}, 0, 16 * 1024 * 1024
    stop = time.monotonic() + 1.8

    def walk(directory, depth):
        nonlocal count, budget
        owned(directory, stat.S_ISDIR)
        with os.scandir(directory) as children:
            batch = []
            for child in children:
                count += 1
                if count > 4096 or time.monotonic() >= stop:
                    return True
                if depth < 3:
                    if re.fullmatch(r"[0-9]{4}" if not depth else r"[0-9]{2}", child.name):
                        batch.append(Path(child.path))
                elif (child.name.startswith("rollout-") and child.name.endswith(".jsonl")
                      and (only is None or child.name.endswith("-" + only + ".jsonl"))):
                    batch.append(Path(child.path))
        for path in sorted(batch, reverse=True):
            if budget <= 0 or time.monotonic() >= stop or len(rows) >= LIMIT:
                return True
            try:
                if depth < 3:
                    if walk(path, depth + 1):
                        return True
                    continue
                meta = owned(path, stat.S_ISREG)
                fd = os.open(path, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK)
                with os.fdopen(fd, "rb") as f:
                    if not os.path.samestat(meta, os.fstat(fd)):
                        continue
                    line = f.readline(min(131072, budget))
                budget -= max(32768, len(line))
                raw = json.loads(line)
                if not isinstance(raw, dict) or raw.get("type") != "session_meta":
                    continue
                data = raw.get("payload")
                if (not isinstance(data, dict) or data.get("cwd") not in roots
                        or data.get("thread_source", "user") != "user" or data.get("agent_role")
                        or "subagent" in str(data.get("source", "")).lower()):
                    continue
                item = entry(data.get("id"), data.get("title"), meta.st_mtime)
                if item and path.name.endswith("-" + item["id"] + ".jsonl"):
                    rows.setdefault(item["id"], item)
                    if paths is not None:
                        paths.setdefault(item["id"], str(path))
            except (ValueError, OSError, RecursionError):
                continue
        return False

    truncated = walk(folder, 0)
    return sorted(rows.values(), key=lambda r: r["updated"], reverse=True), truncated


def history(home, roots, paths=None):
    db_home = Path(os.environ.get("CODEX_SQLITE_HOME") or home)
    incomplete = False
    try:
        owned(db_home, stat.S_ISDIR)
        # State databases may coexist with unrelated logs/cache databases.
        versions = []
        with os.scandir(db_home) as files:
            for i, f in enumerate(files):
                if i >= 2048:
                    incomplete = True
                    break
                match = re.fullmatch(r"state_([0-9]{1,5})\.sqlite", f.name)
                if match:
                    versions.append((int(match[1]), Path(f.path)))
        if versions:
            import sqlite3
            try:
                items, partial = index_history(max(versions)[1], roots, paths)
                return items, partial or incomplete
            except (sqlite3.Error, ValueError, OSError):
                incomplete = True
                if paths is not None:
                    paths.clear()
    except FileNotFoundError:
        pass
    except (OSError, ImportError):
        incomplete = True
    try:
        return rollout_history(home / "sessions", roots, paths)
    except FileNotFoundError:
        return [], incomplete
    except OSError:
        return [], True


# Keep the same 256 KiB SSH response envelope as the other session actions.
PAGE_MESSAGES = 40
PAGE_BYTES = 192 * 1024
SCAN_BYTES = 16 * 1024 * 1024
LINE_BYTES = 2 * 1024 * 1024


def open_rollout(home, roots, tid):
    """Resolve an indexed, visible thread. No path ever comes from the client."""
    paths = {}
    rows, _ = history(home, roots, paths)
    if not any(row["id"] == tid for row in rows):
        raise ValueError
    if tid not in paths:
        rollout_history(home / "sessions", roots, paths, only=tid)
    path = paths.get(tid)
    if not isinstance(path, str) or len(path) > 4096:
        raise ValueError
    parts = Path(path).relative_to(home / "sessions").parts
    if (len(parts) != 4 or not re.fullmatch(r"[0-9]{4}/[0-9]{2}/[0-9]{2}", "/".join(parts[:3]))
            or not parts[3].startswith("rollout-") or not parts[3].endswith("-" + tid + ".jsonl")):
        raise ValueError

    # Keep every directory pinned during traversal. Replacing a path with a
    # symlink, FIFO or a hard link must not turn this into a generic file API.
    flags = os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK
    directory = os.open(home, flags | os.O_DIRECTORY)
    try:
        for component in ("sessions", *parts):
            meta = os.fstat(directory)
            if meta.st_uid != os.getuid() or meta.st_mode & 0o022:
                raise PermissionError
            fd = os.open(component, flags | (0 if component == parts[-1] else os.O_DIRECTORY),
                         dir_fd=directory)
            os.close(directory)
            directory = fd
        meta = os.fstat(directory)
        if (not stat.S_ISREG(meta.st_mode) or meta.st_uid != os.getuid()
                or meta.st_nlink != 1 or meta.st_mode & 0o022):
            raise PermissionError
        return os.fdopen(os.dup(directory), "rb")
    finally:
        os.close(directory)


def reverse_records(stream, start, end, resumed):
    """Page backwards from a byte boundary without reading the entire log."""
    # An oversized image/tool line may itself exceed one search window. A
    # subsequent request then skips its unfinished prefix and keeps moving.
    lower = max(start, end - SCAN_BYTES)
    carry = b""
    if resumed:
        stream.seek(end - 1)
        if stream.read(1) != b"\n":
            carry = None
    while end > lower:
        base = max(lower, end - 65536)
        stream.seek(base)
        chunk = stream.read(end - base)
        if len(chunk) != end - base:
            raise ValueError
        pos = len(chunk)
        while pos:
            idx = chunk.rfind(b"\n", 0, pos - (carry == b"")) + 1
            if carry is not None:
                carry = chunk[idx:pos] + carry if pos - idx + len(carry) <= LINE_BYTES else None
            if not idx and base > start:
                break
            yield base + idx, carry
            pos, carry = idx, b""
        end = base


def message_body(record):
    """Only visible dialogue, never raw JSON, tool messages, images or reasoning."""
    if not isinstance(record, dict):
        return None
    kind, item = record.get("type"), record.get("payload")
    if (not isinstance(item, dict) or item.get("channel") not in (None, "commentary", "final")
            or item.get("phase") not in (None, "commentary", "final_answer")):
        return None
    if kind == "response_item" and item.get("type") == "message":
        role, content = item.get("role"), item.get("content")
        if role not in ("user", "assistant") or item.get("recipient") not in (None, "all"):
            return None
        if isinstance(content, list):
            field = "input_text" if role == "user" else "output_text"
            content = "\n".join(part["text"] for part in content if isinstance(part, dict)
                                and part.get("type") in (field, "text") and isinstance(part.get("text"), str))
    elif kind == "event_msg" and item.get("type") in ("user_message", "agent_message"):
        role = "user" if item["type"] == "user_message" else "assistant"
        content = item.get("message")
    else:
        return None
    if not isinstance(content, str) or not content.strip():
        return None
    if role == "user" and content.lstrip().startswith((
            "# AGENTS.md instructions", "<environment_context>", "<permissions instructions>",
            "<user_instructions>", "<developer_instructions>", "<turn_aborted>",
            "<subagent_notification>", "<collaboration_mode>", "<skill>", "<INSTRUCTIONS>")):
        return None
    text = "".join(c for c in content if c in "\n\t\r" or unicodedata.category(c) not in ("Cc", "Cs", "Cf"))
    if not text.strip():
        return None
    stamp = record.get("timestamp")
    if isinstance(stamp, str):
        try:
            parsed = datetime.fromisoformat(stamp.replace("Z", "+00:00"))
            stamp = (parsed if parsed.tzinfo else parsed.replace(tzinfo=timezone.utc)).timestamp()
        except (ValueError, OSError, OverflowError):
            stamp = 0
    if not isinstance(stamp, (int, float)) or not 0 <= stamp <= 253402300799:
        stamp = 0
    return role, text, int(stamp), kind[0]


def transcript(home, roots, request):
    tid, query, before = request.get("threadId"), request.get("query", ""), request.get("before")
    if (not isinstance(tid, str) or not THREAD.fullmatch(tid) or not isinstance(query, str)
            or len(query) > 160 or not home.is_absolute() or home.resolve() != home):
        raise ValueError
    query = query.strip().lower()
    owned(home, stat.S_ISDIR)
    with open_rollout(home, roots, tid) as stream:
        metadata = os.fstat(stream.fileno())
        header = stream.readline(LINE_BYTES)
        record = json.loads(header)
        if not isinstance(record, dict) or record.get("type") != "session_meta":
            raise ValueError
        info = record.get("payload")
        if (not isinstance(info, dict) or info.get("id") != tid or info.get("cwd") not in roots
                or info.get("thread_source", "user") != "user" or info.get("agent_role")
                or info.get("attached_thread_parent_id") or "subagent" in str(info.get("source", "")).lower()):
            raise ValueError
        # A cursor is only a bookmark, never authority. Reject changed logs,
        # offsets and queries, but allow appends that leave the old page intact.
        seed = hashlib.sha256(header + f"{metadata.st_dev}:{metadata.st_ino}:{query}".encode())

        def cursor(offset, previous):
            check = seed.copy()
            check.update(f"{offset}:{previous}".encode())
            stream.seek(max(0, offset - 256))
            check.update(stream.read(min(offset, 256)))
            return f"{offset}.{previous}.{check.hexdigest()[:24]}"

        start, end, previous = len(header), metadata.st_size, ""
        if before is not None:
            if not isinstance(before, str) or not re.fullmatch(r"[0-9]{1,20}\.(?:[er][0-9a-f]{24})?\.[0-9a-f]{24}", before):
                raise ValueError
            offset, previous, _ = before.split(".")
            if not start < int(offset) <= end or cursor(int(offset), previous) != before:
                raise ValueError
            end = int(offset)

        deadline = time.monotonic() + 3
        messages, remaining, partial = [], PAGE_BYTES, False
        position = end
        for idx, line in reverse_records(stream, start, end, before is not None):
            if time.monotonic() >= deadline or len(messages) == PAGE_MESSAGES:
                break
            try:
                body = message_body(json.loads(line)) if line else None
                if not line:
                    partial = True
            except (ValueError, RecursionError):
                partial, body = True, None
            if body:
                role, text, stamp, source = body
                # Some CLI versions log both a display event and a response
                # item. Keep repeated real messages and drop only mirrored pairs.
                fingerprint = hashlib.sha256((role + text).encode()).hexdigest()[:24]
                duplicate = previous and source != previous[0] and fingerprint == previous[1:]
                match = -1 if duplicate else (text.lower().find(query) if query else 0)
                if match >= 0:
                    left = max(0, min(match - 12000, len(text) - 36000))
                    msg = dict(role=role, text=text[left:left + 36000], timestamp=stamp,
                               truncated=len(text) > 36000)
                    size = len(json.dumps(msg, ensure_ascii=False).encode()) + 1
                    if size > remaining:
                        break
                    messages.append(msg)
                    remaining -= size
                previous = "" if duplicate else source + fingerprint
            position = idx
        else:
            # No complete record within this window, e.g. one giant image.
            if position == end and start < end:
                position, partial = max(start, end - SCAN_BYTES), True
        if os.fstat(stream.fileno()).st_size < metadata.st_size:
            raise ValueError
        return dict(threadId=tid, messages=messages[::-1], partial=partial,
                    next=cursor(position, previous) if position > start else None)


def process_label(pid, slot):
    # Output only fixed labels. Raw arguments, environment and paths stay here.
    proc = Path("/proc") / str(pid)
    try:
        owned(proc, stat.S_ISDIR)
    except OSError:
        return "", None, None
    try:
        with (proc / "cmdline").open("rb") as f:
            argv = f.read(16384).split(b"\0")
        if b"--managed-daemon" in argv and b"app-server" in argv:
            return "Codex 后台服务", pid, None
        with (proc / "environ").open("rb") as f:
            env = f.read(131072).split(b"\0")
        if b"MOSSLAB_SLOT=" + slot.encode("ascii") in env:
            value = next((x.split(b"=", 1)[1] for x in env if x.startswith(b"MOSSLAB_LANE=")), b"0")
            lane = int(value) if re.fullmatch(b"[0-9]|[12][0-9]|3[01]", value) else None
            return "MossLab", pid, lane
        if (b".cursor-server/" in argv[0] or b"TERM_PROGRAM=cursor" in env or
                any(x.startswith(b"VSCODE_") and b".cursor-server/" in x for x in env)):
            return "Cursor", pid, None
        if b"app-server" in argv:
            return "Codex 服务", pid, None
        if b"codex" in os.path.basename(argv[0]):
            return "Codex CLI", pid, None
    except OSError:
        pass
    return "其他进程", pid, None


def diagnose(rows, folder, slot):
    # A stale .lock file is NOT an active writer. Only report a write lock
    # present in this host's kernel table; never acquire/unlock it ourselves.
    wanted, available = {}, True
    try:
        owned(folder, stat.S_ISDIR)
        for r in rows:
            try:
                meta = owned(folder / (r["id"] + ".lock"), stat.S_ISREG)
                wanted[(os.major(meta.st_dev), os.minor(meta.st_dev), meta.st_ino)] = r
            except FileNotFoundError:
                pass
            except OSError:
                available = False
        with open("/proc/locks", "rb") as locks:
            for i, line in enumerate(locks):
                if i >= 65536:
                    return False
                fields = line.split()
                if len(fields) < 6 or fields[3] != b"WRITE" or fields[1] not in (b"FLOCK", b"POSIX"):
                    continue
                major, minor, inode = fields[5].split(b":")
                r = wanted.get((int(major, 16), int(minor, 16), int(inode)))
                if r:
                    r["locked"] = True
                    r["owner"], r["pid"], r["lane"] = process_label(int(fields[4]), slot)
    except (OSError, ValueError):
        return False
    if available:
        for r in rows:
            if r["locked"] is None:
                r["locked"] = False
    return available


def peek(root, slot, lane, instance):
    # Capture only the original tty, never attach, send input or resize.
    def check():
        _, lanes, _ = tmux_sessions(root, slot, only=lane, detail=True)
        if not lanes or lanes[0]["instance"] != instance:
            raise ValueError("session changed")
        return lanes[0]
    target = check()
    name = legacy_name(root, slot, lane)
    folder = Path(os.environ.get("TMUX_TMPDIR") or "/tmp") / ("tmux-%d" % os.getuid())
    path = os.pathsep.join(p for p in os.get_exec_path() if os.path.isabs(p))
    if target.get("workspace"):
        name = workspace_name(root, slot)
    command = [shutil.which("tmux", path=path), "-S", str(folder / name),
               "capture-pane", "-p", "-S", "-200", "-t", target.get("pane", "=" + name + ":")]
    result = subprocess.run(command, cwd="/", stdin=subprocess.DEVNULL, stdout=subprocess.PIPE,
                            stderr=subprocess.DEVNULL, timeout=2, check=True)
    check()
    text = result.stdout[-80000:].decode("utf8", "replace")
    return {"text": "".join(c for c in text if c in "\n\t" or unicodedata.category(c) not in ("Cc", "Cf")).rstrip()}


def inspect_sessions(request):
    slot, root = request["slot"], request["root"]
    if not re.fullmatch(r"[0-9a-f]{16,32}", slot) or not os.path.isabs(root):
        raise ValueError("Invalid project")
    # Match the PTY's chdir exactly, including aliases in the SSH binding.
    os.chdir(root.encode("utf-8"))
    canonical = os.getcwd()
    action = request.get("action", "inspect")
    home = Path(os.environ.get("CODEX_HOME") or Path.home() / ".codex")
    if action == "transcript":
        try:
            return transcript(home, (canonical, root.rstrip("/") or "/"), request)
        except (OSError, ValueError, RuntimeError):
            return {"error": "无法读取这段对话。请刷新会话中心，确认课题目录和历史记录仍然可用。"}
    if action == "workspace":
        tmux, lanes, partial = tmux_sessions(canonical, slot, detail=True)
        return dict(tmux=tmux, lanes=lanes, partial=partial)
    if action != "inspect":
        lane = request.get("lane")
        if type(lane) is not int or lane not in LANES:
            raise ValueError("Invalid lane")
        if action in ("release", "endLegacy"):
            path = os.pathsep.join(p for p in os.get_exec_path() if os.path.isabs(p))
            try:
                tmux = shutil.which("tmux", path=path)
                if action == "endLegacy":
                    return end_legacy(tmux, canonical, slot, lane, request.get("instance"), request.get("confirmed"))
                return workspace_release(tmux, canonical, slot, lane,
                                         request.get("instance"), request.get("force"))
            except (ValueError, OSError, subprocess.SubprocessError):
                return dict(released=False, reason="unknown")
        if action == "peek":
            try:
                return peek(canonical, slot, lane, request["instance"])
            except (ValueError, OSError, subprocess.SubprocessError):
                return {"error": "无法读取原会话。请刷新会话列表后重试。"}
        if action == "summary":
            reply = agent["managed_request"](dict(request, root=canonical, action="status", brief=True))
            return {k: reply.get(k) for k in ("managed", "generation", "threadId", "turnId", "state", "queueCount")}
        if action not in ("status", "add", "cancel", "steer", "interrupt"):
            raise ValueError("Invalid action")
        return agent["managed_request"](dict(request, root=canonical))
    tmux, lanes, partial = tmux_sessions(canonical, slot, detail="agent" in globals(), assess=True)
    rows, diagnostics = [], False
    try:
        if not home.is_absolute():
            raise PermissionError("Expected absolute Codex home")
        owned(home, stat.S_ISDIR)
        rows, incomplete = history(home, (canonical, root.rstrip("/") or "/"))
        partial |= incomplete
        diagnostics = diagnose(rows, home / "thread-writer-locks", slot)
    except FileNotFoundError:
        pass
    except OSError:
        partial = True
    return dict(history=rows, lanes=lanes, tmux=tmux, diagnostics=diagnostics, partial=partial)


if __name__ == "__main__":
    result = inspect_sessions(json.loads(sys.stdin.buffer.readline(65536)))
    sys.stdout.buffer.write(json.dumps(result, ensure_ascii=False, separators=(",", ":")).encode("utf-8"))
