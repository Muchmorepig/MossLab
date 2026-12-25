"""Self-binding, owner-only text transport for a dedicated WeChat ClawBot.

https://github.com/Tencent/openclaw-weixin/blob/main/docs/protocol_zh_CN.md
The caller owns all state, including the current login host, cursor and context.
Never log a URL, account, request, response or exception from the HTTP client.
"""
import base64
import http.client
import json
import re
import secrets
import socket
import ssl
import time
from urllib.parse import urlencode


_BASE = "https://ilinkai.weixin.qq.com"
_VERSION = (3, 0, 0)  # iLink channel protocol, not the MossLab version
_LIMIT = 2 * 1024 * 1024


class IlinkError(RuntimeError):
    """A sanitized error suitable for the local UI."""


class IlinkExpired(IlinkError):
    """Stop polling this login until the operator reconnects it."""


class IlinkUnconfirmed(IlinkError):
    """Do not blindly resend. The owner can explicitly retrieve a live request."""
    query_recoverable = True


class IlinkRateLimit(IlinkUnconfirmed):
    """An explicit refusal, unlike a timeout after possible delivery."""
    rate_limited = True


def _opaque(value, limit=8192):
    return (isinstance(value, str) and 0 < len(value) <= limit
            and value.isascii() and value.isprintable() and " " not in value)


def _origin(value):
    # Only a bare HTTPS origin on a Tencent iLink node. Validate on every use,
    # including when restoring a previously paired account.
    if not isinstance(value, str) or not re.fullmatch(
            r"https://ilinkai(?:[0-9]{1,3}|-[a-z0-9]{1,16})?\.weixin\.qq\.com/?", value):
        raise IlinkError("微信服务地址不受信任")
    return value.rstrip("/")


def _account(value):
    if (not isinstance(value, dict) or not _opaque(value.get("token"))
            or not _opaque(value.get("bot_id"), 256)
            or not _opaque(value.get("user_id"), 256)
            or not value["user_id"].endswith("@im.wechat")
            or not value["bot_id"].endswith("@im.bot")):
        raise IlinkError("微信绑定信息不完整，请重新扫码")
    return {"token": value["token"], "bot_id": value["bot_id"],
            "user_id": value["user_id"], "base_url": _origin(value.get("base_url"))}


def _unique_fields(pairs):
    obj = dict(pairs)
    if len(pairs) != len(obj):
        raise ValueError
    return obj


def _request(base_url, endpoint, payload=None, token=None, long_poll=False):
    host = _origin(base_url)[len("https://"):]
    major, minor, patch = _VERSION
    headers = {"iLink-App-Id": "bot",
               "iLink-App-ClientVersion": str(major << 16 | minor << 8 | patch)}
    body = None
    if payload is not None:
        uin = str(secrets.randbits(32)).encode("ascii")
        headers.update({"Content-Type": "application/json",
                        "AuthorizationType": "ilink_bot_token",
                        "X-WECHAT-UIN": base64.b64encode(uin).decode("ascii")})
        if token is not None:
            headers["Authorization"] = "Bearer " + token
            payload["base_info"] = {"channel_version": ".".join(map(str, _VERSION)),
                                    "bot_agent": "MossLab/0.2.0"}
        body = json.dumps(payload, separators=(",", ":")).encode("utf-8")

    # A direct connection never follows a Location header or reads a proxy
    # from the environment. Never retry here: a timeout can follow delivery.
    try:
        tls = ssl.SSLContext(ssl.PROTOCOL_TLS_CLIENT)
        tls.minimum_version = ssl.TLSVersion.TLSv1_2
        tls.load_default_certs()
        conn = http.client.HTTPSConnection(host, timeout=35 if long_poll else 15, context=tls)
        try:
            conn.request("GET" if body is None else "POST", "/ilink/bot/" + endpoint,
                         body=body, headers=headers)
            try:
                response = conn.getresponse()
            except socket.timeout:
                if long_poll:
                    return None
                raise
            with response:
                if response.status == 429:
                    raise IlinkRateLimit("微信服务限制发送频率（HTTP 429）")
                if response.status != 200:
                    raise IlinkError("微信服务请求失败（HTTP %d）" % response.status)
                raw = response.read(_LIMIT + 1)
        finally:
            conn.close()
    except (socket.timeout, TimeoutError):
        raise IlinkUnconfirmed("微信服务请求超时") from None
    except (OSError, http.client.HTTPException, ValueError):
        raise IlinkError("无法安全连接微信服务") from None

    try:
        if len(raw) > _LIMIT:
            raise ValueError
        result = json.loads(raw.decode("utf-8"), object_pairs_hook=_unique_fields)
        if not isinstance(result, dict):
            raise ValueError
    except (ValueError, RecursionError):
        raise IlinkError("微信服务返回了无效数据") from None
    codes = (result.get("ret", 0), result.get("errcode", 0))
    if -14 in codes:
        raise IlinkExpired("微信登录已失效，请重新扫码")
    if any(type(code) is not int or code != 0 for code in codes):
        # Do not classify generic business failures by a guessed numeric code.
        if endpoint == "sendmessage" and result.get("errmsg") in ("rate limited", "rate limit exceeded"):
            raise IlinkRateLimit("微信服务限制发送频率")
        code = next((c for c in codes if type(c) is int and c and abs(c) < 100000), None)
        suffix = f"（{code}）" if code is not None else ""
        # -2 can have several causes. It is not evidence of rate limiting.
        error = IlinkUnconfirmed if endpoint == "sendmessage" and code == -2 else IlinkError
        raise error("微信服务拒绝了请求" + suffix)
    return result


def begin():
    """Request a new owner binding without reading any other client's tokens."""
    data = _request(_BASE, "get_bot_qrcode?bot_type=3", {"local_token_list": []})
    code, url = data.get("qrcode"), data.get("qrcode_img_content")
    if (not _opaque(code, 512) or not _opaque(url, 2048) or not re.fullmatch(
            r"https://(?:liteapp\.)?weixin\.qq\.com/(?:q|x)/[a-zA-Z0-9_-]+(?:\?[a-zA-Z0-9_~.=&%+/-]+)?", url)):
        raise IlinkError("微信返回了无效的绑定二维码")
    return {"qrcode": code, "url": url}


def poll(qrcode, verify_code="", base_url=_BASE):
    """Poll once. Only scaned_but_redirect changes the next poll's base_url."""
    if not _opaque(qrcode, 512):
        raise IlinkError("微信绑定二维码无效")
    params = {"qrcode": qrcode}
    if verify_code != "":
        if not isinstance(verify_code, str) or not re.fullmatch(r"[0-9]{1,12}", verify_code):
            raise IlinkError("微信验证码应为数字")
        params["verify_code"] = verify_code
    data = _request(base_url, "get_qrcode_status?" + urlencode(params), long_poll=True)
    if data is None:
        return {"status": "wait"}
    status = data.get("status")
    if status == "confirmed":
        account = _account({"bot_id": data.get("ilink_bot_id"), "user_id": data.get("ilink_user_id"),
                            "token": data.get("bot_token"), "base_url": data.get("baseurl", base_url)})
        return {"status": status, "account": account}
    if status == "scaned_but_redirect":
        host = data.get("redirect_host")
        if not _opaque(host, 128):
            raise IlinkError("微信未返回有效的登录节点")
        return {"status": status, "base_url": _origin("https://" + host)}
    if isinstance(status, str) and "need_verifycode" in status:
        return {"status": "need_verifycode"}
    if status in ("wait", "scaned", "expired", "verify_code_blocked", "binded_redirect"):
        return {"status": status}
    raise IlinkError("微信返回了未知的登录状态")


def _message_id(value, *, prefix=False):
    """Normalize a nonzero uint64 without rounding or accepting booleans."""
    if type(value) is int:
        return str(value) if 0 < value < 2**64 else None
    if not isinstance(value, str):
        return None
    if prefix and value.startswith("v1:"):
        value = value[3:]
    if re.fullmatch(r"[1-9][0-9]{0,19}", value) and int(value) < 2**64:
        return value
    return None


# Ordinary private messages may carry empty arrays for buttons and mentions.
_EMPTY_LISTS = {"button_item_list", "at_bot_username_list"}
_TEXT_FIELDS = _EMPTY_LISTS | {"type", "text_item", "is_completed", "msg_id",
                               "create_time_ms", "update_time_ms"}


def _quoted_message_id(ref):
    # Some WeChat clients return only svr_id, others a type=0 ID-only item.
    # Never derive an approval from a title, quoted text or partial selection.
    if (not isinstance(ref, dict) or ref.keys() - {"svr_id", "message_item", "title"}
            or not isinstance(ref.get("title", ""), str)):
        return None
    item = ref.get("message_item", {})
    if (not isinstance(item, dict) or item.keys() - _TEXT_FIELDS
            or type(item.get("type", 0)) is not int or item.get("type", 0) not in (0, 1)
            or item.get("is_completed", True) is not True
            or any(item.get(key, []) != [] for key in _EMPTY_LISTS)):
        return None
    if "text_item" in item:
        body = item["text_item"]
        if not isinstance(body, dict) or body.keys() != {"text"} or not isinstance(body["text"], str):
            return None
    ids = {_message_id(source[key], prefix=True)
           for source, key in ((ref, "svr_id"), (item, "msg_id")) if key in source}
    return ids.pop() if len(ids) == 1 else None


def _message(account, msg, report=None):
    # Report only fixed labels, never sender IDs, context or message contents.
    def reject(reason):
        if report is not None:
            report["inbound"] = "已忽略，" + reason

    if not isinstance(msg, dict) or msg.get("from_user_id") != account["user_id"]:
        return reject("发信人与绑定人不符")
    if msg.get("to_user_id") != account["bot_id"] or msg.get("group_id", "") != "":
        return reject("非当前机器人私聊")
    if (type(msg.get("message_type")) is not int or msg["message_type"] != 1
            or type(msg.get("message_state")) is not int or msg["message_state"] != 2
            or msg.get("delete_time_ms", 0) != 0 or "ref_msg" in msg):
        return reject("非完整的本人消息")
    if not _opaque(msg.get("context_token")):
        return reject("缺少有效会话信息")
    items = msg.get("item_list")
    if not isinstance(items, list) or len(items) != 1 or not isinstance(items[0], dict):
        return reject("请单独发送一条纯文字")
    item = items[0]
    if (type(item.get("type")) is not int or item["type"] != 1
            or item.get("is_completed", True) is not True
            or any(item.get(key, []) != [] for key in _EMPTY_LISTS)
            or item.keys() - _TEXT_FIELDS - {"ref_msg"}):
        return reject("非单条纯文字或含按钮等附加内容")
    mid = _message_id(msg.get("message_id"))
    if "message_id" not in msg and isinstance(item.get("msg_id"), str):
        mid = _message_id(item["msg_id"], prefix=True)
    if not mid:
        return reject("消息编号无效")
    body = item.get("text_item")
    if not isinstance(body, dict) or body.keys() != {"text"}:
        return reject("文字格式不符")
    text = body["text"]
    if not isinstance(text, str) or not 0 < len(text) <= 4096 or not text.isprintable() or not text.strip():
        return reject("请发送单行纯文字")
    result = {"sender": account["user_id"], "text": text, "id": mid, "context": msg["context_token"]}
    if "ref_msg" in item:
        if text not in ("1", "2", "同意", "拒绝"):
            return reject("引用审批请单独回复 1、2、同意或拒绝")
        quote = _quoted_message_id(item["ref_msg"])
        if not quote or quote == mid:
            return reject("无法识别引用的消息编号")
        result["quote"] = quote
    elif text.startswith("任务") or text == "取消排队":
        stamp = msg.get("create_time_ms") or item.get("create_time_ms")
        if type(stamp) in (int, str) and re.fullmatch(r"[0-9]{13}", str(stamp)):
            result["sent_ms"] = int(stamp)
    return result


def receive(account, cursor, report=None):
    """Long-poll once. Preserve the previous cursor on idle timeouts."""
    account = _account(account)
    if cursor != "" and not _opaque(cursor, 65536):
        raise IlinkError("微信消息游标无效")
    data = _request(account["base_url"], "getupdates", {"get_updates_buf": cursor},
                    account["token"], long_poll=True)
    if data is None:
        if report is not None:
            report["timeout"] = True
            report["poll"] = "长轮询超时，等待重试"
        return cursor, []
    messages = data.get("msgs", [])
    next_cursor = data.get("get_updates_buf", "")
    if not isinstance(messages, list) or (next_cursor != "" and not _opaque(next_cursor, 65536)):
        raise IlinkError("微信消息响应无效")
    valid = []
    for msg in messages:
        parsed = _message(account, msg, report)
        if parsed:
            valid.append(parsed)
    if report is not None and messages:
        report["poll"] = f"收到 {len(messages)} 条，符合格式 {len(valid)} 条"
    return next_cursor or cursor, valid


def send(account, context, text):
    """Reply only to the confirmed owner, using their current conversation."""
    account = _account(account)
    if not _opaque(context):
        raise IlinkError("请先在微信中给机器人发送一条文字消息")
    if not isinstance(text, str) or not 0 < len(text) <= 4096 or not text.strip():
        raise IlinkError("微信消息内容无效或过长")
    msg = {"from_user_id": "", "to_user_id": account["user_id"],
           "client_id": f"mosslab:{int(time.time() * 1000)}-{secrets.token_hex(4)}",
           "message_type": 2, "message_state": 2, "context_token": context,
           "item_list": [{"type": 1, "text_item": {"text": text}}]}
    response = _request(account["base_url"], "sendmessage", {"msg": msg}, account["token"])
    # The receipt only establishes server acceptance, never handset delivery.
    return _message_id(response.get("message_id"), prefix=True)
