"""List a single project directory through a configured OpenSSH connection."""
import base64
import json
import os
import re
import subprocess
from pathlib import Path

SOURCE = Path(__file__).with_name("list_directory.py").read_bytes()
SSH_ERRORS = [line.split("\t")[:2] for line in
              Path(__file__).with_name("ssh_errors.tsv").read_text(encoding="utf-8").splitlines()]
SSH_OPTIONS = ["-T", "-oBatchMode=yes", "-oStrictHostKeyChecking=yes",
               "-oClearAllForwardings=yes", "-oForwardAgent=no", "-oForwardX11=no", "-oConnectTimeout=8"]
SCHEMA = """CREATE TABLE IF NOT EXISTS project_directory(
 project INTEGER PRIMARY KEY REFERENCES project(id), host TEXT NOT NULL, root TEXT NOT NULL)"""
PROJECTS = """SELECT p.id,p.name,d.host,d.root FROM project p
 LEFT JOIN project_directory d ON d.project=p.id ORDER BY p.id"""


def location(host, root):
    if not re.fullmatch(r"(?:[a-zA-Z0-9_][a-zA-Z0-9_.-]*@)?[a-zA-Z0-9_][a-zA-Z0-9_.-]*", host):
        raise ValueError("请填写 SSH 别名或 用户名@主机")
    if not root.startswith("/") or "\x00" in root:
        raise ValueError("请填写服务器上的绝对目录")


def ssh_failure(code, stderr):
    # Return fixed descriptions only, never OpenSSH output or the remote banner.
    text = stderr[:16384].decode("utf-8", errors="replace").lower()
    for patterns, message in SSH_ERRORS:
        if any(pattern in text for pattern in patterns.split("|")):
            return message
    if code in (126, 127):
        return "远端无法启动 python3，请检查非交互 SSH 环境中的 PATH 和执行权限。"
    if code == 255 or code < 0:
        return "SSH 连接失败。请在本机终端用同一主机名测试非交互登录。"
    return "远端目录检查异常退出，请检查非交互 SSH 环境和 python3（需 3.7 或以上）。"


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
                                stderr=subprocess.PIPE, timeout=35)
    except FileNotFoundError:
        raise ValueError("本机需要安装 OpenSSH 客户端") from None
    except subprocess.TimeoutExpired:
        raise ValueError("连接或读取目录超时。请检查内网或 VPN、SSH 端口和服务器负载。") from None
    if result.returncode:
        raise ValueError(ssh_failure(result.returncode, result.stderr))
    try:
        response = json.loads(result.stdout)
    except (UnicodeError, ValueError):
        raise ValueError("服务器返回的目录数据格式异常。请检查非交互 SSH 登录时是否输出了额外文字。") from None
    if isinstance(response, dict):
        if isinstance(response.get("entries"), list):
            return response
        error = response.get("error")
        if error == "python_version":
            raise ValueError("服务器上的 python3 版本过低，请使用 Python 3.7 或以上版本。")
        if error in ("没有读取该目录的权限", "目录不存在、已移动或是符号链接"):
            raise ValueError(error)
    raise ValueError("无法读取指定目录，请检查路径")
