"""Verify the foreground image target on the PTY host. No command or prompt logging."""
import os
import re
import stat
import sys
import termios


def _cli_interactive(kind, args):
    # The executable may also be a batch tool. Reject subcommands even after
    # flags; in particular "codex -c ... exec" is never an attachment target.
    if any(a in ('--help', '-h', '--version', '-V') for a in args):
        return False
    if kind == 'codex':
        batch = {'a', 'agents', 'app-server', 'apply', 'archive', 'cloud', 'completion',
                 'debug', 'delete', 'doctor', 'e', 'exec', 'exec-server', 'features',
                 'help', 'login', 'logout', 'mcp', 'mcp-server', 'migrate-nfs-db',
                 'migrate-rollouts', 'plugin', 'queue', 'remote-control', 'review',
                 'sandbox', 'unarchive', 'update'}
    else:
        batch = {'auth', 'doctor', 'extensions', 'help', 'install', 'mcp', 'plugin',
                 'setup-token', 'skills', 'update', '--setup', '--init-only'}
        if any(a.split('=', 1)[0] in ('--print', '--prompt', '-p', '--output-format')
               or (a.startswith('-p') and not a.startswith('--')) for a in args):
            return False
        if kind == 'gemini' and args and not any(
                a.split('=', 1)[0] in ('-i', '--prompt-interactive') for a in args):
            # Positional Gemini prompts can be one-shot requests.
            return False
    return not any(a in batch for a in args)


def _cli_executable(path):
    name = os.path.basename(path)
    if re.fullmatch(r'codex(?:-(?:x86_64|aarch64)-(?:unknown-linux-(?:gnu|musl)|apple-darwin))?', name):
        return 'codex'
    if name in ('claude', 'gemini'):
        return name
    if re.search(r'/claude/versions/[0-9]+\.[0-9]+\.[0-9]+$', path):
        return 'claude'
    return None


def _cli_stat(pid):
    base = '/proc/%d/' % pid
    if os.stat(base).st_uid != os.geteuid():
        raise ValueError
    with open(base + 'stat', 'rb') as stream:
        fields = stream.read(4096).rsplit(b') ', 1)[1].split()
    # proc_pid_stat fields 3, 4..8 and 22 (starttime, stable across exec).
    if fields[0] in (b'T', b't', b'X', b'Z'):
        raise ValueError
    return (*map(int, fields[1:6]), int(fields[19]))


def _cli_tty(master, pane):
    if pane is None:
        return os.tcgetpgrp(master), termios.tcgetattr(master)[3], None
    # A tmux slave is not our controlling tty. Its session leader's tpgid
    # identifies the active job, whereas tcgetpgrp(master) sees only our relay.
    pid, path = pane['pid'], pane['tty']
    if not re.fullmatch(r'/dev/pts/[0-9]+', path) or int(pane['instance'].split('-')[2]) != pid:
        raise ValueError
    _, _, sid, dev, group, _ = _cli_stat(pid)
    fd = os.open(path, os.O_RDONLY | os.O_NOCTTY | os.O_NONBLOCK | os.O_NOFOLLOW)
    try:
        info = os.fstat(fd)
        if (sid != pid or not stat.S_ISCHR(info.st_mode) or info.st_uid != os.geteuid()
                or info.st_rdev != dev):
            raise ValueError
        return group, termios.tcgetattr(fd)[3], dev
    finally:
        os.close(fd)


def _cli_child(pid, group):
    try:
        with open('/proc/%d/task/%d/children' % (pid, pid), 'rb') as stream:
            children = stream.read(4096).split()
    except FileNotFoundError:
        # Kernels without CONFIG_CHECKPOINT_RESTORE lack the children file.
        # Keep the fallback bounded and check only directly related jobs.
        import time
        children = []
        deadline = time.monotonic() + .05
        with os.scandir('/proc') as entries:
            for entry in entries:
                if time.monotonic() >= deadline:
                    raise ValueError
                if entry.name.isdigit() and int(entry.name) != pid:
                    try:
                        if os.getpgid(int(entry.name)) == group and _cli_stat(int(entry.name))[0] == pid:
                            children.append(int(entry.name))
                    except ProcessLookupError:
                        continue
    # The managed app-server is in its own session. Only one child in the
    # foreground group may be the TUI; a pipeline/ambiguous job is rejected.
    child, = (int(p) for p in children if os.getpgid(int(p)) == group)
    return child


def _cli_hooked(pid, args, managed):
    root = os.getcwdb()
    base = '/proc/%d/' % pid
    try:
        if os.readlink(os.fsencode(base + 'cwd')) != root:
            return False
        with open(base + 'environ', 'rb') as stream:
            env = stream.read(131072).split(b'\0')[:-1]
        if b'MOSSLAB_PROJECT_ROOT=' + root not in env:
            return False
        for idx, arg in enumerate(args):
            if arg in ('-C', '--cd') and args[idx + 1] != os.fsdecode(root):
                return False
            if arg.startswith(('--cd=', '-C=')) and arg.partition('=')[2] != os.fsdecode(root):
                return False
        return b'MOSSLAB_CODEX_HOOK=1' in env or (managed and '--remote' in args)
    except (OSError, IndexError):
        return False


def _cli_linux(master, pane):
    group, flags, device = _cli_tty(master, pane)
    if group <= 0 or flags & (termios.ICANON | termios.ECHO):
        return None
    pid = group
    chain = []
    managed = False
    for _ in range(3):  # optional managed Python parent, npm launcher, native client
        base = '/proc/%d/' % pid
        parent, pgid, sid, dev, fg, start = _cli_stat(pid)
        if (pgid != group or fg != group or not dev or (chain and parent != chain[-1][0])
                or (pane and (dev != device or sid != pane['pid']))):
            return None
        exe = os.readlink(base + 'exe')
        app = os.path.basename(exe)
        kind = _cli_executable(exe)
        if not kind and app not in ('node', 'nodejs') and not (
                pane and re.fullmatch(r'python3(?:\.\d+)?', app)):
            return None
        if any(os.stat(base + 'fd/' + s).st_rdev != dev for s in ('0', '1')):
            return None
        chain.append((pid, start, exe))
        with open(base + 'cmdline', 'rb') as stream:
            cmd = stream.read(65537)
        if len(cmd) > 65536 or not cmd.endswith(b'\0'):
            return None
        args = [os.fsdecode(a) for a in cmd[:-1].split(b'\0')[1:]]
        if app in ('node', 'nodejs') and args:
            script = os.path.realpath(os.path.join(os.readlink(base + 'cwd'), args[0]))
            args = args[1:]
            if script.endswith('/@anthropic-ai/claude-code/cli.js'):
                kind = 'claude'
            elif script.endswith('/@google/gemini-cli/dist/index.js'):
                kind = 'gemini'
            elif os.path.basename(script) in ('codex', 'codex.js'):
                pid = _cli_child(pid, group)
                continue
        if not kind and pid == group and pane and args[:1] == ['-I']:
            relay = os.path.expanduser('~/.local/share/mosslab-mobile/wechat_tasks.py')
            managed = (args[1] == relay or
                       (args[1] == '-c' and 'sys.exit(run_managed(sys.argv[1:]))' in args[2]))
            if managed:
                pid = _cli_child(pid, group)
                continue
        if not kind or not _cli_interactive(kind, args):
            return None
        hooked = bool(kind == 'codex' and pane and pane.get('wechat')
                      and _cli_hooked(pid, args, managed))
        if _cli_tty(master, pane) != (group, flags, device) or _cli_stat(pid)[-1] != start:
            return None
        return kind, (pane['instance'] if pane else '', tuple(chain)), hooked
    return None


def _cli_darwin(master):
    # Local Mac terminals do not have /proc. Only accept a direct native
    # executable with a matching foreground job, owner and kernel lifetime.
    import ctypes
    import struct
    group = os.tcgetpgrp(master)
    if group <= 0 or termios.tcgetattr(master)[3] & (termios.ICANON | termios.ECHO):
        return None
    lib = ctypes.CDLL('/usr/lib/libproc.dylib')
    # Darwin proc_bsdinfo, PROC_PIDTBSDINFO = 3. Fail closed on ABI change.
    fmt = struct.Struct('=12I48x6I2Q')
    info = ctypes.create_string_buffer(fmt.size)
    if lib.proc_pidinfo(group, 3, ctypes.c_uint64(0), info, fmt.size) != fmt.size:
        return None
    fields = fmt.unpack(info.raw)
    if (fields[3] != group or fields[5] != os.geteuid() or fields[13] != group or
            fields[16] != group or not fields[15]):
        return None
    path = ctypes.create_string_buffer(4096)
    if lib.proc_pidpath(group, path, len(path)) <= 0:
        return None
    kind = _cli_executable(os.fsdecode(path.value))
    if not kind:
        return None
    # KERN_PROCARGS2 gives NUL-separated argv. Ignore everything after argc.
    mib = (ctypes.c_int * 3)(1, 49, group)
    data = ctypes.create_string_buffer(262144)
    length = ctypes.c_size_t(len(data))
    if ctypes.CDLL(None).sysctl(mib, 3, data, ctypes.byref(length), None, 0):
        return None
    argc, = struct.unpack_from('=i', data.raw)
    if not 0 < argc < 1024:
        return None
    argv = data.raw[4:length.value].partition(b'\0')[2].lstrip(b'\0').split(b'\0', argc)
    if len(argv) <= argc or not _cli_interactive(kind, list(map(os.fsdecode, argv[1:argc]))):
        return None
    if os.tcgetpgrp(master) == group:
        return kind, (group, fields[-2:], path.value), False
    return None


def foreground_cli(master, pane=None):
    """Return kind, ephemeral identity, hook launch evidence, or None on ambiguity."""
    try:
        if sys.platform.startswith('linux'):
            return _cli_linux(master, pane)
        if sys.platform == 'darwin' and pane is None:
            return _cli_darwin(master)
    except (OSError, ValueError, IndexError, KeyError, TypeError, AttributeError, termios.error):
        pass
    return None
