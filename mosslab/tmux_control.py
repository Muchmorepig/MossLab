"""Bridge a private tmux pane to MossTerm's existing SSH PTY."""


def _tmux_socket(name, creating=False):
    """Return the instance prefix shared with codex_sessions.py."""
    import os
    import re
    import stat
    if not re.fullmatch(r'mosslab-[a-zA-Z0-9-]{1,64}', name):
        raise ValueError
    uid = os.getuid()
    folder = os.path.join(os.environ.get('TMUX_TMPDIR') or '/tmp', 'tmux-%d' % uid)
    if not os.path.isabs(folder):
        raise ValueError
    try:
        parent = os.lstat(folder)
        if not stat.S_ISDIR(parent.st_mode) or parent.st_uid != uid or parent.st_mode & 0o007:
            raise PermissionError
        meta = os.lstat(os.path.join(folder, name))
    except FileNotFoundError:
        if creating:
            return None
        raise
    if not stat.S_ISSOCK(meta.st_mode) or meta.st_uid != uid:
        raise PermissionError
    return '%d-%d' % (meta.st_dev, meta.st_ino)


def _tmux_check_attach(tmux, name, expected):
    import subprocess
    prefix = _tmux_socket(name)
    info = subprocess.run(
        [tmux, '-L', name, '-f', '/dev/null', 'display-message', '-p', '-t', '=' + name + ':',
         '#{session_name} #{pane_pid} #{session_created}'], stdin=subprocess.DEVNULL,
        stdout=subprocess.PIPE, stderr=subprocess.DEVNULL, timeout=2, check=True)
    label, pid, created = info.stdout.decode('ascii').split()
    instance = '%s-%s-%s' % (prefix, pid, created)
    if (label != name or not pid.isdigit() or not created.isdigit()
            or (expected is not None and instance != expected)):
        raise ValueError
    return instance


def _tmux_snapshot(rows, col, row):
    """Replay captured text and SGR only. Never replay OSC, DCS or terminal queries."""
    import re
    allowed = re.compile(r'\x1b\[[0-9;:]{0,96}m|[^\x00-\x1f\x7f-\x9f]+')
    data = '\r\n'.join(''.join(allowed.findall(line.decode('utf-8', 'replace')))
                        for line in rows)
    return (data + '\x1b[0m\x1b[%d;%dH' % (row + 1, col + 1)).encode()


def _tmux_restore(write, history, saved, geometry, alt, col, row):
    """Rebuild both buffers before live output resumes, even on a fresh client."""
    if alt:
        # -S includes normal scrollback followed by the *active* viewport.
        # -a contains only the saved normal viewport. Save the primary cursor
        # before switching xterm to the alternate buffer for the running TUI.
        height, saved_x, saved_y = geometry
        rows = list(history)
        history = rows[-height:]
        primary = rows[:-height] + list(saved)
        if primary:
            write(_tmux_snapshot(primary, saved_x, saved_y))
        write(b'\x1b[?1049h\x1b[H')
    write(_tmux_snapshot(history, col, row))


def _tmux_hello(line, name, expected):
    import re
    session, pane, tty, pid, created, lane, shell, wechat, col, row, flags, private, saved = (
        line.decode('ascii').split('|'))
    lane = lane or '0'
    if (session != name or not re.fullmatch(r'%[0-9]+', pane) or
            not re.fullmatch(r'/dev/pts/[0-9]+', tty) or not re.fullmatch('(?:[0-9]|[12][0-9]|3[01])', lane) or
            not all(v.isdigit() for v in (pid, created, col, row)) or
            not re.fullmatch('[01]{8}', flags)):
        raise ValueError
    instance = '%s-%s-%s' % (_tmux_socket(name), pid, created)
    if expected is not None and instance != expected:
        raise ValueError
    info = dict(pane=pane, pid=int(pid), tty=tty, instance=instance, lane=int(lane),
                shell=shell == '1', wechat=wechat == '1')
    # On older tmux, remember only the two missing mode bits on the
    # private server. Never infer modes from the untrusted captured text.
    active = set(re.findall(r'\d+', private))
    if not private:
        if saved in ('p', 'pf') or (not saved and flags[0] == '1'):
            active.add('2004')
        if saved in ('f', 'pf'):
            active.add('1004')
    modes = bytearray()
    for mode, enabled in zip((1, 66, 1000, 1002, 1003, 1006), flags[2:]):
        if enabled == '1':
            modes += b'\x1b[?%dh' % mode
    if flags[1] == '0':
        modes += b'\x1b[?25l'
    for code in ('1004', '2004'):
        if code in active:
            modes += b'\x1b[?%sh' % code.encode()
    return info, int(col), int(row), flags[0] == '1', modes


def run_tmux_control(tmux, name, argv=None, ready_fd=None, expected_instance=None, target=None, connected=None):
    """Called inside forkpty. None means attach-only, an argv means create-only."""
    import collections
    import json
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
    view = target['pane'] if target else None
    directed = ['-t', view] if view else []
    metadata = ('#{@moss-lane}|#{@moss-shell}|#{@moss-wechat}|' if view else
                '#{MOSSLAB_LANE}|#{MOSSLAB_SHELL}|#{MOSSLAB_WECHAT}|')
    args = [tmux, '-C', '-L', name, '-f', '/dev/null']
    if argv is None:
        args += ['attach-session', '-E', '-t', '=' + name]
    else:
        cols, rows = dims.split(',')
        args += ['new-session', '-s', name, '-x', cols, '-y', rows,
                 '-c', '#{MOSSLAB_PROJECT_ROOT}',
                 '--', *argv, ';', 'set-option', '-g', 'status', 'off',
                 ';', 'set-option', '-g', 'prefix', 'None',
                 # Codex queries this flag to decide whether to accept mouse events.
                 ';', 'set-option', '-g', 'mouse', 'on',
                 ';', 'set-option', '-s', 'escape-time', '30']
    args += [';', 'refresh-client', '-C', dims]
    if argv is None:
        # A single command queue fences the snapshot and new pane output.
        args += [';', 'display-message', *directed, '-p', tag + '-snapshot',
                 ';', 'capture-pane', *directed, '-p', '-e', '-S', '-2000',
                 ';', 'display-message', *directed, '-p',
                 tag + '-saved #{pane_height}|#{alternate_saved_x}|#{alternate_saved_y}',
                 ';', 'capture-pane', *directed, '-p', '-e', '-a', '-q']
    args += [';', 'display-message', *directed, '-p',
             tag + ' #{session_name}|#{pane_id}|#{pane_tty}|#{pane_pid}|#{session_created}|'
             + metadata + '#{cursor_x}|#{cursor_y}|'
             '#{alternate_on}#{cursor_flag}#{keypad_cursor_flag}#{keypad_flag}'
             '#{mouse_standard_flag}#{mouse_button_flag}#{mouse_all_flag}#{mouse_sgr_flag}|'
             '#{pane_private_modes}|#{@mossterm-input}']
    marker = tag.encode()
    hexkeys = tuple(b'%02x' % i for i in range(256))
    escapes = re.compile(rb'\\([0-3][0-7][0-7])')

    def unescape(match):
        return bytes([int(match[1], 8)])

    # tmux has already answered DA and position requests. Feeding them to
    # xterm as well would send a second response to the next prompt.
    queries = re.compile(rb'\x1b\[(?:>?0?c|[56]n|1[45689]t|>0?q)')
    partial = re.compile(rb'\x1b(?:\[[>0-9]{0,3})?\Z')
    pending = b''
    input_modes = re.compile(rb'\x1b\[\?(2004|1004)([hl])')
    mode_tail = b''
    paste = focus = False
    history = collections.deque()
    saved = collections.deque()
    geometry = None
    total = 0
    capture = None
    skip = 0
    trailer = collections.deque()
    pane = None
    unread = bytearray()
    commands = bytearray()
    deadline = time.monotonic() + 8
    original = termios.tcgetattr(0)
    tty.setraw(0, termios.TCSANOW)
    client = None
    try:
        if view:
            _tmux_socket(name)
        elif argv is None:
            expected_instance = _tmux_check_attach(tmux, name, expected_instance)
        else:
            _tmux_socket(name, creating=True)
        client = subprocess.Popen(args, bufsize=0, stdin=subprocess.PIPE,
                                  env=dict(os.environ, MOSSLAB_VIEW_PANE=view) if view else None,
                                  stdout=subprocess.PIPE, stderr=subprocess.DEVNULL)
        rx, tx = client.stdout.fileno(), client.stdin.fileno()
        os.set_blocking(tx, False)
        while True:
            if not pane and time.monotonic() >= deadline:
                raise ValueError
            dimensions = size()
            if dimensions != dims:
                dims = dimensions
                if view:
                    columns, lines = dims.split(',')
                    # Keep unrelated windows independent of the last client size.
                    cmd = 'resize-window -t %s -x %s -y %s' % (view, columns, lines)
                    commands += (cmd + '\n').encode()
                else:
                    commands += ('refresh-client -C ' + dims + '\n').encode()
            reads = [rx]
            if pane and len(commands) < 65536:
                reads.append(0)
            readable, writable, _ = select.select(reads, [tx] if commands else [], [], .1)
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
                        if capture is not None:
                            # Each tagged display-message and capture pair has
                            # two framing lines at each boundary. Never treat a
                            # literal %end, %output etc. in the pane as a frame.
                            if skip:
                                skip -= 1
                                continue
                            if not line.startswith(marker):
                                trailer.append(line)
                                if len(trailer) <= 2:
                                    continue
                                payload = trailer.popleft()
                                capture.append(payload)
                                total += len(payload) + 1
                                while total > 1048576:
                                    # Evict old scrollback before either viewport.
                                    drop = history if not geometry or len(history) > geometry[0] else saved
                                    total -= len(drop.popleft()) + 1
                                continue
                            if len(trailer) != 2:
                                raise ValueError
                            trailer.clear()
                        if line == marker + b'-snapshot':
                            capture, skip = history, 2
                            continue
                        if line.startswith(marker + b'-saved '):
                            height, x, y = line.split(b' ', 1)[1].split(b'|')
                            height = int(height)
                            if not 0 < height <= 65535:
                                raise ValueError
                            # Older tmux versions can report unset coordinates
                            # as empty or UINT_MAX (e.g. DECSET 47).
                            geometry = (height, int(x) if x.isdigit() and int(x) < 65535 else 0,
                                        int(y) if y.isdigit() and int(y) < height else height - 1)
                            capture, skip = saved, 2
                            continue
                        if line.startswith(marker + b' '):
                            if argv is None and capture is not saved:
                                raise ValueError
                            info, col, row, alt, modes = _tmux_hello(
                                line[len(marker) + 1:], name, expected_instance)
                            if view:
                                if info['pane'] != view or info['lane'] != target['lane']:
                                    raise ValueError
                                info['workspace'] = True
                                connected()
                            pane = info['pane'].encode()
                            # Notify the parent before writing the snapshot. A large
                            # restore can fill this PTY while it waits for metadata.
                            if ready_fd is not None:
                                os.write(ready_fd, json.dumps(info).encode() + b'\n')
                                os.close(ready_fd)
                                ready_fd = None
                            if capture is not None:
                                _tmux_restore(write, history, saved, geometry, alt, col, row)
                                write(modes)
                                paste = b'\x1b[?2004h' in modes
                                focus = b'\x1b[?1004h' in modes
                                history.clear()
                                saved.clear()
                        elif line.startswith(b'%error '):
                            raise ValueError
                        continue
                    prefix = b'%output ' + pane + b' '
                    if line.startswith(prefix):
                        chunk = pending + escapes.sub(unescape, line[len(prefix):])
                        tail = partial.search(chunk, max(0, len(chunk) - 5))
                        pending = tail[0] if tail else b''
                        live = queries.sub(b'', chunk[:tail.start()] if tail else chunk)
                        before = paste, focus
                        for code, state in input_modes.findall(mode_tail + live):
                            if code == b'2004':
                                paste = state == b'h'
                            else:
                                focus = state == b'h'
                        mode_tail = (mode_tail + live)[-7:]
                        if (paste, focus) != before:
                            bits = (b'p' if paste else b'') + (b'f' if focus else b'')
                            scope = b'-pq -t ' + pane if view else b'-gq'
                            commands += b'set-option ' + scope + b' @mossterm-input ' + (bits or b'none') + b'\n'
                        write(live)
                    elif view and line.startswith((b'%window-close ', b'%layout-change ', b'%unlinked-window-close ')):
                        # Other tabs can outlive this pane (including a split).
                        try:
                            if _ws_query(tmux, name, 'display-message', '-p', '-t', view, '#{pane_pid}') != str(target['pid']):
                                return 0
                        except subprocess.CalledProcessError:
                            return 0
                    elif line.startswith(b'%error '):
                        raise ValueError
            if 0 in readable:
                keys = os.read(0, 1024)
                if not keys:
                    return 0
                if view and not target['used']:
                    commands += b'set-option -p -t ' + pane + b' @moss-used 1\n'
                    target['used'] = True
                # Raw bytes only. No typed characters can become tmux commands.
                commands += b'send-keys -H -t ' + pane + b' ' + b' '.join(hexkeys[n] for n in keys) + b'\n'
            if tx in writable:
                del commands[:os.write(tx, commands)]
    except (OSError, ValueError, IndexError, subprocess.SubprocessError):
        write('\r\nMossTerm: 无法新建或接回持久终端，请在会话中心核对状态。\r\n'.encode())
        return 1
    finally:
        if ready_fd is not None:
            os.close(ready_fd)
        if client is not None:
            client.stdin.close()
            client.stdout.close()
            try:
                client.wait(timeout=1)
            except subprocess.TimeoutExpired:
                client.kill()
                client.wait()
        termios.tcsetattr(0, termios.TCSANOW, original)
