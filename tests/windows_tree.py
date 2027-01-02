"""Exercise the Windows desktop window and the explicit HTTP compatibility mode."""
import asyncio
import base64
from contextlib import contextmanager
import ctypes
from ctypes import wintypes
import json
import logging
import os
from pathlib import Path
import queue
import re
import socket
import subprocess
import sys
import tempfile
import threading
import time
from urllib.parse import urlsplit
from urllib.request import ProxyHandler, build_opener

import asyncssh
from playwright.sync_api import expect, sync_playwright
from chat_browser import model_server
from native_smoke import PNG
from research_browser import check_project_overview, tiny_pdf
from figure_browser import two_pages
from tree_browser import ROOT, available_port, check_browser
from terminal_browser import WINDOWS_PASTE_PNG, check_windows_terminal, paste_windows_fixture
from nas_browser import check_nas

EXE = ROOT / "target/release/mosslab.exe"
REMOTE_ROOT = "/data/地钱 课题"


class KeyLogin(asyncssh.SSHServer):
    def __init__(self, client_key, enrolled):
        self.client_key = client_key
        self.enrolled = enrolled

    def begin_auth(self, username):
        return True

    def public_key_auth_supported(self):
        return True

    def validate_public_key(self, username, key):
        if username == "fixture-setup":
            return key in self.enrolled
        return username == "research" and key == self.client_key

    def kbdint_auth_supported(self):
        return True

    def get_kbdint_challenge(self, username, lang, submethods):
        # Only the loopback fixture can authorize the one-time mock setup.
        # Windows OpenSSH's BatchMode and the verifier must use public key auth.
        return username == "fixture-setup" and not self.enrolled


async def serve(tmp):
    enrolled = []
    # The Linux CI job executes the production directory reader. Here the SSH
    # peer models its reply so the Windows job can exercise the actual client.
    async def directory(process):
        if process.get_extra_info("username") == "fixture-setup":
            if process.command and process.command.startswith("python3 -I -c 'import base64,sys;"):
                _, public, payload = process.command.rsplit(" ", 2)
                assert base64.b64decode(payload) == (ROOT / "mosslab/install_ssh_key.py").read_bytes()
                assert not enrolled
                enrolled.append(asyncssh.import_public_key("ssh-ed25519 " + public))
                (tmp / "enrolled.pub").write_text(public, encoding="ascii")
                process.exit(0)
                return
            if process.command == "true":
                assert enrolled
                process.exit(0)
                return
            assert enrolled and process.command == "python3 -I -"
        if process.command and process.command.endswith(" codex-sessions"):
            agent = b"".join((ROOT / "mosslab" / name).read_bytes()+b"\n"
                             for name in ("codex_socket.py", "managed_codex.py"))
            assert await process.stdin.readexactly(len(agent)) == agent
            source = (ROOT / "mosslab/workspace.py").read_bytes() + b"\n" + (ROOT / "mosslab/codex_sessions.py").read_bytes()
            assert await process.stdin.readexactly(len(source)) == source
            query = json.loads(await process.stdin.readline())
            assert query["root"] == REMOTE_ROOT and re.fullmatch("[0-9a-f]{32}", query["slot"])
            reply = dict(lanes=[], tmux=True, diagnostics=True, partial=False,
                         history=[dict(id="0193b02a-1111-7777-8888-aabbccddeeff",
                                       title="分析历史", updated=1700000000, locked=True,
                                       owner="Codex 后台服务", pid=1200, lane=None)])
            process.stdout.write(json.dumps(reply).encode())
            process.exit(0)
            return
        if process.command and process.command.endswith(" codex-status"):
            source = (ROOT / "mosslab/codex_status.py").read_bytes()
            assert process.command == f"python3 -I -u -c 'import sys;exec(sys.stdin.buffer.read({len(source)}))' codex-status"
            assert await process.stdin.readexactly(len(source)) == source
            assert json.loads(await process.stdin.readline()) == {"root": REMOTE_ROOT}
            process.stdout.write(b"MLCODEX1\n")
            process.exit(0)
            return
        if process.command and process.command.startswith("python3 -I -u -c "):
            source = b"\n".join((ROOT / "mosslab" / name).read_bytes() for name in (
                "workspace.py", "tmux_control.py", "shell_hooks.py", "cli_foreground.py", "remote_pty.py"))
            assert await process.stdin.readexactly(len(source)) == source
            config = json.loads(await process.stdin.readline())
            assert config["root"] == REMOTE_ROOT and config["mode"] == "shell"
            assert config["shellFirst"] and config["trackCli"] and not config["persistent"]
            def output(data):
                process.stdout.write(len(data).to_bytes(4, "big") + data)

            async def read_input(control=False):
                while True:
                    header = int.from_bytes(await process.stdin.readexactly(4), "big")
                    if not header:
                        await process.stdin.readexactly(4)  # resize
                        continue
                    assert bool(header & 0x80000000) == control
                    return await process.stdin.readexactly(header & 0x7fffffff)

            def control(**message):
                reply = json.dumps(message).encode()
                process.stdout.write((0x80000000 | len(reply)).to_bytes(4, "big") + reply)

            process.stdout.write(b"MLPTY2\n")
            output(b"shell-ready\r\n")
            # Both entry points use the same Shell PTY. Before any detected
            # CLI, a mixed clipboard must send text only, no image control.
            command = bytearray()
            while not command.endswith(b"\r") and len(command) < len(b"SHELL_PASTE"):
                command.extend(await read_input())
            if command == b"SHELL_PASTE":
                output(b"shell-paste-ok\r\n")
                while not (tmp / "finish-shells").exists():
                    await asyncio.sleep(0.05)
                output(b"")
                await asyncio.wait_for(process.stdin.read(), timeout=10)
                process.exit(0)
                return
            assert command == b"codex\r"
            control(foreground=dict(cli="codex", hooked=False, generation=1))
            output(b"\x1b[?2004hcodex-ready\r\n")
            assert await read_input() == b"x"
            control(foreground=dict(cli="codex", hooked=False, generation=2))
            output(b"new-codex-ready\r\n")
            probe = json.loads(await read_input(control=True))["image"]
            number = probe["id"]
            assert type(number) is int and number > 0 and probe == {"id": number, "probe": True, "generation": 2}
            control(image=dict(id=number, ready=True))
            image = json.loads(await read_input(control=True))["image"]
            assert image == dict(id=number, offset=0, data=WINDOWS_PASTE_PNG,
                                 format="png", size=len(base64.b64decode(WINDOWS_PASTE_PNG)))
            control(image=dict(id=number, path=".mosslab/images/20261223-120000-0123456789abcdef.png"))
            insert = json.loads(await read_input(control=True))["image"]
            assert insert == {"id": number, "insert": True, "context": ""}
            control(image=dict(id=number, inserted=True))
            output(b"\x1b[?2004limage-pasted\r\n")
            # Synchronize with the actual file preview, with no timing assumptions.
            while not (tmp / "prompt-ready").exists():
                await asyncio.sleep(0.05)
            output(b"\x1b]9;Approval")
            output(b" requested\x07Review? ")
            received = bytearray()
            while b"\r" not in received:
                received.extend(await read_input())
            assert received == b"probe\r"
            output(b"remote-echo-ok\r\n")
            output(b"")
            await asyncio.wait_for(process.stdin.read(), timeout=10)
            print("Confirmed Windows OpenSSH input closed after final output", file=sys.stderr, flush=True)
            process.exit(0)
            return
        script = (await process.stdin.read()).decode()
        match = re.search(r"\nrun\('([A-Za-z0-9+/=]+)'\)\s*\Z", script)
        if process.command != "python3 -I -" or not match:
            process.exit(1)
            return
        query = json.loads(base64.b64decode(match[1]))
        if query.get("watch"):
            assert query["root"] == REMOTE_ROOT
            assert [base64.b64decode(k).decode() for k in query["parts"]] == ["测序图 1.pdf"]
            if query["revision"].endswith(":1"):
                while not (tmp / "redraw").exists():
                    await asyncio.sleep(0.05)
                process.stdout.write(b"CHANGED\n")
            else:
                while not (tmp / "stop-watch").exists():
                    await asyncio.sleep(0.05)
                process.stdout.write(b"UNCHANGED\n")
            process.exit(0)
            return
        if "limit" in query:
            assert query["root"] == REMOTE_ROOT
            parts = [base64.b64decode(k).decode() for k in query["parts"]]
            version = 1
            if parts == ["测序图 1.pdf"]:
                if (tmp / "redraw").exists():
                    version = 2
                content = two_pages(b"1 0 0" if version == 1 else b"0 0 1")
            elif parts == ["review.md"]:
                content = b"# Approval test\n\n" + b"Markdown preview\n\n"*100
            else:
                assert parts == ["SQANTI3", "filter", "tama.filtered.gtf"]
                content = "chr1\ttest\tgene\t1\t60\t.\t+\t.\tgene_id 地钱".encode()
            assert query["versioned"]
            size = len(content)
            process.stdout.write(f"MLFILE2 {size} 1:2:{size}:3:{version}\n".encode()+content)
            process.exit(0)
            return
        assert query["root"] == REMOTE_ROOT and query["offset"] == 0
        parts = tuple(base64.b64decode(k).decode() for k in query["parts"])
        tree = {(): [("SQANTI3", "dir"), ("empty", "dir"), ("review.md", "file")],
                ("SQANTI3",): [("filter", "dir")], ("empty",): [],
                ("SQANTI3", "filter"): [("tama.filtered.gtf", "file")]}
        entries = [dict(name=name, kind=kind, key=base64.b64encode(name.encode()).decode())
                   for name, kind in tree[parts]]
        process.stdout.write((json.dumps(dict(entries=entries, next=None)) + "\n").encode())
        process.exit(0)

    logging.basicConfig(level=logging.INFO)
    client = asyncssh.read_public_key(tmp / "client.pub")
    listener = await asyncssh.create_server(lambda: KeyLogin(client, enrolled), "127.0.0.1", 0,
                                            server_host_keys=[str(tmp / "host")], process_factory=directory, encoding=None)
    print(listener.get_port(), flush=True)
    await listener.wait_closed()


@contextmanager
def running(command, stdout=subprocess.PIPE, **kwargs):
    with subprocess.Popen(command, stdout=stdout, text=True, encoding="utf-8", **kwargs) as proc:
        try:
            yield proc
        finally:
            if proc.poll() is None:
                proc.terminate()


def startup_line(proc):
    lines = queue.Queue()
    threading.Thread(target=lambda: lines.put(proc.stdout.readline()), daemon=True).start()
    try:
        line = lines.get(timeout=30).strip()
    except queue.Empty:
        raise AssertionError(f"Startup timed out for {proc.args[0]}") from None
    assert line, f"No startup response from {proc.args[0]}, exit={proc.poll()}"
    return line


def desktop_page(playwright, app, debug_port, *, standalone=False):
    # Connect to the application's own WebView2 target. No browser is launched.
    endpoint = f"http://127.0.0.1:{debug_port}"
    opener = build_opener(ProxyHandler({}))
    deadline = time.monotonic() + 60
    target = re.compile(r"^http://127[.]0[.]0[.]1:[0-9]+/")
    diagnostic = "waiting for WebView2"
    while time.monotonic() < deadline:
        assert app.poll() is None, f"MossLab exited during startup, exit={app.returncode}"
        try:
            with opener.open(endpoint + "/json/list", timeout=2) as response:
                targets = [(t["url"], t.get("title", "")) for t in json.load(response) if t["type"] == "page"]
            name = "MossTerm" if standalone else "MossLab"
            if any(target.match(url) and name in title for url, title in targets):
                break
            diagnostic = f"available page targets: {ascii(targets)}"
        except (OSError, ValueError) as error:
            diagnostic = str(error)
        time.sleep(0.25)
    else:
        raise AssertionError(f"WebView2 startup timed out: {diagnostic}")
    browser = playwright.chromium.connect_over_cdp(endpoint, timeout=15000)
    # A WebView can already appear in /json/list while Playwright still sees
    # about:blank. Pump CDP events until the actual workbench has attached.
    cdp = browser.new_browser_cdp_session()
    deadline = time.monotonic() + 20
    while True:
        cdp.send("Target.getTargets")
        urls = [page.url for context in browser.contexts for page in context.pages]
        pages = [page for context in browser.contexts for page in context.pages if target.match(page.url)]
        if pages or time.monotonic() >= deadline:
            break
        time.sleep(0.2)
    cdp.detach()
    assert len(pages) == 1, f"Expected one desktop workbench, got {ascii(urls)}"
    page = pages[0]
    page.set_default_timeout(15000)
    print("WebView2 runtime:", page.evaluate("navigator.userAgent"), flush=True)
    page.on("pageerror", lambda e: print("WebView2 page error:", ascii(str(e)), flush=True))
    page.on("console", lambda m: print("WebView2 console:", ascii(m.text), flush=True)
            if m.type == "error" else None)
    expect(page.locator("#mtHome" if standalone else "#createStart")).to_be_visible(timeout=15000)
    return page


def close_window(app, title="苔序 · MossLab", dialog_button=None):
    # Deliver the same close event as the title bar's X to the verified host PID.
    user32 = ctypes.WinDLL("user32", use_last_error=True)
    user32.FindWindowW.argtypes = [wintypes.LPCWSTR, wintypes.LPCWSTR]
    user32.FindWindowW.restype = wintypes.HWND
    user32.GetWindowThreadProcessId.argtypes = [wintypes.HWND, ctypes.POINTER(wintypes.DWORD)]
    user32.IsWindowVisible.argtypes = [wintypes.HWND]
    user32.PostMessageW.argtypes = [wintypes.HWND, wintypes.UINT, wintypes.WPARAM, wintypes.LPARAM]
    for _ in range(100):
        hwnd = user32.FindWindowW(None, title)
        if hwnd and user32.IsWindowVisible(hwnd):
            break
        time.sleep(0.1)
    assert hwnd and user32.IsWindowVisible(hwnd), f"Missing native window {ascii(title)}"
    owner = wintypes.DWORD()
    user32.GetWindowThreadProcessId(hwnd, ctypes.byref(owner))
    assert owner.value == app.pid, "Wrong owner for MossLab native window"
    if dialog_button is not None:
        user32.GetDlgItem.argtypes = [wintypes.HWND, ctypes.c_int]
        user32.GetDlgItem.restype = wintypes.HWND
        button = user32.GetDlgItem(hwnd, dialog_button)
        assert button, "Expected a native confirmation button"
        assert user32.PostMessageW(button, 0x00F5, 0, 0)  # BM_CLICK
        return
    wm_close = 0x0010
    assert user32.PostMessageW(hwnd, wm_close, 0, 0), ctypes.WinError(ctypes.get_last_error())


def check_enrollment(app, page, tmp):
    page.locator("#registerServer summary").click()
    page.locator("#attachHost").fill("test-setup")
    page.locator("#attachRoot").fill(REMOTE_ROOT)
    page.locator("#testProject").click()
    setup = page.locator("#setupProject")
    expect(setup).to_be_visible(timeout=25000)
    assert not (tmp / "enrolled.pub").exists()
    title = "MossLab · 配置免密登录"
    page.evaluate("setTimeout(()=>document.querySelector('#setupProject').click(), 50)")
    close_window(app, title, 7)  # IDNO
    expect(page.locator("#projectError")).to_contain_text("已取消")
    assert not (tmp / "enrolled.pub").exists()
    # The app must leave the draft intact. A second click starts one setup.
    page.locator("#testProject").click()
    expect(setup).to_be_visible(timeout=25000)
    page.evaluate("setTimeout(()=>document.querySelector('#setupProject').click(), 50)")
    close_window(app, title, 6)  # IDYES
    try:
        expect(page.locator("#projectTestStatus")).to_contain_text("连接成功", timeout=45000)
    except AssertionError:
        print("Setup diagnosis:", ascii(page.locator("#projectError").text_content()), flush=True)
        raise
    key, = (tmp / "profile/.ssh/mosslab").glob("*/id_ed25519.pub")
    assert key.read_text().split()[1] == (tmp / "enrolled.pub").read_text()
    assert key.with_name("verified").exists()
    page.locator("#testProject").click()
    expect(page.locator("#projectTestStatus")).to_contain_text("连接成功", timeout=25000)
    expect(page.locator("#name")).to_have_value("桌面课题")
    page.locator("#registerServer summary").click()
    print("PASS WebView2 enrollment consent, cancellation, dedicated key, OpenSSH verification and reuse", flush=True)


def check_desktop(env):
    debug_port = available_port()
    desktop_env = dict(env, WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS=(
        f"--remote-debugging-port={debug_port} --remote-debugging-address=127.0.0.1"))
    with sync_playwright() as playwright, running([EXE], env=desktop_env, stdout=subprocess.DEVNULL) as app:
        print("Checking the no-argument MossLab desktop window", flush=True)
        page = desktop_page(playwright, app, debug_port)
        service_port = urlsplit(page.url).port
        saved = page.locator("#savedProjects")
        expect(saved.get_by_role("button", name="我的目录", exact=True)).to_be_visible()
        expect(page.get_by_role("button", name="添加已有课题")).to_have_count(0)
        page.locator("#createStart").click()
        page.locator("#name").fill("桌面课题")
        expected = Path(env["MOSSLAB_DATA_DIR"]).parent / "课题 资料"
        expect(page.locator("#newLocation")).to_have_value(str(expected))
        page.locator("#chooseNewLocation").click(no_wait_after=True)
        close_window(app, "选择课题的本地保存位置")
        expect(page.locator("#chooseNewLocation")).to_be_enabled()
        expect(page.locator("#newLocation")).to_have_value(str(expected))
        check_enrollment(app, page, expected.parent)
        page.get_by_role("button", name="创建", exact=True).click()
        check_project_overview(page)
        page.locator("#deskShortcuts").click()
        help_sheet = page.locator("#shortcutDialog")
        expect(help_sheet).to_be_visible()
        page.locator("#shortcutSearch").fill("Ctrl+Alt+C")
        expect(help_sheet.locator(".shortcut-row:visible")).to_contain_text("Codex")
        page.locator("#shortcutClose").click()
        page.locator("#deskSettings").click()
        page.locator("[data-pref=appearance]").click()
        page.locator("#appTheme").select_option("night-flat")
        expect(page.locator("html")).to_have_attribute("data-theme", "night-flat")
        expect(page.locator("#appSettings .settings-side")).to_have_css("background-color", "rgb(22, 25, 29)")
        page.locator("[data-pref=ssh]").click()
        expect(page.locator("#pref-ssh #termFigureLayout")).to_be_enabled()
        expect(page.locator("#pref-ssh #termMobile")).to_be_disabled()
        expect(page.locator("#pref-ssh #settingsAutoCollapse")).to_be_disabled()
        page.locator("#closeSettings").click()
        print("PASS WebView2 shortcut search and SSH settings without a connected project", flush=True)
        page.locator("#storageButton").click()
        expect(page.locator("#openFolder")).to_be_visible()
        folder = Path(page.locator("#folderPath").inner_text().strip())
        assert folder.is_dir() and folder.parent.samefile(expected)
        page.locator("#storageDialog .closeDialog").click()
        print("Confirmed native folder picker cancellation and persisted project location", flush=True)
        finish = threading.Event()
        with model_server({"讨论桌面课题": ("本地", finish, "回答")}) as (url, calls):
            page.locator("#tabs [data-panel=chat]").click()
            page.locator("#chatSettings").click()
            # Earlier compatibility tests have already created model connections.
            page.locator("#quickAddModel").click()
            page.locator("#chatService").select_option("")
            page.locator("#chatProvider").select_option("ollama")
            page.locator("#chatBase").fill(url)
            page.locator("#listChatModels").click()
            expect(page.locator("#chatModel")).to_have_value("local-model")
            page.locator("#saveChatSettings").click()
            expect(page.locator("#modelDialog")).to_be_hidden()
            expect(page.locator("#chatModelName")).to_contain_text("local-model")
            composer = page.locator("#chatInput")
            composer.click()
            composer.fill("讨论桌面课题")
            expect(composer).to_have_value("讨论桌面课题")
            with page.expect_response(lambda r: r.url.endswith("/api/chat/complete")) as completion:
                try:
                    page.locator("#chatSend").click()
                    expect(page.locator("#chatMessages .chat-stream")).to_contain_text("本地")
                finally:
                    finish.set()
            assert completion.value.ok, (completion.value.status, ascii(completion.value.text()))
            expect(page.locator("#chatMessages .answer")).to_have_text("本地回答", timeout=15000)
            assert len(calls) == 1 and calls[0][0] == "/api/chat" and calls[0][2]["stream"] is True
            # Verify Enter separately from the button and record whether WebView2
            # actually received a key event from the automation driver.
            composer.click()
            composer.fill("继续讨论")
            composer.evaluate("""el => el.addEventListener('keydown', event => {
                el.dataset.key = JSON.stringify([event.key, event.code, event.keyCode,
                                                event.isComposing, event.defaultPrevented]);
            }, {once:true})""")
            composer.press("Enter")
            observed = composer.get_attribute("data-key")
            print("WebView2 Enter event:", observed, flush=True)
            if observed is None:
                # Headless CDP targets can lack OS keyboard focus.
                composer.dispatch_event("keydown", {"key": "Enter", "cancelable": True})
            expect(page.locator("#chatMessages .answer")).to_have_count(2, timeout=15000)
            assert len(calls) == 2
            print("Confirmed model configuration and native desktop chat", flush=True)
        page.locator("#tabs").get_by_role("button", name="课题", exact=True).click()
        page.locator("#editProjectBrief").click()
        expect(page.locator("#briefForm")).to_be_visible()
        page.locator("#direction").fill("地钱发育")
        expect(page.locator("#briefStatus")).to_have_text("尚未保存")
        close_window(app)
        expect(page.locator("#desktopClose")).to_be_visible()
        page.locator("#keepEditing").click()
        expect(page.locator("#direction")).to_have_value("地钱发育")
        page.get_by_role("button", name="保存课题概况").click()
        expect(page.locator("#briefStatus")).to_have_text("已保存")
        page.locator("#tabs").get_by_role("button", name="研究", exact=True).click()
        expect(page.locator("#library")).to_be_visible()
        page.locator("#localDocs").set_input_files(
            dict(name="桌面导入.pdf", mimeType="application/pdf", buffer=tiny_pdf()))
        expect(page.locator("#localImport")).to_be_enabled(timeout=25000)
        print("Desktop import:", ascii(page.locator("#importStatus").inner_text()), flush=True)
        page.get_by_role("button", name="阅读已存文本").click()
        expect(page.locator("#readBody")).to_contain_text("Marchantia meristem")
        original, = (folder / "文献/原件").glob("*.pdf")
        assert original.read_bytes() == tiny_pdf()
        page.locator("#reader .closeDialog").click()
        # A local literature PDF must also be available before attaching SSH.
        page.locator("#storageButton").click()
        page.locator("#localFileSearch").click()
        lookup = page.locator("#fileSearchInput")
        expect(lookup).to_be_focused()
        lookup.fill("文献 原件 桌面导入 .PDF")
        hit = page.locator("#fileSearchResults [role=option]")
        expect(hit).to_have_count(1, timeout=12000)
        expect(hit).to_contain_text(original.name)
        hit.click()
        expect(page.locator("#fileTitle")).to_have_text(original.name)
        expect(page.locator("#filePathText")).to_contain_text("本地")
        expect(page.locator("#fileView canvas").first).to_be_visible(timeout=20000)
        expect(page.locator("#fileQuickPreview")).to_be_visible()
        expect(page.locator("#tabs [data-panel=research]")).to_have_attribute("aria-current", "page")
        page.locator("#fileSearchAgain").click()
        expect(lookup).to_be_focused()
        page.locator("#fileSearchClose").click()
        expect(page.locator("#fileView canvas").first).to_be_visible()
        page.locator("#fileClose").click()
        expect(page.locator("#library")).to_be_visible()
        page.locator("#deskFileSearch").click()
        expect(lookup).to_be_focused()
        page.locator("#fileSearchClose").click()
        print("PASS WebView2 local-only lookup and PDF preview before SSH binding", flush=True)
        page.locator("#deskShortcuts").click()
        page.locator("[data-edit-key=fileSearch]").click()
        page.locator("#shortcutRecord").dispatch_event("keydown", {
            "ctrlKey": True, "shiftKey": True, "key": "P", "code": "KeyP", "cancelable": True})
        page.locator("#shortcutSave").click()
        expect(page.locator("#deskFileSearch")).to_have_attribute("aria-keyshortcuts", "Control+Shift+P")
        page.locator("#shortcutClose").click()
        page.locator("#tabs").get_by_role("button", name="成果", exact=True).click()
        page.locator("#chartsTab").click()
        page.locator("#title").fill("桌面参考图")
        page.locator("#source").fill("Fig. 1")
        page.locator("#file").set_input_files(dict(name="参考.png", mimeType="image/png", buffer=PNG))
        page.get_by_role("button", name="生成并保存点图模板").click()
        page.get_by_role("link", name="查看参考图").click()
        close_window(app, "MossLab · 参考图")
        page.get_by_role("link", name="下载模板 ZIP").click(no_wait_after=True)
        close_window(app, "保存图表模板")
        print("Confirmed desktop PDF import, reference window and native Save As dialog", flush=True)
        page.locator("#tabs").get_by_role("button", name="文件", exact=True).click()
        page.locator("#linkDirectory").click()
        page.locator("#serverHost").fill("test-lab")
        page.locator("#serverRoot").fill(REMOTE_ROOT)
        with page.expect_response(lambda r: r.url.endswith("/api/directory"), timeout=45000) as bind:
            page.locator("#bind").click()
        assert bind.value.ok, (bind.value.status, bind.value.text().encode("unicode_escape"))
        page.locator("#backHome").click()
        desktop_project = saved.get_by_role("button", name="桌面课题", exact=True)
        expect(desktop_project).to_be_visible()
        page.reload()
        desktop_project.click()
        check_project_overview(page)
        expect(page.locator("#currentDirection")).to_have_text("地钱发育")
        expect(page.locator("#direction")).to_have_value("地钱发育")
        page.locator("#tabs [data-panel=chat]").click()
        expect(page.locator("#chatMessages .answer")).to_have_text(["本地回答", "本地回答"])
        expect(page.locator("#deskFileSearch")).to_have_attribute("aria-keyshortcuts", "Control+Shift+P")
        draft = page.locator("#chatInput")
        draft.focus()
        page.evaluate("""() => {
            window.addEventListener('keydown',e=>{
                if (e.code==='KeyP') document.body.dataset.chord='yes';
            }, true);
        }""")
        page.keyboard.press("Control+Shift+p")
        if page.locator("body").get_attribute("data-chord") is None:
            print("CDP has no OS focus. Dispatching a key-only search event.", flush=True)
            draft.dispatch_event("keydown", {"ctrlKey": True, "shiftKey": True, "key": "P"})
        expect(lookup).to_be_focused()
        page.locator("#fileSearchClose").click()
        page.locator("#deskShortcuts").click()
        page.locator("[data-edit-key=fileSearch]").click()
        page.locator("#shortcutDefault").click()
        page.locator("#shortcutSave").click()
        expect(page.locator("#deskFileSearch")).to_have_attribute("aria-keyshortcuts", "Control+Alt+P")
        page.locator("#shortcutClose").click()
        print("PASS WebView2 remapped file search after reload and single-key reset", flush=True)
        page.locator("#terminalTab").click()
        page.locator("#termCenterStart").click()
        expect(page.locator("html")).to_have_attribute("data-theme", "night-flat")
        expect(page.locator("#codexCenter .cc-top")).to_have_css("background-color", "rgb(22, 25, 29)")
        print("PASS WebView2 Night Flat selection, reload and session center", flush=True)
        occupied = page.locator("#centerHistory [data-locked=true]")
        expect(occupied).to_contain_text("Codex 后台服务", timeout=20000)
        expect(occupied).to_contain_text("PID 1200")
        expect(occupied.locator("[data-action=resume]")).to_be_disabled()
        expect(occupied.locator("[data-action=fork]")).to_be_enabled(timeout=20000)
        page.locator("#centerClose").click()
        print("PASS WebView2 project session center and occupied thread controls", flush=True)
        page.locator("#tabs").get_by_role("button", name="课题", exact=True).click()
        expect(page.locator("#currentDirection")).to_have_text("地钱发育")
        expect(page.locator("#direction")).to_have_value("地钱发育")
        page.locator("#tabs").get_by_role("button", name="文件", exact=True).click()
        page.locator("summary", has_text="SQANTI3").click()
        page.locator("summary", has_text="filter").click()
        expect(page.get_by_text("tama.filtered.gtf", exact=True)).to_be_visible()
        page.locator("#tree").get_by_role("button", name="tama.filtered.gtf", exact=True).click()
        expect(page.locator("#fileView")).to_contain_text("gene_id 地钱",timeout=15000)
        tree_toggle = page.locator("#fileTreeToggle")
        narrow = page.evaluate("matchMedia('(max-width:960px)').matches")
        tree_toggle.click()
        expect(page.locator("#projectFiles")).to_be_visible(visible=narrow)
        page.locator("#fileTreeDismiss" if narrow else "#fileTreeToggle").click()
        expect(page.locator("#projectFiles")).to_be_visible(visible=not narrow)
        expect(page.locator("#fileView")).to_contain_text("gene_id 地钱")
        print("PASS WebView2 preview tree toggle and restore", flush=True)
        expect(page.locator("#deskSettings")).to_be_visible()
        page.locator("#filePath").click()
        relative = "SQANTI3/filter/tama.filtered.gtf"
        expect(page.locator("#pathRelative")).to_have_text(relative)
        expect(page.locator("#pathAbsolute")).to_have_text(REMOTE_ROOT + "/" + relative)
        page.locator("#pathClose").click()
        expect(page.locator("#fileView")).to_contain_text("gene_id 地钱")
        print("PASS WebView2 absolute and relative SSH paths", flush=True)
        page.locator("#fileDownload").click(no_wait_after=True)
        close_window(app, "下载服务器文件")
        expect(page.locator("#fileTransfer")).to_contain_text("已取消下载",timeout=15000)
        page.locator("#fileClose").click()
        print("PASS desktop SSH file preview and native Save As cancellation", flush=True)
        check_nas(page, Path(env["MOSSLAB_DATA_DIR"]).parent, lambda title: close_window(app, title))
        check_windows_terminal(page, Path(env["MOSSLAB_DATA_DIR"]).parent, lambda title: close_window(app, title))
        print("Confirmed WebView2 project persistence, unsaved-close cancellation and SSH", flush=True)
        close_window(app)
        assert app.wait(timeout=15) == 0, "Closing MossLab failed"
        with socket.socket() as probe:
            probe.settimeout(2)
            assert probe.connect_ex(("127.0.0.1", service_port)) != 0, "Backend survived desktop exit"


def check(tmp):
    for name in ("client", "host"):
        key = asyncssh.generate_private_key("ssh-ed25519")
        key.write_private_key(tmp / name)
        key.write_public_key(tmp / (name + ".pub"))
    # The runner's temp directory grants OWNER RIGHTS through inheritance.
    # Scope the disposable client key to this test account, like an SSH key in .ssh.
    account = subprocess.check_output(["whoami"], text=True).strip()
    client = tmp / "client"
    subprocess.run(["icacls", client, "/inheritance:r", "/grant:r", f"{account}:F"], check=True)
    subprocess.run(["icacls", client, "/remove:g", "*S-1-3-4"], check=True)
    with running([sys.executable, __file__, "--serve", str(tmp)]) as server:
        port = int(startup_line(server))
        known = tmp / "known"
        known.write_bytes(f"[127.0.0.1]:{port} ".encode() + (tmp / "host.pub").read_bytes())
        config = tmp / "课题 SSH 配置"
        config.write_text(f'Host test-new\n UserKnownHostsFile "{(tmp / "missing").as_posix()}"\n'
                          f'Host test-setup\n User fixture-setup\n'
                          f'Host test-lab test-new\n User research\n IdentityFile "{(tmp / "client").as_posix()}"\n'
                          f'Host test-lab test-new test-setup\n HostName 127.0.0.1\n Port {port}\n IdentitiesOnly yes\n'
                          f' UserKnownHostsFile "{known.as_posix()}"\n', encoding="utf-8")
        ssh = Path(os.environ["SystemRoot"]) / "System32/OpenSSH/ssh.exe"
        payload = base64.b64encode(json.dumps(dict(root=REMOTE_ROOT, parts=[], offset=0)).encode()).decode()
        probe = subprocess.run([ssh, "-T", "-F", config, "-oBatchMode=yes", "-oStrictHostKeyChecking=yes",
                                "test-lab", "python3 -I -"], input=f"\nrun('{payload}')\n".encode(),
                               stdout=subprocess.PIPE, timeout=15)
        assert probe.returncode == 0, "The system OpenSSH client could not connect to the test endpoint"
        env = dict(os.environ, MOSSLAB_DATA_DIR=str(tmp / "研究 数据"), MOSSLAB_SSH_CONFIG=str(config))
        with running([EXE, "--port", "0"], env=env) as app:
            check_browser(startup_line(app).split()[-1], REMOTE_ROOT, tmp)
        profile = tmp / "profile"
        profile.mkdir()
        subprocess.run(["icacls", profile, "/inheritance:r", "/grant:r", f"{account}:(OI)(CI)F"], check=True)
        check_desktop(dict(env, USERPROFILE=str(profile)))


if __name__ == "__main__":
    if len(sys.argv) == 3 and sys.argv[1] == "--serve":
        asyncio.run(serve(Path(sys.argv[2])))
    else:
        with tempfile.TemporaryDirectory(prefix="mosslab test ", ignore_cleanup_errors=True) as tmp:
            check(Path(tmp))
        print("PASS Windows desktop startup, SSH, project switching, clean exit and HTTP mode")
