"""Owner-only WeChat prompts for the Codex TUI in a single project tmux pane.

The pane owns its private app-server. We never enter keystrokes, interpret
prompts as shell, or steer an in-progress turn. Codex owns the actual queue.
"""
from contextlib import contextmanager
import os
from pathlib import Path
import re
import sys
import sqlite3
import time
import uuid

if __name__ == "__main__":
    sys.path.insert(0, str(Path(__file__).resolve().parent))
import approval as a
from codex_socket import CodexSocket, NoTarget, active_thread, app_server, safe_socket, split_args

TARGET = "task_target"
PANE = "task_pane"
RECENT = "task_ids"
SETUP = "请在 MossLab 为一个课题开启「接收微信任务」。"
REOPEN = "请在持久 Shell 主会话中启动 codex。已有会话请先 /exit，再输入 codex resume 继续会话。"
USAGE = "发送「任务 具体要求」提交一条消息。「任务状态」查看进度，「取消排队」撤回最近一条未开始的微信任务。"
COMMAND = re.compile(r"任务(?: +|[：:] *)(.+)")


# Keep only opaque correlation IDs and terminal states, never user prompts,
# assistant responses, commands, outputs or filenames. A missing queue item,
# idle thread or empty page cannot prove a successful turn.
TRACKING = "task_receipts"
RESULTS = {"completed": "本轮已完成", "failed": "本轮失败", "interrupted": "本轮已中断"}
NOTIFY = "task_notifications"


def record_submission(db, tid, mid, pane):
    if a.read(db, NOTIFY) != pane["slot"]:
        return
    entries = a.read(db, TRACKING, [])
    entries.append(dict(thread=tid, mid=mid, since=pane["since"], state="queued"))
    a.put(db, TRACKING, entries[-80:])


def receipt_summary(db, tid, pane):
    if a.read(db, NOTIFY) != pane["slot"]:
        return ""
    entries = [row for row in a.read(db, TRACKING, [])
               if row["thread"] == tid and row["since"] == pane["since"]]
    return "".join("\n#" + row["mid"][:8] + " " + RESULTS.get(row["state"], "待确认进度")
                   for row in entries[-5:])


def finished_tasks(db, epoch):
    from codex_socket import latest_turns
    pane = a.read(db, PANE)
    if (not pane or not epoch or a.read(db, "epoch") != epoch or a.read(db, "expired")
            or a.read(db, NOTIFY) != pane["slot"] or not connected(db, pane)):
        return
    pending = [r for r in a.read(db, TRACKING, []) if r["state"]=="queued" and r["since"]==pane["since"]]
    if not pending:
        return
    with CodexSocket(pane["socket"]) as rpc:
        tid = active_thread(rpc, pane["root"])["id"]
        targets = {r["mid"] for r in pending if r["thread"] == tid}
        if not targets:
            return
        turns = latest_turns(rpc, tid, limit=12)
    results = {}
    for turn in turns:
        for item in turn.get("items", []):
            mid = item.get("clientId")
            if item.get("type") == "userMessage" and mid in targets:
                # Conflicting or duplicate correlations are never guessed.
                results[mid] = turn.get("status") if mid not in results else None
    if not results:
        return
    with a.transaction(db):
        if (a.read(db, PANE) != pane or a.read(db, NOTIFY) != pane["slot"] or not connected(db, pane)
                or epoch != a.read(db, "epoch") or a.read(db, "expired")):
            return
        entries = a.read(db, TRACKING, [])
        updates = []
        for row in entries:
            result = results.get(row["mid"])
            if (result in RESULTS and row["thread"] == tid and row["state"] == "queued"
                    and row["since"] == pane["since"]):
                row["state"] = result
                updates.append("#" + row["mid"][:8] + " " + RESULTS[result])
        if updates:
            a.put(db, TRACKING, entries)
            return pane, "MossTerm · 微信任务\n" + "\n".join(updates) + "\n仅代表 Codex 本轮状态，后台作业请另行核对。"


def monitor(epoch):
    # A stalled socket must never delay approvals, receipt matching or polling.
    db = a.connect()
    try:
        while True:
            time.sleep(15)
            try:
                if epoch != a.read(db, "epoch") or a.read(db, "expired"):
                    return
                result = finished_tasks(db, epoch)
                if result:
                    pane, text = result
                    a.deliver(db, epoch, a.read(db, "account"), None, text, task=pane)
            except (OSError, ValueError, TypeError, KeyError, NoTarget, sqlite3.Error):
                # Silently degrade on old CLI versions. Never replay a send.
                continue
    finally:
        db.close()


def configure(db, slot, enable, notify=False):
    target = a.read(db, TARGET)
    if enable:
        if target and target != slot:
            return {"error": "另一个课题正在接收微信任务。请先在原课题关闭「接收微信任务」。"}
        a.put(db, TARGET, slot)
        if notify:
            a.put(db, NOTIFY, slot)
        else:
            db.execute("DELETE FROM state WHERE key IN (?,?)", (NOTIFY, TRACKING))
    elif target == slot:
        clear(db)
    return None


def clear(db):
    db.execute("DELETE FROM state WHERE key IN (?,?,?,?,?)", (TARGET, PANE, RECENT, NOTIFY, TRACKING))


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
                    return f"MossLab · {label} · Codex {state}\n排队 {len(items)} 条，其中微信任务 {len(own)} 条。" + receipt_summary(db, tid, pane)
                if action.kind == "cancel":
                    if not own:
                        return "没有可撤回的微信待办。正在运行的任务不会中断。"
                    uncertain = True
                    result = rpc.call("thread/queue/delete", {"threadId": tid, "queuedSubmissionId": own[-1]})
                    if result["deleted"]:
                        mid = next(q.get("clientUserMessageId") for q in items if q["id"] == own[-1])
                        entries = a.read(db, TRACKING, [])
                        if entries:
                            a.put(db, TRACKING, [r for r in entries if r["mid"] != mid])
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
                record_submission(db, tid, mid, pane)
                note = "当前任务结束后按顺序处理。" if busy or items else "已提交给当前会话。"
                return f"MossLab · {label} · Codex 已接收 #{mid[:8]}。{note}\n发「任务状态」查看队列。"
    except NoTarget:
        return "无法唯一确定本课题的 Codex 会话，未处理。请 /exit 后用 codex resume 只打开目标会话。"
    except Exception:
        if uncertain:
            return "未确认操作结果。请先发「任务状态」并核对终端，避免重复提交。"
        return "未连接到 Codex 队列，请确认会话已启动且版本支持微信任务。"


def run_pane(args):
    slot = os.environ["MOSSLAB_SLOT"]
    root = os.environ["MOSSLAB_PROJECT_ROOT"]
    old_mask = os.umask(0o077)
    try:
        db = a.connect()
    finally:
        os.umask(old_mask)
    if (os.environ.get("MOSSLAB_LANE") != "0" or os.environ.get("MOSSLAB_WECHAT") != "1"
            or not os.environ.get("TMUX") or os.getcwd() != root or a.read(db, TARGET) != slot
            or not db.execute("SELECT 1 FROM projects WHERE slot=? AND root=?", (slot, root)).fetchone()):
        os.execvp("codex", ["codex", *args])
    try:
        with app_server(args) as (path, child):
            pane = dict(slot=slot, root=root, socket=path, since=int(time.time()*1000))
            with task_pane(db, pane):
                return child.wait()
    except OSError:
        print("MossLab 未能开启本机 Codex 任务接口。请升级 Codex 或关闭「接收微信任务」。", file=sys.stderr)
        return 1


@contextmanager
def task_pane(db, pane):
    """Share only the opted-in primary pane. Recheck the grant after startup."""
    with a.transaction(db):
        # A primary from a pre-workspace release may still be processing
        # tasks. Never reassign its queue when a second client starts Codex.
        claimed = connected(db, pane) and not connected(db, a.read(db, PANE))
        if claimed:
            a.put(db, PANE, pane)
    try:
        yield
    finally:
        if claimed:
            with a.transaction(db):
                if a.read(db, PANE) == pane:
                    db.execute("DELETE FROM state WHERE key=?", (PANE,))


if __name__ == "__main__":
    sys.exit(run_pane(sys.argv[1:]))
