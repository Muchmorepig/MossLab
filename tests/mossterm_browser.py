"""Exercise both Windows entry points against the existing disposable OpenSSH peer."""
from contextlib import contextmanager
import ctypes
from ctypes import wintypes
import os
from pathlib import Path
import subprocess
import sys
import tempfile
from urllib.parse import urlsplit

import asyncssh
from playwright.sync_api import expect, sync_playwright
import windows_tree as fixture
from preview_window_browser import check_home_preview, check_ssh_preview, check_native_preview
from term_home_browser import check_forest, check_theme_center


@contextmanager
def loopback(tmp):
    for name in ("client", "host"):
        key = asyncssh.generate_private_key("ssh-ed25519")
        key.write_private_key(tmp / name)
        key.write_public_key(tmp / (name + ".pub"))
    account = subprocess.check_output(["whoami"], text=True).strip()
    identity = tmp / "client"
    subprocess.run(["icacls", identity, "/inheritance:r", "/grant:r", f"{account}:F"], check=True)
    subprocess.run(["icacls", identity, "/remove:g", "*S-1-3-4"], check=True)
    with fixture.running([sys.executable, fixture.__file__, "--serve", str(tmp)]) as server:
        port = int(fixture.startup_line(server))
        known = tmp / "known"
        known.write_bytes(f"[127.0.0.1]:{port} ".encode() + (tmp / "host.pub").read_bytes())
        config = tmp / "SSH config"
        config.write_text(f'Host test-lab\n HostName 127.0.0.1\n Port {port}\n User research\n'
                          f' IdentitiesOnly yes\n IdentityFile "{identity.as_posix()}"\n'
                          f' UserKnownHostsFile "{known.as_posix()}"\n', encoding="utf-8")
        yield dict(os.environ, MOSSLAB_DATA_DIR=str(tmp / "data"), MOSSLAB_SSH_CONFIG=str(config))


def expect_idle_workspace(page):
    expect(page.locator("#mtWorkspace.mt-unified #mtSwitch .moss-mark")).to_be_visible()
    expect(page.locator("#termStart")).to_be_hidden()
    expect(page.locator(".mt-top-line .mt-start-tab")).to_be_hidden()
    expect(page.locator("#termShellTabs .shell-tab")).to_have_count(0)
    expect(page.locator("#termScreen .term-surface")).to_have_count(0)


def finish_shell(page, tmp, with_preview=False, sibling=False):
    # The peer expects a synthetic clipboard probe before accepting the exit signal.
    # A successful reply after re-docking proves that the original socket is usable.
    active = page.locator("#termScreen .term-surface:visible")
    assert active.locator(".xterm textarea").evaluate("""(input, png) => {
        input.focus();
        const bytes = Uint8Array.from(atob(png), c => c.charCodeAt(0));
        const clipboardData = new DataTransfer();
        clipboardData.items.add(new File([bytes], 'fixture.png', {type:'image/png'}));
        return !input.dispatchEvent(new ClipboardEvent('paste', {clipboardData, bubbles:true, cancelable:true}));
    }""", fixture.WINDOWS_PASTE_PNG)
    expect(active.locator(".xterm-rows")).to_contain_text("shell-paste-ok", timeout=15000)
    marker = tmp / "finish-shells"
    marker.touch()
    expect(page.locator(".shell-tab [data-state=closed]")).to_have_count(1, timeout=25000)
    marker.unlink()
    if sibling:
        expect(page.locator("#termTabShell")).to_have_attribute("aria-pressed", "true")
        expect(active).to_have_attribute("aria-label", "Shell 1")
        page.keyboard.press("Control+Backquote")
        expect(active).to_have_count(0)
        expect(page.locator("#fileView")).to_be_visible()
        page.keyboard.press("Control+Backquote")
        expect(active).to_have_attribute("aria-label", "Shell 1")
        page.locator("#termShellTabs .shell-tab:has([data-state=closed]) .shell-close").click()
        expect(page.locator("#termScreen .xterm")).to_have_count(1)
        return
    if with_preview:
        expect(page.locator("#termScreen .term-surface:visible")).to_have_count(0)
        expect(page.locator("#fileView")).to_be_visible()
        expect(page.locator("#termStart")).to_be_hidden()
        expect(page.locator("#termTabShell")).to_be_hidden()
        expect(page.locator(".mt-top-line .mt-start-tab")).to_be_hidden()
        # Finished output is available via session history, only on request.
        page.locator("#termStatusBar #termSessions").click()
        page.locator("#termSessionList [aria-pressed=true]").click()
        expect(page.locator("#termScreen .term-surface:visible")).to_contain_text("shell-paste-ok")
    page.locator("#termShellTabs .shell-close").click()
    expect(page.locator("#termScreen .xterm")).to_have_count(0)
    if with_preview:
        expect_idle_workspace(page)
        expect(page.locator("#fileView")).to_contain_text("Approval test")
        expect(page.locator(".mt-deck .mt-resize")).to_have_count(0)
        assert page.locator(".mt-file-pane:visible").evaluate("""pane =>
            pane.clientHeight >= pane.closest('.mt-deck').clientHeight - 2
        """), "The document should reclaim the last terminal's height"


def check_linked_drag(popup):
    popup.bring_to_front()
    popup.set_viewport_size({"width": 1180, "height": 700})
    get = popup.locator
    expect(get("#mtWorkspace.mt-unified")).to_be_visible()
    entry = get("#tree .remote-open").filter(has_text="review.md")
    expect(entry).to_be_visible(timeout=15000)
    surface = get("#termScreen .term-surface:visible")
    box = surface.bounding_box()
    assert box["width"] >= 360
    entry.drag_to(surface, target_position={"x": round(box["width"] - 8), "y": round(box["height"] / 2)})
    expect(get("#fileView")).to_contain_text("Approval test", timeout=15000)
    expect(get(".mt-strip")).to_have_count(0)
    assert get("#fileView").bounding_box()["x"] > surface.bounding_box()["x"]
    expect(surface).to_contain_text("shell-ready")
    get("#fileView").focus()
    popup.keyboard.press("Control+Backquote")
    expect(surface).to_have_count(0)
    expect(get("#fileView")).to_be_visible()
    expect(get("#projectFiles")).to_be_visible()
    popup.keyboard.press("Control+Backquote")
    expect(surface).to_contain_text("shell-ready")
    expect(get(".mt-top-line .mt-doc-tab")).to_have_count(1)
    expect(get(".mt-top-line #termTabShell")).to_be_visible()
    tab = get(".mt-tab-target").filter(has_text="review.md")
    popup.evaluate("""() => {
        window.savedOpen = window.open;
        window.attempts = 0;
        window.open = () => { window.attempts++; return null; };
    }""")
    try:
        box = tab.bounding_box()
        y = box["y"] + box["height"] / 2
        popup.mouse.move(box["x"] + box["width"] / 2, y)
        popup.mouse.down()
        popup.mouse.move(-15, y, steps=10)
        popup.mouse.up()
        assert popup.evaluate("window.attempts") == 0
        expect(get(".mt-strip")).to_have_count(0)
    finally:
        popup.evaluate("() => { window.open = window.savedOpen; delete window.savedOpen; }")
    with popup.expect_popup() as opened:
        get(".mt-file-pane .mt-preview-pop").click()
    reader = opened.value
    expect(reader.locator("#fileView")).to_contain_text("Approval test")
    reader.locator(".mt-preview-dock").click()
    expect(get("#fileView")).to_contain_text("Approval test")
    print("PASS linked project drag, outside cancellation, explicit pop-out and return")


def check_browser(page, link, base, tmp):
    errors = []
    page.on("pageerror", lambda error: errors.append(str(error)))
    for action in ("list", "connect", "forget"):
        result = page.request.post(base + "/api/mossterm", data={"action": action}, headers={"Origin": base})
        assert result.status == 403
    page.goto(link)
    expect(page.locator("#mtHome")).to_be_visible()
    assert not urlsplit(page.url).fragment
    check_home_preview(page, base)
    expect(page.locator("#mtForm")).to_be_hidden()
    page.locator("#mtSsh").click()
    page.locator("#mtHost").fill("test-lab")
    page.locator("#mtRoot").fill(fixture.REMOTE_ROOT)
    sockets = []
    page.on("websocket", lambda socket: sockets.append(socket))
    page.locator("#mtConnect").click()
    tree = page.locator("#mtWorkspace #server #tree")
    expect(tree).to_contain_text("review.md", timeout=45000)
    expect_idle_workspace(page)
    tree.get_by_role("button", name="review.md", exact=True).click()
    expect(page.locator("#fileView")).to_contain_text("Approval test", timeout=15000)
    check_ssh_preview(page, base)
    page.locator("#fileClose").click()
    expect_idle_workspace(page)
    assert not sockets, "Browsing files should not open a terminal"
    # A second click during connection must reuse the pending Shell.
    page.locator("#mtSessions").click()
    page.locator("#mtSessions").click()
    rows = page.locator("#termScreen .xterm-rows")
    expect(rows).to_contain_text("shell-ready", timeout=25000)
    expect(page.locator("#termScreen .xterm textarea")).to_be_focused()
    assert len(sockets) == 1
    expect(page.locator("#mtCaption")).to_be_hidden()
    page.locator("#termNewShell").click()
    expect(page.locator('#termScreen [aria-label="Shell 2"].term-surface')).to_contain_text("shell-ready", timeout=25000)
    tree.get_by_role("button", name="review.md", exact=True).click()
    expect(page.locator("#fileView")).to_contain_text("Approval test", timeout=15000)
    finish_shell(page, tmp, sibling=True)
    finish_shell(page, tmp, with_preview=True)
    assert len(sockets) == 2, "Closing the last shell should not reconnect"
    page.locator("#fileView").focus()
    page.keyboard.press("Control+Backquote")
    expect(rows).to_contain_text("shell-ready", timeout=25000)
    expect(page.locator("#termScreen .xterm textarea")).to_be_focused()
    expect(page.locator("#fileView")).to_be_visible()
    page.locator("#mtSessions").click()
    expect(page.locator("#termScreen .xterm textarea")).to_be_focused()
    expect(page.locator("#termShellTabs .shell-tab")).to_have_count(1)
    assert len(sockets) == 3 and not sockets[-1].is_closed()
    finish_shell(page, tmp, with_preview=True)
    page.locator("#fileClose").click()
    expect_idle_workspace(page)
    assert len(sockets) == 3
    print("PASS direct SSH launch, connection reuse, no idle tabs, full-height preview and shortcut reopen")
    page.locator("#mtSwitch").click()
    expect(page.locator("#mtHome .mt-recent").first).to_be_visible()
    assert page.request.get(base + "/api/workspace").json()["projects"] == []
    page.locator("#mtLab").click()
    expect(page.locator("#landing")).to_be_visible()
    check_forest(page, "#landing > #mlHomeForest")
    print("PASS standalone SSH, file preview and Shell without creating a research project")

    page.locator("#createStart").click()
    page.locator("#name").fill("MossTerm integration")
    page.locator("#newLocation").fill(str(tmp / "projects"))
    page.locator("#registerServer summary").click()
    page.locator("#attachHost").fill("test-lab")
    page.locator("#attachRoot").fill(fixture.REMOTE_ROOT)
    page.locator("#createProject").click()
    expect(page.locator("#terminalTab")).to_be_visible(timeout=45000)
    check_forest(page, "#desk > #mlDeskForest")
    expect(page.locator("#mlHomeForest")).to_be_hidden()
    page.locator('#tabs [data-panel="overview"]').click()
    page.locator("#studyContinue").click()
    page.locator("#studyTab-papers").click()
    previous = len(sockets)
    page.locator("#studyTerm").click()
    expect(page.locator("#mtWorkspace.mt-unified #mtDock")).to_be_visible()
    expect(page.locator("#mtReturnLab")).to_be_hidden()
    page.locator("#mtDock").click()
    expect(page.locator("#studyDesk")).to_be_visible()
    expect(page.locator("#studyTab-papers")).to_have_attribute("aria-selected", "true")
    expect(page.locator("#studyTerm")).to_be_focused()
    assert len(sockets) == previous
    page.locator("#terminalTab").click()
    sockets.clear()
    page.locator("#termShell").click()
    expect(rows).to_contain_text("shell-ready", timeout=25000)
    page.evaluate("window.originalTerminal = document.querySelector('#termScreen .xterm'); void 0")
    with page.expect_popup() as opened:
        page.locator("#mtDetachLive").click()
    popup = opened.value
    popup.on("pageerror", lambda error: errors.append(str(error)))
    expect(popup.locator("#mtCaption")).to_be_hidden()
    expect(popup.locator("#mtSwitch .moss-mark")).to_be_visible()
    expect(popup.locator("#mtWorkspace #termScreen .xterm-rows")).to_contain_text("shell-ready")
    expect(popup.locator("#mtFavorites")).to_be_enabled()
    popup.locator("#mtTree").click()
    expect(popup.locator("#mtWorkspace #projectFiles")).to_be_hidden()
    field = popup.locator("#termScreen .xterm textarea")
    field.focus()
    expect(popup.locator("#mtTree")).to_have_attribute("aria-keyshortcuts", "Control+B Control+Alt+B")
    popup.keyboard.press("Control+b")
    expect(popup.locator("#mtWorkspace #projectFiles")).to_be_visible()
    expect(field).to_be_focused()
    popup.keyboard.press("Control+b")
    expect(popup.locator("#mtWorkspace #projectFiles")).to_be_hidden()
    popup.keyboard.press("Control+Alt+b")
    expect(popup.locator("#mtWorkspace #projectFiles")).to_be_visible()
    assert popup.url == base + "/mossterm-window.html"
    assert popup.evaluate("document.querySelector('#termScreen .xterm') === opener.originalTerminal")
    expect(page.locator("#termScreen .xterm")).to_have_count(0)
    expect(page.locator("#tabs [aria-current=page]")).to_have_count(1)
    popup.locator("#mtSearch").click()
    expect(popup.locator("#fileSearchDialog")).to_be_visible()
    popup.locator("#fileSearchClose").click()
    popup.locator("#termSettings").click()
    expect(popup.locator("#pref-general")).to_be_visible()
    popup.locator("[data-pref=ssh]").click()
    expect(popup.locator("#pref-ssh")).to_be_visible()
    popup.locator("[data-pref=appearance]").click()
    popup.locator("#settingsWorkspace").click()
    expect(popup.locator("#pref-workspace")).to_be_visible()
    popup.locator("#closeSettings").click()
    page.locator("#deskSettings").click()
    expect(page.locator("#pref-general")).to_be_visible()
    page.locator("#closeSettings").click()
    check_linked_drag(popup)
    popup.locator("#mtDock").click()
    expect(rows).to_contain_text("shell-ready")
    with page.expect_popup() as reopened:
        page.locator("#mtDetachLive").click()
    other = reopened.value
    expect(other.locator("#mtWorkspace #termScreen .xterm-rows")).to_contain_text("shell-ready")
    expect(other.locator("#fileView")).to_contain_text("Approval test", timeout=15000)
    other.locator("#fileClose").click()
    other.evaluate("window.close()")
    expect(rows).to_contain_text("shell-ready")
    assert page.evaluate("document.querySelector('#termScreen .xterm') === window.originalTerminal")
    assert len(sockets) == 1 and not sockets[0].is_closed()
    finish_shell(page, tmp)
    print("PASS live popup and re-dock preserved one xterm instance and a working SSH socket")

    # The same server path also has a separate recent-directory entry.
    # Choosing the project must reuse its positive ID and support docking.
    page.locator("#backHome").click()
    page.locator("#mtLaunch").click()
    expect(page.locator("#mtRecent .mt-recent")).to_have_count(1)
    page.locator("#mtProjects .mt-recent").click()
    expect_idle_workspace(page)
    assert page.evaluate("currentProject().id > 0 && currentProject().id === active")
    page.locator("#mtSwitch").click()
    expect(page.locator("#mtHome")).to_be_visible()
    page.locator("#mtProjects .mt-recent").click()
    expect_idle_workspace(page)
    assert len(sockets) == 1
    page.locator("#mtDock").click()
    expect(page.locator("#terminalTab")).to_have_attribute("aria-current", "page")
    assert len(page.request.get(base + "/api/workspace").json()["projects"]) == 1
    assert not errors, [ascii(message) for message in errors]
    print("PASS saved project in MossTerm reuses the original project without creating a copy")


def assert_main_chrome(page, app, title, *, native, lab=False):
    """Measure the real workbench frame, including when its WebView is unchanged."""
    user = ctypes.WinDLL("user32", use_last_error=True)
    user.FindWindowW.argtypes = [wintypes.LPCWSTR, wintypes.LPCWSTR]
    user.FindWindowW.restype = wintypes.HWND
    user.GetWindowThreadProcessId.argtypes = [wintypes.HWND, ctypes.POINTER(wintypes.DWORD)]
    for name in ("GetWindowRect", "GetClientRect"):
        getattr(user, name).argtypes = [wintypes.HWND, ctypes.POINTER(wintypes.RECT)]
    hwnd = user.FindWindowW(None, title)
    pid = wintypes.DWORD()
    user.GetWindowThreadProcessId(hwnd, ctypes.byref(pid))
    assert hwnd and pid.value == app.pid, "Expected the main window of this test process"
    outer, client = wintypes.RECT(), wintypes.RECT()
    for _ in range(120):
        assert user.GetWindowRect(hwnd, ctypes.byref(outer)) and user.GetClientRect(hwnd, ctypes.byref(client))
        chrome = outer.bottom - outer.top - client.bottom
        if (chrome >= 20) == native:
            break
        page.wait_for_timeout(80)
    else:
        raise AssertionError(f"Incorrect title bar, non-client height {chrome}, native={native}")
    expect(page.locator(".mt-edge")).to_have_count(0 if native else 8)
    if native:
        expect(page.locator("#mtCaption")).to_be_hidden()
        expect(page.locator("#labCaption")).to_be_hidden()
        expect(page.locator("body.mt-native, body.ml-native")).to_have_count(0)
        return
    if lab:
        expect(page.locator("body.ml-native #labCaption")).to_be_visible()
        expect(page.locator("#backHome .moss-mark")).to_be_visible()
        expect(page.locator("#mtCaption")).to_be_hidden()
    else:
        expect(page.locator("body.mt-native #mtCaption")).to_be_visible()
        expect(page.locator("#mtSwitch .moss-mark")).to_be_visible()
        expect(page.locator("#labCaption")).to_be_hidden()
    assert page.evaluate("""prefix => {
        const bar = document.querySelector(prefix==='lab'?'.desk-header':'#mtBar').getBoundingClientRect();
        return ['Minimize','Maximize','WindowClose'].every(id => {
            const el=document.getElementById(prefix+id), box=el.getBoundingClientRect();
            return box.top>=bar.top && box.bottom<=bar.bottom && box.width>0 &&
              el.contains(document.elementFromPoint(box.left+box.width/2,box.top+box.height/2));
        });
    }""", "lab" if lab else "mt")


def check_native_launcher(playwright, env, tmp):
    # The small MossTerm executable invokes this exact command in the sibling host.
    port = fixture.available_port()
    env = dict(env, MOSSLAB_DATA_DIR=str(tmp / "launcher-data"),
               WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS=(
                   f"--remote-debugging-port={port} --remote-debugging-address=127.0.0.1"))
    with fixture.running([fixture.EXE, "--mossterm"], env=env, stdout=subprocess.DEVNULL) as app:
        page = fixture.desktop_page(playwright, app, port, standalone=True)
        assert_main_chrome(page, app, "MossTerm", native=True)
        page.locator("#mtSsh").click()
        page.locator("#mtHost").fill("test-lab")
        page.locator("#mtRoot").fill(fixture.REMOTE_ROOT)
        page.locator("#mtConnect").click()
        expect(page.locator("#tree")).to_contain_text("review.md", timeout=45000)
        assert_main_chrome(page, app, "MossTerm", native=False)
        point = page.evaluate("""() => {
          const bar=document.querySelector('#mtBar').getBoundingClientRect(), y=bar.top+bar.height/2;
          for(let x=bar.width/2; x<bar.right; x+=5){
            const el=document.elementFromPoint(x,y);
            if(el?.matches('#mtDrag,#mtBar,.mt-top-line,#termInline'))return [x,y];
          }
        }""")
        assert point, "Expected a draggable, uncovered title area"
        page.mouse.dblclick(*point)
        expect(page.locator("html.mt-maximized")).to_have_count(1)
        expect(page.locator(".mt-edge:visible")).to_have_count(0)
        page.locator("#mtMaximize").click()
        expect(page.locator("html.mt-maximized")).to_have_count(0)
        expect(page.locator(".mt-edge:visible")).to_have_count(8)
        page.locator("#mtSwitch").click()
        expect(page.locator("#mtHome")).to_be_visible()
        assert_main_chrome(page, app, "MossTerm", native=True)
        page.locator("#mtRecent .mt-recent").first.click()
        expect(page.locator("#mtSwitch")).to_be_visible(timeout=45000)
        assert_main_chrome(page, app, "MossTerm", native=False)
        page.evaluate("() => { setTimeout(() => document.querySelector('#mtWindowClose').click(), 50) }")
        assert app.wait(timeout=15) == 0
    print("PASS native launcher, single title row, double click, resize handles and return to home")


def check_native(playwright, env, tmp):
    port = fixture.available_port()
    env = dict(env, WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS=(
        f"--remote-debugging-port={port} --remote-debugging-address=127.0.0.1"))
    with fixture.running([fixture.EXE], env=env, stdout=subprocess.DEVNULL) as app:
        page = fixture.desktop_page(playwright, app, port)
        check_native_preview(page, app, fixture.close_window)
        title = "苔序 · MossLab"
        assert_main_chrome(page, app, title, native=True)
        page.locator("#mtLaunch").click()
        page.locator("#mtProjects .mt-recent").filter(has_text="MossTerm integration").click()
        expect(page.locator("#mtDock")).to_be_visible(timeout=45000)
        assert_main_chrome(page, app, title, native=False)
        page.locator("#mtSessions").click()
        rows = page.locator("#termScreen .xterm-rows")
        expect(rows).to_contain_text("shell-ready", timeout=25000)
        page.evaluate("window.originalTerminal = document.querySelector('#termScreen .xterm'); void 0")
        # Going home from a linked project leaves its running terminal in MossLab.
        page.locator("#mtSwitch").click()
        expect(page.locator("#mtHome")).to_be_visible()
        assert_main_chrome(page, app, title, native=True)
        page.locator("#mtProjects .mt-recent").filter(has_text="MossTerm integration").click()
        expect(page.locator("#mtDock")).to_be_visible(timeout=45000)
        assert_main_chrome(page, app, title, native=False)
        expect(rows).to_contain_text("shell-ready")
        assert page.evaluate("document.querySelector('#termScreen .xterm') === window.originalTerminal")
        page.locator("#mtWindowClose").click()
        expect(page.locator("#desktopClose")).to_be_visible()
        page.locator("#keepEditing").click()
        page.locator("#mtDock").click()
        expect(page.locator("#terminalTab")).to_have_attribute("aria-current", "page")
        assert_main_chrome(page, app, title, native=False, lab=True)
        page.locator("#labMaximize").click()
        expect(page.locator("html.mt-maximized")).to_have_count(1)
        expect(page.locator(".mt-edge:visible")).to_have_count(0)
        page.locator("#labMaximize").click()
        expect(page.locator("html.mt-maximized")).to_have_count(0)
        expect(page.locator(".mt-edge:visible")).to_have_count(8)
        page.locator("#labWindowClose").click()
        expect(page.locator("#desktopClose")).to_be_visible()
        page.locator("#keepEditing").click()
        assert page.evaluate("document.querySelector('#termScreen .xterm') === window.originalTerminal")
        # Access the child through its opener. A WebView2 child need not appear
        # in the debugger's list of Playwright pages.
        title = "MossTerm · MossTerm integration"
        user = ctypes.WinDLL("user32", use_last_error=True)
        user.FindWindowW.argtypes = [wintypes.LPCWSTR, wintypes.LPCWSTR]
        user.FindWindowW.restype = wintypes.HWND
        user.GetWindowThreadProcessId.argtypes = [wintypes.HWND, ctypes.POINTER(wintypes.DWORD)]
        for name in ("GetWindowRect", "GetClientRect"):
            getattr(user, name).argtypes = [wintypes.HWND, ctypes.POINTER(wintypes.RECT)]
        for name in ("IsWindowVisible", "IsZoomed"):
            getattr(user, name).argtypes = [wintypes.HWND]

        def wait_for(check):
            for _ in range(120):
                if check():
                    return
                page.wait_for_timeout(80)
            raise AssertionError("Windows frame did not reach expected state")

        for close in ("mtDock", "mtWindowClose", "native"):
            page.locator("#mtDetachLive").click()
            page.wait_for_function("""() => {
                if (!window.mossTerm?.floating) return false;
                const button = window.mossTerm.element('mtWindowClose');
                return button && button.ownerDocument !== document &&
                  button.ownerDocument.location.pathname === '/mossterm-window.html' &&
                  button.ownerDocument.querySelector('#termScreen .xterm') === window.originalTerminal &&
                  button.ownerDocument.body.classList.contains('mt-native') &&
                  button.ownerDocument.querySelector('#mtWorkspace.mt-unified') &&
                  button.ownerDocument.querySelector('#termTabShell').getBoundingClientRect().top <
                      button.ownerDocument.querySelector('#mtBar').getBoundingClientRect().bottom &&
                  button.getBoundingClientRect().width > 0;
            }""")
            wait_for(lambda: user.IsWindowVisible(user.FindWindowW(None, title)))
            hwnd = user.FindWindowW(None, title)
            pid = wintypes.DWORD()
            user.GetWindowThreadProcessId(hwnd, ctypes.byref(pid))
            assert pid.value == app.pid, "Unexpected external browser window"
            outer, client = wintypes.RECT(), wintypes.RECT()
            assert user.GetWindowRect(hwnd, ctypes.byref(outer)) and user.GetClientRect(hwnd, ctypes.byref(client))
            assert outer.bottom - outer.top - client.bottom < 20, "Unexpected native title bar"
            if close == "mtDock":
                for maximized in (True, False):
                    page.evaluate("window.mossTerm.element('mtMaximize').click()")
                    wait_for(lambda: bool(user.IsZoomed(hwnd)) == maximized)
            if close == "native":
                fixture.close_window(app, title)
            else:
                page.evaluate("id=>window.mossTerm.element(id).click()", close)
            expect(rows).to_contain_text("shell-ready", timeout=15000)
            assert page.evaluate("document.querySelector('#termScreen .xterm') === window.originalTerminal")
            wait_for(lambda: not user.IsWindowVisible(hwnd))
        finish_shell(page, tmp)
        fixture.close_window(app)
        assert app.wait(timeout=15) == 0
    print("PASS Windows single-bar WebView2, maximize, restore, native close and live SSH re-dock")


if __name__ == "__main__":
    with tempfile.TemporaryDirectory(prefix="MossTerm test ", ignore_cleanup_errors=True) as folder:
        tmp = Path(folder)
        with loopback(tmp) as env, sync_playwright() as pw:
            with fixture.running([fixture.EXE, "--mossterm", "--port", "0"], env=env) as app:
                base = fixture.startup_line(app).split()[-1]
                link = fixture.startup_line(app).split()[-1]
                browser = pw.chromium.launch(channel="chrome", args=["--no-sandbox"])
                try:
                    check_browser(browser.new_page(viewport={"width": 1440, "height": 900}), link, base, tmp)
                    check_theme_center(browser.new_page(), link)
                finally:
                    browser.close()
            check_native(pw, env, tmp)
            check_native_launcher(pw, env, tmp)
