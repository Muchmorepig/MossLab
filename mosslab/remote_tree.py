"""List a single project directory through a configured OpenSSH connection."""
import base64
import json
import os
import re
import subprocess
from pathlib import Path

SOURCE = Path(__file__).with_name("list_directory.py").read_bytes()
SSH_OPTIONS = ["-T", "-oBatchMode=yes", "-oStrictHostKeyChecking=yes",
               "-oClearAllForwardings=yes", "-oForwardAgent=no", "-oConnectTimeout=8"]
SCHEMA = """CREATE TABLE IF NOT EXISTS project_directory(
 project INTEGER PRIMARY KEY REFERENCES project(id), host TEXT NOT NULL, root TEXT NOT NULL)"""
PROJECTS = """SELECT p.id,p.name,d.host,d.root FROM project p
 LEFT JOIN project_directory d ON d.project=p.id ORDER BY p.id"""


def location(host, root):
    if not re.fullmatch(r"(?:[a-zA-Z0-9_][a-zA-Z0-9_.-]*@)?[a-zA-Z0-9_][a-zA-Z0-9_.-]*", host):
        raise ValueError("请填写 SSH 别名或 用户名@主机")
    if not root.startswith("/") or "\x00" in root:
        raise ValueError("请填写服务器上的绝对目录")


def page(host, root, parts, offset):
    if not isinstance(parts, list) or len(parts) > 256 or not all(
            isinstance(k, str) and len(k) <= 400 for k in parts):
        raise ValueError("目录层级或名称无效")
    if type(offset) is not int or not 0 <= offset <= 2**31-1:
        raise ValueError("无效的分页位置")
    payload = json.dumps(dict(root=root, parts=parts, offset=offset)).encode()
    script = SOURCE + b"\nrun('" + base64.b64encode(payload) + b"')\n"
    try:
        ssh = "ssh"
        if os.name == "nt" and "SystemRoot" in os.environ:
            system_ssh = Path(os.environ["SystemRoot"]) / "System32/OpenSSH/ssh.exe"
            if system_ssh.is_file():
                ssh = str(system_ssh)
        config = ["-F", os.environ["MOSSLAB_SSH_CONFIG"]] if "MOSSLAB_SSH_CONFIG" in os.environ else []
        result = subprocess.run([ssh, *config, *SSH_OPTIONS, host, "python3 -I -"],
                                creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0),
                                input=script, stdout=subprocess.PIPE,
                                stderr=subprocess.DEVNULL, timeout=35)
    except FileNotFoundError:
        raise ValueError("本机需要安装 OpenSSH 客户端") from None
    except subprocess.TimeoutExpired:
        raise ValueError("连接超时，请检查服务器并重试") from None
    if result.returncode:
        raise ValueError("SSH 读取失败，请检查主机、密钥登录与远端 python3")
    try:
        response = json.loads(result.stdout)
    except (UnicodeError, ValueError):
        raise ValueError("服务器返回了无效的目录数据") from None
    if "error" in response:
        raise ValueError(response["error"])
    return response
