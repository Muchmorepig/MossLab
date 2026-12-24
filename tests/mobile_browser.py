"""Use the actual terminal settings UI and QR encoder, with WeChat and SSH requests mocked."""
from playwright.sync_api import expect


def check_mobile(page):
    state = {"persistent": False, "wechat": False}
    host = {"tmux": True, "bound": False, "online": False, "contact": False, "enabled": False,
            "pending": [], "history": []}
    calls = []

    def intercept(route):
        request = route.request
        assert request.method == "POST" and request.headers.get("x-mosslab-ssh")
        body = request.post_data_json
        assert body["project"] and body["host"] and body["root"]
        calls.append(body)
        action = body["action"]
        if action == "begin":
            result = {"url": "https://example.invalid/qr/test", "nonce": "scan-token"}
        elif action == "poll":
            assert body["nonce"] == "scan-token"
            if "verify_code" not in body:
                result = {"status": "need_verifycode"}
            else:
                assert body["verify_code"] == "0012"
                host.update(bound=True, online=True)
                result = {"status": "confirmed"}
        elif action == "cancel":
            assert body["nonce"] == "scan-token" and "verify_code" not in body
            result = {"ok": True}
        elif action == "repair":
            assert host["bound"] and set(body) == {"project", "host", "root", "action"}
            if sum(c["action"] == "repair" for c in calls) == 1:
                route.fulfill(status=400, json={"error": "微信服务正在更新，请稍后重试。"})
                return
            host["diagnostics"] = dict(listener="已启动", poll="轮询中", inbound="<b>等待私聊</b>",
                                       outbound="尚未发送", hook="等待审批请求", unexpected="不显示")
            result = {"ok": True}
        elif action == "unbind":
            host.update(bound=False, online=False, contact=False, enabled=False, native=False)
            state.update(wechat=False)
            result = {"ok": True}
        elif action == "status":
            result = host
        else:
            assert action in ("prefs", "save")
            if action == "save":
                assert not body["wechat"] or (body["persistent"] and host["bound"])
                assert isinstance(body["native"], bool) and (not body["native"] or body["wechat"])
                state.update(persistent=body["persistent"], wechat=body["wechat"])
                host.update(enabled=body["wechat"], native=body["native"], nativeAvailable=True)
            result = state
        route.fulfill(json=result)

    route = "**/api/remote/mobile"
    page.route(route, intercept)
    try:
        loc = page.locator
        loc("#terminalTab").click()
        loc("#termStartSettings").click()
        assert not calls
        loc("#termMobile").click()
        expect(loc("#mobileStatus")).to_contain_text("微信未绑定")
        diagnostics, repair = loc("#mobileDiagnostics"), loc("#mobileRepair")
        expect(diagnostics).to_be_hidden()
        persistent, wechat = loc("#mobilePersistent"), loc("#mobileWechat")
        native, save = loc("#mobileNative"), loc("#mobileSave")
        expect(persistent).not_to_be_checked()
        expect(wechat).to_be_disabled()
        expect(native).to_be_hidden()
        persistent.check()
        expect(wechat).to_be_disabled()
        loc("#mobileBind").click()
        qr = loc("#mobileQR")
        expect(qr).to_be_visible()
        assert qr.evaluate("c=>c.getContext('2d').getImageData(32,32,1,1).data[0]===0")
        code = loc("#mobileCode")
        expect(code).to_be_visible(timeout=10000)
        code.fill("0012")
        code.press("Enter")
        expect(qr).to_be_hidden()
        expect(code).to_have_value("")
        expect(loc("#mobileAccount")).to_contain_text("待审批")
        expect(diagnostics).to_contain_text("未提供诊断信息")
        repair.click()
        expect(loc("#mobileError")).to_contain_text("微信服务正在更新")
        expect(repair).to_be_enabled()
        assert repair.evaluate("""b => {
            b.click();
            const disabled = b.disabled;
            b.click();
            return disabled;
        }""")
        expect(loc("#mobileNote")).to_contain_text("重新私聊")
        assert [c["action"] for c in calls[-3:]] == ["repair", "repair", "status"]
        expect(diagnostics.locator("dd")).to_have_count(5)
        expect(diagnostics).to_contain_text("<b>等待私聊</b>")
        expect(diagnostics.locator("b")).to_have_count(0)
        expect(diagnostics).not_to_contain_text("不显示")
        expect(diagnostics).to_contain_text("手机是否收到")
        expect(persistent).to_be_checked()
        expect(wechat).not_to_be_checked()
        host["diagnostics"].update(inbound="已收到私聊", outbound="已提交")
        host.update(contact=True, pending=[{"id": "DEMO", "command": "<b>pwd</b>"}],
                    history=[{"id": "DEMO2", "command": "ls", "time": "10:20 UTC", "decision": "拒绝"}])
        loc("#mobileRefresh").click()
        expect(loc("#mobilePending")).to_contain_text("<b>pwd</b>")
        expect(diagnostics).to_contain_text("已收到私聊")
        expect(loc("#mobilePending b")).to_have_count(0)
        loc("#mobileHistory summary").click()
        expect(loc("#mobileHistory")).to_contain_text("拒绝")
        wechat.check()
        expect(native).to_be_visible()
        expect(native).not_to_be_checked()
        expect(loc("#mobileSetup")).to_contain_text("Ask for approval")
        save.click()
        expect(loc("#mobileNote")).to_contain_text("/hooks")
        assert calls[-2]["action"] == "save" and not calls[-2]["native"]
        assert calls[-1]["action"] == "status"
        assert state == {"persistent": True, "wechat": True}
        # An existing project can opt in even on a server with legacy status.
        del host["native"], host["nativeAvailable"]
        loc("#mobileRefresh").click()
        expect(diagnostics).to_contain_text("旧版")
        expect(save).to_be_disabled()
        native.check()
        expect(loc("#mobileNote")).to_contain_text("自动更新")
        loc("#mobileRefresh").click()
        expect(save).to_be_enabled()
        expect(native).to_be_checked()
        save.click()
        expect(loc("#mobileNote")).to_contain_text("/exit")
        assert calls[-2]["native"] and calls[-1]["action"] == "status"
        expect(diagnostics).not_to_contain_text("旧版")
        expect(save).to_be_disabled()
        native.uncheck()
        loc("#mobileRefresh").click()
        expect(save).to_be_enabled()
        expect(native).not_to_be_checked()
        persistent.uncheck()
        expect(wechat).not_to_be_checked()
        expect(wechat).to_be_disabled()
        expect(native).to_be_hidden()
        loc("#mobileClose").click()
        loc("#termMobile").click()
        expect(wechat).to_be_checked()
        expect(native).to_be_checked()
        native.uncheck()
        save.click()
        expect(loc("#mobileNote")).to_contain_text("/hooks")
        assert not calls[-2]["native"] and not host["native"]
        native.check()
        host.update(enabled=False, native=False)
        loc("#mobileRefresh").click()
        expect(wechat).not_to_be_checked()
        expect(native).to_be_hidden()
        wechat.check()
        expect(native).not_to_be_checked()
        expect(loc("#mobileSave")).to_be_enabled()
        page.once("dialog", lambda d: d.accept())
        loc("#mobileUnbind").click()
        expect(loc("#mobileBind")).to_be_visible()
        expect(diagnostics).to_be_hidden()
        expect(wechat).not_to_be_checked()
        expect(persistent).to_be_checked()
        loc("#mobileBind").click()
        expect(qr).to_be_visible()
        with page.expect_response(lambda r: r.url.endswith("/api/remote/mobile") and
                                   r.request.post_data_json["action"] == "cancel"):
            loc("#mobileStop").click()
        expect(qr).to_be_hidden()
        assert qr.evaluate("c => c.width") == 0
        assert sum("verify_code" in call for call in calls) == 1
        loc("#mobileClose").click()
        loc("#termSettingsClose").click()
        loc('#tabs [data-panel="server"]').click()
        print("PASS mobile settings, QR, verification, repair, diagnostics, forwarding scope and revocation")
    finally:
        page.unroute(route, intercept)



def check_mobile_api(page, url):
    """Check the real Rust route and Linux SSH bootstrap before mocking iLink."""
    from urllib.parse import urlsplit
    target = urlsplit(url)
    endpoint = "http://" + target.netloc + "/api/remote/mobile"
    headers = {"Origin": "http://" + target.netloc,
               "X-MossLab-SSH": target.fragment.removeprefix("terminal=")}
    obj = page.evaluate("() => {const {id,host,root}=currentProject(); return {project:id,host,root}}")

    def call(action, auth=headers, **values):
        return page.request.post(endpoint, data=dict(obj, action=action, **values), headers=auth)

    assert call("prefs", {}).status == 403
    assert call("prefs", dict(headers, Origin="https://example.org")).status == 403
    assert call("status", host="wrong").status == 400
    assert call("save", wechat=True, persistent=False).status == 400
    assert call("prefs").json() == dict(persistent=False, wechat=False)
    status = call("status").json()
    assert not status["bound"] and not status["pending"], status
    if status["tmux"]:
        assert call("save", persistent=True, wechat=False).ok
        assert call("prefs").json() == dict(persistent=True, wechat=False)
        assert call("save", persistent=False, wechat=False).ok
    print("PASS mobile SSH gate, saved project binding and preference round trip")
