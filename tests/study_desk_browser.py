"""Exercise a saved project's research desk without sending or saving drafts."""
import os
from pathlib import Path

from playwright.sync_api import expect


def check_study_desk(page):
    get = page.locator
    initial = page.viewport_size
    page.set_viewport_size({"width": 1280, "height": 800})
    expect(get("#backHome .study-word")).to_have_text("Moss")
    expect(get("#labCaption")).to_have_count(0)
    picker, projects = get("#deskProjectPicker"), get("#deskProjects")
    picker.click()
    expect(projects).to_be_visible()
    expect(projects.locator("button[aria-current]")).to_have_text(get("#deskName").inner_text())
    page.keyboard.press("Escape")
    expect(projects).to_be_hidden()
    expect(get("#projectSidebar .study-scene canvas")).to_have_count(1)
    assert get("#projectSidebar").evaluate(
        "el => !getComputedStyle(el, '::before').backgroundImage.includes('fern-ink')")
    before = get("#projectSidebar").bounding_box()["width"]
    old = get("html").get_attribute("data-nav-icons")
    get("html").evaluate("el => el.dataset.navIcons = 'true'")
    assert get("#projectSidebar").bounding_box()["width"] < 80
    expect(get("#projectMemoryTab svg")).to_be_visible()
    expect(get("#projectMemoryTab")).to_have_attribute("title", "记忆与权限")
    get("html").evaluate("(el, old) => old===null ? delete el.dataset.navIcons : el.dataset.navIcons=old", old)
    assert get("#projectSidebar").bounding_box()["width"] == before
    desk = get("#studyDesk")
    original = get("#researchNoteForm").element_handle()
    chat = get("#chat").element_handle()
    get("#studyContinue").click()
    expect(desk).to_be_visible()
    expect(get("#studyOverview")).to_be_hidden()
    expect(desk.locator("#researchNoteBody")).to_be_visible()
    expect(desk.locator(".sd-empty button")).to_be_visible()
    expect(get("#studyTab-notes")).to_have_attribute("aria-selected", "true")
    output = os.environ.get("MOSSLAB_OVERVIEW_SCREENSHOTS")
    if output and get("#mtLaunch").count():
        page.evaluate("document.fonts.ready")
        page.screenshot(path=Path(output) / "study-desk.png", animations="disabled")

    divider = get("#resizeDesk")
    before = divider.bounding_box()
    x, y = before["x"] + before["width"] / 2, before["y"] + 36
    page.mouse.move(x, y)
    page.mouse.down()
    page.mouse.move(x - 55, y, steps=5)
    page.mouse.up()
    after = divider.bounding_box()["x"]
    assert after < before["x"] - 30, (before, after)
    divider.press("ArrowRight")
    assert divider.bounding_box()["x"] > after
    divider.dblclick()
    swap = desk.locator(".sd-switch .sd-tool")
    evidence = get("#studyDeskEvidence")
    reading = desk.locator(".sd-side")
    swap.click()
    assert evidence.bounding_box()["x"] > reading.bounding_box()["x"]
    swap.click()
    assert evidence.bounding_box()["x"] < reading.bounding_box()["x"]

    body = get("#researchNoteBody")
    body.fill("A temporary observation")
    get("#studyTab-papers").click()
    expect(desk.locator(".sd-papers .sd-light")).to_be_visible()
    get("#studyTab-papers").press("ArrowRight")
    expect(desk.locator("#chatInput")).to_be_visible()
    expect(get("#studyTab-chat")).to_have_attribute("aria-selected", "true")
    expect(get("#chatInput")).to_be_editable()
    get("#chatInput").fill("Unsent question")
    get("#studyTab-notes").click()
    expect(body).to_have_value("A temporary observation")
    page.set_viewport_size({"width": 390, "height": 760})
    expect(divider).to_be_hidden()
    assert desk.evaluate("el => el.scrollWidth <= el.clientWidth + 1")
    page.set_viewport_size({"width": 1280, "height": 800})

    get("#studyTab-chat").click()
    desk.locator(".sd-chat .sd-tool").click()
    expect(desk).to_be_hidden()
    expect(get("#chatInput")).to_have_value("Unsent question")
    assert get("main > #chat").evaluate("(node, original) => node === original", chat)
    assert get("#exploreSaved > #researchNoteForm").evaluate("(node, original) => node === original", original)
    get("#chatInput").fill("")
    page.keyboard.press("Alt+3")
    get("#exploreSavedTab").click()
    expect(body).to_have_value("A temporary observation")
    body.fill("")
    get("#cancelResearchNote").click()
    page.keyboard.press("Alt+1")
    expect(get("#studyOverview")).to_be_visible()
    get("#studyDiscuss").click()
    expect(desk.locator("#chatInput")).to_have_value("")
    desk.locator(".sd-back").click()
    expect(get("#studyOverview")).to_be_visible()
    expect(get("#chat")).to_be_hidden()
    expect(get("#studyDesk > *")).to_have_count(0)
    page.set_viewport_size(initial)
    print("PASS desk resizing, pane swap, reading, unsent drafts and editor restoration")
