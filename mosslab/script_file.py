"""Appended to read_remote_file.py for script saves and dedicated PTY launches."""
import fcntl
import secrets
import tempfile
from contextlib import contextmanager


SCRIPT_LIMIT = 256 * 1024
INTERPRETERS = {b".py": "python3", b".sh": "bash", b".r": "Rscript"}


class ScriptChanged(Exception):
    pass


def script_digest(data):
    if len(data) > SCRIPT_LIMIT or b"\0" in data:
        raise ValueError("invalid script")
    data.decode("utf-8")
    return "sha256:" + hashlib.sha256(data).hexdigest()


@contextmanager
def checked_script(query, writing=False):
    # The file and its parent stay anchored by open descriptors. A competing
    # MossTerm save must pass both the advisory lock and the revision check.
    with ExitStack() as stack:
        parent, name = parent_at(stack, query)
        interpreter = INTERPRETERS[os.path.splitext(name)[1].lower()]
        fd, info = regular_at(stack, parent, name, os.O_RDWR if writing else os.O_RDONLY)
        if info.st_size > SCRIPT_LIMIT or info.st_nlink != 1:
            raise ValueError("not a small, unlinked script")
        if writing:
            if (info.st_uid != os.geteuid() or not info.st_mode & stat.S_IWUSR
                    or info.st_mode & (stat.S_ISUID | stat.S_ISGID | stat.S_ISVTX)):
                raise PermissionError("unsupported ownership or permissions")
            try:
                fcntl.flock(fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
            except BlockingIOError:
                raise ScriptChanged
        data = os.read(fd, SCRIPT_LIMIT + 1)
        if (query["revision"] != revision(info) or revision(os.fstat(fd)) != revision(info)
                or len(data) != info.st_size or script_digest(data) != query["fingerprint"]):
            raise ScriptChanged
        yield parent, name, info, interpreter, data


def save_script(query):
    data = query["text"].encode("utf-8")
    digest = script_digest(data)
    with checked_script(query, writing=True) as (parent, name, info, _, _):
        stage = ".mossterm-" + secrets.token_hex(16)
        flags = os.O_CREAT | os.O_EXCL | os.O_WRONLY | os.O_NOFOLLOW
        fd = os.open(stage, flags, 0o600, dir_fd=parent)
        try:
            with os.fdopen(fd, "wb") as stream:
                stream.write(data)
                stream.flush()
                if os.fstat(fd).st_gid != info.st_gid:
                    os.fchown(fd, -1, info.st_gid)
                os.fchmod(fd, stat.S_IMODE(info.st_mode))
                os.fsync(fd)
                # Re-resolve the original path as well, in case an ancestor
                # was moved after the initial read.
                with ExitStack() as stack:
                    current, _ = parent_at(stack, query)
                    if (not os.path.samestat(os.fstat(current), os.fstat(parent))
                            or revision(os.stat(name, dir_fd=parent, follow_symlinks=False)) != revision(info)):
                        raise ScriptChanged
                os.replace(stage, name, src_dir_fd=parent, dst_dir_fd=parent)
                stage = None
                token = revision(os.fstat(fd))
        finally:
            if stage:
                os.unlink(stage, dir_fd=parent)
        return {"revision": token, "fingerprint": digest, "size": len(data)}


# The interpreter must see the original location for sibling imports and
# tracebacks. Neither the path nor the contents are interpolated into this code.
PYTHON_RUNNER = """
def _run_snapshot():
    import os, sys
    with os.fdopen(int(sys.argv[1]), 'rb') as source:
        data = source.read()
    sys.argv[:] = sys.argv[2:]
    path = sys.argv[0]
    if sys.path and sys.path[0] == '':
        sys.path[0] = os.path.dirname(path)
    globals()['__file__'] = path
    del globals()['_run_snapshot']
    exec(compile(data, path, 'exec'), globals())
_run_snapshot()
"""


def launch_script(root, script):
    # Never interpolate path components into a Shell. Give the interpreter a
    # private copy of exactly the checked bytes, including when a file is
    # replaced while the interpreter starts. Interactive stdin stays on the PTY.
    with checked_script(dict(script, root=root)) as (_, _, _, interpreter, data):
        path = os.path.join(root, *(component(k).decode("utf-8") for k in script["parts"]))
    with tempfile.TemporaryFile() as snapshot:
        snapshot.write(data)
        snapshot.seek(0)
        fd = snapshot.fileno()
        os.set_inheritable(fd, True)
        os.environ["MOSSTERM_SCRIPT_PATH"] = path
        os.write(1, ("▶ " + interpreter + " " + path + "\n").encode("utf-8"))
        if interpreter == "python3":
            os.execvp(interpreter, [interpreter, "-c", PYTHON_RUNNER, str(fd), path])
        os.execvp(interpreter, [interpreter, "/dev/fd/" + str(fd)])


def save_request(payload):
    try:
        result = save_script(json.loads(base64.b64decode(payload, validate=True)))
    except ScriptChanged:
        result = {"error": "conflict"}
    except (OSError, ValueError, TypeError, KeyError, AttributeError):
        result = {"error": "denied"}
    sys.stdout.buffer.write(json.dumps(result).encode("ascii"))
