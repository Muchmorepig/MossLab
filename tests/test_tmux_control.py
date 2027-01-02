"""PTY-level tmux control transport and reconnect checks."""
from contextlib import contextmanager
import fcntl
import json
import os
from pathlib import Path
import pty
import runpy
import select
import shutil
import struct
import subprocess
import sys
import tempfile
import termios
import time
import unittest

MODULE = Path(__file__).resolve().parents[1] / 'mosslab/tmux_control.py'
REAL = shutil.which('tmux')

# Commands acknowledged by a small, deterministic protocol peer. Messages are
# deliberately fragmented and interleaved to test framing independently of tmux.
PEER = r'''#!/usr/bin/python3 -I
import os, sys
if '-C' not in sys.argv:
    print('mosslab-probe 101 2000')
    sys.exit(0)
tag = sys.argv[-1].split()[0].encode()
def block(n, msg=b''):
    label = b' 10 %d 0\n' % n
    os.write(1, b'%begin' + label + msg + b'%end' + label)
block(1)
if 'attach-session' in sys.argv:
    block(2, tag + b'-snapshot\n')
    block(3, b'%begin printed-by-shell\nolder\nheader\n%output %0 fake\\007\n\033[31mred\033[m\033]52;c;X\007\n')
    block(4, tag + b'-saved 3|4|1\n')
    block(5, b'normal\nprevious-prompt\n\033]52;c;X\007\n')
block(4, tag + b' mosslab-probe|%0|/dev/pts/1|101|2000|2|1|1|6|5|10100101||pf\n')
os.write(1, b'%output %0 \\033[\\060\n%output %0 c\\033[6n\\033[>c\n')
os.write(1, b'%output %11 hidden\n%output %0 live\\0')
os.write(1, b'15\\012\\134123\n')
for line in sys.stdin.buffer:
    if line.startswith(b'refresh-client -C '):
        os.write(1, b'%output %0 resized-' + line.split()[-1] + b'\n')
    else:
        assert line.startswith(b'send-keys -H -t %0 ')
        data = bytes.fromhex(line.split(None,4)[-1].decode())
        if data == b'QUIT':
            break
        os.write(1, b'%output %0 ' + data.hex().encode() + b'\n')
    block(5)
'''


@unittest.skipUnless(sys.platform.startswith('linux'), "SSH relay runs on Linux")
class Control(unittest.TestCase):
    def setUp(self):
        self.base = tempfile.TemporaryDirectory()
        self.addCleanup(self.base.cleanup)
        self.root = Path(self.base.name)
        self.peer = self.root / 'fake-tmux'
        self.peer.write_text(PEER)
        self.peer.chmod(0o700)
        self.env = dict(HOME=str(self.root), LANG='C.UTF-8', PATH='/usr/bin:/bin',
                        MOSSLAB_PROJECT_ROOT=str(self.root), MOSSLAB_SHELL='1',
                        SHELL='/bin/bash', TMUX_TMPDIR=str(self.root))
        self.name = 'mosslab-probe'
        self.launch = runpy.run_path(str(MODULE))['run_tmux_control']

    @contextmanager
    def connect(self, attach=False, real=False, expect=None):
        ready, notify = os.pipe()
        pid, fd = pty.fork()
        if not pid:
            os.close(ready)
            if not real:
                self.launch.__globals__['_tmux_socket'] = lambda *a, **kw: '21-51'
            os.environ.clear()
            os.environ.update(self.env)
            os.chdir(self.root)
            self.resize(0, 32, 120)
            try:
                rc = self.launch(REAL if real else str(self.peer), self.name,
                                 None if attach else ['/bin/bash', '--norc', '-i'],
                                 ready_fd=notify, expected_instance=expect)
            except BaseException:
                import traceback
                traceback.print_exc()
                os._exit(1)
            os._exit(rc)
        os.close(notify)
        self.ready = ready
        try:
            self.data = b''
            yield fd
        finally:
            os.close(fd)
            os.close(ready)
            end = time.monotonic() + 4
            while os.waitpid(pid, os.WNOHANG)[0] == 0:
                if time.monotonic() >= end:
                    os.kill(pid, 9)
                    os.waitpid(pid, 0)
                    self.fail('relay did not detach')
                time.sleep(.01)

    def resize(self, fd, rows, cols):
        fcntl.ioctl(fd, termios.TIOCSWINSZ, struct.pack('HHHH', rows, cols, 0, 0))

    def wait_for(self, fd, marker):
        end = time.monotonic() + 5
        while marker not in self.data:
            timeout = max(end - time.monotonic(), 0)
            self.assertTrue(select.select([fd], [], [], timeout)[0], self.data[-400:])
            try:
                chunk = os.read(fd, 65536)
            except OSError:
                chunk = b''
            self.assertTrue(chunk, self.data[-400:])
            self.data += chunk

    def info(self):
        self.assertTrue(select.select([self.ready], [], [], 3)[0], self.data[-400:])
        metadata = os.read(self.ready, 1024)
        return json.loads(metadata) if metadata else None

    def test_bad_instance_never_attaches(self):
        with self.connect(attach=True, expect='21-51-999-2000') as fd:
            self.wait_for(fd, '无法新建或接回'.encode())
            self.assertIsNone(self.info())
            self.assertNotIn(b'live', self.data)

    def test_primary_pane_only_and_byte_input(self):
        with self.connect() as fd:
            self.wait_for(fd, b'live\r\n\\123')
            self.assertEqual(self.info(), dict(tty='/dev/pts/1', pane='%0', pid=101, lane=2,
                                               shell=True, wechat=True, instance='21-51-101-2000'))
            self.assertEqual(self.data, b'live\r\n\\123')
            value = '地钱\r\n; #{}\x1b[200~'.encode() + b'\x00\xff'
            os.write(fd, value)
            self.wait_for(fd, value.hex().encode())
            self.resize(fd, 50, 131)
            self.wait_for(fd, b'resized-131,50')
            os.write(fd, b'QUIT')

    def test_attach_replays_text_not_instructions(self):
        with self.connect(attach=True) as fd:
            self.wait_for(fd, b'live\r\n')
            for flag in [1049, 1, 1002, 1004, 1006, 2004]:
                self.assertIn(b'\x1b[?%dh' % flag, self.data)
            self.assertIn(b'header\r\n%output %0 fake\\007\r\n\x1b[31mred', self.data)
            self.assertIn(b'\x1b[6;7H', self.data)
            primary, alternate = self.data.split(b'\x1b[?1049h')
            self.assertTrue(primary.startswith(b'%begin printed-by-shell\r\nolder\r\nnormal\r\nprevious-prompt'))
            self.assertTrue(primary.endswith(b'\x1b[2;5H'))
            self.assertTrue(alternate.startswith(b'\x1b[Hheader'))
            self.assertNotIn(b'normal', alternate)
            for forbidden in (b'\x1b]', b'\x07', b'%begin 10 ', b'%end ', b'hidden'):
                self.assertNotIn(forbidden, self.data)

    def test_socket_path_rejects_links_and_regular_files(self):
        from unittest.mock import patch
        check = self.launch.__globals__['_tmux_socket']
        folder = self.root / ('tmux-%d' % os.getuid())
        with patch.dict(os.environ, self.env):
            folder.symlink_to(self.root)
            with self.assertRaises(PermissionError):
                check(self.name, creating=True)
            folder.unlink()
            folder.mkdir(mode=0o700)
            (folder / self.name).touch()
            with self.assertRaises(PermissionError):
                check(self.name)

    @unittest.skipUnless(REAL, 'tmux not installed')
    def test_real_tmux_reattach_alternate_screen_and_mouse(self):
        self.addCleanup(subprocess.run, [REAL, '-L', self.name, 'kill-server'],
                        env=self.env, capture_output=True, timeout=3)
        (self.root / 'tui.py').write_text(
            "import os,tty\ntty.setraw(0)\n"
            "os.write(1,b'\\033[?1049h\\033[?1002h\\033[?1006h\\033[?2004hrestored-ui')\n"
            "data=os.read(0,1)\nos.write(1,b'continued-'+data)\nos.read(0,1)\n")
        with self.connect(real=True) as fd:
            info = self.info()
            self.wait_for(fd, b'$ ' if os.getuid() else b'# ')
            os.write(fd, b"seq 1 80 | sed 's/^/before-tui-/'; python3 tui.py\r")
            self.wait_for(fd, b'restored-ui')
        with self.connect(attach=True, real=True, expect=info['instance']) as fd:
            self.assertEqual(self.info(), info)
            self.wait_for(fd, b'\x1b[?2004h')
            self.assertIn(b'restored-ui', self.data)
            primary, alternate = self.data.split(b'\x1b[?1049h')
            self.assertIn(b'before-tui-1\r\n', primary)
            self.assertEqual(primary.count(b'before-tui-80'), 1)
            self.assertNotIn(b'restored-ui', primary)
            self.assertNotIn(b'before-tui-', alternate)
            for mode in (1049, 1002, 1006):
                self.assertIn(b'\x1b[?%dh' % mode, self.data)
            os.write(fd, b'x')
            self.wait_for(fd, b'continued-x')

    @unittest.skipUnless(REAL, 'tmux not installed')
    def test_real_tmux_preserves_shell_cwd_env_and_history(self):
        def query(*argv):
            return subprocess.run([REAL, '-L', self.name, *argv], capture_output=True,
                                  env=self.env, timeout=3).stdout.strip()
        self.addCleanup(query, 'kill-server')
        with self.connect(real=True) as fd:
            info = self.info()
            self.assertTrue(info['shell'], info)
            self.assertTrue(info['tty'].startswith('/dev/pts/'))
            self.wait_for(fd, b'$ ' if os.getuid() else b'# ')
            os.write(fd, b"mkdir one && cd one; export SAMPLE=sample; echo shell-$$; "
                         b"seq 1 400 | sed 's/^/line-/'\r")
            self.wait_for(fd, b'line-400')
            self.assertIn(b'line-1\r\n', self.data)
            self.assertEqual(query('display-message', '-p', '#{session_attached}'), b'1')
            identity = query('display-message', '-p', '#{pane_pid}')
        for _ in range(100):
            if query('display-message', '-p', '#{session_attached}') == b'0':
                break
            time.sleep(.02)
        else:
            self.fail('client still attached')
        with self.connect(attach=True, real=True, expect=info['instance']) as fd:
            self.assertEqual(self.info(), info)
            self.wait_for(fd, b'line-400')
            self.assertIn(b'line-1\r\n', self.data)
            self.assertEqual(self.data.count(b'line-400'), 1)
            self.assertEqual(query('display-message', '-p', '#{pane_pid}'), identity)
            self.resize(fd, 36, 106)
            for _ in range(100):
                if query('display-message', '-p', '#{pane_height}:#{pane_width}') == b'36:106':
                    break
                time.sleep(.02)
            os.write(fd, b'echo "$PWD::$SAMPLE::$$"; stty size\r')
            self.wait_for(fd, b'/one::sample::' + identity)
            self.wait_for(fd, b'36 106')
            os.write(fd, b'exit\r')



@unittest.skipUnless(REAL and sys.platform.startswith("linux"), "requires Linux tmux")
class WorkspaceProtocol(unittest.TestCase):
    """Prove multiplexing on disposable sockets before switching the live relay."""
    def test_independent_windows_clients_and_legacy_survive(self):
        with tempfile.TemporaryDirectory() as tmp:
            env = dict(HOME=tmp, TMUX_TMPDIR=tmp, SHELL='/bin/bash', TERM='xterm-256color',
                       LANG='C.UTF-8', PATH='/usr/bin:/bin')
            name, old = 'mosslab-ws-proof', 'mosslab-previous'
            clients = []

            def query(*args, server=name):
                return subprocess.check_output([REAL, '-L', server, '-f', '/dev/null', *args],
                    env=env, cwd=tmp, stdin=subprocess.DEVNULL, timeout=4, text=True).strip()

            def connect(pane):
                client = subprocess.Popen([REAL, '-C', '-L', name, '-f', '/dev/null',
                    'attach-session', '-E', '-t', '=' + name], stdin=subprocess.PIPE,
                    stdout=subprocess.PIPE, cwd=tmp, env=dict(env, MOSSLAB_VIEW_PANE=pane))
                clients.append(client)
                self.assertTrue(select.select([client.stdout], [], [], 4)[0])
                self.assertTrue(client.stdout.readline().startswith(b'%begin'))
                self.assertTrue(client.stdout.readline().startswith(b'%end'))
                return client

            def disconnect(client):
                client.stdin.close()
                client.wait(timeout=3)
                client.stdout.close()
                clients.remove(client)

            def views():
                seen = []
                for pid in query('list-clients', '-t', '=' + name, '-F', '#{client_pid}').splitlines():
                    self.assertTrue(pid.isdigit())
                    fields = Path('/proc', pid, 'environ').read_bytes().split(b'\0')
                    seen.extend(k.split(b'=')[1].decode() for k in fields if k.startswith(b'MOSSLAB_VIEW_PANE='))
                return sorted(seen)

            try:
                query('new-session', '-d', '-s', old, '/bin/bash', '--norc', '-i', server=old)
                legacy = query('display-message', '-p', '#{pane_pid}', server=old)
                panes = []
                for i in range(7):
                    launch = ['new-session', '-d', '-s', name] if not i else ['new-window', '-d', '-t', name + ':' + str(i)]
                    pane = query(*launch, '-P', '-F', '#{pane_id}', '-e', 'MOSSLAB_LANE=' + str(i),
                                 '--', '/bin/bash', '--norc', '-i')
                    query('set-option', '-p', '-t', pane, '@moss-lane', str(i))
                    panes.append(pane)
                query('set-option', '-g', 'window-size', 'manual')
                identity = ('list-panes', '-s', '-F', '#{pane_id}:#{pane_pid}:#{@moss-lane}')
                before = query(*identity)
                a, b = connect(panes[0]), connect(panes[6])
                self.assertEqual(views(), sorted([panes[0], panes[6]]))
                for i in (0, 6):
                    query('resize-window', '-t', panes[i], '-x', str(90 + i), '-y', '25')
                    query('send-keys', '-t', panes[i], '-l', 'sleep .3; echo finished-$MOSSLAB_LANE')
                    query('send-keys', '-t', panes[i], 'Enter')
                disconnect(a)
                self.assertEqual(views(), [panes[6]])
                disconnect(b)
                self.assertEqual(views(), [])
                for _ in range(80):
                    if 'finished-6' in query('capture-pane', '-p', '-t', panes[6]):
                        break
                    time.sleep(.03)
                a = connect(panes[0])
                for i in (0, 6):
                    content = query('capture-pane', '-p', '-t', panes[i])
                    self.assertIn('finished-' + str(i), content)
                    self.assertNotIn('finished-' + str(6 - i), content)
                    self.assertEqual(query('display-message', '-t', panes[i], '-p', '#{pane_width}'), str(90 + i))
                self.assertEqual(query(*identity), before)
                self.assertEqual(query('display-message', '-p', '#{pane_pid}', server=old), legacy)
            finally:
                for client in clients[:]:
                    disconnect(client)
                for server in (name, old):
                    subprocess.run([REAL, '-L', server, 'kill-server'], env=env, cwd=tmp, timeout=3)


if __name__ == '__main__':
    unittest.main()
