"""Exercise the hypothesis notebook and pinned result history on isolated data."""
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
        const nodes = document.querySelectorAll('#hypothesisDialog, #hypothesisForm, #hypView');
        return [...nodes].flatMap(el => {
            const r = el.getBoundingClientRect();
            if (!r.width) return [];
            return r.left < -1 || r.right > innerWidth + 1 || el.scrollWidth > el.clientWidth + 1
                ? [[el.id, r.left, r.right, el.scrollWidth, el.clientWidth]] : [];
        });
    }""")
    assert not overflow, (page.viewport_size, overflow)


def run(folder, python):
    with serve(folder.resolve(), python) as (api, base), sync_playwright() as pw:
        project, other = "地钱发育 · 演示课题", "独立课题"
        pid = api("projects", name=project)["id"]
        second = api("projects", name=other)["id"]
        legacy = "另一课题的旧预测"
        api("save-hypothesis", second, content=json.dumps(dict(
            question="旧问题", prediction=legacy, reason="旧笔记", counter="", test="", sources=[])))
        question = "峰集选择会影响发育轨迹吗？"
        figure = dict(action="save", project=pid, question=question, path="图表/发育轨迹.pdf",
                      location={"local": api("storage", pid)["folder"]})

        def register(**values):
            status, raw = request(base, "/api/research/results", {**figure, **values}, {"Origin": base})
            assert status == 200, (status, raw[:200])
            return json.loads(raw)["records"][0]["id"]

        v1 = register(parameters="peaks=all")
        v2 = register(base=v1, parameters="peaks=filtered")
        assert v1 != v2
        executable = shutil.which("google-chrome") or shutil.which("chromium")
        browser = pw.chromium.launch(**({"executable_path": executable} if executable else {"channel": "msedge" if os.name == "nt" else "chrome"}),
                                     args=["--no-sandbox"])
        page = browser.new_page(viewport={"width": 1366, "height": 880})
        page.set_default_timeout(8000)
        errors = []
        page.on("pageerror", lambda err: errors.append(str(err)))
        get = page.locator
        rows = get("#hypothesisList .hyp-row")
        dialog, form, view = get("#hypothesisDialog"), get("#hypothesisForm"), get("#hypView")
        versions = get("#hypVersion")

        def notebook(name):
            get("#savedProjects").get_by_role("button", name=name, exact=True).click()
            expect(get("#projectName")).to_have_text(name)
            if name == project:
                expect(get("#recentResults")).to_contain_text(question)
            get("#tabs [data-panel=research]").click()
            get("#exploreSavedTab").click()
            expect(get("#newHypothesis")).to_be_visible()

        def fill(**values):
            expect(form).to_be_visible()
            for name, value in values.items():
                form.locator(f'[name="{name}"]').fill(value)

        def save(text):
            with page.expect_response(lambda r: r.url.endswith("/api/research/hypothesis-history")
                                      and r.request.post_data_json.get("action") == "save") as saved:
                get("#hypSave").click()
            assert saved.value.ok, saved.value.text()[:250]
            expect(view).to_be_visible()
            expect(view).to_contain_text(text)
            return saved.value.json()["saved_id"]

        page.goto(base)
        notebook(project)
        get("#newHypothesis").click()
        expect(dialog).to_be_visible()
        first = "两套峰集的变化方向一致。"
        fill(question=question, prediction=first, scope="营养生长阶段", author="示例研究者",
             rationale="对照同一批样本的两次分析。", alternative="不同阶段的样本构成有差异。",
             test="按阶段比较两套峰集。", counter="相同阶段出现相反趋势。")
        check_width(page)
        get("#hypResultPicker").select_option(str(v1))
        get("#hypPin").click()
        ident = save(first)
        page.set_viewport_size({"width": 390, "height": 760})
        check_width(page)
        get("#hypRevise").click()
        revised = "早期阶段的变化方向一致。"
        fill(prediction=revised, reason="晚期样本的覆盖范围不同，缩小预测范围。")
        check_width(page)
        assert save(revised) == ident
        expect(versions.locator("option")).to_have_count(2)
        expect(versions).to_have_value("2")
        check_width(page)

        page.set_viewport_size({"width": 1366, "height": 880})
        check_width(page)
        output = os.environ.get("MOSSLAB_OVERVIEW_SCREENSHOTS")
        if output and not python:
            page.mouse.move(0, 0)
            page.evaluate("document.fonts.ready")
            page.screenshot(path=Path(output) / "hypothesis.png", animations="disabled")
        versions.select_option("1")
        expect(view).to_contain_text(first)
        # The latest figure is already v2. Opening the explicit v1 pin must
        # still display its own parameters, not the newest file's parameters.
        view.get_by_role("button", name="图表/发育轨迹.pdf · v1").click()
        expect(get("#resultDialog")).to_be_visible()
        expect(get("#resultVersion")).to_have_value(str(v1))
        expect(get("#resultDetail")).to_contain_text("peaks=all")
        get("#closeResult").click()
        expect(get("#resultDialog")).to_be_hidden()
        if dialog.is_visible():
            get("#hypClose").click()
        rows.filter(has_text=revised).click()
        expect(versions).to_have_value("2")
        get("#hypParallel").click()
        rival = "两套峰集的变化方向相反。"
        fill(prediction=rival)
        assert save(rival) != ident
        get("#hypClose").click()
        expect(rows).to_have_count(2)
        get("#backHome").click()
        notebook(other)
        expect(rows).to_have_count(1)
        expect(rows).to_contain_text(legacy)
        get("#backHome").click()
        notebook(project)
        expect(rows).to_have_count(2)
        expect(rows.filter(has_text=rival)).to_have_count(1)
        rows.filter(has_text=revised).click()
        expect(view).to_contain_text(revised)
        versions.select_option("1")
        expect(view).to_contain_text(first)
        get("#hypClose").click()
        get("#tabs [data-panel=overview]").click()
        # Same question, two explanations and a figure. Use the stable ID,
        # not the agenda row number, after leaving and reopening the project.
        get("#agendaList .agenda-row").filter(has_text=f"H{ident:02d} · v2").click()
        expect(view).to_contain_text(revised)
        expect(view).to_contain_text(rival)
        get("#hypClose").click()
        get("#recentResults button").filter(has_text=question).click()
        expect(get("#resultVersion")).to_have_value(str(v2))
        get("#resultHypothesis").click()
        get("#hypTarget").select_option(str(ident))
        expect(form.locator('[name=prediction]')).to_have_value(revised)
        fill(reason="关联第二版图表，保留第一版。")
        assert save(revised) == ident
        expect(versions).to_have_value("3")
        get("#hypClose").click()
        get("#hypRelated button").filter(has_text="v3").click()
        expect(versions).to_have_value("3")
        get("#hypRevise").click()
        fill(prediction="保留的本地草稿", reason="核对另一窗口的修订")
        # Simulate a concurrent edit while a real browser draft is open.
        path = "/api/research/hypothesis-history"
        alt = dict(project=pid, action="save", base=3, id=ident, token="other-window",
                   question=question, prediction="另一窗口的预测", reason="重新审阅", results=[v2])
        assert request(base, path, alt, {"Origin": base})[0] == 200
        get("#hypSave").click()
        expect(get("#hypConflict")).to_contain_text("另一窗口的预测")
        expect(form.locator('[name=prediction]')).to_have_value("保留的本地草稿")
        expect(get("#hypSave")).to_be_disabled()
        get("#hypConflict button").click()
        assert save("保留的本地草稿") == ident
        expect(versions).to_have_value("5")
        versions.select_option("4")
        expect(view).to_contain_text("另一窗口的预测")
        assert not errors, errors
        browser.close()
    print("PASS hypothesis creation, pinned result, revision, parallel explanation and project switching")


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--python", action="store_true")
    with tempfile.TemporaryDirectory() as tmp:
        run(Path(tmp), parser.parse_args().python)
