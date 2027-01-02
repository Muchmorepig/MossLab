"""Persistent Bash via real tmux, MLPTY2 and approval routing, entirely offline."""
from contextlib import contextmanager
import json
import os
import runpy
import shlex
import shutil
import struct
import sys
import time
import unittest
from unittest.mock import patch

from compare_shell import ROOT, TrackingTerminal, fixture, production_pty

# Use a copy of the interpreter named codex so that the real foreground checks
# see an executable, not a trusted argv[0] or a title printed to the terminal.
LAUNCH = r'''#!/usr/bin/python3 -I
import os, sys
if sys.argv[1:] == ['--help']:
    print('  --no-daemon')
    sys.exit()
home = os.environ['HOME']
os.execv(home + '/native/codex', ['codex', home + '/tui.py', *sys.argv[1:]])
'''

TUI = r'''import json, os, sys, termios, tty
fields = ('TMUX', 'MOSSLAB_TMUX', 'TMUX_PANE', 'MOSSLAB_TMUX_PANE',
          'MOSSLAB_SLOT', 'MOSSLAB_LANE', 'MOSSLAB_PROJECT_ROOT',
          'MOSSLAB_WECHAT', 'MOSSLAB_CODEX_HOOK')
record = dict(args=sys.argv[1:], env={key:os.environ[key] for key in fields if key in os.environ},
              pid=os.getpid(), sample=os.environ['SAMPLE'])
with open('cli.jsonl', 'a') as log:
    print(json.dumps(record), file=log)
old = termios.tcgetattr(0)
try:
    tty.setraw(0)
    os.write(1, b'fixture-cli-ready\r\n')
    while True:
        key = os.read(0, 1)
        if key == b'\x1b':
            paste = bytearray(key)
            while not paste.endswith(b'\x1b[201~') and len(paste) < 4096:
                part = os.read(0, 1)
                if not part:
                    break
                paste.extend(part)
            with open('paste', 'wb') as log:
                log.write(paste)
            os.write(1, b'fixture-paste-ready\r\n')
        if key == b'r':
            os.write(1, ('reconnected-pid-%d\r\n' % os.getpid()).encode())
        if not key or key == b'q':
            break
finally:
    termios.tcsetattr(0, termios.TCSANOW, old)
'''


class ShellTerminal(TrackingTerminal):
    def event(self, key, match=lambda value: True):
        deadline = time.monotonic() + 10
        while True:
            for event in self.events:
                if key in event and match(event[key]):
                    return event[key]
            frame = self.read_frame()
            assert frame is not None and time.monotonic() < deadline, (self.events, self.output[-600:])
            self.output += frame

    def image(self, number, **fields):
        data = json.dumps({"image": {"id": number, **fields}}).encode()
        self.process.stdin.write(struct.pack(">I", fixture.CONTROL | len(data)) + data)
        reply = self.event('image', lambda value: value['id'] == number)
        self.events.remove({'image': reply})
        return reply

    def image_probe(self, number, generation=None):
        if generation is None:
            generation = next((e['foreground']['generation'] for e in reversed(self.events)
                               if 'foreground' in e), 0)
        return self.image(number, probe=True, generation=generation)


@unittest.skipUnless(sys.platform.startswith('linux'), 'Linux PTY')
class ShellIntegration(unittest.TestCase):
    def setUp(self):
        self.host = fixture.PersistentPTY()
        self.host.setUp()
        self.addCleanup(self.host.doCleanups)
        if fixture.TMUX:
            self.host.real_tmux()
        (self.host.home / '.bashrc').write_text(
            'export PATH="$HOME:/usr/bin:/bin"\nPS1="MS-shell> "\n')
        (self.host.home / 'codex').write_text(LAUNCH)
        (self.host.home / 'native').mkdir()
        shutil.copy('/usr/bin/python3', self.host.home / 'native/codex')
        (self.host.home / 'tui.py').write_text(TUI)
        with patch.dict(os.environ, self.host.env, clear=True):
            workspace = runpy.run_path(str(ROOT / 'mosslab/workspace.py'))
            self.route = runpy.run_path(str(ROOT / 'mosslab/approval.py'), init_globals=workspace)['session_route']

    @contextmanager
    def connect(self, instance=None, persistent=True):
        opts = dict(mode='shell', lane=0, shellFirst=True, trackCli=True, persistent=persistent,
                    intent='new' if instance is None else 'attach', wechat=persistent)
        if instance is not None:
            opts['instance'] = instance
        with patch.object(fixture, 'PTY', production_pty()), patch.object(fixture, 'Terminal', ShellTerminal):
            with self.host.launch(**opts) as terminal:
                yield terminal

    def check_route(self, record, expected):
        with patch.dict(os.environ, {**self.host.env, **record['env']}, clear=True):
            deadline = time.monotonic() + 4
            while True:
                value = self.route(fixture.SLOT, str(self.host.project))
                if value == expected or time.monotonic() >= deadline:
                    break
                time.sleep(.04)
            self.assertEqual(value, expected)

    def test_attachment_targets_are_bound_to_the_foreground_job(self):
        path = self.host.project / "图 file.txt"
        path.touch()
        (self.host.project / "link").symlink_to(self.host.home / "codex")
        shutil.copy('/usr/bin/python3', self.host.home / 'native/claude')
        with self.connect(persistent=False) as t:
            t.until(b'MS-shell>')
            t.send(b'export SAMPLE=present; codex; codex; "$HOME/native/claude" "$HOME/tui.py"\r')
            t.until(b'fixture-cli-ready')
            first = t.event('foreground', lambda e: e['cli'] == 'codex')['generation']
            self.assertTrue(t.image_probe(10)['ready'])

            # Replace the CLI with a new instance of the same program, on
            # the same tab/tty, before completing a pending insertion.
            t.output = b''
            t.send(b'q')
            t.until(b'fixture-cli-ready')
            self.assertTrue(t.image(10, insert=True, tree=path.name)['error'])
            second = t.event('foreground', lambda e: e['cli'] == 'codex' and e['generation'] > first)
            self.assertFalse(second['hooked'])
            self.assertTrue(t.image_probe(11, first)['error'])
            self.assertTrue(t.image(12, probe=True)['error'])
            for i, bad in enumerate(('link', '../codex', str(path), '.hidden', 'a\nb'), start=13):
                self.assertTrue(t.image_probe(i)['ready'])
                self.assertTrue(t.image(i, insert=True, tree=bad)['error'])
            self.assertFalse((self.host.project / 'paste').exists())
            self.assertTrue(t.image_probe(20)['ready'])
            self.assertTrue(t.image(20, insert=True, tree=path.name)['inserted'])
            t.until(b'fixture-paste-ready')
            self.assertEqual((self.host.project / 'paste').read_bytes(),
                             b'\x1b[200~' + shlex.quote(str(path)).encode() + b'\x1b[201~')
            self.assertTrue(t.image(20, insert=True, tree=path.name)['error'])
            t.send(b'q')
            t.event('foreground', lambda e: e['cli'] == 'claude')
            self.assertTrue(t.image_probe(21)['ready'])
            self.assertTrue(t.image(21, insert=True, tree=path.name)['error'])
            t.send(b'q')
            t.output = b''
            t.until(b'MS-shell>')
            self.assertTrue(t.image_probe(22)['error'])
            t.send(b'exit 0\r')
            self.assertEqual(t.until(), 0)

    @unittest.skipUnless(fixture.TMUX, 'tmux required')
    def test_new_shell_never_takes_over_existing_panes(self):
        with self.connect() as first:
            original = first.event("channel")
            first.until(b"MS-shell>")
            first.send(b"export SAMPLE=stable; codex\r")
            first.until(b"fixture-cli-ready")
            record, = self.host.records("cli.jsonl")
            self.check_route(record, "attached")
            # A second client can view the same instance without changing
            # routing when only one of the two detaches.
            with self.connect(original["instance"]) as viewer:
                self.assertEqual(viewer.event("channel")["instance"], original["instance"])
                self.check_route(record, "attached")
            self.check_route(record, "attached")
        self.check_route(record, "detached")
        with self.connect() as fresh:
            info = fresh.event("channel")
            self.assertEqual(info["lane"], 1)
            self.assertNotEqual(info["instance"], original["instance"])
            self.check_route(record, "detached")
            fresh.until(b"MS-shell>")
            fresh.send(b"exit 0\r")
            self.assertEqual(fresh.until(), 0)
        with self.connect(original["instance"]) as last:
            last.event('foreground', lambda e: e['cli'] == 'codex')
            self.check_route(record, "attached")
            last.output = b""
            last.send(b"q")
            last.until(b"MS-shell>")
            last.send(b"exit 0\r")
            self.assertEqual(last.until(), 0)
        self.assertEqual(len(self.host.records("cli.jsonl")), 1)

    @unittest.skipUnless(fixture.TMUX, 'tmux required')
    def test_shell_codex_detach_and_resume(self):
        with self.connect() as first:
            channel = first.event('channel')
            instance = channel['instance']
            self.assertTrue(channel['shell'] and channel['wechat'])
            self.assertEqual(channel['lane'], 0)
            first.until(b'MS-shell>')
            self.assertTrue(first.image_probe(1)['error'])
            first.send(b'export SAMPLE=present; codex\r')
            first.until(b'fixture-cli-ready')
            self.assertTrue(first.event('foreground', lambda e: e['cli'] == 'codex')['hooked'])
            self.assertTrue(first.image_probe(2)['ready'])
            record, = self.host.records('cli.jsonl')
            self.assertEqual(record['sample'], 'present')
            self.assertEqual(record['env']['MOSSLAB_CODEX_HOOK'], '1')
            self.assertIn('hooks.PermissionRequest=', ' '.join(record['args']))
            self.assertNotIn('--no-alt-screen', record['args'])
            self.check_route(record, 'attached')

        self.check_route(record, 'detached')
        # Some CLI versions discard the standard tmux variables. The two
        # inherited identities must survive, but a conflicting one is unsafe.
        env = record['env']
        self.assertEqual(env['TMUX_PANE'], env['MOSSLAB_TMUX_PANE'])
        self.check_route(dict(record, env=dict(env, TMUX='', TMUX_PANE='')), 'detached')
        self.check_route(dict(record, env=dict(env, TMUX_PANE='%999999')), 'unknown')
        self.check_route(dict(record, env=dict(env, MOSSLAB_LANE='1')), 'unknown')
        stale = instance.rsplit('-', 1)[0] + '-0'
        with self.connect(stale) as wrong:
            self.assertNotEqual(wrong.until(), 0)
            self.assertFalse(any('channel' in e for e in wrong.events))
            self.assertNotIn(b'fixture-cli-ready', wrong.output)
        self.check_route(record, 'detached')

        with self.connect(instance) as resumed:
            self.assertEqual(resumed.event('channel')['instance'], instance)
            self.assertTrue(resumed.event('foreground', lambda e: e['cli'] == 'codex')['hooked'])
            self.check_route(record, 'attached')
            resumed.send(b'r')
            resumed.until(('reconnected-pid-%d' % record['pid']).encode())
            self.assertEqual(len(self.host.records('cli.jsonl')), 1)
            resumed.events.clear()
            resumed.output = b''
            resumed.send(b'q')
            resumed.until(b'MS-shell>')
            self.assertFalse(resumed.event('foreground', lambda e: not e['cli'])['hooked'])
            self.assertTrue(resumed.image_probe(3)['error'])
            resumed.send(b'echo env-$SAMPLE\r')
            resumed.until(b'env-present')
            resumed.send(b'exit 0\r')
            self.assertEqual(resumed.until(), 0)
        self.check_route(record, 'unknown')
        self.assertFalse(any(self.host.base.rglob('injected')))


if __name__ == '__main__':
    unittest.main()
