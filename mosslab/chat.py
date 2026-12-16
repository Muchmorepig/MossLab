"""Stateless Ollama and OpenAI-compatible model requests for the Python entry point."""
import http.client
import ipaddress
import json
import time
from contextlib import closing
from urllib.parse import urlsplit


BAD_URL = "请填写有效的模型服务基础地址，地址中不能含账号、密码、查询参数或片段"
BAD_RESPONSE = "模型服务返回格式异常，请检查接口类型和基础地址"
TIMEOUT = "模型服务请求超时，请稍后重试"
BODY_LIMIT = 2 * 1024 * 1024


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


def payload(obj, field):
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
    return json.dumps({"model": model, "messages": messages, "stream": False}).encode()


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
                if ollama and (item.get("remote_host") or name.endswith(":cloud")):
                    continue
                models.append(name)
            return {"models": models}
        msg = data["message"] if ollama else data["choices"][0]["message"]
        reply = msg["content"]
        if not isinstance(reply, str) or not reply.strip():
            raise ModelError(BAD_RESPONSE)
        if len(reply.strip()) > 100000:
            raise ModelError("模型回答超过 10 万字符，请要求模型缩短回答")
        return {"reply": reply.strip()}
    except (KeyError, TypeError, IndexError):
        raise ModelError(BAD_RESPONSE) from None


def handle(path, obj, field):
    if obj.get("provider") not in ("ollama", "openai"):
        raise ValueError("请选择支持的模型服务类型")
    ollama = obj["provider"] == "ollama"
    listing = path == "/api/chat/models"
    base = field(obj, "base_url", 2000)
    validate_url(base)
    url = urlsplit(base)
    key = field(obj, "api_key", 4096, True)
    headers = {"Accept": "application/json", "Accept-Encoding": "identity"}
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
        body = payload(obj, field)
    # Direct connections avoid implicit environment proxies and redirects.
    connection = http.client.HTTPSConnection if url.scheme == "https" else http.client.HTTPConnection
    deadline = time.monotonic() + (15 if listing else 240)
    try:
        with closing(connection(url.hostname, url.port, timeout=10)) as conn:
            conn.connect()
            conn.sock.settimeout(max(0.01, deadline - time.monotonic()))
            conn.request("GET" if listing else "POST", url.path.rstrip("/") + suffix, body, headers)
            with conn.getresponse() as response:
                check_status(response.status)
                raw = bytearray()
                while True:
                    if time.monotonic() > deadline:
                        raise ModelError(TIMEOUT, 504)
                    chunk = response.read1(min(65536, BODY_LIMIT + 1 - len(raw)))
                    if not chunk:
                        break
                    raw.extend(chunk)
                    if len(raw) > BODY_LIMIT:
                        raise ModelError("模型服务响应超过 2 MiB，请缩短回答")
        return extract(json.loads(raw), ollama, listing)
    except TimeoutError:
        raise ModelError(TIMEOUT, 504) from None
    except (OSError, http.client.HTTPException):
        raise ModelError("无法连接模型服务，请检查地址、网络和服务是否已启动") from None
    except (ValueError, RecursionError):
        raise ModelError(BAD_RESPONSE) from None
