"""Compare two production PTY paths in headless Chrome. Timing is diagnostic only."""
import base64
import json
import math
import shutil
import time
from unittest.mock import patch

from playwright.sync_api import sync_playwright

from compare_shell import ROOT, TrackingTerminal, fixture, production_pty

# Progress rewrites and SGR should change rendering without entering copied text.
WORKLOAD = r'''
import sys
for i in range(10000):
    if i % 25 == 0:
        sys.stdout.write("\r\033[33m进度 %d/10000\033[0m\r\033[K" % i)
    print("\033[36mrow-%04d\033[0m 分析图谱  counts[%d] = load('plots/heatmap-%04d.pdf')" % (i, i, i),
          flush=i == 0)
'''

SURFACE = r"""() => {
  window.terms = [];
  window.create = () => {
    const el = document.body.appendChild(document.createElement('div'));
    if (terms.length) el.style.cssText = 'position:absolute;top:0;visibility:hidden';
    const t = new Terminal({cols:120, rows:32, scrollback:50000,
                            smoothScrollDuration:0, scrollOnUserInput:false});
    t.open(el);
    terms.push(t);
    return t;
  };
  window.write = (term, data) => new Promise(resolve => term.write(data, resolve));
  window.decode = s => Uint8Array.from(atob(s), c => c.charCodeAt(0));
  window.draw = async encoded => {
    await write(t, decode(encoded));
    await new Promise(resolve => {
      const sub = t.onRender(() => { sub.dispose(); resolve(); });
      t.refresh(0, t.rows - 1);
    });
  };
  window.input = '';
  window.take = () => { const data=input; input=''; return data; };
  window.t = create();
  t.onData(s => input += s);
  t.onBinary(s => input += s);
  t.focus();
}"""

CHECK = r"""() => {
  const b = t.buffer.active;
  const rows = Array.from({length:b.length}, (_,i) => b.getLine(i).translateToString(true));
  const start = rows.findIndex(s => s.startsWith('row-0000 '));
  for (let i=0; i<10000; i++) {
    const id = String(i).padStart(4,'0');
    const expected = "row-"+id+" 分析图谱  counts["+i+"] = load('plots/heatmap-"+id+".pdf')";
    if (rows[start+i] !== expected) throw Error('Unexpected row '+i+': '+rows[start+i]);
  }
  if (b.type !== 'normal' || rows.some(s=>s.includes('进度'))) throw Error('Unexpected progress history');
  t.scrollToLine(start+4999);
  t.selectLines(start+4999, start+5006);
  const text = t.getSelection();
  t.clearSelection();
  t.scrollToBottom();
  return text;
}"""


def encode(data):
    return base64.b64encode(data).decode('ascii')


def stats(samples):
    values = sorted(samples)
    return dict(samples=len(values), **{
        'p%d' % p: round(values[math.ceil(p / 100 * len(values))-1], 2) for p in (50, 95)
    })


def heap(cdp):
    # Separate V8 heap and backing stores (including typed array storage).
    # These are renderer measurements, not total browser or OS process RSS.
    cdp.send('HeapProfiler.collectGarbage')
    usage = cdp.send('Runtime.getHeapUsage')
    return {k: round(usage[k] / 2**20, 2) for k in ('usedSize', 'backingStorageSize') if k in usage}


def exercise(page, terminal, persistent):
    cdp = page.context.new_cdp_session(page)
    assets = ROOT / 'target/mosslab-web'
    page.add_script_tag(path=str(assets / 'xterm.js'))
    page.add_style_tag(path=str(assets / 'xterm.css'))
    memory = {'empty': heap(cdp)}
    page.evaluate(SURFACE)
    terminal.until(b'MOSS-ready>')
    assert any(e.get('channel', {}).get('shell') for e in terminal.events) == persistent
    page.evaluate('encoded => draw(encoded)', encode(terminal.output))
    terminal.output = b''
    start = time.perf_counter()
    terminal.send(b'python3 "$HOME/workload.py"\r')
    terminal.until(b'row-0000')
    first = len(terminal.output)
    page.evaluate('encoded => draw(encoded)', encode(terminal.output))
    first_ms = (time.perf_counter() - start) * 1000
    terminal.until(b'MOSS-ready>')
    page.evaluate('encoded => draw(encoded)', encode(terminal.output[first:]))
    data = encode(terminal.output)
    copied = page.evaluate(CHECK)
    expected = [f"row-{i:04d} 分析图谱  counts[{i}] = load('plots/heatmap-{i:04d}.pdf')"
                for i in range(4999, 5007)]
    assert copied.splitlines() == expected, copied
    memory['one'] = heap(cdp)

    # Count only renders in which the viewport actually moved. Wheel events
    # may be coalesced, so frame counts need not equal input event counts.
    page.mouse.move(120, 120)
    page.evaluate("""() => {
      window.renderTimes = [];
      let y = t.buffer.active.viewportY;
      window.sub = t.onRender(() => {
        const next = t.buffer.active.viewportY;
        if (next !== y) { renderTimes.push(performance.now()); y = next; }
      });
      take();
    }""")
    for _ in range(80):
        page.mouse.wheel(0, -140)
    page.wait_for_function('renderTimes.length >= 3 && t.buffer.active.viewportY < t.buffer.active.baseY')
    times = page.evaluate('() => { sub.dispose(); return renderTimes; }')
    assert not page.evaluate('take()'), 'wheel input was forwarded to the PTY'
    assert not any('scrollback' in e for e in terminal.events)
    page.evaluate('() => { t.scrollToBottom(); t.focus(); }')

    echoes = []
    for key in 'abcdefghijklmnop':
        terminal.output = b''
        start = time.perf_counter()
        page.keyboard.press(key)
        value = page.evaluate('take()')
        assert value == key, value
        terminal.send(value.encode())
        terminal.until(key.encode())
        page.evaluate('encoded => draw(encoded)', encode(terminal.output))
        echoes.append((time.perf_counter() - start) * 1000)
    terminal.send(b'\x15exit 0\r')
    assert terminal.until() == 0
    assert not any('scrollback' in e for e in terminal.events)

    # Replay identical PTY bytes into independent buffers, like background tabs.
    lengths = page.evaluate("""async encoded => {
      const data = decode(encoded);
      for (let i=1; i<5; i++) await write(create(), data);
      return terms.map(term => term.buffer.active.length);
    }""", data)
    assert len(lengths) == 5 and min(lengths) >= 10000, lengths
    memory['five'] = heap(cdp)
    print('Chrome PTY', json.dumps(dict(
        mode='persistent' if persistent else 'plain', first_output_render_ms=round(first_ms, 2),
        scroll_render_gap_ms=stats([b-a for a,b in zip(times, times[1:])]),
        key_to_echo_render_ms=stats(echoes), renderer_MiB=memory, rows=lengths,
        local_scroll=True, copied_rows=len(expected))), flush=True)
    return copied


def run(browser, persistent):
    host = fixture.PersistentPTY()
    host.setUp()
    page = browser.new_page()
    try:
        if persistent:
            host.real_tmux()
        (host.home / '.bashrc').write_text('export PATH="/usr/bin:/bin" PS1="MOSS-ready> "\n')
        (host.home / 'workload.py').write_text(WORKLOAD)
        with patch.object(fixture, 'PTY', production_pty()), patch.object(fixture, 'Terminal', TrackingTerminal):
            with host.launch(mode='shell', persistent=persistent, shellFirst=True, trackCli=True,
                             intent='new', lane=0) as terminal:
                return exercise(page, terminal, persistent)
    finally:
        page.close()
        host.doCleanups()


if __name__ == '__main__':
    with sync_playwright() as pw:
        browser = pw.chromium.launch(executable_path=shutil.which('google-chrome') or shutil.which('chromium'))
        try:
            print('Headless Chrome', browser.version, 'local PTY + Playwright, no network', flush=True)
            plain = run(browser, False)
            persistent = run(browser, True)
            assert plain == persistent
        finally:
            browser.close()
