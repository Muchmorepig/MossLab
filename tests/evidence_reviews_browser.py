"""Review a simulated prediction without touching real projects or calling a model."""
import argparse
import json
import os
from pathlib import Path
import shutil
import tempfile

from playwright.sync_api import expect, sync_playwright

from storage_smoke import request, serve


def check_width(page):
    overflow = page.evaluate("""() => {
        const nodes = [document.documentElement, ...document.querySelectorAll(
            '#projectReview, #erWorkspace, #erMaterialForm, #erRead, #erMemoryDialog')];
        return nodes.flatMap(el => {
            const {left, right, width} = el.getBoundingClientRect();
            return width && (left < -1 || right > innerWidth + 1 || el.scrollWidth > el.clientWidth + 1)
                ? [[el.id || el.tagName, left, right, el.scrollWidth, el.clientWidth]] : [];
        });
    }""")
    assert not overflow, (page.viewport_size, overflow)


def run(folder, python):
    with serve(folder.resolve(), python) as (api, base), sync_playwright() as pw:
        project = "地钱发育 · 模拟课题"
        pid = api("projects", name=project)["id"]
        original = "已有记录，保留原文。"
        api("memory", pid, memory=original, revision=0)
        question = "雌雄地钱的 ABA 响应差异能跨遗传背景复现吗？"
        quote = "本文重新分析了同一批样本。"
        api("import", pid, title="响应差异 · 示例论文", source="本地示例", scope="示例",
            body="〔第 6 页〕\n" + quote, kind="local", fingerprint="review-paper")
        doc = api("index", pid)["documents"][0]["id"]

        def post(endpoint, action="save", **fields):
            status, raw = request(base, "/api/research/" + endpoint,
                                  dict(action=action, project=pid, **fields), {"Origin": base})
            assert status == 200, (status, raw[:240])
            return json.loads(raw)

        figure = dict(question=question, path="图表/响应图.pdf", location={"local": api("storage", pid)["folder"]})
        v1 = post("results", **figure, parameters="first")["records"][0]["id"]
        v2 = post("results", **figure, base=v1, parameters="second")["records"][0]["id"]
        hid = post("hypothesis-history", question=question, prediction="不同背景中的差异方向一致。",
                   base=0, token="first-prediction", results=[v1])["saved_id"]
        executable = shutil.which("google-chrome") or shutil.which("chromium")
        launch = {"executable_path": executable} if executable else {"channel": "msedge" if os.name == "nt" else "chrome"}
        browser = pw.chromium.launch(**launch, args=["--no-sandbox"])
        desktop = {"width": 1366, "height": 920}
        page = browser.new_page(viewport=desktop)
        page.set_default_timeout(8000)
        errors = []
        page.on("pageerror", lambda err: errors.append(str(err)))
        get = page.locator
        count, read = get("#erCount"), get("#erRead")

        def attach(kind, stance, interpretation, *, duplicate=False):
            get("#erAdd").click()
            get("#erKind").select_option(kind)
            if kind == "sample":
                get("#erLabel").fill("补充样本表 v1")
                get("#erLocator").fill("第 2 至 5 行")
                get("#erQuote").fill("材料 B · 阶段待核对")
            else:
                get("#erRef").select_option(str(v1 if kind == "result" else doc))
                if kind == "document":
                    get("#erLocator").fill("第 6 页")
                    get("#erQuote").fill(quote)
            get("#erSource").fill("另一遗传背景" if kind == "sample" else "Tak-1 与 Tak-2")
            if duplicate or kind == "document":
                expect(get("#erRelation")).to_have_value("independent")
                expect(get("#erBasis")).to_have_value("同一批材料的处理与对照")
            else:
                get("#erRelation").select_option("unknown" if kind == "sample" else "independent")
                get("#erBasis").fill("来源待核对" if kind == "sample" else "同一批材料的处理与对照")
            get("#erStance").select_option(stance)
            get("#erInterpretation").fill(interpretation)
            check_width(page)
            get("#erAttach").click()
            if duplicate:
                expect(get("#erMaterialError")).to_contain_text("已关联")
                get("#erCancelMaterial").click()
            expect(get("#erMaterialForm")).to_be_hidden()

        def submit(action, button):
            with page.expect_response(lambda r: r.url.endswith("/api/research/evidence-reviews")
                                      and r.request.post_data_json.get("action") == action) as event:
                get(button).click()
            assert event.value.ok, event.value.text()[:300]
            return event.value.json()

        page.goto(base)
        get("#savedProjects").get_by_role("button", name=project, exact=True).click()
        expect(get("#recentResults")).to_contain_text(question)
        get("#tabs [data-panel=research]").click()
        get("#exploreSavedTab").click()
        get("#hypothesisList .hyp-row").filter(has_text=question).click()
        get("#hypAssess").click()
        expect(get("#erWorkspace")).to_be_visible()
        expect(get("#erHyp")).to_have_value(f"{hid}:1")
        attach("result", "limit", "每种性别只有一种材料。")
        attach("result", "limit", "每种性别只有一种材料。", duplicate=True)
        expect(count).to_contain_text("1 条材料")
        attach("document", "support", "同一批样本换用另一种方法得到相同方向。")
        expect(count).to_contain_text("2 条材料")
        expect(count).to_contain_text("1 组独立数据")
        title = "现有观察仅限于两种材料"
        dissent = "两组材料的发育阶段尚未对齐。"
        get("#erTitle").fill(title)
        get("#erReason").fill("这两条材料来自同一批样本。")
        get("#erAuthor").fill("示例研究者")
        get("#erWorkspace [data-decision=dissent]").click()
        get("#erOpinion").fill(dissent)
        first = submit("save", "#erSave")["reviews"][0]
        expect(read).to_contain_text(dissent)
        expect(get("#erPreview")).to_be_hidden()
        assert first["evidence"][0]["ref"] == v1 and first["evidence"][1]["quote"] == quote
        assert api("storage", pid)["memory"] == original

        get("#erNew").click()
        expect(get("#erBefore")).to_contain_text(title)
        page.set_viewport_size({"width": 390, "height": 810})
        attach("sample", "unclear", "需先核对处理与对照的采样时间。")
        expect(count).to_contain_text("3 条材料")
        expect(count).to_contain_text("1 组独立数据")
        expect(count).to_contain_text("待核实")
        revised = "跨背景的差异方向仍待验证"
        get("#erTitle").fill(revised)
        get("#erReason").fill("补充样本的发育阶段和独立性尚未核实。")
        get("#erUnresolved").fill("两组材料的处理条件是否可比？")
        get("#erWorkspace [data-decision=agree]").click()
        check_width(page)
        page.set_viewport_size(desktop)
        check_width(page)
        output = os.environ.get("MOSSLAB_OVERVIEW_SCREENSHOTS")
        if output and not python:
            get("#projectReview").evaluate("el => { el.scrollTop = 0 }")
            page.mouse.move(0, 0)
            page.evaluate("document.fonts.ready")
            page.screenshot(path=Path(output) / "evidence.png", animations="disabled")
        second, previous = submit("save", "#erSave")["reviews"]
        expect(read).to_contain_text(revised)
        assert previous == first and second["seq"] == 2
        assert second["opinion"] == "" and second["memory_revision"] is None
        get("#erHistory").click()
        expect(get("#erLog")).to_contain_text(dissent)
        get("#erHistory").click()
        preview = submit("preview", "#erPreview")
        expect(get("#erMemoryDialog")).to_be_visible()
        expect(get("#erExisting")).to_contain_text(original)
        expect(get("#erAddition")).to_contain_text(preview["addition"])
        check_width(page)
        get("#erCancelMemory").click()
        expect(get("#erMemoryDialog")).to_be_hidden()
        assert api("storage", pid)["memory"] == original
        get("#erPreview").click()
        submit("confirm", "#erConfirm")
        expect(get("#erMemoryDialog")).to_be_hidden()
        memory = api("storage", pid)["memory"]
        assert memory == preview["new_memory"] and memory.startswith(original) and revised in memory
        assert dissent not in memory
        get("#erReturn").click()
        expect(get("#hypothesisDialog")).to_be_visible()
        expect(get("#hypVersion option")).to_have_count(1)
        get("#hypClose").click()
        get("#tabs [data-panel=overview]").click()
        get("#projectSummaryTab").click()
        get("#recentResults button").filter(has_text=question).click()
        expect(get("#resultVersion")).to_have_value(str(v2))
        expect(get("#erResultLinks button")).to_have_count(0)
        get("#resultVersion").select_option(str(v1))
        expect(get("#erResultLinks button")).to_have_count(2)
        get("#erResultLinks button").filter(has_text=title).click()
        expect(read).to_be_visible()
        expect(read).to_contain_text(dissent)
        get("#erReturn").click()
        expect(get("#resultDialog")).to_be_visible()
        expect(get("#resultVersion")).to_have_value(str(v1))
        # An unpinned version is proposed as a new material, never auto-saved.
        get("#resultVersion").select_option(str(v2))
        get("#erFromResult").click()
        expect(get("#erRef")).to_have_value(str(v2))
        expect(get("#erHyp")).to_have_value(f"{hid}:1")
        get("#erCancelMaterial").click()
        get("#erReturn").click()
        expect(get("#resultVersion")).to_have_value(str(v2))
        assert len(post("evidence-reviews", action="list")["reviews"]) == 2
        assert not errors, errors
        browser.close()
    print("PASS material grouping, review history, explicit memory confirmation and exact result backlinks")


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--python", action="store_true")
    with tempfile.TemporaryDirectory() as tmp:
        run(Path(tmp), parser.parse_args().python)
