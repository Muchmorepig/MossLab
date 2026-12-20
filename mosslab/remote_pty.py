"""Ephemeral Linux PTY for the native client. Sent on stdin, never installed."""
import errno
import fcntl
import json
import os
import pty
import select
import struct
import sys
import termios

# The SSH channel is a binary pipe, not another terminal. Only the remote PTY
# handles line discipline, signals, UTF-8 input and full-screen applications.
def resize(fd, rows, cols):
    fcntl.ioctl(fd, termios.TIOCSWINSZ, struct.pack("HHHH", rows, cols, 0, 0))


def relay(master):
    # Input: big-endian u32 length + bytes, or a zero length + u16 rows/cols.
    # Output: the raw terminal stream. Keep Ctrl+C and resize responsive even
    # when the local renderer has stopped reading a flood of output.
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
        command = 'exec codex --no-alt-screen -C "$MOSSLAB_PROJECT_ROOT"'
        if config["mode"] == "resume":
            command += " resume"
        os.execl(shell, shell, "-ic", command)

    try:
        os.write(1, b"MLPTY1\n")
        finished = relay(master)
    finally:
        # Closing the master hangs up the foreground process on disconnect.
        os.close(master)
    if not finished:
        return 0
    _, status = os.waitpid(pid, 0)
    return os.WEXITSTATUS(status) if os.WIFEXITED(status) else 128 + os.WTERMSIG(status)


sys.exit(main())
