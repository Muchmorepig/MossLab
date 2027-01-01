"""Exercise the agenda with disposable SQLite records, no model and no real files."""
import argparse
import json
import os
from pathlib import Path
import re
import shutil
import tempfile

from playwright.sync_api import expect, sync_playwright

from storage_smoke import request, serve


def run(folder, python):
    with serve(folder.resolve(), python) as (api, base), sync_playwright() as pw:
        name = "地钱发育中的性别二态性"
        other = "另一项独立课题"
        pid = api("projects", name=name)["id"]
        empty = api("projects", name=other)["id"]

        def post(endpoint, action="save", project=pid, **params):
            code, body = request(base, "/api/research/" + endpoint, dict(project=project, action=action, **params),
                                 {"Origin": base})
            assert code == 200, (endpoint, code, body[:250])
            return json.loads(body)

        previous = "保留原有课题记忆。"
        api("memory", pid, memory=previous, revision=0)
        question = "模块 M03 的发育趋势"
        prediction = "第 6 天起，Tak-1 的表达会持续高于 Tak-2。"
        note = "日龄\tTak-1\tTak-2\n0\t1\t1\n1\t2\t1\n3\t5\t2\n6\t9\t5\n11\t5\t9\n20\t2\t3"
        hid = post("hypothesis-history", question=question, prediction=prediction,
                   base=0, token="agenda-test", results=[])["saved_id"]
        figure = post("results", question=question, note=note, path="figures/M03.tsv",
                      location={"local": api("storage", pid)["folder"]})["records"][0]
        expected = {f"hypothesis:{hid}:v1", f"result:{figure['id']}:v1"}

        executable = shutil.which("google-chrome") or shutil.which("chromium")
        launch = {"executable_path": executable} if executable else {"channel": "msedge" if os.name == "nt" else "chrome"}
        browser = pw.chromium.launch(**launch, args=["--no-sandbox"])
        desktop = {"width": 1440, "height": 946}
        page = browser.new_page(viewport=desktop)
        page.set_default_timeout(10000)
        errors, sent = [], []
        page.on("pageerror", lambda err: errors.append(str(err)))

        def offline(route):
            url = route.request.url
            if not url.startswith(base + "/") or url.endswith(("/api/chat/complete", "/api/research/chat-turn",
                                                                 "/api/research/memory")):
                sent.append(url)
                route.abort()
            else:
                route.continue_()

        page.route("**/*", offline)
        get = page.locator
        panel, sheet = get("#researchAgenda"), get("#agendaSheet")

        def project(title=name):
            get("#savedProjects").get_by_role("button", name=title, exact=True).click()
            get("#projectAgendaTab").click()
            expect(panel).to_be_visible()
            expect(panel.locator('[data-ag="manual"]')).to_be_visible()

        def button(container, key):
            return container.locator(f'[data-ag="{key}"], [data-ag^="{key}:"]').first

        def click(key):
            button(panel, key).click()

        def dialog(key):
            button(sheet, key).click()

        def close():
            dialog("close")
            expect(sheet).to_be_hidden()

        def save(key, container=sheet):
            with page.expect_response(lambda response: response.url.endswith("/api/research/agenda")
                                      and response.request.post_data_json.get("action") == "write") as event:
                button(container, key).click()
            assert event.value.ok, event.value.text()[:250]
            return event.value.json()["data"]

        def width():
            overflow = page.evaluate("""() => {
                const nodes = [document.documentElement,...document.querySelectorAll(
                  '#researchAgenda, #agendaContent, #researchAgenda .focus, #agendaSheet[open], #agendaSheet .sheetBody')];
                return nodes.flatMap(el => {
                    const rect=el.getBoundingClientRect();
                    return rect.width && (rect.left < -1 || rect.right > innerWidth+1 || el.scrollWidth > el.clientWidth+1)
                      ? [[el.id || el.className, rect.left, rect.right, el.scrollWidth, el.clientWidth]] : [];
                });
            }""")
            assert not overflow, (page.viewport_size, overflow)

        def chart_geometry():
            # Global card/SVG styles must not turn the main panel into one
            # compressed horizontal row or force the graph into an icon box.
            boxes = panel.evaluate("""panel => {
                const el = panel.querySelector('.focus');
                const box = selector => {
                    const {top,bottom,left,right,width,height} = el.querySelector(selector).getBoundingClientRect();
                    return {top,bottom,left,right,width,height};
                };
                return ['h2','.summary','.twos','.cardFoot','.ag-chart','.reason'].map(box);
            }""")
            title, summary, pair, footer, graph, analysis = boxes
            assert title["bottom"] <= summary["top"] + 1 and summary["bottom"] <= pair["top"] + 1, boxes
            assert pair["bottom"] <= footer["top"] + 1 and graph["height"] > 90, boxes
            assert graph["width"] > 240 and graph["bottom"] <= pair["bottom"] + 1, boxes
            if page.viewport_size["width"] < 500:
                assert graph["bottom"] <= analysis["top"] + 1, boxes
            else:
                assert graph["right"] <= analysis["left"] + 1, boxes

        def screenshot(label):
            output = os.environ.get("MOSSLAB_OVERVIEW_SCREENSHOTS")
            if output:
                page.mouse.move(1, 1)
                page.evaluate("document.fonts.ready")
                panel.evaluate("el => { el.scrollTop = 0; el.parentElement.scrollTop = 0; }")
                page.screenshot(path=Path(output) / f"moss-agenda-{label}.png", animations="disabled")

        page.goto(base)
        project()
        expect(panel.locator(".focus")).to_contain_text(prediction)
        # Run the same prediction in manual mode and confirm that it is not duplicated.
        click("mode")
        state = save("switch:0")
        assert state["mode"] == 0
        expect(sheet).to_be_hidden()
        click("manual")
        expect(get("#ag-focus")).to_be_visible()
        get("#ag-focus").select_option(f"hypothesis:{hid}:v1")
        dialog("local")
        expect(sheet).to_be_hidden()
        expect(panel.locator(".focus")).to_contain_text(prediction)
        expect(panel.locator(".focus")).to_contain_text("反例")
        expect(panel.locator(".ag-chart circle")).to_have_count(12)
        expect(panel.locator(".legend")).to_contain_text("Tak-2")
        first, = post("agenda", "read")["data"]["items"]
        version, = first["versions"]
        assert version["kind"] == "review" and set(version["sourceIds"]) == expected
        assert version["series"]["lines"][1]["values"] == [1, 1, 2, 5, 9, 3]
        click("mode")
        # Re-enabling automatic review commits the mode first and then the
        # completed scan. Wait for both before measuring the newly rendered DOM.
        def scanned(response):
            if not response.url.endswith("/api/research/agenda"):
                return False
            body = response.request.post_data_json
            return body["action"] == "write" and bool(body["data"].get("seen"))

        with page.expect_response(scanned) as scan:
            state = save("switch:1")
        scan.value.finished()
        assert scan.value.ok and state["mode"] == 1 and len(state["items"]) == 1
        expect(panel.locator(".focus")).to_be_visible()
        expect(sheet).to_be_hidden()
        width()
        screenshot("wide")
        chart_geometry()
        page.set_viewport_size({"width": 390, "height": 844})
        width()
        screenshot("small")
        chart_geometry()
        click("evidence")
        expect(sheet.locator("tbody tr")).to_have_count(6)
        assert sheet.locator("tbody tr").nth(4).locator("th,td").all_text_contents() == ["11", "5", "9"]
        for source in expected:
            expect(sheet).to_contain_text(source)
        width()
        close()
        click("review")
        expect(sheet).to_contain_text("反例")
        width()
        dialog("decide")
        expect(get("#ag-stance")).to_have_value("保留异议")
        dissent = "需先排除样本分期差异，暂不能归因于性别。"
        get("#ag-reason").fill(dissent)
        saved = save("opine")
        item, = saved["items"]
        assert item["opinions"][0]["note"] == dissent and item["versions"] == [version]
        expect(sheet).to_contain_text(dissent)
        close()
        expect(panel).to_contain_text(dissent)
        page.set_viewport_size(desktop)

        click("pause")
        get("#ag-until").select_option("manual")
        get("#ag-reason").fill("等待补充形态分期")
        state = save("snooze")
        assert state["items"][0]["pause"]["note"] == "等待补充形态分期"
        expect(sheet).to_be_hidden()
        click("tab:later")
        expect(panel).to_contain_text("等待补充形态分期")
        state = save("resume", panel)
        assert not state["items"][0].get("pause")
        click("tab:moss")
        click("join")
        title = "核对第 6 天和第 11 天的样本分期"
        get("#ag-title").fill(title)
        state = save("accept")
        plan, = state["plans"]
        assert plan["title"] == title and plan["src"] == first["id"]
        expect(sheet).to_be_hidden()
        click("tab:mine")
        expect(panel).to_contain_text(title)
        click("plan")
        dialog("draft")
        expect(sheet).to_contain_text(question)
        close()
        click("tab:moss")
        click("replay")
        expect(sheet).to_contain_text(version["judgment"])
        dialog("rebuild")
        expect(sheet).to_contain_text("按材料日期重建")
        expect(sheet).to_contain_text(version["judgment"])
        close()

        # Suggestions and researcher opinions remain distinct. A draft must
        # neither send text nor overwrite an existing, approved memory.
        click("chat")
        get("#ag-chat").fill("请检查两批材料的取样是否可比。")
        dialog("insert")
        expect(get("#chatInput")).to_have_value(re.compile("请检查两批材料"))
        get("#tabs [data-panel=overview]").click()
        get("#projectAgendaTab").click()
        click("review")
        dialog("memory")
        expect(get("#memoryText")).to_have_value(re.compile(re.escape(dissent)))
        assert get("#memoryText").input_value().startswith(previous)
        assert api("storage", pid)["memory"] == previous and not sent, sent
        # Abandon this disposable, unsaved draft to exercise the actual switch.
        page.once("dialog", lambda dialog: dialog.accept())
        get("#backHome").click()
        project(other)
        expect(panel.locator(".empty")).to_be_visible()
        expect(panel).not_to_contain_text(dissent)
        click("tab:mine")
        expect(panel.locator(".empty")).to_be_visible()
        expect(panel).not_to_contain_text(title)
        assert not (post("agenda", "read", empty)["data"] or {}).get("items")
        page.reload()
        project()
        expect(panel).to_contain_text(dissent)
        click("tab:mine")
        expect(panel).to_contain_text(title)
        restored = post("agenda", "read")["data"]
        assert restored["plans"] == [plan] and restored["items"][0]["versions"] == [version]
        assert api("storage", pid)["memory"] == previous
        assert not post("evidence-reviews", "list")["reviews"]
        assert not sent and not errors, (sent, errors)
        browser.close()
    print("PASS agenda: source-backed review, narrow layout, dissent, pause, plan, drafts, switching and restart")


if __name__ == "__main__":
    parser = argparse.ArgumentParser()
    parser.add_argument("--python", action="store_true")
    with tempfile.TemporaryDirectory() as tmp:
        run(Path(tmp), parser.parse_args().python)
