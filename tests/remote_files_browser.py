"""File rendering, downloads and negative tests over a disposable local SSH connection."""
import base64
import io
import json
import os
import zipfile
from urllib.parse import urlsplit

from playwright.sync_api import expect
from native_smoke import request, PNG
from research_browser import tiny_pdf

CSV = "样本 计数.csv"
NESTED_DIR = "图表 结果"
NESTED_FILE = "样本 记录.md"
VISIBLE_SHEETS = ["样本", "汇总"] + [f"数据{i}" for i in range(3, 25)]


def workbook():
    buf = io.BytesIO()
    # Hidden entries before and among the visible sheets offset the physical indices.
    names = ["隐藏", "样本", "内部", *VISIBLE_SHEETS[1:]]
    hidden = {"隐藏": "hidden", "内部": "veryHidden"}
    rows = {
        "样本": '<row r="1"><c r="A1" t="s"><v>0</v></c></row><row r="2"><c r="A2" t="s"><v>1</v></c></row>',
        "汇总": '<row r="1"><c r="A1" t="inlineStr"><is><t>合计</t></is></c></row>'
                '<row r="2"><c r="A2"><f>2+3</f><v>5</v></c><c r="C2" t="b"><v>1</v></c></row>',
        # Reuse a shared string to exhaust the per-sheet preview budget before row 1000.
        "数据3": ''.join(f'<row r="{r}"><c r="A{r}" t="s"><v>2</v></c></row>' for r in range(1, 801)),
        "数据4": "",
    }
    with zipfile.ZipFile(buf, "w", zipfile.ZIP_DEFLATED) as z:
        ns = "http://schemas.openxmlformats.org/spreadsheetml/2006/main"
        rel = "http://schemas.openxmlformats.org/officeDocument/2006/relationships"
        sheets = ''.join(f'<sheet name="{name}" sheetId="{i}" r:id="rId{i}" state="{hidden.get(name, "visible")}"/>'
                         for i, name in enumerate(names, 1))
        z.writestr("xl/workbook.xml", f'<workbook xmlns="{ns}" xmlns:r="{rel}"><sheets>{sheets}</sheets></workbook>')
        z.writestr("xl/_rels/workbook.xml.rels",
                   '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">'
                   + ''.join(f'<Relationship Id="rId{i}" Type="{rel}/worksheet" Target="worksheets/sheet{i}.xml"/>'
                             for i in range(1, len(names)+1)) + '</Relationships>')
        z.writestr("xl/sharedStrings.xml", f'<sst xmlns="{ns}"><si><t>编号</t></si><si><t>Tak-1</t></si>'
                   f'<si><t>{"x"*8192}</t></si></sst>')
        for i, name in enumerate(names, 1):
            data = rows.get(name, f'<row r="1"><c r="A1" t="inlineStr"><is><t>结果-{name}</t></is></c></row>')
            z.writestr(f'xl/worksheets/sheet{i}.xml', f'<worksheet xmlns="{ns}"><sheetData>{data}</sheetData></worksheet>')
    return buf.getvalue()


def fixtures(folder):
    (folder/NESTED_DIR).mkdir()
    (folder/NESTED_DIR/NESTED_FILE).write_text("# 样本记录\n\n" + "正文段落\n\n"*100 +
                                              "[原图](../preview.png)\n", encoding="utf-8")
    (folder/"links.md").write_text("# 预览入口\n\n[预览图](preview.png) [缺失图](missing.png)\n\n"
                                   "[样本](图表%20结果/样本%20记录.md#L145-L147)\n\n"
                                   "[越界](../preview.png) [隐藏](.env.md)", encoding="utf-8")
    (folder/CSV).write_text('编号,组织,备注\r\n0001,叶状体,"a,b"\r\n0002,孢子,"跨行\n描述"\r\n' +
                            ''.join(f'{i:04d},Tak-2,测试行{i}\r\n' for i in range(3,1100)), encoding='utf-8-sig')
    (folder/"notes.md").write_text('# 课题记录\n\n**预览**\n\n<script>window.ran=true</script>\n\n'
                                  '![image](https://example.org/blocked)\n\n|编号|样本|\n|---|---|\n|01|Tak-1|', encoding="utf-8")
    (folder/"plot.pdf").write_bytes(tiny_pdf())
    (folder/"实验.xlsx").write_bytes(workbook())
    (folder/"preview.png").write_bytes(PNG)
    (folder/"bad.xlsx").write_bytes(b"broken")
    (folder/"raw.bin").write_bytes(bytes(range(256))*12288)
    (folder/"large.log").write_bytes(b'a\n'*650000)
    (folder/"link.csv").symlink_to(folder/CSV)
    (folder/"outside").symlink_to(folder.parent)
    os.mkfifo(folder/"pipe.txt")
    with (folder/"large.pdf").open("wb") as f:
        f.truncate(65*1024*1024)


def check_file_toolbar(page, *, nas):
    toolbar = page.locator("#server .files-head")
    expect(toolbar.get_by_text("项目文件树", exact=True)).to_be_hidden()
    expect(page.locator("#fileHelp")).to_be_hidden()
    expect(toolbar.locator("#fileSource button")).to_have_text(["SSH", "NAS"])
    expect(toolbar.locator("#useNas")).to_have_attribute("aria-pressed", str(nas).lower())
    expect(toolbar.locator("#useServer")).to_have_attribute("aria-pressed", str(not nas).lower())
    actions = ["refreshTree", "linkNas", "unlinkNas"] if nas else ["refreshTree", "linkDirectory"]
    for action in actions:
        assert toolbar.locator("#"+action).get_attribute("title"), action
    original = page.viewport_size
    try:
        for width in (320, 540, 760, 947, 1280):
            page.set_viewport_size(dict(width=width, height=720))
            toolbar.scroll_into_view_if_needed()
            report = toolbar.evaluate("""(bar,actions) => {
                const buttons = ['useServer','useNas','treeLocation',...actions].map(id=>bar.querySelector('#'+id));
                const row = bar.getBoundingClientRect();
                const center = row.top + row.height/2;
                const tree = document.getElementById('tree');
                return {
                    fits: row.left>=0 && row.right<=innerWidth+1 && bar.scrollWidth<=bar.clientWidth+1,
                    singleScroll: [document.scrollingElement,bar.closest('#desk'),bar.closest('main'),
                        bar.closest('#server'),bar.closest('#projectFiles')].every(el=>el.scrollHeight<=el.clientHeight+1)
                        && getComputedStyle(tree).overflowY==='auto' && tree.scrollWidth<=tree.clientWidth+1,
                    sameRow: buttons.every(b=>{
                        const box = b.getBoundingClientRect();
                        return box.width>0 && box.top<center && box.bottom>center &&
                            b.contains(document.elementFromPoint(box.left+box.width/2,center));
                    })
                };
            }""", actions)
            assert all(report.values()), (nas, width, report)
            details = page.locator("#tree > details > summary .tree-meta")
            if width == 320:
                expect(details).to_be_hidden()
            if width == 1280:
                expect(details).to_be_visible()
                filename = "项目.md" if nas else "raw.bin"
                row = page.locator("#tree .remote-row").filter(has=page.get_by_role("button",name=filename,exact=True))
                expect(row.locator("time[datetime]")).to_be_visible()
                if not nas:
                    expect(row.locator(".tree-bytes")).to_have_text("3.0 MiB")
                shots = os.getenv("MOSSLAB_OVERVIEW_SCREENSHOTS")
                if shots and not nas and os.getenv("GITHUB_EVENT_NAME") == "pull_request":
                    page.screenshot(path=os.path.join(shots, "mosslab-files.png"),
                                    mask=[page.locator(".xterm-rows")])
                path = row.locator(".remote-path")
                path.focus()
                expect(path).to_have_css("opacity","1")
    finally:
        page.set_viewport_size(original)


def check_preview_tree(page, view):
    sidebar=page.locator("#projectFiles")
    toggle=page.locator("#fileTreeToggle")
    original=page.viewport_size
    try:
        page.set_viewport_size(dict(width=1280, height=720))
        expect(sidebar).to_be_visible()
        width=view.bounding_box()["width"]
        toggle.click()
        expect(toggle).to_have_attribute("aria-expanded","false")
        expect(sidebar).to_be_hidden()
        assert view.bounding_box()["width"] > width + 160
        expect(view).to_have_js_property("scrollTop",360)
        page.keyboard.press("Alt+4")
        expect(page.locator("#memoryText")).to_be_visible()
        page.keyboard.press("Alt+6")
        expect(view).to_be_visible()
        expect(sidebar).to_be_hidden()
        for w in (947,540,320):
            page.set_viewport_size(dict(width=w, height=650))
            toggle.click()
            expect(page.locator("#fileTreeDismiss")).to_be_visible()
            expect(sidebar).to_be_visible()
            expect(sidebar.locator(".remote-open[aria-current]")).to_have_text(NESTED_FILE)
            assert sidebar.evaluate("b=>b.scrollWidth<=b.clientWidth && b.getBoundingClientRect().right<=innerWidth")
            page.keyboard.press("Escape")
            expect(sidebar).to_be_hidden()
            expect(toggle).to_be_focused()
            expect(view).to_be_visible()
        page.set_viewport_size(dict(width=1280, height=720))
        expect(sidebar).to_be_hidden()
        page.keyboard.press("Control+b")
        expect(sidebar).to_be_visible()
        expect(toggle).to_have_attribute("aria-expanded","true")
    finally:
        page.set_viewport_size(original)


def check_terminal_preview(page):
    quick = page.locator("#fileQuickPreview")
    view = quick.locator("#fileView")
    mark = view.locator("pre mark")
    origin = page.locator("#treeLocation")

    def open_at(relative, line=None, end=None):
        # The terminal is always bound to SSH, independent of the tree's active source.
        page.evaluate("""([path,line,end]) => remoteFiles.openTerminal(
            {...currentProject(),nas:'other'},path,line,end,document.getElementById('treeLocation'))""",
                      [relative, line, end])
        expect(quick).to_be_visible()
        expect(quick.locator("#filePathText")).to_have_text("服务器 · " + relative)

    page.evaluate("""() => remoteFiles.openTerminal(
        {...currentProject(),host:'stale-host'},'notes.md',1,null,document.body)""")
    expect(quick).to_be_hidden()
    open_at(f"{NESTED_DIR}/{NESTED_FILE}", 145, 147)
    expect(quick.locator("#fileHint")).to_contain_text("第 145–147 行")
    assert mark.text_content() == "正文段落\n\n正文段落"
    expect(mark).to_be_in_viewport()
    quick.get_by_role("button",name="阅读",exact=True).click()
    expect(view.locator("h1")).to_have_text("样本记录")
    link = view.get_by_role("link", name="原图")
    link.click()
    expect(view.locator("img")).to_have_attribute("alt", "preview.png")
    expect(quick.locator("#filePathText")).to_have_text("服务器 · preview.png")
    quick.get_by_role("button", name="返回", exact=True).click()
    expect(link).to_be_in_viewport()
    quick.get_by_role("button",name="源码",exact=True).click()
    expect(mark).to_be_in_viewport()
    page.keyboard.press("Escape")
    expect(origin).to_be_focused()
    open_at("notes.md", 5)
    expect(mark).to_have_text("<script>window.ran=true</script>")
    assert not page.evaluate("!!window.ran")
    page.keyboard.press("Escape")
    open_at("notes.md")
    expect(view.locator("h1")).to_have_text("课题记录")
    page.keyboard.press("Escape")
    open_at(CSV, 4)
    expect(mark).to_have_text('描述"')
    page.keyboard.press("Escape")
    open_at("large.log", 10001)
    expect(quick.locator("#fileHint")).to_contain_text("超出预览范围")
    expect(mark).to_have_count(0)
    page.keyboard.press("Escape")


def check_files(page, url, folder):
    errors = []
    page.on("pageerror",lambda e: errors.append(str(e)))
    tree = page.locator("#tree")
    view = page.locator("#fileView")
    modal = page.locator("#remotePreview")

    def show(name):
        tree.get_by_role("button",name=name,exact=True).click()
        expect(modal).to_be_visible()
        expect(view).not_to_have_attribute("aria-busy","true",timeout=20000)

    def close():
        page.keyboard.press("Escape")
        expect(modal).to_be_hidden()

    def download(locator, filename):
        with page.expect_download(timeout=18000) as received:
            locator.click()
        item = received.value
        assert item.suggested_filename == filename, item.suggested_filename
        assert item.path().read_bytes()==(folder/filename).read_bytes()
        # A new transfer always requires a new authenticated request.
        assert request(url.split("/#")[0], urlsplit(item.url).path)[0]==400

    dialog = page.locator("#pathDialog")
    transfers = []

    def record_transfer(req):
        if req.url.endswith(("/api/remote/preview", "/api/remote/prepare")):
            transfers.append(urlsplit(req.url).path)

    def check_paths(button, relative):
        button.click()
        expect(dialog).to_be_visible()
        for kind, label, expected in [("Absolute", "绝对路径", str(folder/relative)),
                                      ("Relative", "相对路径", relative)]:
            expect(dialog.locator("#path"+kind)).to_have_text(expected)
            dialog.locator("#copy"+kind).click()
            expect(dialog.locator("#pathStatus")).to_have_text("已复制"+label)
            assert page.evaluate("navigator.clipboard.readText()") == expected
        page.keyboard.press("Escape")
        expect(dialog).to_be_hidden()

    def path_button(name):
        return tree.get_by_role("button", name="查看路径 "+name, exact=True)

    page.context.grant_permissions(["clipboard-read", "clipboard-write"], origin=url.split("/#")[0])
    page.on("request", record_transfer)
    try:
        check_file_toolbar(page, nas=False)
        check_paths(path_button(folder.name), ".")
        expect(tree.locator(":scope > details")).to_have_js_property("open", True)
        directory = tree.locator("summary", has_text=NESTED_DIR)
        check_paths(path_button(NESTED_DIR), NESTED_DIR)
        expect(directory.locator("..")).to_have_js_property("open", False)
        directory.click()
        location = page.locator("#treeLocation")
        expect(location).to_contain_text(str(folder/NESTED_DIR))
        check_paths(location, NESTED_DIR)
        relative = f"{NESTED_DIR}/{NESTED_FILE}"
        check_paths(path_button(NESTED_FILE), relative)
        expect(modal).to_be_hidden()
        assert not transfers, transfers

        show(NESTED_FILE)
        expect(view.locator("h1")).to_have_text("样本记录")
        path = modal.locator("#filePath")
        expect(path).to_contain_text(relative)
        expect(path).to_have_attribute("title", str(folder/relative))
        view.evaluate("v => v.scrollTop = 360")
        check_preview_tree(page,view)
        check_paths(path, relative)
        expect(modal).to_be_visible()
        expect(view).to_have_js_property("scrollTop", 360)
        assert transfers == ["/api/remote/preview"], transfers
        close()
        directory.click()
        expect(location).not_to_contain_text(NESTED_DIR)
        check_paths(location, ".")
    finally:
        page.remove_listener("request", record_transfer)
        page.context.clear_permissions()
    print("PASS root, directory, file and preview paths, exact clipboard text and preserved reading position")
    check_terminal_preview(page)
    print("PASS SSH terminal source line ranges, Markdown mode switching, focus and truncation")

    show("links.md")
    back = modal.get_by_role("button", name="返回", exact=True)
    expect(view.get_by_role("link")).to_have_text(["预览图", "缺失图", "样本"])
    view.get_by_role("link", name="预览图").click()
    expect(view.locator("img")).to_have_attribute("alt", "preview.png")
    expect(modal.locator("#filePath")).to_have_attribute("title", str(folder/"preview.png"))
    back.click()
    view.get_by_role("link", name="缺失图").click()
    expect(view).to_contain_text("无法预览")
    modal.get_by_role("button", name="重新读取").click()
    expect(view).to_contain_text("无法预览")
    back.click()
    view.get_by_role("link", name="样本").press("Enter")
    expect(view.locator("pre mark")).to_have_text("正文段落\n\n正文段落")
    modal.get_by_role("button", name="阅读", exact=True).click()
    view.get_by_role("link", name="原图").click()
    expect(view.locator("img")).to_have_attribute("alt", "preview.png")
    back.click()
    expect(view.get_by_role("link", name="原图")).to_be_in_viewport()
    back.click()
    expect(view.locator("h1")).to_have_text("预览入口")
    expect(back).to_have_count(0)
    close()
    print("PASS Markdown file links, nested navigation, failed reads, source ranges and safe paths")

    show(CSV)
    expect(view.get_by_text("0001",exact=True)).to_be_visible()
    expect(view.get_by_text("a,b",exact=True)).to_be_visible()
    expect(view.get_by_text("跨行 描述",exact=True)).to_be_visible()
    expect(page.locator("#fileHint")).to_contain_text("截取")
    modal.get_by_role("button", name="下一页").click()
    expect(view.get_by_text("0051",exact=True)).to_be_visible()
    modal.get_by_role("searchbox").fill("测试行777")
    expect(view.get_by_text("0777",exact=True)).to_be_visible()
    page.locator("#fileTreeToggle").click()
    expect(modal.get_by_role("searchbox")).to_have_value("测试行777")
    expect(view.get_by_text("0777",exact=True)).to_be_visible()
    download(page.locator("#fileDownload"),CSV)
    close()
    show("实验.xlsx")
    expect(page.locator("#projectFiles")).to_be_hidden()
    page.locator("#fileTreeToggle").click()
    expect(view).to_contain_text("Tak-1")
    sheets = modal.get_by_role("combobox")
    expect(sheets.locator("option")).to_have_text(VISIBLE_SHEETS)
    modal.get_by_role("searchbox").fill("Tak-1")
    # Switch while the SSH source is unavailable. Every sheet must use the original snapshot.
    moved = (folder/"实验.xlsx").rename(folder/"移动.xlsx")
    try:
        sheets.select_option(label="汇总")
        expect(view).to_contain_text("合计")
        expect(view.locator("tbody td")).to_have_text(["5","","true"])
        expect(modal.get_by_role("searchbox")).to_have_value("")
        for name in ["数据21", "数据24"]:
            sheets.select_option(label=name)
            expect(view).to_contain_text("结果-"+name)
        sheets.select_option(label="样本")
        expect(view).to_contain_text("Tak-1")
        with page.expect_response("**/api/remote/sheet") as released:
            close()
        assert released.value.ok and released.value.request.post_data_json["close"] is True
    finally:
        moved.rename(folder/"实验.xlsx")
    show("notes.md")
    expect(view.locator("h1")).to_have_text("课题记录")
    expect(view.locator("table")).to_contain_text("Tak-1")
    assert view.locator("script,img,iframe,a").count()==0 and not page.evaluate("!!window.ran")
    modal.get_by_text("源码",exact=True).click()
    expect(view.locator("pre")).to_contain_text("# 课题记录")
    close()
    show("plot.pdf")
    canvas=view.locator("canvas")
    expect(canvas).to_be_visible(timeout=15000)
    old = canvas.bounding_box()["width"]
    modal.get_by_role("button",name="放大").click()
    expect(modal.locator("#fileTools")).to_contain_text("125%")
    page.wait_for_function("w => document.querySelector('#fileView canvas').clientWidth>w+20",arg=old,timeout=7000)
    close()
    show("preview.png")
    expect(view.locator("img")).to_have_attribute("alt","preview.png")
    close()
    for name,expected in [("large.pdf","大小限制"),("bad.xlsx","工作簿"),("raw.bin","不支持预览")]:
        show(name)
        expect(view).to_contain_text(expected)
        close()
    show("large.log")
    expect(page.locator("#fileHint")).to_contain_text("开头")
    close()
    download(tree.get_by_role("button",name="下载 raw.bin",exact=True),"raw.bin")
    expect(tree.get_by_role("button",name="下载 link.csv",exact=True)).to_have_count(0)
    assert not errors,errors
    print("PASS PDF zoom, CSV quotes/paging/search, multi-sheet XLSX, inert Markdown, image, limits and byte-exact downloads")


def check_access(url, folder):
    base=url.split("/#")[0]
    key=urlsplit(url).fragment.removeprefix("terminal=")
    headers={"Origin":base,"X-MossLab-SSH":key}
    project=json.loads(request(base,"/api/workspace")[1])["projects"][0]
    def query(*parts):
        return dict(project=project["id"],host=project["host"],root=project["root"],
                    parts=[base64.b64encode(name.encode()).decode() for name in parts])
    for stale in [{"root": str(folder.parent)}, {"host": "old-lab"}]:
        status, body = request(base, "/api/tree", {**query(), **stale}, headers)
        assert status == 400 and "服务器目录已更改" in body.decode()
    target="/api/remote/prepare"
    assert request(base,target,query(CSV),{"Origin":base})[0]==403
    assert request(base,target,query(CSV),{**headers,"Origin":"https://example.org"})[0]==403
    assert request(base,target,{**query(CSV),"root":str(folder.parent)},headers)[0]==400
    for parts in [("..","file"),("a/b",),(".env",),("link.csv",),("outside","file"),("pipe.txt",),("empty",)]:
        assert request(base,target,query(*parts),headers)[0]==400,parts
    source = query("实验.xlsx")
    status, body = request(base, "/api/remote/preview", source, headers)
    assert status == 200, body
    book = json.loads(body)
    assert book["names"] == VISIBLE_SHEETS and "sheets" not in book and "rows" not in book
    target = "/api/remote/sheet"
    sheet = dict(source, snapshot=book["snapshot"], index=20)
    assert request(base, target, sheet, {"Origin": base})[0] == 403
    for invalid in [{"index": -1}, {"index": 1.5}, {"index": len(VISIBLE_SHEETS)}, query(CSV)]:
        assert request(base, target, {**sheet, **invalid}, headers)[0] == 400, invalid
    status, body = request(base, target, dict(sheet, index=2), headers)
    assert status == 200 and json.loads(body)["truncated"] is True
    status, body = request(base, target, dict(sheet, index=3), headers)
    assert status == 200 and json.loads(body)["rows"] == []
    status, body = request(base, target, sheet, headers)
    assert status == 200 and json.loads(body)["rows"] == [["结果-数据21"]]
    status, _ = request(base, target, dict(snapshot=book["snapshot"], close=True), headers)
    assert 200 <= status < 300
    assert 400 <= request(base, target, sheet, headers)[0] < 500
    print("PASS XLSX metadata, indexed reads, source binding and snapshot release")
    print("PASS launch key, project binding, hidden path, symlink, FIFO and directory protections")
