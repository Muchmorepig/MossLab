"""Executed on the Linux research server via SSH and Python's standard input."""
import base64
import json
import os
import stat
import sys
from contextlib import ExitStack


def listing(request):
    root = request["root"]
    if not root.startswith("/") or "\0" in root:
        raise ValueError("请填写服务器上的绝对目录")
    flags = os.O_RDONLY | os.O_DIRECTORY
    with ExitStack() as stack:
        fd = os.open(root, flags)
        stack.callback(os.close, fd)
        for token in request["parts"]:
            name = base64.b64decode(token, validate=True)
            if not name or name.startswith(b".") or b"/" in name or b"\0" in name:
                raise ValueError("无效的目录名")
            fd = os.open(name, flags | os.O_NOFOLLOW, dir_fd=fd)
            stack.callback(os.close, fd)
        with os.scandir(fd) as directory:
            entries = []
            for item in directory:
                # Filter at every level before sorting and computing page offsets.
                if item.name.startswith("."):
                    continue
                kind = "link" if item.is_symlink() else (
                    "dir" if item.is_dir(follow_symlinks=False) else (
                    "file" if item.is_file(follow_symlinks=False) else "special"))
                entries.append((kind, os.fsencode(item.name)))
        entries.sort(key=lambda item: (item[0] != "dir", item[1].lower(), item[1]))
        start = request["offset"]
        page = []
        # Only stat the requested page, inside the same SSH request and directory.
        for kind, raw in entries[start:start + 200]:
            row = {"name": raw.decode("utf-8", errors="replace"), "kind": kind,
                   "key": base64.b64encode(raw).decode("ascii")}
            page.append(row)
            if kind not in ("dir", "file"):
                continue
            try:
                info = os.stat(raw, dir_fd=fd, follow_symlinks=False)
            except OSError:
                continue  # Entries may disappear or deny stat during a listing.
            if kind == "file" and stat.S_ISREG(info.st_mode):
                row["size"] = info.st_size
            elif kind != "dir" or not stat.S_ISDIR(info.st_mode):
                continue
            row["mtime"] = info.st_mtime_ns // 1_000_000_000
    end = start + len(page)
    return {"entries": page, "next": end if end < len(entries) else None}


def run(encoded):
    if sys.version_info < (3, 7):  # os.scandir(fd) requires Python 3.7.
        print(json.dumps({"error": "python_version"}))
        return
    try:
        result = listing(json.loads(base64.b64decode(encoded)))
    except PermissionError:
        result = {"error": "没有读取该目录的权限"}
    except (FileNotFoundError, NotADirectoryError):
        result = {"error": "目录不存在、已移动或是符号链接"}
    except (OSError, ValueError, TypeError, KeyError):
        result = {"error": "无法读取指定目录，请检查路径"}
    print(json.dumps(result, ensure_ascii=True))
