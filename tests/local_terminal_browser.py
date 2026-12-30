"""Browser regression for an offline, project-free workspace with a real local PTY."""
from pathlib import Path
import subprocess
import tempfile
from playwright.sync_api import expect, sync_playwright
from local_terminal import EXE, fixture


def check(page, link, folder):
    (folder / "results" / "qc").mkdir(parents=True)
    (folder / "results" / "qc" / "summary.md").write_text("QC_MARKER")
    (folder / "unopened").mkdir()
    errors = []
    page.on("pageerror", lambda error: errors.append(str(error)))
    page.goto(link)
    get = page.locator
    expect(get("#mtLocal")).to_have_attribute("aria-pressed", "true")
    expect(get("#mtHost")).to_be_hidden()
    for width in (360, 1180):
        page.set_viewport_size({"width": width, "height": 740})
        assert page.evaluate("document.documentElement.scrollWidth<=innerWidth")
    get("#mtRoot").fill(str(folder))
    get("#mtConnect").click()
    expect(get("#mtKind")).to_have_text("本机")
    expect(get("#termCenterStart")).to_be_hidden()
    expect(get("#terminalShareContext")).to_be_hidden()
    get("#tree .remote-open").first.click()
    expect(get("#fileView")).to_contain_text("LOCAL_MARKER")
    page.keyboard.press("Control+Alt+b")
    expect(get("#projectFiles")).to_be_hidden()
    expect(get("#fileView")).to_contain_text("LOCAL_MARKER")
    page.set_viewport_size({"width": 450, "height": 670})
    get("#mtTree").click()
    expect(get("#mtShade")).to_be_visible()
    page.keyboard.press("Escape")
    expect(get("#projectFiles")).to_be_hidden()
    expect(get("#fileView")).to_contain_text("LOCAL_MARKER")
    page.set_viewport_size({"width": 1180, "height": 740})
    expect(get("#projectFiles")).to_be_hidden()
    get("#mtTree").click()
    get("#fileClose").click()
    expect(get("#mtFavorites")).to_be_enabled()
    get("#tree summary").filter(has_text="results").click()
    get("#tree summary").filter(has_text="qc").click()
    entry = get("#tree .remote-open").filter(has_text="summary.md")
    entry.click()
    expect(get("#fileView")).to_contain_text("QC_MARKER")
    get("#mtFold").click()
    expect(entry).to_be_hidden()
    get("#mtExpand").click()
    expect(entry).to_be_visible()
    expect(get("#tree details[open]")).to_have_count(3)
    get("#mtFold").click()
    get("#mtLocate").click()
    expect(entry).to_be_visible()
    expect(get("#tree [data-mt-current]")).to_contain_text("summary.md")
    entry.click(button="right")
    get("#mtChoices").get_by_role("button", name="添加到收藏").click()
    get("#fileClose").click()
    get("#mtGrip").focus()
    before = get("#projectFiles").evaluate("el=>el.offsetWidth")
    page.keyboard.press("ArrowRight")
    assert get("#projectFiles").evaluate("el=>el.offsetWidth") == before + 16
    get("#mtSearch").click()
    expect(get("#fileSearchHint")).to_contain_text("仅在本机")
    expect(get("#fileSearchDialog .lookup-filter")).to_be_hidden()
    get("#fileSearchInput").fill("report")
    expect(get("#fileSearchResults [role=option]")).to_have_count(1)
    get("#fileSearchClose").click()
    expect(get("#termResume")).to_have_attribute("title", "从本机 Codex 的会话列表中选择")
    get("#termShell").click()
    expect(get("#termState")).to_have_text("已连接", timeout=15000)
    get("#termScreen .xterm textarea").focus()
    page.keyboard.type("cat report.txt")
    page.keyboard.press("Enter")
    expect(get("#termScreen .xterm-rows")).to_contain_text("LOCAL_MARKER")
    page.set_viewport_size({"width": 390, "height": 580})
    expect(get("#projectFiles")).to_be_hidden()
    get("#mtTree").click()
    expect(get("#projectFiles")).to_be_visible()
    page.keyboard.press("Escape")
    expect(get("#projectFiles")).to_be_hidden()
    page.set_viewport_size({"width": 1160, "height": 750})
    expect(get("#projectFiles")).to_be_visible()
    expect(get("#termState")).to_have_text("已连接")
    get("#mtTree").click()
    expect(get("#projectFiles")).to_be_hidden()
    page.once("dialog", lambda dialog: dialog.dismiss())
    get("#mtSwitch").click()
    expect(get("#termState")).to_have_text("已连接")
    page.once("dialog", lambda dialog: dialog.accept())
    get("#mtSwitch").click()
    expect(get("#mtRecent .mt-recent")).to_have_count(1)
    get("#mtRecent .mt-recent").click()
    expect(get("#mtFavorites")).to_be_enabled()
    expect(get("#projectFiles")).to_be_hidden()
    get("#mtTree").click()
    assert get("#projectFiles").evaluate("el=>el.offsetWidth") == before + 16
    get("#mtFavorites").click()
    get("#mtChoices").get_by_role("button", name="results/qc/summary.md").click()
    expect(get("#tree [data-mt-current]")).to_contain_text("summary.md")
    expect(get("#termCodex")).to_be_enabled(timeout=15000)
    get("#termCodex").click()
    expect(get("#termScreen .xterm-rows")).to_contain_text("MOCK_CODEX", timeout=15000)
    expect(get("#termState")).to_have_text("会话已结束", timeout=15000)
    get("#mtSwitch").click()
    get("#mtLab").click()
    expect(get("#landing")).to_be_visible()
    expect(get("#savedProjects")).to_be_hidden()
    assert not errors, errors


if __name__ == "__main__":
    with tempfile.TemporaryDirectory() as tmp, sync_playwright() as pw:
        folder, env = fixture(Path(tmp).resolve())
        with subprocess.Popen([EXE, "--mossterm", "--port", "0"], env=env,
                              stdout=subprocess.PIPE, encoding="utf-8") as proc:
            try:
                proc.stdout.readline()
                url = proc.stdout.readline().strip().split()[-1]
                browser = pw.chromium.launch(channel="chrome", args=["--no-sandbox"])
                try:
                    check(browser.new_page(), url, folder)
                finally:
                    browser.close()
                assert not (Path(tmp) / "unexpected-ssh").exists()
            finally:
                proc.terminate()
                proc.wait(timeout=10)
    print("PASS local MossTerm layout, search, interactive Shell, cancel switch, reopen and mock Codex")
