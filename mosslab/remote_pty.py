"""Ephemeral Linux PTY for the native client. Sent on stdin, never installed."""
import base64
import errno
import fcntl
import json
import os
import pty
import select
import shlex
import signal
import struct
import sys
import tempfile
import termios
import time

CONTROL = 1 << 31
MIB = 1024 * 1024


class Images:
    """One bounded upload at a time. Never pass a control payload to the PTY."""
    def __init__(self, mode):
        self.enabled = mode in ("codex", "resume")
        self.directory = None
        self.total = self.count = 0
        self.pending = None
        self.data = bytearray()

    def cancel(self, number):
        if self.pending and self.pending[0] == number:
            self.pending = None
            self.data.clear()

    def receive(self, payload, output):
        try:
            image = json.loads(payload.decode("utf-8"))["image"]
            number = image["id"]
        except (ValueError, TypeError, KeyError, RecursionError):
            return
        if type(number) is not int or not 0 < number < CONTROL:
            return
        if image.get("cancel") is True:
            self.cancel(number)
            return
        try:
            path = self.append(number, image)
            if path is None:
                return
            reply = {"id": number, "path": path}
        except (ValueError, TypeError, KeyError, OSError):
            reply = {"id": number, "error": True}
        self.cancel(number)
        body = json.dumps({"image": reply}).encode()
        output.extend(struct.pack(">I", CONTROL | len(body)))
        output.extend(body)

    def append(self, number, image):
        fmt, size, offset = image["format"], image["size"], image["offset"]
        if offset == 0:
            self.cancel(number)
        if (not self.enabled or fmt not in ("png", "jpg", "webp")
                or type(size) is not int or not 0 < size <= 10 * MIB
                or type(offset) is not int or offset != len(self.data)
                or self.total + size > 100 * MIB or self.count >= 256):
            raise ValueError
        if not offset:
            self.pending = (number, fmt, size)
        if self.pending != (number, fmt, size):
            raise ValueError
        chunk = base64.b64decode(image["data"], validate=True)
        if not 0 < len(chunk) <= 24576 or offset + len(chunk) > size:
            raise ValueError
        self.data.extend(chunk)
        if len(self.data) < size:
            return None

        if not ((fmt == "png" and self.data.startswith(b"\x89PNG\r\n\x1a\n"))
                or (fmt == "jpg" and self.data.startswith(b"\xff\xd8\xff"))
                or (fmt == "webp" and self.data.startswith(b"RIFF") and self.data[8:12] == b"WEBP")):
            raise ValueError
        # Create only completed images, in a private directory outside the project.
        if self.directory is None:
            self.directory = tempfile.TemporaryDirectory(prefix="mosslab-", dir="/tmp")
        file = tempfile.NamedTemporaryFile(dir=self.directory.name, suffix="." + fmt, delete=False)
        try:
            with file:
                file.write(self.data)
        except OSError:
            os.unlink(file.name)
            raise
        self.total += size
        self.count += 1
        return file.name


# The SSH channel is a binary pipe, not another terminal. Only the remote PTY
# handles line discipline, signals, UTF-8 input and full-screen applications.
def resize(fd, rows, cols):
    fcntl.ioctl(fd, termios.TIOCSWINSZ, struct.pack("HHHH", rows, cols, 0, 0))


def relay(master, images):
    # Input: big-endian u32 length + bytes, or a zero length + u16 rows/cols.
    # Output: u32 byte count + raw terminal data. A zero count asks the
    # client to close stdin after the last bytes, before the SSH channel exits.
    # In both directions a set high bit marks a separate JSON control frame.
    inbound, keys, output = bytearray(), bytearray(), bytearray()
    os.set_blocking(master, False)
    os.set_blocking(1, False)
    while True:
        reads, writes = [], []
        # Keep accepting keystrokes under PTY backpressure. Only control
        # replies can grow output beyond the 64 KiB + one PTY read below.
        if len(keys) < 65536 and len(output) < 131072:
            reads.append(0)
        if len(output) < 65536:
            reads.append(master)
        if keys:
            writes.append(master)
        if output:
            writes.append(1)
        readable, writable, _ = select.select(reads, writes, [])
        if 0 in readable:
            chunk = os.read(0, 32768)
            if not chunk:
                return False
            inbound.extend(chunk)
            while len(inbound) >= 4:
                header, = struct.unpack_from(">I", inbound)
                size = header & ~CONTROL
                if size > 65536:
                    return False
                end = 4 + (size if header else 4)
                if len(inbound) < end:
                    break
                if header & CONTROL:
                    images.receive(inbound[4:end], output)
                elif size:
                    keys.extend(inbound[4:end])
                else:
                    resize(master, *struct.unpack_from(">HH", inbound, 4))
                del inbound[:end]
        if 1 in writable:
            del output[:os.write(1, output)]
        try:
            if master in readable:
                data = os.read(master, 32768)
                if not data:
                    break
                output.extend(struct.pack(">I", len(data)))
                output.extend(data)
            if master in writable:
                del keys[:os.write(master, keys)]
        except BlockingIOError:
            continue
        except OSError as exc:
            if exc.errno != errno.EIO:
                raise
            break  # The slave has closed. Drain the tail before reporting exit.
    os.set_blocking(1, True)
    output.extend(struct.pack(">I", 0))
    while output:
        del output[:os.write(1, output)]
    return True


def main():
    config = json.loads(sys.stdin.buffer.readline())
    try:
        os.chdir(config["root"].encode("utf-8"))
    except OSError:
        os.write(1, b"NO_DIR\n")
        return 1
    pid, master = pty.fork()
    if pid == 0:
        resize(0, config["rows"], config["cols"])
        os.environ.update(TERM="xterm-256color", COLORTERM="truecolor", PWD=os.getcwd())
        shell = os.environ.get("SHELL") or "/bin/sh"
        if config["mode"] == "shell":
            os.execl(shell, shell, "-i")
        # A constant command, no user-supplied command line or interpolated path.
        # Interactive startup also loads tools installed from .bashrc / .zshrc.
        os.environ["MOSSLAB_PROJECT_ROOT"] = os.getcwd()
        # Per-launch notification options only. Leave the user's approval
        # policy, sandbox and configuration files untouched. MossLab tracks
        # foreground/background itself, including in the same desktop window.
        command = (
            "set -- --no-alt-screen "
            "-c 'tui.notifications=[\"approval-requested\"]' "
            "-c 'tui.notification_method=\"osc9\"' "
            "-c 'tui.notification_condition=\"always\"' "
            '-C "$MOSSLAB_PROJECT_ROOT"'
        )
        if config["mode"] == "resume":
            command += " resume"
        # Probe the same PATH as the eventual launch, after interactive shell
        # initialization. A CLI override already requires embedded mode. Opt in
        # explicitly on versions that advertise it to avoid the startup warning.
        # Keep the old invocation on old CLIs, missing utilities or a slow probe.
        command += (
            "; if help=$(timeout -k 1 3 codex --help </dev/null 2>/dev/null) "
            "&& printf '%s\\n' \"$help\" | grep -Eq '^[[:space:]]*--no-daemon([[:space:]]|$)' 2>/dev/null; "
            'then set -- --no-daemon "$@"; fi; exec codex "$@"'
        )
        # Interpret the probe with /bin/sh even when the login shell is fish.
        os.execl(shell, shell, "-ic", "exec /bin/sh -c " + shlex.quote(command))

    images = Images(config["mode"])
    # Also unwind the cleanup block when SSH signals a disconnected session.
    for sig in (signal.SIGHUP, signal.SIGTERM):
        signal.signal(sig, lambda *_: sys.exit(0))
    try:
        os.write(1, b"MLPTY2\n")
        finished = relay(master, images)
    finally:
        # Closing the master hangs up the foreground process on disconnect.
        os.close(master)
        if images.directory:
            images.directory.cleanup()
    if not finished:
        return 0
    _, status = os.waitpid(pid, 0)
    # Keep the channel alive while OpenSSH forwards the last batch. A client
    # that's already gone must not leave a waiting helper on the server.
    deadline = time.monotonic() + 5
    while True:
        left = deadline - time.monotonic()
        if left <= 0 or not select.select([0], [], [], left)[0] or not os.read(0, 32768):
            break
    return os.WEXITSTATUS(status) if os.WIFEXITED(status) else 128 + os.WTERMSIG(status)


sys.exit(main())
