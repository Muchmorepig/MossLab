"""Bounded directory search for Unix local folders and Linux SSH connections."""
import base64
import bisect
import json
import os
import signal
import time


MAX_HITS = 60
MAX_ENTRIES = 250_000
MAX_DEPTH = 256
MAX_PATH = 4095
DIRECTORY = os.O_DIRECTORY | os.O_NOFOLLOW


def project_fd(root):
    # Check ancestors too. O_NOFOLLOW on the complete path alone would
    # still allow a parent component to be replaced by a symbolic link.
    if not root.startswith("/") or "\0" in root:
        raise ValueError("invalid project root")
    parts = [p for p in root.encode("utf-8").split(b"/") if p not in (b"", b".")]
    if b".." in parts:
        raise ValueError("invalid project root")
    # macOS has no Linux O_PATH. Keep O_NOFOLLOW on every component.
    flags = DIRECTORY | getattr(os, "O_PATH", os.O_RDONLY)
    fd = os.open(b"/", flags)
    try:
        for part in parts:
            child = os.open(part, flags, dir_fd=fd)
            os.close(fd)
            fd = child
        return os.open(b".", DIRECTORY | os.O_RDONLY, dir_fd=fd)
    finally:
        os.close(fd)


def search(root, query, heartbeat=None):
    query = query.strip()
    if not 1 <= len(query) <= 200 or "\0" in query:
        raise ValueError("invalid query")
    query = query.lower()
    words = query.split()
    hits = []
    scanned = skipped = 0
    truncated = False
    start = time.monotonic()
    pulse = start + 0.25

    def walk(parent, prefix, path, depth):
        nonlocal scanned, skipped, truncated, pulse
        with os.scandir(parent) as entries:
            for entry in entries:
                now = time.monotonic()
                if scanned >= MAX_ENTRIES or now - start >= 3:
                    truncated = True
                    return False
                if heartbeat and now >= pulse:
                    heartbeat()
                    pulse = now + 0.25
                scanned += 1
                if entry.name.startswith("."):
                    continue
                name = os.fsencode(entry.name)
                if len(name) > 255 or len(prefix) + len(name) > MAX_PATH:
                    skipped += 1
                    continue
                try:
                    folder = entry.is_dir(follow_symlinks=False)
                    if not folder and not entry.is_file(follow_symlinks=False):
                        continue
                    label = name.decode("utf-8", "replace").lower()
                    relative = path + label
                    if folder:
                        if depth >= MAX_DEPTH:
                            skipped += 1
                            continue
                        child = os.open(name, DIRECTORY | os.O_RDONLY, dir_fd=parent)
                        try:
                            if not walk(child, prefix + name + b"/", relative + "/", depth + 1):
                                return False
                        finally:
                            os.close(child)
                    elif all(word in relative for word in words):
                        if label == query:
                            rank = 0
                        elif label.startswith(query):
                            rank = 1
                        elif all(word in label for word in words):
                            rank = 2
                        else:
                            rank = 3
                        # Keep scanning after the first 60 results. An exact
                        # match found later should displace a weaker match.
                        row = (rank, relative, prefix + name)
                        if len(hits) == MAX_HITS:
                            truncated = True
                            if row >= hits[-1]:
                                continue
                            hits.pop()
                        bisect.insort(hits, row)
                except BrokenPipeError:
                    raise
                except OSError:
                    skipped += 1
        return True

    fd = project_fd(root)
    try:
        walk(fd, b"", "", 0)
    finally:
        os.close(fd)
    return {
        "matches": [[base64.b64encode(p).decode("ascii") for p in raw.split(b"/")]
                    for _, _, raw in hits],
        "truncated": truncated or skipped > 0,
        "scanned": scanned,
        "skipped": skipped,
    }


def run(payload):
    # A closed HTTP request kills the local SSH client. Leading JSON whitespace
    # lets a long scan detect the closed pipe before it reaches the time limit.
    signal.signal(signal.SIGPIPE, signal.SIG_DFL)
    signal.alarm(6)
    request = json.loads(base64.b64decode(payload, validate=True))
    result = search(request["root"], request["query"], lambda: os.write(1, b" "))
    print(json.dumps(result, separators=(",", ":")), flush=True)
