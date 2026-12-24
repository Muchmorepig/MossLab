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
ALPHABET = "23456789ABCDEFGHJKLMNPQRSTUVWXYZ"
ANSWER = re.compile(r"(同意|拒绝) ([" + ALPHABET + r"]{10})")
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
"""
LABELS = {"allow": "已同意一次", "deny": "已拒绝", "expired": "已超时",
          "revoked": "已撤销", "cancelled": "已取消", "local": "交回终端"}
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


def revoke(db, slot=None):
    where, args = (" WHERE slot=?", (slot,)) if slot else ("", ())
    db.execute("DELETE FROM projects" + where, args)
    db.execute(f"UPDATE requests SET state='revoked' WHERE state IN {ACTIVE}"
               + (" AND slot=?" if slot else ""), args)
    if not slot:
        db.execute("DELETE FROM state")
        db.execute("DELETE FROM processed")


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
                    db.execute("DELETE FROM state WHERE key='repair' OR key LIKE 'diag:%'")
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


def diagnostics(db, slot):
    return dict(listener="正在运行" if running() else "未运行，请刷新或修复连接",
                poll=diagnostic(db, "poll", "等待首次轮询"),
                inbound=diagnostic(db, "inbound", "尚未收到消息，请私聊发送待审批"),
                outbound=diagnostic(db, "outbound", "尚无回复"),
                hook=diagnostic(db, "hook:" + slot, "本课题尚未触发审批"))


def status(db, slot):
    with transaction(db):
        expire(db)
        pending, history = [], []
        for row in db.execute("SELECT * FROM requests WHERE slot=? ORDER BY rowid DESC LIMIT 50", (slot,)):
            item = {"id": row["id"], "command": row["command"]}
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
                    history=history[:20])


def describe(row):
    # The user opts into disclosing these two short labels and exact command.
    return (f"{row['id']} · {row['label']} · 会话 {row['session'][:8]}\n"
            f"{row['command']}\n剩余 {max(0, int(row['expires'] - time.time()))} 秒")


def notices(db, ident=None):
    rows = db.execute("""SELECT r.*, p.root FROM requests r JOIN projects p ON p.slot=r.slot
        WHERE r.state='pending' AND r.expires>? AND (? IS NULL OR r.id=?) ORDER BY r.rowid LIMIT 10""",
        (time.time(), ident, ident))
    lines = []
    for row in rows:
        # Server/project identifiers never contain formatting controls or multiline text.
        label = socket.gethostname().split(".")[0][:32] + " / " + Path(row["root"]).name[:40]
        lines.append(describe(dict(row, label=re.sub(r"[^\w. -]", "_", label))))
    if not lines:
        return "MossLab · 暂无待审批请求"
    return ("MossLab · Codex 申请执行命令（可能超出沙箱）\n" + "\n\n".join(lines)
            + "\n仅限本次。请回复「同意 编号」或「拒绝 编号」。超时交回终端。")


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
    expire(db)
    if msg["text"] == "待审批":
        return notices(db)
    match = ANSWER.fullmatch(msg["text"])
    if not match:
        return "MossLab · 发送「待审批」查询。仅接受「同意 编号」或「拒绝 编号」。"
    verb, ident = match.groups()
    changed = db.execute("""UPDATE requests SET state=? WHERE id=? AND epoch=? AND state='pending'
        AND expires>? AND slot IN (SELECT slot FROM projects)""",
        ("yes" if verb == "同意" else "no", ident, epoch, time.time())).rowcount
    if not changed:
        return f"MossLab · {ident} 不存在、已处理或已过期。"
    return f"MossLab · 已收到「{verb} {ident}」。执行结果以 Codex 终端为准。"


def deliver(db, epoch, account, context, text):
    try:
        receipt = wx.send(account, context, text)
        result = "已提交，已取得消息编号" if receipt else "已提交，接口未返回消息编号"
    except wx.IlinkError as exc:
        with transaction(db):
            if epoch == read(db, "epoch"):
                record(db, "outbound", str(exc) or "发送失败")
        return False
    with transaction(db):
        if epoch == read(db, "epoch"):
            record(db, "outbound", result)
    return True


def listen(db):
    epoch = read(db, "epoch")
    if not epoch:
        return
    with (HOME / "listener.lock").open("a") as lock:
        try:
            fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
        except BlockingIOError:
            return
        delay = 1
        while True:
            epoch = read(db, "epoch")
            if not epoch or read(db, "expired"):
                return
            account = read(db, "account")
            try:
                report = {}
                cursor, messages = wx.receive(account, read(db, "cursor", ""), report)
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
                for context, text in replies:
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
                        put(db, "heartbeat", 0)
                time.sleep(delay)
                delay = min(delay * 2, 30)


def eligible(event):
    if (event.get("hook_event_name") != "PermissionRequest" or event.get("tool_name") != "Bash"
            or not all(isinstance(event.get(k), str) and re.fullmatch(r"[\w-]{1,128}", event[k])
                       for k in ("session_id", "turn_id"))):
        return False
    tool = event.get("tool_input")
    if not isinstance(tool, dict) or tool.keys() - {"command", "description"}:
        return False
    command = tool.get("command")
    return (isinstance(command, str) and READ_ONLY.fullmatch(command) is not None
            and not any(k in event for k in ("network_approval_context", "networkApprovalContext",
                                             "permissions", "additional_permissions")))


def request(db, event, slot, root, parent):
    if not os.path.isabs(root) or not re.fullmatch("[0-9a-f]{16,32}", slot):
        return
    with transaction(db):
        bound = db.execute("SELECT root FROM projects WHERE slot=?", (slot,)).fetchone()
        epoch, context = read(db, "epoch"), read(db, "context")
        if not bound or bound[0] != root or not epoch or read(db, "expired"):
            return
        field = "hook:" + slot
        if not eligible(event) or event.get("cwd") != root:
            record(db, field, "命令或目录不在允许范围，交回终端")
            return
        if not context:
            record(db, field, "缺少私聊上下文，请在微信发送待审批")
            start_worker(db)
            return
        if not online(db):
            record(db, field, "微信离线，交回终端")
            start_worker(db)
            return
        expire(db)
        account = read(db, "account")
        ident = "".join(secrets.choice(ALPHABET) for _ in range(10))
        now = int(time.time())
        deadline = time.monotonic() + TTL
        db.execute("INSERT INTO requests VALUES(?,?,?,?,?,?,?,?,'pending')",
                   (ident, epoch, slot, event["session_id"], event["turn_id"],
                    event["tool_input"]["command"], now, now + TTL))
        notice = notices(db, ident)
        record(db, field, "请求已生成，等待微信回复")
    if not deliver(db, epoch, account, context, notice):
        with transaction(db):
            if epoch == read(db, "epoch"):
                record(db, field, "发送失败，交回终端")
            db.execute("UPDATE requests SET state='local' WHERE id=? AND state='pending'", (ident,))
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
    try:
        event = json.loads(sys.stdin.buffer.read(65537))
        if not isinstance(event, dict) or event.get("hook_event_name") != "PermissionRequest":
            return
        result = request(connect(), event, os.environ["MOSSLAB_SLOT"],
                         os.environ["MOSSLAB_PROJECT_ROOT"], os.getppid())
        if result:
            print(json.dumps(result))
    except Exception:
        # A successful exit with no hook output preserves native approval.
        return


if __name__ == "__main__":
    if sys.argv[1:] == ["hook"]:
        hook()
    elif sys.argv[1:] == ["listen"]:
        listen(connect())
