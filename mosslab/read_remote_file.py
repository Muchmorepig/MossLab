"""Sent to the selected Linux host over OpenSSH. Only standard library is needed."""
import base64
import hashlib
import json
import os
import stat
import sys
import time
from contextlib import ExitStack


def component(key):
    name = base64.b64decode(key, validate=True)
    if not name or name.startswith(b".") or b"/" in name or b"\0" in name or len(name) > 255:
        raise ValueError("bad component")
    return name


def parent_at(stack, request):
    root, parts = request["root"], request["parts"]
    if not root.startswith("/") or not 1 <= len(parts) <= 257:
        raise ValueError("bad path")
    folders = os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW
    parent = os.open(root.encode("utf-8"), folders)
    stack.callback(os.close, parent)
    for key in parts[:-1]:
        parent = os.open(component(key), folders, dir_fd=parent)
        stack.callback(os.close, parent)
    return parent, component(parts[-1])


def regular_at(stack, parent, name, access=os.O_RDONLY):
    # Check twice so a renamed link or FIFO cannot redirect or stall the open.
    if not stat.S_ISREG(os.stat(name, dir_fd=parent, follow_symlinks=False).st_mode):
        raise ValueError("not regular")
    fd = os.open(name, access | os.O_NOFOLLOW | os.O_NONBLOCK | os.O_NOCTTY, dir_fd=parent)
    stack.callback(os.close, fd)
    info = os.fstat(fd)
    if not stat.S_ISREG(info.st_mode):
        raise ValueError("not regular")
    return fd, info


def opened(stack, request):
    return regular_at(stack, *parent_at(stack, request))


def revision(info):
    # Include inode and ctime to detect same-size replacements with a preserved mtime.
    return ":".join(map(str, (info.st_dev, info.st_ino, info.st_size,
                              info.st_mtime_ns, info.st_ctime_ns)))


def watch(query, out):
    # Re-open the name at every sample so atomic replacements and directory
    # changes go through the same checks as a normal preview. Never read data.
    previous = None
    missing = 0
    for _sample in range(45):
        try:
            with ExitStack() as stack:
                _, info = opened(stack, query)
            current = revision(info) if info.st_size else None
        except FileNotFoundError:
            current = None
        # Allow a short gap while an exporter unlinks or truncates the old file.
        missing = 0 if current else missing + 1
        if missing > 2:
            raise ValueError("missing or empty figure")
        if current and current == previous and current != query["revision"]:
            out.write(b"CHANGED\n")
            return
        previous = current
        # A closed pipe stops the remote process promptly on cancellation.
        out.write(b"WAIT\n")
        out.flush()
        time.sleep(2)
    out.write(b"UNCHANGED\n")


def run(payload):
    out = sys.stdout.buffer
    with ExitStack() as stack:
        try:
            query = json.loads(base64.b64decode(payload, validate=True))
            if not isinstance(query, dict):
                raise ValueError("bad request")
            if query.get("watch"):
                return watch(query, out)
            fd, info = opened(stack, query)
        except PermissionError:
            out.write(b"DENIED\n")
            return
        except (OSError, ValueError, TypeError, KeyError):
            out.write(b"INVALID\n")
            return
        if query.get("fingerprint"):
            # Never stream the data back over SSH for a provenance check.
            if info.st_size > 64 * 1024**2:
                value = "stat:" + revision(info)
            else:
                digest = hashlib.sha256()
                left = info.st_size
                while left:
                    block = os.read(fd, min(131072, left))
                    if not block:
                        sys.exit(2)
                    digest.update(block)
                    left -= len(block)
                if revision(os.fstat(fd)) != revision(info):
                    sys.exit(2)
                value = "sha256:" + digest.hexdigest()
            out.write((value + "\n").encode("ascii"))
            return
        size, limit = info.st_size, query["limit"]
        if query.get("versioned"):
            out.write(("MLFILE2 %d %s\n" % (size, revision(info))).encode("ascii"))
        else:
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
            if revision(final) != revision(info):
                sys.exit(2)
