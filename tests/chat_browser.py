"""Exercise both chat providers via the application's real HTTP client."""
from contextlib import contextmanager
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
import json
import threading

from playwright.sync_api import expect


@contextmanager
def model_server():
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

        def do_POST(self):
            body = json.loads(self.rfile.read(int(self.headers["Content-Length"])))
            calls.append((self.path, self.headers.get("Authorization"), body))
            if self.path == "/api/chat":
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


def check_chat(page, folder):
    memory = "约定图中始终使用样品编号 ML-42"
    page.locator('#tabs [data-panel="memory"]').click()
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

    with model_server() as (url, calls):
        configure("ollama", url, "local-model")
        send("本地首问", "本地回答", 1)
        follow_up = send("本地追问", "本地回答", 2, include_brief=True, include_memory=True)
        assert "本地首问" in follow_up and "本地回答" in follow_up
        configure("openai", url + "/v1", "api-model")
        first = send("外部首问", "外部回答", 1)
        second = send("外部追问", "外部回答", 2, include_brief=True)
        assert all(text not in first + second for text in ("本地首问", "本地追问", "本地回答"))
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
    expect(page.locator("#chat")).to_be_visible()
    expect(answers.filter(has_text="外部回答")).to_have_count(3)
    expect(page.locator("#chatModelName")).to_contain_text("api-model")
    page.locator("#chatSettings").click()
    expect(page.locator("#chatProvider")).to_have_value("openai")
    expect(page.locator("#chatBase")).to_have_value(url + "/v1")
    expect(page.locator("#chatModel")).to_have_value("api-model")
    expect(page.locator("#chatKey")).to_have_value("")
    page.locator("#modelDialog .closeDialog").click()
    page.locator('#tabs [data-panel="memory"]').click()
    expect(page.locator("#memoryText")).to_have_value(memory)
    page.locator('#tabs [data-panel="chat"]').click()
    page.get_by_role("button", name="加入记忆", exact=True).last.click()
    expect(page.locator("#memoryText")).to_have_value(memory + "\n\n" + answers.last.inner_text())
    assert (folder / "memory/MEMORY.md").read_text("utf-8") == memory
    page.locator("#memoryText").fill(memory)
    expect(page.locator("#memoryStatus")).to_be_empty()
