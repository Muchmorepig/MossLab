"""Run real Bash/Zsh prompt hooks with a disposable CLI and no network."""
import errno
import json
import os
from pathlib import Path
import pty
import runpy
import select
import shutil
import signal
import sys
import tempfile
import time
import unittest

shell_argv = runpy.run_path(str(Path(__file__).resolve().parents[1] / "mosslab/shell_hooks.py"))["shell_argv"]
HOOK = """hooks.PermissionRequest=[{command="echo 'quoted' $(touch UNSAFE)"}]"""
STUB = '''#!/usr/bin/python3 -I
import json, os, sys
if sys.argv[1:] == ["--help"]:
    print("  --no-daemon")
    sys.exit()
with open(os.path.join(os.environ["HOME"], "calls"), "a") as f:
    print(json.dumps([os.path.basename(sys.argv[0]), sys.argv[1:], os.getcwd(),
                      os.environ.get("MOSSLAB_CODEX_HOOK"), os.environ.get("CONDA_PREFIX")]), file=f)
'''


@unittest.skipUnless(sys.platform.startswith("linux"), "Linux PTY")
class ShellHooks(unittest.TestCase):
    def exercise(self, commands, rc="", lane=0, task=False):
        for name in ("bash", "zsh"):
            shell = shutil.which(name)
            if not shell:
                continue
            with self.subTest(shell=name), tempfile.TemporaryDirectory() as directory:
                root = Path(directory)
                home = root / "home's @HOOK@ $(touch UNSAFE)"
                home.mkdir()
                # Isolate Zsh from the runner image’s machine-wide completion prompt.
                if name == "zsh":
                    (home / ".zshenv").write_text("unsetopt GLOBAL_RCS\n")
                (root / "sub").mkdir()
                cli = home / "codex"
                cli.write_text(STUB)
                cli.chmod(0o700)
                if task:
                    relay = home / ".local/share/mosslab-mobile/wechat_tasks.py"
                    relay.parent.mkdir(parents=True)
                    relay.write_text(STUB)
                settings = home / ("." + name + "rc")
                original = "export CONDA_PREFIX='active env'\nPS1='test-ready> '\n" + rc
                settings.write_text(original)
                pid, fd = pty.fork()
                if not pid:
                    try:
                        os.chdir(root)
                        os.environ.clear()
                        os.environ.update(HOME=str(home), PATH=str(home) + ":/usr/bin:/bin",
                                          SHELL=shell, LANG="C.UTF-8", TERM="xterm-256color",
                                          MOSSLAB_WECHAT="1", MOSSLAB_PROJECT_ROOT=str(root),
                                          TMUX="/tmp/test,1234,1", TMUX_PANE="%7", MOSSLAB_LANE=str(lane))
                        argv = shell_argv(shell, HOOK, lane)
                        os.execv(argv[0], argv)
                    finally:
                        os._exit(99)
                output = bytearray()
                deadline = time.monotonic() + 8
                sent = False
                try:
                    while True:
                        self.assertTrue(select.select([fd], [], [], max(0, deadline-time.monotonic()))[0], output)
                        try:
                            data = os.read(fd, 65536)
                        except OSError as exc:
                            if exc.errno != errno.EIO:
                                raise
                            break
                        if not data:
                            break
                        output.extend(data)
                        if not sent and b"test-ready>" in output:
                            sent = True
                            os.write(fd, (commands + "\nexit 0\n").replace("\n", "\r").encode())
                finally:
                    os.close(fd)
                    if not os.waitpid(pid, os.WNOHANG)[0]:
                        try:
                            os.kill(pid, signal.SIGKILL)
                        except ProcessLookupError:
                            pass
                        os.waitpid(pid, 0)
                self.assertEqual(settings.read_text(), original)
                self.assertFalse((root / "UNSAFE").exists(), output)
                self.assertTrue((home / "calls").exists(), output.decode(errors="replace"))
                calls = [json.loads(line) for line in (home / "calls").read_text().splitlines()]
                yield calls, output.decode(errors="replace")

    def test_plain_shell_unchanged(self):
        self.assertEqual(shell_argv("/bin/bash", None, 0), ["/bin/bash", "-i"])

    def test_interactive_only(self):
        commands = ("codex\ncodex --model 'two words' resume --last\ncodex fork\n"
                    "codex --version\ncodex exec 'echo ok'\ncodex </dev/null\n"
                    "codex --cd sub\ncd sub\ncodex")
        for calls, text in self.exercise(commands):
            self.assertEqual(len(calls), 8, text)
            for record, tail in zip(calls, [[], ["--model","two words","resume","--last"], ["fork"]]):
                self.assertEqual(record[1], ["-c", HOOK, "--no-daemon", *tail], text)
                self.assertEqual(record[3:], ["1", "active env"])
            self.assertEqual([r[1] for r in calls[3:]], [["--version"], ["exec", "echo ok"], [],
                                                       ["--cd", "sub"], []])
            self.assertTrue(all(r[3] is None for r in calls[3:]))
            self.assertTrue(calls[-1][2].endswith("/sub"))
            self.assertIn("本次 Codex 不使用微信审批", text)

    def test_primary_task_relay_only(self):
        for lane, program in ((0, "wechat_tasks.py"), (1, "codex"), (31, "codex")):
            for calls, text in self.exercise("codex --no-daemon", lane=lane, task=True):
                self.assertEqual(len(calls), 1)
                self.assertEqual(calls[0][0], program, text)
                self.assertEqual(calls[0][1], ["-c", HOOK, "--no-daemon"])
                self.assertEqual(calls[0][3], "1")

    def test_nounset_and_wrong_pane_do_not_enable_wechat(self):
        for calls, text in self.exercise("export TMUX_PANE=%19\ncodex\nunset TMUX\ncodex", "set -u\n"):
            self.assertEqual(len(calls), 2)
            for call in calls:
                self.assertEqual(call[1], [], text)
                self.assertIsNone(call[3])

    def test_alias_and_function_win(self):
        for rc in ("alias codex='command codex mine'\n", 'codex() { command codex mine; }\n'):
            for calls, text in self.exercise("codex", rc):
                self.assertEqual(calls[0][1], ["mine"], text)
                self.assertIsNone(calls[0][3])


if __name__ == "__main__":
    unittest.main()
