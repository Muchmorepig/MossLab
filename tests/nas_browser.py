"""Project navigation and NAS source switching on Chrome and native WebView2."""
from playwright.sync_api import expect

from remote_files_browser import check_file_toolbar, workbook, tiny_pdf


WORKSPACE_TABS = (
    ("overview", "课题", 1), ("chat", "对话", 2), ("research", "研究", 3),
    ("server", "文件", 6), ("templates", "成果", 8), ("terminal", "终端", 7),
)


def check_navigation(page, has_settings, *, has_terminal=True):
    # The plain HTTP compatibility page intentionally has no settings capability.
    shortcuts = page.locator("#deskShortcuts")
    expect(shortcuts).to_be_visible()
    expect(shortcuts).to_have_accessible_name("查看快捷键")
    expect(shortcuts.locator("svg")).to_be_visible()
    assert not shortcuts.inner_text().strip()
    settings = page.locator("#deskSettings")
    if has_settings:
        expect(settings).to_be_visible()
    else:
        expect(settings).to_be_hidden()
    original = page.viewport_size
    tabs = page.locator("#tabs button[data-panel]")
    expect(tabs).to_have_count(len(WORKSPACE_TABS))
    expect(page.locator("#backHome")).to_have_accessible_name("返回开始页")
    expect(page.locator("#storageButton")).to_have_accessible_name("课题文件夹")
    assert not page.locator("#storageButton").inner_text().strip()
    for index, (panel, label, digit) in enumerate(WORKSPACE_TABS):
        tab = tabs.nth(index)
        expect(tab).to_have_attribute("data-panel", panel)
        if panel == "terminal" and not has_terminal:
            expect(tab).to_be_hidden()
            continue
        expect(tab).to_have_accessible_name(label)
        expect(tab).to_have_attribute("aria-keyshortcuts", f"Alt+{digit}")
        expect(tab.locator(".nav-symbol")).to_have_attribute("data-key", str(digit))
        expect(tab.locator(".nav-symbol svg")).to_be_visible()
        assert tab.get_attribute("title").startswith(f"{label} · Alt+{digit}")
        if panel in ("server", "templates", "terminal"):
            expect(tab.locator(".nav-label")).to_be_hidden()
        else:
            expect(tab.locator(".nav-label")).to_be_visible()
    title = page.locator('#deskName')
    previous = title.inner_text()
    title.evaluate("n => n.textContent = '地钱发育与环境响应 · Mpoly '.repeat(18)")
    try:
        for width in (1390, 1150, 990, 961, 947, 881, 880, 760, 736, 720, 680, 679, 565, 540, 539, 480, 375, 320):
            page.set_viewport_size(dict(width=width, height=720))
            report = page.locator('.desk-top').evaluate("""(top,hasSettings) => {
                const tabs = [...top.querySelectorAll('#tabs button[data-panel]:not([hidden])')];
                const fixed = ['#backHome','#storageButton','#deskShortcuts',
                               ...(hasSettings?['#deskFileSearch','#deskSettings']:[])]
                    .map(selector => top.querySelector(selector));
                const center = top.querySelector('#backHome').getBoundingClientRect();
                const y = center.top+center.height/2;
                const onRow = b => {
                    const box = b.getBoundingClientRect();
                    return box.width>0 && box.top<y && box.bottom>y;
                };
                const reachable = b => {
                    const box = b.getBoundingClientRect();
                    return b.contains(document.elementFromPoint(box.left+box.width/2, y));
                };
                const heading = top.querySelector('#deskName');
                return {
                    singleRow: [...fixed,...tabs].every(onRow),
                    withinWindow: top.scrollWidth<=innerWidth+1,
                    buttonsFit: tabs.every(b=>b.scrollWidth<=b.clientWidth+1),
                    labelCount: top.querySelectorAll('.nav-label').length === 6 &&
                        tabs.filter(b=>b.querySelector('.nav-label').offsetWidth>0).length === (innerWidth<767 ? 0 : 3),
                    accessible: fixed.every(reachable) && tabs.every(reachable),
                    longName: innerWidth<947 || (onRow(heading) && heading.scrollWidth>heading.clientWidth),
                    oneCurrent: top.querySelectorAll('#tabs [aria-current=page]').length===1
                };
            }""", has_settings)
            assert all(report.values()), (width, report)
    finally:
        title.evaluate("(n,name)=>n.textContent=name",previous)
        page.set_viewport_size(original)
    print("PASS single-row header, long project names and accessible workspace tabs at 320–1390 px")


def check_compact_preview(page):
    original = page.viewport_size
    title = page.locator('#fileTitle')
    previous = title.inner_text()
    title.evaluate("n => n.textContent = 'Results_academic_humanizer_'.repeat(10) + '.md'")
    try:
        for width in (540, 640, 641, 760, 947):
            page.set_viewport_size(dict(width=width, height=640))
            assert page.locator('#remotePreview').evaluate("""pane => {
                const row = ['.file-identity','#fileTools','#fileDownload','#fileClose']
                    .map(s => pane.querySelector(s).getBoundingClientRect());
                const center = row[0].top + row[0].height/2;
                return pane.scrollWidth <= pane.clientWidth && row[0].width >= 120 &&
                    row.every((b,i) => b.top < center && center < b.bottom &&
                        (!i || row[i-1].right <= b.left) && b.right <= innerWidth);
            }"""), width
    finally:
        title.evaluate("(n,name)=>n.textContent=name",previous)
        page.set_viewport_size(original)


def check_nas(page, tmp, desktop_dialog=None):
    root = tmp / '共享 资料'
    directory = root / '测序 统计'
    directory.mkdir(parents=True)
    (root/'.env').touch()
    (root/'@eaDir').mkdir()
    data = directory / '数据.csv'
    data.write_bytes('样品,质控\nTak-2,合格\n'.encode())
    (root/'项目.md').write_text('# 课题进度\n\n阶段一',encoding='utf-8')
    (root/'工作簿.xlsx').write_bytes(workbook())
    (root/'报告.pdf').write_bytes(tiny_pdf())
    tree = page.locator('#tree')
    view = page.locator('#fileView')
    page.locator('#useNas').click()
    page.locator('#linkNas').click()
    expect(page.locator('#nasMode')).to_have_value('share')
    if desktop_dialog:
        page.locator('#chooseNas').click(no_wait_after=True)
        desktop_dialog('选择 NAS 共享目录')
        expect(page.locator('#chooseNas')).to_be_enabled()
    page.locator('#nasRoot').fill(str(root))
    page.locator('#nasBind').click()
    expect(page.locator('#nasDialog')).to_be_hidden(timeout=15000)
    location = page.locator('#treeLocation')
    expect(location).to_contain_text(str(root))
    if not desktop_dialog:
        check_file_toolbar(page, nas=True)
    location.click()
    expect(page.locator('#pathAbsolute')).to_have_text(str(root))
    expect(page.locator('#pathRelative')).to_have_text('.')
    page.locator('#pathClose').click()
    expect(tree.get_by_text('@eaDir',exact=True)).to_have_count(0)
    expect(tree.get_by_text('.env',exact=True)).to_have_count(0)

    def preview(name, selector, text):
        tree.get_by_role('button',name=name,exact=True).click()
        expect(view.locator(selector).first).to_be_visible(timeout=15000)
        if text:
            expect(view).to_contain_text(text)
        if name.endswith('.xlsx'):
            page.locator('#remotePreview').get_by_role('combobox').select_option(label='数据24')
            expect(view).to_contain_text('结果-数据24')
        if name.endswith('.md') and not desktop_dialog:
            check_compact_preview(page)
        page.locator('#fileClose').click()

    preview('项目.md','h1','课题进度')
    preview('工作簿.xlsx','table','Tak-1')
    preview('报告.pdf','canvas',None)
    tree.locator('summary',has_text=directory.name).click()
    preview(data.name,'table','合格')
    expect(location).to_contain_text(str(directory))
    location.click()
    expect(page.locator('#pathAbsolute')).to_have_text(str(directory))
    expect(page.locator('#pathRelative')).to_have_text(directory.name)
    page.locator('#pathClose').click()
    button = tree.get_by_role('button',name='下载 数据.csv',exact=True)
    if desktop_dialog:
        button.click(no_wait_after=True)
        desktop_dialog('下载服务器文件')
        expect(page.locator('#fileTransfer')).to_contain_text('已取消下载',timeout=15000)
    else:
        with page.expect_download() as result:
            button.click()
        assert result.value.path().read_bytes()==data.read_bytes()
    # A failed replacement must preserve the verified, readable binding.
    page.locator('#linkNas').click()
    page.locator('#nasRoot').fill(str(root/'not-found'))
    page.locator('#nasBind').click()
    expect(page.locator('#nasStatus.error')).to_be_visible(timeout=15000)
    page.locator('#closeNas').click()
    page.locator('#refreshTree').click()
    expect(tree.get_by_role('button',name='项目.md',exact=True)).to_be_visible()
    page.locator('[data-panel=chat]').click()
    page.locator('[data-panel=server]').click()
    expect(page.locator('#useNas')).to_have_attribute('aria-pressed','true')
    page.locator('#linkNas').click()
    expect(page.locator('#nasRoot')).to_have_value(str(root))
    if desktop_dialog:
        page.locator('#closeNas').click()
    else:
        page.locator('#nasMode').select_option('ssh')
        expect(page.locator('#nasHost')).to_have_value('test-lab')
        expect(page.locator('#nasRoot')).to_be_empty()
        page.locator('#nasRoot').fill(str(directory))
        page.locator('#nasBind').click()
        expect(page.locator('#nasDialog')).to_be_hidden(timeout=15000)
        expect(location).to_contain_text('NAS · test-lab')
        preview(data.name,'table','合格')
    page.once('dialog',lambda dialog:dialog.accept())
    page.locator('#unlinkNas').click()
    expect(page.locator('#linkNas')).to_have_text('连接 NAS')
    expect(location).to_be_hidden()
    expect(page.locator('#pathDialog')).to_be_hidden()
    assert data.read_bytes() == '样品,质控\nTak-2,合格\n'.encode()
    page.locator('#useServer').click()
    expect(tree.locator('summary',has_text='SQANTI3')).to_be_visible(timeout=15000)
    print("PASS NAS share, four previews, download, failed replacement, unlink and independent SSH tree",flush=True)
