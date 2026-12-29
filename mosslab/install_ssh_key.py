"""Enroll one confirmed Ed25519 public key for the authenticated Linux user."""
import base64
import binascii
import errno
import os
import stat
import sys
from contextlib import ExitStack

INVALID, UNSAFE, FAILED, OLD_PYTHON = 41, 42, 43, 44
DIRECTORY = os.O_DIRECTORY | os.O_NOFOLLOW | os.O_RDONLY
FILE = "authorized_keys"


def check(info, directory=False):
    if info.st_uid != os.geteuid() or info.st_mode & 0o022:
        raise SystemExit(UNSAFE)
    if not directory and (not stat.S_ISREG(info.st_mode) or info.st_nlink != 1
                          or info.st_mode & 0o7000 or info.st_mode & 0o600 != 0o600):
        raise SystemExit(UNSAFE)


def enroll(key):
    import fcntl
    home = os.environ.get("HOME", "").rstrip("/")
    if not os.path.isabs(home):
        return UNSAFE
    with ExitStack() as stack:
        parent = os.open(home, DIRECTORY)
        stack.callback(os.close, parent)
        check(os.fstat(parent), directory=True)
        try:
            os.mkdir(".ssh", 0o700, dir_fd=parent)
        except FileExistsError:
            pass
        folder = os.open(".ssh", DIRECTORY, dir_fd=parent)
        stack.callback(os.close, folder)
        check(os.fstat(folder), directory=True)
        try:
            check(os.stat(FILE, dir_fd=folder, follow_symlinks=False))
        except FileNotFoundError:
            pass

        flags = os.O_CREAT | os.O_RDWR | os.O_APPEND | os.O_NOFOLLOW | os.O_NONBLOCK
        fd = os.open(FILE, flags, 0o600, dir_fd=folder)
        with os.fdopen(fd, "rb") as source:
            fcntl.flock(fd, fcntl.LOCK_EX)
            before = os.fstat(fd)
            check(before)
            separator = b""
            for line in source:
                # Never add an unrestricted copy of a key with existing options.
                if key in line and not line.lstrip().startswith(b"#") and key in line.split():
                    return 0
                separator = b"" if line.endswith(b"\n") else b"\n"
            now = os.stat(FILE, dir_fd=folder, follow_symlinks=False)
            check(now)
            if (not os.path.samestat(before, now) or before.st_size != now.st_size
                    or before.st_ctime_ns != now.st_ctime_ns):
                return FAILED
            # One append preserves original bytes, permissions and security labels.
            entry = separator + b"ssh-ed25519 " + key + b" mosslab\n"
            if os.write(fd, entry) != len(entry):
                return FAILED
            os.fsync(fd)
            return 0


def main():
    if sys.version_info < (3, 7):
        return OLD_PYTHON
    if len(sys.argv) != 2 or len(sys.argv[1]) != 68:
        return INVALID
    try:
        key = sys.argv[1].encode("ascii")
        raw = base64.b64decode(key, validate=True)
    except (UnicodeError, binascii.Error):
        return INVALID
    if len(raw) != 51 or not raw.startswith(b"\x00\x00\x00\x0bssh-ed25519\x00\x00\x00\x20"):
        return INVALID
    try:
        return enroll(key)
    except OSError as exc:
        if exc.errno in (errno.EACCES, errno.EPERM, errno.ELOOP, errno.ENOTDIR, errno.EISDIR):
            return UNSAFE
        return FAILED


if __name__ == "__main__":
    sys.exit(main())
