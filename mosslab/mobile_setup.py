"""Sent on SSH stdin. Install helpers only on explicit bind, enable or repair."""
import json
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
    for name in (*extra, "wechat_ilink.py", "approval.py"):
        data = scripts[name].encode("utf-8")
        compile(data, name, "exec")
        with tempfile.NamedTemporaryFile(dir=BASE, delete=False) as out:
            out.write(data)
        os.replace(out.name, BASE / name)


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
            return a.repair(db)
        if action == "status":
            result = a.status(db, slot)
            result["tasks"] = a.read(db, "task_target") == slot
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
            # An old running listener cannot safely format the expanded messages.
            # It may be shared by other projects, so drain it only when necessary.
            if a.running() and a.read(db, "quick_worker") != a.read(db, "epoch"):
                repaired = a.repair(db)
                if not repaired.get("ok"):
                    return repaired
            with a.transaction(db):
                if not a.read(db, "account") or a.read(db, "expired") or not a.read(db, "epoch"):
                    return {"error": "请先扫码绑定微信。"}
                if (BASE / "wechat_tasks.py").is_file():
                    import wechat_tasks
                    error = wechat_tasks.configure(db, slot, tasks)
                    if error:
                        return error
                if not native and a.read(db, "native:" + slot):
                    a.revoke(db, slot, keep_tasks=True)
                db.execute("INSERT OR REPLACE INTO projects VALUES(?,?)", (slot, str(root)))
                a.put(db, "native:" + slot, native)
            a.start_worker(db)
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
