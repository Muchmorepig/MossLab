"""Check the normal project workflow; isolate external search and inference with response fixtures."""
import io
import json
import zipfile
from playwright.sync_api import expect


def tiny_pdf():
    # A single page with an extractable text layer and a conventional xref table.
    stream = b"BT /F1 14 Tf 45 700 Td (Marchantia meristem marker expression.) Tj ET"
    objects = [b"<</Type/Catalog/Pages 2 0 R>>", b"<</Type/Pages/Kids[3 0 R]/Count 1>>",
        b"<</Type/Page/Parent 2 0 R/MediaBox[0 0 600 800]/Resources<</Font<</F1 4 0 R>>>>/Contents 5 0 R>>",
        b"<</Type/Font/Subtype/Type1/BaseFont/Helvetica>>",
        b"<</Length "+str(len(stream)).encode()+b">>\nstream\n"+stream+b"\nendstream"]
    out = bytearray(b"%PDF-1.4\n")
    offsets = [0]
    for i, obj in enumerate(objects, 1):
        offsets.append(len(out))
        out.extend(f"{i} 0 obj\n".encode()+obj+b"\nendobj\n")
    start = len(out)
    out.extend(f"xref\n0 {len(offsets)}\n0000000000 65535 f \n".encode())
    for n in offsets[1:]:
        out.extend(f"{n:010} 00000 n \n".encode())
    out.extend(f"trailer<</Size 6/Root 1 0 R>>\nstartxref\n{start}\n%%EOF".encode())
    return bytes(out)


def check_layout(page, selector):
    panel = page.locator(selector)
    expect(panel).to_be_visible()
    original = page.viewport_size
    try:
        for width, theme in [(1280, "light"), (760, "dark"), (320, "light")]:
            page.set_viewport_size({"width": width, "height": 640})
            page.emulate_media(color_scheme=theme)
            if page.locator("#deskSettings").is_visible():
                expect(page.locator("html")).to_have_attribute("data-theme", theme)
            assert panel.evaluate("""el => {
                const box = el.getBoundingClientRect();
                return box.left >= -1 && box.right <= innerWidth + 1 &&
                    el.scrollWidth <= el.clientWidth + 1;
            }"""), (selector, width, theme)
    finally:
        page.set_viewport_size(original)
        page.emulate_media(color_scheme=None)


def check_memory(page, folder):
    page.locator('#tabs [data-panel="overview"]').click()
    page.locator("#projectMemoryTab").click()
    editor = page.locator("#memoryText")
    text = "样品 A\n\n<b>原始记录</b>\n\n[链接](/) ![图](/mosslab-logo.webp)"
    editor.fill(text)
    editor.select_text()
    page.locator('#memoryHeadings button[data-heading="术语约定"]').click()
    draft = editor.input_value()
    assert draft.startswith("## 术语约定") and text in draft
    expect(page.locator("#memoryCount")).to_have_text(f"{len(draft)} / 24,000")
    expect(page.locator("#memoryStatus")).to_have_text("尚未保存")
    check_layout(page, "#memory")
    page.locator("#memoryRead").click()
    expect(page.locator("#memoryPreview h2")).to_have_text("术语约定")
    expect(page.locator("#memoryPreview :is(b, a, img)")).to_have_count(0)
    page.locator("#memoryEdit").click()
    page.locator('#tabs [data-panel="research"]').click()
    expect(page.locator("#library")).to_be_visible()
    page.keyboard.press("Alt+4")
    expect(editor).to_have_value(draft)
    path = folder / "memory/MEMORY.md"
    assert not path.read_bytes()
    editor.press("Control+s")
    expect(page.locator("#memoryStatus")).to_have_text("已保存")
    assert path.read_text("utf-8") == draft.strip()


def check_evidence(page):
    expect(page.locator("#libraryCount")).to_have_text("已选 0 / 8")
    page.locator("#docList input").first.check()
    expect(page.locator("#libraryCount")).to_have_text("已选 1 / 8")
    page.locator("#libraryIdeas").click()
    expect(page.locator("#exploreIdeas")).to_be_visible()
    expect(page.locator("#evidenceCount")).to_have_text("已选 1 / 8")
    page.locator("#exploreSearchTab").click()
    expect(page.locator("#expandQuery")).to_be_visible()
    refs = page.locator("#evidenceList input[type=checkbox]")
    expect(refs).to_have_count(4)
    page.locator("#clearEvidence").click()
    expect(page.locator("#evidenceCount")).to_have_text("已选 0 / 8")
    query = page.locator("#evidenceFilter")
    query.fill("marker")
    expect(refs).to_have_count(1)
    refs.first.check()
    query.fill("no matching reference")
    expect(refs).to_have_count(0)
    expect(page.locator("#evidenceCount")).to_have_text("已选 1 / 8")
    query.fill("")
    expect(page.locator("#evidenceList input:checked")).to_have_count(1)
    page.locator("#defaultEvidence").click()
    expect(page.locator("#evidenceList input:checked")).to_have_count(3)
    expect(page.locator("#evidenceCount")).to_have_text("已选 3 / 8")
    page.locator("#exploreLibraryTab").click()
    page.locator("#kbQuery").fill("")
    expect(page.locator("#docList input:checked")).to_have_count(3)
    check_layout(page, "#research")
    page.locator("#libraryDiscover").click()
    check_layout(page, "#explore")


def check_project_overview(page):
    expect(page.locator("#projectSummary")).to_be_visible()
    expect(page.locator("#tabs [aria-current=page]")).to_have_attribute("data-panel", "overview")
    expect(page.locator("#chat")).to_be_hidden()
    expect(page.locator("#editProjectBrief")).to_be_enabled()


def check_notes(page, folder):
    memory_path = folder / "memory/MEMORY.md"
    original = memory_path.read_bytes()
    page.locator("#savedIdeas").get_by_role("button", name="送至课题待确认").click()
    page.locator("#savedIdeas").get_by_role("button", name="查看建议").click()
    expect(page.locator("#suggestionList")).to_contain_text("复核细胞群标记")
    page.locator("#suggestionList").get_by_role("button", name="核对更新").click()
    expect(page.locator("#reviewTarget")).to_have_value("hypothesis")
    expect(page.locator('#reviewTarget option[value="conclusion"]')).to_have_count(0)
    expect(page.locator("#reviewProvenance")).to_contain_text("Atlas of Marchantia")
    page.locator("#cancelReview").click()
    assert memory_path.read_bytes() == original
    page.locator('#tabs [data-panel="research"]').click()
    page.locator("#exploreLibraryTab").click()
    page.locator("#libraryClear").click()
    record = page.locator("#docList .record", has_text="中文 marker.pdf")
    record.locator("input").check()
    page.locator("#libraryNote").click()
    expect(page.locator("#noteRefs")).to_contain_text("中文 marker.pdf")
    title = page.locator("#researchNoteTitle")
    body = page.locator("#researchNoteBody")
    title.fill("分生组织观察")
    body.fill("摘录待核实 <b>原文</b>")
    page.locator("#clearEvidence").click()
    page.locator("#exploreLibraryTab").click()
    record.get_by_role("button", name="阅读已存文本").click()
    page.locator("#readBody").select_text()
    page.get_by_role("button", name="摘录到笔记").click()
    expect(page.locator("#researchNoteForm")).to_be_visible()
    assert "摘录待核实" in body.input_value() and "Marchantia meristem" in body.input_value()
    expect(page.locator("#noteRefCount")).to_have_text("1 / 8")
    check_layout(page, "#research")
    body.press("Control+s")
    notes = page.locator("#researchNotes")
    expect(notes).to_contain_text("摘录待核实 <b>原文</b>")
    expect(notes.locator("b")).to_have_count(0)
    notes.get_by_role("button", name="编辑").click()
    body.fill("与原文核对样本条件")
    notes.get_by_role("button", name="送至课题待确认").click()
    expect(notes).to_contain_text("请先保存或取消这份笔记的修改")
    page.locator("#saveResearchNote").click()
    expect(notes).to_contain_text("与原文核对样本条件")
    expect(page.locator("#noteCount")).to_have_text("1")
    notes.get_by_role("button", name="送至课题待确认").click()
    notes.get_by_role("button", name="查看建议").click()
    expect(page.locator("#suggestionList")).to_contain_text("与原文核对样本条件")
    page.locator("#suggestionList article", has_text="与原文核对样本条件").get_by_role("button", name="核对更新").click()
    expect(page.locator("#reviewTarget")).to_have_value("note")
    expect(page.locator('#reviewTarget option[value="conclusion"]')).to_have_count(0)
    expect(page.locator("#reviewProvenance")).to_contain_text("中文 marker.pdf")
    page.locator("#cancelReview").click()
    assert memory_path.read_bytes() == original


def check_research(page, folder):
    errors = []
    literature = folder / "文献"
    page.on("pageerror", lambda error: errors.append(str(error)))
    expect(page.locator("#deskName")).to_have_text("另一个课题")
    check_project_overview(page)
    page.locator("#editProjectBrief").click()
    page.get_by_label("研究方向", exact=True).fill("地钱 Marchantia meristem development")
    expand = page.locator('#briefForm [data-expand="plan"]')
    expand.click()
    expect(expand).to_have_attribute("aria-pressed", "true")
    plan = page.get_by_label("已有方案与规划", exact=True)
    expect(plan).to_be_focused()
    plan.fill("比较分化过程中细胞类型之间的 marker 表达")
    plan.press("Escape")
    expect(expand).to_have_attribute("aria-pressed", "false")
    expect(plan).to_have_value("比较分化过程中细胞类型之间的 marker 表达")
    page.get_by_label("已有数据", exact=True).fill("单细胞转录组，另有独立 bulk 重复")
    check_layout(page, "#overview")
    expect(page.get_by_role("button", name="保存课题概况")).to_be_enabled()
    page.locator("#datasets").press("Control+s")
    expect(page.locator("#briefStatus")).to_have_text("已保存")
    assert "地钱 Marchantia" in (folder / "memory/课题概况.md").read_text("utf-8")
    check_memory(page, folder)
    page.keyboard.press("Alt+5")
    page.locator("#exploreLibrary").click()
    expect(page.locator("#library")).to_be_visible()
    word = io.BytesIO()
    with zipfile.ZipFile(word, "w", zipfile.ZIP_DEFLATED) as z:
        z.writestr("word/document.xml", '<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body><w:p><w:r><w:t>RNA 样本记录</w:t></w:r></w:p></w:body></w:document>')
    pdf = dict(name="中文 marker.pdf",mimeType="application/pdf",buffer=tiny_pdf())
    page.locator("#localDocs").set_input_files([pdf,dict(name="实验记录.docx",mimeType="application/octet-stream",buffer=word.getvalue())])
    expect(page.locator("#docList .record")).to_have_count(2, timeout=25000)
    originals = {p.suffix:p.read_bytes() for p in (literature / "原件").iterdir()}
    assert originals == {".pdf":pdf["buffer"], ".docx":word.getvalue()}
    assert len(list((literature / "本地").glob("*.md"))) == 2
    page.locator("#kbQuery").fill("meristem")
    expect(page.locator("#docList .record")).to_have_count(1)
    page.get_by_role("button", name="阅读已存文本").click()
    expect(page.locator("#readBody")).to_contain_text("〔第 1 页〕")
    page.locator("#reader .closeDialog").click()
    abstract = "The expression of meristem markers varied among tissues."
    hit = dict(title="Atlas of Marchantia",abstractText=abstract,doi="10.1234/test",source="MED",id="1",isOpenAccess="Y",pmcid="PMC123")
    def europe_pmc(route):
        if route.request.url.endswith("/fullTextXML"):
            route.fulfill(content_type="application/xml", body="<article><body><sec><p>Open access tissue observations.</p></sec></body></article>")
        else:
            route.fulfill(json={"hitCount":1,"resultList":{"result":[hit]}})
    page.route("https://www.ebi.ac.uk/**",europe_pmc)
    page.get_by_role("button", name="导入在线文献").click()
    page.locator("#onlineQuery").fill("doi:10.1234/test")
    page.get_by_role("button", name="查找文献").click()
    page.get_by_role("button", name="导入摘要").click()
    expect(page.get_by_role("button", name="已加入知识库")).to_be_visible()
    page.get_by_role("button", name="导入开放正文").click()
    expect(page.locator("#onlineResults button",has_text="已加入知识库")).to_have_count(2)
    online = [p.read_text("utf-8") for p in (literature / "在线").glob("*.md")]
    assert len(online) == 2 and all("https://doi.org/10.1234/test" in text for text in online)
    assert any(abstract in text for text in online)
    assert any("Open access tissue observations." in text for text in online)
    page.locator("#onlineDialog .closeDialog").click()
    check_evidence(page)
    page.locator("#evidenceList").get_by_label("Atlas of Marchantia").first.check()
    page.get_by_role("button", name="从课题与文献提取词项").click()
    expect(page.locator("#expandQuery")).not_to_have_value("")
    assert "marchantia" in page.locator("#expandQuery").input_value().lower()
    hit.update(title="Atlas of Marchantia II", doi="10.1234/related")
    page.get_by_role("button", name="检索背景文献").click()
    expanded = page.locator("#expandResults")
    expect(expanded).to_contain_text("Atlas of Marchantia II")
    assert not list((literature / "扩展").glob("*.md"))
    expanded.get_by_role("button", name="导入摘要").click()
    expect(expanded.get_by_role("button", name="已加入知识库")).to_be_visible()
    expect(page.locator("#evidenceList")).to_contain_text("Atlas of Marchantia II")
    paper, = (literature / "扩展").glob("*.md")
    text = paper.read_text("utf-8")
    assert "10.1234/related" in text and abstract in text
    page.locator("#exploreIdeasTab").click()
    expect(page.locator("#expandQuery")).to_be_hidden()
    page.get_by_role("button", name="整理验证问题").click()
    expect(page.locator("#ideaResults blockquote").first).to_be_visible()
    check_layout(page, "#explore")
    page.locator("#exploreIdeasTab").press("ArrowLeft")
    expect(page.locator("#exploreSearchTab")).to_be_focused()
    expect(page.locator("#expandQuery")).to_be_visible()
    expect(expanded).to_contain_text("Atlas of Marchantia II")
    page.locator("#exploreIdeasTab").click()
    expect(page.locator("#ideaResults blockquote").first).to_be_visible()
    page.route("http://127.0.0.1:11434/api/tags",lambda route:route.fulfill(json={"models":[{"name":"test-model"}]}))
    def chat(route):
        payload = json.loads(route.request.post_data_json["messages"][1]["content"])
        ref = payload["literature"][0]
        idea = dict(question="复核细胞群标记",reason="结合文献和已登记分组",test="使用独立样本",counter="效应反向",
                    sources=[dict(id=ref["id"],quote=ref["excerpts"][0]["text"])])
        bad = dict(idea, sources=[dict(id=ref["id"],quote="this sentence is not in the document")])
        route.fulfill(json={"message":{"content":json.dumps({"ideas":[idea,bad]})}})
    page.route("http://127.0.0.1:11434/api/chat", chat)
    page.get_by_role("button", name="连接 Ollama").click()
    page.get_by_role("button", name="推演研究假设").click()
    expect(page.locator("#ideaResults .idea")).to_have_count(1)
    page.locator("#ideaResults").get_by_role("button",name="查看",exact=False).first.click()
    expect(page.locator("#readBody mark")).to_be_visible()
    page.locator("#reader .closeDialog").click()
    page.locator("#ideaResults").get_by_role("button", name="保存至研究笔记").click()
    expect(page.locator("#savedCount")).to_have_text("1")
    page.locator("#exploreSavedTab").click()
    expect(page.locator("#savedIdeas")).to_be_visible()
    expect(page.locator("#savedIdeas")).to_contain_text("复核细胞群标记")
    assert "复核细胞群标记" in (folder / "memory/研究方向.md").read_text("utf-8")
    check_notes(page, folder)
    page.reload()
    page.locator("#savedProjects").get_by_role("button", name="另一个课题", exact=True).click()
    check_project_overview(page)
    expect(page.locator("#currentDirection")).to_have_text("地钱 Marchantia meristem development")
    page.locator("#tabs").get_by_role("button", name="研究", exact=True).click()
    expect(page.locator("#library")).to_be_visible()
    page.locator("#exploreSavedTab").click()
    expect(page.locator("#savedIdeas")).to_contain_text("复核细胞群标记")
    notes = page.locator("#researchNotes")
    expect(notes).to_contain_text("与原文核对样本条件")
    expect(notes).to_contain_text("中文 marker.pdf")
    page.once("dialog", lambda dialog: dialog.accept())
    notes.get_by_role("button", name="删除").click()
    expect(page.locator("#noteCount")).to_have_text("0")
    expect(page.locator("#savedCount")).to_have_text("1")
    # The same reader also opens from the dynamic homepage.
    page.locator("#tabs [data-panel=overview]").click()
    page.locator("#recentPapers button").first.click()
    page.locator("#readBody").select_text()
    page.get_by_role("button", name="摘录到笔记").click()
    expect(page.locator("#researchNoteForm")).to_be_visible()
    expect(page.locator("#noteRefs")).to_contain_text("Atlas of Marchantia II")
    page.once("dialog", lambda dialog: dialog.dismiss())
    page.locator("#backHome").click()
    expect(page.locator("#researchNoteForm")).to_be_visible()
    page.once("dialog", lambda dialog: dialog.accept())
    page.locator("#cancelResearchNote").click()
    expect(page.locator("#researchNoteForm")).to_be_hidden()
    assert not errors, errors
    print("PASS project memory, research tabs, library selection, saved ideas, notes and review handoff")
