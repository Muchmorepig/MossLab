"""Project navigation and NAS source switching on Chrome and native WebView2."""
from playwright.sync_api import expect

from remote_files_browser import workbook, tiny_pdf


def check_navigation(page):
    original = page.viewport_size
    title = page.locator('#deskName')
    previous = title.inner_text()
    title.evaluate("n => n.textContent = '地钱发育与环境响应 · Mpoly '.repeat(18)")
    try:
        for width in (1150, 990, 961, 947, 881, 880, 760, 736, 720, 680, 679, 565, 540, 539, 375, 320):
            page.set_viewport_size(dict(width=width, height=720))
            report = page.locator('.desk-top').evaluate("""top => {
                const tabs = [...top.querySelectorAll('#tabs button:not([hidden])')];
                const boxes = tabs.map(b=>b.getBoundingClientRect());
                const heading = top.querySelector('#deskName');
                return [tabs.length, new Set(boxes.map(box=>box.top)).size,
                        top.scrollWidth <= innerWidth,
                        tabs.every(b=>b.scrollWidth <= b.clientWidth+1),
                        boxes.every((b,i)=>!i || b.top!==boxes[i-1].top || b.left>=boxes[i-1].right-0.1),
                        heading.scrollWidth>heading.clientWidth && heading.clientWidth>80,
                        top.querySelectorAll('[aria-current=page]').length];
            }""")
            assert report == [8, 1 if width>=540 else 2, True, True, True, True, 1], (width,report)
    finally:
        title.evaluate("(n,name)=>n.textContent=name",previous)
        page.set_viewport_size(original)
    print("PASS project header with long names and eight tabs at 320–1150 px")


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
    expect(page.locator('#treeLocation')).to_contain_text(str(root))
    expect(tree.get_by_text('@eaDir',exact=True)).to_have_count(0)
    expect(tree.get_by_text('.env',exact=True)).to_have_count(0)

    def preview(name, selector, text):
        tree.get_by_role('button',name=name,exact=True).click()
        expect(view.locator(selector).first).to_be_visible(timeout=15000)
        if text:
            expect(view).to_contain_text(text)
        if name.endswith('.md') and not desktop_dialog:
            check_compact_preview(page)
        page.locator('#fileClose').click()

    preview('项目.md','h1','课题进度')
    preview('工作簿.xlsx','table','Tak-1')
    preview('报告.pdf','canvas',None)
    tree.locator('summary',has_text=directory.name).click()
    preview(data.name,'table','合格')
    expect(page.locator('#treeLocation')).to_contain_text(str(directory))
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
        expect(page.locator('#treeLocation')).to_contain_text('NAS · test-lab')
        preview(data.name,'table','合格')
    page.once('dialog',lambda dialog:dialog.accept())
    page.locator('#unlinkNas').click()
    expect(page.locator('#linkNas')).to_have_text('连接 NAS')
    assert data.read_bytes() == '样品,质控\nTak-2,合格\n'.encode()
    page.locator('#useServer').click()
    expect(tree.locator('summary',has_text='SQANTI3')).to_be_visible(timeout=15000)
    print("PASS NAS share, four previews, download, failed replacement, unlink and independent SSH tree",flush=True)
