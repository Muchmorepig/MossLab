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
        const floating = getComputedStyle(el.querySelector('.file-heading')).position === 'absolute';
        const inside = bar.left >= rect.left && bar.right <= rect.right + 1 &&
            bar.top >= rect.top && bar.bottom <= rect.bottom + 1;
        return inside && Math.abs(view.top - rect.top) < 2 && (floating
            ? bar.top < rect.top + 16 && view.bottom >= rect.bottom - 2
            : bar.top >= view.bottom - 1);
    }"""), "The toolbar must stay inside the preview and floating tools must not reserve a bottom row"
    menu.press("Enter")
    expect(pane.locator("[data-mt-field=fileDownload]")).to_be_visible()
    expect(pane.locator("[data-mt-field=fileFoot]")).to_be_visible()
    page.keyboard.press("Escape")
    expect(pane.locator("[data-mt-field=fileFoot]")).to_be_hidden()
    expect(menu).to_be_focused()


def check_reader_navigation(page):
    page.evaluate(r"""async () => {
    // Exercise two documents named "results.md" and a PDF without needing a
    // second SSH session or a large binary fixture on the remote machine.
    const saved = new Map(), q = s => pane.querySelector(s);
    const pane = document.createElement('section');
    pane.className = 'mt-file-pane mt-clean-viewer';
    Object.assign(pane.style,{width:'760px',height:'460px'});
    document.querySelector('#mtWorkspace .mt-deck').append(pane);
    const tools = document.createElement('div'), view = document.createElement('div');
    view.dataset.mtField = 'fileView';
    tools.dataset.mtField = 'fileTools';
    pane.append(view,tools);
    let reader;
    const open = id => {
        reader?.dispose();
        tools.replaceChildren();view.replaceChildren();view.scrollTop=0;
        const dock = {readState:()=>saved.get(id),saveReadState:data=>saved.set(id,data)};
        reader = fileContent.documentReader({pane,view,tools,dock,icon:()=>document.createElement('span')});
    };
    const verify = (ok, message) => {if(!ok)throw Error(message)};
    const markdown = async id => {
        open(id);
        const text = new TextEncoder().encode([1,2,3,4,5,6].map(n =>
            '#'.repeat(n)+' Section '+n+' '+('X'.repeat(n===6?80:1))+'\n\n'+
            'Reading test paragraph.\n\n'.repeat(20)).join('\n'));
        await fileContent.render({reader,file:{}}, 'md', text.buffer, text.length,
            {view,tools,hint:document.createElement('span'),isCurrent:()=>true});
    };
    try {
        await markdown('a/results.md');
        q('.mt-outline-toggle').click();
        const jumps = pane.querySelectorAll('.mt-outline-jump');
        verify(jumps.length===6&&!q('select.md-outline'),'missing H1–H6 or duplicate dropdown');
        verify(jumps[5].scrollWidth<=jumps[5].clientWidth+1,'long heading overflow');
        jumps[4].click();reader.capture();
        verify(saved.get('a/results.md').index===4&&view.scrollTop>100,'heading jump failed');
        view.scrollTop=0;reader.capture();
        verify(jumps[0].hasAttribute('aria-current'),'scroll tracking failed');
        jumps[3].click();
        q('.mt-outline-fold').click();
        verify(!jumps[3].offsetHeight,'folding the root did not hide its descendants');
        const top=view.scrollTop;
        await markdown('b/results.md');
        verify(q('.mt-outline').hidden&&view.scrollTop===0,'same-name state leaked');
        await markdown('a/results.md');
        verify(!q('.mt-outline').hidden&&
            q('.mt-outline-fold').getAttribute('aria-expanded')==='false'&&
            Math.abs(view.scrollTop-top)<3,'reading state was lost');
        verify(!JSON.stringify(saved.get('a/results.md')).includes('Section'),'saved a heading');
        pane.style.width='380px';
        verify(getComputedStyle(q('.mt-outline')).position==='absolute','narrow panel not floating');
        q('.mt-outline-jump').click();
        verify(q('.mt-outline').hidden,'floating outline left open after jump');
        open('book.pdf');
        let page=1;
        reader.pdf({numPages:10,getOutline:()=>[{title:'Results',dest:'result',items:[
            {title:'Data',dest:[4]}, {title:'External',url:'https://example.invalid/'}]}],
            getDestination:()=>[{num:3}],getPageIndex:()=>2},n=>{page=n;reader.turn(n)},1);
        q('.mt-outline-toggle').click();
        await new Promise(resolve=>requestAnimationFrame(resolve));
        verify(q('.mt-outline-jump').textContent==='Results'&&
            pane.querySelectorAll('.mt-outline-jump')[2].disabled,'bad PDF bookmark handling');
        q('.mt-outline-jump').click();
        verify(page===3,'named bookmark did not resolve');
        open('pages.pdf');
        let calls=0;
        reader.pdf({numPages:1000,getOutline:()=>null,getPage:async()=>{
            calls++;
            return {getViewport:()=>({width:60,height:70}),render:()=>({promise:Promise.resolve(),
                cancel(){}}),cleanup(){}};
        }},n=>reader.turn(n),1);
        verify(!calls,'created thumbnails with the panel closed');
        q('.mt-outline-toggle').click();
        await new Promise(resolve=>requestAnimationFrame(resolve));
        verify(calls>0&&calls<10&&q('.mt-outline-page canvas'),'unbounded thumbnail rendering');
        reader.turn(700);
        verify(q('.mt-outline-page[aria-current]').textContent.includes('700'),'page did not follow');
        q('.mt-outline-close').click();
        verify(!q('.mt-outline-page'),'closed thumbnails retained');
    } finally {reader?.dispose();pane.remove()}
}""")
    print("PASS H1–H6 navigation, isolated reading state, PDF bookmarks and bounded thumbnails")


def check_ssh_preview(page, base):
    check_reader_navigation(page)
    check_preview_controls(page)
    pane = page.locator("#mtWorkspace .mt-file-pane:visible")
    expect(pane.locator("select.md-outline")).to_have_count(0)
    toggle = pane.locator(".mt-outline-toggle")
    if toggle.get_attribute("aria-expanded") != "true":
        toggle.click()
    expect(pane.locator(".mt-outline-jump[aria-current]")).to_have_text("Approval test")
    page.locator("#fileView").evaluate("el => el.scrollTop = 380")
    page.evaluate("window.savedPreview = document.querySelector('#mtWorkspace #fileView'); void 0")
    with page.expect_popup() as opened:
        page.locator("#mtWorkspace .mt-file-pane .mt-preview-pop").click()
    popup = opened.value
    expect(popup.locator(".mt-preview-child .mt-preview-dock")).to_be_visible()
    background = popup.locator("body.mt-shared-bg > #mtWorkspaceForest")
    expect(background).to_be_visible()
    expect(background).to_have_css("pointer-events", "none")
    popup.wait_for_function("""() => {
        const canvas = document.getElementById('mtWorkspaceForest');
        return canvas.width > 300 && canvas.getContext('2d').getImageData(1, 1, 1, 1).data[3] === 255;
    }""")
    assert popup.url == base + "/preview-window.html"
    assert popup.evaluate("""() => !window.mossTerminalKey &&
        document.querySelector('[data-mt-field="fileView"]') === opener.savedPreview""")
    assert popup.evaluate("""() => {
        const r = document.querySelector('.mt-file-pane').getBoundingClientRect();
        return !r.left && !r.top && Math.abs(r.width - innerWidth) <= 1 &&
            Math.abs(r.height - innerHeight) <= 1;
    }"""), "Preview retained workspace pane offsets or dimensions"
    check_preview_controls(popup)
    expect(popup.locator(".mt-outline-jump[aria-current]")).to_have_text("Approval test")
    assert popup.locator("[data-mt-field=fileView]").evaluate("el => el.scrollTop > 200")
    popup.locator(".mt-outline-jump").click()
    assert popup.locator("[data-mt-field=fileView]").evaluate("el => el.scrollTop < 100")
    popup.get_by_role("button", name="源码", exact=True).click()
    expect(popup.locator("pre.remote-text")).to_contain_text("# Approval test")
    expect(popup.locator(".mt-outline")).to_be_hidden()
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
