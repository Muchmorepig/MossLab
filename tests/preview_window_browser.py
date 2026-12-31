"""Check the real MossTerm preview lifecycle on the Windows loopback fixture."""
from playwright.sync_api import expect


def check_home_preview(page, base):
    page.locator("#mtReadFile").set_input_files(
        {"name": "column.tsv", "mimeType": "text/plain", "buffer": b"column\nhello\n"})
    expect(page.locator("#mtReadContent tbody")).to_contain_text("hello")
    # A blocked window must leave the loaded file in place.
    page.evaluate("window.originalOpen = window.open; window.open = () => null; void 0")
    page.locator("#mtReadDialog .mt-preview-pop").click()
    expect(page.locator("#mtReadHint")).to_contain_text("允许本机弹出窗口")
    expect(page.locator("#mtReadContent tbody")).to_contain_text("hello")
    page.evaluate("window.open = window.originalOpen; delete window.originalOpen")
    rect = page.locator("#mtReadName").bounding_box()
    y = rect["y"] + rect["height"] / 2
    page.mouse.move(rect["x"] + rect["width"] / 2, y)
    page.mouse.down()
    with page.expect_popup() as opened:
        page.mouse.move(-20, y, steps=10)
        page.mouse.up()
    popup = opened.value
    expect(popup.locator("#mtReadContent tbody")).to_contain_text("hello")
    assert popup.url == base + "/preview-window.html"
    assert not page.evaluate("document.querySelector('dialog:modal') !== null")
    popup.close()
    expect(page.locator("#mtReadDialog:modal tbody")).to_contain_text("hello")
    page.locator("#mtReadClose").click()
    expect(page.locator("#mtReadName")).to_be_empty()
    print("PASS blocked popup, drag out of the window, local table and native browser close")


def check_ssh_preview(page, base):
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
