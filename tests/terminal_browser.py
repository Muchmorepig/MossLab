"""Browser checks for the native SSH terminal. All connections stay on loopback."""
import base64
import http.client
import os
import re
from urllib.parse import urlsplit

from playwright.sync_api import expect


def check_access(url):
    """The app's ordinary HTTP URL and Origin alone cannot grant a remote shell."""
    local = urlsplit(url)
    protocol = "mosslab." + local.fragment.removeprefix("terminal=")
    origin = "http://" + local.netloc
    for source, secret in ((None, protocol), ("https://example.org", protocol), (origin, "mosslab.wrong")):
        headers = {"Upgrade": "websocket", "Connection": "Upgrade", "Sec-WebSocket-Version": "13",
                   "Sec-WebSocket-Key": base64.b64encode(os.urandom(16)).decode(),
                   "Sec-WebSocket-Protocol": secret}
        if source:
            headers["Origin"] = source
        client = http.client.HTTPConnection(local.hostname, local.port, timeout=5)
        try:
            client.request("GET", "/api/terminal", headers=headers)
            assert client.getresponse().status == 403
        finally:
            client.close()


def check_fold(page, marker):
    rows = page.locator("#termScreen .xterm-rows")
    expect(rows).to_contain_text(marker)
    page.locator("#termCollapse").click()
    expect(page.locator("#termLive")).to_be_hidden()
    expect(page.locator("#termLastStatus")).to_have_text("会话已结束")
    expect(page.locator("#termShell")).to_be_visible()
    page.locator("#termRestore").click()
    expect(rows).to_contain_text(marker)
    expect(page.locator("#termTabs .tab-close")).to_be_visible()


def set_status_bar(page, opener, visible):
    page.locator(opener).click()
    dialog = page.locator("#appSettings")
    expect(dialog.locator("#pref-general")).to_be_visible()
    expect(dialog.locator("[data-pref=general]")).to_have_attribute("aria-current", "page")
    toggle = dialog.locator("#settingsBar")
    expect(toggle).to_be_checked(checked=not visible)
    with page.expect_response(lambda r: r.url.endswith("/api/preferences") and
                              r.request.post_data_json.get("status_bar") is visible) as saved:
        toggle.set_checked(visible)
    assert saved.value.ok and saved.value.json()["status_bar"] is visible
    expect(toggle).to_be_enabled()
    page.keyboard.press("Escape")
    expect(dialog).to_be_hidden()
    expect(page.locator("#termStatusBar")).to_be_visible(visible=visible)


def close_session(page):
    stop = page.locator("#termShellTabs .shell-close")
    expect(stop).to_have_accessible_name(re.compile(r"关闭 Shell [1-5]"))
    expect(stop).not_to_contain_text("断开")
    page.once("dialog", lambda dialog: dialog.accept())
    stop.click()
    expect(page.locator("#termScreen .xterm")).to_have_count(0)
    expect(page.locator("#termRestore")).to_be_hidden()
    expect(page.locator("#termStatusBar")).to_be_visible()


def check_dock(page, directory, command):
    """A real shell waits for input while a long Markdown file stays readable."""
    from pathlib import Path

    server = page.locator('[data-panel="server"]')
    view = page.locator("#fileView")
    peek = page.locator("#termPeek")
    term = page.locator("#termLive")
    rows = page.locator("#termScreen .xterm-rows")
    project = Path(directory)
    (project/"review.md").write_text("# Review\n\n" + "Marchantia\n\n" * 100, encoding="utf-8")
    command(r"while [ ! -e .signal ]; do sleep .05; done; "
            r"printf '\033]9;<b>test-notification</b>\007Review? '; "
            "read -r reply; printf 'answer=%s\\n' \"$reply\"")
    server.click()
    tree = page.locator("#tree")
    tree.get_by_role("button", name="review.md", exact=True).click()
    expect(view.locator("h1")).to_have_text("Review", timeout=15000)
    view.evaluate("v => {v.scrollTop=450; window.reviewArticle=v.firstChild; v.focus()}")
    expect(peek).to_be_visible()
    # Hiding the status bar must not close the waiting shell or disable shortcuts.
    set_status_bar(page, "#termSettings", False)
    page.keyboard.press("Control+Backquote")
    expect(term).to_be_visible()
    expect(page.locator("#termInline #termState")).to_be_visible()
    set_status_bar(page, "#deskSettings", True)
    page.locator("#termMinimize").click()
    view.focus()
    (project/".signal").touch()
    expect(page.locator("#termPeekState")).to_have_text("待查看", timeout=10000)
    expect(view).to_be_focused()
    expect(peek).not_to_contain_text("test-notification")
    peek.click()
    expect(rows).to_contain_text("Review?")
    expect(view).to_be_visible()
    expect(page.locator("#termScreen textarea")).to_be_focused()
    command("allow-once")
    expect(rows).to_contain_text("answer=allow-once")
    expect(page.locator("#termFind, #termSearch")).to_have_count(0)
    view.click()
    expect(term).to_be_hidden()
    expect(peek).to_contain_text("已连接")
    page.keyboard.press("Control+Backquote")
    expect(term).to_be_visible()
    page.locator("#termPin").click()
    old = term.bounding_box()["height"]
    page.locator("#termDivider").press("ArrowUp")
    assert term.bounding_box()["height"] > old
    view.click()
    expect(term).to_be_visible()
    page.locator('[data-panel="chat"]').click()
    expect(term).to_be_visible()
    server.click()
    expect(view).to_be_visible()
    assert view.evaluate("v=>v.firstChild===window.reviewArticle && v.scrollTop===450")
    page.locator("#termFocus").click()
    expect(page.locator("#termFocus")).to_have_attribute("aria-pressed","true")
    page.locator("#termFocus").click()
    page.locator("#termMinimize").click()
    expect(view).to_be_focused()
    assert view.evaluate("v=>v.firstChild===window.reviewArticle && v.scrollTop===450")
    peek.click()
    close_session(page)
    expect(server).to_have_attribute("aria-current", "page")
    expect(view).to_be_visible()
    assert view.evaluate("v=>v.firstChild===window.reviewArticle && v.scrollTop===450")
    page.locator("#terminalTab").click()
    expect(page.locator("#termStart")).to_be_visible()
    page.locator("#termShell").click()
    expect(page.locator("#termState")).to_have_text("已连接", timeout=25000)
    server.click()
    page.locator("#fileClose").click()
    tree.get_by_role("button", name="plot.pdf", exact=True).click()
    expect(view.locator("canvas")).to_be_visible(timeout=15000)
    page.locator("#fileTools").get_by_role("button", name="放大").click()
    page.wait_for_function("() => document.querySelector('#fileView canvas').clientWidth > document.querySelector('#fileView').clientWidth")
    view.evaluate("v => { v.scrollTop=180; window.pdfCanvas=v.firstChild; }")
    page.keyboard.press("Control+Alt+j")
    expect(term).to_be_visible()
    command("printf 'dock-ok-%s\\n' 17")
    expect(rows).to_contain_text("dock-ok-17")
    page.keyboard.press("Control+Backquote")
    expect(term).to_be_hidden()
    expect(page.locator("#fileTools")).to_contain_text("125%")
    assert view.evaluate("v=>v.firstChild===window.pdfCanvas && v.scrollTop===180")
    page.locator("#fileClose").click()
    tree.get_by_role("button", name="实验.xlsx", exact=True).click()
    selector = page.locator('#fileTools select')
    selector.select_option(label="汇总")
    peek.click()
    page.locator("#termMinimize").click()
    expect(view).to_contain_text("合计")
    expect(selector.locator("option:checked")).to_have_text("汇总")
    page.locator("#fileClose").click()
    tree.get_by_role("button", name="样本 计数.csv", exact=True).click()
    query = page.locator("#fileTools input[type=search]")
    query.fill("测试行777")
    peek.click()
    # Type real key events after the shortcut has transferred focus between controls.
    page.keyboard.type(r"while [ ! -e .bell ]; do sleep .05; done; printf '\007'")
    page.keyboard.press("Enter")
    page.locator("#termMinimize").click()
    query.focus()
    (project/".bell").touch()
    expect(page.locator("#termPeekState")).to_have_text("待查看")
    expect(query).to_be_focused()
    expect(query).to_have_value("测试行777")
    page.keyboard.press("Control+Alt+j")
    expect(rows).to_be_visible()
    expect(view).to_contain_text("0777")
    # A structured blocked state survives viewing and is cleared only by
    # the terminal program itself. It never answers the request for the user.
    page.keyboard.type(r"printf '\033]7501;state=blocked:app=codex:kind=permission\007'; "
                       r"read -r answer; printf '\033]7501;state=done:app=codex\007'")
    page.keyboard.press("Enter")
    expect(page.locator("#termAlert")).to_have_text("待确认")
    page.locator("#termMinimize").click()
    expect(page.locator("#termPeekState")).to_have_text("待确认")
    peek.click()
    expect(page.locator("#termAlert")).to_be_visible()
    page.keyboard.type("decline")
    page.keyboard.press("Enter")
    expect(page.locator("#termProgram")).to_have_text("Codex · 已完成")
    expect(page.locator("#termAlert")).to_be_hidden()
    expect(page.locator("#termScreen .xterm")).to_have_count(1)
    page.locator("#fileClose").click()
    page.locator("#terminalTab").click()
    expect(page.locator("#termScreen textarea")).to_be_focused()
    print("PASS dock, OSC 9/BEL, focus, live reply, pin, resize, Markdown/PDF/XLSX/CSV state")


def check_scrollback(page, directory):
    """Linux runner. Use the real PTY, shell, xterm renderer and input path."""
    expect(page.locator("#termStatusBar")).to_be_visible()
    page.locator("#terminalTab").click()
    expect(page.locator("#termPath")).to_have_text(directory)
    set_status_bar(page, "#termSettings", False)
    set_status_bar(page, "#termStartSettings", True)
    auto = page.locator("#termAutoCollapse")
    expect(auto).not_to_be_checked()
    page.locator("#termShell").click()
    status = page.locator("#termState")
    expect(status).to_have_text("已连接", timeout=25000)
    expect(page.locator("#termStatusBar")).to_be_visible()
    expect(page.locator("#termDetails #termLabel")).to_be_visible()
    expect(page.locator("#termDetails #termRoot")).to_have_text(directory)
    # Test the first Shell, before the tmux history test explicitly opens a file.
    assert not page.evaluate("typeof window.createReviewLayout === 'function'")
    expect(page.locator("#termPasteImage")).to_have_js_property("hidden", True)
    expect(page.locator(".term-bar .term-identity")).to_have_count(0)
    expect(page.locator("#termCollapse")).to_be_hidden()
    rows = page.locator("#termScreen .xterm-rows")

    def command(text):
        page.keyboard.insert_text(text)
        page.keyboard.press("Enter")

    command("pwd; test -t 0 && test -t 1 && printf 'PTY-%d\\n' 42")
    expect(rows).to_contain_text("PTY-42")
    expect(rows).to_contain_text(directory)
    check_dock(page, directory, command)
    # Returning from a hidden split gives xterm a fresh paint before it can
    # report the full-page PTY dimensions. Verify the actual remote size too.
    expect(page.locator("#termSize")).to_have_text(re.compile(r"\d+ × \d+"))
    initial_size = page.locator("#termSize").inner_text()
    cols, lines = initial_size.split(" × ")
    command("printf 'page-size=%s\\n' \"$(stty size)\"")
    expect(rows).to_contain_text(f"page-size={lines} {cols}")
    expect(page.locator("#termFocusShortcuts")).to_be_hidden()
    # A new binding takes effect even in xterm. In particular, Ctrl+Shift+F
    # is available again, and the terminal must not receive any control bytes.
    terminal_input = page.locator("#termScreen textarea")
    expect(terminal_input).to_be_focused()
    page.keyboard.insert_text("printf 'binding-check=%s\\n' left")
    focus = page.locator("#termFocus")
    for chord, pressed in (("Ctrl+Shift+F", "true"), ("F2", "false"),
                           ("Ctrl+P", "true"), ("Ctrl+Shift+P", "false")):
        page.evaluate("value=>window.mossKeys.apply({terminalFocus:value})", chord)
        expect(focus).to_have_attribute("title", re.compile(re.escape(chord)))
        page.keyboard.press(chord.replace("Ctrl", "Control"))
        expect(focus).to_have_attribute("aria-pressed", pressed)
        expect(terminal_input).to_be_focused()
    page.evaluate("window.mossKeys.apply({})")
    expect(focus).to_have_attribute("aria-keyshortcuts", "Control+Shift+J")
    command("right")
    expect(rows).to_contain_text("binding-check=leftright")
    page.keyboard.press("Control+Shift+j")
    expect(page.locator("#termSize")).not_to_have_text(initial_size)
    expect(page.locator("#termFocus")).to_have_attribute("aria-pressed", "true")
    expect(page.locator("#termSize")).to_have_text(re.compile(r"\d+ × \d+"))
    expect(page.locator("#termFocusShortcuts")).to_be_visible()
    # Help must not send its shortcut, search terms or Escape to a partially typed command.
    expect(terminal_input).to_be_focused()
    page.keyboard.insert_text("printf 'help-check=%s\\n' pre")
    page.keyboard.press("Control+Shift+/")
    expect(page.locator("#shortcutSearch")).to_be_focused()
    page.keyboard.type("Ctrl+Alt+C")
    page.locator("#shortcutSearch").fill("")
    page.keyboard.press("Escape")
    expect(page.locator("#shortcutDialog")).to_be_hidden()
    expect(terminal_input).to_be_focused()
    expect(page.locator("#termFocus")).to_have_attribute("aria-pressed", "true")
    command("served")
    expect(rows).to_contain_text("help-check=preserved")
    print("PASS keyboard shortcut help preserves focused SSH input and terminal mode")
    cols, lines = page.locator("#termSize").inner_text().split(" × ")
    command("stty size")
    expect(rows).to_contain_text(f"{lines} {cols}")
    page.locator("#termFocus").click()
    expect(page.locator("#termFocusShortcuts")).to_be_hidden()
    expect(page.locator("#termSize")).to_have_text(initial_size)
    # Cross several flow-control windows. The DOM should have one row per
    # visible terminal line, and scrolling up must not stop incoming data.
    command("seq -f 'row-%06g' 1 40000")
    expect(rows).to_contain_text("row-040000", timeout=25000)
    count = int(page.locator("#termSize").inner_text().split(" × ")[1])
    expect(rows.locator(":scope > div")).to_have_count(count)
    page.locator("#termScreen .xterm-screen").hover()
    page.mouse.wheel(0, -1500)
    latest = page.locator("#termLatest")
    expect(latest).to_be_visible()
    expect(rows).not_to_contain_text("row-040000")
    # Confirm the tail made it over SSH even while history was visible.
    before = rows.inner_text()
    command("seq -f 'more-%06g' 1 5000")
    expect(latest).to_contain_text("有新输出")
    page.locator('#tabs [data-panel="chat"]').click()
    page.locator("#terminalTab").click()
    expect(rows).to_have_text(before, use_inner_text=True)
    latest.click()
    expect(rows).to_contain_text("more-005000", timeout=15000)
    expect(latest).to_be_hidden()
    command("printf 'running-%d\\n' 12; sleep 30")
    expect(rows).to_contain_text("running-12")
    page.keyboard.press("Control+c")
    command("printf 'interrupt-%d\\n' 34; exit")
    expect(rows).to_contain_text("interrupt-34")
    expect(status).to_have_text("会话已结束")
    print(f"PASS OpenSSH PTY, interrupt, resize and scrollback in 45000 output lines with {count} DOM rows")
    check_fold(page, "interrupt-34")
    page.locator("#termScreen .xterm-screen").hover()
    # One physical notch can scroll a single row on a restored terminal.
    # Move past the final blank line and compare an actual earlier data row.
    for _ in range(6):
        page.mouse.wheel(0, -240)
    expect(latest).to_be_visible()
    expect(rows).not_to_contain_text("interrupt-34")
    marker = re.search(r"(?:row|more)-[0-9]{6}", rows.inner_text())
    assert marker
    check_fold(page, marker.group())
    latest.click()
    expect(rows).to_contain_text("interrupt-34")
    page.locator("#termCollapse").click()
    with page.expect_response(lambda r: r.url.endswith("/api/research/terminal-settings")) as saved:
        auto.check()
    assert saved.value.ok

    def launch():
        page.locator("#termShell").click()
        expect(status).to_have_text("已连接", timeout=25000)
        expect(page.locator("#termRestore")).to_be_hidden()
        expect(rows).not_to_contain_text("interrupt-34")

    launch()
    page.locator("#termFocus").click()
    # Delay only the parser's final acknowledgement. The backend must not
    # announce exit (and fold the UI) before the renderer has consumed it.
    page.evaluate("""() => {
        const send = WebSocket.prototype.send;
        const deferred = [];
        WebSocket.prototype.send = function (data) {
            if (typeof data === 'string' && JSON.parse(data).ack) {
                deferred.push(() => send.call(this, data));
            } else send.call(this, data);
        };
        window.releaseAcks = () => {
            WebSocket.prototype.send = send;
            deferred.forEach(ack => ack());
            return deferred.length;
        };
    }""")
    command("printf 'done-%d\\n' 41; exit 0")
    expect(rows).to_contain_text("done-41")
    expect(status).to_have_text("已连接")
    assert page.evaluate("releaseAcks()") > 0
    expect(page.locator("#termRestore")).to_be_visible()
    expect(page.locator("#termFocus")).to_have_attribute("aria-pressed", "false")
    page.locator("#termRestore").click()
    expect(rows).to_contain_text("done-41")
    page.locator("#termCollapse").click()
    launch()
    command("exit 9")
    expect(status).to_have_text("会话已结束，退出码 9")
    page.locator("#termCollapse").click()
    expect(page.locator("#termLastStatus")).to_contain_text("退出码 9")
    launch()
    command("printf 'retry-%d\\n' 42; exit 1")
    expect(status).to_have_text("会话已结束，退出码 1")
    expect(rows).to_contain_text("retry-42")
    page.locator("#termShellTabs .tab-retry").click()
    expect(status).to_have_text("已连接", timeout=25000)
    expect(rows).not_to_contain_text("retry-42")
    expect(page.locator("#termShellTabs .tab-retry")).to_be_hidden()
    command("seq -f 'read-%04g' 1 900")
    expect(rows).to_contain_text("read-0900")
    page.locator("#termScreen .xterm-screen").hover()
    page.mouse.wheel(0, -1500)
    expect(latest).to_be_visible()
    command("exit 0")
    expect(status).to_have_text("会话已结束")
    expect(latest).to_be_visible()
    page.locator("#termCollapse").click()
    launch()
    # Cancel preserves the running shell. Confirm discards it even with
    # automatic folding enabled. The next launch must get a fresh PTY.
    command("ML_OLD_SHELL=running; printf 'before-%s\\n' \"$ML_OLD_SHELL\"")
    expect(rows).to_contain_text("before-running")
    page.once("dialog", lambda dialog: dialog.dismiss())
    page.locator("#termShellTabs .shell-close").click()
    page.locator("#termScreen textarea").focus()
    command("printf 'cancel-%s\\n' \"$ML_OLD_SHELL\"")
    expect(rows).to_contain_text("cancel-running")
    close_session(page)
    expect(page.locator("#terminalTab")).to_have_attribute("aria-current", "page")
    expect(page.locator("#termStart")).to_be_visible()
    launch()
    command("printf 'reopen-%s\\n' \"${ML_OLD_SHELL-fresh}\"")
    expect(rows).to_contain_text("reopen-fresh")
    expect(rows).not_to_contain_text("cancel-running")
    close_session(page)
    print("PASS status bar, close and reconnect, output restore, focus and automatic collapse")


WINDOWS_PASTE_PNG = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR4nGOISuH+DwADrgHJDBBcpAAAAABJRU5ErkJggg=="


def paste_windows_fixture(page, *, mixed=False):
    """Exercise the WebView2 paste event without accessing the system clipboard."""
    expect(page.locator("#termPasteImage")).to_have_js_property("hidden", mixed)
    page.locator("#termScreen .term-surface:visible textarea").evaluate("""(el, [png, mixed]) => {
        el.focus();
        const bytes = Uint8Array.from(atob(png), c => c.charCodeAt(0));
        const clipboardData = new DataTransfer();
        clipboardData.items.add(new File([bytes], 'fixture.png', {type:'image/png'}));
        if (mixed) clipboardData.setData('text/plain', 'SHELL_PASTE');
        el.dispatchEvent(new ClipboardEvent('paste', {clipboardData, bubbles:true, cancelable:true}));
    }""", [WINDOWS_PASTE_PNG, mixed])


def check_windows_terminal(page, tmp, close_native):
    """Windows WebView2 talks to the local AsyncSSH test peer in windows_tree."""
    from figure_browser import choose_layout
    from playwright.sync_api import Error as PlaywrightError

    frames = []

    def observe(ws):
        # Record frame sizes only, never the connection URL or terminal data.
        ws.on("framereceived", lambda data: frames.append((type(data).__name__, len(data))))

    page.on("websocket", observe)
    page.locator("#terminalTab").click()
    expect(page.locator("#termStatusBar")).to_be_visible()
    expect(page.locator("#termCodex, #termResume, #termTabCodex")).to_have_count(0)
    page.locator("#termShell").click()
    status = page.locator("#termState")
    expect(status).to_have_text("已连接", timeout=25000)
    rows = page.locator("#termScreen .xterm-rows")
    expect(rows).to_contain_text("shell-ready")
    expect(page.locator("#termPasteImage")).to_have_js_property("hidden", True)
    page.keyboard.type("codex")
    page.keyboard.press("Enter")
    expect(rows).to_contain_text("codex-ready")
    expect(page.locator("#termTabShell")).to_have_attribute("data-cli", "codex")
    expect(page.locator(".shell-close")).to_have_accessible_name("关闭 Shell 1")
    # Resolve the asynchronous clipboard read only after a replacement Codex
    # has appeared in this very tab. Neither job should receive the old file.
    page.evaluate("""() => {
        const item = {types:['image/png'], getType:()=>new Promise(resolve=>{
            window.releaseTestImage = () => resolve(new Blob(['stale'], {type:'image/png'}));
        })};
        Object.defineProperty(navigator, 'clipboard', {
            configurable:true, value:{read:async()=>[item]}
        });
    }""")
    try:
        page.keyboard.press("Control+Shift+v")
        page.wait_for_function("typeof window.releaseTestImage === 'function'")
        page.keyboard.type("x")
        expect(rows).to_contain_text("new-codex-ready")
        page.evaluate("window.releaseTestImage()")
        expect(page.locator("#termImageStatus")).to_be_hidden()
    finally:
        page.evaluate("() => { delete navigator.clipboard; delete window.releaseTestImage; }")
    paste_windows_fixture(page)
    expect(rows).to_contain_text("image-pasted", timeout=15000)
    print("PASS WebView2 verified CLI, image paste and targeted insertion over Windows OpenSSH", flush=True)
    opener = page.locator("#termFigure")
    opener.click()
    expect(page.locator("#figurePanel")).to_be_visible()
    layout = page.locator("#figureLayout")
    expect(layout).to_have_value("top")
    choose_layout(page, "#figureLayout", "window")
    expect(opener).to_have_attribute("data-window-ready", "true", timeout=15000)
    expect(opener).to_have_attribute("aria-expanded", "true")
    expect(page.locator("#figurePanel")).to_be_hidden()
    expect(layout).to_be_enabled()
    # A native WebView has no JS opener. Some WebView2 builds also omit it
    # from CDP, so allow time for target discovery after the channel handshake.
    for _ in range(20):
        popup = next((p for ctx in page.context.browser.contexts for p in ctx.pages
                      if urlsplit(p.url).path == "/figure-window.html"), None)
        if popup:
            break
        page.wait_for_timeout(100)
    if popup:
        expect(popup.locator("#figurePanel")).to_be_visible(timeout=15000)
        assert re.fullmatch(re.escape(page.url) + r"figure-window\.html#[0-9a-f]{32}", popup.evaluate("location.href"))
        assert popup.evaluate("!('mossTerminalKey' in window)")
        with page.expect_response(lambda r: r.url.endswith("/api/research/terminal-settings")) as saved:
            try:
                popup.locator("#figureLayout").select_option("top")
            except PlaywrightError:
                # The host can destroy the WebView before CDP returns the selection.
                if not popup.is_closed():
                    raise
        assert saved.value.ok and saved.value.json()["figure_layout"] == "top"
    else:
        # Verify the actual top-level HWND belongs to the test process and that
        # closing its title bar notifies the workbench before reopening inline.
        close_native("MossLab · Codex 文件预览")
        expect(opener).to_have_attribute("aria-expanded", "false", timeout=15000)
        page.locator("#deskSettings").click()
        page.locator("[data-pref=ssh]").click()
        choose_layout(page, "#termFigureLayout", "top")
        expect(page.locator("#termFigureLayout")).to_be_enabled()
        page.keyboard.press("Escape")
        opener.click()
    expect(layout).to_be_visible()
    expect(layout).to_have_value("top")
    expect(page.locator("#figureDivider")).to_have_attribute("aria-orientation", "horizontal")
    expect(status).to_have_text("已连接")
    field = page.locator("#figurePath")
    field.focus()
    expect(field).to_be_focused()
    print("PASS WebView2 native figure window and return to top layout", flush=True)
    field.fill("测序图 1.pdf")
    field.press("Enter")
    figure = page.locator("#figureStage canvas")
    expect(figure).to_be_visible(timeout=15000)
    page.locator("#figureNext").click()
    expect(page.locator("#figurePage")).to_have_value("2")
    (tmp / "redraw").touch()
    expect(page.locator("#figureHint")).to_contain_text("已更新", timeout=25000)
    expect(page.locator("#figurePage")).to_have_value("2")
    assert figure.evaluate("c=>c.getContext('2d').getImageData(1,1,1,1).data[2]") == 255
    page.locator("#figureSelect").click()
    expect(page.locator(".figure-crop-layer")).to_be_visible()
    page.keyboard.press("Escape")
    expect(page.locator(".figure-crop-layer")).to_have_count(0)
    page.locator("#figureClose").click()
    (tmp / "stop-watch").touch()
    expect(page.locator("#figurePanel")).to_be_hidden()
    print("PASS WebView2 terminal figure preview, page 2 redraw and crop cancellation", flush=True)
    page.locator('[data-panel="server"]').click()
    page.locator("#tree").get_by_role("button", name="review.md", exact=True).click()
    view = page.locator("#fileView")
    expect(view.locator("h1")).to_have_text("Approval test", timeout=15000)
    view.evaluate("v => { v.scrollTop=420; v.focus(); }")
    (tmp/"prompt-ready").touch()
    expect(page.locator("#termPeekState")).to_have_text("待查看", timeout=15000)
    expect(view).to_be_focused()
    page.locator("#termPeek").click()
    expect(rows).to_contain_text("Review?")
    expect(view).to_be_visible()
    page.keyboard.type("probe")
    page.keyboard.press("Enter")
    try:
        expect(status).to_have_text("会话已结束", timeout=25000)
        expect(rows).to_contain_text("remote-echo-ok")
        page.locator("#termMinimize").click()
        expect(view).to_be_focused()
        assert view.evaluate("v=>v.scrollTop") == 420
        page.locator("#terminalTab").click()
        check_fold(page, "remote-echo-ok")
        # Exercise the same tab controls and accelerators inside WebView2.
        active = page.locator("#termScreen .term-surface:not([hidden]) .xterm-rows")
        tabs = page.locator(".shell-tab [data-kind=shell]")
        # Keep the finished first tab intact while using two more plain shells.
        for count in (2, 3):
            page.keyboard.press("Control+Alt+t")
            expect(tabs).to_have_count(count)
            expect(active).to_contain_text("shell-ready", timeout=25000)
            paste_windows_fixture(page, mixed=True)
            expect(active).to_contain_text("shell-paste-ok", timeout=15000)
        page.keyboard.press("Control+Alt+ArrowLeft")
        expect(tabs.nth(1)).to_have_attribute("aria-pressed", "true")
        page.keyboard.press("Control+Alt+3")
        expect(tabs.last).to_have_attribute("aria-pressed", "true")
        print("PASS WebView2 mixed clipboard sends only text to plain Shell tabs", flush=True)
        (tmp/"finish-shells").touch()
        expect(page.locator(".shell-tab [data-state=closed]")).to_have_count(3, timeout=25000)
        page.locator(".shell-close").nth(1).click()
        expect(tabs).to_have_count(2)
        expect(tabs.last).to_have_accessible_name("Shell 3")
        expect(tabs.last).to_have_attribute("aria-pressed", "true")
        page.locator(".shell-close").last.click()
        expect(tabs).to_have_count(1)
        expect(rows).to_contain_text("remote-echo-ok")
        print("PASS WebView2 Shell shortcuts and independent close")
    finally:
        print("WebView2 SSH frames:", frames, "state:", ascii(status.inner_text()), flush=True)
        page.remove_listener("websocket", observe)
    print("PASS WebView2 terminal, desktop authorization and two-way Windows OpenSSH")
