"""Check the responsive project overview on a fresh project and a saved agenda."""
import argparse
import json
import os
from pathlib import Path
import shutil
import tempfile

from playwright.sync_api import expect, sync_playwright

from storage_smoke import request, serve
from study_desk_browser import check_study_desk


def check_width(page):
    # Also inspect the nested scroller. A clipped column can leave the document
    # at the expected width even when the agenda buttons extend past its edge.
    overflow = page.evaluate("""() => {
        const nodes = [document.documentElement, ...document.querySelectorAll(
            '#overview, #projectSummary, #projectFocus, #agendaList, #agendaMine, #agendaWatch')];
        return nodes.flatMap(el => {
            const {left, right} = el.getBoundingClientRect();
            return left < -1 || right > innerWidth + 1 || el.scrollWidth > el.clientWidth + 1
                ? [[el.id || el.tagName, left, right, el.scrollWidth, el.clientWidth]] : [];
        });
    }""")
    assert not overflow, (page.viewport_size, overflow)


def check_overview(page):
    """Exercise a newly opened project without changing any saved data."""
    get = page.locator
    original = page.viewport_size
    menu = get("#projectMenuToggle")
    sidebar = get("#projectSidebar")
    summary = get("#projectSummary")
    mine, watch = get("#agendaMine"), get("#agendaWatch")
    expect(summary).to_be_visible()
    expect(get("#projectFocus")).to_be_visible()
    expect(get("#agendaList")).to_be_visible()
    expect(mine).to_have_attribute("aria-pressed", "true")
    buttons = get("#tabs button[data-panel]")
    assert buttons.evaluate_all("nodes => nodes.map(b => b.dataset.panel)") == [
        "overview", "chat", "research", "server", "templates", "terminal"
    ]
    expect(buttons.locator(".nav-symbol svg")).to_have_count(6)
    try:
        for width in (1366, 1280, 731, 730, 375, 320):
            page.set_viewport_size({"width": width, "height": 768 if width == 1366 else 690})
            if width > 730:
                expect(menu).to_be_hidden()
                expect(sidebar).to_be_visible()
                left, right = sidebar.bounding_box(), get("#projectFocus").bounding_box()
                assert left["x"] + left["width"] <= right["x"] + 1, (width, left, right)
            else:
                expect(menu).to_be_visible()
                expect(menu).to_have_attribute("aria-expanded", "false")
                expect(sidebar).to_be_hidden()
            check_width(page)

        watch.click()
        expect(watch).to_have_attribute("aria-pressed", "true")
        expect(mine).to_have_attribute("aria-pressed", "false")
        expect(get("#agendaList")).not_to_be_empty()
        check_width(page)
        mine.click()
        expect(mine).to_have_attribute("aria-pressed", "true")
        expect(watch).to_have_attribute("aria-pressed", "false")

        for tab, panel in (("projectHistoryTab", "projectHistory"), ("projectMemoryTab", "memory"),
                           ("projectReviewTab", "projectReview"), ("projectSummaryTab", "projectSummary")):
            menu.click()
            expect(menu).to_have_attribute("aria-expanded", "true")
            expect(sidebar).to_be_visible()
            button = get("#projectTabs #" + tab)
            button.click()
            expect(get("#" + panel)).to_be_visible()
            expect(button).to_have_attribute("aria-selected", "true")
            expect(menu).to_have_attribute("aria-expanded", "false")
            expect(sidebar).to_be_hidden()

        menu.click()
        page.keyboard.press("Escape")
        expect(menu).to_be_focused()
        expect(sidebar).to_be_hidden()
        page.keyboard.press("Alt+4")
        expect(get("#memoryText")).to_be_visible()
        page.keyboard.press("Alt+1")
        expect(summary).to_be_visible()
        page.set_viewport_size({"width": 1280, "height": 790})
        expect(sidebar).to_be_visible()
        get("#projectMenuToggle").wait_for(state="hidden")
        get("#projectSummaryTab").press("ArrowDown")
        expect(get("#projectHistory")).to_be_visible()
        get("#projectHistoryTab").press("Home")
        expect(summary).to_be_visible()
        get("#editProjectBrief").click()
        expect(get("#briefForm")).to_be_visible()
        get("#backToSummary").click()
        expect(summary).to_be_visible()
        expect(mine).to_have_attribute("aria-pressed", "true")
    finally:
        page.set_viewport_size(original)
    print("PASS project sidebar, compact menu, agenda, editing and workspace shortcuts at 320–1366 px")


def run(folder, python):
    # macOS temporary directories can be reached through the /var symlink.
    with serve(folder.resolve(), python, desktop=not python) as (api, url), sync_playwright() as pw:
        base = url.partition("#")[0].rstrip("/")
        empty, saved = "空白课题", "地钱发育过程中的性别二态性"
        api("projects", name=empty)
        pid = api("projects", name=saved)["id"]
        plan = "比较不同峰集下的发育轨迹\n核对样本名称与分组信息\n整理组会图表与分析依据\n  分组信息"
        api("brief", pid, revision=0, direction="Marchantia polymorpha", plan=plan, datasets="Bulk RNA-seq · ATAC-seq")
        text = "ABA 响应差异能归因于性别吗？"
        item = dict(id="pending-plan", kind="hypothesis", text=text, source="示例笔记 · 核对性别和遗传背景能否独立比较",
                    createdAt="2026-12-30T08:00:00Z", fingerprint="test")

        def state(action, **fields):
            status, raw = request(base, "/api/research/project-state",
                                  dict(action=action, project=pid, **fields), {"Origin": base})
            assert status == 200, (status, raw)
            return json.loads(raw)

        state("write", revision=0, data=dict(schema=1, enabled=True, notes=[], suggestions=[item], handled=[]))

        executable = shutil.which("google-chrome") or shutil.which("chromium")
        browser = pw.chromium.launch(**({"executable_path": executable} if executable else {"channel": "chrome"}),
                                     args=["--no-sandbox"])
        page = browser.new_page()
        page.set_default_timeout(8000)
        errors = []
        page.on("pageerror", lambda error: errors.append(str(error)))
        page.goto(url)
        get = page.locator
        projects = get("#savedProjects")
        projects.get_by_role("button", name=empty, exact=True).click()
        check_overview(page)
        if not python:
            get("#deskSettings").click()
            get("[data-pref=appearance]").click()
            theme = get("#appTheme")
            expect(theme).to_be_enabled()
            original = theme.input_value()
            theme.select_option("night-flat")
            expect(get("html")).to_have_attribute("data-theme", "night-flat")
            theme.select_option(original)
            expect(get("html")).not_to_have_attribute("data-theme", "night-flat")
            get("#closeSettings").click()
        get("#backHome").click()
        projects.get_by_role("button", name=saved, exact=True).click()
        expect(get("#agendaList")).to_contain_text("整理组会图表")
        expect(get("#projectFocus")).to_contain_text(text)
        # Only the isolated fixture is eligible for visual review.
        output = os.environ.get("MOSSLAB_OVERVIEW_SCREENSHOTS")
        if output and not python:
            expect(get("#recentResults")).to_contain_text("登记结果")
            page.mouse.move(0, 0)
            page.evaluate("document.fonts.ready")
            page.screenshot(path=Path(output) / "overview.png", animations="disabled")
            page.set_viewport_size({"width": 390, "height": 760})
            check_width(page)
            page.screenshot(path=Path(output) / "compact.png", animations="disabled")
            page.set_viewport_size({"width": 1280, "height": 800})
        expect(get("#focusTitle")).to_have_text(plan.splitlines()[0])
        expect(get("#studyClue")).to_have_text(text)
        get("#studyRail").click()
        expect(get("#projectSidebar")).to_be_hidden()
        get("#studyRail").click()
        expect(get("#projectSidebar")).to_be_visible()
        get("#studyFocus").click()
        expect(get("#studyFocus")).to_have_attribute("aria-pressed", "true")
        page.keyboard.press("Escape")
        expect(get("#projectSidebar")).to_be_visible()
        get("#studyLanguage").click()
        expect(get("#studySpec")).to_be_visible()
        expect(get(".spec-swatches i")).to_have_count(6)
        page.keyboard.press("Escape")
        get("#studyFind").click()
        get("#studySearchInput").fill("成果图册")
        get("#studySearchInput").press("Enter")
        expect(get("#projectGallery .sf-album")).to_be_visible()
        get("#projectSummaryTab").click()
        check_study_desk(page)
        get("#projectExperience").click()
        expect(get("#projectLessons")).to_be_visible()
        get('#projectLessons [data-go="legacy"]').click()
        expect(get("#pcFilter")).to_have_value("experience")
        expect(get("#pcProject")).to_have_value(str(pid))
        page.keyboard.press("Escape")
        get("#projectValidation").click()
        expect(get("#exploreIdeas")).to_be_visible()
        page.keyboard.press("Alt+1")
        get("#focusOpen").click()
        expect(get("#reviewDialog")).to_be_visible()
        get("#cancelReview").click()
        get("#focusLater").click()
        expect(get("#projectFocus")).not_to_contain_text(text)
        get("#agendaWatch").click()
        expect(get("#agendaList")).to_contain_text(text)
        get("#agendaMine").click()
        get("#agendaList .agenda-row").filter(has_text="核对样本名称").click()
        expect(get("#plan")).to_have_value(plan)
        expect(get("#plan")).to_be_focused()
        get("#backToSummary").click()
        # The last line is also a substring of the second line.
        get("#agendaList .agenda-row").last.click()
        selected = get("#plan").evaluate("el => [el.selectionStart, el.selectionEnd]")
        assert selected == [plan.rindex("分组信息"), len(plan)]
        get("#plan").fill("分组信息已写入草稿")
        get("#backToSummary").click()
        get("#agendaList .agenda-row").last.click()
        assert get("#plan").evaluate("el => el.selectionStart === el.selectionEnd")
        get("#plan").fill(plan)
        get("#backToSummary").click()
        get("#backHome").click()
        projects.get_by_role("button", name=empty, exact=True).click()
        expect(get("#projectName")).to_have_text(empty)
        expect(get("#projectSummary")).not_to_contain_text(text)
        get("#backHome").click()
        projects.get_by_role("button", name=saved, exact=True).click()
        expect(get("#projectFocus")).to_contain_text(text)
        assert state("read")["data"]["suggestions"] == [item]
        assert api("index", pid)["brief"]["plan"] == plan
        assert not errors, errors
        browser.close()
    print("PASS saved plans, temporary deferral, review and project isolation")


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--python", action="store_true")
    with tempfile.TemporaryDirectory() as tmp:
        run(Path(tmp), parser.parse_args().python)
