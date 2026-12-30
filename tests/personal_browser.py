"""Exercise Personal Context in a disposable workspace with two loopback models."""
import argparse
import json
from pathlib import Path
import shutil
import tempfile

from playwright.sync_api import expect, sync_playwright

from chat_browser import model_server
from nas_browser import check_navigation
from research_browser import check_project_overview
from storage_smoke import serve


GLOBAL = "图例优先标明样本编号 ML-72。"
OLD = "图例采用旧编号 ML-38。"
FIRST = "地钱项目的参考版本为 MP-17。"
SECOND = "水蕨项目的参考版本为 CR-32。"
PRIVATE = "只在本机保留 <b>个人记录 ML-93</b>。"
LEARNED = "我习惯用 uv 管理 Python 环境。"
ECHO = "我习惯用模型引用的编号 ML-53"


def state(page):
    return page.evaluate("async () => (await PersonalContext.read()).data")


def add(page, text, scope="global", access="ask"):
    page.locator("#pcNew").click()
    page.locator("#pcCategory").select_option("preferences")
    page.locator("#pcScope").select_option(str(scope))
    expect(page.locator("#pcPermission")).to_have_value("private")
    page.locator("#pcPermission").select_option(access)
    page.locator("#pcText").fill(text)
    page.locator("#pcSave").click()
    expect(page.locator("#pcEditor")).to_be_hidden()


def check_entries(page, first, second):
    page.locator("#homePersonal").click()
    expect(page.locator("#personalSpace")).to_be_visible()
    assert not state(page)["settings"]["learn"]
    add(page, GLOBAL)
    add(page, FIRST, first)
    add(page, SECOND, second)
    add(page, PRIVATE, access="private")
    page.locator("#pcTabMemory").click()
    records = page.locator(".pc-entry[data-id]")
    expect(records).to_have_count(4)
    expect(records.filter(has_text=PRIVATE)).to_have_count(1)
    expect(records.locator(".pc-note b")).to_have_count(0)
    page.locator("#pcFind").fill("ML-72")
    expect(records).to_have_count(1)
    entry_id = records.get_attribute("data-id")
    page.locator("#pcFind").fill("")
    record = page.locator(f'.pc-entry[data-id="{entry_id}"]')
    record.locator("[data-action=edit]").click()
    page.locator("#pcText").fill(OLD)
    page.locator("#pcSave").click()
    expect(record.locator("> .pc-note")).to_have_text(OLD)
    record.locator("details summary").click()
    expect(record.locator("details")).to_contain_text(GLOBAL)
    record.locator("[data-action=restore]").click()
    page.locator("#pcConfirm").click()
    expect(record.locator("> .pc-note")).to_have_text(GLOBAL)
    entry = next(e for e in state(page)["entries"] if e["id"] == entry_id)
    assert entry["access"] == "ask" and any(v["text"] == OLD for v in entry["versions"])
    page.locator("#pcClose").click()
    expect(records).to_have_count(0)


def project(page, name):
    page.locator("#savedProjects").get_by_role("button", name=name, exact=True).click()
    check_project_overview(page)
    page.locator("#tabs [data-panel=chat]").click()
    expect(page.locator("#chatInput")).to_be_editable()


def configure(page, url, external=False):
    page.locator("#chatSettings").click()
    page.locator("#chatProvider").select_option("openai" if external else "ollama")
    page.locator("#chatBase").fill(url + "/v1" if external else url)
    if external:
        page.locator("#chatKey").fill("fixture-key")
    page.locator("#listChatModels").click()
    expect(page.locator("#chatModel")).to_have_value("api-model" if external else "local-model")
    page.locator("#saveChatSettings").click()
    expect(page.locator("#modelDialog")).to_be_hidden()


def send(page, calls, question, *, external=False, selected=(), preview=None):
    before = len(calls)
    page.locator("#chatInput").fill(question)
    with page.expect_response(lambda r: r.url.endswith("/api/research/chat-turn")) as saved:
        page.locator("#chatSend").click()
    assert saved.value.ok and len(calls) == before + 1
    if selected:
        assert saved.value.request.post_data_json["reply"] == ECHO
    expect(page.locator("#chatSend")).to_be_visible()
    path, key, body = calls[-1]
    assert (path, key) == (("/v1/chat/completions", "Bearer fixture-key") if external else ("/api/chat", None))
    last = body["messages"][-1]["content"]
    assert last.endswith(question)
    if selected:
        prior = [("我　" if m["role"] == "user" else "模型　") + m["content"]
                 for m in body["messages"][1:-1]]
        attachment = last.split("\n", 1)[1].rsplit("\n\n我的问题\n", 1)[0]
        assert preview == "\n\n".join(prior + [attachment])
    else:
        assert last == question
    payload = json.dumps(body, ensure_ascii=False)
    for marker in (GLOBAL, FIRST, SECOND, OLD, PRIVATE):
        assert payload.count(marker) == int(marker in selected), (question, marker)
    if question != LEARNED:
        assert "uv 管理 Python" not in payload
    assert ECHO not in payload


def check_learning(page, calls, project_id):
    send(page, calls, "我喜欢用测试编号 ML-86。")
    assert not any("ML-86" in e["text"] for e in state(page)["entries"])
    page.locator("#chatPersonal").click()
    page.locator("#pcTabSettings").click()
    page.locator("#pcLearn").check()
    page.locator("#pcClose").click()
    assert state(page)["settings"]["learn"]
    send(page, calls, LEARNED)
    expect(page.locator("#chatPersonal .pc-count")).to_have_text("1")
    pending, = [e for e in state(page)["entries"] if e["status"] == "pending"]
    assert "uv" in pending["text"] and pending["access"] == "private"
    assert pending["category"] == "preferences" and pending["projectId"] == project_id
    page.locator("#chatContext").click()
    expect(page.locator("#personalChoices input[type=checkbox]")).to_have_count(2)
    expect(page.locator("#personalChoices")).not_to_contain_text("uv")
    page.locator("#contextDialog .closeDialog").click()
    page.locator("#chatPersonal").click()
    page.locator("#pcTabReview").click()
    candidate = page.locator(".pc-entry", has_text="uv")
    candidate.locator("[data-action=accept]").click()
    expect(page.locator("#pcPermission")).to_have_value("private")
    page.locator("#pcSave").click()
    expect(candidate).to_have_count(0)
    accepted = next(e for e in state(page)["entries"] if "uv" in e["text"])
    assert accepted["status"] == "active" and accepted["access"] == "private"
    page.locator("#pcClose").click()
    assert len(calls) == 2  # Learning and review made no model requests.


def select(page, scoped, history=True):
    page.locator("#chatContext").click()
    choices = page.locator("#personalChoices")
    checks = choices.locator("input[type=checkbox]")
    expect(checks).to_have_count(2)
    expect(choices).to_contain_text(GLOBAL)
    expect(choices).to_contain_text(scoped)
    expect(choices.locator("input:checked")).to_have_count(0)
    if history:
        expect(page.locator("#includeHistory")).to_be_checked()
    else:
        page.locator("#includeHistory").uncheck()
    checks.first.check()
    checks.last.check()
    page.locator("#contextDetails summary").click()
    preview = page.locator("#contextPreview")
    expect(preview).to_contain_text(GLOBAL)
    expect(preview).to_contain_text(scoped)
    text = preview.text_content()
    assert LEARNED not in text and PRIVATE not in text and OLD not in text
    page.locator("#applyChatContext").click()
    expect(page.locator("#contextDialog")).to_be_hidden()
    return text


def check_revocation(page, base, calls):
    # Consent on an open composition must expire if a different window revokes it.
    select(page, SECOND)
    draft = page.locator("#chatInput")
    draft.fill("不要发送已撤回的记忆")
    other = page.context.new_page()
    other.goto(base)
    other.locator("#homePersonal").click()
    other.locator("#pcTabMemory").click()
    entry = other.locator(".pc-entry", has_text=SECOND)
    entry.locator("[data-action=disable]").click()
    expect(entry.locator("[data-action=enable]")).to_be_visible()
    other.close()
    before = len(calls)
    page.locator("#chatSend").click()
    expect(page.locator("#chatStatus")).not_to_be_empty()
    expect(draft).to_have_value("不要发送已撤回的记忆")
    assert len(calls) == before
    page.locator("#chatContext").click()
    expect(page.locator("#personalChoices input[type=checkbox]")).to_have_count(1)
    expect(page.locator("#personalChoices")).to_contain_text(GLOBAL)
    expect(page.locator("#personalChoices input:checked")).to_have_count(0)
    page.locator("#contextDialog .closeDialog").click()
    send(page, calls, "不引用再发送")

    # A change made in this window should cancel the composition's consent immediately.
    page.locator("#chatContext").click()
    page.locator("#personalChoices input[type=checkbox]").check()
    page.locator("#applyChatContext").click()
    expect(page.locator("#chatIncluded")).to_contain_text("个人记忆")
    page.locator("#chatPersonal").click()
    page.locator("#pcTabMemory").click()
    record = page.locator(".pc-entry", has_text=GLOBAL)
    record.locator("[data-action=disable]").click()
    expect(record.locator("[data-action=enable]")).to_be_visible()
    page.locator("#pcClose").click()
    expect(page.locator("#chatIncluded")).not_to_contain_text("个人记忆")
    send(page, calls, "当前窗口停用后发送")


def check_backup(page):
    page.locator("#chatPersonal").click()
    page.locator("#pcTabSettings").click()
    before = state(page)
    assert all(ECHO not in e["text"] for e in before["entries"])  # Never learn from the assistant.
    with page.expect_download() as download:
        page.locator("#pcJson").click()
    raw = download.value.path().read_bytes()
    assert json.loads(raw) == before
    with page.expect_download() as download:
        page.locator("#pcMarkdown").click()
    text = download.value.path().read_text("utf-8")
    assert all(marker in text for marker in (GLOBAL, FIRST, SECOND, PRIVATE))
    assert "fixture-key" not in text and b"fixture-key" not in raw

    page.locator("#pcImportFile").set_input_files(dict(name="archive.json", mimeType="application/json", buffer=raw))
    page.locator("#pcConfirm").click()
    expect(page.locator("#pcPrompt")).to_be_hidden()
    after = state(page)
    assert before["settings"] == after["settings"]
    assert before["entries"] == [e for e in after["entries"] if e["status"] != "pending"]
    imported = [e for e in after["entries"] if e["status"] == "pending"]
    assert {e["text"] for e in imported} == {e["text"] for e in before["entries"]}
    assert all(e["access"] == "private" and e["projectId"] is None for e in imported)
    # Numeric IDs might refer to unrelated projects on a new machine.
    bound = page.locator(".pc-entry", has_text=FIRST)
    bound.locator("[data-action=accept]").click()
    expect(page.locator("#pcScope")).to_have_value("")
    page.locator("#pcCancel").click()
    bound.locator("[data-action=reject]").click()
    expect(bound).to_have_count(0)
    page.locator("#pcClose").click()


def check_chat_resize(page, calls):
    original = page.viewport_size
    scroll = page.locator("#chatScroll")
    sidebar = page.locator("#chatThreads")
    divider = page.locator("#chatThreadDivider")
    draft = page.locator("#chatInput")
    latest = page.locator("#chatLatest")

    def resize(width, height):
        page.set_viewport_size(dict(width=width, height=height))
        # Let media queries, ResizeObserver and scroll events settle before reading geometry.
        page.evaluate("() => new Promise(done => requestAnimationFrame(() => requestAnimationFrame(done)))")
        # Font metrics can settle after the first paint when Chinese text reflows.
        page.evaluate("document.fonts.ready")
        bounds = page.locator("#chatSend").evaluate("""button => {
            const r = button.getBoundingClientRect(), doc = document.documentElement;
            const hit = document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2);
            const beyond = [...document.querySelectorAll('#desk, #desk *')].filter(el => {
                const b = el.getBoundingClientRect();
                return b.right > innerWidth + 1 || b.bottom > innerHeight + 1;
            }).slice(0, 6).map(el => el.id || el.className || el.tagName);
            return {width: doc.scrollWidth, height: doc.scrollHeight, button: r.toJSON(),
                    clickable: button.contains(hit), hit: hit?.id || hit?.tagName, beyond};
        }""")
        assert bounds["width"] <= width + 1 and bounds["height"] <= height + 1, (width, height, bounds)
        rect = bounds["button"]
        assert rect["top"] >= 0 and rect["bottom"] <= height and rect["right"] <= width, bounds
        assert bounds["clickable"], bounds

    try:
        resize(1280, 760)
        send(page, calls, "标记阅读位置")
        assert scroll.evaluate("s => s.scrollHeight > 2 * s.clientHeight")
        width = sidebar.bounding_box()["width"]
        divider.press("ArrowRight")
        expect(sidebar).to_be_visible()
        assert sidebar.bounding_box()["width"] > width
        divider.dblclick()
        assert abs(sidebar.bounding_box()["width"] - width) < 2

        text = "比较不同样本的表达量和组间差异。Sample A and B. " * 5
        draft.fill(text)
        wide = draft.bounding_box()["height"]
        for w, h in ((405, 760), (360, 320), (1280, 760)):
            resize(w, h)
            expect(draft).to_have_value(text)
            assert scroll.evaluate("s => s.clientHeight > 0 && s.scrollHeight - s.clientHeight - s.scrollTop < 2")
            if w == 405:
                expect(sidebar).to_be_hidden()
                assert draft.bounding_box()["height"] > wide
        expect(sidebar).to_be_visible()
        assert abs(draft.bounding_box()["height"] - wide) < 2

        # Reflow a long answer above a known message while reading away from the end.
        page.locator("#chatThreadsToggle").click()
        marker = page.locator(".question").last
        marker.evaluate("el => el.scrollIntoView({block:'start'})")
        expect(latest).to_be_visible()
        for w in (510, 1080):
            resize(w, 660)
            expect(sidebar).to_be_hidden()
            assert marker.evaluate("""el => {
                const top = document.querySelector('#chatScroll').getBoundingClientRect().top;
                return Math.abs(el.getBoundingClientRect().top - top) < 2 * el.offsetHeight;
            }"""), w
        latest.click()
        expect(latest).to_be_hidden()
        page.locator("#chatThreadsToggle").click()
        expect(sidebar).to_be_visible()
    finally:
        page.set_viewport_size(original)
    print("PASS responsive chat, wrapped draft, sidebar preference and reading position")


def check_threads(page, calls):
    original = page.locator("#chatThreadList [data-conversation]").get_attribute("data-conversation")
    original_turns = page.locator(".chat-turn").count()
    draft = page.locator("#chatInput")
    draft.fill("原话题草稿")
    page.locator("#chatNew").click()
    expect(page.locator("#chatThreadList [data-conversation]")).to_have_count(2)
    expect(page.locator(".chat-turn")).to_have_count(0)
    expect(draft).to_have_value("")
    send(page, calls, "独立话题首问")
    assert len(calls[-1][2]["messages"]) == 2
    expect(page.locator("#chatThreadTitle")).to_have_text("独立话题首问")
    page.locator("#chatRename").click()
    page.locator("#chatRenameInput").fill("单独整理图表")
    page.locator("#chatRenameSave").click()
    expect(page.locator("#chatThreadTitle")).to_have_text("单独整理图表")
    page.locator(f'#chatThreadList [data-conversation="{original}"]').click()
    expect(draft).to_have_value("原话题草稿")
    expect(page.locator(".chat-turn")).to_have_count(original_turns)
    page.locator("#chatThreadSearch").fill("图表")
    only = page.locator("#chatThreadList [data-conversation]:visible")
    expect(only).to_have_count(1)
    only.click()
    expect(page.locator(".chat-turn")).to_have_count(1)
    check_chat_resize(page, calls)
    page.once("dialog", lambda d: d.accept())
    page.locator("#chatDelete").click()
    expect(page.locator(".chat-turn")).to_have_count(original_turns)
    expect(draft).to_have_value("原话题草稿")
    print("PASS independent threads, model context, search, drafts and scoped delete")


def run(folder, python):
    streams = {q: [ECHO] for q in ("本地引用", "外部引用", "另一个课题")}
    for q in ("独立话题首问", "标记阅读位置"):
        streams[q] = ["Sample A and B. 比较各阶段的表达差异。" * 90]
    with serve(folder, python) as (api, base), model_server(streams) as (url, calls), sync_playwright() as pw:
        first = api("projects", name="地钱")["id"]
        second = api("projects", name="水蕨")["id"]
        binary = shutil.which("google-chrome") or shutil.which("chromium")
        options = {"executable_path": binary} if binary else {"channel": "chrome"}
        browser = pw.chromium.launch(**options, args=["--no-sandbox"])
        page = browser.new_context().new_page()
        page.set_default_timeout(10000)
        errors = []
        page.on("pageerror", lambda error: errors.append(str(error)))
        page.goto(base)
        check_entries(page, first, second)
        page.reload()
        project(page, "地钱")
        if python:
            check_navigation(page, has_settings=False, has_terminal=False)
            page.keyboard.press("Alt+7")
            expect(page.locator("#chat")).to_be_visible()
            page.keyboard.press("Alt+8")
            expect(page.locator("#templates")).to_be_visible()
            page.keyboard.press("Alt+2")
            expect(page.locator("#chatInput")).to_be_visible()
        configure(page, url)
        check_learning(page, calls, first)
        send(page, calls, "本地引用", selected=(GLOBAL, FIRST), preview=select(page, FIRST, history=False))
        send(page, calls, "下一轮不引用")
        select(page, FIRST, history=False)
        configure(page, url, external=True)
        send(page, calls, "切换模型应当取消引用", external=True)
        send(page, calls, "外部引用", external=True, selected=(GLOBAL, FIRST), preview=select(page, FIRST))
        send(page, calls, "外部下一轮不引用", external=True)
        page.locator("#backHome").click()
        project(page, "水蕨")
        configure(page, url)
        send(page, calls, "另一个课题", selected=(GLOBAL, SECOND), preview=select(page, SECOND))
        page.reload()
        project(page, "水蕨")
        expect(page.locator(".personal-turn")).to_have_count(1)
        send(page, calls, "重新打开后也不重发")
        check_revocation(page, base, calls)
        check_backup(page)
        check_threads(page, calls)
        for pid in (first, second):
            archive = Path(api("storage", pid)["folder"]) / "memory/对话记录.md"
            transcript = archive.read_text("utf-8")
            assert all(marker not in transcript for marker in (GLOBAL, FIRST, SECOND, PRIVATE))
        assert not errors, errors
        browser.close()
    print("PASS personal editing, review, backups, isolation, provider switching and revocable one-turn consent")


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--python", action="store_true")
    with tempfile.TemporaryDirectory() as tmp:
        run(Path(tmp), parser.parse_args().python)
