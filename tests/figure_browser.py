"""A real xterm, PDF.js, SSH file watcher, and actual PTY (mock CLI only)."""
import re
import struct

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


def check_figure(page, visible, project):
    path = project / "review.pdf"
    path.write_bytes(two_pages(b"1 0 0"))
    output = project / ".figure-input"
    panel = page.locator("#figurePanel")
    view = page.locator("#figureView")
    canvas = page.locator("#figureStage canvas")
    target = visible.locator(".xterm-rows > div").filter(has_text="review.pdf").last
    expect(target).to_be_visible()
    box = target.bounding_box()
    page.mouse.move(box["x"] + 20, box["y"] + box["height"]/2)
    page.wait_for_function("""() => document.querySelector('.term-surface:not([hidden]) .xterm-cursor-pointer')""", timeout=6000)
    page.keyboard.down("Control")
    page.mouse.click(box["x"] + 20, box["y"] + box["height"]/2)
    page.keyboard.up("Control")
    expect(panel).to_be_visible()
    expect(canvas).to_be_visible(timeout=15000)
    expect(page.locator("#figurePath")).to_have_value("review.pdf")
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
    with page.expect_download() as result:
        page.locator("#figureDownload").click()
    assert result.value.path().read_bytes() == path.read_bytes()
    if page.locator("#fileTransfer").is_visible():
        page.locator("#fileTransfer button").click()

    page.locator("#figureSelect").click()
    expect(page.locator(".figure-crop-layer")).to_be_visible()
    box = view.bounding_box()
    page.mouse.move(box["x"]+38, box["y"]+40)
    page.mouse.down()
    page.mouse.move(box["x"]+160, box["y"]+110, steps=4)
    page.mouse.up()
    page.locator("#figureInsert").click()
    expect(page.locator("#termImageStatus")).to_contain_text("已保存到", timeout=10000)
    expect(visible.locator("textarea")).to_be_focused()
    assert not output.exists()
    page.keyboard.press("Enter")
    expect(visible.locator(".xterm-rows")).to_contain_text("region-received")
    pasted = output.read_text()
    match = re.search(r"\x1b\[200~(\.mosslab/images/[0-9a-f-]+\.png)\x1b\[201~", pasted)
    assert match and (project / match[1]).read_bytes().startswith(b"\x89PNG")
    assert 'review.pdf' in pasted and "第 2 页" in pasted and "距左" in pasted, repr(pasted)
    page.locator("#figureFollow").uncheck()
    field = page.locator("#figurePath")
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
    print("PASS Ctrl+click, SSH auto-refresh on page 2, zoom, scroll, download, crop and explicit Enter")
