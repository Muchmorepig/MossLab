"""Sent to the selected Linux host over OpenSSH. Only standard library is needed."""
import base64
import json
import os
import stat
import sys
from contextlib import ExitStack


def component(key):
    name = base64.b64decode(key, validate=True)
    if not name or name.startswith(b".") or b"/" in name or b"\0" in name or len(name) > 255:
        raise ValueError("bad component")
    return name


def opened(stack, request):
    root, parts = request["root"], request["parts"]
    if not root.startswith("/") or not 1 <= len(parts) <= 257:
        raise ValueError("bad path")
    folders = os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW
    parent = os.open(root.encode("utf-8"), folders)
    stack.callback(os.close, parent)
    for key in parts[:-1]:
        parent = os.open(component(key), folders, dir_fd=parent)
        stack.callback(os.close, parent)
    name = component(parts[-1])
    # Check twice so a renamed link or FIFO cannot redirect or stall the open.
    if not stat.S_ISREG(os.stat(name, dir_fd=parent, follow_symlinks=False).st_mode):
        raise ValueError("not regular")
    fd = os.open(name, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK | os.O_NOCTTY, dir_fd=parent)
    stack.callback(os.close, fd)
    info = os.fstat(fd)
    if not stat.S_ISREG(info.st_mode):
        raise ValueError("not regular")
    return fd, info


def run(payload):
    out = sys.stdout.buffer
    with ExitStack() as stack:
        try:
            query = json.loads(base64.b64decode(payload, validate=True))
            fd, info = opened(stack, query)
        except PermissionError:
            out.write(b"DENIED\n")
            return
        except (OSError, ValueError, TypeError, KeyError):
            out.write(b"INVALID\n")
            return
        size, limit = info.st_size, query["limit"]
        out.write(b"MLFILE1 " + str(size).encode("ascii") + b"\n")
        if limit and size > limit and not query["prefix"]:
            return
        left = min(size, limit) if limit else size
        while left:
            block = os.read(fd, min(131072, left))
            if not block:
                sys.exit(2)
            out.write(block)
            left -= len(block)
        out.flush()
        if not query["prefix"]:
            final = os.fstat(fd)
            if (final.st_size, final.st_mtime_ns) != (size, info.st_mtime_ns):
                sys.exit(2)
