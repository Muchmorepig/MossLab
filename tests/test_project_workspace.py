"""Real project PTY control, legacy coexistence and guarded pane release."""
from contextlib import contextmanager
import hashlib
import json
import os
import struct
import subprocess
import sys
import time
import unittest
from unittest.mock import patch

from compare_shell import ROOT, fixture, production_pty
from test_shell_integration import ShellTerminal


@unittest.skipUnless(fixture.TMUX and sys.platform.startswith('linux'), 'Linux tmux required')
class ProjectWorkspace(unittest.TestCase):
    def setUp(self):
        self.host = fixture.PersistentPTY()
        self.host.setUp()
        self.addCleanup(self.host.doCleanups)
        self.host.real_tmux()
        # Retain diagnostics on the disposable test host only, never forward
        # server stderr through a production PTY.
        import shlex
        self.errors = self.host.base / 'tmux.error'
        (self.host.bin / 'tmux').write_text('#!/bin/sh\nexec ' + shlex.quote(fixture.TMUX) +
            ' "$@" 2>>' + shlex.quote(str(self.errors)) + '\n')
        (self.host.home / '.bashrc').write_text('export PATH="$HOME:/usr/bin:/bin" PS1="fixture> "\n')
        self.script = b'\n'.join((ROOT / 'mosslab' / f).read_bytes()
                                 for f in ('workspace.py', 'codex_sessions.py'))

    @contextmanager
    def pane(self, lane=0, instance=None, **kwargs):
        with patch.object(fixture, 'PTY', production_pty()), patch.object(fixture, 'Terminal', ShellTerminal):
            with self.host.launch(mode='shell', lane=lane, shellFirst=True, trackCli=True,
                                  intent='attach' if instance else 'new', instance=instance, **kwargs) as t:
                try:
                    t.metadata = t.event('channel')
                except AssertionError:
                    print(self.errors.read_text()[-1200:], flush=True)
                    raise
                t.until(b'fixture>')
                yield t

    def request(self, action='workspace', **kwargs):
        body = dict(root=str(self.host.project), slot=fixture.SLOT, action=action, **kwargs)
        return json.loads(subprocess.check_output([sys.executable, '-I', '-c', self.script.decode()],
            input=json.dumps(body).encode(), env=self.host.env, timeout=10))

    def test_split_rejoin_and_guard_release(self):
        with self.pane() as a:
            primary = a.metadata['instance']
            with self.pane(split=dict(instance=primary, axis='x')) as b:
                right = b.metadata['instance']
                self.assertNotEqual(primary, right)
                left, sibling = self.request()['lanes']
                self.assertEqual(left['window'], sibling['window'])
                self.assertNotEqual(left['pane'], sibling['pane'])
                self.assertEqual((left['clients'], sibling['clients']), (1, 1))
                self.assertTrue(sibling['left'] > left['left'])
                b.process.stdin.write(struct.pack('>IHH', 0, 30, 72))
                for _ in range(20):
                    before, after = self.request()['lanes']
                    if after['width'] == 72:
                        break
                    time.sleep(.05)
                self.assertEqual((before['width'], after['width'], after['height']), (left['width'], 72, 30))
                b.send(b'echo split-$MOSSLAB_LANE; sleep .3; echo done-$MOSSLAB_LANE\r')
                b.until(b'split-1')
                a.send(b'echo primary-$MOSSLAB_LANE\r')
                a.until(b'primary-0')
                self.assertNotIn(b'split-1', a.output)
                self.assertFalse(self.request('release', lane=1, instance=right, force=True)['released'])
            self.assertFalse(self.request('release', lane=1, instance=primary, force=True)['released'])
            self.assertFalse(self.request('release', lane=1, instance=right, force=False)['released'])
            self.assertIn('done-1', self.request('peek', lane=1, instance=right)['text'])
            with self.pane(1, right) as restored:
                self.assertIn(b'done-1', restored.output)
            self.assertTrue(self.request('release', lane=1, instance=right, force=True)['released'])
            a.send(b'echo survived-$MOSSLAB_LANE\r')
            a.until(b'survived-0')
            self.assertEqual(self.request()['lanes'][0]['instance'], primary)

    def test_project_isolation_and_repeated_close(self):
        other = self.host.base / 'second'
        other.mkdir()
        with self.pane(root=other) as b:
            with self.pane() as a:
                previous = a.metadata['instance']
                self.assertNotEqual(previous, b.metadata['instance'])
                a.send(b'export SAMPLE=working; echo job-$$\r')
                a.until(b'job-' + previous.split('-')[2].encode())
            for _ in range(7):
                self.assertFalse(self.request('release', lane=0, instance=previous, force=False)['released'])
                only, = self.request()['lanes']
                self.assertEqual(only['instance'], previous)
                with self.pane(instance=previous) as restored:
                    restored.send(b'echo still-$SAMPLE-$$\r')
                    restored.until(b'still-working-' + str(only['pid']).encode())
            b.send(b'echo other-$MOSSLAB_LANE-$$\r')
            b.until(b'other-0-' + b.metadata['instance'].split('-')[2].encode())
            self.assertNotIn(b'still-working', b.output)

    def test_new_windows_do_not_disrupt_running_jobs(self):
        with self.pane() as primary:
            primary.send(b'sleep .3; echo completed-$MOSSLAB_LANE\r')
            for i in range(1, 7):
                with self.pane(i) as other:
                    self.assertEqual(other.metadata['lane'], i)
                    other.send(b'echo isolated-$MOSSLAB_LANE\r')
                    other.until(b'isolated-%d' % i)
            rows = self.request()['lanes']
            self.assertEqual(len(set(p['window'] for p in rows)), 7)
            self.assertEqual(rows[0]['instance'], primary.metadata['instance'])
            primary.until(b'completed-0')
            self.assertNotIn(b'isolated-', primary.output)

    def test_legacy_is_never_moved_or_released(self):
        raw = os.fsencode(self.host.project) + b'\0' + fixture.SLOT.encode()
        name = 'mosslab-' + hashlib.sha256(raw).hexdigest()[:24]
        tmux = [fixture.TMUX, '-L', name, '-f', '/dev/null']
        env = dict(self.host.env, MOSSLAB_SHELL='1', MOSSLAB_LANE='0', MOSSLAB_WECHAT='0')
        env.pop('TMUX', None)
        subprocess.check_call(tmux + ['new-session', '-d', '-s', name, '/bin/bash', '-i'], env=env)
        legacy, = self.request()['lanes']
        self.assertTrue(legacy['legacy'])
        with self.pane() as fresh:
            self.assertEqual(fresh.metadata['lane'], 1)
            self.assertTrue(fresh.metadata['workspace'])
            with self.pane(31) as extra:
                extra.send(b'echo last-$MOSSLAB_LANE\r')
                extra.until(b'last-31')
                self.assertEqual([p['lane'] for p in self.request()['lanes']], [0, 1, 31])
            with self.pane(0, legacy['instance']) as old:
                self.assertFalse(old.metadata['workspace'])
        self.assertFalse(self.request('release', lane=0, instance=legacy['instance'], force=True)['released'])
        self.assertEqual(self.request()['lanes'][0]['pid'], legacy['pid'])


if __name__ == '__main__':
    unittest.main()
