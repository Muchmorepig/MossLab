"""Four-way PTY comparison with a fixed offline workload and the real xterm parser."""
from pathlib import Path
import json
import os
import shutil
import subprocess
import time
import unittest
from unittest.mock import patch
import test_persistent_pty as fixture

ROOT = Path(__file__).resolve().parents[1]
PROBE = ROOT / "mosslab/tmux_control.py"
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
def prototype():
    marker = b'        if config["mode"] == "shell":'
    assert fixture.PTY.count(marker)==1
    return PROBE.read_bytes()+b'\n'+fixture.PTY.replace(marker, b"""
        if config.get("controlProbe"):
            slot = config["slot"]
            name = tmux_name(slot, 0)
            os.environ.update(MOSSLAB_PROJECT_ROOT=os.getcwd(), MOSSLAB_SLOT=slot,
                              MOSSLAB_LANE="0", MOSSLAB_SHELL="1", MOSSLAB_WECHAT="0")
            tmux = os.path.abspath(shutil.which("tmux"))
            mask = prepare_tmux()
            command = ["/bin/sh", "-c", 'umask "$1"; shift; exec "$@"', "sh", f"{mask:04o}", shell, "-i"]
            sys.exit(run_tmux_control(tmux,name,None if config.get("intent")=="attach" else command))
""" + marker)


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
                source=prototype() if control else fixture.PTY
                options=dict(mode=mode,persistent=keep,controlProbe=control)
                with patch.object(fixture, 'PTY',source):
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
                        with test.launch(**options,intent='attach') as t:
                            t.until(b'reply-after-scroll')
                            t.send(b'reconnected\r')
                            t.until(b'reply-reconnected')
                            t.send(b'quit\r')
                            if mode=='shell': t.send(b'exit\r')
                            self.assertEqual(t.until(),0)
                        self.assertEqual(len(test.records()),1)
                        print(title, 'reattached same process',flush=True)
        self.assertEqual(len(results),4)


if __name__=='__main__':
    unittest.main()
