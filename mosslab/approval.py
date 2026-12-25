"""MossLab's per-Unix-user iLink listener and synchronous Codex approval hook.

Only the original, live PermissionRequest process can consume its result. All
errors and unsupported requests leave Codex's normal approval flow in charge.
"""
from contextlib import contextmanager
import fcntl
import json
import os
from pathlib import Path
import re
import secrets
import socket
import sqlite3
import subprocess
import sys
import time

HOME = Path.home() / ".local/share/mosslab-mobile"
if __name__ == "__main__":
    # Under python -I, don't search the project, PYTHONPATH or user site.
    sys.path.insert(0, str(HOME))
import wechat_ilink as wx

TTL = 300
# The listener and every hook are separate processes sharing one conversation.
SEND_GAP = .55
PENDING_QUERY = object()
QUERY_ONLY = object()
QUERY_WINDOW = 30
ACK_DELAY = 1.2
ALPHABET = "23456789ABCDEFGHJKLMNPQRSTUVWXYZ"
ANSWER = re.compile(r"(同意|拒绝) ?([0-9]{4}|[" + ALPHABET + r"]{10})")
QUOTE_ACTIONS = {"1": "同意", "2": "拒绝", "同意": "同意", "拒绝": "拒绝"}
HELP = "MossLab · 未处理。请引用原审批消息回复 1 同意、2 拒绝，或发「待审批」查看四位短码。"
MAX_BODY = 1800  # UTF-8 bytes, always send the entire request or defer locally.
# Defence in depth for the optional full-text mode, not a general secret scanner.
SENSITIVE = re.compile(
    r"(?i)(?:authorization|bearer\s|password|passwd|api[_-]?key|access[_-]?key|token|secret|"
    r"cookie|credential|private[_ -]?key|sk-[A-Za-z0-9_-]{12}|gh[pousr]_[a-z0-9]{12}|"
    r"github_pat_|AKIA[A-Z0-9]{16}|://[^\s/]+@|\.env\b|\.netrc\b|\.ssh\b|id_(?:rsa|ed25519)|"
    r"auth\.json|mosslab-mobile|mobile\.sqlite3|(?:^|\s)(?:-u|--user)\s+\S+:)"
)
# Match the entire raw input. Don't unquote, split shell lists, or infer safety
# from a basename, the model's reason, a terminal escape sequence or a prefix.
READ_ONLY = re.compile(
    r"(?:pwd|whoami|hostname|date|uptime|uname(?: -a)?|nproc|free(?: -h)?"
    r"|df -h(?: \.)?|(?:ls(?: -[alh]{1,3})?|du -sh)(?: (?:\.|results|plots|figures|output|data))?)"
)
SCHEMA = """
CREATE TABLE IF NOT EXISTS state (key TEXT PRIMARY KEY, value TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS projects (slot TEXT PRIMARY KEY, root TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS requests (
 id TEXT PRIMARY KEY, epoch TEXT NOT NULL, slot TEXT NOT NULL,
 session TEXT NOT NULL, turn TEXT NOT NULL, command TEXT NOT NULL,
 created INTEGER NOT NULL, expires INTEGER NOT NULL, state TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS processed (id TEXT PRIMARY KEY);
-- Keep the requests table compatible with already running hooks and old databases.
CREATE TABLE IF NOT EXISTS approval_codes (id TEXT PRIMARY KEY, code TEXT NOT NULL UNIQUE);
CREATE TABLE IF NOT EXISTS approval_receipts (mid TEXT PRIMARY KEY, request_id TEXT);
CREATE TABLE IF NOT EXISTS approval_delivery (id TEXT PRIMARY KEY, label TEXT NOT NULL);
CREATE TRIGGER IF NOT EXISTS discard_approval_delivery AFTER DELETE ON requests
 BEGIN
   DELETE FROM approval_delivery WHERE id=OLD.id;
 END;
CREATE TRIGGER IF NOT EXISTS discard_approval_code AFTER DELETE ON requests
 BEGIN
   DELETE FROM approval_codes WHERE id=OLD.id;
 END;
-- Extended messages have a fixed first line followed by a quoted body.
-- Keep only the operation type in history, including revocations and timeouts.
CREATE TRIGGER IF NOT EXISTS discard_approval_body AFTER UPDATE OF state ON requests
 WHEN NEW.state NOT IN ('pending','yes','no') AND instr(NEW.command, char(10)) > 0
 BEGIN
   UPDATE requests SET command=substr(NEW.command,1,instr(NEW.command,char(10))-1) WHERE id=NEW.id;
 END;
"""
LABELS = {"allow": "已同意一次", "deny": "已拒绝", "expired": "已超时",
          "revoked": "已撤销", "cancelled": "已取消", "local": "交回 Codex"}
ACTIVE = "('pending','yes','no')"


def connect():
    os.umask(0o077)
    db = sqlite3.connect(str(HOME / "mobile.sqlite3"), timeout=4, isolation_level=None)
    db.row_factory = sqlite3.Row
    db.execute("PRAGMA secure_delete=ON")
    db.executescript(SCHEMA)
    return db


@contextmanager
def transaction(db):
    with db:
        db.execute("BEGIN IMMEDIATE")
        yield


def read(db, key, default=None):
    row = db.execute("SELECT value FROM state WHERE key=?", (key,)).fetchone()
    return default if row is None else json.loads(row[0])


def put(db, key, value):
    db.execute("INSERT OR REPLACE INTO state VALUES(?,?)", (key, json.dumps(value)))


def expire(db):
    db.execute(f"UPDATE requests SET state='expired' WHERE expires<=? AND state IN {ACTIVE}", (time.time(),))
    db.execute(f"""DELETE FROM requests WHERE state NOT IN {ACTIVE} AND rowid NOT IN
        (SELECT rowid FROM requests ORDER BY rowid DESC LIMIT 500)""")


def new_code(db):
    # Under BEGIN IMMEDIATE, reserve across projects and the last 500 requests.
    # The check digit catches single-digit typos even on a stale request.
    used = set()
    active_digits = set()
    for code, state in db.execute("SELECT code,state FROM approval_codes JOIN requests USING(id)"):
        used.add(code)
        if state in ("pending", "yes", "no"):
            active_digits.add(tuple(sorted(code)))
    for _ in range(128):
        prefix = str(100 + secrets.randbelow(900))
        code = prefix + str(sum(map(int, prefix)) % 10)
        if code not in used and tuple(sorted(code)) not in active_digits:
            return code
    return None


def revoke(db, slot=None, keep_tasks=False):
    where, args = (" WHERE slot=?", (slot,)) if slot else ("", ())
    db.execute("DELETE FROM projects" + where, args)
    db.execute(f"UPDATE requests SET state='revoked' WHERE state IN {ACTIVE}"
               + (" AND slot=?" if slot else ""), args)
    if slot:
        db.execute("DELETE FROM state WHERE key=?", ("native:" + slot,))
        if not keep_tasks and read(db, "task_target") == slot:
            import wechat_tasks
            wechat_tasks.clear(db)
    else:
        db.execute("DELETE FROM state")
        db.execute("DELETE FROM processed")
        db.execute("DELETE FROM approval_receipts")


def bind(db, account):
    revoke(db)
    put(db, "account", account)
    put(db, "epoch", secrets.token_hex(16))


def running():
    # A recent heartbeat alone can be stale after a process exits.
    with (HOME / "listener.lock").open("a") as lock:
        try:
            fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
        except BlockingIOError:
            return True
    return False


def online(db):
    return 0 <= time.time() - read(db, "heartbeat", 0) < 90 and running()


def start_worker(db):
    if read(db, "epoch") and not read(db, "expired") and not running():
        subprocess.Popen([sys.executable, "-I", str(HOME / "approval.py"), "listen"],
                         cwd=str(HOME), stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL,
                         stderr=subprocess.DEVNULL, start_new_session=True, close_fds=True)


def repair(db):
    # The original listener checks epoch after each long poll and exits when
    # it is empty. Drain it before starting new code, retaining the cursor.
    # A second repair can recover even if the first SSH client disappeared.
    with (HOME / "repair.lock").open("a") as lock:
        try:
            fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
        except BlockingIOError:
            return {"error": "正在修复，请稍后刷新状态。"}
        with transaction(db):
            if not read(db, "account") or read(db, "expired"):
                return {"error": "此服务器账号没有有效的微信绑定。"}
            expire(db)
            if db.execute(f"SELECT 1 FROM requests WHERE state IN {ACTIVE} LIMIT 1").fetchone():
                return {"error": "仍有审批在等待，请处理或等到超时后再修复。"}
            marker = secrets.token_hex(16)
            put(db, "repair", marker)
            put(db, "epoch", None)
            put(db, "heartbeat", 0)
        limit = time.monotonic() + 44
        stopped = False
        try:
            while running() and time.monotonic() < limit:
                time.sleep(.15)
            stopped = not running()
        finally:
            with transaction(db):
                # Unbinding or pairing again during a repair takes precedence.
                current = read(db, "repair") == marker and bool(read(db, "account"))
                if current:
                    put(db, "epoch", secrets.token_hex(16))
                    db.execute("""DELETE FROM state WHERE key='repair' OR
                               (key LIKE 'diag:%' AND key NOT LIKE 'diag:hook:%' AND key NOT LIKE 'diag:skip:%')""")
            if current:
                start_worker(db)
        if not current:
            return {"error": "绑定已变更，请刷新状态。"}
        if not stopped:
            return {"error": "旧服务仍在退出，请稍后再点修复微信连接。"}
        limit = time.monotonic() + 3
        while not running() and time.monotonic() < limit:
            time.sleep(.08)
        if not running():
            return {"error": "后台服务未启动，请检查服务器是否允许后台进程。"}
        return {"ok": True}


def record(db, field, label):
    # Call only with fixed summaries or sanitized iLink errors, never payloads.
    put(db, "diag:" + field, [int(time.time()), label])


def diagnostic(db, key, initial):
    item = read(db, "diag:" + key)
    if not item:
        return initial
    seconds = max(0, int(time.time()) - item[0])
    age = f"{seconds} 秒前" if seconds < 60 else f"{seconds // 60} 分钟前"
    return age + " · " + item[1]


def skipped(db, slot, reason):
    # Fixed reasons only: never store a rejected command, its arguments or cwd.
    record(db, "hook:" + slot, reason)
    record(db, "skip:" + slot, reason)


def diagnostics(db, slot):
    total, pending, local = db.execute("""SELECT count(*),sum(state='pending'),sum(state='local')
        FROM requests WHERE slot=? AND epoch=? AND created>=?""",
        (slot, read(db, "epoch"), time.time()-900)).fetchone()
    summary = f"近 15 分钟入队 {total} 条，待处理 {pending or 0} 条，入队后交回终端 {local or 0} 条"
    if read(db, "diag:skip:" + slot):
        summary += "。最近未转发原因：" + diagnostic(db, "skip:" + slot, "")
    if not read(db, "diag:hook:" + slot):
        unbound = read(db, "diag:unbound_hook")
        if unbound and 0 <= time.time() - unbound[0] < 300:
            summary += "。该服务器有钩子缺少课题标识，未转发。请从 MossLab 重新启动对应的 Codex。"
    return dict(delivery=summary, listener="正在运行" if running() else "未运行，请刷新或修复连接",
                poll=diagnostic(db, "poll", "等待首次轮询"),
                inbound=diagnostic(db, "inbound", "尚未收到消息，请私聊发送待审批"),
                outbound=diagnostic(db, "outbound", "尚无回复"),
                hook=diagnostic(db, "hook:" + slot, "尚未收到本课题的 PermissionRequest，请在当前会话用 /hooks 核对启用和信任状态"))


def status(db, slot):
    with transaction(db):
        expire(db)
        pending, history = [], []
        for row in db.execute("""SELECT r.*, c.code, d.label FROM requests r LEFT JOIN approval_codes c USING(id)
                              LEFT JOIN approval_delivery d USING(id)
                              WHERE slot=? ORDER BY r.rowid DESC LIMIT 50""", (slot,)):
            item = {"id": row["id"], "command": row["command"]}
            if row["label"]:
                item["delivery"] = row["label"]
            if row["code"]:
                item["code"] = row["code"]
            if row["state"] == "pending":
                pending.append(item)
            elif row["state"] in LABELS:
                item["time"] = time.strftime("%Y-%m-%d %H:%M UTC", time.gmtime(row["created"]))
                item["decision"] = LABELS[row["state"]]
                history.append(item)
        return dict(bound=bool(read(db, "account")), expired=bool(read(db, "expired")),
                    diagnostics=diagnostics(db, slot),
                    starting=running() and not read(db, "diag:poll"),
                    contact=bool(read(db, "context")), online=online(db), pending=pending,
                    enabled=bool(db.execute("SELECT 1 FROM projects WHERE slot=?", (slot,)).fetchone()),
                    nativeAvailable=True, native=read(db, "native:" + slot, False) is True,
                    quickReplies=bool(read(db, "epoch") and read(db, "quick_worker") == read(db, "epoch")
                                      and running()),
                    pacedDelivery=bool(read(db, "epoch") and read(db, "paced_worker") == read(db, "epoch")
                                       and running()),
                    queuedDelivery=bool(read(db, "epoch") and read(db, "queue_worker") == read(db, "epoch")
                                        and running()),
                    history=history[:20])


def describe(row, original):
    code = row["code"]
    how = ("引用本条回复 1 同意、2 拒绝\n或直接发" if original and code else "直接发")
    # A legacy listener still needs its original space-separated request ID.
    suffix = code or " " + row["id"]
    return (f"{row['label']} · 剩余 {max(0, int(row['expires'] - time.time()))} 秒\n"
            f"{row['command']}\n{how}「同意{suffix}」或「拒绝{suffix}」")


def notices(db, ident=None, included=None):
    rows = db.execute("""SELECT r.*, p.root, c.code FROM requests r JOIN projects p ON p.slot=r.slot
        LEFT JOIN approval_codes c ON c.id=r.id
        WHERE r.state='pending' AND r.epoch=? AND r.expires>? AND (? IS NULL OR r.id=?) ORDER BY r.rowid LIMIT 11""",
        (read(db, "epoch"), time.time(), ident, ident))
    lines = []
    size = 0
    for row in rows:
        # Server/project identifiers never contain formatting controls or multiline text.
        label = socket.gethostname().split(".")[0][:32] + " / " + Path(row["root"]).name[:40]
        text = describe(dict(row, label=re.sub(r"[^\w. -]", "_", label)), ident is not None)
        size += len(text.encode("utf-8")) + 2
        if lines and (size > 3700 or len(lines) == 10):
            lines.append("还有其他申请，处理后请再发「待审批」。")
            break
        lines.append(text)
        if included is not None:
            included.append(row["id"])
    if not lines:
        if ident is not None:
            return None
        recent = db.execute("""SELECT value FROM state JOIN projects ON key='diag:skip:'||slot
            ORDER BY state.rowid DESC LIMIT 1""").fetchone()
        if recent:
            stamp, reason = json.loads(recent[0])
            if 0 <= time.time() - stamp < 300:
                return "MossLab · 暂无待审批请求。最近未转发的原因：" + reason + "。已弹到终端的申请请在电脑上处理。"
        return ("MossLab · 暂无待审批请求。已弹到终端的申请请在电脑上处理。"
                "若电脑还在等审批，请在该会话输入 /hooks，核对 MossLab 的 PermissionRequest 是否启用并已信任。")
    return "MossLab · Codex 单次审批（可能超出沙箱）\n" + "\n\n".join(lines)


class ApprovalConfirmation(str):
    """Give the next approval priority over this optional acknowledgement."""


def handle_message(db, epoch, msg):
    """Called inside the same transaction as cursor advancement."""
    if epoch != read(db, "epoch") or read(db, "expired"):
        return
    if msg["sender"] != read(db, "account")["user_id"] or not msg["context"]:
        return
    if not db.execute("INSERT OR IGNORE INTO processed VALUES(?)", (msg["id"],)).rowcount:
        return
    record(db, "inbound", "收到待审批查询" if msg["text"] == "待审批" else "收到本人文字消息")
    put(db, "context", msg["context"])
    put(db, "last_input", msg["id"])
    expire(db)
    if "quote" in msg:
        verb = QUOTE_ACTIONS.get(msg["text"])
        if not verb or not isinstance(msg["quote"], str):
            return HELP
        row = db.execute("SELECT request_id FROM approval_receipts WHERE mid=?", (msg["quote"],)).fetchone()
        if not row or not row[0]:
            return "MossLab · 未匹配原审批消息，未处理。请发「待审批」，按提示使用短码。"
        ident = row[0]
    elif msg["text"] == "待审批":
        return PENDING_QUERY  # Render after waiting for the outbound channel.
    elif msg["text"].startswith("任务") or msg["text"] == "取消排队":
        if not Path(__file__).with_name("wechat_tasks.py").is_file():
            return "请在 MossLab 点「修复微信连接」升级后开启「接收微信任务」。"
        import wechat_tasks
        return wechat_tasks.prepare(db, msg)
    else:
        match = ANSWER.fullmatch(msg["text"])
        if not match:
            return HELP
        verb, ident = match.groups()
        if len(ident) == 4:
            row = db.execute("SELECT id FROM approval_codes WHERE code=?", (ident,)).fetchone()
            if not row:
                return "MossLab · 未找到此短码，未处理。请发「待审批」重新核对。"
            ident = row[0]
    changed = db.execute("""UPDATE requests SET state=? WHERE id=? AND epoch=? AND state='pending'
        AND expires>? AND slot IN (SELECT slot FROM projects)""",
        ("yes" if verb == "同意" else "no", ident, epoch, time.time())).rowcount
    if not changed:
        return "MossLab · 申请不存在、已处理或已过期。请发「待审批」查看当前申请。"
    row = db.execute("SELECT code FROM approval_codes WHERE id=?", (ident,)).fetchone()
    return ApprovalConfirmation(f"MossLab · 已收到「{verb} {row[0] if row else ident}」。执行结果以 Codex 终端为准。")


def deliver(db, epoch, account, context, text, ident=None, parent=None, deadline=None):
    # Serialize pushes, query results and acknowledgements across SSH sessions.
    # Never hold the SQLite writer lock over a sleep or an HTTPS request.
    with (HOME / "outbound.lock").open("a") as lock:
        fcntl.flock(lock, fcntl.LOCK_EX)
        for attempt in range(2):
            listed = []
            target = ident
            elapsed = time.monotonic() - read(db, "last_send", 0)
            if 0 <= elapsed < SEND_GAP:
                time.sleep(SEND_GAP - elapsed)
            with transaction(db):
                if epoch != read(db, "epoch") or read(db, "expired"):
                    return False
                inbound = read(db, "last_input")
                if ident:
                    if os.getppid() != parent or time.monotonic() >= deadline or not online(db):
                        return False
                    context = read(db, "context")
                    text = notices(db, ident)
                    if not context or not text:
                        return False
                elif text is PENDING_QUERY:
                    text = notices(db, included=listed)
                elif isinstance(text, ApprovalConfirmation):
                    # A hook that already used this fresh conversation takes
                    # precedence. Never mix two decisions in a quoted card.
                    if inbound and inbound == read(db, "last_push_input"):
                        return True
                    next_row = db.execute("""SELECT r.id,d.label FROM requests r
                        JOIN projects p ON p.slot=r.slot JOIN approval_delivery d ON d.id=r.id
                        WHERE r.epoch=? AND r.state='pending' AND r.expires>?
                        ORDER BY r.rowid LIMIT 1""", (epoch, time.time())).fetchone()
                    if next_row:
                        if next_row["label"] == "等待发送":
                            return True
                        if not next_row["label"].startswith("已"):
                            # Unconfirmed delivery is owner-pull only. Never
                            # replay a possibly delivered command on timeout.
                            text += " 另有申请未确认送达，请发「待审批」查询。"
                        else:
                            target = next_row["id"]
                    if target:
                        card = notices(db, target)
                        if not card:
                            return False
                        text = "上一条已处理。以下是另一条仍待确认的申请。\n" + card
                        context = read(db, "context")
            try:
                receipt = wx.send(account, context, text)
            except wx.IlinkError as exc:
                retry = ident and not attempt and getattr(exc, "rate_limited", False)
                recover = ident and not retry and getattr(exc, "query_recoverable", False)
                result = "微信限流，等待重试" if retry else str(exc) or "发送失败"
                if recover:
                    result += f"，{QUERY_WINDOW} 秒内可发「待审批」查询"
                with transaction(db):
                    if epoch == read(db, "epoch"):
                        put(db, "last_send", time.monotonic())
                        record(db, "outbound", result)
                        if ident:
                            db.execute("UPDATE approval_delivery SET label=? WHERE id=?", (result, ident))
                if not retry:
                    return QUERY_ONLY if recover else False
                time.sleep(2)
                continue
            break
        result = "已提交，已取得消息编号" if receipt else "已提交，接口未返回消息编号"
        with transaction(db):
            if epoch == read(db, "epoch"):
                put(db, "last_send", time.monotonic())
                record(db, "outbound", result)
                if target:
                    put(db, "last_push_input", inbound)
                    db.execute("UPDATE approval_delivery SET label=? WHERE id=?", (result, target))
                for item in listed:
                    db.execute("""UPDATE approval_delivery SET label='已通过待审批查询提交'
                                  WHERE id=? AND label LIKE '%可发「待审批」查询'""", (item,))
                save_receipt(db, receipt, target)
    return True


def save_receipt(db, receipt, ident):
    # Only an original single-request push has a decision target.
    if isinstance(receipt, str) and re.fullmatch(r"[1-9][0-9]{0,19}", receipt) and int(receipt) < 2**64:
        inserted = db.execute("INSERT OR IGNORE INTO approval_receipts VALUES(?,?)",
                              (receipt, ident)).rowcount
        if not inserted:
            db.execute("UPDATE approval_receipts SET request_id=NULL WHERE mid=?", (receipt,))
        db.execute("""DELETE FROM approval_receipts WHERE rowid <= (SELECT max(rowid)-2048
                   FROM approval_receipts) AND (request_id IS NULL OR request_id NOT IN
                   (SELECT id FROM requests WHERE state='pending'))""")


def listen(db):
    epoch = read(db, "epoch")
    if not epoch:
        return
    with (HOME / "listener.lock").open("a") as lock:
        try:
            fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
        except BlockingIOError:
            return
        with transaction(db):
            if epoch != read(db, "epoch"):
                return
            put(db, "native_worker", epoch)
            put(db, "quick_worker", epoch)
            put(db, "paced_worker", epoch)
            put(db, "queue_worker", epoch)
        delay = 1
        while True:
            epoch = read(db, "epoch")
            if not epoch or read(db, "expired"):
                return
            account = read(db, "account")
            try:
                report = {}
                cursor, messages = wx.receive(account, read(db, "cursor", ""), report)
                # A fast quoted reply can beat the HTTPS response carrying
                # its message_id. Finish registering the receipt first, with
                # no database write lock held. Never infer a target from text.
                if any("quote" in msg for msg in messages):
                    with (HOME / "outbound.lock").open("a") as gate:
                        fcntl.flock(gate, fcntl.LOCK_SH)
                replies = []
                with transaction(db):
                    if epoch != read(db, "epoch"):
                        continue
                    if not report.get("timeout"):
                        put(db, "heartbeat", time.time())
                    record(db, "poll", report.get("poll", "轮询正常"))
                    if "inbound" in report:
                        record(db, "inbound", report["inbound"])
                    for msg in messages:
                        reply = handle_message(db, epoch, msg)
                        if reply:
                            replies.append((msg["context"], reply))
                    put(db, "cursor", cursor)
                    db.execute("DELETE FROM processed WHERE rowid <= (SELECT max(rowid)-2048 FROM processed)")
                if (any(isinstance(text, ApprovalConfirmation) for _, text in replies)
                        and not db.execute("SELECT 1 FROM requests WHERE state='pending' LIMIT 1").fetchone()):
                    # Let Codex finish the previous hook and launch a new one.
                    # Do not hold the send lock or the SQLite writer here.
                    time.sleep(ACK_DELAY)
                for context, text in replies:
                    if epoch != read(db, "epoch"):
                        break
                    if text is not PENDING_QUERY and not isinstance(text, str):
                        import wechat_tasks
                        text = wechat_tasks.dispatch(db, epoch, text)
                        if epoch != read(db, "epoch"):
                            break
                    deliver(db, epoch, account, context, text)
                delay = 1
                time.sleep(0.3)
            except wx.IlinkExpired:
                with transaction(db):
                    if epoch == read(db, "epoch"):
                        revoke(db)
                        put(db, "expired", True)
                        return
            except wx.IlinkError as exc:
                with transaction(db):
                    if epoch == read(db, "epoch"):
                        record(db, "poll", str(exc) or "轮询失败")
                        # An isolated failed poll must not cancel all live hooks.
                        # online() still requires a live listener and a successful
                        # poll within 90 seconds. Expired logins revoke immediately.
                time.sleep(delay)
                delay = min(delay * 2, 30)


def review_text(event, native):
    """Validate the hook envelope, never interpret or execute its contents."""
    name = event.get("tool_name")
    if (event.get("hook_event_name") != "PermissionRequest" or name not in ("Bash", "apply_patch")
            or not all(isinstance(event.get(k), str) and re.fullmatch(r"[\w-]{1,128}", event[k])
                       for k in ("session_id", "turn_id"))):
        return None, "无法识别审批事件"
    tool = event.get("tool_input")
    allowed = {"command", "description", "sandbox_permissions"} if name == "Bash" else {"command"}
    if (not isinstance(tool, dict) or tool.keys() - allowed
            or any(k in event for k in ("network_approval_context", "networkApprovalContext",
                                        "permissions", "additional_permissions", "sandbox_permissions"))):
        return None, "含有额外权限或未知字段"
    # Codex 0.180 also encodes network approvals as Bash with this description.
    reason = tool.get("description")
    if reason is not None and (not isinstance(reason, str) or reason.lstrip().startswith("network-access ")):
        return None, "网络权限或未知审批类型"
    permission = tool.get("sandbox_permissions", "use_default")
    if permission not in ("use_default", "require_escalated"):
        return None, "不支持此沙箱权限"
    command = tool.get("command")
    if not isinstance(command, str) or not command.strip():
        return None, "缺少完整命令或文件补丁"
    if len(command.encode("utf-8", "replace")) > MAX_BODY or command.count("\n") > 80:
        return None, "正文超过 1800 字节或 80 个换行，未截断发送"
    if not command.replace("\n", "").isprintable() or re.search(r"\s{64}", command):
        return None, "正文包含不可见字符或过长空白"
    if SENSITIVE.search(command):
        return None, "可能包含凭据，未发送"
    if name == "apply_patch":
        if not native:
            return None, "本课题未开启文件补丁转发"
        if not (command.startswith("*** Begin Patch\n") and command.rstrip("\n").endswith("\n*** End Patch")):
            return None, "文件补丁格式不完整"
        title = "apply_patch · 可能新增、修改或删除文件"
    else:
        simple = READ_ONLY.fullmatch(command) is not None
        if not simple and not native:
            return None, "超出只读白名单，可开启「转发复合命令与文件补丁」"
        if simple and permission == "use_default":
            return command, None
        title = "Bash · " + ("申请沙箱外执行" if permission == "require_escalated" else "命令审批")
        if not simple:
            title += " · 可能写入或删除文件"
    # Prevent embedded newlines from impersonating a separate request or footer.
    return title + "\n│ " + command.replace("\n", "\n│ "), None


def request(db, event, slot, root, parent):
    if not os.path.isabs(root) or not re.fullmatch("[0-9a-f]{16,32}", slot):
        return
    with transaction(db):
        bound = db.execute("SELECT root FROM projects WHERE slot=?", (slot,)).fetchone()
        epoch, context = read(db, "epoch"), read(db, "context")
        if not bound or not epoch or read(db, "expired"):
            return
        if bound[0] != root:
            skipped(db, slot, "会话与当前课题目录绑定不一致，交回 Codex")
            return
        field = "hook:" + slot
        if event.get("cwd") != root:
            skipped(db, slot, "工作目录与课题根目录不一致，交回 Codex")
            return
        display, problem = review_text(event, read(db, "native:" + slot) is True)
        if problem:
            skipped(db, slot, problem + "，交回 Codex")
            return
        if not context:
            skipped(db, slot, "缺少私聊上下文，请在微信发送待审批")
            start_worker(db)
            return
        if not online(db):
            skipped(db, slot, "微信离线，交回 Codex")
            start_worker(db)
            return
        expire(db)
        account = read(db, "account")
        quick = read(db, "quick_worker") == epoch
        code = new_code(db) if quick else None
        if quick and not code:
            skipped(db, slot, "无法分配独立审批短码，交回 Codex")
            return
        ident = "".join(secrets.choice(ALPHABET) for _ in range(10))
        now = int(time.time())
        deadline = time.monotonic() + TTL
        db.execute("INSERT INTO requests VALUES(?,?,?,?,?,?,?,?,'pending')",
                   (ident, epoch, slot, event["session_id"], event["turn_id"],
                    display, now, now + TTL))
        if code:
            db.execute("INSERT INTO approval_codes VALUES(?,?)", (ident, code))
        db.execute("INSERT INTO approval_delivery VALUES(?, '等待发送')", (ident,))
        record(db, field, "请求已生成，等待微信回复")
    sent = deliver(db, epoch, account, context, None, ident, parent, deadline)
    if sent is QUERY_ONLY:
        # A timeout can follow actual delivery. Do not push a second copy.
        # While the original hook is live, allow a short retrieval window.
        until = min(deadline, time.monotonic() + QUERY_WINDOW)
        while os.getppid() == parent and online(db) and time.monotonic() < until:
            row = db.execute("""SELECT state,expires,label FROM requests JOIN approval_delivery USING(id)
                           WHERE id=? AND epoch=?""", (ident, epoch)).fetchone()
            if not row or row["state"] != "pending" or row["expires"] <= time.time():
                break
            if row["label"].startswith("已"):
                sent = True
                break
            time.sleep(.25)
    if sent is not True:
        with transaction(db):
            if epoch == read(db, "epoch") and db.execute(
                    "UPDATE requests SET state='local' WHERE id=? AND state='pending' AND expires>?",
                    (ident, time.time())).rowcount:
                skipped(db, slot, "发送失败，交回 Codex")
            db.execute("""UPDATE approval_delivery SET label='未发送'
                          WHERE id=? AND label IN ('等待发送','微信限流，等待重试')""", (ident,))
    while True:
        row = db.execute("SELECT state,expires FROM requests WHERE id=?", (ident,)).fetchone()
        alive = os.getppid() == parent
        if (row and row["state"] == "pending" and alive and row["expires"] > time.time()
                and time.monotonic() < deadline and online(db)):
            time.sleep(0.35)
            continue
        with transaction(db):
            row = db.execute("SELECT state,expires FROM requests WHERE id=?", (ident,)).fetchone()
            if not row or row["state"] not in ("yes", "no", "pending"):
                return
            if not alive or epoch != read(db, "epoch"):
                decision = "cancelled"
            elif row["expires"] <= time.time() or time.monotonic() >= deadline:
                decision = "expired"
            else:
                decision = {"yes": "allow", "no": "deny"}.get(row["state"], "local")
            db.execute("UPDATE requests SET state=? WHERE id=?", (decision, ident))
            record(db, field, LABELS[decision])
            if decision in ("allow", "deny"):
                return {"hookSpecificOutput": {"hookEventName": "PermissionRequest",
                                               "decision": {"behavior": decision}}}
            return


def hook():
    # A malformed envelope or a missing environment must never be interpreted
    # as consent. Keep a reason, but do not log event contents or raw errors.
    slot, root = os.environ.get("MOSSLAB_SLOT", ""), os.environ.get("MOSSLAB_PROJECT_ROOT", "")
    db = None
    try:
        raw = sys.stdin.buffer.read(65537)
        db = connect()
        if not re.fullmatch("[0-9a-f]{16,32}", slot) or not os.path.isabs(root):
            with transaction(db):
                record(db, "unbound_hook", "缺少课题标识")
            return
        if len(raw) > 65536:
            reason = "审批数据过大，交回 Codex"
        else:
            try:
                event = json.loads(raw)
            except (ValueError, UnicodeError):
                event = None
            if isinstance(event, dict) and event.get("hook_event_name") == "PermissionRequest":
                result = request(db, event, slot, root, os.getppid())
                if result:
                    print(json.dumps(result))
                return
            reason = "未识别到 PermissionRequest，未转发"
        with transaction(db):
            if db.execute("SELECT 1 FROM projects WHERE slot=? AND root=?", (slot, root)).fetchone():
                skipped(db, slot, reason)
    except Exception:
        # A successful exit with no hook output preserves native approval.
        if db is not None:
            try:
                with transaction(db):
                    if db.execute("SELECT 1 FROM projects WHERE slot=? AND root=?", (slot, root)).fetchone():
                        skipped(db, slot, "审批钩子处理异常，交回 Codex")
            except Exception:
                pass
    finally:
        if db is not None:
            db.close()


if __name__ == "__main__":
    if sys.argv[1:] == ["hook"]:
        hook()
    elif sys.argv[1:] == ["listen"]:
        listen(connect())
