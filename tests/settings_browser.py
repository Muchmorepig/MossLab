"""Native model picker and settings, using a loopback service and disposable keys."""
import os

from playwright.sync_api import expect
from chat_browser import model_server
from nas_browser import WORKSPACE_TABS
from research_browser import check_project_overview


def check_shortcut_icons(page):
    page.locator("#settingsShortcuts").click()
    shortcuts = page.locator("#shortcutDialog")
    expect(shortcuts).to_be_visible()
    shortcuts.locator("[data-shortcut-group=workspace]").click()
    for name, chord in (("课题记忆", "Alt+4"), ("研究探索", "Alt+5")):
        entry = shortcuts.locator(".shortcut-row:visible").filter(has_text=name)
        expect(entry.locator("dd")).to_have_text(chord)
    rows = shortcuts.locator("[data-shortcut-panel]:visible")
    expect(rows).to_have_count(len(WORKSPACE_TABS))
    assert rows.evaluate_all("""rows => {
        const tabs = document.querySelectorAll('#tabs button[data-panel]:not([hidden])');
        return rows.length === tabs.length && rows.every((row, i) => {
            const icon = row.querySelector('dt svg[aria-hidden=true]');
            return row.dataset.shortcutPanel === tabs[i].dataset.panel
                && icon.isEqualNode(tabs[i].querySelector('.nav-symbol svg'))
                && row.querySelector('dt span').textContent === tabs[i].getAttribute('aria-label')
                && row.querySelector('dd').textContent === tabs[i].getAttribute('aria-keyshortcuts')
                && row.scrollWidth <= row.clientWidth + 1;
        });
    }""")
    page.keyboard.press("Escape")
    expect(shortcuts).to_be_hidden()
    expect(page.locator("#appSettings #pref-general")).to_be_visible()


def check_shortcut_help(page):
    sheet = page.locator("#shortcutDialog")
    search = page.locator("#shortcutSearch")
    page.locator("#deskShortcuts").click()
    expect(search).to_be_focused()
    rows = sheet.locator(".shortcut-row:visible")
    search.fill("Ctrl+Alt+C")
    expect(rows).to_have_count(1)
    expect(rows).to_contain_text("Codex")
    search.fill("新建 Shell")
    expect(rows).to_have_count(1)
    expect(rows.locator("dd")).to_have_text("Ctrl+Alt+T")
    search.fill("不存在的功能")
    expect(sheet.locator("#shortcutEmpty")).to_be_visible()
    expect(rows).to_have_count(0)
    page.locator("#shortcutClose").click()
    expect(sheet).to_be_hidden()

    draft = page.locator("#chatInput")
    draft.fill("快捷键测试草稿")
    draft.dispatch_event("keydown", {"key": "?", "code": "Slash", "ctrlKey": True,
                                     "shiftKey": True, "isComposing": True})
    expect(sheet).to_be_hidden()
    page.keyboard.press("Control+Shift+/")
    expect(search).to_be_focused()
    expect(search).to_have_value("")
    expect(sheet.locator("#shortcutEmpty")).to_be_hidden()
    page.keyboard.press("Alt+3")
    expect(page.locator("#tabs [data-panel=chat]")).to_have_attribute("aria-current", "page")
    page.keyboard.press("Control+Shift+/")
    expect(sheet).to_be_hidden()
    expect(draft).to_be_focused()
    expect(draft).to_have_value("快捷键测试草稿")
    draft.fill("")
    print("PASS shortcut filters, hotkey toggle, IME guard, draft and focus")


def check_workspace_shortcuts(page):
    current = page.locator("#tabs [aria-current=page]")

    def switch(digit, panel, content):
        page.keyboard.press(f"Alt+{digit}")
        expect(current).to_have_attribute("data-panel", panel)
        expect(page.locator(content)).to_be_visible()

    switch(1, "overview", "#projectSummary")
    # Ctrl+Alt+number belongs to SSH. It must not trigger Alt+number.
    page.keyboard.press("Control+Alt+1")
    expect(current).to_have_attribute("data-panel", "overview")
    switch(3, "research", "#library")
    switch(4, "overview", "#memoryText")
    expect(page.locator("#projectMemoryTab")).to_have_attribute("aria-selected", "true")
    switch(5, "research", "#exploreIdeas")
    expect(page.locator("#exploreIdeasTab")).to_have_attribute("aria-selected", "true")
    switch(1, "overview", "#projectSummary")
    expect(page.locator("#projectSummaryTab")).to_have_attribute("aria-selected", "true")
    expect(page.locator("#memoryText")).to_be_hidden()
    switch(3, "research", "#exploreIdeas")
    expect(page.locator("#library")).to_be_hidden()
    switch(6, "server", "#server")
    switch(7, "terminal", "#termStart")
    expect(page.locator("#termScreen .xterm")).to_have_count(0)
    switch(8, "templates", "#templates")
    switch(2, "chat", "#chat")


def check_settings(page, url):
    # A plain page reload drops the private fragment. Reopen the launch URL.
    page.goto("about:blank")
    page.goto(url)
    settings = page.locator("#appSettings")
    page.locator("#landingSettings").click()
    expect(settings).to_be_visible()
    expect(settings.locator("[data-pref=general]")).to_have_attribute("aria-current", "page")
    expect(settings.locator("#pref-general")).to_be_visible()
    expect(settings.locator("#settingsNav [data-pref]")).to_have_count(4)
    expect(settings.locator("#settingsBar")).to_be_visible()
    assert settings.evaluate("""async s => {
        await Promise.all(s.getAnimations().map(a => a.finished));
        const box = s.getBoundingClientRect();
        return Math.abs(box.right - innerWidth) < 2 && Math.abs(box.width - innerWidth) < 2 &&
            Math.abs(box.height - innerHeight) < 2 &&
            s.querySelector('#settingsMain').scrollWidth <= s.querySelector('#settingsMain').clientWidth + 1;
    }""")
    expect(page.locator("dialog:modal")).to_have_count(0)
    expect(settings.locator("#settingsHomeBar #settingsTab")).to_have_attribute("aria-selected", "true")
    expect(settings.locator(".settings-frame")).to_have_js_property("inert", False)
    settings.locator("[data-pref=general]").press("ArrowRight")
    expect(settings.locator("[data-pref=appearance]")).to_have_attribute("aria-current", "page")
    expect(settings.locator("#pref-appearance")).to_be_visible()
    expect(settings.locator("[data-ratio='60']")).to_be_disabled()
    expect(settings.locator("#settingsResetWidths")).to_be_disabled()
    expect(settings.locator("[data-tone=pine]")).to_be_visible()
    expect(settings.locator("#labThemes")).to_be_visible()
    html = page.locator("html")
    for theme, color in (("one-dark-pro", "#282c34"), ("night-flat", "#16191d"),
                         ("clear-light", "#f4f6fa"), ("mist", "#f2f3f5"), ("dark", "#151c1e")):
        page.locator("#appTheme").select_option(theme)
        expect(html).to_have_attribute("data-theme", theme)
        assert html.evaluate("el => getComputedStyle(el).getPropertyValue('--ml-base').trim().toLowerCase()") == color
        expect(html).to_have_css("background-color", "rgb" + str(tuple(bytes.fromhex(color[1:]))))
        contrast = html.evaluate("el => getComputedStyle(el).getPropertyValue('--term-min-contrast').trim()")
        assert contrast == ("4.5" if theme == "dark" else "")
        if theme == "night-flat":
            expect(page.locator("#appTheme option:checked")).to_have_text("One Dark Pro Night Flat")
            assert html.evaluate("el => getComputedStyle(el).getPropertyValue('--ml-paper').trim().toLowerCase()") == color
            expect(settings).to_have_css("background-color", "rgb(22, 25, 29)")
    page.locator("#appTheme").select_option("light")
    expect(page.locator("html")).to_have_attribute("data-theme", "light")
    expect(settings).to_have_css("background-color", "rgb(255, 254, 250)")
    expect(page.locator("#appTheme option:checked")).to_contain_text("暖白")
    settings.locator("[data-pref=general]").click()
    check_shortcut_icons(page)
    icons = page.locator("#navIconsOnly")
    expect(icons).not_to_be_checked()
    icons.check()
    expect(page.locator("html")).to_have_attribute("data-nav-icons", "true")
    expect(icons).to_be_enabled()
    # Device-wide defaults work on the landing screen without opening a remote project.
    page.locator("[data-pref=ssh]").click()
    expect(settings.locator("#termMobile")).to_be_disabled()
    expect(settings.locator("#settingsAutoCollapse")).to_be_disabled()
    layout = settings.locator("#termFigureLayout")
    expect(layout).to_be_enabled()
    for value in ("side", "top"):
        with page.expect_response(lambda r: r.url.endswith("/api/preferences")
                                  and r.request.post_data_json.get("figure_layout") == value) as saved:
            layout.select_option(value)
        assert saved.value.ok and saved.value.json()["figure_layout"] == value
        expect(layout).to_be_enabled()
    page.locator("[data-pref=models]").click()
    expect(settings.locator("#pref-context")).to_be_visible()
    page.locator("#chatHistoryLimit").select_option("1")
    expect(page.locator("#chatHistoryLimit")).to_be_enabled()
    page.locator("#closeSettings").click()
    # Reopen the app to verify that the history preference did not reset navigation.
    page.goto("about:blank")
    page.goto(url)
    expect(page.locator("html")).to_have_attribute("data-nav-icons", "true")
    page.locator("#savedProjects").get_by_role("button", name="我的目录", exact=True).click()
    check_project_overview(page)
    page.locator("#tabs [data-panel=chat]").click()
    expect(page.locator("#chatSettings")).to_be_enabled()
    labels = page.locator("#tabs .nav-label:visible")
    expect(labels).to_have_count(0)
    expect(page.locator("#tabs [data-panel] svg:visible")).to_have_count(len(WORKSPACE_TABS))
    expect(page.locator("#terminalTab")).to_have_accessible_name("终端")
    if os.name != "nt":
        check_workspace_shortcuts(page)
        check_shortcut_help(page)
    gear = page.locator("#deskSettings")
    expect(gear).to_have_accessible_name("MossLab 设置")
    assert not gear.inner_text().strip()
    gear.click()
    expect(settings.locator("[data-pref=general]")).to_have_attribute("aria-current", "page")
    expect(settings.locator("#pref-general")).to_be_visible()
    expect(icons).to_be_checked()
    tab = page.locator("#tabs #settingsTab")
    expect(tab).to_have_attribute("aria-selected", "true")
    page.locator("#tabs [data-panel=chat]").click()
    expect(settings).to_be_hidden()
    expect(tab).to_have_attribute("aria-selected", "false")
    tab.click()
    expect(settings).to_be_visible()
    page.keyboard.press("Control+,")
    expect(tab).to_have_count(1)
    check_shortcut_icons(page)
    if os.name != "nt":
        page.keyboard.press("Alt+3")
        expect(page.locator("#tabs [data-panel=chat]")).to_have_attribute("aria-current", "page")
    icons.uncheck()
    expect(icons).to_be_enabled()
    expect(labels).to_have_text(["课题", "对话", "研究"])
    print("PASS icon-only navigation, saved preference and workspace shortcuts")
    page.locator("[data-pref=ssh]").click()
    expect(settings.locator("#termMobile")).to_be_enabled()
    expect(settings.locator("#termFigureLayout")).to_have_value("top")
    collapse = settings.locator("#settingsAutoCollapse")
    expect(collapse).to_be_enabled()
    original = collapse.is_checked()
    for target in (not original, original):
        with page.expect_response(lambda r: r.url.endswith("/api/research/terminal-settings")
                                  and r.request.post_data_json.get("auto_collapse") is target) as saved:
            collapse.set_checked(target)
        assert saved.value.ok and saved.value.json()["auto_collapse"] is target
        expect(page.locator("#termAutoCollapse")).to_be_checked(checked=target)
    settings.locator("[data-pref=appearance]").click()
    expect(settings.locator("[data-ratio='60']")).to_be_enabled()
    expect(settings.locator("#settingsResetWidths")).to_be_enabled()
    settings.locator("[data-ratio='70']").click()
    expect(settings.locator("[data-ratio='70']")).to_have_attribute("aria-pressed", "true")
    settings.locator("#settingsDone").click()
    expect(settings).to_be_hidden()
    page.keyboard.press("Control+,")
    expect(settings.locator("#pref-general")).to_be_visible()
    settings.locator("[data-pref=appearance]").click()
    expect(settings.locator("[data-ratio='70']")).to_have_attribute("aria-pressed", "true")
    settings.locator("[data-ratio='60']").click()
    settings.locator("[data-pref=general]").click()
    page.locator("#settingsBar").uncheck()
    expect(page.locator("#termStatusBar")).to_be_hidden()
    page.locator("#settingsBar").check()
    expect(page.locator("#termStatusBar")).to_be_visible()
    page.locator("[data-pref=models]").click()
    with model_server() as (base, calls):
        page.locator("#addModel").click()
        expect(page.locator("#modelDialog")).to_be_visible()
        if page.locator("#chatService").is_visible():
            page.locator("#chatService").select_option("")
        page.locator("#serviceName").fill("实验室")
        page.locator("#chatProvider").select_option("openai")
        page.locator("#chatBase").fill(base + "/v1")
        page.locator("#chatKey").fill("fixture-only-A")
        page.keyboard.press("Control+Shift+/")
        expect(page.locator("#shortcutDialog")).to_be_hidden()
        expect(page.locator("#chatKey")).to_have_value("fixture-only-A")
        page.locator("#listChatModels").click()
        expect(page.locator("#chatModel")).to_have_value("api-model")
        page.locator("#modelAlias").fill("日常对话")
        page.locator("#saveChatSettings").click()
        expect(page.locator("#chatModelName")).to_have_text("日常对话")
        expect(page.locator("#chatKey")).to_have_value("")
        page.locator("#chatInput").fill("第一条")
        page.locator("#chatSend").click()
        expect(page.locator("#chatMessages .answer")).to_have_count(1)
        assert calls[-1][1] == "Bearer fixture-only-A"
        page.locator("#chatInput").fill("保留草稿")
        page.locator("#chatSettings").click()
        page.locator("#quickAddModel").click()
        expect(page.locator("#newConnection")).to_be_hidden()
        page.locator("#chatModel").fill("second-model")
        page.locator("#modelAlias").fill("推理")
        page.locator("#saveModelOnly").click()
        expect(page.locator("#modelDialog")).to_be_hidden()
        page.locator("#chatSettings").click()
        page.locator("#modelMenu button").filter(has_text="推理").click()
        expect(page.locator("#chatModelName")).to_have_text("推理")
        expect(page.locator("#chatInput")).to_have_value("保留草稿")
        gear.click()
        expect(settings.locator("#pref-general")).to_be_visible()
        settings.locator("[data-pref=models]").click()
        card = page.locator(".pref-service").filter(has_text="实验室")
        card.locator(".keyBadge").click()
        expect(page.locator("#keyModels")).to_contain_text("日常对话、推理")
        expect(page.locator("#replacementKey")).to_have_value("")
        page.locator("#replacementKey").fill("fixture-only-B")
        page.locator("#saveKey").click()
        expect(page.locator("#keyDialog")).to_be_hidden()
        page.locator("#closeSettings").click()
        page.locator("#chatSend").click()
        expect(page.locator("#chatMessages .answer")).to_have_count(2)
        _, auth, payload = calls[-1]
        assert auth == "Bearer fixture-only-B" and payload["model"] == "second-model"
        assert [m["content"] for m in payload["messages"][1:]] == ["保留草稿"]
        gear.click()
        expect(settings.locator("#pref-general")).to_be_visible()
        settings.locator("[data-pref=models]").click()
        card.locator(".keyBadge").click()
        page.once("dialog", lambda dialog: dialog.accept())
        page.locator("#forgetKey").click()
        expect(card.locator(".keyBadge")).to_have_text("待补充密钥")
        page.locator("#closeSettings").click()
        page.locator("#chatInput").fill("缺少密钥")
        page.locator("#chatSend").click()
        expect(page.locator("#keyDialog")).to_be_visible()
        assert len(calls) == 2
    print("PASS settings, shared credentials, switching, draft retention and history isolation")
