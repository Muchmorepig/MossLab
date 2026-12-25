"""Exercise both chat providers via the application's real HTTP client."""
from contextlib import contextmanager
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
import json
import threading

from playwright.sync_api import expect
from research_browser import check_project_overview


@contextmanager
def model_server(streams=None):
    calls = []

    class Model(BaseHTTPRequestHandler):
        def reply(self, data):
            body = json.dumps(data).encode()
            self.send_response(200)
            self.send_header("Content-Type", "application/json")
            self.send_header("Content-Length", str(len(body)))
            self.end_headers()
            self.wfile.write(body)

        def do_GET(self):
            if self.path == "/api/tags":
                self.reply({"models": [{"name": "local-model"}]})
            elif self.path == "/v1/models":
                self.reply({"data": [{"id": "api-model"}]})
            else:
                self.send_error(404)

        def stream(self, parts):
            local = self.path == "/api/chat"
            self.send_response(200)
            self.send_header("Content-Type", "application/x-ndjson" if local else "text/event-stream")
            self.end_headers()
            try:
                for part in parts:
                    if isinstance(part, threading.Event):
                        # Do not finish this response until the browser observed the previous batch.
                        if not part.wait(timeout=15):
                            return
                        continue
                    if local:
                        data = {"message": {"role": "assistant", "content": part}, "done": False}
                        line = json.dumps(data, ensure_ascii=False) + "\n"
                    else:
                        data = {"choices": [{"index": 0, "delta": {"content": part}}]}
                        line = "data: " + json.dumps(data, ensure_ascii=False) + "\r\n\r\n"
                    self.wfile.write(line.encode("utf-8"))
                    self.wfile.flush()
                self.wfile.write(b'{"done":true}\n' if local else b"data: [DONE]\r\n\r\n")
            except (BrokenPipeError, ConnectionResetError, ConnectionAbortedError):
                # Stop may close the upstream socket before the last event.
                pass

        def do_POST(self):
            body = json.loads(self.rfile.read(int(self.headers["Content-Length"])))
            calls.append((self.path, self.headers.get("Authorization"), body))
            question = body["messages"][-1]["content"].splitlines()[-1]
            if streams and question in streams:
                self.stream(streams[question])
            elif self.path == "/api/chat":
                self.reply({"message": {"content": "本地回答"}})
            elif self.path == "/v1/chat/completions":
                self.reply({"choices": [{"message": {"content": "外部回答"}}]})
            else:
                self.send_error(404)

    with ThreadingHTTPServer(("127.0.0.1", 0), Model) as server:
        thread = threading.Thread(target=server.serve_forever, daemon=True)
        thread.start()
        try:
            yield f"http://127.0.0.1:{server.server_port}", calls
        finally:
            server.shutdown()
            thread.join()


def check_stop(page, folder, streams, calls):
    question = "请暂停这次测试"
    resume = threading.Event()
    streams[question] = ("未完成的本地片段", resume, "停止后不可保存")
    path = folder / "memory/对话记录.md"
    before = path.read_bytes()
    draft = page.locator("#chatInput")
    partial = page.locator("#chatMessages .chat-stream")
    try:
        draft.fill(question)
        page.locator("#chatSend").click()
        expect(partial).to_contain_text("未完成的本地片段")
        assert calls[-1][0] == "/api/chat" and calls[-1][2]["stream"] is True
        page.locator("#chatStop").click(timeout=3000)
        expect(partial).to_have_count(0, timeout=3000)
        expect(draft).to_be_editable()
        expect(draft).to_have_value(question)
        expect(page.locator("#chatMessages .chat-turn")).to_have_count(2)
        assert path.read_bytes() == before
    finally:
        resume.set()


def check_long_reply(page, streams, calls):
    question = "完整输出长篇研究报告"
    header = """# 长回复检验

## 样本概览

---

- 野生型
- 突变体

| 样本 | 重复 |
| --- | --- |
| ML-42 | 3 |

```python
print("Marchantia")
```

<script>document.body.dataset.modelScript = "ran"</script>
<img src="data:,invalid" onerror="document.body.dataset.modelScript = 'ran'">
[不可点击](#inert) ![不可加载](#inert)

"""
    paragraph = "地钱分生组织发育与样本重复。Compare expression across independent biological replicates.\n\n"
    first = header + paragraph * 80 + "第一批数据已到达。\n\n" + paragraph
    middle = paragraph * 760 + "第二批数据已到达。\n\n" + paragraph
    last = "报告结束。"
    reply = first + middle + last
    assert 50000 < len(reply) < 85000
    more, finish = threading.Event(), threading.Event()
    streams[question] = [first, more, *(middle[i:i+93] for i in range(0, len(middle), 93)), finish, last]
    draft = page.locator("#chatInput")
    partial = page.locator("#chatMessages .chat-stream")
    scroll = page.locator("#chatScroll")
    latest = page.locator("#chatLatest")
    try:
        draft.fill(question)
        page.locator("#chatSend").click()
        expect(partial).to_contain_text("第一批数据已到达")
        assert calls[-1][0] == "/v1/chat/completions" and calls[-1][2]["stream"] is True
        expect(partial.locator("script,img")).to_have_count(0)
        scroll.evaluate("el => el.scrollTop = 0")
        expect(latest).to_be_visible()
        more.set()
        draft.fill("正在准备下一问", timeout=3000)
        expect(partial).to_contain_text("第二批数据已到达")
        expect(latest).to_be_visible()
        assert scroll.evaluate("el => el.scrollTop") < 2
        with page.expect_response(lambda r: r.url.endswith("/api/research/chat-turn"), timeout=8000) as saved:
            finish.set()
        assert saved.value.ok and saved.value.request.post_data_json["reply"] == reply
    finally:
        more.set()
        finish.set()
    expect(partial).to_have_count(0)
    expect(draft).to_have_value("正在准备下一问")
    answer = page.locator("#chatMessages .answer").last
    expect(answer.locator("h1")).to_have_text("长回复检验")
    expect(answer.locator("h2")).to_have_text("样本概览")
    expect(answer.locator("hr")).to_have_count(1)
    expect(answer.locator("ul li")).to_have_text(["野生型", "突变体"])
    expect(answer.locator("table")).to_contain_text("ML-42")
    expect(answer.locator("pre")).to_contain_text('print("Marchantia")')
    expect(answer.locator("script,img,a")).to_have_count(0)
    assert page.locator("body").get_attribute("data-model-script") is None
    expect(answer).to_contain_text("报告结束。")
    assert scroll.evaluate("el => el.scrollTop") < 2
    latest.click()
    expect(latest).to_be_hidden()


def check_reflected_key(page, url, streams, calls):
    question = "分片回显测试"
    streams[question] = ("正常前缀 " * 20, "fixt", "ure-", "key", " 结束")
    origin = page.evaluate("location.origin")
    response = page.request.post(origin + "/api/chat/complete", headers={"Origin": origin}, data={
        "provider": "openai", "base_url": url + "/v1", "model": "api-model",
        "api_key": "fixture-key", "stream": True, "messages": [{"role": "user", "content": question}],
    })
    assert response.ok and calls[-1][1] == "Bearer fixture-key"
    assert calls[-1][2]["stream"] is True and calls[-1][2]["messages"][-1]["content"] == question
    events = [json.loads(line) for line in response.text().splitlines() if line.strip()]
    assert events[-1].get("error") and not any(event.get("done") for event in events)
    assert "fixture-key" not in response.text()
    assert "fixt" not in "".join(event.get("delta", "") for event in events)


def check_chat(page, folder):
    memory = "约定图中始终使用样品编号 ML-42"
    page.locator("#tabs [data-panel=overview]").click()
    page.locator("#projectMemoryTab").click()
    page.locator("#memoryText").fill(memory)
    page.locator("#saveMemory").click()
    expect(page.locator("#memoryStatus")).to_have_text("已保存")
    assert (folder / "memory/MEMORY.md").read_text("utf-8") == memory
    page.locator("#tabs").get_by_role("button", name="对话", exact=True).click()
    answers = page.locator("#chatMessages .answer")
    brief = "地钱 Marchantia meristem development"
    draft = page.locator("#chatInput")
    suggestion = page.locator("#chatWelcome .questions button").first
    draft.fill("保留这段草稿")
    suggestion.click()
    expect(draft).to_have_value("保留这段草稿\n" + suggestion.get_attribute("data-prompt"))
    expect(answers).to_have_count(0)
    draft.fill("")

    def configure(provider, url, model):
        page.locator("#chatSettings").click()
        page.locator("#chatProvider").select_option(provider)
        page.locator("#chatBase").fill(url)
        if provider == "openai":
            page.locator("#chatKey").fill("fixture-key")
        page.locator("#listChatModels").click()
        expect(page.locator("#chatModel")).to_have_value(model)
        page.locator("#saveChatSettings").click()
        expect(page.locator("#saveChatSettings")).to_be_hidden()

    def send(question, answer, count, include_brief=False, include_memory=False):
        if include_brief or include_memory:
            page.locator("#chatContext").click()
            expect(page.locator("#includeMemory")).not_to_be_checked()
            page.locator("#includeBrief").set_checked(include_brief)
            if include_memory:
                page.locator("#includeMemory").check()
                page.locator("#contextDetails summary").click()
                expect(page.locator("#contextPreview")).to_contain_text(memory)
            page.locator("#applyChatContext").click()
        before = len(calls)
        page.locator("#chatInput").fill(question)
        if count == 1:
            page.locator("#chatInput").press("Enter")
        else:
            page.locator("#chatSend").click()
        expect(answers.filter(has_text=answer)).to_have_count(count, timeout=15000)
        assert len(calls) == before + 1
        path, auth, body = calls[-1]
        if answer == "本地回答":
            assert (path, auth, body["model"]) == ("/api/chat", None, "local-model")
        else:
            assert (path, auth, body["model"]) == ("/v1/chat/completions", "Bearer fixture-key", "api-model")
        messages = json.dumps(body["messages"], ensure_ascii=False)
        assert question in messages and (brief in messages) == include_brief
        assert (memory in messages) == include_memory
        assert "Atlas of Marchantia" not in messages
        return messages

    streams = {}
    with model_server(streams) as (url, calls):
        configure("ollama", url, "local-model")
        send("本地首问", "本地回答", 1)
        follow_up = send("本地追问", "本地回答", 2, include_brief=True, include_memory=True)
        assert "本地首问" in follow_up and "本地回答" in follow_up
        check_stop(page, folder, streams, calls)
        configure("openai", url + "/v1", "api-model")
        first = send("外部首问", "外部回答", 1)
        second = send("外部追问", "外部回答", 2, include_brief=True)
        assert all(text not in first + second for text in ("本地首问", "本地追问", "本地回答"))
        check_long_reply(page, streams, calls)
        check_reflected_key(page, url, streams, calls)
        page.locator("#chatContext").click()
        page.locator("#includeBrief").uncheck()
        page.locator("#includeHistory").uncheck()
        page.locator("#chatDocList").get_by_label("中文 marker.pdf").check()
        page.locator("#contextDetails summary").click()
        expect(page.locator("#contextPreview")).to_contain_text("Marchantia meristem marker expression.")
        page.locator("#applyChatContext").click()
        selected = send("仅讨论选定的文献", "外部回答", 3)
        assert "Marchantia meristem marker expression." in selected and "外部首问" not in selected
        assert "RNA 样本记录" not in selected and "fixture-key" not in selected
        transcript = (folder / "memory/对话记录.md").read_text("utf-8")
        assert all(text in transcript for text in ("本地首问", "本地回答", "仅讨论选定的文献", "外部回答"))
        assert "请暂停这次测试" not in transcript and "未完成的本地片段" not in transcript
        assert "fixture-key" not in transcript and memory not in transcript
        scroll = page.locator("#chatScroll")
        latest = page.locator("#chatLatest")
        # Keep the check independent of the window size and the host fonts.
        scroll.evaluate("el=>{el.style.maxHeight='180px';el.scrollTop=0}")
        expect(latest).to_be_visible()
        latest.click()
        expect(latest).to_be_hidden()
        assert scroll.evaluate("el=>el.scrollHeight-el.scrollTop-el.clientHeight<2")
        scroll.evaluate("el=>el.style.removeProperty('max-height')")

    page.reload()
    page.locator("#savedProjects").get_by_role("button", name="另一个课题", exact=True).click()
    check_project_overview(page)
    page.locator("#tabs [data-panel=chat]").click()
    expect(page.locator("#chat")).to_be_visible()
    expect(answers.filter(has_text="外部回答")).to_have_count(3)
    expect(answers).to_have_count(6)
    expect(answers.locator("h1")).to_have_text("长回复检验")
    expect(page.locator("#chatModelName")).to_contain_text("api-model")
    page.locator("#chatSettings").click()
    expect(page.locator("#chatProvider")).to_have_value("openai")
    expect(page.locator("#chatBase")).to_have_value(url + "/v1")
    expect(page.locator("#chatModel")).to_have_value("api-model")
    expect(page.locator("#chatKey")).to_have_value("")
    page.locator("#modelDialog .closeDialog").click()
    page.locator("#tabs [data-panel=overview]").click()
    page.locator("#projectMemoryTab").click()
    expect(page.locator("#memoryText")).to_have_value(memory)
    page.locator('#tabs [data-panel="chat"]').click()
    page.get_by_role("button", name="加入记忆", exact=True).last.click()
    expect(page.locator("#tabs [data-panel=overview]")).to_have_attribute("aria-current", "page")
    expect(page.locator("#memoryText")).to_be_visible()
    expect(page.locator("#memoryText")).to_have_value(memory + "\n\n" + answers.last.inner_text())
    assert (folder / "memory/MEMORY.md").read_text("utf-8") == memory
    page.locator("#memoryText").fill(memory)
    expect(page.locator("#memoryStatus")).to_be_empty()
