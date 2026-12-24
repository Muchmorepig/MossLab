"""Owner-only WeChat prompts for the Codex TUI in a single project tmux pane.

The pane owns its private app-server. We never enter keystrokes, interpret
prompts as shell, or steer an in-progress turn. Codex owns the actual queue.
"""
import hashlib
import os
from pathlib import Path
import re
import signal
import stat
import subprocess
import sys
import tempfile
import time
import uuid

if __name__ == "__main__":
    sys.path.insert(0, str(Path(__file__).resolve().parent))
import approval as a
from codex_socket import CodexSocket

TARGET = "task_target"
PANE = "task_pane"
RECENT = "task_ids"
SETUP = "请在 MossLab 为一个课题开启「接收微信任务」。"
REOPEN = "请从 MossLab 重新启动 Codex。已有会话请先 /exit，再选「继续会话」。"
USAGE = "发送「任务 具体要求」提交一条消息。「任务状态」查看进度，「取消排队」撤回最近一条未开始的微信任务。"
COMMAND = re.compile(r"任务(?: +|[：:] *)(.+)")


def configure(db, slot, enable):
    target = a.read(db, TARGET)
    if enable:
        if target and target != slot:
            return {"error": "另一个课题正在接收微信任务。请先在原课题关闭「接收微信任务」。"}
        a.put(db, TARGET, slot)
    elif target == slot:
        clear(db)
    return None


def clear(db):
    db.execute("DELETE FROM state WHERE key IN (?,?,?)", (TARGET, PANE, RECENT))


def safe_socket(address):
    # Only the private socket created by run_pane, never an endpoint in a message.
    if not isinstance(address, str) or not re.fullmatch(r"/tmp/mosslab-[A-Za-z0-9_-]+/codex\.sock", address):
        return False
    try:
        uid = os.geteuid()
        def private(path):
            parent = os.lstat(path)
            return stat.S_ISDIR(parent.st_mode) and parent.st_uid == uid and not parent.st_mode & 0o077
        directory = os.path.dirname(address)
        if not private(directory):
            return False
        sock = os.lstat(address)
        if stat.S_ISLNK(sock.st_mode):
            # Codex 0.180 places the physical socket in a private per-UID
            # directory. Accept only its exact, path-specific rendezvous link.
            canonical = os.path.join(os.path.realpath(directory), "codex.sock")
            protected = os.path.join(os.path.realpath("/tmp"), f"codex-daemon-{uid}")
            target = os.path.join(protected, hashlib.sha256(os.fsencode(canonical)).hexdigest())
            if sock.st_uid != uid or os.readlink(address) != target or not private(protected):
                return False
            sock = os.lstat(target)
        return stat.S_ISSOCK(sock.st_mode) and sock.st_uid == uid and not sock.st_mode & 0o077
    except OSError:
        return False


def connected(db, pane):
    return (pane and a.read(db, TARGET) == pane["slot"]
            and db.execute("SELECT 1 FROM projects WHERE slot=? AND root=?",
                           (pane["slot"], pane["root"])).fetchone()
            and safe_socket(pane["socket"]))


def status(db, slot):
    if a.read(db, TARGET) != slot:
        return None
    return "已连接。私聊发送「任务状态」检查会话。" if connected(db, a.read(db, PANE)) else REOPEN


class Action:
    def __init__(self, pane, kind, text=""):
        self.pane, self.kind, self.text = pane, kind, text


def prepare(db, msg):
    """Called only for verified owner messages, before committing the receive cursor."""
    text = msg["text"]
    if text in ("任务帮助", "任务"):
        return USAGE
    pane = a.read(db, PANE)
    if not a.read(db, TARGET):
        return SETUP
    if not connected(db, pane):
        return REOPEN
    if text == "任务状态":
        return Action(pane, "status")
    # Do not deliver offline/backlogged work to a new session. Never use the
    # content of a quoted message as the prompt or as a command.
    sent = msg.get("sent_ms")
    now = int(time.time()*1000)
    if (type(sent) is not int or not max(pane["since"], now - 300000) <= sent <= now + 60000):
        return "未处理。消息时间缺失、已过期或早于当前会话。请检查服务器时间并重新发送。"
    if text == "取消排队":
        return Action(pane, "cancel")
    match = COMMAND.fullmatch(text)
    if not match or not match[1].strip():
        return USAGE
    prompt = match[1].strip()
    if not prompt.isprintable() or len(prompt.encode("utf-8")) > 6000:
        return "未提交。请使用不超过 6000 字节的单行文字。"
    return Action(pane, "add", prompt)


class NoTarget(Exception):
    pass


def active_thread(rpc, root):
    # A dedicated socket still contains helper/subagent threads. A TUI /new
    # can leave multiple user threads loaded. Never guess which is in focus.
    listing = rpc.call("thread/loaded/list", {"limit": 32})
    if listing.get("nextCursor") or len(listing["data"]) > 32:
        raise NoTarget
    users = []
    for tid in listing["data"]:
        thread = rpc.call("thread/read", {"threadId": tid, "includeTurns": False})["thread"]
        if (thread["id"] != tid or thread.get("ephemeral") is not False
                or thread.get("threadSource") != "user" or thread.get("parentThreadId")
                or thread.get("attachedToThreadId")):
            continue
        users.append(thread)
    if len(users) != 1:
        raise NoTarget
    thread = users[0]
    if (thread.get("canAcceptDirectInput") is not True or thread.get("cwd") != root
            or thread.get("status", {}).get("type") not in ("active", "idle")
            or any(e.get("environmentId") != "local" or e.get("cwd") != root
                   for e in thread.get("environments") or [])):
        raise NoTarget
    return thread


def dispatch(db, epoch, action):
    # Only after message deduplication and cursor advancement are durable.
    # Recheck the live grant at the actual handoff. Never retry an uncertain write.
    pane = action.pane
    uncertain = False
    stale = "目标会话已变化，未处理。请发「任务状态」。"
    try:
        if a.read(db, PANE) != pane or not connected(db, pane):
            return stale
        label = re.sub(r"[^\w. -]", "_", Path(pane["root"]).name)[:48]
        with CodexSocket(pane["socket"]) as rpc:
            thread = active_thread(rpc, pane["root"])
            tid = thread["id"]
            busy = thread["status"]["type"] == "active"
            queued = rpc.call("thread/queue/list", {"threadId": tid, "limit": 100})
            if queued.get("nextCursor"):
                return "排队任务较多，请在 Codex 中查看队列。"
            items = queued["data"]
            with a.transaction(db):
                if (a.read(db, PANE) != pane or not connected(db, pane)
                        or not epoch or a.read(db, "epoch") != epoch or a.read(db, "expired")):
                    return stale
                previous = a.read(db, RECENT, [])
                own = [q["id"] for q in items if [tid, q["id"], q.get("clientUserMessageId")] in previous]
                if action.kind == "status":
                    state = "忙碌" if busy else "空闲"
                    if "waitingOnApproval" in thread["status"].get("activeFlags", []):
                        state = "等待审批"
                    return f"MossLab · {label} · Codex {state}\n排队 {len(items)} 条，其中微信任务 {len(own)} 条。"
                if action.kind == "cancel":
                    if not own:
                        return "没有可撤回的微信待办。正在运行的任务不会中断。"
                    uncertain = True
                    result = rpc.call("thread/queue/delete", {"threadId": tid, "queuedSubmissionId": own[-1]})
                    return "已撤回最后一条排队中的微信任务。" if result["deleted"] else "未撤回，请在 Codex 中查看队列。"
                if len(own) >= 10:
                    return "已有 10 条微信任务排队，请稍后再提交。"
                mid = str(uuid.uuid4())
                uncertain = True
                response = rpc.call("thread/queue/add", {
                    "threadId": tid, "clientUserMessageId": mid,
                    "input": [{"type": "text", "text": action.text, "text_elements": []}]})
                item = response["queuedSubmission"]
                if not item.get("id") or item.get("clientUserMessageId") != mid:
                    raise ValueError
                a.put(db, RECENT, (previous + [[tid, item["id"], mid]])[-100:])
                note = "当前任务结束后按顺序处理。" if busy or items else "已提交给当前会话。"
                return f"MossLab · {label} · Codex 已接收。{note}\n发「任务状态」查看队列。"
    except NoTarget:
        return "无法唯一确定本课题的 Codex 会话，未处理。请 /exit 后用「继续会话」只打开目标会话。"
    except Exception:
        if uncertain:
            return "未确认操作结果。请先发「任务状态」并核对终端，避免重复提交。"
        return "未连接到 Codex 队列，请确认会话已启动且版本支持微信任务。"


def split_args(args):
    server, tui = [], []
    parts = iter(args)
    for part in parts:
        if part == "-c":
            server.extend([part, next(parts)])
        elif part != "--no-daemon":
            tui.append(part)
    return server, tui


def stop(child):
    if child and child.poll() is None:
        child.terminate()
        try:
            child.wait(timeout=3)
        except subprocess.TimeoutExpired:
            child.kill()
            child.wait()


def run_pane(args):
    slot = os.environ["MOSSLAB_SLOT"]
    root = os.environ["MOSSLAB_PROJECT_ROOT"]
    old_mask = os.umask(0o077)
    try:
        db = a.connect()
    finally:
        os.umask(old_mask)
    if (not os.environ.get("TMUX") or os.getcwd() != root or a.read(db, TARGET) != slot
            or not db.execute("SELECT 1 FROM projects WHERE slot=? AND root=?", (slot, root)).fetchone()):
        os.execvp("codex", ["codex", *args])
    overrides, tui = split_args(args)
    # Keep socket paths short even on servers with long network-mounted homes.
    with tempfile.TemporaryDirectory(prefix="mosslab-", dir="/tmp") as directory:
        path = os.path.join(directory, "codex.sock")
        url = "unix://" + path
        pane = dict(slot=slot, root=root, socket=path, since=int(time.time()*1000))
        child = server = None
        try:
            def close(*_):
                raise SystemExit(1)
            for sig in (signal.SIGHUP, signal.SIGTERM):
                signal.signal(sig, close)
            server = subprocess.Popen(["codex", "app-server", *overrides, "--listen", url],
                                      stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL,
                                      stderr=subprocess.DEVNULL, start_new_session=True)
            until = time.monotonic() + 12
            while not safe_socket(path):
                if server.poll() is not None or time.monotonic() >= until:
                    print("MossLab 未能开启本机 Codex 任务接口。请升级 Codex 或关闭「接收微信任务」。", file=sys.stderr)
                    return 1
                time.sleep(.05)
            child = subprocess.Popen(["codex", "--remote", url, *tui])
            with a.transaction(db):
                if a.read(db, TARGET) == slot:
                    a.put(db, PANE, pane)
            return child.wait()
        finally:
            stop(child)
            stop(server)
            with a.transaction(db):
                if a.read(db, PANE) == pane:
                    db.execute("DELETE FROM state WHERE key=?", (PANE,))


if __name__ == "__main__":
    sys.exit(run_pane(sys.argv[1:]))
