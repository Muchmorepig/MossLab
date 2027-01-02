"""Check two real local PTYs, one verified interactive fixture and alert delivery."""
from pathlib import Path
import shutil
import subprocess
import tempfile
from playwright.sync_api import expect, sync_playwright
from local_terminal import EXE, fixture

DRIVER = r"""
from pathlib import Path
import os, termios, tty, time
saved = termios.tcgetattr(0)
try:
    tty.setraw(0)
    os.write(1,b'fixture-ready\r\n')
    for i, state in enumerate(['working','done','working','blocked:question',
                               'working','done','idle','idle','working','done']):
        while not Path('.signal-%d' % i).exists():
            time.sleep(.03)
        marker = state.split(':')[0]+':app=codex'
        if ':' in state: marker += ':kind='+state.split(':')[-1]
        os.write(1, ('\033]7501;state=%s\007event-%d\r\n' % (marker,i)).encode())
    os.read(0,1)
finally:
    termios.tcsetattr(0, termios.TCSANOW, saved)
"""


def check(page, url, folder):
    errors = []
    page.on('pageerror', lambda e: errors.append(str(e)))
    page.goto(url)
    get = page.locator
    expect(get('#mtLocal')).to_have_attribute('aria-pressed', 'true')
    get('#mtLocal').click()
    get('#mtRoot').fill(str(folder))
    get('#mtConnect').click()
    get('#mtSessions').click()
    expect(get('#termState')).to_have_text('已连接', timeout=15000)
    signals = folder / '.signals'
    signals.mkdir()
    shutil.copy('/usr/bin/python3', signals / 'codex')
    (signals / 'tui.py').write_text(DRIVER)
    page.keyboard.type('./.signals/codex -I .signals/tui.py')
    page.keyboard.press('Enter')
    expect(get('.xterm-rows')).to_contain_text('fixture-ready')
    tab = get('#termTabShell')
    expect(tab).to_have_attribute('data-cli', 'codex')
    get('#termNewShell').click()
    expect(get('#termState')).to_have_text('已连接', timeout=15000)
    other = get('.term-surface:not([hidden]) textarea')
    expect(other).to_be_focused()
    alerts = get('#cliNotices > div')

    def signal(step, state):
        (folder / f'.signal-{step}').touch()
        expect(tab).to_have_attribute('data-activity', state)

    signal(0, 'working')
    signal(1, 'done')
    signal(2, 'working')
    signal(3, 'question')
    expect(alerts).to_have_count(1)
    expect(alerts).to_contain_text('等待输入')
    expect(other).to_be_focused()
    signal(4, 'working')
    expect(alerts).to_have_count(0)
    signal(5, 'done')
    expect(alerts).to_have_count(0)
    (folder / '.signal-6').touch()
    expect(alerts).to_have_count(1)
    expect(alerts).to_contain_text('已完成')
    expect(tab).to_have_attribute('data-activity', 'done')
    (folder / '.signal-7').touch()
    expect(other).to_be_focused()
    alerts.locator('button').first.click()
    expect(alerts).to_have_count(0)
    expect(tab).to_have_attribute('aria-pressed', 'true')
    expect(other).to_be_focused()
    signal(8, 'working')
    signal(9, 'done')
    page.keyboard.press('Enter')
    expect(tab).not_to_have_attribute('data-cli', 'codex')
    expect(tab.locator('.cli-glyph')).to_have_count(0)
    expect(get('#termProgram')).to_be_empty()
    page.wait_for_timeout(1700)
    expect(alerts).to_have_count(0)
    assert not errors, errors
    print('PASS background CLI alerts, transient completion, click routing, exit cancellation')


if __name__ == '__main__':
    with tempfile.TemporaryDirectory() as tmp, sync_playwright() as pw:
        folder, env = fixture(Path(tmp).resolve())
        with subprocess.Popen([EXE, '--mossterm', '--port', '0'], env=env,
                              stdout=subprocess.PIPE, encoding='utf-8') as proc:
            try:
                proc.stdout.readline()
                url = proc.stdout.readline().strip().split()[-1]
                browser = pw.chromium.launch(executable_path=shutil.which('google-chrome') or shutil.which('chromium'))
                try:
                    check(browser.new_page(), url, folder)
                finally:
                    browser.close()
            finally:
                proc.terminate()
                proc.wait(timeout=10)
