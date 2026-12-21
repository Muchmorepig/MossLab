"""Ephemeral Linux PTY for the native client. Sent on stdin, never installed."""
import errno
import fcntl
import json
import os
import pty
import select
import shlex
import struct
import sys
import termios
import time

# The SSH channel is a binary pipe, not another terminal. Only the remote PTY
# handles line discipline, signals, UTF-8 input and full-screen applications.
def resize(fd, rows, cols):
    fcntl.ioctl(fd, termios.TIOCSWINSZ, struct.pack("HHHH", rows, cols, 0, 0))


def relay(master):
    # Input: big-endian u32 length + bytes, or a zero length + u16 rows/cols.
    # Output: u32 byte count + raw terminal data. A zero count asks the
    # client to close stdin after the last bytes, before the SSH channel exits.
    inbound, keys, output = bytearray(), bytearray(), bytearray()
    os.set_blocking(master, False)
    os.set_blocking(1, False)
    while True:
        reads, writes = [], []
        if len(keys) < 65536:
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
                size, = struct.unpack_from(">I", inbound)
                if size > 65536:
                    return False
                end = 4 + (size or 4)
                if len(inbound) < end:
                    break
                if size:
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

    try:
        os.write(1, b"MLPTY2\n")
        finished = relay(master)
    finally:
        # Closing the master hangs up the foreground process on disconnect.
        os.close(master)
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
