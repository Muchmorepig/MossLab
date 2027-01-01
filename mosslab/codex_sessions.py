"""Bounded read-only session discovery for one SSH project. Sent on stdin."""
import hashlib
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
LANES = range(5)


def owned(path, test):
    meta = path.lstat()
    if not test(meta.st_mode) or meta.st_uid != os.getuid():
        raise PermissionError("Unexpected file owner or type")
    return meta


def tmux_sessions(root, slot, only=None, detail=False):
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
    key = os.fsencode(root) + b"\0" + slot.encode("ascii")
    result, partial = [], False
    for lane in LANES:
        if only is not None and only != lane:
            continue
        suffix = b"\0" + str(lane).encode("ascii") if lane else b""
        name = "mosslab-" + hashlib.sha256(key + suffix).hexdigest()[:24]
        sock = folder / name
        try:
            # Never probe a default tmux server or create a directory/socket.
            meta = owned(sock, stat.S_ISSOCK)
            args = [tmux, "-S", str(sock), "display-message", "-p", "-t", "=" + name + ":",
                    "#{session_name} #{session_attached} #{pane_pid} #{session_created} #{MOSSLAB_WECHAT} #{MOSSLAB_SHELL}"]
            reply = subprocess.run(args, cwd="/", stdin=subprocess.DEVNULL, stdout=subprocess.PIPE,
                                   stderr=subprocess.DEVNULL, timeout=0.65, check=True)
            label, attached, pid, created, *flag = reply.stdout.decode("ascii").split()
            if label != name or not all(s.isdigit() for s in (attached, pid, created)):
                raise ValueError("Invalid tmux response")
            pane = dict(lane=lane, attached=bool(int(attached)), pid=int(pid), created=int(created))
            if detail:
                pane.update(instance=f"{meta.st_dev}-{meta.st_ino}-{pid}-{created}",
                            clients=int(attached), wechat=flag[:1] == ["1"], shell=flag[1:] == ["1"], managed=False)
                if "agent" in globals():
                    info = agent["managed_lane"](root, slot, lane)
                    if info:
                        pane.update(managed=True, generation=info["generation"])
            result.append(pane)
        except FileNotFoundError:
            continue
        except (OSError, ValueError, subprocess.SubprocessError):
            partial = True
    return True, result, partial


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


def index_history(db_path, roots):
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
        sql = ("SELECT id,substr(" + title + ",1,320)," + updated + " FROM threads WHERE "
               + " AND ".join(conditions) + " ORDER BY 3 DESC, id DESC LIMIT ?")
        rows = [entry(*row) for row in db.execute(sql, (*roots, LIMIT + 1))]
        return [r for r in rows[:LIMIT] if r], len(rows) > LIMIT or None in rows
    finally:
        db.close()


def rollout_history(folder, roots):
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
                elif child.name.startswith("rollout-") and child.name.endswith(".jsonl"):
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
            except (ValueError, OSError, RecursionError):
                continue
        return False

    truncated = walk(folder, 0)
    return sorted(rows.values(), key=lambda r: r["updated"], reverse=True), truncated


def history(home, roots):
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
                items, partial = index_history(max(versions)[1], roots)
                return items, partial or incomplete
            except (sqlite3.Error, ValueError, OSError):
                incomplete = True
    except FileNotFoundError:
        pass
    except (OSError, ImportError):
        incomplete = True
    try:
        return rollout_history(home / "sessions", roots)
    except FileNotFoundError:
        return [], incomplete
    except OSError:
        return [], True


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
            lane = int(value) if re.fullmatch(b"[0-4]", value) else None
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
    check()
    suffix = b"\0" + str(lane).encode("ascii") if lane else b""
    name = "mosslab-" + hashlib.sha256(os.fsencode(root) + b"\0" + slot.encode("ascii") + suffix).hexdigest()[:24]
    folder = Path(os.environ.get("TMUX_TMPDIR") or "/tmp") / ("tmux-%d" % os.getuid())
    path = os.pathsep.join(p for p in os.get_exec_path() if os.path.isabs(p))
    command = [shutil.which("tmux", path=path), "-S", str(folder / name),
               "capture-pane", "-p", "-S", "-200", "-t", "=" + name + ":"]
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
    if action != "inspect":
        lane = request.get("lane")
        if type(lane) is not int or lane not in LANES:
            raise ValueError("Invalid lane")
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
    tmux, lanes, partial = tmux_sessions(canonical, slot, detail="agent" in globals())
    home = Path(os.environ.get("CODEX_HOME") or Path.home() / ".codex")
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
