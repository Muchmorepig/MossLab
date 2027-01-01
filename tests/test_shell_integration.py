"""Persistent Bash via real tmux, MLPTY2 and approval routing, entirely offline."""
from contextlib import contextmanager
import json
import os
import runpy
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
fields = ('TMUX', 'MOSSLAB_TMUX', 'MOSSLAB_SLOT', 'MOSSLAB_LANE', 'MOSSLAB_PROJECT_ROOT',
          'MOSSLAB_WECHAT', 'MOSSLAB_CODEX_HOOK')
record = dict(args=sys.argv[1:], env={key:os.environ.get(key) for key in fields},
              pid=os.getpid(), sample=os.environ['SAMPLE'])
with open('cli.jsonl', 'a') as log:
    print(json.dumps(record), file=log)
old = termios.tcgetattr(0)
try:
    tty.setraw(0)
    os.write(1, b'fixture-cli-ready\r\n')
    while True:
        key = os.read(0, 1)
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

    def image_probe(self, number):
        data = json.dumps({"image": {"id": number, "probe": True}}).encode()
        self.process.stdin.write(struct.pack(">I", fixture.CONTROL | len(data)) + data)
        return self.event('image', lambda value: value['id'] == number)


@unittest.skipUnless(sys.platform.startswith('linux') and fixture.TMUX, 'Linux with tmux')
class ShellIntegration(unittest.TestCase):
    def setUp(self):
        self.host = fixture.PersistentPTY()
        self.host.setUp()
        self.addCleanup(self.host.doCleanups)
        self.host.real_tmux()
        (self.host.home / '.bashrc').write_text(
            'export PATH="$HOME:/usr/bin:/bin"\nPS1="MS-shell> "\n')
        (self.host.home / 'codex').write_text(LAUNCH)
        (self.host.home / 'native').mkdir()
        shutil.copy('/usr/bin/python3', self.host.home / 'native/codex')
        (self.host.home / 'tui.py').write_text(TUI)
        with patch.dict(os.environ, self.host.env, clear=True):
            self.route = runpy.run_path(str(ROOT / 'mosslab/approval.py'))['session_route']

    @contextmanager
    def connect(self, instance=None):
        opts = dict(mode='shell', lane=0, shellFirst=True, trackCli=True, persistent=True,
                    intent='new' if instance is None else 'attach', wechat=True)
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
