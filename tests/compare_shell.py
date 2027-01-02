"""Four-way PTY comparison with a fixed offline workload and the real xterm parser."""
from pathlib import Path
import json
import struct
import subprocess
import time
import unittest
from unittest.mock import patch
import test_persistent_pty as fixture

ROOT = Path(__file__).resolve().parents[1]
XTERM = r"""
const {Terminal}=require(process.argv[1]);
const terminal=new Terminal({scrollback:50000,cols:120,rows:32});
terminal.write(require('fs').readFileSync(0),()=>{
  const b=terminal.buffer.active, rows=[];
  for(let i=0;i<b.length;i++) rows.push(b.getLine(i).translateToString(true));
  console.log(JSON.stringify({screen:b.type, rows:b.length, output:rows.filter(s=>s.includes('history-')).length,
    first:rows.some(s=>s.includes("history-0000-")),last:rows.some(s=>s.includes("history-9999-"))}));
});
"""


def production_pty():
    """Bundle the same standalone payload the desktop sends over SSH."""
    return b"\n".join((ROOT / "mosslab" / name).read_bytes() for name in (
        "workspace.py", "tmux_control.py", "shell_hooks.py", "cli_foreground.py", "remote_pty.py",
    ))


class TrackingTerminal(fixture.Terminal):
    """Keep MLPTY2 metadata separate from the stream sent to xterm."""
    def __init__(self, process):
        super().__init__(process)
        self.events = []

    def read_frame(self):
        header, = struct.unpack(">I", self.read(4))
        if not header:
            return None
        payload = self.read(header & ~fixture.CONTROL)
        if header & fixture.CONTROL:
            self.events.append(json.loads(payload))
            return b""
        return payload

    def until(self, marker=None):
        deadline = time.monotonic() + 10
        while marker is None or marker not in self.output:
            assert time.monotonic() < deadline, self.output[-1000:]
            data = self.read_frame()
            if data is None:
                assert marker is None, self.output[-1000:]
                self.process.stdin.close()
                return self.process.wait(timeout=5)
            self.output += data


class Compare(unittest.TestCase):
    def test_four_paths(self):
        self.assertIsNotNone(fixture.TMUX)
        results={}
        for title,mode,keep in [('manual','shell',False), ('button','codex',False),
                                ('classic','codex',True), ('control','shell',True)]:
            with self.subTest(title=title):
                test=fixture.PersistentPTY()
                test.setUp()
                self.addCleanup(test.doCleanups)
                test.real_tmux()
                test.env.update(MODE='ignore')
                (test.home/'.bashrc').write_text('export PATH="$HOME:/usr/bin:/bin" PS1="shell-ready>"\n')
                (test.home/'codex').write_text(fixture.CODEX.replace('range(600)','range(10000)')
                    .replace('os.environ["MOSSLAB_PROJECT_ROOT"]','os.getcwd()').replace('os.environ["MOSSLAB_LANE"]','os.environ.get("MOSSLAB_LANE","0")'))
                control=title=='control'
                options = dict(mode=mode, persistent=keep)
                if control:
                    options.update(shellFirst=True, trackCli=True, intent='new', lane=0)
                with patch.object(fixture, 'PTY', production_pty()), patch.object(fixture, 'Terminal', TrackingTerminal):
                    with test.launch(**options) as t:
                        if mode=='shell':
                            t.until(b'shell-ready>')
                            t.send(b'codex\r')
                        t.until(b'codex-ready')
                        t.send(b'history\r')
                        t.until(b'reply-history')
                        raw=t.output
                        metrics=json.loads(subprocess.check_output(['node','-e',XTERM,str(ROOT/'target/mosslab-web/xterm.js')],input=raw))
                        t.send(b'after-scroll\r')
                        t.until(b'reply-after-scroll')
                        if control:
                            channel, = [event['channel'] for event in t.events if 'channel' in event]
                            self.assertTrue(channel['shell'] and channel['instance'], channel)
                            self.assertEqual(channel['lane'], 0)
                            options.update(instance=channel['instance'])
                        if title=='classic':
                            t.request_history(1)
                            snapshot=t.read_history(1)
                            metrics['separate_snapshot']=snapshot['text'].count('history-')
                        results[title]=metrics
                        print(title,metrics,flush=True)
                        if title!='classic':
                            self.assertEqual(metrics['output'],10000)
                            self.assertTrue(metrics['first'] and metrics['last'])
                        else:
                            self.assertGreater(metrics['separate_snapshot'],100)
                        if not keep:
                            t.send(b'quit\r')
                            if mode=='shell': t.send(b'exit\r')
                            self.assertEqual(t.until(),0)
                    if keep:
                        options.update(intent='attach')
                        with test.launch(**options) as t:
                            t.until(b'reply-after-scroll')
                            t.send(b'reconnected\r')
                            t.until(b'reply-reconnected')
                            if control:
                                restored, = [event['channel'] for event in t.events if 'channel' in event]
                                self.assertEqual(restored['instance'], options['instance'])
                            t.send(b'quit\r')
                            if mode=='shell': t.send(b'exit\r')
                            self.assertEqual(t.until(),0)
                        self.assertEqual(len(test.records()),1)
                        print(title, 'reattached same process',flush=True)
        self.assertEqual(len(results),4)


if __name__=='__main__':
    unittest.main()
