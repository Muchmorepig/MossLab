"""Keep a local CSV and its script history connected to the project overview."""
import hashlib
from pathlib import Path
import tempfile

from playwright.sync_api import expect


def check_results(page, project):
    get = page.locator
    home = get("#tabs [data-panel=overview]")
    home.click()
    with tempfile.TemporaryDirectory(prefix="ml-provenance-", dir=project) as temp:
        folder = Path(temp)
        csv = folder / "ml-output.csv"
        script = folder / "ml-plot.R"
        samples = folder / "ml-samples.tsv"
        csv.write_bytes(b"stage,count\nML_EARLY,1\n")
        samples.write_bytes(b"id\tstage\n1\tML_EARLY\n")
        old = b"threshold <- 1\n"
        new = b"threshold <- 2\n"
        script.write_bytes(old)
        relative = csv.relative_to(project).as_posix()

        get("#deskFileSearch").click()
        get("#fileSearchDialog [data-file-scope=local]").click()
        get("#fileSearchInput").fill(relative)
        match = get("#fileSearchResults [role=option][data-source=local]")
        expect(match).to_have_attribute("title", "本地 · " + relative, timeout=12000)
        match.click()
        quick = get("#fileQuickPreview")
        expect(quick.locator("#fileView table")).to_contain_text("ML_EARLY", timeout=12000)
        quick.locator("#fileResult").click()
        question = "ML_EARLY 在不同阈值下有何变化？"
        expect(get("#resultFile strong")).to_have_text(relative)
        expect(get("#resultQuestion")).to_be_focused()
        get("#resultQuestion").fill(question)
        get("#resultSources summary").click()
        get("#resultScript").fill(script.relative_to(project).as_posix())
        get("#resultInput").fill(samples.relative_to(project).as_posix())
        get("#resultParameters").fill("threshold=1")
        save = get("#saveResult")
        save.click()
        check = get("#checkResult")
        expect(check).to_be_visible(timeout=12000)
        get("#closeResult").click()
        expect(quick.locator("#fileResult")).to_be_focused()
        quick.locator("#fileClose").click()

        home.click()
        expect(get("#recentResults")).to_contain_text(question)
        expect(get("#agendaList")).to_contain_text(question)
        get("#agendaList .agenda-row").filter(has_text=question).click()
        expect(get("#resultDetail")).to_contain_text(csv.name)
        get("#closeResult").click()
        get("#recentResults button").filter(has_text=csv.name).click(timeout=8000)
        # Equal-length replacement exercises content hashes rather than size.
        script.write_bytes(new)
        check.click()
        status = get("#resultStatus")
        expect(status).to_contain_text("分析脚本已变化", timeout=12000)
        get("#editResult").click()
        expect(get("#resultQuestion")).to_have_value(question)
        get("#resultParameters").fill("threshold=2")
        save.click()
        expect(save).to_have_text("确认保存", timeout=12000)
        expect(status).to_contain_text("分析脚本已变化")
        save.click()
        versions = get("#resultVersion")
        expect(versions.locator("option")).to_have_count(2, timeout=12000)
        script_tip = get("#resultDetail .result-line").filter(has_text=script.name).locator("small[title]")
        expect(script_tip).to_have_attribute("title", "sha256:" + hashlib.sha256(new).hexdigest())
        expect(get("#resultDetail")).to_contain_text("threshold=2")
        check.click()
        expect(status).to_contain_text("与本版本一致", timeout=12000)
        versions.select_option(index=1)
        expect(script_tip).to_have_attribute("title", "sha256:" + hashlib.sha256(old).hexdigest())
        expect(get("#resultDetail")).to_contain_text("threshold=1")
        check.click()
        expect(status).to_contain_text("分析脚本已变化", timeout=12000)
        # Reopening the path of an older result must allow a new registration
        # above the quick preview, without attributing old parameters to new data.
        csv.write_bytes(b"stage,count\nML_LATE,2\n")
        get("#resultDetail button").filter(has_text=csv.name).click()
        expect(quick.locator("#fileView table")).to_contain_text("ML_LATE")
        expect(quick.locator("#fileTitle")).to_contain_text("已变化")
        quick.locator("#fileResult").click()
        expect(get("#resultQuestion")).to_have_value(question)
        expect(get("#resultParameters")).to_have_value("")
        save.click()
        expect(versions.locator("option")).to_have_count(3)
        versions.select_option(index=2)
        expect(get("#resultDetail")).to_contain_text("threshold=1")
        get("#closeResult").click()
        quick.locator("#fileClose").click()
        expect(get("#projectSummary")).to_be_visible()
    print("PASS local CSV preview, source change review and earlier version lookup")
