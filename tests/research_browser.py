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


def check_research(page, folder):
    errors = []
    literature = folder / "文献"
    page.on("pageerror", lambda error: errors.append(str(error)))
    expect(page.locator("#deskName")).to_have_text("另一个课题")
    expect(page.locator("#chat")).to_be_visible()
    page.locator("#tabs").get_by_role("button", name="概况", exact=True).click()
    page.get_by_label("研究方向", exact=True).fill("地钱 Marchantia meristem development")
    page.get_by_label("已有方案与规划").fill("比较分化过程中细胞类型之间的 marker 表达")
    page.get_by_label("已有数据", exact=True).fill("单细胞转录组，另有独立 bulk 重复")
    page.get_by_role("button", name="保存课题概况").click()
    expect(page.locator("#briefStatus")).to_have_text("已保存")
    assert "地钱 Marchantia" in (folder / "memory/课题概况.md").read_text("utf-8")
    page.get_by_role("button", name="知识库", exact=True).click()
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
    page.locator("#tabs").get_by_role("button", name="探索", exact=True).click()
    page.get_by_label("Atlas of Marchantia").first.check()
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
    page.get_by_role("button", name="整理验证问题").click()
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
    page.locator("#ideaResults").get_by_role("button", name="保存到此课题").click()
    expect(page.locator("#savedIdeas")).to_contain_text("复核细胞群标记")
    assert "复核细胞群标记" in (folder / "memory/研究方向.md").read_text("utf-8")
    page.reload()
    page.locator("#savedProjects").get_by_role("button", name="另一个课题", exact=True).click()
    expect(page.locator("#chat")).to_be_visible()
    page.locator("#tabs").get_by_role("button", name="概况", exact=True).click()
    expect(page.locator("#direction")).to_have_value("地钱 Marchantia meristem development")
    page.locator("#tabs").get_by_role("button", name="探索", exact=True).click()
    expect(page.locator("#savedIdeas")).to_contain_text("复核细胞群标记")
    assert not errors, errors
