"""Stateless Ollama and OpenAI-compatible model requests for the Python entry point."""
import http.client
import ipaddress
import json
import time
from contextlib import closing
from itertools import chain
from urllib.parse import urlsplit


BAD_URL = "请填写有效的模型服务基础地址，地址中不能含账号、密码、查询参数或片段"
BAD_RESPONSE = "模型服务返回格式异常，请检查接口类型和基础地址"
TIMEOUT = "模型服务请求超时，请稍后重试"
BODY_LIMIT = 2 * 1024 * 1024
STREAM_LIMIT = 64 * 1024 * 1024
REPLY_LIMIT = 100_000
TOO_LONG = "模型回答超过 10 万字符，请要求模型缩短回答"
REFLECTED = "服务返回了密钥内容，已拦截。请检查服务地址并更换密钥。"
INCOMPLETE = "模型回答未完整接收，请重试"


class ModelError(Exception):
    def __init__(self, message, status=502):
        super().__init__(message)
        self.status = status


def validate_url(base_url):
    if (not isinstance(base_url, str) or len(base_url) > 2000 or
            any(not 33 <= ord(c) <= 126 or c in "\\?#" for c in base_url)):
        raise ValueError(BAD_URL)
    try:
        url = urlsplit(base_url)
        host, port = url.hostname, url.port
    except ValueError:
        raise ValueError(BAD_URL) from None
    if (url.scheme not in ("http", "https") or not host or port == 0 or
            "@" in url.netloc or "%" in url.netloc):
        raise ValueError(BAD_URL)
    if url.scheme == "http" and host != "localhost":
        try:
            local = ipaddress.ip_address(host).is_loopback
        except ValueError:
            local = False
        if not local:
            raise ValueError("远程模型服务需要 HTTPS，也可通过 SSH 隧道连接本机端口")


def payload(obj, field, stream=False):
    model = field(obj, "model", 256)
    if not model.isprintable():
        raise ValueError("模型名称含有无效字符")
    items = obj.get("messages")
    if not isinstance(items, list) or not 1 <= len(items) <= 32:
        raise ValueError("请提供 1 至 32 条消息")
    messages, total = [], 0
    for item in items:
        if (not isinstance(item, dict) or item.get("role") not in ("user", "assistant", "system")
                or not isinstance(item.get("content"), str) or not item["content"].strip()):
            raise ValueError("消息角色无效或内容为空")
        total += len(item["content"])
        if total > 120000:
            raise ValueError("对话内容超过 12 万字符，请减少附带的资料")
        messages.append({"role": item["role"], "content": item["content"]})
    body = {"model": model, "messages": messages, "stream": stream}
    # Only the fixed, local agenda endpoint opts into Ollama JSON mode.
    if (not stream and obj.get("agenda_json") is True and obj.get("provider") == "ollama"
            and obj.get("base_url") == "http://127.0.0.1:11434"):
        body["format"] = "json"
    return json.dumps(body).encode()


def check_status(status):
    # Do not echo provider diagnostics, which may contain prompts or credentials.
    if 200 <= status < 300:
        return
    if 300 <= status < 400:
        raise ModelError("模型服务要求重定向，请直接填写最终的基础地址")
    if status in (401, 403):
        raise ModelError("模型服务拒绝访问，请检查 API 密钥和模型权限", status)
    if status == 404:
        raise ModelError("接口或模型不存在，请检查基础地址和模型名称")
    if status in (408, 504):
        raise ModelError(TIMEOUT, 504)
    if status == 429:
        raise ModelError("模型服务请求过多或额度不足，请稍后重试", 429)
    if 400 <= status < 500:
        raise ModelError("模型服务未接受请求，请检查模型名称和上下文长度")
    raise ModelError("模型服务暂时不可用，请稍后重试")


def extract(data, ollama, listing):
    try:
        if listing:
            items = data["models" if ollama else "data"]
            if not isinstance(items, list):
                raise ModelError(BAD_RESPONSE)
            models = []
            for item in items:
                if not isinstance(item, dict):
                    continue
                name = item.get("name" if ollama else "id")
                if not isinstance(name, str) or not name.strip() or not name.isprintable() or len(name) > 256:
                    continue
                if ollama and (item.get("remote_host") or item.get("remote_model") or name.endswith(":cloud")):
                    continue
                models.append(name)
            return {"models": models}
        msg = data["message"] if ollama else data["choices"][0]["message"]
        reply = msg["content"]
        if not isinstance(reply, str) or not reply.strip():
            raise ModelError(BAD_RESPONSE)
        if len(reply.strip()) > REPLY_LIMIT:
            raise ModelError(TOO_LONG)
        return {"reply": reply.strip()}
    except (KeyError, TypeError, IndexError):
        raise ModelError(BAD_RESPONSE) from None


def _chunks(response, sock, deadline, limit):
    # read1 returns available bytes without waiting for a full buffer. Keep
    # the deadline absolute even when a provider sends occasional heartbeats.
    remaining = limit
    while not response.isclosed():
        left = deadline - time.monotonic()
        if left <= 0:
            raise ModelError(TIMEOUT, 504)
        sock.settimeout(left)
        chunk = response.read1(min(65536, remaining + 1))
        if not chunk:
            break
        remaining -= len(chunk)
        if remaining < 0:
            raise ModelError(f"模型服务响应超过 {limit // 1024**2} MiB，请缩短回答")
        yield chunk
    if response.length:
        raise ModelError(INCOMPLETE)


def _lines(chunks):
    # Split before decoding so that network reads may end inside a UTF-8 character.
    line = bytearray()
    for chunk in chunks:
        for i, part in enumerate(chunk.split(b"\n")):
            if i:
                yield bytes(line)
                line.clear()
            line.extend(part)
            if len(line) > BODY_LIMIT:
                raise ModelError(BAD_RESPONSE)
    if line:
        yield bytes(line)


def _events(lines, ollama, ndjson):
    first = next((line for line in lines if line.strip()), b"")
    if first.startswith(b"\xef\xbb\xbf"):
        first = first[3:]
    # Several compatible providers ignore stream=true. Use that same response
    # (including pretty-printed JSON), never issue a second, billable request.
    if first.lstrip().startswith(b"{") and not ndjson:
        try:
            obj = json.loads(first)
        except json.JSONDecodeError:
            obj = None
        if not (ollama and isinstance(obj, dict) and "done" in obj):
            raw = bytearray(first)
            for line in lines:
                raw.extend(b"\n" + line)
                if len(raw) > BODY_LIMIT:
                    raise ModelError(BAD_RESPONSE)
            yield json.loads(raw), True
            return

    pending = bytearray()
    for line in chain([first], lines):
        line = line.strip()
        if ollama:
            if not line:
                continue
            item = json.loads(line)
            yield item, False
            if item.get("done") is True:
                return
        elif line.startswith((b":", b"id:", b"retry:")):
            continue
        elif line.startswith(b"event:"):
            if line[6:].strip() == b"error":
                raise ModelError(INCOMPLETE)
        elif line.startswith(b"data:"):
            data = line[5:].strip()
            if not pending:
                if data == b"[DONE]":
                    return
                # Accept single-line events without a blank separator too.
                try:
                    item = json.loads(data)
                except json.JSONDecodeError:
                    pass
                else:
                    yield item, False
                    continue
            pending.extend(data + b"\n")
            if len(pending) > BODY_LIMIT:
                raise ModelError(BAD_RESPONSE)
        elif line:
            raise ModelError(BAD_RESPONSE)
        elif pending:
            yield json.loads(pending), False
            pending.clear()
    raise ModelError(INCOMPLETE)


def _stream(events, ollama, key, emit):
    size, has_text, tail = 0, False, ""
    for item, single in events:
        if not isinstance(item, dict) or item.get("error") is not None:
            raise ModelError(BAD_RESPONSE)
        if ollama:
            if single and "done" in item and item["done"] is not True:
                raise ModelError(INCOMPLETE)
            reason = item.get("done_reason")
            message = item.get("message")
            terminal = item.get("done") is True
        else:
            choices = item.get("choices")
            if choices == [] and not single:  # optional final usage event
                continue
            if not isinstance(choices, list) or not choices or not isinstance(choices[0], dict):
                raise ModelError(BAD_RESPONSE)
            reason = choices[0].get("finish_reason")
            message = choices[0].get("message" if single else "delta")
            terminal = reason == "stop"
        if reason not in (None, "stop"):
            raise ModelError(INCOMPLETE)
        if terminal and message is None and not single:
            continue
        if not isinstance(message, dict):
            raise ModelError(BAD_RESPONSE)
        text = message.get("content")
        if text is None and not single:
            continue  # role, usage or reasoning metadata
        if not isinstance(text, str):
            raise ModelError(BAD_RESPONSE)
        size += len(text)
        if size > REPLY_LIMIT:
            raise ModelError(TOO_LONG)
        has_text |= bool(text.strip())
        # Never publish a prefix that could still become a reflected API key.
        text = tail + text
        tail = ""
        if key:
            if key in text:
                raise ModelError(REFLECTED)
            start = text.find(key[0], max(0, len(text) - len(key) + 1))
            while start >= 0 and not key.startswith(text[start:]):
                start = text.find(key[0], start + 1)
            if start >= 0:
                text, tail = text[:start], text[start:]
        if text:
            emit(text)
    if not has_text:
        raise ModelError(BAD_RESPONSE)
    if tail:
        emit(tail)


def handle(path, obj, field, open_stream=None):
    if obj.get("provider") not in ("ollama", "openai"):
        raise ValueError("请选择支持的模型服务类型")
    ollama = obj["provider"] == "ollama"
    listing = path == "/api/chat/models"
    stream = not listing and open_stream is not None
    base = field(obj, "base_url", 2000)
    validate_url(base)
    url = urlsplit(base)
    key = field(obj, "api_key", 4096, True)
    headers = {"Accept": "application/json", "Accept-Encoding": "identity"}
    if stream:
        headers["Accept"] = ("application/x-ndjson" if ollama else "text/event-stream") + ", application/json"
    if key:
        if not all(33 <= ord(c) <= 126 for c in key):
            raise ValueError("API 密钥格式无效")
        headers["Authorization"] = "Bearer " + key
    if listing:
        suffix = "/api/tags" if ollama else "/models"
        body = None
    else:
        suffix = "/api/chat" if ollama else "/chat/completions"
        headers["Content-Type"] = "application/json"
        body = payload(obj, field, stream)
    # Direct connections avoid implicit environment proxies and redirects.
    connection = http.client.HTTPSConnection if url.scheme == "https" else http.client.HTTPConnection
    deadline = time.monotonic() + (15 if listing else 240)
    try:
        with closing(connection(url.hostname, url.port, timeout=10)) as conn:
            conn.connect()
            sock = conn.sock
            sock.settimeout(max(0.01, deadline - time.monotonic()))
            conn.request("GET" if listing else "POST", url.path.rstrip("/") + suffix, body, headers)
            with conn.getresponse() as response:
                check_status(response.status)
                chunks = _chunks(response, sock, deadline, STREAM_LIMIT if stream else BODY_LIMIT)
                if stream:
                    ndjson = ollama and "ndjson" in response.headers.get_content_type()
                    return _stream(_events(_lines(chunks), ollama, ndjson), ollama, key, open_stream())
                result = extract(json.loads(b"".join(chunks)), ollama, listing)
                texts = result["models"] if listing else [result["reply"]]
                if key and any(key in text for text in texts):
                    raise ModelError(REFLECTED)
                return result
    except TimeoutError:
        raise ModelError(TIMEOUT, 504) from None
    except (OSError, http.client.HTTPException):
        raise ModelError("无法连接模型服务，请检查地址、网络和服务是否已启动") from None
    except (ValueError, RecursionError):
        raise ModelError(BAD_RESPONSE) from None
