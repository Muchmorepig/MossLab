"""Real project PTY control, legacy coexistence and guarded pane release."""
from contextlib import contextmanager
import hashlib
import json
import os
from pathlib import Path
import runpy
import struct
import subprocess
import sys
import time
import unittest
from unittest.mock import patch

from compare_shell import ROOT, fixture, production_pty
from test_shell_integration import ShellTerminal


@unittest.skipUnless(sys.platform.startswith('linux'), 'Linux /proc required')
class LegacyJobs(unittest.TestCase):
    def test_nonforeground_jobs_and_missing_children_file(self):
        check = runpy.run_path(str(ROOT / 'mosslab/codex_sessions.py'))['legacy_has_jobs']
        # The parent owns a new process session. Its child shares the session
        # (as a reparented job would) or starts a separate one (PPID fallback).
        for detached in (False, True):
            command = ('import subprocess, sys; '
                       'p = subprocess.Popen([sys.executable, "-c", "input()"], '
                       f'start_new_session={detached}); print(p.pid, flush=True); p.wait()')
            with subprocess.Popen([sys.executable, '-c', command], stdin=subprocess.PIPE,
                                  stdout=subprocess.PIPE, start_new_session=True) as parent:
                try:
                    child = int(parent.stdout.readline())
                    self.assertEqual(os.getsid(child), child if detached else parent.pid)
                    read = Path.read_bytes

                    def children(path):
                        if path.name == 'children':
                            if detached:
                                raise FileNotFoundError
                            return b''
                        return read(path)

                    with patch.object(Path, 'read_bytes', children):
                        self.assertTrue(check(parent.pid))
                finally:
                    parent.communicate(b'\n', timeout=5)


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

        self.agent = b'\n'.join((ROOT / 'mosslab' / f).read_bytes()
                                 for f in ('codex_socket.py', 'managed_codex.py'))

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
        boot = ('import sys;agent=dict(__name__="mosslab_agent");'
                f'exec(sys.stdin.buffer.read({len(self.agent)}),agent);exec(sys.stdin.buffer.read({len(self.script)}))')
        return json.loads(subprocess.check_output([sys.executable, '-I', '-c', boot],
            input=self.agent + self.script + json.dumps(body).encode(), env=self.host.env, timeout=10))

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

    def legacy(self, lane, wechat=False):
        # Old Shell launch, with its own private socket, env flags and exec chain.
        raw = os.fsencode(self.host.project) + b'\0' + fixture.SLOT.encode()
        if lane:
            raw += b'\0' + str(lane).encode()
        name = 'mosslab-' + hashlib.sha256(raw).hexdigest()[:24]
        env = dict(self.host.env, MOSSLAB_SHELL='1', MOSSLAB_LANE=str(lane),
                   MOSSLAB_WECHAT=str(int(wechat)), MOSSLAB_SLOT=fixture.SLOT,
                   MOSSLAB_PROJECT_ROOT=str(self.host.project), TERM='xterm-256color')
        env.pop('TMUX', None)
        env.pop('TMUX_PANE', None)
        self.host.logs.mkdir(mode=0o700, parents=True, exist_ok=True)

        def query(*args):
            return subprocess.check_output([fixture.TMUX, '-L', name, '-f', '/dev/null', *args],
                cwd=self.host.logs, env=env, text=True, timeout=4).strip()
        query('new-session', '-d', '-s', name, '-c', '#{MOSSLAB_PROJECT_ROOT}', '--',
              '/bin/sh', '-c', 'umask "$1" && shift && exec "$@"', 'sh', '0022', '/bin/bash', '-i')
        for _ in range(80):
            if 'fixture>' in query('capture-pane', '-p'):
                break
            time.sleep(.03)
        else:
            self.fail('legacy shell did not start')
        return query

    def test_legacy_close_only_the_confirmed_original_idle_pane(self):
        self.legacy(2, wechat=True)
        with self.pane() as live:
            fresh, old = self.request('inspect')['lanes']
            self.assertTrue(old['canEndLegacy'], old)
            self.assertEqual(fresh['instance'], live.metadata['instance'])
            args = dict(lane=2, instance=old['instance'])
            for value in (False, 1, 'true', None):
                self.assertFalse(self.request('endLegacy', confirmed=value, **args)['released'])
            self.assertFalse(self.request('endLegacy', lane=0, instance=fresh['instance'], confirmed=True)['released'])
            self.assertFalse(self.request('release', force=True, **args)['released'])
            with self.pane(2, old['instance']):
                self.assertEqual(self.request('endLegacy', confirmed=True, **args)['reason'], 'attached')
            self.assertTrue(self.request('endLegacy', confirmed=True, **args)['released'])
            self.assertEqual([p['instance'] for p in self.request()['lanes']], [fresh['instance']])
            self.legacy(2)
            self.assertFalse(self.request('endLegacy', confirmed=True, **args)['released'])
            self.assertTrue(self.request('inspect')['lanes'][1]['canEndLegacy'])
            live.send(b'echo live-$MOSSLAB_LANE\r')
            live.until(b'live-0')

    def test_legacy_close_protects_tasks_secondary_panes_and_primary(self):
        self.legacy(0, wechat=True)
        foreground = self.legacy(1)
        background = self.legacy(2)
        split = self.legacy(3)
        snapshot = self.request('inspect')['lanes']
        self.assertEqual(snapshot[0]['endLegacyReason'], 'protected')
        self.assertTrue(all(p['canEndLegacy'] for p in snapshot[1:]), snapshot)
        foreground('send-keys', 'sleep 60', 'Enter')
        background('send-keys', 'sleep 60 &', 'Enter')
        split('split-window', '-d', '/bin/bash', '-i')
        time.sleep(.15)
        for p in self.request('inspect')['lanes']:
            self.assertFalse(p['canEndLegacy'], p)
            self.assertIn(p['endLegacyReason'], ('protected', 'busy'))
        for p in snapshot:
            result = self.request('endLegacy', confirmed=True, instance=p['instance'], lane=p['lane'])
            self.assertFalse(result['released'])
        self.assertEqual([p['instance'] for p in self.request()['lanes']], [p['instance'] for p in snapshot])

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
