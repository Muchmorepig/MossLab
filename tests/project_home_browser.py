"""Check the unified home using a temporary database and controlled model responses."""
import argparse
import json
from pathlib import Path
import shutil
import tempfile

from playwright.sync_api import expect, sync_playwright

from chat_browser import model_server
from personal_browser import configure, send
from storage_smoke import serve, request


def run(folder, python):
    with serve(folder, python) as (api, base), model_server() as (url, calls), sync_playwright() as pw:
        pid = api("projects", name="课题甲")["id"]
        second = api("projects", name="课题乙")["id"]
        api("brief", pid, revision=0, direction="地钱发育", plan="旧计划", datasets="现有数据")
        executable = shutil.which("google-chrome") or shutil.which("chromium")
        browser = pw.chromium.launch(**({"executable_path": executable} if executable else {"channel": "chrome"}),
                                     args=["--no-sandbox"])
        page = browser.new_page()
        page.set_default_timeout(8000)
        loc = page.locator
        errors, inferred = [], []
        page.on("pageerror", lambda error: errors.append(str(error)))

        def state(project):
            status, raw = request(base, "/api/research/project-state", dict(project=project, action="read"))
            assert status == 200
            return json.loads(raw)

        def select(name="课题甲"):
            loc("#savedProjects").get_by_role("button", name=name, exact=True).click()
            expect(loc("#projectName")).to_have_text(name)
            expect(loc("#projectSummary")).to_be_visible()

        def open_review():
            page.keyboard.press("Alt+2")
            loc("#projectReviewTab").click()
            expect(loc("#projectReview")).to_be_visible()

        def infer(route):
            request = json.loads(route.request.post_data_json["messages"][1]["content"])
            inferred.append(request)
            t, = request
            valid = dict(id=t["id"], quote=t["question"][:10], kind="plan", text="建议核对独立重复")
            bad = dict(valid, quote="伪造的原文不能被采纳")
            route.fulfill(json={"message": {"content": json.dumps({"items": [valid, bad]})}})

        page.route("http://127.0.0.1:11434/api/tags",
                   lambda r: r.fulfill(json={"models": [{"name": "remote:cloud"}, {"name": "test-model"}]}))
        page.route("http://127.0.0.1:11434/api/chat", infer)
        page.goto(base)
        select()
        expect(loc("#currentPlan")).to_have_text("旧计划")
        page.keyboard.press("Alt+1")
        configure(page, url)
        send(page, calls, "下一步比较四个发育阶段。我决定仅使用独立重复。")
        expect(loc("#pendingCount")).to_have_text("2")
        assert not inferred
        open_review()
        expect(loc("#currentPlan")).to_have_text("旧计划")
        assert api("index", pid)["brief"]["plan"] == "旧计划"
        assert not api("storage", pid)["memory"]
        assert state(second)["data"] is None
        # A pending suggestion survives reload, but cannot overwrite an unsaved draft.
        page.reload()
        select()
        loc("#editProjectBrief").click()
        loc("#plan").fill("保留草稿")
        loc("#projectReviewTab").click()
        loc("#suggestionList .primary").first.click()
        expect(loc("#approveUpdate")).to_be_disabled()
        loc("#cancelReview").click()
        loc("#projectSummaryTab").click()
        loc("#editProjectBrief").click()
        expect(loc("#plan")).to_have_value("保留草稿")
        loc("#plan").fill("旧计划")
        open_review()
        loc("#suggestionList .primary").first.click()
        expect(loc("#reviewPreview")).to_contain_text("旧计划")
        loc("#reviewMode").select_option("replace")
        loc("#reviewText").fill("比较 11d 和 20d")
        expect(loc("#reviewPreview")).to_have_text("比较 11d 和 20d")
        loc("#approveUpdate").click()
        expect(loc("#reviewDialog")).to_be_hidden()
        expect(loc("#pendingCount")).to_have_text("1")
        expect(loc("#currentPlan")).to_have_text("比较 11d 和 20d")
        loc("#suggestionList .primary").click()
        loc("#approveUpdate").click()
        expect(loc("#reviewDialog")).to_be_hidden()
        expect(loc("#currentMemory")).to_contain_text("仅使用独立重复")
        expect(loc("#pendingCount")).to_be_hidden()
        loc("#projectHistoryTab").click()
        expect(loc("#historyList button")).to_have_count(3)
        expect(loc("#historyList")).to_contain_text("下一步比较四个发育阶段")
        loc("#historyList button").last.click()
        expect(loc("#versionDetails")).to_contain_text("旧计划")
        page.once("dialog", lambda dialog: dialog.accept())
        loc("#restoreVersion").click()
        expect(loc("#historyDialog")).to_be_hidden()
        expect(loc("#historyList button")).to_have_count(4)
        expect(loc("#currentPlan")).to_have_text("旧计划")
        expect(loc("#currentMemory")).to_contain_text("仅使用独立重复")

        open_review()
        loc("#autoDetails summary").click()
        loc("#listAutoModels").click()
        expect(loc("#autoModel option")).to_have_count(1)
        loc("#useAutoModel").click()
        page.keyboard.press("Alt+1")
        q = "这些样本要按重复分组比较。"
        send(page, calls, q)
        expect(loc("#pendingCount")).to_have_text("1")
        assert inferred == [[{"id": 2, "question": q}]]
        open_review()
        expect(loc("#suggestionList")).to_contain_text("建议核对独立重复")
        loc("#suggestionList .primary").click()
        expect(loc("#reviewProvenance")).to_contain_text(q[:10])
        loc("#cancelReview").click()
        loc("#suggestionList").get_by_role("button", name="忽略").click()
        expect(loc("#pendingCount")).to_be_hidden()
        loc("#autoSuggest").uncheck()
        expect(loc("#autoSuggest")).to_be_enabled()
        page.keyboard.press("Alt+1")
        send(page, calls, "我计划独立分析这批数据。")
        assert len(inferred) == 1
        open_review()
        expect(loc("#pendingCount")).to_be_hidden()
        loc("#reviewChat").click()
        loc("#digestChoices label").first.click()
        loc("#runDigest").click()
        expect(loc("#projectDigest")).to_be_hidden()
        expect(loc("#pendingCount")).to_have_text("1")
        loc("#backHome").click()
        select("课题乙")
        expect(loc("#pendingCount")).to_be_hidden()
        expect(loc("#currentMemory")).not_to_contain_text("重复")
        expect(loc("#historyList button")).to_have_count(0)
        expect(loc("#autoSuggest")).to_be_checked()
        expect(loc("#stopAutoModel")).to_be_hidden()
        loc("#backHome").click()
        select()
        expect(loc("#autoSuggest")).not_to_be_checked()
        expect(loc("#pendingCount")).to_have_text("1")
        open_review()
        # The other window wins. Keep the edited draft and the pending suggestion intact.
        api("brief", pid, direction="另一个窗口", plan="新计划", datasets="现有数据", revision=3)
        loc("#suggestionList .primary").click()
        loc("#reviewText").fill("不能覆盖")
        loc("#approveUpdate").click()
        expect(loc("#reviewError")).to_contain_text("其他窗口")
        expect(loc("#reviewText")).to_have_value("不能覆盖")
        assert api("index", pid)["brief"]["plan"] == "新计划"
        assert len(state(pid)["data"]["suggestions"]) == 1
        assert not errors, errors
        browser.close()
    print("PASS dynamic project home, researcher approval, local inference, history, isolation and conflicts")


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--python", action="store_true")
    with tempfile.TemporaryDirectory() as tmp:
        run(Path(tmp), parser.parse_args().python)
