"""Exercise an offline, disposable project. No model calls or real user files."""
import argparse
import json
import os
from pathlib import Path
import shutil
import tempfile

from playwright.sync_api import expect, sync_playwright

from storage_smoke import request, serve


def run(folder, python):
    with serve(folder.resolve(), python) as (api, base), sync_playwright() as pw:
        name = "地钱发育 · 经验测试"
        pid = api("projects", name=name)["id"]
        other = api("projects", name="另一课题")["id"]

        def post(endpoint, project=pid, **params):
            status, result = request(base, "/api/research/" + endpoint, dict(project=project, **params), {"Origin": base})
            assert status == 200, (status, result[:250])
            return json.loads(result)

        question = "两种材料的差异是否与遗传背景有关？"
        h = post("hypothesis-history", action="save", base=0, token="test-1", question=question,
                 prediction="差异方向一致。", results=[])["saved_id"]
        sample = dict(kind="sample", ref=0, label="样本表", locator="第 1 行", quote="A1",
                      source="批次 1", relation="unknown", basis="来源待核对",
                      stance="limit", interpretation="可能存在遗传背景差异")
        record = dict(action="save", hypothesis=h, version=1, decision="dissent",
                      reason="本课题私有依据", evidence=[sample], title="考虑遗传背景")
        post("evidence-reviews", **record, base=0, token="test-2", opinion="还需核对分组。")
        post("results", action="save", question=question, path="figures/a.pdf", note="保留峰宽对照",
             location={"local": api("storage", pid)["folder"]})
        executable = shutil.which("google-chrome") or shutil.which("chromium")
        launch = {"executable_path": executable} if executable else {"channel": "msedge" if os.name == "nt" else "chrome"}
        browser = pw.chromium.launch(**launch, args=["--no-sandbox"])
        page = browser.new_page(viewport={"width": 1280, "height": 820})
        page.set_default_timeout(10000)
        errors = []
        page.on("pageerror", lambda err: errors.append(str(err)))
        get = page.locator
        panel = get("#projectLessons")

        def click(action):
            panel.locator(f'[data-go="{action}"], [data-go^="{action}:"]').first.click()

        def project():
            get("#savedProjects").get_by_role("button", name=name, exact=True).click()
            get("#projectExperience").click()
            expect(panel).to_be_visible()

        page.goto(base)
        project()
        click("scan")
        expect(panel).to_contain_text("考虑遗传背景")
        click("source")
        expect(panel).to_contain_text("本课题私有依据")
        click("back")
        click("later")
        click("undo")
        click("edit")
        panel.locator('[name="reminder"]').fill("先核对遗传背景和材料分组。")
        click("saveUse")
        click("try")
        click("include")
        click("included")
        click("history")
        click("permission")
        click("share")
        expect(panel).to_contain_text("撤回授权")
        shared, = post("experience", other, action="read")["shared"]
        assert "src" not in shared and shared["version"] == 1
        click("back")
        click("settings")
        panel.locator('[name="ml-learn"][value="2"]').click()
        click("apply")
        expect(panel.locator('[data-go="settings"]')).to_contain_text("持续学习")
        post("evidence-reviews", **record, base=1, token="test-3", opinion="还需对齐发育阶段。")
        click("scan")
        expect(panel).to_contain_text("原经验")
        assert post("experience", other, action="read")["shared"] == [shared]
        page.set_viewport_size({"width": 360, "height": 800})
        assert panel.evaluate("el => el.scrollWidth <= el.clientWidth + 1")
        click("accept")
        expect(panel).to_contain_text("已保存为 v2")
        assert not post("experience", other, action="read")["shared"]
        click("history")
        expect(panel.locator(".ml-event")).to_have_count(2)
        click("back")
        click("add")
        panel.locator('[name="title"]').fill("组会图表")
        panel.locator('[name="when"]').fill("准备组会")
        panel.locator('[name="reminder"]').fill("附上样本编号")
        click("save")
        expect(panel).to_contain_text("组会图表")
        page.set_viewport_size({"width": 1280, "height": 820})
        get("#projectSummaryTab").click()
        get("#recentResults button").filter(has_text=question).click()
        get("#resultDialog").get_by_role("button", name="从备注学习").click()
        expect(panel).to_contain_text("保留峰宽对照")
        get("#tabs [data-panel=chat]").click()
        get("#chatInput").fill("如何核对遗传背景？")
        get("#chatExperienceHint").click()
        expect(get("#experienceChoices input")).not_to_be_checked()
        expect(get("#experienceChoices")).to_contain_text("发育阶段")
        expect(get("#experienceChoices")).not_to_contain_text("本课题私有依据")
        page.keyboard.press("Escape")
        page.reload()
        project()
        expect(panel).to_contain_text("组会图表")
        click("filter:1")
        expect(panel).to_contain_text("发育阶段")
        assert api("storage", pid)["revision"] == 0
        assert len(post("evidence-reviews", action="list")["reviews"]) == 2
        assert not errors, errors
        browser.close()
    print("PASS experience: review, draft, history, scoped grants, recheck and optional chat")


if __name__ == "__main__":
    parser = argparse.ArgumentParser()
    parser.add_argument("--python", action="store_true")
    with tempfile.TemporaryDirectory() as tmp:
        run(Path(tmp), parser.parse_args().python)
