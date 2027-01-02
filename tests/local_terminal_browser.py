"""Browser regression for an offline, project-free workspace with a real local PTY."""
import os
from pathlib import Path
import subprocess
import tempfile
from playwright.sync_api import expect, sync_playwright
from dual_terminal import install_manual_codex
from local_terminal import EXE, fixture
from terminal_appearance_browser import check_terminal_appearance
from research_browser import tiny_pdf
from term_home_browser import check_home, check_workspace_background, check_theme_center
from script_editor_browser import check as check_editor


def capture_layout(page, name):
    if os.environ.get("GITHUB_EVENT_NAME") == "pull_request" and os.getenv("RUNNER_TEMP"):
        folder = Path(os.environ["RUNNER_TEMP"]) / "overview"
        folder.mkdir(exist_ok=True)
        page.screenshot(path=folder / f"mossterm-{name}.png", mask=[page.locator(".xterm-rows")],
                        mask_color="#14211e")


def check_session_bar(page):
    page.set_viewport_size({"width": 842, "height": 697})
    expect(page.locator("#termTabShell")).to_be_visible()
    capture_layout(page, "toolbar")
    # Geometry alone misses invisible overlays such as the native drag region.
    blocked = page.evaluate("""() => {
        const bar = document.querySelector('#mtBar').getBoundingClientRect();
        const dirs = document.querySelector('.mt-directories').getBoundingClientRect();
        const controls = ['termTabShell','termNewShell','mtMore'];
        return controls.flatMap(id => {
            const el = document.getElementById(id), b = el.getBoundingClientRect();
            const x = b.x + b.width / 2, y = b.y + b.height / 2, hit = document.elementFromPoint(x,y);
            return b.width && x > dirs.right - 2 && y >= bar.top && y < bar.bottom && el.contains(hit)
                ? [] : [{id, x, y, width:b.width, dirEnd:dirs.right, hit:hit?.id || hit?.className}];
        });
    }""")
    assert not blocked, blocked
    expect(page.locator("#termStatusBar #termSessions")).to_be_visible()
    expect(page.locator("#mtWorkspace .term-bar")).to_be_hidden()
    expect(page.locator("#mtRail [data-tool=codex], #mtCodex, #termCodexGroup, #termTabCodex")).to_have_count(0)
    page.locator("#mtMore").click()
    expect(page.locator(".mt-dock-menu")).to_contain_text("新建 Shell")
    expect(page.locator(".mt-dock-menu")).not_to_contain_text("Codex")
    expect(page.locator(".mt-dock-menu")).not_to_contain_text("粘贴图片")
    page.locator("#mtMore").click()
    expect(page.locator(".mt-dock-menu")).to_be_hidden()
    page.locator("#mtMore").click()
    expect(page.locator("#mtMore")).to_have_attribute("aria-expanded", "true")
    page.keyboard.press("Escape")
    expect(page.locator(".mt-dock-menu")).to_be_hidden()
    page.set_viewport_size({"width": 1180, "height": 740})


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
    check_home(page)
    for width in (360, 1180):
        page.set_viewport_size({"width": width, "height": 740})
        assert page.evaluate("document.documentElement.scrollWidth<=innerWidth")
    get("#mtRoot").fill(str(folder))
    get("#mtConnect").click()
    expect(get("#mtKind")).to_have_text("本机")
    expect(get("#tree > details > summary")).to_be_hidden()
    expect(get("#mtRootToggle")).to_have_attribute("aria-expanded", "true")
    get("#mtRootToggle").click()
    expect(get("#tree > details > .branches")).to_be_hidden()
    get("#mtRootToggle").click()
    expect(get("#tree > details > .branches")).to_be_visible()
    expect(get("#termCenterStart")).to_be_hidden()
    expect(get("#terminalShareContext")).to_be_hidden()
    get("#tree .remote-open").first.click()
    expect(get("#fileView")).to_contain_text("LOCAL_MARKER")
    page.keyboard.press("Control+b")
    expect(get("#projectFiles")).to_be_hidden()
    expect(get("#fileView")).to_contain_text("LOCAL_MARKER")
    page.keyboard.press("Control+Shift+/")
    edit = get("[data-edit-key=terminalTreeQuick]")
    edit.click()
    get("#shortcutDisable").click()
    get("#shortcutSave").click()
    expect(edit).to_have_text("已停用")
    get("#shortcutClose").click()
    expect(get("#mtTree")).to_have_attribute("aria-keyshortcuts", "Control+Alt+B")
    page.keyboard.press("Control+b")
    expect(get("#projectFiles")).to_be_hidden()
    page.keyboard.press("Control+Alt+b")
    expect(get("#projectFiles")).to_be_visible()
    page.keyboard.press("Control+Shift+/")
    edit.click()
    get("#shortcutDefault").click()
    get("#shortcutSave").click()
    expect(edit).to_have_text("Ctrl+B")
    get("#shortcutClose").click()
    page.keyboard.press("Control+b")
    expect(get("#projectFiles")).to_be_hidden()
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
    get("#mtTreeMore").click()
    get("[data-action=mtFold]").click()
    expect(entry).to_be_hidden()
    get("#mtTreeMore").click()
    get("[data-action=mtExpand]").click()
    expect(entry).to_be_visible()
    expect(get("#tree details[open]")).to_have_count(3)
    get("#mtTreeMore").click()
    get("[data-action=mtFold]").click()
    get("#mtTreeMore").click()
    get("[data-action=mtLocate]").click()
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
    expect(get("#termCodex, #termResume, #termTabResume")).to_have_count(0)
    expect(get("#mtBar #mtLayout")).to_have_count(0)
    expect(get("#mtSwitch .moss-mark")).to_be_visible()
    expect(get("#mtReturnLab")).to_be_visible()
    expect(get(".mt-layout-shortcut, .mw-mode, #mtStyle, #mtSpaces")).to_have_count(0)
    expect(get("#mtRail #mtPreferences")).to_be_visible()
    expect(get("#termSettings")).to_be_hidden()
    expect(get(".mw-type")).to_be_visible()
    expect(get("#termStart")).to_be_hidden()
    expect(get(".mt-start-tab")).to_have_count(0)
    get("#mtSessions").click()
    expect(get("#termState")).to_have_text("已连接", timeout=15000)
    check_session_bar(page)
    get("#termScreen .xterm textarea").focus()
    page.keyboard.type("cat report.txt")
    page.keyboard.press("Enter")
    expect(get("#termScreen .xterm-rows")).to_contain_text("LOCAL_MARKER")
    page.keyboard.press("Control+Backquote")
    expect(get("#termScreen .term-surface:visible")).to_have_count(0)
    expect(get(".mt-folded-empty")).to_be_visible()
    expect(get("#projectFiles")).to_be_visible()
    page.keyboard.press("Control+Backquote")
    expect(get("#termScreen .term-surface:visible")).to_contain_text("LOCAL_MARKER")
    expect(get("#termScreen textarea")).to_be_focused()
    # Zen must resize the live terminal and return focus to the same PTY.
    height = get("#termScreen").evaluate("el=>el.clientHeight")
    page.keyboard.press("Control+Shift+j")
    expect(get("#mtZenExit")).to_be_visible()
    page.wait_for_function("h=>document.querySelector('#termScreen').clientHeight>h", arg=height)
    expect(get("#termScreen textarea")).to_be_focused()
    page.keyboard.press("Control+Shift+j")
    expect(get("#mtZenExit")).to_be_hidden()
    expect(get("#termScreen textarea")).to_be_focused()

    # Reordering never reassigns stable Shell shortcuts or redirects input.
    get("#termNewShell").click()
    tabs = get("#termShellTabs [data-kind=shell]")
    expect(tabs).to_have_text(["Shell 1", "Shell 2"])
    expect(get("#termState")).to_have_text("已连接", timeout=15000)
    first = get("#termTabShell")
    second = tabs.filter(has_text="Shell 2")
    second.press("Alt+Shift+ArrowLeft")
    expect(tabs).to_have_text(["Shell 2", "Shell 1"])
    expect(second).to_be_focused()
    first.drag_to(second, target_position={"x": 4, "y": 8})
    expect(tabs).to_have_text(["Shell 1", "Shell 2"])
    expect(second).to_have_attribute("aria-pressed", "true")
    surface = get("#termScreen .term-surface:visible")
    first.drag_to(surface, target_position={"x": 8, "y": 100})
    expect(surface).to_have_count(2)
    expect(first).to_have_attribute("aria-pressed", "true")
    expect(surface.first).to_contain_text("LOCAL_MARKER")
    second.hover()
    page.once("dialog", lambda dialog: dialog.accept())
    get("#termShellTabs .session-tab").filter(has_text="Shell 2").locator(".tab-close").click()
    expect(surface).to_have_count(1)
    expect(get("#termScreen textarea")).to_be_focused()
    expect(surface).to_contain_text("LOCAL_MARKER")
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
    get("#mtTreeMore").click()
    get("[data-action=mtFavorites]").click()
    get("#mtChoices").get_by_role("button", name="results/qc/summary.md").click()
    expect(get("#tree [data-mt-current]")).to_contain_text("summary.md")
    expect(get("#treeFolder")).to_have_text("qc")
    get("#mtSessions").click()
    expect(get("#termState")).to_have_text("已连接", timeout=15000)
    expect(get("#termScreen .xterm textarea")).to_be_focused()
    # The mixed document/terminal strip borrows the same Shell button. Its
    # foreground marker and overflow menu must change without replacing the PTY.
    install_manual_codex(folder)
    tab = get("#mtWorkspace #termTabs #termTabShell")
    expect(tab).to_have_attribute("data-kind", "shell")
    shell = tab.element_handle()
    page.keyboard.type('./.manual-cli/codex && echo shell-$((3+4))')
    page.keyboard.press("Enter")
    expect(get("#termScreen .xterm-rows")).to_contain_text("manual-ready", timeout=15000)
    expect(tab).to_have_attribute("data-cli", "codex")
    assert shell.evaluate("el=>el.isConnected && getComputedStyle(el,'::before').display==='none'")
    expect(tab.locator("svg.cli-glyph")).to_be_visible()
    expect(tab).to_have_attribute("data-activity", "idle")
    get("#mtMore").click()
    expect(get(".mt-dock-menu [data-action=termPasteImage]")).to_be_visible()
    page.keyboard.press("Escape")
    get("#termScreen textarea").focus()
    page.keyboard.press("Enter")
    expect(get("#termScreen .xterm-rows")).to_contain_text("shell-7")
    expect(get("#termPasteImage")).to_have_js_property("hidden", True)
    assert shell.evaluate("el=>el.isConnected && !el.hasAttribute('data-cli')")
    get("#mtMore").click()
    expect(get(".mt-dock-menu [data-action=termPasteImage]")).to_have_count(0)
    page.keyboard.press("Escape")
    get("#termScreen textarea").focus()
    page.keyboard.type('MOSSLAB_PROJECT_ROOT="$PWD" codex')
    page.keyboard.press("Enter")
    expect(get("#termScreen .xterm-rows")).to_contain_text("MOCK_CODEX", timeout=15000)
    expect(get("#termState")).to_have_text("已连接")
    expect(get("#termScreen .xterm")).to_have_count(1)
    # A second view keeps its own PTY, tree and draft. Layout changes are shared.
    get("#mtAdd").click()
    expect(get("#mtProtocol")).to_have_value("local")
    get("#mtNewRoot").fill(str(folder / "results"))
    get("#mtOpenSpace").click()
    expect(get("#mtOptions")).to_be_hidden(timeout=15000)
    child = page.frame_locator(".mt-child")
    expect(child.locator("#mtBar")).to_be_hidden()
    expect(child.locator("#mtPath")).to_have_text(str(folder / "results"))
    expect(get("#mtStage")).to_be_hidden()
    child.locator("#mtSessions").click()
    expect(child.locator("#termState")).to_have_text("已连接", timeout=15000)
    # The second directory owns a separate iframe, sharing the same top row.
    session = child.locator("#termTabShell")
    expect(session).to_be_visible()
    top = get("#mtBar").bounding_box()
    box = session.bounding_box()
    assert top["y"] <= box["y"] < top["y"] + top["height"], (top, box)
    session.click()
    child.locator("#termScreen textarea").focus()
    page.keyboard.type("echo CHILD_OK")
    page.keyboard.press("Enter")
    expect(child.locator("#termScreen .xterm-rows")).to_contain_text("CHILD_OK")
    get("#mtTabs button").first.click()
    expect(get("#mtPath")).to_have_text(str(folder))
    expect(get("#termScreen .xterm-rows")).to_contain_text("MOCK_CODEX")
    get("#mtMore").click()
    get(".mt-dock-menu").get_by_role("button", name="工作空间与布局").click()
    expect(get("#appSettings #pref-workspace")).to_be_visible()
    get("#mtOptions [aria-label='上移 results']").click()
    expect(get("#mtTabs button").first).to_have_text("results")
    get("#mtOptions [data-pref=top]").uncheck()
    expect(get("#mtTabs")).to_be_hidden()
    get("#mtPages [data-page=rail]").click()
    get("#mtOptions [data-pref=rail]").check()
    expect(get("#mtRail #mtTree")).to_be_visible()
    get("#mtOptions [data-pref=rail]").uncheck()
    expect(get("#mtRail")).to_be_hidden()
    expect(get("#termSettings")).to_be_visible()
    get("#closeSettings").click()
    get("#mtMore").click()
    get(".mt-dock-menu").get_by_role("button", name="工作空间与布局").click()
    get("#mtReset").click()
    get("#closeSettings").click()
    get("#mtTabs button").filter(has_text="results").click()
    expect(child.locator("#termScreen .xterm-rows")).to_contain_text("CHILD_OK")
    expect(child.locator("#mtRail #mtTree")).to_be_visible()
    child.locator("#mtMore").click()
    child.locator(".mt-dock-menu").get_by_role("button", name="工作空间与布局").click()
    page.once("dialog", lambda dialog: dialog.accept())
    get("#mtOptions [aria-label='关闭 results']").click()
    expect(get(".mt-child")).to_have_count(0)
    expect(get("#mtStage")).to_be_visible()
    page.once("dialog", lambda dialog: dialog.accept())
    get("#mtSwitch").click()
    get("#mtLab").click()
    expect(get("#landing")).to_be_visible()
    expect(get("#savedProjects")).to_be_hidden()
    assert not errors, errors


def check_pdf_preview(page):
    get = page.locator
    get("#tree .remote-open").filter(has_text="plot.pdf").click()
    canvas = get("#fileView canvas")
    expect(canvas).to_be_visible(timeout=15000)
    pane = get(".mt-file-pane:has(#fileView)")
    tools = pane.locator("#fileTools")
    expect(tools.locator('[aria-label="PDF 页码"]')).to_have_count(0)
    for label in ("上一页", "下一页"):
        expect(tools.get_by_role("button", name=label)).to_have_count(0)
    expect(tools.get_by_role("button", name="适应页面")).to_have_text("适应")
    expect(pane.locator("#filePath")).to_be_hidden()
    expect(pane.locator("#fileFoot")).to_be_hidden()
    assert canvas.evaluate("""el => {
        const doc = el.getBoundingClientRect(), view = el.parentElement.getBoundingClientRect();
        return doc.left >= view.left && doc.right <= view.right &&
            doc.top >= view.top && doc.bottom <= view.bottom;
    }"""), "A fitted PDF page must be fully readable without scrolling"
    capture_layout(page, "pdf")
    original = canvas.bounding_box()["width"]
    tools.get_by_role("button", name="放大").click()
    expect(tools).to_contain_text("125%")
    page.wait_for_function("w => document.querySelector('#fileView canvas').clientWidth > w",
                           arg=original, timeout=10000)
    pane.locator(".mt-file-more").click()
    expect(pane.locator("#fileFoot")).to_contain_text("共 1 页")
    expect(pane.locator("#fileDownload")).to_be_visible()
    expect(pane.locator("#filePath")).to_be_visible()
    page.keyboard.press("Escape")
    expect(pane.locator("#fileFoot")).to_be_hidden()
    expect(canvas).to_be_visible()
    pane.locator(".mt-outline-toggle").click()
    expect(pane.locator(".mt-outline-page[aria-current] canvas")).to_be_visible()
    pane.locator("#fileClose").click()
    expect(get(".mt-outline:visible")).to_have_count(0)
    expect(get("#fileView img")).to_be_visible()
    expect(get("#fileTools")).to_contain_text("125%")
    print("PASS single-page PDF fit, zoom, file actions, Escape and sibling zoom preservation")


def check_layout(page, link, folder):
    directory = folder / "workspace"
    directory.mkdir()
    (directory / "plot.py").write_text('print("editor")')
    (directory / "output.md").write_text("""# 分析记录

同一份记录可以与脚本、数据表和图形并排打开。这里使用一组示例文件，检查不同预览之间的切换。

## 输入数据

| 文件 | 内容 |
| --- | --- |
| two.tsv | 示例数据表 |
| plot.py | 绘图脚本 |

## 输出检查

打开图形前，先核对列名与数据行数。两种格式应显示相同的画布和坐标范围。

### 矢量图

查看 `plot.svg` 的字体与线条，放大后检查细节。

### 分页报告

在 `plot.pdf` 中检查页面边界和留白。保留原始比例，确保图例没有被裁切。

## 保存

- 已检查输入文件
- 待核对图例和图注

`RESULT_VIEW`
""", encoding="utf-8")
    (directory / "two.tsv").write_text("X\tY\n2\t5\n")
    (directory / "plot.pdf").write_bytes(tiny_pdf())
    (directory / "plot.svg").write_text(
        '<svg xmlns="http://www.w3.org/2000/svg" width="240" height="120">'
        '<rect width="240" height="120" fill="teal"/></svg>')
    page.goto(link)
    get = page.locator
    get("#mtLocal").click()
    get("#mtRoot").fill(str(directory))
    get("#mtConnect").click()
    for name in ("plot.py", "output.md"):
        get("#tree .remote-open").filter(has_text=name).click()
    expect(get("#fileView")).to_contain_text("RESULT_VIEW")
    expect(get(".mt-file-pane:visible")).to_have_count(1)
    expect(get(".mt-deck .mt-resize")).to_have_count(0)
    expect(get(".mt-top-line .mt-tab-target")).to_have_text(["plot.py", "output.md"])
    expect(get("#termStart")).to_be_hidden()
    expect(get(".mt-start-tab")).to_have_count(0)
    # Reader controls are local UI. They must not mutate the Markdown.
    get(".mw-aa").click()
    expect(get(".mw-font")).to_be_visible()
    get(".mw-aa").click()
    expect(get(".mw-font")).to_be_hidden()
    get(".mw-aa").click()
    get(".mw-font [aria-label=增大字号]").click()
    expect(get("#fileView .remote-md")).to_have_css("font-size", "18px")
    get(".mw-font .mw-action").click()
    expect(get("#fileView .remote-md")).to_have_css("font-size", "17px")
    page.keyboard.press("Escape")
    # Settings are shared. Even an exact label match inside a document is user content.
    get("#mtPreferences").click()
    get("#settingsNav [data-pref=general]").click()
    get("#appLanguage").select_option("en")
    expect(get("html")).to_have_attribute("lang", "en")
    expect(get("#settingsNav [data-pref=general]")).to_have_text("General")
    get("#closeSettings").click()
    expect(get("#mtSessions")).to_have_attribute("aria-label", "Open or focus Shell")
    expect(get(".remote-md h2").last).to_have_text("保存")
    other = page.context.new_page()
    try:
        other.goto(link)
        expect(other.locator("#mtLocal")).to_have_text("Local terminal")
        other.locator("#mtAppearanceButton").click()
        expect(other.locator("#mtLanguage")).to_have_value("en")
        other.locator("#mtLanguage").select_option("zh-CN")
        expect(get("html")).to_have_attribute("lang", "zh-CN")
        expect(get("#mtSessions")).to_have_attribute("aria-label", "打开或切换到 Shell")
        expect(get(".remote-md h2").last).to_have_text("保存")
    finally:
        other.close()
    page.bring_to_front()
    get("#fileView").focus()
    page.keyboard.press("Control+w")
    expect(get(".mt-top-line .mt-tab-target")).to_have_text(["plot.py"])
    expect(get(".mt-script-source")).to_be_focused()
    # Only an explicit split opens the next document in another pane.
    get("#tree .remote-open").filter(has_text="output.md").click(button="right")
    get("#mtChoices").get_by_role("button", name="在右侧打开").click()
    expect(get("#fileView")).to_contain_text("RESULT_VIEW")
    check_workspace_background(page)
    get(".mt-tab-target").filter(has_text="output.md").dblclick()
    expect(get("#mtWorkspace.mt-reading")).to_be_visible()
    expect(get("#projectFiles")).to_be_hidden()
    expect(get("#mtBar")).to_be_visible()
    expect(get(".mt-file-pane:visible")).to_have_count(1)
    get(".mt-file-pane:visible .mt-outline-toggle").click()
    expect(get(".mt-outline:visible .mt-outline-jump")).to_have_count(6)
    capture_layout(page, "reading")
    get(".mt-outline:visible .mt-outline-close").click()
    page.keyboard.press("Escape")
    expect(get("#projectFiles")).to_be_visible()
    expect(get(".mt-file-pane:visible")).to_have_count(2)
    get("#tree .remote-open").filter(has_text="two.tsv").drag_to(get("#fileView"))
    expect(get("#fileView tbody")).to_contain_text("5")
    expect(get(".mt-deck .mt-file-pane")).to_have_count(3)
    expect(get(".mt-deck .mt-strip")).to_have_count(0)
    docs = get(".mt-top-line .mt-tab-target")
    expect(docs).to_have_text(["plot.py", "output.md", "two.tsv"])
    docs.last.press("Alt+Shift+ArrowLeft")
    expect(docs).to_have_text(["plot.py", "two.tsv", "output.md"])
    expect(get("#fileView tbody")).to_contain_text("5")
    assert docs.evaluate_all("""els => {
        const bar = document.querySelector('#mtBar').getBoundingClientRect();
        return els.every(el => {
            const r = el.getBoundingClientRect();
            return r.height > 0 && r.top >= bar.top && r.bottom <= bar.bottom;
        });
    }""")
    expect(get(".mt-deck .mt-script-source")).to_have_value('print("editor")')
    get(".mt-tab-target").filter(has_text="output.md").click()
    expect(get(".mt-file-pane:visible")).to_have_count(2)
    expect(get("#fileView")).to_contain_text("RESULT_VIEW")
    # Text must clear the arrow and folder even after the base tree CSS is applied.
    assert get("#tree summary").first.evaluate("""el => {
        const icon = getComputedStyle(el, '::after');
        return parseFloat(getComputedStyle(el).paddingLeft) > parseFloat(icon.left) + parseFloat(icon.width);
    }""")
    editor = get(".mt-file-pane:has(.mt-script-source)")
    footer = editor.locator("[data-mt-field=fileFoot]")
    expect(footer).to_be_hidden()
    expect(editor.locator(".mt-script-save")).to_be_visible()
    expect(editor.locator(".mt-script-run")).to_be_visible()
    editor.locator(".mt-file-more").click()
    expect(footer).to_be_visible()
    assert footer.evaluate("el => el.clientHeight >= el.querySelector('[data-mt-field=fileHint]').offsetHeight")
    page.keyboard.press("Escape")
    expect(footer).to_be_hidden()
    expect(editor.locator(".mt-script-source")).to_be_visible()
    get(".mt-tab-target").filter(has_text="output.md").click()
    capture_layout(page, "files")
    # Merge a file into a different group. A switch must flush even a pending save.
    tab = get(".mt-tab-target").filter(has_text="output.md")
    tab.drag_to(get(".mt-script-source"))
    expect(get(".mt-script-source")).to_be_hidden()
    expect(get(".mt-file-pane:visible")).to_have_count(2)
    get("#mtSwitch").click()
    get("#mtRecent .mt-recent").filter(has_text="workspace").first.click()
    expect(get(".mt-file-pane")).to_have_count(3)
    expect(get(".mt-script-source")).to_be_hidden()
    expect(get(".mt-file-pane:visible")).to_have_count(2)
    expect(docs).to_have_text(["plot.py", "two.tsv", "output.md"])
    expect(get("#fileView")).to_contain_text("RESULT_VIEW")
    expect(get("#termScreen .xterm")).to_have_count(0)
    get(".mt-tab-target").filter(has_text="plot.py").click()
    expect(get(".mt-script-source")).to_have_value('print("editor")')
    get("#tree .remote-open").filter(has_text="plot.svg").click()
    expect(get("#fileView img")).to_be_visible()
    get("#fileTools").get_by_role("button", name="放大", exact=True).click()
    expect(get("#fileTools")).to_contain_text("125%")
    get("#mtSwitch").click()
    get("#mtRecent .mt-recent").filter(has_text="workspace").first.click()
    expect(get("#fileTools")).to_contain_text("125%")
    check_pdf_preview(page)
    # Reuse the restored editor alongside a running Shell. Moving a draft
    # changes its geometry only and must not write back to the directory.
    page.set_viewport_size({"width": 1177, "height": 684})
    get("#mtSessions").click()
    expect(get("#termState")).to_have_text("已连接", timeout=15000)
    # The last visible document in this group was plot.svg.
    script = get(".mt-tab-target").filter(has_text="plot.py")
    script.click()
    source = get(".mt-script-source")
    expect(source).to_be_visible()
    source.fill('print("unsaved")')
    prompts = []
    def cancel_close(dialog):
        prompts.append(dialog.message)
        dialog.dismiss()
    page.once("dialog", cancel_close)
    source.press("Control+w")
    assert prompts, "Ctrl+W must ask before discarding edits"
    expect(source).to_have_value('print("unsaved")')
    expect(get(".mt-doc-tab[data-dirty]")).to_have_count(1)
    script.drag_to(get("#termScreen .term-surface:visible"))
    expect(source).to_have_value('print("unsaved")')
    expect(get(".mt-doc-tab[data-dirty]")).to_have_count(1)
    assert (directory / "plot.py").read_text() == 'print("editor")'
    get("#termTabShell").click()
    expect(get("#termState")).to_have_text("已连接")
    expect(source).to_be_hidden()
    script.click()
    expect(source).to_have_value('print("unsaved")')
    capture_layout(page, "workspace")
    # Return the same live PTY below the editor. Exercise the real ANSI
    # renderer with fixed text; never export prompts or shell history.
    get("#mtMore").click()
    get(".mt-dock-menu").get_by_role("button", name="工作空间与布局").click()
    get("#mtOptions [data-preset=bottom]").click()
    get("#termTabShell").click()
    expect(source).to_have_value('print("unsaved")')
    terminal = get("#termScreen .term-surface:visible")
    expect(get(".mt-console-strip #termTabShell")).to_be_visible()
    expect(get(".mt-console-strip .mt-hide-console")).to_be_visible()
    # Resize the document/terminal separator directly and restore its default.
    split = get(".mt-deck .mt-resize[data-axis=y]")
    split.press("Home")
    expect(split).to_have_attribute("aria-valuenow", "60")
    handle = split.bounding_box()
    x = handle["x"] + handle["width"] / 2
    y = handle["y"] + handle["height"] / 2
    page.mouse.move(x, y)
    page.mouse.down()
    page.mouse.move(x, y - 42, steps=4)
    page.mouse.up()
    assert int(split.get_attribute("aria-valuenow")) < 60
    split.dblclick()
    expect(split).to_have_attribute("aria-valuenow", "60")
    surface = terminal.locator(".xterm").element_handle()
    old_height = terminal.bounding_box()["height"]
    initial = get("html").get_attribute("data-moss-terminal-tone")
    get(".mt-console-strip .mt-console-tone").click()
    expect(get("html")).not_to_have_attribute("data-moss-terminal-tone", initial)
    get(".mt-console-strip .mt-console-tone").click()
    get(".mt-max-console").click()
    expect(source).to_be_hidden()
    page.wait_for_function("""height => {
        const el = document.querySelector('#termScreen .term-surface:not([hidden]) .xterm-screen');
        const pane = el?.closest('.term-surface');
        return pane && pane.clientHeight > height + 50 && el.clientHeight >= pane.clientHeight * 0.88;
    }""", arg=old_height, timeout=10000)
    get(".mt-max-console").click()
    expect(source).to_be_visible()
    expect(source).to_have_value('print("unsaved")')
    assert surface.evaluate("el=>el.isConnected && el.getBoundingClientRect().width>0")
    expect(get("#termState")).to_have_text("已连接")
    print("PASS same PTY, palette, document draft and full-height terminal resize")
    source.focus()
    page.keyboard.press("Control+Backquote")
    expect(terminal).to_have_count(0)
    expect(get(".mt-console-strip")).to_have_count(0)
    expect(get(".mt-show-console")).to_be_visible()
    expect(source).to_have_value('print("unsaved")')
    page.keyboard.press("Control+Backquote")
    expect(terminal).to_have_count(1)
    expect(source).to_have_value('print("unsaved")')
    assert terminal.bounding_box()["y"] > source.bounding_box()["y"]
    strip = get(".mt-console-strip").bounding_box()
    assert source.bounding_box()["y"] < strip["y"]
    assert strip["y"] + strip["height"] <= terminal.bounding_box()["y"] + 1
    terminal.locator("textarea").focus()
    page.keyboard.type(r"printf '\033[2J\033[H\033[90mLocal  \033[33mworkspace\033[0m\n"
                       r"\033[32m> \033[0mls\n\033[34mplot.py   plot.pdf   plot.svg   output.md   two.tsv\033[0m\n"
                       r"\033[32m> \033[0m'; read -r response")
    page.keyboard.press("Enter")
    rows = terminal.locator(".xterm-rows")
    expect(rows).to_contain_text("Local  workspace", timeout=10000, use_inner_text=True)
    lines = ["Local  workspace", "> ls", "plot.py   plot.pdf   plot.svg   output.md   two.tsv", ">"]
    if (os.getenv("GITHUB_EVENT_NAME") == "pull_request" and os.getenv("RUNNER_TEMP")
            and rows.evaluate("el=>Array.from(el.children,r=>r.innerText.trim()).filter(Boolean)") == lines):
        page.screenshot(path=Path(os.environ["RUNNER_TEMP"]) / "overview" / "mossterm-bottom.png")
    page.keyboard.press("Enter")
    page.once("dialog", lambda dialog: dialog.accept())
    get("#termShellTabs .shell-close").click()
    expect(get("#termStart")).to_be_hidden()
    expect(get(".mt-top-line .shell-tab, .mt-start-tab")).to_have_count(0)
    expect(get("#termScreen .xterm")).to_have_count(0)
    expect(source).to_have_value('print("unsaved")')
    capture_layout(page, "documents")
    get("#mtSessions").click()
    expect(get("#termState")).to_have_text("已连接", timeout=15000)
    expect(get("#termScreen .xterm textarea")).to_be_focused()
    expect(source).to_have_value('print("unsaved")')
    print("PASS one-click Shell, tabbed opens, guarded Ctrl+W, draft, layout restore, explicit splits and SVG zoom")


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
                    # Two pages must share one origin and storage partition for
                    # the saved language and cross-window update regression.
                    with browser.new_context() as context:
                        check_layout(context.new_page(), url, folder)
                    check_editor(browser.new_page(), url, folder)
                    check_theme_center(browser.new_page(), url)
                    check_terminal_appearance(browser)
                finally:
                    browser.close()
                assert not (Path(tmp) / "unexpected-ssh").exists()
            finally:
                proc.terminate()
                proc.wait(timeout=10)
    print("PASS local MossTerm layout, search, interactive Shell, cancel switch, reopen and mock Codex")
