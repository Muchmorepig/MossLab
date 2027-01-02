"""Sent on SSH stdin. Install helpers only on explicit bind, enable or repair."""
import hashlib
import json
import stat
import subprocess
import os
from pathlib import Path
import re
import secrets
import shutil
import sys
import tempfile
import time

BASE = Path.home() / ".local/share/mosslab-mobile"


def install(scripts):
    extra = ("codex_socket.py", "wechat_tasks.py") if "wechat_tasks.py" in scripts else ()
    names = (*extra, "wechat_ilink.py", "approval.py")
    for name in names:
        compile(scripts[name].encode("utf-8"), name, "exec")
    for name in names:
        data = scripts[name].encode("utf-8")
        target = BASE / name
        with tempfile.NamedTemporaryFile(dir=BASE, delete=False) as out:
            out.write(data)
        os.replace(out.name, target)
        if target.read_bytes() != data:
            raise OSError("Unexpected helper version")


def queue_worker(a, db):
    epoch = a.read(db, "epoch")
    return bool(epoch and a.read(db, "queue_worker") == epoch and a.running())


def fast_worker(a, db):
    return queue_worker(a, db) and a.read(db, "fast_worker") == a.read(db, "epoch")


def verify_worker(a, db, slot):
    # The new process acquires listener.lock before it can commit its marker.
    # Verify both the installed status API and the code actually holding the lock.
    until = time.monotonic() + 3
    while time.monotonic() < until:
        if fast_worker(a, db):
            if a.status(db, slot).get("fastDelivery") is True:
                return {"ok": True}
            break
        time.sleep(.08)
    return {"error": "未确认连续审批服务已启动。请刷新状态，若仍未就绪，请点「修复微信连接」。"}


def session_diagnostic(root, slot):
    """Read the project workspace and legacy sockets without attaching clients."""
    unknown = "无法确认本课题会话的微信启动参数。"
    absent = "未检测到本课题运行中的持久会话。"
    try:
        if not os.path.isabs(root) or not re.fullmatch("[0-9a-f]{16,32}", slot):
            return unknown
        canonical = Path(root).resolve(strict=True)
        if not canonical.is_dir():
            return unknown
        key = os.fsencode(canonical) + b"\0" + slot.encode("ascii")
        path = os.pathsep.join(p for p in os.get_exec_path() if os.path.isabs(p))
        tmux = shutil.which("tmux", path=path)
        uid = os.getuid()
        folder = Path(os.environ.get("TMUX_TMPDIR") or "/tmp") / ("tmux-%d" % uid)
        if not tmux or not folder.is_absolute():
            return unknown
        try:
            meta = folder.lstat()
        except FileNotFoundError:
            return absent
        if not stat.S_ISDIR(meta.st_mode) or meta.st_uid != uid or meta.st_mode & 0o007:
            return unknown
    except (OSError, RuntimeError, TypeError, ValueError):
        return unknown

    enabled, disabled, uncertain, configured, plain = [], [], [], [], []
    deadline = time.monotonic() + 1.2
    if "workspace_panes" in globals():
        try:
            for pane in workspace_panes(tmux, workspace_name(str(canonical), slot)):
                lane = pane["lane"]
                if pane["shell"]:
                    label = "主会话" if lane == 0 else "Shell " + str(lane + 1)
                    (configured if pane["wechat"] else plain).append(label)
                else:
                    label = "主会话" if lane == 0 else "Codex " + str(lane + 1)
                    (enabled if pane["wechat"] else disabled).append(label)
        except (OSError, ValueError, KeyError, subprocess.SubprocessError):
            uncertain.append("课题工作空间")
    # Keep reporting the original five sockets until each old job has exited.
    for lane in range(5):
        label = "Codex " + str(lane + 1) if lane else "主会话"
        suffix = b"\0" + str(lane).encode("ascii") if lane else b""
        name = "mosslab-" + hashlib.sha256(key + suffix).hexdigest()[:24]
        sock = folder / name
        try:
            try:
                meta = sock.lstat()
            except FileNotFoundError:
                continue
            left = deadline - time.monotonic()
            if not stat.S_ISSOCK(meta.st_mode) or meta.st_uid != uid or left <= 0:
                uncertain.append(label)
                continue
            # Read exactly one marker from the original server. Attaching a
            # client with new settings cannot change an existing Codex process.
            args = [tmux, "-S", str(sock), "display-message", "-p", "-t", "=" + name + ":",
                    "#{session_name} #{MOSSLAB_WECHAT} #{MOSSLAB_SHELL}"]
            reply = subprocess.run(args, cwd="/", stdin=subprocess.DEVNULL, stdout=subprocess.PIPE,
                                   stderr=subprocess.DEVNULL, timeout=min(left, 0.4), check=True)
            info = reply.stdout.decode("ascii", "replace").split()
            if info[:1] == [name] and info[1:] in (["1","1"], ["0","1"]):
                (configured if info[1] == "1" else plain).append("主会话" if not lane else "会话 " + str(lane+1))
            elif info in ([name, "1"], [name, "1", "0"]):
                enabled.append(label)
            elif info in ([name, "0"], [name, "0", "0"]):
                disabled.append(label)
            else:
                uncertain.append(label)
        except (OSError, ValueError, subprocess.SubprocessError):
            uncertain.append(label)

    notes = []
    if configured:
        notes.append("、".join(configured) + "已配置 Shell 集成。请在绑定目录启动 Codex，并在 /hooks 核对审批钩子。")
    if plain:
        notes.append("、".join(plain) + "未配置 Shell 集成。更改设置后需新建 Shell。")
    if disabled:
        notes.append("、".join(disabled) + "未带微信启动参数。请在当前操作完成后 /exit，再继续该会话。")
    if enabled:
        notes.append("、".join(enabled) + "已带微信启动参数。请在 /hooks 核对是否已信任微信审批钩子。")
    if uncertain:
        notes.append("、".join(uncertain) + "的微信启动参数无法确认。")
    return "".join(notes) or absent


def setup(req):
    action, slot = req["action"], req["slot"]
    if not re.fullmatch("[0-9a-f]{32}", slot):
        raise ValueError
    tmux = bool(shutil.which("tmux"))
    if (action == "enable" or req.get("persistent")) and not tmux:
        return {"error": "未找到 tmux，请检查服务器非交互式 SSH 的 PATH。"}
    os.umask(0o077)
    if not BASE.exists() and action not in ("enable", "begin", "repair"):
        if action == "status":
            return dict(tmux=tmux, bound=False, contact=False, online=False, enabled=False,
                        expired=False, pending=[], history=[])
        return {"status": "expired"} if action == "poll" else {"ok": True}
    if sys.version_info < (3, 8):
        return {"error": "微信审批需要服务器 Python 3.8 或更高版本。"}
    BASE.mkdir(mode=0o700, parents=True, exist_ok=True)
    if BASE.is_symlink() or BASE.stat().st_uid != os.getuid() or BASE.stat().st_mode & 0o077:
        return {"error": "微信审批目录需由当前用户独占，权限应为 0700。"}
    if action in ("enable", "begin", "repair"):
        root = Path(req["root"]).resolve(strict=True)
        if root == BASE.resolve() or root in BASE.resolve().parents:
            return {"error": "请关联独立课题目录。课题不可包含微信审批凭据目录。"}
        install(req["scripts"])
    sys.path.insert(0, str(BASE))
    import approval as a
    import wechat_ilink as wx
    db = a.connect()
    try:
        if action == "repair":
            repaired = a.repair(db)
            return verify_worker(a, db, slot) if repaired.get("ok") else repaired
        if action == "status":
            result = a.status(db, slot)
            # This hook runs in a fresh process for every request. Only an
            # explicit install/repair should change an existing server's code.
            result["workspaceRouting"] = result.get("workspaceRouting") is True
            result["queuedDelivery"] = result.get("queuedDelivery") is True and queue_worker(a, db)
            result["fastDelivery"] = result.get("fastDelivery") is True and fast_worker(a, db)
            if result.get("bound") and not result.get("expired") and result.get("enabled"):
                result.setdefault("diagnostics", {})["session"] = session_diagnostic(req["root"], slot)
            result["tasks"] = a.read(db, "task_target") == slot
            result["notifications"] = result["tasks"] and a.read(db, "task_notifications") == slot
            if result["tasks"] and (BASE / "wechat_tasks.py").is_file():
                import wechat_tasks
                result.setdefault("diagnostics", {})["tasks"] = wechat_tasks.status(db, slot)
            if result["bound"] and not result["online"]:
                a.start_worker(db)
            return dict(result, tmux=tmux)
        if action in ("disable", "unbind"):
            with a.transaction(db):
                a.revoke(db, slot if action == "disable" else None)
        elif action == "enable":
            native = req.get("native") is True
            tasks = req.get("tasks") is True
            if tasks and "wechat_tasks.py" not in req.get("scripts", {}):
                return {"error": "缺少微信任务服务，请升级 MossLab。"}
            if tasks and a.read(db, "task_target") not in (None, slot):
                return {"error": "已有其他课题接收微信任务，请先在原课题关闭「接收微信任务」。"}
            if not a.read(db, "account") or a.read(db, "expired") or not a.read(db, "epoch"):
                return {"error": "请先扫码绑定微信。"}
            # Replacing a script on disk cannot update an imported module in a
            # live listener. Never restart a current one shared by other projects.
            notify = tasks and req.get("notifications") is True
            if a.running() and (not fast_worker(a, db) or
                                (notify and a.read(db, "receipt_worker") != a.read(db, "epoch"))):
                repaired = a.repair(db)
                if not repaired.get("ok"):
                    return repaired
            a.start_worker(db)
            verified = verify_worker(a, db, slot)
            if not verified.get("ok"):
                return verified
            with a.transaction(db):
                if not a.read(db, "account") or a.read(db, "expired") or not a.read(db, "epoch"):
                    return {"error": "请先扫码绑定微信。"}
                if (BASE / "wechat_tasks.py").is_file():
                    import wechat_tasks
                    if notify and a.read(db, "receipt_worker") != a.read(db, "epoch"):
                        return {"error": "请先修复微信连接，以启用任务通知。"}
                    error = wechat_tasks.configure(db, slot, tasks, notify)
                    if error:
                        return error
                if not native and a.read(db, "native:" + slot):
                    a.revoke(db, slot, keep_tasks=True)
                db.execute("INSERT OR REPLACE INTO projects VALUES(?,?)", (slot, str(root)))
                a.put(db, "native:" + slot, native)
        elif action == "begin":
            if a.read(db, "account"):
                return {"error": "该服务器账号已绑定，请先解除原绑定。"}
            qr = wx.begin()
            nonce = secrets.token_hex(24)
            with a.transaction(db):
                if a.read(db, "account"):
                    return {"error": "微信已绑定，请刷新。"}
                a.put(db, "pair", dict(nonce=nonce, slot=slot, qr=qr["qrcode"], expires=time.time()+300))
            return dict(url=qr["url"], nonce=nonce)
        elif action in ("poll", "cancel"):
            with a.transaction(db):
                pair = a.read(db, "pair")
                if not pair or pair["slot"] != slot or pair["nonce"] != req["nonce"]:
                    return {"status": "expired"}
                if action == "cancel" or pair["expires"] <= time.time():
                    a.put(db, "pair", None)
                    return {"status": "expired"}
            options = {"base_url": pair["base_url"]} if "base_url" in pair else {}
            reply = wx.poll(pair["qr"], req.get("verify_code", ""), **options)
            status = reply["status"]
            with a.transaction(db):
                # Compare after the network call too. An old, cancelled or replaced
                # QR must not re-bind an account during an outstanding long poll.
                if pair != a.read(db, "pair") or pair["expires"] <= time.time():
                    return {"status": "expired"}
                if status == "confirmed":
                    a.bind(db, reply["account"])
                elif status == "scaned_but_redirect":
                    a.put(db, "pair", dict(pair, base_url=reply["base_url"]))
                    return {"status": "scaned"}
                elif status in ("expired", "verify_code_blocked", "binded_redirect"):
                    a.put(db, "pair", None)
                    if status == "binded_redirect":
                        return {"error": "该微信已绑定其他机器人，请使用专用 ClawBot。"}
                    if status == "verify_code_blocked":
                        return {"error": "微信验证次数已达上限，请稍后再试。"}
            if status == "confirmed":
                a.start_worker(db)
            return {"status": status}
        else:
            raise ValueError
        return {"ok": True}
    except wx.IlinkError as exc:
        return {"error": str(exc)}
    finally:
        db.close()


if __name__ == "__main__":
    try:
        response = setup(json.load(sys.stdin))
    except Exception:
        response = {"error": "远端配置失败，请检查服务器 Python、SQLite、课题目录和主目录权限。"}
    print(json.dumps(response, ensure_ascii=False))
