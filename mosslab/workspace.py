"""Project tmux protocol. Embedded verbatim in the PTY, inspection and approval helpers.

One private server and one named session per canonical SSH binding. The logical
lane is a pane option, never a tab ordinal, a tmux index or process title.
"""
import contextlib
import hashlib
import os
from pathlib import Path
import re
import stat
import subprocess
import time

WORKSPACE_LIMIT = 32


def workspace_name(root, slot):
    if not os.path.isabs(root) or not re.fullmatch('[0-9a-f]{16,32}', slot):
        raise ValueError('invalid workspace binding')
    return 'mosslab-ws-' + hashlib.sha256(os.fsencode(root) + b'\0' + slot.encode('ascii')).hexdigest()[:24]


def _ws_socket(name):
    uid = os.getuid()
    folder = Path(os.environ.get('TMUX_TMPDIR') or '/tmp') / ('tmux-%d' % uid)
    if not folder.is_absolute() or not re.fullmatch('mosslab-(?:ws-)?[0-9a-f]{24}', name):
        raise ValueError('invalid workspace address')
    try:
        parent = folder.lstat()
        if not stat.S_ISDIR(parent.st_mode) or parent.st_uid != uid or parent.st_mode & 7:
            raise PermissionError
        meta = (folder / name).lstat()
    except FileNotFoundError:
        return None
    if not stat.S_ISSOCK(meta.st_mode) or meta.st_uid != uid:
        raise PermissionError
    return (meta.st_dev, meta.st_ino)


def _ws_query(tmux, name, *args):
    return subprocess.check_output([tmux, '-L', name, '-f', '/dev/null', *args],
        stdin=subprocess.DEVNULL, stderr=subprocess.DEVNULL, timeout=2, cwd='/').decode('ascii').strip()


def _ws_live(tmux, name, *args):
    # Normal server shutdown can leave a stale socket. Do not mistake a slow,
    # inaccessible or unknown server for an available slot.
    if _ws_socket(name) is None:
        return ''
    try:
        return _ws_query(tmux, name, *args)
    except subprocess.CalledProcessError:
        path = Path(os.environ.get('TMUX_TMPDIR') or '/tmp') / ('tmux-%d' % os.getuid()) / name
        if _ws_stale(path):
            return ''
        raise


def _ws_stale(path):
    import errno
    import socket
    with socket.socket(socket.AF_UNIX, socket.SOCK_STREAM) as probe:
        probe.settimeout(.25)
        return probe.connect_ex(str(path)) in (errno.ECONNREFUSED, errno.ENOENT)


def workspace_clients(tmux, name):
    """Identify the pane each control client mirrors, independent of session focus."""
    result = []
    for line in _ws_query(tmux, name, 'list-clients', '-t', '=' + name,
                          '-F', '#{client_pid}|#{client_control_mode}').splitlines():
        pid, control = line.split('|')
        if not pid.isdigit() or control != '1':
            raise ValueError('unidentified tmux viewer')
        proc = Path('/proc') / pid
        if proc.stat().st_uid != os.getuid():
            raise PermissionError
        with (proc / 'environ').open('rb') as stream:
            values = [v.split(b'=', 1)[1].decode('ascii') for v in stream.read(262144).split(b'\0')
                      if v.startswith(b'MOSSLAB_VIEW_PANE=')]
        if len(values) != 1 or not re.fullmatch('%[0-9]+', values[0]):
            raise ValueError('ambiguous tmux viewer')
        result.extend(values)
    return result


def workspace_panes(tmux, name):
    meta = _ws_socket(name)
    if meta is None:
        return []
    fields = ('session_name', 'pid', 'session_id', 'session_created', 'session_attached',
              'window_id', 'pane_id', 'pane_pid', '@moss-lane', '@moss-shell', '@moss-wechat',
              'pane_left', 'pane_top', 'pane_width', 'pane_height', 'pane_dead', '@moss-used')
    rows = _ws_live(tmux, name, 'list-panes', '-s', '-t', '=' + name, '-F',
                    '|'.join('#{%s}' % field for field in fields))
    if not rows:
        return []
    viewers = workspace_clients(tmux, name)
    seen, panes = set(), []
    for line in rows.splitlines():
        (session, server, sid, created, attached, window, pane, pid, lane, shell,
         wechat, left, top, width, height, dead, used) = line.split('|')
        if (session != name or not re.fullmatch(r'\$[0-9]+', sid)
                or not re.fullmatch('@[0-9]+', window) or not re.fullmatch('%[0-9]+', pane)
                or not all(v.isdigit() for v in (server, created, attached, pid, lane, left, top, width, height))
                or int(lane) >= WORKSPACE_LIMIT or int(lane) in seen or dead != '0'
                or shell not in ('1', '0') or wechat not in ('1', '0')
                or int(attached) != len(viewers)):
            raise ValueError('inconsistent workspace snapshot')
        seen.add(int(lane))
        panes.append(dict(lane=int(lane), pid=int(pid), created=int(created), server=server, sid=sid,
                          window=window, pane=pane, attached=pane in viewers, clients=viewers.count(pane),
                          shell=shell == '1', wechat=wechat == '1', used=used != '0',
                          left=int(left), top=int(top), width=int(width), height=int(height),
                          instance='%d-%d-%s-%s' % (*meta, pid, created), workspace=True, legacy=False, managed=False))
    if _ws_socket(name) != meta or not set(viewers).issubset(p['pane'] for p in panes):
        raise ValueError('workspace changed')
    return sorted(panes, key=lambda p: p['lane'])


@contextlib.contextmanager
def workspace_lock():
    """Serialize pane allocation, attach verification and explicit release.

    Called only inside the checked private .mosslab/tmux directory. A directory
    lock needs no persistent file, and is dropped on client launch failure.
    """
    import fcntl
    fd = os.open('.', os.O_DIRECTORY | os.O_RDONLY | os.O_NOFOLLOW)
    try:
        meta = os.fstat(fd)
        if meta.st_uid != os.getuid() or meta.st_mode & 0o077:
            raise PermissionError
        end = time.monotonic() + 4
        while True:
            try:
                fcntl.flock(fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
                break
            except BlockingIOError:
                if time.monotonic() > end:
                    raise TimeoutError
                time.sleep(.025)
        yield
    finally:
        os.close(fd)


def workspace_resize(tmux, name, target, cols, rows):
    # Caller holds workspace_lock. A split xterm reports its own cells only.
    # Resize the containing window by the difference, then place the divider.
    pane = target['pane']
    result = _ws_query(tmux, name, 'display-message', '-p', '-t', pane,
        '#{pane_pid}|#{window_width}|#{window_height}|#{pane_width}|#{pane_height}')
    pid, width, height, x, y = map(int, result.split('|'))
    if pid != target['pid'] or cols <= 0 or rows <= 0 or (x, y) == (cols, rows):
        return
    args = ['resize-window', '-t', pane, '-x', str(width - x + cols), '-y', str(height - y + rows)]
    if x < width or y < height:
        args.extend([';', 'resize-pane', '-t', pane])
        if x < width:
            args.extend(['-x', str(cols)])
        if y < height:
            args.extend(['-y', str(rows)])
    _ws_query(tmux, name, *args)


def _workspace_pristine(p):
    # No user input since launch, and a quiescent interactive shell with
    # no foreground, stopped or background children. Uncertainty means keep.
    if p['used'] or not p['shell'] or (p['wechat'] and not p['lane']):
        return False
    return idle_shell(p['pid'])


def idle_shell(pid, parent=None):
    proc = Path('/proc') / str(pid)
    if proc.stat().st_uid != os.getuid() or (proc / 'exe').resolve(strict=True).name not in ('bash', 'zsh'):
        return False
    fields = (proc / 'stat').read_bytes().rsplit(b') ', 1)[-1].split()
    if fields[0] != b'S' or any(int(fields[i]) != pid for i in (2, 3, 5)):
        return False
    if parent is not None:
        # Legacy cleanup checks the whole process session separately.
        if int(fields[1]) != parent:
            return False
    elif (proc / 'task' / str(pid) / 'children').read_bytes().strip():
        return False
    return (proc / 'wchan').read_text().strip() in ('wait_woken', 'do_select', 'do_poll', 'n_tty_read',
                                                      'poll_schedule_timeout.constprop.0', 'poll_schedule_timeout')


def enter_workspace_lock_dir(root):
    # Never follow links or create directories while ending a terminal.
    flags = os.O_DIRECTORY | os.O_RDONLY | os.O_NOFOLLOW
    base = os.open(os.path.join(root, '.mosslab'), flags)
    try:
        folder = os.open('tmux', flags, dir_fd=base)
        try:
            os.fchdir(folder)
        finally:
            os.close(folder)
    finally:
        os.close(base)


def workspace_release(tmux, root, slot, lane, instance, force):
    """Never signal a process, kill a session, or target a recycled lane."""
    name = workspace_name(root, slot)
    if not tmux or type(force) is not bool or not isinstance(instance, str):
        return dict(released=False, reason='unknown')
    def current():
        return next((p for p in workspace_panes(tmux, name)
                     if p['instance'] == instance and p['lane'] == lane), None)
    enter_workspace_lock_dir(root)
    with workspace_lock():
        # Allow the closing WebSocket's SSH client to finish detaching.
        for i in range(7):
            found = current()
            if not found:
                return dict(released=False, reason='changed')
            if not found['attached']:
                break
            time.sleep(.07)
        if found['attached']:
            return dict(released=False, reason='attached')
        if not force:
            if not _workspace_pristine(found):
                return dict(released=False, reason='protected')
            time.sleep(.1)
        confirm = current()
        if not confirm or confirm != found or (not force and not _workspace_pristine(confirm)):
            return dict(released=False, reason='busy')
        # tmux resolves the immutable pane id and rechecks the PID in its own queue.
        target = found['pane']
        result = _ws_query(tmux, name, 'if-shell', '-F', '-t', target,
                           '#{==:#{pane_pid},%d}' % found['pid'],
                           'kill-pane -t ' + target, 'display-message -p changed')
        return dict(released=not result, reason='changed' if result else '')
