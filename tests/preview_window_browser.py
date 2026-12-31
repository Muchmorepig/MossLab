"""Check the real MossTerm preview lifecycle on the Windows loopback fixture."""
from playwright.sync_api import expect


def check_home_preview(page, base):
    page.locator("#mtReadFile").set_input_files(
        {"name": "column.tsv", "mimeType": "text/plain", "buffer": b"column\nhello\n"})
    expect(page.locator("#mtReadContent tbody")).to_contain_text("hello")
    pop = page.locator("#mtReadDialog .mt-preview-pop")
    expect(pop).to_have_attribute("title", "在独立窗口打开预览")
    # Moving the title outside never requests a popup. A blocked click
    # leaves the loaded file ready for another explicit attempt.
    page.evaluate("""() => {
        window.originalOpen = window.open;
        window.previewAttempts = 0;
        window.open = () => { window.previewAttempts++; return null; };
    }""")
    try:
        rect = page.locator("#mtReadName").bounding_box()
        y = rect["y"] + rect["height"] / 2
        page.mouse.move(rect["x"] + rect["width"] / 2, y)
        page.mouse.down()
        page.mouse.move(-20, y, steps=10)
        page.mouse.up()
        assert page.evaluate("window.previewAttempts") == 0
        expect(page.locator("#mtReadDialog:modal tbody")).to_contain_text("hello")
        pop.click()
        assert page.evaluate("window.previewAttempts") == 1
        expect(page.locator("#mtReadHint")).to_contain_text("允许本机弹出窗口")
        expect(page.locator("#mtReadContent tbody")).to_contain_text("hello")
    finally:
        page.evaluate("""() => {
            window.open = window.originalOpen;
            delete window.originalOpen;
            delete window.previewAttempts;
        }""")
    with page.expect_popup() as opened:
        pop.click()
    popup = opened.value
    expect(popup.locator("#mtReadContent tbody")).to_contain_text("hello")
    expect(popup.locator("#mtReadHint")).not_to_contain_text("允许本机弹出窗口")
    assert popup.url == base + "/preview-window.html"
    assert not page.evaluate("document.querySelector('dialog:modal') !== null")
    popup.close()
    expect(page.locator("#mtReadDialog:modal tbody")).to_contain_text("hello")
    page.locator("#mtReadClose").click()
    expect(page.locator("#mtReadName")).to_be_empty()
    print("PASS title drag ignored, blocked popup, explicit preview click and return on close")


def check_preview_controls(page):
    pane = page.locator(".mt-file-pane:visible")
    menu = pane.locator(".mt-file-more")
    expect(menu).to_be_visible()
    expect(pane.locator("[data-mt-field=fileFoot]")).to_be_hidden()
    expect(pane.locator("[data-mt-field=filePath]")).to_be_hidden()
    assert pane.evaluate("""el => {
        const rect = el.getBoundingClientRect();
        const view = el.querySelector('[data-mt-field=fileView]').getBoundingClientRect();
        const bar = el.querySelector('.file-heading').getBoundingClientRect();
        return Math.abs(view.top - rect.top) < 2 && bar.top >= view.bottom - 1 &&
            bar.bottom <= rect.bottom && bar.right <= rect.right;
    }"""), "The preview toolbar obscures document content"
    menu.press("Enter")
    expect(pane.locator("[data-mt-field=fileDownload]")).to_be_visible()
    expect(pane.locator("[data-mt-field=fileFoot]")).to_be_visible()
    page.keyboard.press("Escape")
    expect(pane.locator("[data-mt-field=fileFoot]")).to_be_hidden()
    expect(menu).to_be_focused()


def check_ssh_preview(page, base):
    check_preview_controls(page)
    page.evaluate("window.savedPreview = document.querySelector('#mtWorkspace #fileView'); void 0")
    with page.expect_popup() as opened:
        page.locator("#mtWorkspace .mt-file-pane .mt-preview-pop").click()
    popup = opened.value
    expect(popup.locator(".mt-preview-child .mt-preview-dock")).to_be_visible()
    assert popup.url == base + "/preview-window.html"
    assert popup.evaluate("""() => !window.mossTerminalKey &&
        document.querySelector('[data-mt-field="fileView"]') === opener.savedPreview""")
    assert popup.evaluate("""() => {
        const r = document.querySelector('.mt-file-pane').getBoundingClientRect();
        return !r.left && !r.top && Math.abs(r.width - innerWidth) <= 1 &&
            Math.abs(r.height - innerHeight) <= 1;
    }"""), "Preview retained workspace pane offsets or dimensions"
    check_preview_controls(popup)
    popup.get_by_role("button", name="源码", exact=True).click()
    expect(popup.locator("pre.remote-text")).to_contain_text("# Approval test")
    popup.locator(".mt-preview-dock").click()
    expect(page.locator("#mtWorkspace #fileView pre.remote-text")).to_contain_text("# Approval test")
    assert page.evaluate("document.querySelector('#mtWorkspace #fileView') === window.savedPreview")
    print("PASS independent SSH preview kept the live Markdown viewer and source toggle")


def check_native_preview(page, app, close_window):
    # Use the saved independent target, without connecting a second shell.
    page.locator("#mtLaunch").click()
    page.locator("#mtRecent .mt-recent").first.click()
    tree = page.locator("#mtWorkspace #tree")
    expect(tree).to_contain_text("review.md", timeout=45000)
    if not tree.is_visible():
        page.locator("#mtTree").click()
    tree.get_by_role("button", name="review.md", exact=True).click()
    view = page.locator("#mtWorkspace #fileView")
    expect(view).to_contain_text("Approval test", timeout=15000)
    page.evaluate("window.savedPreview = document.querySelector('#mtWorkspace #fileView'); void 0")
    page.locator("#mtWorkspace .mt-file-pane .mt-preview-pop").click()
    # An adopted WebView2 child is accessible via the original live node even
    # when the debugger doesn't list it as its own browser target.
    page.wait_for_function("""() => {
        const doc = window.savedPreview.ownerDocument;
        return doc !== document && doc.location.pathname === '/preview-window.html' &&
            doc.querySelector('.mt-preview-dock')?.getBoundingClientRect().width > 0 &&
            !doc.defaultView.mossTerminalKey;
    }""")
    title = page.evaluate("window.savedPreview.ownerDocument.title")
    assert title == "MossTerm · review.md"
    close_window(app, title)
    expect(view).to_contain_text("Approval test", timeout=15000)
    assert page.evaluate("document.querySelector('#mtWorkspace #fileView') === window.savedPreview")
    page.locator("#mtWorkspace #fileClose").click()
    page.locator("#mtSwitch").click()
    page.locator("#mtLab").click()
    expect(page.locator("#landing")).to_be_visible()
    print("PASS native WebView2 retained live SSH preview across external window close")
