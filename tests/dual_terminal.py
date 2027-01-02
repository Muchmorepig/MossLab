"""Multiple real SSH PTYs with a deterministic, offline Codex stand-in on Linux."""
from contextlib import contextmanager
from pathlib import Path
import re
import shlex
import shutil
import subprocess

from playwright.sync_api import expect
from native_smoke import PNG
from figure_browser import check_figure, two_pages
from terminal_browser import close_session


@contextmanager
def mock_codex(tmp, *, approvals=True):
    # Change only this fixture's ssh wrapper. The application still goes through
    # /usr/bin/ssh, sshd, the shipped remote_pty.py and an interactive shell.
    codex = tmp / "codex"
    # A real Linux executable in the foreground, with a raw TTY like the
    # interactive CLI. The temporary driver never calls an external service.
    shutil.copy("/usr/bin/python3", codex)
    driver = tmp / "shell_fixture.py"
    driver.write_text(r"""
import os, termios, time, tty
from pathlib import Path

def reply(s):
    os.write(1, (s + "\r\n").encode())

def read_line():
    line = bytearray()
    while True:
        part = os.read(0, 1)
        if part in (b"", b"\r", b"\n"):
            return bytes(line)
        line.extend(part)
        if line.endswith(b"\x1b[201~"):
            reply("attachment-ready")

saved = termios.tcgetattr(0)
try:
    tty.setraw(0)
    reply("codex-ready")
    for turn in os.environ["MOCK_APPROVALS"].split():
        while not Path(".approval-" + turn).exists():
            time.sleep(.05)
        reply("\033]7501;state=blocked:app=codex:kind=permission\007request-" + turn + "?")
        reply("received-" + turn + "-" + read_line().decode())
        reply("\033]7501;state=done:app=codex\007")
    reply("\033[?2004himage-ready")
    Path(".codex-input").write_bytes(read_line())
    reply("image-received")
    reply("review.pdf")
    Path(".figure-input").write_bytes(read_line())
    reply("region-received")
    read_line()
finally:
    termios.tcsetattr(0, termios.TCSANOW, saved)
""")
    wrapper = tmp / "ssh"
    original = wrapper.read_bytes()
    # A capacity-only run must not react to another test's .approval-* files.
    turns = shlex.quote("1 2" if approvals else "")
    prefix = f"env SHELL=/bin/sh PATH={shlex.quote(str(tmp))}:/usr/bin:/bin MOCK_APPROVALS={turns} MOCK_FIXTURE={shlex.quote(str(driver))} "
    try:
        wrapper.write_text(
            '#!/bin/bash\nargs=("$@")\n'
            f'args[-1]={shlex.quote(prefix)}"${{args[-1]}}"\n'
            f'exec /usr/bin/ssh -F {shlex.quote(str(tmp / "ssh_config"))} "${{args[@]}}"\n'
        )
        yield
    finally:
        wrapper.write_bytes(original)
        codex.unlink()
        driver.unlink()


def paste_png(page, visible, marker):
    field = visible.locator("textarea")
    expect(field).to_be_focused()
    page.context.grant_permissions(["clipboard-read", "clipboard-write"], origin=page.evaluate("location.origin"))
    try:
        # Chrome may re-encode the clipboard PNG. Compare with the actual paste
        # event bytes, using a noisy image large enough to span multiple frames.
        field.evaluate("""async field => {
            const canvas = document.createElement('canvas');
            canvas.width = canvas.height = 128;
            const ctx = canvas.getContext('2d');
            const pixels = ctx.createImageData(128, 128);
            crypto.getRandomValues(pixels.data);
            ctx.putImageData(pixels, 0, 0);
            const png = await new Promise(resolve => canvas.toBlob(resolve, 'image/png'));
            await navigator.clipboard.write([new ClipboardItem({'image/png': png})]);
            document.addEventListener('paste', e => {
                field.pasted = e.clipboardData.files[0].arrayBuffer().then(b => Array.from(new Uint8Array(b)));
            }, {capture:true, once:true});
        }""")
        page.keyboard.press("Control+v")
        expect(visible.locator(".xterm-rows")).to_contain_text(marker, timeout=15000)
        return bytes(field.evaluate("field => field.pasted"))
    finally:
        page.context.clear_permissions()


def check_image_paste(page, visible, project):
    rows = visible.locator(".xterm-rows")
    expect(rows).to_contain_text("image-ready")
    pasted = paste_png(page, visible, "attachment-ready")
    # The suffix must reach the mock on the same line, with no automatic Enter.
    page.keyboard.type(" check")
    page.keyboard.press("Enter")
    expect(rows).to_contain_text("image-received")
    line = (project / ".codex-input").read_bytes()
    match = re.fullmatch(rb"\x1b\[200~([^\x1b\r\n]+)\x1b\[201~ check", line)
    assert match, line[:160]
    name, = shlex.split(match[1].decode())
    path = Path(name)
    assert path.parent == project / ".mosslab/images"
    assert re.fullmatch(r"\d{8}-\d{6}-[a-f0-9]{16}\.png", path.name)
    assert len(pasted) > 24576 and path.read_bytes() == pasted
    assert (path.stat().st_mode | path.parent.stat().st_mode) & 0o077 == 0
    return path, pasted


def install_manual_codex(project):
    # This fixture must be an actual foreground executable, not a shell script
    # named codex (which would run as /bin/sh). It is local to this test project.
    tools = project / ".manual-cli"
    tools.mkdir()
    subprocess.run(["gcc", "-x", "c", "-", "-o", tools / "codex"], check=True, text=True, input=r"""
#include <stdio.h>
#include <string.h>
#include <termios.h>
#include <unistd.h>

int main(void) {
    struct termios saved, raw;
    char root[4096];
    if (!getcwd(root, sizeof root) || tcgetpgrp(0) != getpid() || tcgetattr(0, &saved)) return 1;
    raw = saved;
    cfmakeraw(&raw);
    if (tcsetattr(0, TCSANOW, &raw)) return 1;
    setbuf(stdout, NULL);
    printf("\033[?2004h\033[?1000h\033[?1006hmanual-ready\r\n"
           "plot/test.pdf\r\n"
           "files │ No preview available for this file\r\n"
           "      │ \r\n"
           "      │ test.pdf\r\n"
           "      │ in %s/plot/\r\n", root);
    char draft[8192];
    size_t n = 0;
    int c;
    while ((c = getchar()) != EOF && c != '\r' && c != '\n' && n < sizeof draft) {
        draft[n++] = c;
        if (n >= 6 && !memcmp(draft + n - 6, "\033[201~", 6)) printf("attachment-ready\r\n");
    }
    printf("\033[?1006l\033[?1000l\033[?2004l");
    if (tcsetattr(0, TCSANOW, &saved) || (c != '\r' && c != '\n')) return 1;
    FILE *out = fopen(".manual-cli/input", "wb");
    return !out || fwrite(draft, 1, n, out) != n || fclose(out);
}
""")
    return tools


def check_manual_codex(page, visible, project, socket, enter):
    tools = install_manual_codex(project)
    rows = visible.locator(".xterm-rows")
    output = tools / "input"
    images = project / ".mosslab" / "images"
    before = set(images.iterdir())
    (project / "plot").mkdir()
    (project / "plot" / "test.pdf").write_bytes(two_pages(b"0 1 0"))
    enter('PATH="$PWD/.manual-cli:$PATH" codex && echo back-$ml')
    expect(rows).to_contain_text("/plot/")
    expect(page.locator("#termPasteImage")).to_have_js_property("hidden", False)
    # Exercise the placeholder in the right pane with TUI mouse tracking active.
    # The draft comparison below also detects stray mouse reports sent to Codex.
    panel = page.locator("#figurePanel")
    # Closing the top preview schedules a resize and then an xterm reflow.
    # The text nodes have no pointer events. Measure their real screen cells
    # only after the surface has regained its full height.
    screen_rows = visible.locator(".xterm-rows > div")
    full_height = screen_rows.count()
    for action in ("placeholder", "toolbar", "path"):
        if action == "toolbar":
            page.locator("#termFigure").click()
        else:
            direct = action == "path"
            text = "plot/test.pdf" if direct else "No preview available for this file"
            target = screen_rows.filter(has_text=text)
            expect(target).to_be_visible()
            page.keyboard.down("Control")
            try:
                target.scroll_into_view_if_needed()
                box = target.bounding_box()
                page.mouse.click(box["x"] + (30 if direct else 150), box["y"] + box["height"] / 2)
            finally:
                page.keyboard.up("Control")
        expect(panel, f"Manual Codex PDF from {action}").to_be_visible()
        expect(page.locator("#figurePath")).to_have_value("plot/test.pdf")
        expect(page.locator("#figureStage canvas")).to_be_visible(timeout=15000)
        page.locator("#figureClose").click()
        expect(panel).to_be_hidden()
        expect(screen_rows).to_have_count(full_height)
        expect(visible.locator("textarea")).to_be_focused()
    pasted = paste_png(page, visible, "attachment-ready")
    assert not output.exists()
    enter(" check")
    expect(rows).to_contain_text("back-two")
    path, = set(images.iterdir()) - before
    assert path.suffix == ".png" and path.read_bytes() == pasted
    word, = re.fullmatch(rb"\x1b\[200~([^\x1b\r\n]+)\x1b\[201~ check", output.read_bytes()).groups()
    assert shlex.split(word.decode()) == [str(path)]

    # Same PTY, same clipboard, but the foreground process is now a plain Shell.
    # A plain Shell does not expose the image tool or send screenshots.
    expect(page.locator("#termPasteImage")).to_have_js_property("hidden", True)
    frames = []

    def record(frame):
        frames.append(frame)

    socket.on("framesent", record)
    try:
        page.keyboard.press("Control+v")
        # Wait for the clipboard task and avoid depending on transient messages.
        page.evaluate("new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(resolve)))")
        assert not any(isinstance(f, bytes) or '"image"' in f for f in frames), frames
        assert set(images.iterdir()) == before | {path}
    finally:
        socket.remove_listener("framesent", record)
    page.context.grant_permissions(["clipboard-write"], origin=page.evaluate("location.origin"))
    try:
        page.evaluate("navigator.clipboard.writeText('echo pasted-$ml')")
        page.keyboard.press("Control+v")
        enter("")
        expect(rows).to_contain_text("pasted-two")
    finally:
        page.context.clear_permissions()
    print("PASS manual Codex Ctrl-click placeholder, toolbar PDF, image paste, explicit Enter and plain Shell fallback")


def check_dual(page, project_path, tmp):
    project = Path(project_path)
    visible = page.locator("#termScreen .term-surface:not([hidden])")
    rows = visible.locator(".xterm-rows")
    codex = page.locator("#termShellTabs [data-cli=codex]")
    shell = page.locator("#termTabShell")
    shells = page.locator("#termTabs [data-kind=shell]")
    tabs = page.locator("#termShellTabs .shell-tab")
    second = shells.nth(1)
    sockets = []

    def observe(socket):
        sockets.append(socket)

    page.on("websocket", observe)

    def enter(text):
        expect(visible.locator("textarea")).to_be_focused()
        page.keyboard.type(text)
        page.keyboard.press("Enter")

    def reply(turn):
        page.keyboard.press("Control+Alt+j")
        expect(codex).to_have_attribute("aria-pressed", "true")
        expect(rows).to_contain_text(f"request-{turn}?")
        expect(rows).not_to_contain_text("shell-one")
        expect(rows).not_to_contain_text("shell-two")
        enter("decline")
        expect(rows).to_contain_text(f"received-{turn}-decline")
        expect(page.locator("#termAlert")).to_be_hidden()
        expect(page.locator("#termLatest")).to_be_hidden()

    # Exercise the account-specific missing and inconclusive states independently
    # of runner preinstalls. Neither may open a Codex PTY or prevent Shell access.
    endpoint = "**/api/remote/codex-status"
    for value, result in [(None, "无法确认"), (False, "没有找到 Codex")]:
        page.route(endpoint, lambda route: route.fulfill(json={"available": value}))
        page.locator("#termStartSettings").click()
        expect(page.locator("#pref-general")).to_be_visible()
        page.locator("[data-pref=ssh]").click()
        expect(page.locator("#appSettings #pref-ssh")).to_be_visible()
        page.locator("#termRecheckCodex").click()
        expect(page.locator("#termRecheckCodex")).to_be_enabled()
        expect(page.locator("#termProbeResult")).to_contain_text(result)
        page.locator("#closeSettings").click()
        page.unroute(endpoint)
        expect(page.locator("#termCodex,#termResume,#termTabResume,#termTabCodex,#termCodexGroup,#termHistoryMode")).to_have_count(0)
        expect(page.locator("#termShell")).to_be_enabled()
        page.keyboard.press("Control+Alt+c")
        if page.locator("#codexCenter").is_visible():
            page.keyboard.press("Escape")
        expect(page.locator("#termStart")).to_be_visible()
        assert not sockets
    with mock_codex(tmp):
        page.locator("#termProbeRetry").click()
        expect(page.locator("#termProbeResult")).to_contain_text("可使用 Codex", timeout=20000)
        expect(page.locator("#termStart .term-launch .primary:visible")).to_have_id("termShell")
        print("PASS missing Codex, SSH errors, non-launching shortcuts and live account recheck")
        page.locator("#termShell").click()
        expect(page.locator("#termState")).to_have_text("已连接", timeout=25000)
        expect(page.locator("#termPasteImage")).to_have_js_property("hidden", True)
        expect(page.locator("#termScreen .xterm")).to_have_count(1)
        assert len(sockets) == 1
        # Ordinary shells must retain xterm's plain text paste, without an upload.
        frames = []
        sockets[0].on("framesent", lambda frame: frames.append(frame))
        visible.locator("textarea").evaluate("""(field, png) => {
            const data = new DataTransfer();
            data.items.add(new File([new Uint8Array(png)], 'sample.png', {type:'image/png'}));
            data.setData('text/plain', 'ml=one; echo shell-$ml');
            field.dispatchEvent(new ClipboardEvent('paste', {clipboardData:data, bubbles:true, cancelable:true}));
        }""", list(PNG))
        enter("")
        expect(rows).to_contain_text("shell-one")
        assert not any(isinstance(f, str) and '"image"' in f for f in frames)
        page.locator("#termNewShell").click()
        expect(shells).to_have_count(2)
        expect(second).to_have_attribute("aria-pressed", "true")
        expect(page.locator("#termState")).to_have_text("已连接", timeout=25000)
        enter("ml=two; echo shell-$ml")
        expect(rows).to_contain_text("shell-two")
        page.locator("#termNewShell").click()
        expect(shells).to_have_count(3)
        expect(page.locator("#termState")).to_have_text("已连接", timeout=25000)
        enter('codex -I "$MOCK_FIXTURE"')
        expect(rows).to_contain_text("codex-ready", timeout=25000)
        expect(codex).to_have_attribute("aria-pressed", "true")
        expect(page.locator("#termScreen .xterm")).to_have_count(3)
        expect(page.locator("#termPasteImage")).to_have_js_property("hidden", False)
        second.click()
        enter("touch .approval-1")
        expect(rows).to_contain_text("shell-two")
        expect(rows).not_to_contain_text("shell-one")
        expect(page.locator("#termAlert")).to_contain_text("待确认")
        expect(visible.locator("textarea")).to_be_focused()
        expect(rows).not_to_contain_text("codex-ready")
        reply(1)

        shell.click()
        expect(rows).to_contain_text("shell-one")
        expect(rows).not_to_contain_text("shell-two")
        # Relative navigation switches between ordinary Shell slots.
        page.keyboard.press("Control+Alt+ArrowRight")
        expect(second).to_have_attribute("aria-pressed", "true")
        page.keyboard.press("Control+Alt+ArrowLeft")
        expect(shell).to_have_attribute("aria-pressed", "true")

        rename = page.locator("#termRenameInput")
        shell.dblclick()
        rename.fill("discard")
        rename.press("Escape")
        expect(page.locator("#termRenameDialog")).to_be_hidden()
        expect(shell).to_contain_text("Shell 1")
        shell.dblclick()
        rename.fill("运行日志")
        rename.press("Enter")
        expect(shell).to_contain_text("运行日志")
        expect(visible.locator("textarea")).to_be_focused()
        page.keyboard.press("Control+Alt+0")
        expect(rows).to_contain_text("received-1-decline")
        page.keyboard.press("Control+Alt+2")
        expect(rows).to_contain_text("shell-two")
        page.locator('[data-panel="server"]').click()
        page.locator("#tree").get_by_role("button", name="review.md", exact=True).click()
        view = page.locator("#fileView")
        expect(view.locator("h1")).to_have_text("Review", timeout=15000)
        view.evaluate("v => {v.scrollTop=360; v.focus()}")
        (project / ".approval-2").touch()
        expect(page.locator("#termPeekState")).to_contain_text("待确认")
        expect(view).to_be_focused()
        reply(2)
        expect(view).to_be_visible()
        assert view.evaluate("v=>v.scrollTop") == 360
        page.locator("#terminalTab").click()
        expect(codex).to_have_attribute("aria-pressed", "true")
        image, pasted = check_image_paste(page, visible, project)
        check_figure(page, visible, project)
        assert page.evaluate("typeof window.createReviewLayout === 'function'")
        page.once("dialog", lambda d: d.accept())
        codex.locator("..").locator(".shell-close").click()
        expect(second).to_have_attribute("aria-pressed", "true")
        expect(page.locator("#termScreen .xterm")).to_have_count(2)
        enter("echo surviving-$ml")
        expect(rows).to_contain_text("surviving-two")
        assert image.read_bytes() == pasted
        print("PASS Codex image paste, persistent private project image, explicit Enter and shell text paste")
        page.keyboard.press("Control+Alt+k")
        expect(shell).to_have_attribute("aria-pressed", "true")
        enter("echo surviving-$ml")
        expect(rows).to_contain_text("surviving-one")
        # A background close must preserve the exact foreground command line,
        # even if the user cancels the confirmation before trying again.
        second.click()
        expect(visible.locator("textarea")).to_be_focused()
        page.keyboard.type("echo preserved-")
        close_first = tabs.filter(has_text="运行日志").locator("button.shell-close")
        for accept, count in [(False, 2), (True, 1)]:
            with page.expect_event("dialog") as prompt:
                page.once("dialog", lambda d: d.accept() if accept else d.dismiss())
                close_first.click()
            assert "运行日志" in prompt.value.message
            expect(shells).to_have_count(count)
            expect(rows).to_contain_text("surviving-two")
            expect(visible.locator("textarea")).to_be_focused()
        enter("$ml")
        expect(rows).to_contain_text("preserved-two")
        assert len(sockets) == 3

        # Slot 2 keeps its shortcut when slot 1 is vacated and reused.
        page.keyboard.press("Control+Alt+t")
        expect(shells).to_have_count(2)
        expect(page.locator("#termState")).to_have_text("已连接", timeout=25000)
        enter("ml=new; echo fresh-$ml")
        expect(rows).to_contain_text("fresh-new")
        page.keyboard.press("Control+Alt+2")
        expect(rows).to_contain_text("preserved-two")
        page.keyboard.press("Control+Alt+1")
        expect(rows).to_contain_text("fresh-new")
        page.once("dialog", lambda d: d.accept())
        tabs.filter(has=page.locator('[aria-pressed="true"]')).locator("button.shell-close").click()
        expect(page.locator("#termScreen .xterm")).to_have_count(1)
        expect(rows).to_contain_text("surviving-two")
        enter("echo remaining-$ml")
        expect(rows).to_contain_text("remaining-two")
        check_manual_codex(page, visible, project, sockets[1], enter)
        assert len(sockets) == 4
        close_session(page)
        expect(page.locator("#termStart")).to_be_visible()
    page.remove_listener("websocket", observe)
    print("PASS independent SSH shells, shortcuts, rename, targeted close, Codex approvals and Markdown")


def check_limit(page, tmp):
    """Opening a sixth Shell works. Switching to Codex never consumes another slot."""
    shells = page.locator("#termShellTabs [data-kind=shell]")
    screens = page.locator("#termScreen .xterm")
    visible = page.locator("#termScreen .term-surface:not([hidden])")
    codex = page.locator("#termShellTabs [data-cli=codex]")
    capacity = page.locator("#termCapacity")
    notice = page.locator("#termLimitNotice")
    sockets = []

    def observe(socket):
        sockets.append(socket)

    def close_current(remaining):
        expect(visible.locator("textarea")).to_be_focused()
        page.once("dialog", lambda d: d.accept())
        page.keyboard.press("Control+Alt+w")
        expect(screens).to_have_count(remaining)

    expect(page.locator("#termStart")).to_be_visible()
    page.on("websocket", observe)
    with mock_codex(tmp, approvals=False):
        for count in range(1, 6):
            page.keyboard.press("Control+Alt+t")
            expect(shells).to_have_count(count)
            expect(page.locator("#termState")).to_have_text("已连接", timeout=25000)
            expect(visible.locator("textarea")).to_be_focused()
        expect(capacity).to_contain_text("5/32")
        expect(page.locator("#termNewShell")).to_be_enabled()
        page.keyboard.press("Control+Alt+t")
        expect(screens).to_have_count(6)
        expect(page.locator("#termState")).to_have_text("已连接", timeout=25000)
        assert len(sockets) == 6
        expect(notice).to_be_hidden()

        close_current(5)
        close_current(4)
        page.keyboard.press("Control+Alt+t")
        expect(page.locator("#termState")).to_have_text("已连接", timeout=25000)
        page.keyboard.type('codex -I "$MOCK_FIXTURE"')
        page.keyboard.press("Enter")
        expect(visible.locator(".xterm-rows")).to_contain_text("codex-ready", timeout=25000)
        expect(codex).to_have_attribute("aria-pressed", "true")
        expect(shells).to_have_count(5)
        expect(capacity).to_contain_text("5/32")
        expect(page.locator("#termNewShell")).to_be_enabled()
        page.keyboard.press("Control+Alt+1")
        expect(shells.first).to_have_attribute("aria-pressed", "true")
        page.keyboard.press("Control+Alt+c")
        expect(codex).to_have_attribute("aria-pressed", "true")
        expect(visible.locator(".xterm-rows")).to_contain_text("codex-ready")
        expect(notice).to_be_hidden()
        expect(screens).to_have_count(5)
        assert len(sockets) == 7
        # Add existing Shell and Codex tabs. Rearranging the
        # views must not open another PTY or redirect the active shell input.
        page.keyboard.press("Control+Alt+d")
        page.locator('#paneMenu [data-axis=x]').click()
        page.locator('#paneMenu [data-pane-action=show]').first.click()
        expect(visible).to_have_count(2)
        pane = page.locator('.term-surface[aria-label="Shell 1"]')
        expect(pane.locator("textarea")).to_be_focused()
        page.keyboard.type("echo split-active")
        page.keyboard.press("Enter")
        expect(pane.locator(".xterm-rows")).to_contain_text("split-active")
        expect(page.locator('.term-surface[aria-label="Shell 5"] .xterm-rows')).not_to_contain_text("split-active")
        page.locator("#termSplit").click()
        page.locator('#paneMenu [data-pane-action=rotate]').click()
        expect(page.locator(".pane-divider")).to_have_attribute("aria-orientation", "horizontal")
        page.locator(".pane-heading.current").get_by_text("放大", exact=True).click()
        expect(visible).to_have_count(1)
        page.locator("#termSplit").click()
        expect(visible).to_have_count(2)
        page.locator(".pane-heading.current").get_by_text("收起", exact=True).click()
        expect(visible).to_have_count(1)
        expect(codex).to_have_attribute("aria-pressed", "true")
        assert len(sockets) == 7
        for remaining in range(4, -1, -1):
            close_current(remaining)
        expect(page.locator("#termStart")).to_be_visible()
    page.remove_listener("websocket", observe)
    print("PASS sixth SSH tab and Ctrl+Alt+C focus without launch")
