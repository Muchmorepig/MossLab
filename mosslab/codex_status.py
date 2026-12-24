"""Check the launcher's interactive PATH without starting Codex or tmux."""
import errno
import fcntl
import json
import os
import pty
import select
import signal
import struct
import sys
import termios
import time


def probe():
    os.chdir(json.loads(sys.stdin.buffer.readline())["root"].encode("utf-8"))
    cwd = os.getcwd()
    os.environ.update(TERM="xterm-256color", COLORTERM="truecolor", PWD=cwd, MOSSLAB_PROJECT_ROOT=cwd)
    shell = os.environ.get("SHELL") or "/bin/sh"
    # Startup files may require a controlling terminal and print arbitrary
    # banners. Only the fixed /bin/sh check writes to the separate result pipe.
    reader, writer = os.pipe()
    pid, master = pty.fork()
    if pid == 0:
        fcntl.ioctl(0, termios.TIOCSWINSZ, struct.pack("HHHH", 30, 100, 0, 0))
        os.dup2(writer, 3)
        command = "exec /bin/sh -c 'if command -v codex >/dev/null 2>&1; then printf 1; else printf 0; fi >&3'"
        os.execl(shell, shell, "-ic", command)

    os.close(writer)
    os.set_blocking(reader, False)
    deadline = time.monotonic() + 4
    while time.monotonic() < deadline:
        done, status = os.waitpid(pid, os.WNOHANG)
        if done:
            answer = os.read(reader, 2)
            if status == 0 and answer in (b"1", b"0"):
                sys.stdout.buffer.write(b"MLCODEX" + answer + b"\n")
                return 0
            return 1
        if select.select([master], [], [], 0.05)[0]:
            try:
                os.read(master, 16384)
            except OSError as exc:
                if exc.errno != errno.EIO:  # Linux PTY closed.
                    raise
    # A startup file waiting for input must not leave an unattended shell.
    os.close(master)
    try:
        os.killpg(pid, signal.SIGKILL)
    except ProcessLookupError:
        pass
    os.waitpid(pid, 0)
    return 1


sys.exit(probe())
