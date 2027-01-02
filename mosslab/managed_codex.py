"""Optional, session-owned Codex control. Sent with codex_socket.py over SSH.

Only an explicitly launched tmux pane registers itself. A reader never opens
a TUI, attaches to tmux, subscribes to a thread or answers server requests.
"""
from contextlib import contextmanager, ExitStack
import fcntl
import hashlib
import json
import os
from pathlib import Path
import re
import secrets
import stat
import subprocess
import sys
import time
import unicodedata
import uuid

# Production concatenates the two scripts in an isolated interpreter with
# no project directory on sys.path; allow standalone imports during tests.
if "CodexSocket" not in globals():
    from codex_socket import (CodexSocket, NoTarget, active_thread, app_server,
                              latest_turns, safe_socket)


def _record(root, slot, lane, create=False):
    if (not os.path.isabs(root) or not re.fullmatch("[a-f0-9]{16,32}", slot)
            or type(lane) is not int or lane not in range(32)):
        raise ValueError
    folder = Path("/tmp") / ("mosslab-control-%d" % os.geteuid())
    if create:
        folder.mkdir(mode=0o700, exist_ok=True)
    meta = folder.lstat()
    if not stat.S_ISDIR(meta.st_mode) or meta.st_uid != os.geteuid() or meta.st_mode & 0o077:
        raise PermissionError
    name = hashlib.sha256(os.fsencode(root) + b"\0" + slot.encode() + bytes([lane])).hexdigest()
    return folder / name


def _open_record(path, mode):
    flags = (os.O_CREAT | os.O_RDWR) if mode == "r+b" else os.O_RDONLY
    fd = os.open(path, flags | os.O_NOFOLLOW | os.O_NONBLOCK, 0o600)
    meta = os.fstat(fd)
    if (meta.st_uid != os.geteuid() or not stat.S_ISREG(meta.st_mode)
            or meta.st_mode & 0o077 or meta.st_nlink != 1):
        os.close(fd)
        raise PermissionError
    return os.fdopen(fd, mode)


def managed_lane(root, slot, lane):
    """A crashed pane leaves an unlocked record, never a reusable endpoint."""
    try:
        with _open_record(_record(root, slot, lane), "rb") as stream:
            try:
                fcntl.flock(stream, fcntl.LOCK_SH | fcntl.LOCK_NB)
                return None
            except BlockingIOError:
                data = json.loads(stream.read(1024))
                if (isinstance(data, dict) and re.fullmatch("[a-f0-9]{32}", data["generation"])
                        and safe_socket(data["socket"])):
                    return data
    except (OSError, KeyError, TypeError, ValueError):
        pass
    return None


@contextmanager
def _registration(root, slot, lane):
    # Never change another launch's registration. No command, credential or
    # message content is written, even for an unclean shutdown.
    with _open_record(_record(root, slot, lane, create=True), "r+b") as out:
        fcntl.flock(out, fcntl.LOCK_EX | fcntl.LOCK_NB)
        out.truncate(0)
        try:
            yield out
        finally:
            out.truncate(0)


@contextmanager
def _wechat(pane):
    """Only the original primary lane and an already authorised mobile binding."""
    if os.environ.get("MOSSLAB_WECHAT") != "1" or os.environ.get("MOSSLAB_LANE") != "0":
        yield
        return
    with ExitStack() as stack:
        old_mask = os.umask(0o077)
        try:
            folder = Path.home() / ".local/share/mosslab-mobile"
            for path in (folder, folder / "approval.py", folder / "wechat_tasks.py", folder / "codex_socket.py"):
                m = path.lstat()
                if (not (stat.S_ISDIR if path == folder else stat.S_ISREG)(m.st_mode)
                        or m.st_uid != os.getuid() or m.st_mode & 0o077):
                    raise PermissionError
            sys.path.insert(0, str(folder))
            import wechat_tasks
            db = wechat_tasks.a.connect()
            stack.callback(db.close)
            stack.enter_context(wechat_tasks.task_pane(db, pane))
        except Exception:
            print("微信任务接口未连接，请在设置中修复微信连接。", file=sys.stderr)
        finally:
            os.umask(old_mask)
        yield


def run_managed(args):
    root, slot = os.environ["MOSSLAB_PROJECT_ROOT"], os.environ["MOSSLAB_SLOT"]
    lane = int(os.environ["MOSSLAB_LANE"])
    if os.getcwd() != root or not os.environ.get("TMUX"):
        return 1
    started = False
    try:
        help_text = subprocess.run(["codex", "--help"], stdin=subprocess.DEVNULL,
                                   stdout=subprocess.PIPE, stderr=subprocess.DEVNULL,
                                   timeout=4, check=True).stdout
        if not re.search(rb"(?m)^\s*--remote(?:\s|$)", help_text):
            raise ValueError
        with _registration(root, slot, lane) as record, app_server(args) as (path, child):
            started = True
            identity = dict(socket=path, generation=secrets.token_hex(16))
            record.write(json.dumps(identity).encode())
            record.flush()
            pane = dict(identity, root=root, slot=slot, since=int(time.time() * 1000))
            with _wechat(pane):
                return child.wait()
    except (OSError, subprocess.SubprocessError, ValueError):
        if started:
            print("托管会话意外中断，请核对原会话。", file=sys.stderr)
            return 1
        print("无法开启托管接口，改用原生 Codex。任务面板与微信投递不可用。", file=sys.stderr)
        os.execvp("codex", ["codex", *args])


def _short(value, size):
    if not isinstance(value, str):
        return ""
    clean = "".join(c for c in value[:size] if c in "\n\t" or not unicodedata.category(c).startswith("C"))
    return clean + ("…" if len(value) > size else "")


def _safe_result(root, name):
    if (not isinstance(name, str) or len(name) > 500 or _short(name, 500) != name
            or "\n" in name or "\t" in name or "\\" in name or "://" in name):
        return None
    try:
        path = Path(root) / name
        relative = path.relative_to(root)
        if any(p.startswith(".") for p in relative.parts) or not relative.parts:
            return None
        # The preview endpoint independently verifies containment. Only suggest
        # existing regular files, never walk a symlink to discover other paths.
        here = Path(root)
        for part in relative.parts:
            here /= part
            if stat.S_ISLNK(here.lstat().st_mode):
                return None
        if stat.S_ISREG(here.lstat().st_mode):
            return str(relative)
    except (OSError, ValueError):
        pass
    return None


def _turn_details(turn, root):
    commands, changes, candidates = [], [], []
    plan = ""
    for item in turn.get("items", [])[-200:]:
        kind = item.get("type")
        if kind == "plan":
            plan = _short(item.get("text"), 3000)
        elif kind == "commandExecution":
            code = item.get("exitCode")
            commands.append(dict(command=_short(item.get("command"), 420),
                                 exitCode=code if type(code) is int else None))
        elif kind == "fileChange":
            for change in item.get("changes", [])[:40]:
                path = _short(change.get("path"), 500)
                changes.append(f"{path} · {_short(item.get('status'), 24)}\n" + _short(change.get("diff"), 5000))
                if item.get("status") == "completed":
                    candidates.append(change.get("path"))
        elif kind == "agentMessage":
            # Only extract result references. Never return the reply itself.
            for link, inline in re.findall(r"\]\(([^)\n]{1,500})\)|`([^`\n]{1,500})`",
                                           _short(item.get("text"), 8000)):
                path = link or inline
                if re.search(r"(?i)\.(?:pdf|png|jpe?g|svg|tiff?|csv|tsv|xlsx|md|txt|html?)$", path):
                    candidates.append(path)
    results = []
    for name in candidates[-32:]:
        path = _safe_result(root, name)
        if path and path not in results:
            results.append(path)
    return dict(commands=commands[-20:], plan=plan, diff=_short("\n\n".join(changes[-20:]), 14000), results=results)


def _context(thread, turn):
    values = [_short(thread.get(name), 100) for name in ("model", "reasoningEffort", "cliVersion")]
    usage = turn.get("tokenUsage") or thread.get("tokenUsage") or {}
    used = (usage.get("last") or {}).get("totalTokens")
    window = usage.get("modelContextWindow")
    if type(used) is int and type(window) is int and window > 0 and used >= 0:
        values.append(f"上次用量 {used:,} / {window:,} tokens")
    else:
        values.append("当前版本未在快照中提供上下文用量")
    return " · ".join(v for v in values if v)


def _queue(rpc, tid):
    response = rpc.call("thread/queue/list", {"threadId": tid, "limit": 100})
    items = response["data"]
    if response.get("nextCursor") or len(items) > 100:
        raise ValueError
    rows = []
    for item in items:
        qid = item["id"]
        if not isinstance(qid, str) or not re.fullmatch(r"[a-zA-Z0-9_.:-]{1,128}", qid):
            raise ValueError
        content = next((p["text"] for p in item.get("input", []) if p.get("type") == "text"), "")
        rows.append(dict(id=qid, text=_short(content, 70)))
    return rows


def _latest(rpc, tid, brief=False):
    if brief:
        turns = rpc.call("thread/turns/list", {
            "threadId": tid, "limit": 1, "itemsView": "notLoaded"
        })["data"]
    else:
        turns = latest_turns(rpc, tid)
    return turns[0] if turns else {}


def _state(thread, turn):
    status = thread["status"]
    if status["type"] == "active":
        flags = status.get("activeFlags", [])
        if "waitingOnApproval" in flags:
            return "approval"
        if "waitingOnUserInput" in flags:
            return "input"
        return "running"
    return turn["status"] if turn.get("status") in ("completed", "failed", "interrupted") else "idle"


def _snapshot(rpc, thread, identity, root, brief):
    tid = thread["id"]
    messages = []
    try:
        queue = _queue(rpc, tid)
    except (ValueError, TypeError, KeyError, OSError):
        queue = None
        messages.append("队列不可用，请在终端核对")
    try:
        turn = _latest(rpc, tid, brief)
    except (ValueError, TypeError, KeyError, OSError):
        turn = {}
        messages.append("本轮详情暂不可用")
    active = thread["status"]["type"] == "active"
    if active != (turn.get("status") == "inProgress"):
        # The turn changed between the two reads. Never show the previous
        # turn's artifacts or issue a stop against its ID.
        turn = {}
    state = _state(thread, turn)
    if brief:
        return dict(identity, state=state, turnId=turn.get("id"),
                    queueCount=None if queue is None else len(queue))
    running = active and bool(turn.get("id"))
    result = dict(identity, state=state, turnId=turn.get("id"), queue=queue or [],
                  canQueue=queue is not None, canSteer=running and state == "running",
                  canInterrupt=running, message=" · ".join(messages), context=_context(thread, turn))
    result.update(_turn_details(turn, root))
    if len(json.dumps(result).encode()) > 178 * 1024:
        result.update(diff="", commands=[], results=[], message="本轮详情过大，请在终端查看")
    return result


def _write(rpc, thread, identity, request, pane, root):
    action, tid = request["action"], thread["id"]
    if request.get("generation") != identity["generation"] or request.get("threadId") != tid:
        raise NoTarget
    body = {"threadId": tid}
    if action in ("add", "steer"):
        text = request.get("text")
        if (not isinstance(text, str) or not text.strip() or len(text.encode("utf-8")) > 6000
                or any(not c.isprintable() and c not in "\r\n\t" for c in text)):
            return {"error": "请输入 6000 个 UTF-8 字节以内的文字。"}
        body["input"] = [{"type": "text", "text": text, "text_elements": []}]
        body["clientUserMessageId"] = str(uuid.uuid4())
    if action in ("add", "cancel"):
        items = _queue(rpc, tid)
        if action == "cancel":
            if not any(item["id"] == request.get("queueId") for item in items):
                return {"error": "该任务已经离开队列。"}
            body["queuedSubmissionId"] = request["queueId"]
    elif action in ("steer", "interrupt"):
        turn = _latest(rpc, tid, brief=True)
        if (turn.get("status") != "inProgress" or not turn.get("id")
                or turn["id"] != request.get("turnId")):
            return {"error": "原轮次已结束或已变化，请刷新。"}
        body["turnId" if action == "interrupt" else "expectedTurnId"] = turn["id"]
    else:
        return {"error": "不支持的托管操作。"}
    current = active_thread(rpc, root)
    if (current["id"] != tid or managed_lane(root, request["slot"], request["lane"]) != pane
            or action == "steer" and _state(current, {}) != "running"
            or action == "interrupt" and current["status"]["type"] != "active"):
        raise NoTarget
    methods = {"add": "thread/queue/add", "cancel": "thread/queue/delete",
               "steer": "turn/steer", "interrupt": "turn/interrupt"}
    try:
        result = rpc.call(methods[action], body)
        if action == "add":
            item = result["queuedSubmission"]
            if item.get("clientUserMessageId") != body["clientUserMessageId"] or not item.get("id"):
                raise ValueError
            identity["queueId"] = item["id"]
        if action == "steer" and result.get("turnId") != request["turnId"]:
            raise ValueError
        if action == "cancel" and result.get("deleted") is not True:
            return {"error": "未撤回，任务可能已经开始。"}
    except Exception:
        # No reconnect/replay: the app-server may already have accepted it.
        return {"error": "未确认操作结果，请核对终端和队列，避免重复提交。"}
    return dict(identity, message={"add": "Codex 已接收消息。", "cancel": "已撤回排队任务。",
                                   "steer": "已补充本轮。", "interrupt": "已请求停止本轮。"}[action])


def managed_request(request):
    pane = None
    try:
        root = str(Path(request["root"]).resolve(strict=True))
        pane = managed_lane(root, request["slot"], request["lane"])
        if not pane:
            return {"managed": False, "state": "unknown", "error": "托管会话已结束或不可用。"}
        with CodexSocket(pane["socket"]) as rpc:
            thread = active_thread(rpc, root)
            identity = dict(managed=True, generation=pane["generation"], threadId=thread["id"])
            if request["action"] == "status":
                return _snapshot(rpc, thread, identity, root, request.get("brief") is True)
            return _write(rpc, thread, identity, request, pane, root)
    except NoTarget:
        if pane and request.get("action") == "status":
            # A healthy TUI can be waiting for login or for the first prompt.
            # Keep observing its generation, but grant no control yet.
            return dict(managed=True, state="unknown", generation=pane["generation"],
                        message="尚未确认唯一可用的对话，请在终端检查登录和当前会话。")
        return {"error": "未能唯一确认当前课题的原对话，未操作。请在终端核对。"}
    except Exception:
        if pane and request.get("action") == "status":
            # A connection failure does not mean the registered pane exited.
            return dict(managed=True, state="unknown", generation=pane["generation"],
                        message="暂时无法读取托管状态，请在终端检查 Codex 版本和连接。")
        return {"error": "未确认托管接口状态，请在终端检查 Codex 版本和连接。"}
