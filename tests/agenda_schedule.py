"""Open overdue agendas against the real local API. Stub only the two providers."""
import argparse
import json
import os
from pathlib import Path
import shutil
import tempfile
from urllib.parse import parse_qs, urlsplit

from playwright.sync_api import expect, sync_playwright

from storage_smoke import request, serve

DAY = 86_400_000
SEARCH = "https://www.ebi.ac.uk/europepmc/webservices/rest/search"
QUERY = "canopy AND season"
MODEL = "schedule-fixture"
PREDICTION = "同一地点春季的首次记录将逐年提前。"
OBSERVATION = "同一地点今年的首次记录比上年晚一周。"
ABSTRACT = "A public abstract about seasonal timing."


def run(folder, python):
    with serve(folder.resolve(), python) as (api, base), sync_playwright() as pw:
        name = "预约复评测试"
        pid = api("projects", name=name)["id"]

        def post(action, endpoint="agenda", **fields):
            code, raw = request(base, "/api/research/" + endpoint,
                                dict(project=pid, action=action, **fields), {"Origin": base})
            assert code == 200, (code, raw[:200])
            return json.loads(raw)

        post("save", "hypothesis-history", base=0, token="schedule", results=[],
             question="春季时间是否提前？", prediction=PREDICTION)
        post("save", "results", location={"local": api("storage", pid)["folder"]},
             path="private/observations.tsv", note=OBSERVATION, question="春季时间是否提前？")
        api("memory", pid, memory="private-memory", revision=0)
        api("brief", pid, direction="private-direction", plan="", datasets="", revision=0)

        executable = shutil.which("google-chrome") or shutil.which("chromium")
        launch = {"executable_path": executable} if executable else {"channel": "msedge" if os.name == "nt" else "chrome"}
        browser = pw.chromium.launch(**launch, args=["--no-sandbox"])
        page = browser.new_page()
        page.set_default_timeout(10000)
        errors, requests, searches, prompts = [], [], [], []
        fail = False
        page.on("pageerror", lambda err: errors.append(str(err)))

        def route_request(route):
            req, url = route.request, route.request.url
            if url.startswith(SEARCH + "?"):
                searches.append((req.method, parse_qs(urlsplit(url).query), req.headers.get("referer"), req.post_data))
                hits = [{"source": "MED", "id": "11", "title": "Seasonal timing", "abstractText": ABSTRACT}]
                return route.fulfill(status=503 if fail else 200, headers={"Access-Control-Allow-Origin": "*"},
                                     json={"resultList": {"result": hits}})
            if url in (base + "/api/chat/models", base + "/api/chat/complete"):
                body = req.post_data_json
                requests.append(body)
                if url.endswith("/models"):
                    return route.fulfill(json={"models": [MODEL]})
                prompts.append(body)
                if fail:
                    return route.fulfill(status=502, json={"error": "模拟模型不可用"})
                sources = json.loads(body["messages"][1]["content"])["sources"]
                refs = [{"id": s["id"], "quote": s["text"]}
                        for s in sources if s["kind"] in ("hypothesis", "result")]
                ideas = []
                if len(refs) == 2:
                    ideas.append(dict(kind="review", title="逐年提前的预测还成立吗？", summary=OBSERVATION,
                                      prior=PREDICTION, judgment="新记录挑战逐年提前的判断。",
                                      alternative="也可能是记录起点有变化。", challenge="同口径下首次记录确实提前。",
                                      next="获取巡查日期后复评。", plan="核对巡查时间。", reason="出现方向相反的记录。",
                                      value=4, evidence=2, interest=3, citations=refs))
                return route.fulfill(json={"reply": json.dumps({"ideas": ideas})})
            if not url.startswith(base + "/") or url.endswith(("/api/research/chat-turn", "/api/research/memory",
                                                              "/api/research/import", "/api/chat/settings")):
                errors.append(url)
                return route.abort()
            return route.continue_()

        page.route("**/*", route_request)
        page.goto(base)
        now = page.evaluate("Date.now()")
        defaults = page.evaluate("AgendaState.defaults()")
        sheet = page.locator("#agendaSheet")

        def seed(**options):
            data = dict(defaults, next=now - 28 * DAY, interval=1, query=QUERY, model=MODEL,
                        scope=dict(defaults["scope"], papers=True, notes=False))
            data.update(options)
            return post("write", data=data, revision=post("read")["revision"])

        def open_log(*, due=False):
            # Wait for the completed check, not just its initial budget
            # reservation. Showing the tab then triggers a second source read.
            def ready(response):
                if response.url != base + "/api/research/agenda":
                    return False
                body = response.request.post_data_json
                if due:
                    return body["action"] == "write" and bool(body["data"]["runs"])
                return body["action"] == "sources"

            page.goto(base)
            with page.expect_response(ready) as opened:
                page.locator("#savedProjects").get_by_role("button", name=name, exact=True).click()
            assert opened.value.ok
            due = False
            with page.expect_response(ready) as shown:
                page.locator("#projectAgendaTab").click()
            assert shown.value.ok and isinstance(shown.value.json()["sources"], list)
            page.locator('#researchAgenda [data-ag="log"]').click()
            expect(sheet).to_be_visible()
            assert not errors, errors
            return post("read")

        def check_due(data, interval):
            logs = [entry for entry in data["runs"] if entry["note"].startswith("定期回顾")]
            assert len(logs) == 1, data["runs"]
            assert data["next"] == logs[0]["at"] + interval * DAY
            assert data["next"] > now
            expect(sheet).to_contain_text("定期回顾 · ")

        manual = seed(mode=0)
        assert open_log() == manual
        expect(sheet).to_contain_text("定期回顾已暂停")
        assert not searches and not requests

        # Four weeks overdue still means just one review, including after a reload.
        seed(spent=[now - 2 * DAY])
        daily = open_log(due=True)
        data = daily["data"]
        check_due(data, 1)
        assert data["spent"] == [data["next"] - DAY]
        assert len(searches) == 1 and len(prompts) == 1 and len(requests) == 2
        method, params, referer, body = searches[0]
        assert method == "GET" and not referer and not body
        assert params == {"query": [QUERY], "format": ["json"], "pageSize": ["12"], "resultType": ["core"],
                          "sort": ["P_PDATE_D desc"]}
        assert data["papers"][0]["text"] == ABSTRACT
        assert ABSTRACT in prompts[0]["messages"][1]["content"]
        proposal, = [v for i in data["items"] for v in i["versions"] if v["engine"] == MODEL]
        assert {c["quote"] for c in proposal["citations"]} == {PREDICTION, OBSERVATION}
        assert not data["plans"] and not any(it["opinions"] for it in data["items"])
        assert open_log() == daily
        assert len(searches) == 1 and len(requests) == 2

        # A spent model budget cannot suppress a permitted literature check.
        seed(interval=7, budget=1, spent=[now])
        weekly = open_log(due=True)
        check_due(weekly["data"], 7)
        assert weekly["data"]["spent"] == [now]
        assert open_log() == weekly
        assert len(searches) == 2 and len(requests) == 2

        # A stale tracking term, cached abstract and disabled source types
        # must not bypass the current authorization.
        seed(mode=2, papers=data["papers"], scope=dict(notes=False, papers=False, results=False, hypotheses=True))
        scoped = open_log(due=True)["data"]
        check_due(scoped, 1)
        assert len(searches) == 2 and len(prompts) == 2
        evidence = json.loads(prompts[-1]["messages"][1]["content"])["sources"]
        assert [s["text"] for s in evidence] == [PREDICTION]

        # Count failures against the budget and retain the last known abstracts.
        fail = True
        seed(papers=data["papers"])
        failed = open_log(due=True)
        state = failed["data"]
        check_due(state, 1)
        expect(sheet).to_contain_text("文献追踪未完成")
        expect(sheet).to_contain_text("Europe PMC 返回 HTTP 503")
        expect(sheet).to_contain_text("本机模型回顾未完成")
        expect(sheet).to_contain_text("模拟模型不可用")
        assert state["papers"] == data["papers"] and len(state["spent"]) == 1
        assert open_log() == failed
        assert len(searches) == 3 and len(prompts) == 3 and len(requests) == 6
        for req in requests:
            assert (req["provider"], req["base_url"]) == ("ollama", "http://127.0.0.1:11434")
            assert "api_key" not in req and "service_id" not in req and "private" not in json.dumps(req)
        for req in prompts:
            assert req["model"] == MODEL and req["agenda_json"] is True and req["stream"] is False
            assert [m["role"] for m in req["messages"]] == ["system", "user"]
        assert api("storage", pid)["memory"] == "private-memory"
        assert not errors, errors
        browser.close()
    print("PASS agenda schedule: manual pause, daily/weekly catch-up, spending, source scopes and failures")


if __name__ == "__main__":
    parser = argparse.ArgumentParser()
    parser.add_argument("--python", action="store_true")
    with tempfile.TemporaryDirectory() as tmp:
        run(Path(tmp), parser.parse_args().python)
