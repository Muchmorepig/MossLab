"""Linux PTY acceptance test. Real Codex TUI, loopback-only Responses fixture."""
import base64
import http.server
import json
import os
from pathlib import Path
import re
import select
import shutil
import subprocess
import sys
import tempfile
import threading
import time

from playwright.sync_api import sync_playwright
from compare_shell import ROOT, TrackingTerminal, fixture, production_pty


class Mock(http.server.BaseHTTPRequestHandler):
    def log_message(self, *args):
        pass

    def do_POST(self):
        self.rfile.read(int(self.headers.get('Content-Length', '0')))
        self.send_response(200)
        self.send_header('Content-Type', 'text/event-stream')
        self.send_header('Connection', 'close')
        self.end_headers()

        def event(t, **extra):
            frame = json.dumps({'type': t, **extra})
            self.wfile.write(f'event: {t}\ndata: {frame}\n\n'.encode())
            self.wfile.flush()

        event('response.created', response={'id': 'r_123', 'status': 'in_progress'})
        # Hold the fourth response until xterm has actually drawn the working
        # indicator. A mock that responds instantly can skip this frame.
        if self.server.release is not None:
            self.server.release.wait(20)
        text = '\n\n'.join(f'ATAC-{i:03d} 分析图谱 plots/heatmap-{i:03d}.pdf 记录' for i in range(1, 81))
        item = dict(type='message', role='assistant', id='msg_1', status='in_progress', content=[])
        event('response.output_item.added', output_index=0, item=item)
        part = dict(type='output_text', text='', annotations=[])
        loc = dict(item_id='msg_1', output_index=0, content_index=0)
        event('response.content_part.added', part=part, **loc)
        event('response.output_text.delta', delta=text, **loc)
        event('response.output_text.done', text=text, **loc)
        item.update(status='completed', content=[dict(part, text=text)])
        event('response.output_item.done', output_index=0, item=item)
        event('response.completed', response=dict(id='r_123', status='completed', output=[item]))


def run(n, browser, h, server):
    port = server.server_port
    server.release = threading.Event() if n == 4 else None
    work = h / 'Work'
    work.mkdir()
    (h / '.codex').mkdir()
    (h / '.bashrc').write_text("PS1='MOSS-ready> '\n")
    env = dict(PATH=os.environ['PATH'], HOME=str(h), CODEX_HOME=str(h/'.codex'),
               SHELL='/bin/bash', LANG='C.UTF-8', LC_ALL='C.UTF-8', TERM='xterm-256color',
               TMUX_TMPDIR=str(h), XDG_RUNTIME_DIR=str(h),
               HTTPS_PROXY='http://127.0.0.1:1', HTTP_PROXY='http://127.0.0.1:1',
               NO_PROXY='localhost,127.0.0.1', RUST_LOG='error')
    (h / '.codex/config.toml').write_text(f'''model="gpt-5.4"
model_provider="offline"
check_for_update_on_startup=false
sandbox_mode="read-only"
project_doc_max_bytes=0
[analytics]
enabled=false
[feedback]
enabled=false
[model_providers.offline]
name="Loopback simulator"
base_url="http://127.0.0.1:{port}/v1"
wire_api="responses"
requires_openai_auth=false
supports_websockets=false
[projects."{work}"]
trust_level="trusted"
''')
    page = browser.new_page()
    page.set_content('<body><div id="t"></div></body>')
    assets = ROOT / 'target/mosslab-web'
    page.add_script_tag(path=str(assets / 'xterm.js'))
    page.add_style_tag(path=str(assets / 'xterm.css'))

    def fresh_terminal():
        page.evaluate("""() => {
          window.t?.dispose?.();
          document.querySelector('#t').replaceChildren();
          window.t=new Terminal({cols:100,rows:24,scrollback:50000,scrollOnUserInput:false});
          t.open(document.querySelector('#t')); t.focus();
          window.responses='';
          t.onData(d=>window.responses+=d);
          window.flush=()=>{const v=window.responses; window.responses=''; return v};
        }""")

    fresh_terminal()
    manual = n in [1, 4]
    cfg = dict(root=str(work), slot=fixture.SLOT, mode='shell' if manual else 'codex',
               rows=24, cols=100, persistent=n in [3, 4])
    if n == 4:
        cfg.update(shellFirst=True, trackCli=True, intent='new', lane=0)
    script = h / 'relay.py'
    script.write_bytes(production_pty())
    p = t = None
    done = False
    raw = bytearray()

    def connect():
        nonlocal p, t, done
        done = False
        raw.clear()
        p = subprocess.Popen([sys.executable, '-I', str(script)], env=env, cwd=work, bufsize=0,
                             stdin=subprocess.PIPE, stdout=subprocess.PIPE)
        t = TrackingTerminal(p)
        p.stdin.write(json.dumps(cfg).encode() + b'\n')
        assert t.read(7) == b'MLPTY2\n'

    def foreground_job(instance):
        # Check the live job, not just the tmux session (which also owns Bash).
        shell = int(instance.split('-')[2])
        group = int(Path(f'/proc/{shell}/stat').read_bytes().rsplit(b') ', 1)[1].split()[5])
        assert group > 0 and group != shell
        started = Path(f'/proc/{group}/stat').read_bytes().rsplit(b') ', 1)[1].split()[19]
        return group, started

    def pump(period):
        nonlocal done
        end = time.monotonic() + period
        while not done and time.monotonic() < end:
            if not select.select([p.stdout], [], [], max(0, end-time.monotonic()))[0]:
                break
            data = t.read_frame()
            if data is None:
                done = True
                break
            if not data:
                continue
            raw.extend(data)
            resp = page.evaluate("""enc=>new Promise(resolve=>
                t.write(Uint8Array.from(atob(enc),c=>c.charCodeAt(0)),()=>resolve(window.flush())))""",
                                 base64.b64encode(data).decode())
            if resp:
                t.send(resp.encode())

    def state():
        return page.evaluate("""() => {
          let b=t.buffer.active;
          let text=Array.from({length:b.length},(_,i)=>b.getLine(i).translateToString(true)).join('\\n');
          return {type:b.type,baseY:b.baseY,viewportY:b.viewportY,text};
        }""")

    def wait_for(token, limit=15):
        end = time.monotonic() + limit
        while not done and time.monotonic() < end:
            pump(.12)
            screen = state()['text']
            if token in screen:
                return
        raise AssertionError((n, token, state()['text'][-650:]))

    def wait_activity(match):
        deadline = time.monotonic() + 12
        while not done and time.monotonic() < deadline:
            pump(.12)
            status = page.evaluate('()=>window.cliSummary')
            if match(status):
                return status
        raise AssertionError((page.evaluate('()=>window.cliSummary'), state()['text'][-500:]))

    def wheel(dy):
        page.mouse.wheel(0, dy)
        page.wait_for_timeout(100)
        reply = page.evaluate('()=>window.flush()')
        if reply:
            t.send(reply.encode())
        pump(.35)
        return reply

    try:
        connect()
        if manual:
            wait_for('MOSS-ready>')
            if n == 4:
                t.send(b"printf 'before-codex-%02d\\n' {1..48}\r")
                wait_for('before-codex-48')
            t.send(b'codex --no-daemon\r')
        wait_for('gpt-5.4')
        pump(.4)
        if n == 4:
            deadline = time.monotonic() + 5
            while True:
                jobs = [e['foreground'] for e in t.events if 'foreground' in e]
                if jobs and jobs[-1]['cli'] == 'codex':
                    break
                assert time.monotonic() < deadline and not done, jobs
                pump(.12)
            page.add_script_tag(path=str(ROOT / 'mosslab/cli-activity.js'))
            page.evaluate("""job=>{
              const activity=mossCliActivity.create(), view=mossCliActivity.create();
              const summary=window.cliSummary={notices:[]};
              let timer;
              function update(event={}) {
                const r=activity.update({...job,...event});
                summary.state=r.state;
                summary.delay=r.delay;
                if(r.notify)summary.notices.push(r.notify);
                clearTimeout(timer);
                if(r.delay!==null)timer=setTimeout(update,r.delay);
              }
              t.parser.registerOscHandler(7501,osc=>{update({osc});return true});
              t.onTitleChange(title=>update({title}));
              t.onWriteParsed(()=>{
                const b=t.buffer.active;
                const lines=Array.from({length:t.rows},(_,i)=>b.getLine(b.baseY+i)?.translateToString(true));
                // Also exercise a terminal where OSC metadata is unavailable.
                summary.screen=view.update({...job,lines,output:true}).state;
                update({lines,output:true});
              });
            }""", jobs[-1])
        t.send(b'test-output')
        pump(.3)
        t.send(b'\r')
        if n == 4:
            wait_activity(lambda s: s.get('screen') == s.get('state') == 'working')
            server.release.set()
        wait_for('ATAC-080')
        pump(.8)
        screen = state()
        markers = lambda data: len(re.findall(r'ATAC-[0-9]{3}', data))
        metrics = dict(mode=n, buffer=screen['type'], base=screen['baseY'],
                       markers=markers(screen['text']), mouse=b'\x1b[?1006h' in raw)
        if n == 4:
            channel, = [event['channel'] for event in t.events if 'channel' in event]
            assert channel['shell'] and channel['instance'] and channel['lane'] == 0, channel
            foreground = [event['foreground']['cli'] for event in t.events if 'foreground' in event]
            assert foreground and foreground[-1] == 'codex', foreground
            metrics['foreground'] = foreground[-1]
        if n == 3:
            t.request_history(1)
            pump(1.)
            metrics['separate_snapshot'] = max(
                [markers(e.get('scrollback', {}).get('text', '')) for e in t.events] + [0])
            assert metrics['separate_snapshot'] >= 60, metrics
        else:
            page.mouse.move(140, 120)
            reply = wheel(-1000)
            rolled = state()
            metrics.update(wheel_event='<64;' in reply,
                           local_rows=screen['viewportY'] - rolled['viewportY'],
                           cli_scrolled='Back to bottom' in rolled['text'])
            if screen['type'] == 'alternate':
                assert metrics['wheel_event'] and metrics['cli_scrolled'], metrics
            else:
                assert metrics['local_rows'] > 0 and metrics['markers'] == 80, metrics
            wheel(1000)
            page.evaluate('()=>t.scrollToBottom()')
        if n == 4:
            status = wait_activity(lambda s: s.get('screen') == 'idle' and s['notices'] and s['delay'] is None)
            assert status['notices'] == ['done'], status
            metrics['activity_notices'] = status['notices']
            instance = channel['instance']
            job = foreground_job(instance)
            p.stdin.close()
            assert p.wait(timeout=5) == 0
            p.stdout.close()
            fresh_terminal()
            cfg.update(intent='attach', instance=instance)
            connect()
            wait_for('ATAC-')
            assert state()['type'] == 'alternate'
            assert [e['channel'] for e in t.events if 'channel' in e] == [channel]
            assert foreground_job(instance) == job
            metrics['reattached'] = True
        t.send(b'/exit')
        pump(.3)
        t.send(b'\r')
        if manual:
            wait_for('MOSS-ready>', 6)
            if n == 4:
                restored = state()
                assert restored['type'] == 'normal'
                lines = re.findall(r'(?m)^before-codex-(\d\d)$', restored['text'])
                assert lines == [f'{i:02d}' for i in range(1, 49)], lines
                metrics['restored_shell_rows'] = len(lines)
                # Wait for the next foreground poll before closing the shell.
                deadline = time.monotonic() + 3
                while not done and time.monotonic() < deadline:
                    foreground = [e['foreground'] for e in t.events if 'foreground' in e]
                    if foreground and not foreground[-1]['cli']:
                        break
                    pump(.12)
                assert foreground and foreground[0]['cli'] == 'codex', foreground
                assert not foreground[-1]['cli'] and not foreground[-1]['hooked'], foreground
                metrics['foreground_cleared'] = True
            assert 'codex resume' in state()['text'] or 'codex resume' in raw.decode(errors='ignore')
            t.send(b'exit\r')
        pump(2.)
        assert done, (metrics, state()['text'][-500:])
        p.stdin.close()
        assert p.wait(timeout=5) == 0
        if n == 1:
            # The temporary real CLI rollout contains both event and response
            # records. A history read must return each visible message once.
            def history(**fields):
                req = dict(root=str(work), slot=fixture.SLOT, **fields)
                return json.loads(subprocess.check_output(
                    [sys.executable, '-I', str(ROOT / 'mosslab/codex_sessions.py')],
                    env=env, cwd=work, input=json.dumps(req).encode(), timeout=8))
            thread, = history()['history']
            messages = history(action='transcript', threadId=thread['id'])['messages']
            assert [m['role'] for m in messages] == ['user', 'assistant'], [m['role'] for m in messages]
            assert messages[0]['text'] == 'test-output' and markers(messages[1]['text']) == 80
            results = history(action='transcript', threadId=thread['id'], query='ATAC-073')['messages']
            assert results == messages[1:]
            metrics['transcript_messages'] = len(messages)
        print('Real CLI', json.dumps(dict(metrics, exit_ok=True)), flush=True)
        return metrics
    finally:
        if server.release is not None:
            server.release.set()
        page.close()
        if p is not None:
            p.stdin.close()
            try:
                p.wait(timeout=2)
            except subprocess.TimeoutExpired:
                p.kill()
                p.wait()
            p.stdout.close()
        for s in (h / ('tmux-%d' % os.getuid())).glob('mosslab-*'):
            subprocess.run(['tmux', '-S', str(s), 'kill-server'], env=env, capture_output=True)


if __name__ == '__main__':
    with http.server.ThreadingHTTPServer(('127.0.0.1', 0), Mock) as srv, sync_playwright() as pw:
        threading.Thread(target=srv.serve_forever, daemon=True).start()
        browser = pw.chromium.launch(executable_path=shutil.which('google-chrome') or shutil.which('chromium'),
                                     headless=True)
        try:
            for n in list(map(int, sys.argv[1:])) or range(1, 5):
                with tempfile.TemporaryDirectory(dir='/tmp') as tmp:
                    run(n, browser, Path(tmp), srv)
        finally:
            srv.shutdown()
            browser.close()
