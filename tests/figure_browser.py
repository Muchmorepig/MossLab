"""A real xterm, PDF.js, SSH file watcher, and actual PTY (mock CLI only)."""
import re
import shlex
from pathlib import Path
import struct
from urllib.parse import urlsplit

from playwright.sync_api import expect


def two_pages(color):
    # A fixed-size single-color panel makes stale pixels easy to detect.
    stream = color + b" rg 0 0 600 850 re f"
    page = b"<</Type/Page/Parent 2 0 R/MediaBox[0 0 600 850]/Resources<<>>/Contents 5 0 R>>"
    objects = [b"<</Type/Catalog/Pages 2 0 R>>", b"<</Type/Pages/Kids[3 0 R 4 0 R]/Count 2>>",
               page, page, b"<</Length " + str(len(stream)).encode() + b">>\nstream\n" + stream + b"\nendstream"]
    data = bytearray(b"%PDF-1.4\n")
    offsets = []
    for i, obj in enumerate(objects, 1):
        offsets.append(len(data))
        data.extend(f"{i} 0 obj\n".encode() + obj + b"\nendobj\n")
    start = len(data)
    data.extend(b"xref\n0 6\n0000000000 65535 f \n")
    for offset in offsets:
        data.extend(f"{offset:010} 00000 n \n".encode())
    data.extend(f"trailer<</Size 6/Root 1 0 R>>\nstartxref\n{start}\n%%EOF".encode())
    return bytes(data)


def tiny_tiff():
    # Little-endian, uncompressed 8-bit grayscale, four pixels.
    entries = [(256, 4, 2), (257, 4, 2), (258, 3, 8), (259, 3, 1), (262, 3, 1),
               (273, 4, 134), (277, 3, 1), (278, 4, 2), (279, 4, 4), (284, 3, 1)]
    header = struct.pack("<2sHIH", b"II", 42, 8, len(entries))
    tags = b"".join(struct.pack("<HHII", tag, kind, 1, value) for tag, kind, value in entries)
    return header + tags + bytes(4) + bytes([0, 100, 180, 255])


def choose_layout(page, selector, layout):
    with page.expect_response(lambda r: r.request.method == "POST" and
                              r.url.endswith("/api/research/terminal-settings")) as saved:
        page.locator(selector).select_option(layout)
    assert saved.value.ok
    assert saved.value.request.post_data_json["figure_layout"] == layout
    assert saved.value.json()["figure_layout"] == layout


def check_figure(page, visible, project):
    path = project / "review.pdf"
    path.write_bytes(two_pages(b"1 0 0"))
    output = project / ".figure-input"
    panel = page.locator("#figurePanel")
    terminal = page.locator("#termPanes .term-stage")
    divider = page.locator("#figureDivider")
    layout = page.locator("#figureLayout")
    full_width = terminal.bounding_box()["width"]
    view = page.locator("#figureView")
    canvas = page.locator("#figureStage canvas")
    target = visible.locator(".xterm-rows > div").filter(has_text="review.pdf").last
    expect(target).to_be_visible()
    box = target.bounding_box()
    page.mouse.move(box["x"] + 20, box["y"] + box["height"]/2)
    page.wait_for_function("""() => document.querySelector('.term-surface:not([hidden]) .xterm-cursor-pointer')""", timeout=6000)
    page.mouse.click(box["x"] + 20, box["y"] + box["height"]/2)
    expect(panel).to_be_hidden()
    page.keyboard.down("Control")
    page.mouse.click(box["x"] + 20, box["y"] + box["height"]/2)
    page.keyboard.up("Control")
    expect(panel).to_be_visible()
    expect(canvas).to_be_visible(timeout=15000)
    expect(page.locator("#figurePath")).to_have_value("review.pdf")
    # The initial layout shares height, preserving the terminal's full width.
    expect(layout).to_have_value("top")
    expect(divider).to_have_attribute("aria-orientation", "horizontal")
    top, bottom = panel.bounding_box(), terminal.bounding_box()
    assert top["y"] + top["height"] <= bottom["y"] + 1
    assert abs(top["width"] - full_width) <= 1 and abs(bottom["width"] - full_width) <= 1
    divider.press("ArrowDown")
    assert panel.bounding_box()["height"] > top["height"]
    assert terminal.bounding_box()["height"] < bottom["height"]
    divider.press("ArrowUp")
    page.locator("#figureNext").click()
    expect(page.locator("#figurePage")).to_have_value("2")
    page.locator("#figurePlus").click()
    expect(page.locator("#figureFit")).to_have_text("125%")
    view.evaluate("v=>v.scrollTo(15,70)")
    pixel = "c=>Array.from(c.getContext('2d').getImageData(1,1,1,1).data)"
    assert canvas.evaluate(pixel) == [255, 0, 0, 255]
    path.write_bytes(two_pages(b"0 0 1"))
    expect(page.locator("#figureHint")).to_contain_text("已更新", timeout=20000)
    assert canvas.evaluate(pixel) == [0, 0, 255, 255]
    expect(page.locator("#figurePage")).to_have_value("2")
    expect(page.locator("#figureFit")).to_have_text("125%")
    assert view.evaluate("v=>v.scrollTop") == 70

    choose_layout(page, "#figureLayout", "side")
    expect(layout).to_be_enabled()
    expect(divider).to_have_attribute("aria-orientation", "vertical")
    left, right = terminal.bounding_box(), panel.bounding_box()
    assert left["x"] + left["width"] <= right["x"] + 1
    assert abs(left["height"] - right["height"]) <= 1
    expect(page.locator("#figurePage")).to_have_value("2")
    expect(page.locator("#figureFit")).to_have_text("125%")

    with page.expect_popup() as opened:
        choose_layout(page, "#figureLayout", "window")
    popup = opened.value
    preview = popup.locator("#figurePanel")
    expect(preview).to_be_visible(timeout=15000)
    location, origin = urlsplit(popup.url), urlsplit(page.url)
    assert (location.scheme, location.netloc, location.path) == (origin.scheme, origin.netloc, "/figure-window.html")
    assert not location.query and "terminal=" not in location.fragment
    expect(panel).to_be_hidden()
    expect(divider).to_be_hidden()
    assert abs(terminal.bounding_box()["width"] - full_width) <= 1
    expect(popup.locator("#figurePath")).to_have_value("review.pdf")
    popup.locator("#figureSearch").click()
    expect(page.locator("#fileSearchDialog")).to_be_visible()
    page.locator("#fileSearchClose").click()
    popup.bring_to_front()
    expect(popup.locator("#figurePage")).to_have_value("2")
    expect(popup.locator("#figureFit")).to_have_text("125%")
    detached = popup.locator("#figureStage canvas")
    expect(detached).to_be_visible(timeout=15000)
    assert detached.evaluate(pixel) == [0, 0, 255, 255]
    # One detached reader handles project-relative links, tables and images.
    # No second popup and no external request on document load.
    guide = project / "图表 结果" / "guide.md"
    guide.write_text("# 目录\n\n[跳转](#分析方法) · [网页](https://example.org/paper)\n\n"
                     "[越界](../../notes.md)\n\n" + "前言\n\n"*45 +
                     "## 分析方法\n\n[原文](../notes.md#L3) · [表格](../实验.xlsx) · [插图](../review.pdf)\n\n"
                     "![预览图](../preview.png)\n\n", encoding="utf-8")
    field = popup.locator("#figurePath")
    field.fill("[指南](图表%20结果/guide.md)")
    field.press("Enter")
    doc = popup.locator("#reviewDocument")
    expect(doc.locator("h1")).to_have_text("目录", timeout=15000)
    expect(popup.locator("#figureSelect")).to_be_hidden()
    expect(popup.locator("#figureFollowLabel")).to_be_hidden()
    expect(doc.get_by_role("link", name="网页")).to_have_attribute("href", "https://example.org/paper")
    expect(doc.get_by_role("link", name="越界")).to_have_count(0)
    expect(doc.get_by_role("link", name="预览图")).to_be_visible()
    expect(doc.locator("img,script")).to_have_count(0)
    expect(popup.locator("#reviewTools .md-outline option")).to_have_count(3)
    doc.get_by_role("link", name="跳转").click()
    expect(doc.locator("h2")).to_be_in_viewport()
    assert doc.evaluate("v=>v.scrollTop") > 0
    doc.get_by_role("link", name="原文").click()
    expect(field).to_have_value("notes.md#L3")
    expect(doc.locator("mark")).to_have_text("**预览**", timeout=15000)
    tabs = popup.locator("#reviewTabs")
    tabs.get_by_role("button", name="guide.md", exact=True).click()
    expect(doc.locator("h2")).to_be_in_viewport(timeout=15000)
    doc.get_by_role("link", name="表格").click()
    expect(doc).to_contain_text("Tak-1", timeout=15000)
    popup.locator("#reviewTools select").select_option(label="汇总")
    expect(doc).to_contain_text("合计")
    tabs.get_by_role("button", name="guide.md", exact=True).click()
    doc.get_by_role("link", name="插图").click(timeout=15000)
    expect(detached).to_be_visible(timeout=15000)
    expect(doc).to_be_hidden()
    expect(popup.locator("#figurePage")).to_have_value("2")
    expect(popup.locator("#figureFit")).to_have_text("125%")
    expect(page.locator("#fileQuickPreview")).to_be_hidden()
    assert detached.evaluate(pixel) == [0, 0, 255, 255]
    print("PASS Markdown heading, external link isolation, source lines, XLSX and PDF tab restoration")
    # Apply themes to a live PTY and an existing detached reader. Recolour
    # only the chrome, keeping the same PDF canvas, scale and source pixels.
    detached.evaluate("canvas => window.themeCanvas = canvas")
    page.bring_to_front()
    page.locator("#deskSettings").click()
    page.locator("[data-pref=appearance]").click()
    theme = page.locator("#appTheme")
    original_theme = theme.input_value()
    # Exercise the original six terminal palettes explicitly. The new pine
    # default on a warm forest workspace is an independent preference.
    tones = page.locator("#appSettings .pref-tones")
    tones.locator("[data-tone=theme]").click()
    for name, background in (("one-dark-pro", "rgb(40, 44, 52)"),
                             ("night-flat", "rgb(22, 25, 29)"),
                             ("clear-light", "rgb(248, 250, 253)"),
                             ("mist", "rgb(250, 251, 252)"),
                             ("dark", "rgb(16, 22, 24)"),
                             ("light", "rgb(32, 33, 31)")):
        theme.select_option(name)
        expect(popup.locator("html")).to_have_attribute("data-theme", name)
        expect(page.locator("#termLive")).to_have_css("background-color", background)
        expect(popup.locator("#termLive")).to_have_css("background-color", background)
        if name == "light":
            for surface in (page, popup):
                palette = surface.locator("html").evaluate("""root => {
                    const style = getComputedStyle(root);
                    return ['fg','cursor','selection','min-contrast','ansi','bright']
                        .map(key => style.getPropertyValue('--term-' + key).trim());
                }""")
                assert palette[:4] == ["#ebe8dc", "#c3e1bd", "#4a5c53", "4.5"], palette
                assert all(len(colors.split()) == 8 for colors in palette[4:])
                assert palette[4].split()[3:5] == ["#e9c384", "#96c2e9"]
        expect(popup.locator("#figurePage")).to_have_value("2")
        expect(popup.locator("#figureFit")).to_have_text("125%")
        assert detached.evaluate("c => c === window.themeCanvas")
        assert detached.evaluate(pixel) == [0, 0, 255, 255]
    for tone, background in (("pine", "rgb(16, 35, 31)"), ("light", "rgb(250, 250, 246)"),
                             ("theme", "rgb(32, 33, 31)")):
        tones.locator(f"[data-tone={tone}]").click()
        for surface in (page, popup):
            expect(surface.locator("html")).to_have_attribute("data-moss-terminal-tone", tone)
            expect(surface.locator("#termLive")).to_have_css("background-color", background)
        expect(popup.locator("#figurePage")).to_have_value("2")
        expect(popup.locator("#figureFit")).to_have_text("125%")
        assert detached.evaluate("c => c === window.themeCanvas")
        assert detached.evaluate(pixel) == [0, 0, 255, 255]
    theme.select_option(original_theme)
    expect(theme).to_be_enabled()
    page.locator("#closeSettings").click()
    popup.bring_to_front()
    print("PASS six original palettes, independent pine and warm white terminal, detached theme sync and PDF pixels")
    # Downloads stay with the main page, which owns the SSH file capability.
    with page.expect_download() as result:
        popup.locator("#figureDownload").click()
    assert result.value.path().read_bytes() == path.read_bytes()
    if page.locator("#fileTransfer").is_visible():
        page.locator("#fileTransfer button").click()

    popup.bring_to_front()
    popup.locator("#figureSelect").click()
    expect(popup.locator(".figure-crop-layer")).to_be_visible()
    box = popup.locator("#figureView").bounding_box()
    popup.mouse.move(box["x"]+38, box["y"]+40)
    popup.mouse.down()
    popup.mouse.move(box["x"]+160, box["y"]+110, steps=4)
    popup.mouse.up()
    # A prior clipboard paste leaves a hidden success message in the DOM.
    # Enter is deliberately ignored until the new crop upload completes.
    notice = page.locator("#termImageStatus")
    previous = notice.text_content()
    popup.locator("#figureInsert").click()
    page.bring_to_front()
    expect(notice).not_to_have_text(previous, timeout=10000)
    expect(notice).to_be_visible()
    expect(notice).to_contain_text("已保存到", timeout=10000)
    expect(notice).not_to_have_class("failed")
    expect(visible.locator("textarea")).to_be_focused()
    assert not output.exists()
    page.keyboard.press("Enter")
    expect(visible.locator(".xterm-rows")).to_contain_text("region-received")
    pasted = output.read_text()
    match = re.search(r"\x1b\[200~([^\x1b\r\n]+)\x1b\[201~", pasted)
    assert match, pasted
    name, = shlex.split(match[1])
    attachment = Path(name)
    assert attachment.parent == project / ".mosslab/images"
    assert attachment.read_bytes().startswith(b"\x89PNG")
    assert 'review.pdf' in pasted and "第 2 页" in pasted and "距左" in pasted, repr(pasted)
    popup.close()
    expect(page.locator("#termFigure")).to_have_attribute("aria-expanded", "false")
    page.locator("#deskSettings").click()
    page.locator("[data-pref=ssh]").click()
    preference = page.locator("#pref-ssh #termFigureLayout")
    expect(preference).to_have_value("window")
    choose_layout(page, "#termFigureLayout", "top")
    expect(preference).to_be_enabled()
    page.locator("#closeSettings").click()
    page.locator("#termFigure").click()
    expect(panel).to_be_visible()
    expect(layout).to_have_value("top")
    expect(divider).to_have_attribute("aria-orientation", "horizontal")
    page.locator("#figureFollow").uncheck()
    field = page.locator("#figurePath")
    page.locator("#figureSearch").click()
    page.locator("#fileSearchDialog [data-file-scope=ssh]").click()
    page.locator("#fileSearchInput").fill("review.pdf")
    page.locator("#fileSearchResults [data-source=ssh]").filter(has_text="review.pdf").first.click(timeout=20000)
    expect(field).to_have_value("review.pdf")
    expect(page.locator("#fileQuickPreview")).to_be_hidden()
    expect(canvas).to_be_visible(timeout=15000)
    expect(page.locator("#figureRefresh")).to_be_enabled(timeout=15000)
    field.fill("../outside.pdf")
    field.press("Enter")
    expect(field).to_have_value("review.pdf")
    expect(page.locator("#figureHint")).to_have_class("failed")
    (project / "样本 1.svg").write_text(
        '<svg xmlns="http://www.w3.org/2000/svg" width="70" height="50">'
        '<rect width="70" height="50" fill="red"/></svg>', encoding="utf-8")
    field.fill("样本 1.svg")
    field.press("Enter")
    expect(page.locator("#figureStage img")).to_be_visible(timeout=15000)
    (project / "one.tif").write_bytes(tiny_tiff())
    field.fill("one.tif")
    field.press("Enter")
    expect(page.locator("#figureHint")).to_contain_text("TIFF 首页", timeout=15000)
    assert canvas.evaluate("c=>[c.width,c.height]") == [2, 2]
    page.locator("#figureFollow").check()
    page.locator("#figureClose").click()
    expect(panel).to_be_hidden()
    print("PASS top/side/window layouts, persisted settings, SSH refresh, popup download and crop, explicit Enter")
