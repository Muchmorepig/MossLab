"""Ephemeral Linux PTY for the native client. Sent on stdin, never installed."""
import base64
from contextlib import contextmanager
import errno
import fcntl
import hashlib
import json
import os
import pty
import re
import secrets
import select
import shlex
import shutil
import signal
import struct
import subprocess
import sys
import termios
import time

CONTROL = 1 << 31
MIB = 1024 * 1024


def control(output, value):
    body = json.dumps(value, ensure_ascii=False).encode()
    if len(body) > 2 * MIB + 128 and "scrollback" in value:
        # Quoted text alone may need nearly the entire MLPTY2 frame.
        value["scrollback"].pop("styles", None)
        body = json.dumps(value, ensure_ascii=False).encode()
    output.extend(struct.pack(">I", CONTROL | len(body)))
    output.extend(body)


@contextmanager
def project_directory(name, parent=None):
    # The relay stays in the bound project root, independently of the PTY.
    # Open each component separately so a symlink cannot redirect the upload.
    try:
        os.mkdir(name, 0o700, dir_fd=parent)
        created = True
    except FileExistsError:
        created = False
    fd = os.open(name, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW, dir_fd=parent)
    try:
        yield fd, created
    finally:
        os.close(fd)


def save_image(data, fmt):
    name = time.strftime("%Y%m%d-%H%M%S-") + secrets.token_hex(8) + "." + fmt
    with project_directory(".mosslab") as (root, _), project_directory("images", root) as (folder, new):
        def create(filename):
            flags = os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW
            return os.fdopen(os.open(filename, flags, 0o600, dir_fd=folder), "wb")

        # Keep screenshots out of git add without changing existing project rules.
        if new:
            with create(".gitignore") as ignore:
                ignore.write(b"*\n")
        # Publish only a complete file. Linking never replaces an existing image.
        part = "." + name + ".part"
        file = create(part)
        try:
            with file:
                file.write(data)
            try:
                os.link(part, name, src_dir_fd=folder, dst_dir_fd=folder, follow_symlinks=False)
            except OSError as exc:
                if exc.errno not in (errno.EOPNOTSUPP, errno.EPERM, errno.ENOSYS):
                    raise
                # Some network mounts lack hard links. Reserve our own name
                # exclusively before replacing it with the completed upload.
                create(name).close()
                try:
                    os.replace(part, name, src_dir_fd=folder, dst_dir_fd=folder)
                except BaseException:
                    os.unlink(name, dir_fd=folder)
                    raise
                part = None
        finally:
            if part:
                os.unlink(part, dir_fd=folder)
    return ".mosslab/images/" + name


class NotCodex(ValueError):
    pass


def process_info(pid, group):
    """Match the actual executable and lifetime, never an editable title or argv[0]."""
    base = "/proc/%d/" % pid
    with open(base + "stat", "rb") as stream:
        fields = stream.read(4096).rsplit(b") ", 1)[1].split()
    # Linux proc_pid_stat fields 3 onward. Require a live process in the
    # terminal's foreground group, with both stdin and stdout on its tty.
    if (fields[0] in (b"T", b"t", b"X", b"Z") or int(fields[2]) != group
            or int(fields[5]) != group or os.stat(base).st_uid != os.geteuid()
            or not int(fields[4]) or any(os.stat(base + "fd/" + n).st_rdev != int(fields[4])
                                         for n in ("0", "1"))):
        raise NotCodex
    exe = os.path.basename(os.readlink(base + "exe"))
    with open(base + "cmdline", "rb") as stream:
        args = stream.read(8192).split(b"\0", 2)
    return (pid, fields[19], exe), int(fields[1]), args[1]


def launcher_children(group):
    # Node normally launches the native binary directly from its main thread.
    try:
        with open("/proc/%d/task/%d/children" % (group, group), "rb") as stream:
            return [int(n) for n in stream.read(4096).split()]
    except FileNotFoundError:
        # Kernels without CONFIG_CHECKPOINT_RESTORE lack the children file.
        # Only a manual npm paste can take this bounded fallback.
        children = []
        until = time.monotonic() + .1
        with os.scandir("/proc") as entries:
            for entry in entries:
                if time.monotonic() >= until:
                    raise NotCodex
                if entry.name.isdigit() and int(entry.name) != group:
                    try:
                        if os.getpgid(int(entry.name)) == group:
                            children.append(int(entry.name))
                    except ProcessLookupError:
                        pass
        return children


def foreground_codex(master):
    # Invoked on explicit image actions only. An ordinary prompt, pipe,
    # background job or inaccessible process must never enable a paste.
    try:
        group = os.tcgetpgrp(master)
        if group <= 0 or termios.tcgetattr(master)[3] & (termios.ICANON | termios.ECHO):
            raise NotCodex
        leader, _, arg = process_info(group, group)
        native = leader
        if leader[2] in ("node", "nodejs") and os.path.basename(arg) in (b"codex", b"codex.js"):
            children = launcher_children(group)
            if len(children) != 1:
                raise NotCodex
            native, parent, arg = process_info(children[0], group)
            if parent != group:
                raise NotCodex
        if (not re.fullmatch(r"codex(?:-(?:x86_64|aarch64)-unknown-linux-(?:gnu|musl))?", native[2])
                or arg in (b"exec", b"e", b"review", b"app-server", b"mcp-server", b"login", b"logout",
                           b"mcp", b"completion", b"sandbox", b"apply", b"cloud", b"debug")
                or os.tcgetpgrp(master) != group):
            raise NotCodex
        return leader, native
    except (OSError, ValueError, IndexError, termios.error):
        raise NotCodex from None


def saved_identity(path):
    if os.path.realpath(path) != path:
        raise NotCodex
    info = os.stat(path, follow_symlinks=False)
    return info.st_dev, info.st_ino, info.st_size, info.st_mtime_ns


class Images:
    """One bounded upload at a time. A shell needs a fresh foreground probe."""
    def __init__(self, mode, master, tracking=False, pane=None, disabled=False):
        self.tracking = tracking
        self.reported = None
        self.generation = 0
        self.pane = pane
        self.disabled = disabled
        self.shell = mode not in ("codex", "resume", "fork")
        self.master = master
        self.number = self.target = self.saved = None
        self.expires = 0
        self.total = self.count = 0
        self.pending = None
        self.data = bytearray()

    def cancel(self, number):
        if number == self.number:
            self.number = self.target = self.saved = None
        if self.pending and self.pending[0] == number:
            self.pending = None
            self.data.clear()

    def foreground(self):
        if self.disabled:
            raise NotCodex
        if self.tracking:
            target = foreground_cli(self.master, self.pane)
            if target is None:
                raise NotCodex
            return target
        return foreground_codex(self.master)

    def check(self):
        if time.monotonic() >= self.expires or self.foreground() != self.target:
            raise NotCodex

    def insert(self, image):
        # The client selects an upload ID, never a path. Validate the exact
        # saved file again, even if the shell has cd'd into a subdirectory.
        path, identity = self.saved
        context = image.get("context", "")
        if (not isinstance(context, str) or (context and not context.isprintable())
                or not path.isprintable() or saved_identity(path) != identity):
            raise NotCodex
        self.paste(path, context)

    def insert_tree(self, relative):
        # The file tree can supply only a literal project-relative name.
        # Resolve it on this PTY's host, independently of the CLI's cwd.
        if (not self.tracking or self.target[0] != "codex" or self.saved or self.pending
                or not isinstance(relative, str) or len(relative) > 4096
                or any(not part or part.startswith(".") for part in relative.split("/"))):
            raise NotCodex
        path = os.path.abspath(relative)
        if (not path.isprintable() or os.path.realpath(path) != path
                or not (os.path.isfile(path) or os.path.isdir(path))):
            raise NotCodex
        self.paste(path)

    def paste(self, path, context=""):
        # Codex parses a pasted path as one shell word: a literal space
        # otherwise turns the entire path into draft text, not an attachment.
        payload = b"".join(b"\x1b[200~" + text.encode() + b"\x1b[201~"
                           for text in (shlex.quote(path), context) if text)
        if len(payload) > 4095:
            raise NotCodex
        # Recheck immediately before a single nonblocking write. Do not put
        # any remainder in the keyboard queue for a subsequent foreground job.
        self.check()
        if os.write(self.master, payload) != len(payload):
            raise NotCodex

    def receive(self, image, output, keys):
        try:
            number = image["id"]
        except (TypeError, KeyError):
            return
        if type(number) is not int or not 0 < number < CONTROL:
            return
        if image.get("cancel") is True:
            self.cancel(number)
            return
        if self.number and time.monotonic() >= self.expires:
            self.cancel(self.number)
        try:
            if self.shell:
                if image.get("probe") is True:
                    fields = {"id", "probe", "generation"} if self.tracking else {"id", "probe"}
                    if self.number or keys or set(image) != fields:
                        raise NotCodex
                    target = self.foreground()
                    # Compare both the client's last observation and the live
                    # PTY. A replacement job can start between two polls.
                    if self.tracking and (type(image["generation"]) is not int
                                          or image["generation"] != self.generation
                                          or target != self.reported):
                        raise NotCodex
                    self.target = target
                    self.number = number
                    self.expires = time.monotonic() + 90
                    control(output, {"image": {"id": number, "ready": True}})
                    return
                if image.get("insert") is True:
                    if number != self.number or keys:
                        raise NotCodex
                    if set(image) == {"id", "insert", "tree"}:
                        self.insert_tree(image["tree"])
                    elif self.saved and not image.keys() - {"id", "insert", "context"}:
                        self.insert(image)
                    else:
                        raise NotCodex
                    self.cancel(number)
                    control(output, {"image": {"id": number, "inserted": True}})
                    return
                if (number != self.number or self.saved
                        or image.keys() - {"id", "format", "size", "offset", "data"}):
                    raise ValueError
                self.check()
            path = self.append(number, image)
            if path is None:
                return
            reply = {"id": number, "path": path}
            if self.shell:
                absolute = os.path.abspath(path)
                self.saved = absolute, saved_identity(absolute)
                self.expires = time.monotonic() + 10
                self.pending = None
                self.data.clear()
                control(output, {"image": reply})
                return
        except (ValueError, TypeError, KeyError, OSError) as exc:
            reply = {"id": number, "error": True}
            if isinstance(exc, NotCodex) or (self.shell and image.get("insert") is True):
                reply["reason"] = "notCodex"
        self.cancel(number)
        control(output, {"image": reply})

    def append(self, number, image):
        fmt, size, offset = image["format"], image["size"], image["offset"]
        if offset == 0 and not self.shell:
            self.cancel(number)
        if (fmt not in ("png", "jpg", "webp")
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
        if self.shell:
            self.check()
        path = save_image(self.data, fmt)
        self.total += size
        self.count += 1
        return path


# The SSH channel is a binary pipe, not another terminal. Only the remote PTY
# handles line discipline, signals, UTF-8 input and full-screen applications.
def resize(fd, rows, cols):
    fcntl.ioctl(fd, termios.TIOCSWINSZ, struct.pack("HHHH", rows, cols, 0, 0))


# Consume string controls (including OSC 8 URLs) through BEL/ST or EOF.
# Only SGR is interpreted. Never forward CSI, escape bytes or other controls.
ESCAPE = re.compile(
    r"(?:\x1b[]PX^_]|[\x90\x98\x9d-\x9f]).*?(?:\x1b\\|[\x07\x9c]|\Z)"
    r"|(?:\x1b\[|\x9b)([0-?]*[ -/]*)([@-~]?)"
    r"|\x1b[ -/]*[0-~]?|[\x00-\x08\x0b-\x1f\x7f-\x9f]", re.DOTALL)
SGR_FLAGS = {1: 1, 2: 8, 3: 2, 4: 4, 9: 16, 21: 4}
SGR_CLEAR = {22: 1 | 8, 23: 2, 24: 4, 29: 16}


def sgr(params, flags, fg):
    if len(params) > 128 or not re.fullmatch("[0-9;:]*", params):
        return flags, fg
    codes = iter(params.split(";"))
    for token in codes:
        code, *sub = token.split(":")
        n = int(code or 0)
        if n == 0:
            flags, fg = 0, -1
        elif n == 4 and sub == ["0"]:
            flags &= ~4
        elif n in SGR_FLAGS:
            flags |= SGR_FLAGS[n]
        elif n in SGR_CLEAR:
            flags &= ~SGR_CLEAR[n]
        elif n == 39:
            fg = -1
        elif 30 <= n <= 37 or 90 <= n <= 97:
            fg = n - (30 if n < 90 else 82)
        elif n in (38, 48, 58):
            # Consume background/underline colours too, so their channels
            # cannot be mistaken for independent style codes.
            values = iter(sub) if sub else codes
            mode = next(values, "")
            if mode not in ("2", "5"):
                break
            if mode == "2" and len(sub) == 5:
                next(values)  # optional colour space in 38:2::r:g:b
            parts = [next(values, "") for _ in range(3 if mode == "2" else 1)]
            if n == 38 and all(p and int(p) <= 255 for p in parts):
                color = int.from_bytes(bytes(map(int, parts)), "big")
                fg = color + (256 if mode == "2" else 0)
    return flags, fg


def scrollback_reply(number, tail):
    if len(tail) > MIB:
        tail = tail.partition(b"\n")[2]
    text = tail.decode("utf-8", "replace")
    chunks, styles = [], []
    flags = offset = start = 0
    fg = -1

    def append(chunk):
        nonlocal offset, styles
        if not chunk:
            return
        chunks.append(chunk)
        if styles is None:
            return
        end = offset + len(chunk.encode("utf-16-le")) // 2
        if flags or fg != -1:
            if styles and styles[-1][1:] == [offset, flags, fg]:
                styles[-1][1] = end
            elif len(styles) < 4096:
                styles.append([offset, end, flags, fg])
            else:
                styles = None
        offset = end

    for match in ESCAPE.finditer(text):
        append(text[start:match.start()])
        if styles is not None and match[2] == "m":
            flags, fg = sgr(match[1], flags, fg)
        start = match.end()
    append(text[start:])
    text = "".join(chunks)
    # Replacement decoding can expand invalid UTF-8 beyond the byte limit.
    raw = text.encode()
    if len(raw) > MIB:
        text = raw[-MIB - 1:].partition(b"\n")[2].decode()
        if styles:
            skip = offset - len(text.encode("utf-16-le")) // 2
            styles = [[max(0, a - skip), b - skip, f, c] for a, b, f, c in styles if b > skip]
    reply = {"id": number, "text": text}
    if styles:
        reply["styles"] = styles
    return reply


class Scrollback:
    """One read-only tmux client, polled alongside the PTY and never attached."""
    def __init__(self, config):
        self.name = self.job = None
        self.next_request = 0
        self.tail = bytearray()
        slot, lane = config.get("slot"), config.get("lane", 0)
        if (config.get("persistent") is True and config["mode"] in ("codex", "resume", "fork")
                and isinstance(slot, str) and re.fullmatch("[0-9a-f]{16,32}", slot)
                and type(lane) is int and 0 <= lane < 5):
            client = shutil.which("tmux")
            if client and os.path.isabs(client):
                self.name = tmux_name(slot, lane)
                self.client = client

    def request(self, request, output):
        number = request.get("id") if isinstance(request, dict) else None
        if type(number) is not int or not 0 < number < 2**53:
            return
        now = time.monotonic()
        if self.name and not self.job and now >= self.next_request and len(output) < 131072:
            self.next_request = now + 0.35
            # This Linux relay is single-threaded. Prepare only the child,
            # with the same private log cwd, environment and umask as launch.
            try:
                self.job = subprocess.Popen(
                    [self.client, "-L", self.name, "-f", "/dev/null",
                     "capture-pane", "-p", "-e", "-S", "-2000", "-t", "=" + self.name + ":"],
                    stdin=subprocess.DEVNULL, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL,
                    preexec_fn=prepare_tmux, bufsize=0)
                self.number = number
                self.deadline = now + 2
                return
            except (OSError, subprocess.SubprocessError):
                pass
        control(output, {"scrollback": {"id": number, "error": True}})

    def close(self):
        if self.job:
            self.job.stdout.close()
            if self.job.poll() is None:
                self.job.kill()
            self.job.wait()
            self.job = None
            self.tail.clear()

    def poll(self, readable, output):
        if not self.job:
            return
        reply = {"id": self.number, "error": True}
        if time.monotonic() < self.deadline:
            if self.job.stdout not in readable:
                return
            try:
                chunk = os.read(self.job.stdout.fileno(), 65536)
                if chunk:
                    # Retain one extra byte to detect a whole line at the boundary.
                    self.tail.extend(chunk)
                    del self.tail[:-MIB - 1]
                    return
                if self.job.wait(timeout=0.05) == 0:
                    reply = scrollback_reply(self.number, self.tail)
            except (OSError, subprocess.TimeoutExpired):
                pass
        self.close()
        control(output, {"scrollback": reply})


def relay(master, images, history):
    # Input: big-endian u32 length + bytes, or a zero length + u16 rows/cols.
    # Output: u32 byte count + raw terminal data. A zero count asks the
    # client to close stdin after the last bytes, before the SSH channel exits.
    # In both directions a set high bit marks a separate JSON control frame.
    inbound, keys, output = bytearray(), bytearray(), bytearray()
    probe_at = 0
    if images.pane and images.tracking:
        channel = {k: images.pane[k] for k in ("instance", "lane", "shell", "wechat")}
        channel["workspace"] = images.pane.get("workspace") is True
        control(output, {"channel": channel})
    os.set_blocking(master, False)
    os.set_blocking(1, False)
    while True:
        reads, writes = [], []
        timeout = None
        if images.tracking and not images.disabled and len(output) < 65536:
            now = time.monotonic()
            if now >= probe_at:
                current = foreground_cli(master, images.pane)
                if current != images.reported:
                    if images.number:
                        images.cancel(images.number)
                    images.reported = current
                    images.generation += 1
                    control(output, {"foreground": {"cli": current[0] if current else "",
                                                    "hooked": bool(current and current[2]),
                                                    "generation": images.generation}})
                probe_at = now + 0.35
            timeout = max(0, probe_at - now)
        # Keep accepting keystrokes under PTY backpressure. Only control
        # replies can grow output beyond the 64 KiB + one PTY read below.
        if len(keys) < 65536 and len(output) < (2 * MIB + 262144 if history.name else 131072):
            reads.append(0)
        if len(output) < 65536:
            reads.append(master)
        if keys:
            writes.append(master)
        if output:
            writes.append(1)
        if history.job:
            reads.append(history.job.stdout)
            left = max(0, history.deadline - time.monotonic())
            timeout = left if timeout is None else min(left, timeout)
        if images.number:
            # Release abandoned uploads even when the terminal is idle. This
            # is a single deadline, not a periodic scan of foreground jobs.
            left = max(0, images.expires - time.monotonic())
            timeout = left if timeout is None else min(timeout, left)
        readable, writable, _ = select.select(reads, writes, [], timeout)
        if images.number and time.monotonic() >= images.expires:
            images.cancel(images.number)
        history.poll(readable, output)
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
                    try:
                        message = json.loads(inbound[4:end].decode("utf-8"))
                    except (ValueError, RecursionError):
                        message = None
                    if isinstance(message, dict):
                        if "scrollback" in message:
                            history.request(message["scrollback"], output)
                        elif "image" in message:
                            images.receive(message["image"], output, keys)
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


def launch_error(message):
    # The parent has already started MLPTY2. Errors must travel through the PTY.
    os.write(2, ("MossLab: " + message + "\n").encode("utf-8"))
    os._exit(1)


def wechat_override():
    # Keep the hook identity stable across projects. Codex still controls hook
    # review/trust. The hook gets the project and slot from the environment.
    script = os.path.expanduser("~/.local/share/mosslab-mobile/approval.py")
    if not os.path.isabs(script):
        launch_error("微信审批需要有效的远程 HOME 目录。")
    command = "python3 -I " + shlex.quote(script) + " hook"
    return ('hooks.PermissionRequest=[{matcher="^(Bash|apply_patch)$",hooks=[{type="command",command='
            + json.dumps(command, ensure_ascii=False) + ',timeout=330}]}]')


def tmux_log_directory():
    # tmux writes its own diagnostic logs relative to its process cwd. Only the
    # PTY child changes directory; the parent still handles project attachments.
    try:
        with project_directory(".mosslab") as (root, _), project_directory("tmux", root) as (folder, new):
            st = os.fstat(folder)
            if st.st_uid != os.getuid() or st.st_mode & 0o077:
                launch_error("请确认 .mosslab/tmux 归当前用户所有，且权限为 0700。")
            if new:
                flags = os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW
                with os.fdopen(os.open(".gitignore", flags, 0o600, dir_fd=folder), "wb") as ignore:
                    ignore.write(b"*\n")
            os.fchdir(folder)
            os.environ["PWD"] = os.getcwd()
    except OSError:
        launch_error("无法打开 .mosslab/tmux，请检查课题目录的写入权限与符号链接。")


def tmux_name(slot, lane):
    # A private server per (canonical project, slot) avoids picking up another
    # project's server environment or changing the user's default tmux server.
    key = os.getcwdb() + b"\0" + slot.encode("ascii")
    if lane:
        key += b"\0" + str(lane).encode("ascii")
    return "mosslab-" + hashlib.sha256(key).hexdigest()[:24]


def prepare_tmux():
    os.environ.pop("TMUX", None)
    os.environ.pop("TMUX_PANE", None)
    # Restrict tmux-created logs without changing the user's shell/Codex umask.
    mask = os.umask(0o077)
    tmux_log_directory()
    return mask


def workspace_create(tmux, name, argv, lane, shell, wechat, existing, split):
    """Create only a new pane. Never use -k or a tmux default session."""
    cols, rows = os.get_terminal_size(0)
    cols, rows = str(cols or 80), str(rows or 24)
    if split:
        parent = next((p for p in existing if p['instance'] == split.get('instance')), None)
        if not parent or split.get('axis') not in ('x', 'y') or parent['clients'] != 1:
            raise ValueError('split parent changed')
        action = ['split-window', '-h' if split['axis'] == 'x' else '-v', '-d', '-t', parent['pane']]
    elif existing:
        indices = _ws_query(tmux, name, 'list-windows', '-t', '=' + name, '-F', '#{window_index}').splitlines()
        number = next(n for n in range(WORKSPACE_LIMIT) if str(n) not in indices)
        action = ['new-window', '-d', '-t', name + ':' + str(number)]
    else:
        action = ['new-session', '-d', '-s', name, '-x', cols, '-y', rows]
    # A later window must not inherit the first window's hook flag, lane,
    # managed mode or account identity from the tmux server environment.
    action += ['-P', '-F', '#{pane_id}', '-c', '#{MOSSLAB_PROJECT_ROOT}']
    for key in ('MOSSLAB_PROJECT_ROOT', 'MOSSLAB_SLOT', 'MOSSLAB_LANE', 'MOSSLAB_SHELL',
                'MOSSLAB_WECHAT', 'MOSSLAB_CODEX_HOOK'):
        action += ['-e', key + '=' + os.environ.get(key, '')]
    pane = subprocess.check_output([tmux, '-L', name, '-f', '/dev/null', *action, '--', *argv],
        stdin=subprocess.DEVNULL, stderr=subprocess.DEVNULL, timeout=4).decode('ascii').strip()
    if not re.fullmatch('%[0-9]+', pane):
        raise ValueError
    options = []
    if not existing:
        for scope, key, value in (('-g', 'status', 'off'), ('-g', 'prefix', 'None'),
                                  ('-g', 'mouse', 'on'), ('-s', 'escape-time', '30')):
            options += ['set-option', scope, key, value, ';']
    for key, value in [('lane', lane), ('shell', int(shell)), ('wechat', int(wechat)), ('used', 0)]:
        options += ['set-option', '-p', '-t', pane, '@moss-' + key, str(value), ';']
    if not split:
        # resize-window selects manual sizing for this window. Setting it
        # globally can crash tmux 3.4 as it computes sizes for a new window.
        options += ['resize-window', '-t', pane, '-x', cols, '-y', rows, ';']
    _ws_query(tmux, name, *options[:-1])
    return next(p for p in workspace_panes(tmux, name) if p['pane'] == pane and p['lane'] == lane)


def workspace_launch(tmux, root, slot, lane, intent, expected, argv, shell, wechat, mask, ready_fd, split):
    """Resolve identity in the canonical project before handing any bytes to xterm."""
    name = workspace_name(root, slot)
    key = os.fsencode(root) + b'\0' + slot.encode('ascii')
    def previous(i):
        suffix = b'\0' + str(i).encode('ascii') if i else b''
        return 'mosslab-' + hashlib.sha256(key + suffix).hexdigest()[:24]

    with contextlib.ExitStack() as stack:
        stack.enter_context(workspace_lock())
        if intent == 'attach' and lane < 5:
            # Legacy sockets never move. A worker can still explicitly rejoin
            # its exact old instance while a new workspace exists beside it.
            old = previous(lane)
            prefix = _ws_socket(old)
            if prefix and expected and expected.startswith('%d-%d-' % prefix):
                stack.close()
                return run_tmux_control(tmux, old, None, ready_fd, expected)
        panes = workspace_panes(tmux, name)
        if intent == 'attach':
            target = next((p for p in panes if p['lane'] == lane and p['instance'] == expected), None)
            if not target or target['shell'] != bool(shell):
                raise ValueError('stale workspace pane')
        else:
            occupied = {p['lane'] for p in panes}
            # Never reuse an unverified old slot. In particular the WeChat
            # relay must not acquire a second primary while lane zero lives.
            for i in range(5):
                old = previous(i)
                try:
                    if _ws_live(tmux, old, 'list-sessions', '-F', '#{session_name}'):
                        occupied.add(i)
                except (OSError, ValueError, subprocess.SubprocessError):
                    occupied.add(i)
            if lane in occupied:
                if not shell:
                    raise ValueError('lane already reserved')
                lane = next((i for i in range(WORKSPACE_LIMIT) if i not in occupied), None)
                if lane is None:
                    launch_error('当前课题已达窗口上限，请接回或结束不再需要的终端。')
            os.environ['MOSSLAB_LANE'] = str(lane)
            if shell:
                argv = shell_argv(shell, wechat_override() if wechat else None, lane)
            launch = 'umask "$1" && shift && exec "$@"'
            if wechat:
                launch = 'export MOSSLAB_TMUX="$TMUX" MOSSLAB_TMUX_PANE="$TMUX_PANE"; ' + launch
            argv = ['/bin/sh', '-c', launch, 'sh', f'{mask:04o}', *argv]
            target = workspace_create(tmux, name, argv, lane, bool(shell), wechat, panes, split)
        if target['clients'] == 0 and (intent == 'attach' or split):
            workspace_resize(tmux, name, target, *os.get_terminal_size(0))
        return run_tmux_control(tmux, name, None, ready_fd, target['instance'], target, stack.close)


def tmux_binary():
    path = os.pathsep.join(p for p in os.get_exec_path() if os.path.isabs(p))
    tmux = shutil.which("tmux", path=path)
    if not tmux:
        launch_error("远程服务器未找到 tmux。请安装 tmux 或关闭持久会话后重试。")
    return tmux


def persistent_codex(argv, slot, wechat, lane, intent, ready_fd=None, instance=None, shell=None, split=None):
    tmux = tmux_binary()
    name = tmux_name(slot, lane)
    os.environ["MOSSLAB_WECHAT"] = "1" if wechat else "0"
    root = os.getcwd()
    mask = prepare_tmux()
    if ready_fd is not None:
        try:
            sys.exit(workspace_launch(tmux, root, slot, lane, intent, instance, argv,
                                      shell, wechat, mask, ready_fd, split))
        except subprocess.CalledProcessError as problem:
            step = problem.cmd[5] if len(problem.cmd) > 5 else ''
            # Only the operation name may leave the relay, never shell arguments.
            label = step if step in ('new-session', 'new-window', 'split-window', 'list-panes',
                                     'list-clients', 'list-windows', 'resize-window', 'set-option') else 'tmux'
            launch_error("无法完成工作空间操作（" + label + "），请检查 tmux 版本和会话状态。")
        except (OSError, ValueError, StopIteration, subprocess.SubprocessError):
            launch_error("无法核对课题工作空间。原有任务已保留，请刷新后重新连接。")
    # Preserve pane identity if a CLI strips the standard TMUX variable
    # from the hook environment. Only trust it after checking the live server.
    launch = 'umask "$1" && shift && exec "$@"'
    if wechat:
        launch = 'export MOSSLAB_TMUX="$TMUX"; ' + launch
    argv = ["/bin/sh", "-c", launch, "sh", f"{mask:04o}", *argv]
    # The pane's -c is a tmux format. Look up the original directory once so
    # literal # sequences, spaces and shell metacharacters in paths stay data.
    # An explicit new launch must fail if another window won the race. A
    # reconnect must never start a new task if the original pane disappeared.
    args = [tmux, "-L", name, "-f", "/dev/null"]
    if intent == "attach":
        args += ["attach-session", "-t", "=" + name]
    else:
        args += ["new-session", *(["-A"] if intent == "auto" else []), "-s", name,
                 "-c", "#{MOSSLAB_PROJECT_ROOT}",
                 "--", *argv, ";", "set-option", "-g", "status", "off",
                 ";", "set-option", "-g", "prefix", "None",
                 ";", "set-option", "-s", "escape-time", "30"]
    if wechat:
        # Ordinary attach does not update this server environment variable.
        args += [";", "if-shell", "-F", "#{!=:#{MOSSLAB_WECHAT},1}",
                 'display-message -d 8000 "未检测到微信启动参数。请在当前操作完成后 /exit，再继续该会话。"']
    os.execv(tmux, args)


def main():
    config = json.loads(sys.stdin.buffer.readline())
    try:
        os.chdir(config["root"].encode("utf-8"))
    except OSError:
        os.write(1, b"NO_DIR\n")
        return 1
    unified = config.get("shellFirst") is True and "script" not in config
    mux = unified and config.get("persistent") is True
    reader, writer = os.pipe() if mux else (None, None)
    pid, master = pty.fork()
    if pid == 0:
        if mux:
            os.close(reader)
        resize(0, config["rows"], config["cols"])
        os.environ.update(TERM="xterm-256color", COLORTERM="truecolor", PWD=os.getcwd())
        shell = os.environ.get("SHELL") or "/bin/sh"
        if config["mode"] == "shell" and not mux:
            if "script" in config:
                # Only a script launch prepends the trusted editor helper.
                try:
                    launch_script(config["root"], config["script"])
                except ScriptChanged:
                    launch_error("文件已变化，请重新打开确认后再运行。")
                except FileNotFoundError:
                    launch_error("找不到脚本或解释器，请检查运行环境的 PATH。")
                except (ValueError, KeyError, TypeError, OSError):
                    launch_error("无法核对或启动脚本，请检查路径、内容与权限。")
            os.execl(shell, shell, "-i")
        # Interactive startup also loads tools installed from .bashrc / .zshrc.
        os.environ["MOSSLAB_PROJECT_ROOT"] = os.getcwd()
        persistent = config.get("persistent") is True
        wechat = config.get("wechat") is True
        slot = config.get("slot")
        lane = config.get("lane", 0)
        intent = config.get("intent", "auto")
        thread = config.get("thread")
        if type(lane) is not int or not 0 <= lane < (32 if mux else 5) or intent not in ("auto", "new", "attach"):
            launch_error("会话编号或连接方式无效。")
        if thread is not None and (intent != "new" or config["mode"] not in ("resume", "fork")
                or not isinstance(thread, str) or not re.fullmatch(
                    r"[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}", thread)):
            launch_error("历史会话标识无效。")
        if ((config["mode"] == "fork" and not thread)
                or (intent == "attach" and (not persistent or (config["mode"] != "codex" and not mux)))):
            launch_error("该会话无法接回，请刷新会话中心。")
        os.environ["MOSSLAB_LANE"] = str(lane)
        if persistent or wechat:
            if not isinstance(slot, str) or not re.fullmatch("[0-9a-f]{16,32}", slot):
                launch_error("无效的终端标识 (slot)，请重新打开此终端。")
            os.environ["MOSSLAB_SLOT"] = slot
        elif isinstance(slot, str) and re.fullmatch("[0-9a-f]{16,32}", slot):
            os.environ["MOSSLAB_SLOT"] = slot
        if mux:
            if intent == "attach" and not re.fullmatch(r"[0-9]+(?:-[0-9]+){3}", config.get("instance") or ""):
                launch_error("接回会话需要原实例标识，请刷新会话中心。")
            os.environ["MOSSLAB_SHELL"] = "1" if config["mode"] == "shell" else "0"
            if config["mode"] == "shell":
                persistent_codex(None, slot, wechat, lane, intent, writer, config.get("instance"),
                                 shell, config.get("split"))
        # Per-launch notification options only. Leave the user's approval
        # policy, sandbox and configuration files untouched. MossLab tracks
        # foreground/background itself, including in the same desktop window.
        # tmux filters OSC 9 and 7501. MossLab also listens for ordinary BEL.
        method = "bel" if persistent else "osc9"
        command = (
            ("set -- " if unified else "set -- --no-alt-screen ") +
            "-c 'tui.notifications=[\"approval-requested\"]' "
            f"-c 'tui.notification_method=\"{method}\"' "
            "-c 'tui.notification_condition=\"always\"' "
            '-C "$MOSSLAB_PROJECT_ROOT"'
        )
        if wechat:
            os.environ["MOSSLAB_CODEX_HOOK"] = "1"
            command += " -c " + shlex.quote(wechat_override())
        if config["mode"] in ("resume", "fork"):
            command += " " + config["mode"]
            if thread:
                command += " " + shlex.quote(thread)
        # Probe the same PATH as the eventual launch, after interactive shell
        # initialization. A CLI override already requires embedded mode. Opt in
        # explicitly on versions that advertise it to avoid the startup warning.
        # Keep the old invocation on old CLIs, missing utilities or a slow probe.
        command += (
            "; if help=$(timeout -k 1 3 codex --help </dev/null 2>/dev/null) "
            "&& printf '%s\\n' \"$help\" | grep -Eq '^[[:space:]]*--no-daemon([[:space:]]|$)' 2>/dev/null; "
            'then set -- --no-daemon "$@"; fi; '
        )
        # Keep project approvals available in every lane. Only the primary
        # may register the project-wide WeChat task socket.
        if persistent and config.get("managed") is True and intent != "attach":
            # Only the native backend supplies this embedded source. Keep the
            # tmux command short, independent of project files and PYTHONPATH.
            import zlib
            script = config.get("managedScript")
            if not isinstance(script, str) or not script:
                launch_error("缺少托管会话组件，请重新启动。")
            packed = base64.b64encode(zlib.compress(script.encode(), 9)).decode("ascii")
            program = ("import zlib,base64,sys;exec(zlib.decompress(base64.b64decode('"
                       + packed + "')));sys.exit(run_managed(sys.argv[1:]))")
            command += 'exec python3 -I -c ' + shlex.quote(program) + ' "$@"; '
        elif persistent and wechat and lane == 0:
            # Older remote installs and non-opted-in panes keep the normal CLI.
            command += ('relay="$HOME/.local/share/mosslab-mobile/wechat_tasks.py"; '
                        'if [ -f "$relay" ]; then exec python3 -I "$relay" "$@"; fi; ')
        command += 'exec codex "$@"'
        # Interpret the probe with /bin/sh even when the login shell is fish.
        argv = [shell, "-ic", "exec /bin/sh -c " + shlex.quote(command)]
        if persistent:
            persistent_codex(argv, slot, wechat, lane, intent, writer, config.get("instance"))
        os.execv(shell, argv)

    pane = None
    if mux:
        os.close(writer)
        try:
            if select.select([reader], [], [], 12)[0]:
                raw = os.read(reader, 4096)
                if raw:
                    pane = json.loads(raw)
        finally:
            os.close(reader)
    tracking = unified and config.get("trackCli") is True
    images = Images("shell" if tracking else config["mode"], master, tracking, pane,
                    "script" in config or (mux and pane is None))
    history = Scrollback({} if unified else config)
    # Unwind any in-progress file write when SSH signals a disconnection.
    for sig in (signal.SIGHUP, signal.SIGTERM):
        signal.signal(sig, lambda *_: sys.exit(0))
    try:
        os.write(1, b"MLPTY2\n")
        finished = relay(master, images, history)
    finally:
        # Closing the master hangs up the foreground process on disconnect.
        os.close(master)
        history.close()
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
