"""Project file lookup with the native app, real loopback SSH and isolated local folders."""
import base64
import json
from pathlib import Path
import shutil
import tempfile
from urllib.parse import urlsplit

from playwright.sync_api import expect
from native_smoke import request
from terminal_browser import close_session


SEARCH = "/api/remote/search"
PREVIEW = "/api/remote/preview"
QUERY = "检索样例 lEaF"
FIRST = "Leaf 样本 甲.md"
SECOND = "LEAF 样本 乙.md"


def context(url):
    base = url.split("/#")[0]
    headers = {"Origin": base, "X-MossLab-SSH": urlsplit(url).fragment.removeprefix("terminal=")}
    projects = json.loads(request(base, "/api/workspace")[1])["projects"]
    return base, headers, {p["name"]: p for p in projects}


def parts(*names):
    return [base64.b64encode(name.encode()).decode() for name in names]


def fixtures(folder, source):
    (folder / FIRST).write_text(f"# {source} 甲\n", encoding="utf-8")
    if source == "SSH":
        (folder / SECOND).write_text("# SSH 乙\n", encoding="utf-8")
    (folder / ".Leaf 隐藏.md").touch()
    (folder / ".hidden").mkdir()
    (folder / ".hidden" / FIRST).touch()
    (folder / "Leaf 链接.md").symlink_to(folder / FIRST)
    (folder / "alias").symlink_to(folder / ".hidden", target_is_directory=True)


def check_api(url, remote, local, name):
    base, headers, projects = context(url)
    project = projects["我的目录"]
    ssh = dict(project=project["id"], root=str(remote), host=project["host"])
    disk = dict(project=project["id"], local=str(local))
    for binding, expected in ((ssh, [FIRST, SECOND]), (disk, [FIRST])):
        body = dict(binding, query=QUERY)
        assert request(base, SEARCH, body, {"Origin": base})[0] == 403
        assert request(base, SEARCH, body, dict(headers, Origin="https://example.invalid"))[0] == 403
        status, raw = request(base, SEARCH, body, headers)
        assert status == 200, raw
        result = json.loads(raw)
        assert not result["truncated"]
        matches = result["results"]
        assert sorted(r["names"] for r in matches) == sorted([name, f] for f in expected), matches
        for match in matches:
            assert match["parts"] == parts(*match["names"])
    for stale in (dict(ssh, root=str(remote.parent)), dict(ssh, host="old-lab"),
                  dict(disk, local=str(local.parent)), dict(disk, host=project["host"], root=str(remote))):
        assert request(base, SEARCH, dict(stale, query=QUERY), headers)[0] == 400
        assert request(base, PREVIEW, dict(stale, parts=parts(name, FIRST)), headers)[0] == 400
    for path in ((name, "Leaf 链接.md"), (name, "alias", FIRST), (name, ".hidden", FIRST),
                 ("..", name, FIRST)):
        assert request(base, PREVIEW, dict(disk, parts=parts(*path)), headers)[0] == 400
    assert request(base, PREVIEW, dict(disk, parts=parts(name, FIRST)), {"Origin": base})[0] == 403


def check_cross_project(url, first):
    base, headers, projects = context(url)
    # This root exists and contains the requested file, but belongs to the other project.
    with tempfile.TemporaryDirectory(dir=first) as folder:
        path = Path(folder) / FIRST
        path.touch()
        other = dict(project=projects["另一个课题"]["id"], local=str(first))
        assert request(base, SEARCH, dict(other, query=FIRST), headers)[0] == 400
        assert request(base, PREVIEW, dict(other, parts=parts(path.parent.name, FIRST)), headers)[0] == 400
    print("PASS local file search and preview enforce project binding")


def check_search(page, url, remote, local):
    previous = page.locator("#tabs [aria-current=page]").get_attribute("data-panel")
    with tempfile.TemporaryDirectory(prefix="检索样例 ", dir=local) as folder:
        local_sample = Path(folder)
        remote_sample = remote / local_sample.name
        remote_sample.mkdir()
        try:
            fixtures(local_sample, "本地")
            fixtures(remote_sample, "SSH")
            check_api(url, remote, local, local_sample.name)
            exercise_search(page, local_sample.name)
        finally:
            shutil.rmtree(remote_sample)
    page.locator(f'#tabs [data-panel="{previous}"]').click()
    print("PASS independent header search, path search, preview layers, terminal focus and local/SSH files")


def check_file_shortcut(page, header, field):
    sheet = page.locator("#shortcutDialog")
    edit = sheet.locator("[data-edit-key=fileSearch]")
    save = page.locator("#shortcutSave")
    dialog = page.locator("#fileSearchDialog")
    draft = page.locator("#chatInput")
    draft.fill("保留未发送的内容")
    page.locator("#deskShortcuts").click()
    expect(sheet.locator(".shortcut-row", has_text="查找终端输出")).to_have_count(0)
    expect(page.locator("#termSearch,#termFind")).to_have_count(0)
    edit.click()
    page.keyboard.press("Control+Alt+m")
    expect(page.locator("#shortcutError")).to_contain_text("Codex 会话中心")
    expect(save).to_be_disabled()
    page.keyboard.press("Control+v")
    expect(save).to_be_disabled()
    page.keyboard.press("Control+Shift+p")
    expect(page.locator("#shortcutRecord")).to_have_text("Ctrl+Shift+P")
    page.keyboard.press("Escape")
    expect(sheet).to_be_visible()
    expect(header).to_have_attribute("aria-keyshortcuts", "Control+Alt+P")
    edit.click()
    page.keyboard.press("Control+Shift+p")
    with page.expect_response(lambda r: r.url.endswith("/api/preferences")) as saved:
        page.keyboard.press("Enter")
    assert saved.value.json()["shortcuts"] == {"fileSearch": "Ctrl+Shift+P"}
    expect(edit).to_have_text("Ctrl+Shift+P")
    expect(header).to_have_attribute("aria-keyshortcuts", "Control+Shift+P")
    page.keyboard.press("Escape")
    draft.focus()
    page.keyboard.press("Control+Alt+p")
    expect(dialog).to_be_hidden()
    page.keyboard.press("Control+Shift+p")
    expect(field).to_be_focused()
    page.keyboard.press("Escape")
    expect(draft).to_be_focused()
    expect(draft).to_have_value("保留未发送的内容")
    draft.fill("")
    page.locator("#deskShortcuts").click()
    page.locator("#shortcutResetAll").click()
    save.click()
    expect(edit).to_have_text("Ctrl+Alt+P")
    page.keyboard.press("Escape")
    expect(sheet).to_be_hidden()
    # Some embedded browsers have a logical key but no physical code.
    draft.dispatch_event("keydown", {"key": "p", "ctrlKey": True, "altKey": True})
    expect(field).to_be_focused()
    page.keyboard.press("Escape")
    expect(dialog).to_be_hidden()
    print("PASS shortcut capture, conflict, remap, focus, reset and key-only events")


def exercise_search(page, name):
    dialog = page.locator("#fileSearchDialog")
    quick = page.locator("#fileQuickPreview")
    field = page.locator("#fileSearchInput")
    rows = page.locator("#fileSearchResults [role=option]")
    header = page.locator("#deskFileSearch")
    expect(header.locator("svg")).to_be_visible()
    expect(header).to_have_attribute("aria-keyshortcuts", "Control+Alt+P")
    original = page.viewport_size
    try:
        for width in (320, 375, 441, 760, 947, 1280):
            page.set_viewport_size({"width": width, "height": 720})
            assert header.evaluate("""button => {
                const b = button.getBoundingClientRect();
                return button.closest('.desk-top').scrollWidth<=innerWidth+1 &&
                    button.contains(document.elementFromPoint(b.left+b.width/2,b.top+b.height/2));
            }"""), width
    finally:
        page.set_viewport_size(original)
    page.locator("#termShell").click()
    expect(page.locator("#termState")).to_have_text("已连接", timeout=25000)
    terminal = page.locator("#termScreen textarea")
    terminal.focus()
    page.keyboard.press("Control+Alt+p")
    expect(field).to_be_focused()
    page.keyboard.press("Escape")
    expect(dialog).to_be_hidden()
    expect(terminal).to_be_focused()
    page.keyboard.type("echo kept-")
    page.keyboard.press("Control+Alt+p")
    dialog.locator("[data-file-scope=local]").click()
    field.fill(QUERY)
    expect(rows).to_have_count(1, timeout=18000)
    field.press("Enter")
    expect(quick.locator("#fileView h1")).to_have_text("本地 甲", timeout=18000)
    expect(page.locator("#terminalTab")).to_have_attribute("aria-current", "page")
    expect(page.locator("#server")).to_be_hidden()
    page.keyboard.press("Control+Alt+p")
    expect(field).to_be_focused()
    page.keyboard.press("Escape")
    expect(dialog).to_be_hidden()
    expect(quick).to_be_visible()
    page.keyboard.press("Escape")
    expect(quick).to_be_hidden()
    expect(terminal).to_be_focused()
    page.keyboard.type("draft")
    page.keyboard.press("Enter")
    expect(page.locator("#termScreen .xterm-rows")).to_contain_text("kept-draft")
    close_session(page)

    page.locator("#tabs [data-panel=server]").click()
    page.locator("#projectFileSearch").click()
    expect(field).to_be_focused()
    field.fill("检索样例 no-such-file-9bd1b5")
    expect(page.locator("#fileSearchStatus")).to_contain_text("未找到", timeout=18000)
    expect(rows).to_have_count(0)
    field.fill(QUERY)
    expect(rows).to_have_count(3, timeout=18000)
    expect(rows.filter(has_text=FIRST)).to_have_count(2)
    dialog.locator("[data-file-scope=ssh]").click()
    expect(rows).to_have_count(2, timeout=18000)
    expect(rows.first).to_have_attribute("aria-selected", "true")
    field.press("ArrowDown")
    expect(rows.nth(1)).to_have_attribute("aria-selected", "true")
    field.press("ArrowUp")
    expect(rows.first).to_have_attribute("aria-selected", "true")
    expect(field).to_be_focused()
    # Preview the same relative file from both sources and verify distinct bytes.
    if FIRST not in rows.first.text_content():
        field.press("ArrowDown")
    field.press("Enter")
    expect(dialog).to_be_hidden()
    expect(page.locator("#fileTitle")).to_have_text(FIRST)
    expect(page.locator("#filePathText")).to_contain_text(f"{name}/{FIRST}")
    expect(page.locator("#filePathText")).to_contain_text("服务器")
    expect(page.locator("#fileView h1")).to_have_text("SSH 甲", timeout=18000)
    quick.locator(".file-path-row #fileSearchAgain").click()
    expect(field).to_be_focused()
    page.keyboard.press("Escape")
    expect(dialog).to_be_hidden()
    expect(quick).to_be_visible()
    page.locator("#fileClose").click()

    # Opening a second file from a saved tree preview must not throw away
    # the first reader's document, its scroll position or the expanded tree.
    page.locator("#tree").get_by_role("button", name="review.md", exact=True).click()
    view = page.locator("#fileView")
    expect(view.locator("h1")).to_have_text("Review", timeout=18000)
    view.evaluate("v => { window.savedArticle=v.firstChild; v.scrollTop=200; }")
    page.locator("#server .file-path-row #fileSearchAgain").click()
    expect(field).to_be_focused()
    dialog.locator("[data-file-scope=local]").click()
    field.fill(QUERY)
    expect(rows).to_have_count(1, timeout=18000)
    field.press("Enter")
    expect(quick.locator("#fileView h1")).to_have_text("本地 甲", timeout=18000)
    expect(page.locator("#remotePreview")).to_have_count(1)
    page.keyboard.press("Escape")
    expect(quick).to_be_hidden()
    expect(page.locator("#server .file-path-row #fileSearchAgain")).to_be_focused()
    assert view.evaluate("v => v.firstChild===window.savedArticle && v.scrollTop===200")
    page.locator("#fileClose").click()

    chat_tab = page.locator("#tabs [data-panel=chat]")
    chat_tab.click()
    header.click()
    dialog.locator("[data-file-scope=local]").click()
    local_query = "检索样例 样本 甲"
    captured = []

    def observe(req):
        if req.url.endswith(SEARCH) and req.post_data_json.get("query") == local_query:
            captured.append(req.post_data_json)

    page.on("request", observe)
    try:
        with page.expect_response(lambda r: r.url.endswith(SEARCH)
                                  and r.request.post_data_json.get("query") == local_query) as response:
            field.fill(local_query)
        assert response.value.ok
        expect(rows).to_have_count(1, timeout=18000)
        expect(rows.first).to_contain_text(FIRST)
        field.press("Enter")
        expect(page.locator("#fileView h1")).to_have_text("本地 甲", timeout=18000)
        expect(page.locator("#fileTitle")).to_have_text(FIRST)
        expect(page.locator("#filePathText")).to_contain_text(f"{name}/{FIRST}")
        expect(page.locator("#filePathText")).to_contain_text("本地")
        expect(quick).to_be_visible()
        expect(chat_tab).to_have_attribute("aria-current", "page")
        expect(page.locator("#server")).to_be_hidden()
        assert captured and all("local" in body and "host" not in body for body in captured)
    finally:
        page.remove_listener("request", observe)
    page.locator("#fileClose").click()
    expect(page.locator("#chat")).to_be_visible()
    expect(header).to_be_focused()
    check_file_shortcut(page, header, field)
