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
    expect(page.locator("#termStop")).to_be_hidden()


def check_scrollback(page, directory):
    """Linux runner. Use the real PTY, shell, xterm renderer and input path."""
    page.locator("#terminalTab").click()
    expect(page.locator("#termPath")).to_have_text(directory)
    auto = page.locator("#termAutoCollapse")
    expect(auto).not_to_be_checked()
    page.locator("#termShell").click()
    status = page.locator("#termState")
    expect(status).to_have_text("已连接", timeout=25000)
    expect(page.locator("#termCollapse")).to_be_hidden()
    rows = page.locator("#termScreen .xterm-rows")

    def command(text):
        page.keyboard.insert_text(text)
        page.keyboard.press("Enter")

    command("pwd; test -t 0 && test -t 1 && printf 'PTY-%d\\n' 42")
    expect(rows).to_contain_text("PTY-42")
    expect(rows).to_contain_text(directory)
    initial_size = page.locator("#termSize").inner_text()
    page.locator("#termFocus").click()
    expect(page.locator("#termSize")).not_to_have_text(initial_size)
    expect(page.locator("#termFocus")).to_have_attribute("aria-pressed", "true")
    expect(page.locator("#termSize")).to_have_text(re.compile(r"\d+ × \d+"))
    cols, lines = page.locator("#termSize").inner_text().split(" × ")
    command("stty size")
    expect(rows).to_contain_text(f"{lines} {cols}")
    page.locator("#termFocus").click()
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
    page.keyboard.press("Control+Shift+f")
    query = page.locator("#termQuery")
    query.fill("row-020000")
    query.press("Enter")
    expect(rows).to_contain_text("row-020000")
    query.press("Escape")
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
    print(f"PASS OpenSSH PTY, interrupt, resize and search in 45000 output lines with {count} DOM rows")
    check_fold(page, "interrupt-34")
    page.locator("#termFind").click()
    query.fill("row-020000")
    query.press("Enter")
    expect(rows).to_contain_text("row-020000")
    check_fold(page, "row-020000")
    expect(query).to_have_value("row-020000")
    query.press("Escape")
    page.locator("#termCollapse").click()
    with page.expect_response(lambda r: r.url.endswith("/api/research/terminal-settings")) as saved:
        auto.check()
    assert saved.value.ok

    def launch():
        page.locator("#termShell").click()
        expect(status).to_have_text("已连接", timeout=25000)
        expect(page.locator("#termRestore")).to_be_hidden()
        expect(rows).not_to_contain_text("row-020000")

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
    page.once("dialog", lambda dialog: dialog.accept())
    page.locator("#termStop").click()
    expect(page.locator("#termLastStatus")).to_have_text("已断开")
    print("PASS restore long output, search, manual disconnect, focus mode and exceptions to automatic collapse")


def check_windows_terminal(page):
    """Windows WebView2 talks to the local AsyncSSH test peer in windows_tree."""
    frames = []

    def observe(ws):
        # Record frame sizes only, never the connection URL or terminal data.
        ws.on("framereceived", lambda data: frames.append((type(data).__name__, len(data))))

    page.on("websocket", observe)
    page.locator("#terminalTab").click()
    page.locator("#termCodex").click()
    status = page.locator("#termState")
    expect(status).to_have_text("已连接", timeout=25000)
    rows = page.locator("#termScreen .xterm-rows")
    expect(rows).to_contain_text("codex-ready")
    page.keyboard.type("probe")
    page.keyboard.press("Enter")
    try:
        expect(status).to_have_text("会话已结束", timeout=25000)
        check_fold(page, "remote-echo-ok")
    finally:
        print("WebView2 SSH frames:", frames, "state:", ascii(status.inner_text()), flush=True)
        page.remove_listener("websocket", observe)
    print("PASS WebView2 terminal, desktop authorization and two-way Windows OpenSSH")
