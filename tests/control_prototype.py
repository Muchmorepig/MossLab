"""Bridge an isolated, single-pane tmux server to the existing SSH PTY."""


def _tmux_snapshot(rows, col, row):
    """Replay only captured text and SGR, never OSC, DCS or control replies."""
    import re
    allowed = re.compile(r'\x1b\[[0-9;:]{0,96}m|[^\x00-\x1f\x7f-\x9f]+')
    data = '\r\n'.join(''.join(allowed.findall(line.decode('utf-8', 'replace')))
                        for line in rows)
    return (data + '\x1b[0m\x1b[%d;%dH' % (row + 1, col + 1)).encode()


def run_tmux_control(tmux, name, argv=None):
    """Called inside forkpty. None means attach-only, an argv means create-only."""
    import collections
    import os
    import re
    import secrets
    import select
    import subprocess
    import termios
    import time
    import tty

    def size():
        cols, rows = os.get_terminal_size(0)
        return '%d,%d' % (cols or 80, rows or 24)

    def write(data):
        remaining = memoryview(data)
        while remaining:
            remaining = remaining[os.write(1, remaining):]

    dims = size()
    tag = 'ML-' + secrets.token_hex(16)
    args = [tmux, '-C', '-L', name, '-f', '/dev/null']
    if argv is None:
        args += ['attach-session', '-t', '=' + name]
    else:
        cols, rows = dims.split(',')
        args += ['new-session', '-s', name, '-x', cols, '-y', rows,
                 '-c', '#{MOSSLAB_PROJECT_ROOT}',
                 '--', *argv, ';', 'set-option', '-g', 'status', 'off',
                 ';', 'set-option', '-g', 'prefix', 'None',
                 ';', 'set-option', '-s', 'escape-time', '30']
    args += [';', 'refresh-client', '-C', dims]
    if argv is None:
        # A single command queue fences the snapshot and new pane output.
        args += [';', 'display-message', '-p', tag + '-snapshot',
                 ';', 'capture-pane', '-p', '-e', '-S', '-2000']
    args += [';', 'display-message', '-p',
             tag + ' #{pane_id} #{cursor_x} #{cursor_y} #{alternate_on}']
    marker = tag.encode()
    hexkeys = tuple(b'%02x' % i for i in range(256))
    escapes = re.compile(rb'\\([0-3][0-7][0-7])')

    def unescape(match):
        return bytes([int(match[1], 8)])

    # Bound memory even if the pane or a reconnect snapshot is very large.
    # tmux has already answered DA and position requests. Feeding them to
    # xterm as well would send a second response to the next prompt.
    queries = re.compile(rb'\x1b\[(?:>?0?c|[56]n|1[45689]t|>0?q)')
    partial = re.compile(rb'\x1b(?:\[[>0-9]{0,3})?\Z')
    pending = b''
    history = collections.deque()
    total = 0
    capture = False
    pane = None
    unread = bytearray()
    commands = bytearray()
    deadline = time.monotonic() + 8
    original = termios.tcgetattr(0)
    tty.setraw(0, termios.TCSANOW)
    client = None
    try:
        client = subprocess.Popen(args, bufsize=0, stdin=subprocess.PIPE,
                                  stdout=subprocess.PIPE, stderr=subprocess.DEVNULL)
        rx, tx = client.stdout.fileno(), client.stdin.fileno()
        os.set_blocking(tx, False)
        while True:
            if not pane and time.monotonic() >= deadline:
                raise ValueError
            dimensions = size()
            if dimensions != dims:
                dims = dimensions
                commands += ('refresh-client -C ' + dims + '\n').encode()
            reads = [rx]
            if pane and len(commands) < 65536:
                reads.append(0)
            readable, writable, _ = select.select(reads, [tx] if commands else [], [], .15)
            if rx in readable:
                data = os.read(rx, 65536)
                if not data:
                    if not pane or client.wait(timeout=2) != 0:
                        raise ValueError
                    return 0
                unread.extend(data)
                lines = unread.split(b'\n')
                unread = lines.pop()
                if len(unread) > 1048576:
                    raise ValueError
                for buf in lines:
                    line = bytes(buf)
                    if not pane:
                        if line.startswith(marker + b' '):
                            _, pane, col, row, alternate = line.split()
                            if not re.fullmatch(rb'%[0-9]+', pane):
                                raise ValueError
                            if capture:
                                # Skip metadata and the capture command's guards.
                                history.pop()
                                history.pop()
                                if alternate == b'1':
                                    write(b'\x1b[?1049h')
                                write(_tmux_snapshot(history, int(col), int(row)))
                                history.clear()
                        elif line == marker + b'-snapshot':
                            capture = True
                        elif capture:
                            if not history and line.startswith((b'%end ', b'%begin ')):
                                continue
                            history.append(line)
                            total += len(line) + 1
                            while total > 1048576:
                                total -= len(history.popleft()) + 1
                        elif line.startswith(b'%error '):
                            raise ValueError
                        continue
                    prefix = b'%output ' + pane + b' '
                    if line.startswith(prefix):
                        chunk = pending + escapes.sub(unescape, line[len(prefix):])
                        tail = partial.search(chunk, max(0, len(chunk) - 5))
                        pending = tail[0] if tail else b''
                        write(queries.sub(b'', chunk[:tail.start()] if tail else chunk))
                    elif line.startswith(b'%error '):
                        raise ValueError
            if 0 in readable:
                keys = os.read(0, 1024)
                if not keys:
                    return 0
                # Raw bytes only. No typed characters can become tmux commands.
                commands += b'send-keys -H -t ' + pane + b' ' + b' '.join(hexkeys[n] for n in keys) + b'\n'
            if tx in writable:
                del commands[:os.write(tx, commands)]
    except (OSError, ValueError, IndexError, subprocess.TimeoutExpired):
        write('\r\nMossTerm: 无法新建或接回持久终端，请在会话中心核对状态。\r\n'.encode())
        return 1
    finally:
        if client is not None:
            client.stdin.close()
            client.stdout.close()
            try:
                client.wait(timeout=1)
            except subprocess.TimeoutExpired:
                client.kill()
                client.wait()
        termios.tcsetattr(0, termios.TCSANOW, original)
