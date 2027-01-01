"""Real Linux PTY foreground checks. No credentials or model requests."""
from contextlib import contextmanager
import os
import pathlib
import pty
import runpy
import select
import shutil
import signal
import sys
import tempfile
import time
import unittest
from unittest.mock import patch

MODULE = pathlib.Path(__file__).resolve().parents[1] / 'mosslab' / 'cli_foreground.py'
foreground_cli = runpy.run_path(str(MODULE))['foreground_cli']


@unittest.skipUnless(sys.platform.startswith('linux'), 'Linux PTY fixtures')
class Foreground(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.home = pathlib.Path(tmp.name)
        for exe in ('codex', 'claude', 'gemini', 'node'):
            shutil.copy('/usr/bin/python3', self.home / exe)
        self.app = self.home / 'ui.py'
        self.app.write_text('import os,tty\ntty.setraw(0)\nos.write(1,b"ui-ready")\nos.read(0,512)\n')
        self.env = dict(PATH=tmp.name + ':/usr/bin:/bin', HOME=tmp.name,
                        TERM='xterm-256color', MOSSLAB_PROJECT_ROOT=os.getcwd(),
                        MOSSLAB_CODEX_HOOK='1')
        home = patch.dict(os.environ, HOME=tmp.name)
        home.start()
        self.addCleanup(home.stop)

    @contextmanager
    def cli(self, *argv, marker=b'ui-ready'):
        pid, fd = pty.fork()
        if not pid:
            try:
                os.execvpe(argv[0], list(map(os.fspath, argv)), self.env)
            finally:
                os._exit(1)
        try:
            data = b''
            deadline = time.monotonic() + 5
            while marker not in data:
                self.assertTrue(select.select([fd], [], [], max(0, deadline - time.monotonic()))[0])
                data += os.read(fd, 4096)
            self.pane = dict(pid=pid, tty=os.readlink('/proc/%d/fd/0' % pid),
                             wechat=True, instance='12-34-%d-56' % pid)
            yield fd
        finally:
            os.close(fd)
            try:
                os.killpg(pid, signal.SIGKILL)
            except ProcessLookupError:
                pass
            os.waitpid(pid, 0)

    def test_identity_and_batch_exclusion(self):
        with self.cli('codex', self.app) as fd:
            original = foreground_cli(fd)
            self.assertEqual(original[0], 'codex')
            self.assertFalse(original[2])
            self.assertEqual(foreground_cli(fd), original)
        with self.cli('codex', self.app) as fd:
            self.assertNotEqual(foreground_cli(fd)[1], original[1])
        for program, args in [('codex', ('-c', 'x=y', 'exec')), ('codex', ('app-server',)),
                              ('claude', ('--print',)), ('gemini', ('-p', 'hello')),
                              ('python3', ('codex',))]:
            with self.subTest(program=program), self.cli(program, self.app, *args) as fd:
                self.assertIsNone(foreground_cli(fd))
        for program in ('gemini', 'claude'):
            with self.cli(program, self.app, '-i') as fd:
                self.assertEqual(foreground_cli(fd)[0], program)
                self.assertFalse(foreground_cli(fd, self.pane)[2])

    def test_pane_and_hook_checks(self):
        with self.cli('codex', self.app) as fd:
            app = foreground_cli(fd, self.pane)
            self.assertEqual(app[0], 'codex')
            self.assertTrue(app[2])
            self.assertFalse(foreground_cli(fd, dict(self.pane, wechat=False))[2])
            self.assertIsNone(foreground_cli(fd, dict(self.pane, tty='/dev/null')))
            self.assertIsNone(foreground_cli(fd, dict(self.pane, instance='1-2-3-4')))
        self.env['MOSSLAB_PROJECT_ROOT'] = str(self.home)
        with self.cli('codex', self.app) as fd:
            self.assertFalse(foreground_cli(fd, self.pane)[2])

    def test_npm_and_wechat_parent(self):
        node = self.home / 'codex.js'
        node.write_text('import subprocess\nsubprocess.run(["codex",%r])' % str(self.app))
        with self.cli('node', node) as fd:
            self.assertEqual(foreground_cli(fd)[0], 'codex')
        script = self.home / '.local/share/mosslab-mobile/wechat_tasks.py'
        script.parent.mkdir(parents=True)
        script.write_text('import subprocess\nsubprocess.run(["codex",%r,"--remote","unix://test"])'
                          % str(self.app))
        with self.cli('python3', '-I', script) as fd:
            self.assertIsNone(foreground_cli(fd))
            self.assertTrue(foreground_cli(fd, self.pane)[2])

    @unittest.skipUnless(shutil.which('codex'), 'optional installed Codex TUI')
    def test_real_codex_local_startup(self):
        # Stop as soon as the TUI requests bracketed paste, before login.
        (self.home / '.codex').mkdir()
        self.env.update(CODEX_HOME=str(self.home / '.codex'), PATH=os.environ['PATH'],
                        HTTP_PROXY='http://127.0.0.1:1', HTTPS_PROXY='http://127.0.0.1:1')
        with self.cli(shutil.which('codex'), '--no-daemon', marker=b'\x1b[?2004h') as fd:
            self.assertEqual(foreground_cli(fd)[0], 'codex')
            self.assertTrue(foreground_cli(fd, self.pane)[2])


if __name__ == '__main__':
    unittest.main()
