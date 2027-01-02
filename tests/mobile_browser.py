"""Use the actual terminal settings UI and QR encoder, with WeChat and SSH requests mocked."""
from playwright.sync_api import expect


def check_mobile(page):
    state = {"persistent": False, "wechat": False}
    host = {"tmux": True, "bound": False, "online": False, "contact": False, "enabled": False,
            "pending": [], "history": []}
    calls = []
    task_conflict = False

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
            repairs = sum(c["action"] == "repair" for c in calls)
            if repairs == 1:
                route.fulfill(status=400, json={"error": "微信服务正在更新，请稍后重试。"})
                return
            # An old installer can report success with an old listener still running.
            host.update(nativeAvailable=True, quickReplies=True, pacedDelivery=True,
                        queuedDelivery=repairs > 2, fastDelivery=repairs > 2)
            host["diagnostics"] = dict(listener="已启动", poll="轮询中", inbound="<b>等待私聊</b>",
                                       outbound="尚未发送", hook="等待审批请求", unexpected="不显示",
                                       delivery="已提交 2 条，交回 Codex 1 条", session="Codex 2 启动时未启用微信")
            result = {"ok": True}
        elif action == "unbind":
            host.update(bound=False, online=False, contact=False, enabled=False, native=False, tasks=False)
            state.update(wechat=False)
            result = {"ok": True}
        elif action == "status":
            result = host
        else:
            assert action in ("prefs", "save")
            if action == "save":
                assert not body["wechat"] or (body["persistent"] and host["bound"])
                assert isinstance(body["native"], bool) and (not body["native"] or body["wechat"])
                assert isinstance(body["tasks"], bool) and (not body["tasks"] or body["wechat"])
                if task_conflict and body["tasks"]:
                    route.fulfill(status=400, json={"error": "请先在原课题关闭微信任务。"})
                    return
                state.update(persistent=body["persistent"], wechat=body["wechat"])
                host.update(enabled=body["wechat"], native=body["native"], nativeAvailable=True,
                            quickReplies=True, pacedDelivery=True, queuedDelivery=True, tasks=body["tasks"], notifications=body["notifications"])
            result = state
        route.fulfill(json=result)

    route = "**/api/remote/mobile"
    page.route(route, intercept)
    try:
        loc = page.locator
        loc("#terminalTab").click()
        loc("#termStartSettings").click()
        expect(loc("#pref-general")).to_be_visible()
        loc("[data-pref=ssh]").click()
        expect(loc("#appSettings #pref-ssh")).to_be_visible()
        assert not calls
        loc("#termMobile").click()
        expect(loc("#appSettings #mobileDialog")).to_be_visible()
        expect(loc("dialog:modal")).to_have_count(0)
        expect(loc("#mobileStatus")).to_contain_text("微信未绑定")
        diagnostics, repair = loc("#mobileDiagnostics"), loc("#mobileRepair")
        expect(diagnostics).to_be_hidden()
        persistent, wechat = loc("#mobilePersistent"), loc("#mobileWechat")
        native, save = loc("#mobileNative"), loc("#mobileSave")
        tasks, quick = loc("#mobileTasks"), loc("#mobileQuick")
        routing = loc('label[for="mobileWechat"]')
        expect(routing.locator("strong")).to_contain_text("电脑连着该会话时在终端审批，断开后才转微信")
        expect(routing).to_contain_text("切换标签或最小化可能仍保持连接")
        expect(routing).to_contain_text("接回会话后，未处理的审批交回终端")
        expect(persistent).not_to_be_checked()
        expect(wechat).to_be_disabled()
        expect(native).to_be_hidden()
        expect(tasks).to_be_hidden()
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
        expect(diagnostics.locator("dl")).to_be_hidden()
        expect(repair).to_be_visible()
        expect(quick).to_be_hidden()
        repair.click()
        expect(loc("#mobileError")).to_contain_text("微信服务正在更新")
        expect(repair).to_be_enabled()
        assert repair.evaluate("""b => {
            b.click();
            const disabled = b.disabled;
            b.click();
            return disabled;
        }""")
        expect(loc("#mobileError")).to_contain_text("尚未确认连续审批服务已生效")
        assert [c["action"] for c in calls[-3:]] == ["repair", "repair", "status"]
        expect(loc("#mobileStatus")).to_contain_text("修复微信连接")
        repair.click()
        expect(loc("#mobileNote")).to_contain_text("重新私聊")
        expect(loc("#mobileStatus")).not_to_contain_text("修复微信连接")
        diagnostics.locator("summary").click()
        expect(diagnostics.locator("dl")).to_be_visible()
        expect(diagnostics.locator("dd")).to_have_count(7)
        expect(diagnostics).to_contain_text("已提交 2 条，交回 Codex 1 条")
        expect(diagnostics).to_contain_text("Codex 会话")
        expect(diagnostics).to_contain_text("Codex 2 启动时未启用微信")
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
        expect(quick).to_be_visible()
        assert loc("#mobilePending").evaluate(
            "n => n.getBoundingClientRect().top < document.getElementById('mobilePersistent').getBoundingClientRect().top")
        expect(diagnostics).to_contain_text("已收到私聊")
        expect(loc("#mobilePending b")).to_have_count(0)
        loc("#mobileHistory summary").click()
        expect(loc("#mobileHistory")).to_contain_text("拒绝")
        wechat.check()
        hook = loc("#mobileShellHook")
        expect(hook).to_be_checked()
        expect(native).to_be_visible()
        expect(native).not_to_be_checked()
        expect(tasks).to_be_visible()
        expect(tasks).not_to_be_checked()
        expect(loc("[for=mobilePersistent]")).to_contain_text("Shell")
        expect(loc("[for=mobileWechat]")).to_contain_text("Bash 或 Zsh")
        expect(loc("#mobileTasksRow")).to_contain_text("会话中心标注的「主会话」")
        expect(loc("#mobileSetup")).to_contain_text("绑定根目录")
        expect(loc("#mobileSetup")).to_contain_text("Ask for approval")
        expect(loc("#mobileSetup ol")).to_be_visible()
        save.click()
        expect(loc("#mobileNote")).to_contain_text("/hooks")
        assert calls[-2]["shellHook"] and calls[-2]["action"] == "save" and not calls[-2]["native"] and not calls[-2]["tasks"]
        assert calls[-1]["action"] == "status"
        assert state == {"persistent": True, "wechat": True}
        expect(quick).to_be_visible()
        expect(quick).to_contain_text("引用")
        expect(quick).to_contain_text("同意4824")
        expect(loc("#mobilePending")).to_contain_text("DEMO")
        expect(loc("#mobileDiagnosticsHint")).to_contain_text("不会加载新钩子")
        # A prior paced-delivery version can still appear online. A refresh
        # must only report the gap. Upgrading does not require changing a switch.
        del host["queuedDelivery"]
        previous = len(calls)
        loc("#mobileRefresh").click()
        expect(loc("#mobileNote")).to_contain_text("无需改开关或重新保存")
        expect(loc("#mobileStatus")).to_contain_text("修复微信连接")
        expect(save).to_be_disabled()
        expect(wechat).to_be_checked()
        expect(native).not_to_be_checked()
        expect(tasks).not_to_be_checked()
        assert [c["action"] for c in calls[previous:]] == ["status"]
        pending, host["pending"] = host["pending"], []
        repair.click()
        expect(loc("#mobileNote")).to_contain_text("已确认连续审批服务运行中")
        expect(loc("#mobileNote")).not_to_contain_text("重新私聊")
        expect(quick).to_be_hidden()
        assert [c["action"] for c in calls[previous:]] == ["status", "repair", "status"]
        expect(save).to_be_disabled()
        expect(wechat).to_be_checked()
        host["fastDelivery"] = False
        previous = len(calls)
        loc("#mobileRefresh").click()
        expect(loc("#mobileStatus")).to_contain_text("修复微信连接")
        expect(loc("#mobileNote")).to_contain_text("自动切换审批尚未就绪")
        expect(repair).to_be_enabled()
        repair.click()
        expect(loc("#mobileNote")).to_contain_text("已确认连续审批服务运行中")
        expect(loc("#mobileStatus")).not_to_contain_text("修复微信连接")
        expect(quick).to_be_hidden()
        assert [c["action"] for c in calls[previous:]] == ["status", "repair", "status"]
        host["pending"] = pending
        host["pending"][0]["delivery"] = "已提交，已取得消息编号"
        del host["pacedDelivery"]
        loc("#mobileRefresh").click()
        expect(loc("#mobileDiagnosticsHint")).to_contain_text("连续审批")
        expect(loc("#mobilePending")).to_contain_text("已提交，已取得消息编号")
        # An existing project can opt in even on a server with legacy status.
        del host["native"], host["nativeAvailable"], host["quickReplies"], host["tasks"]
        loc("#mobileRefresh").click()
        expect(diagnostics).to_contain_text("旧版")
        expect(save).to_be_disabled()
        native.check()
        expect(loc("#mobileNote")).to_contain_text("自动更新")
        loc("#mobileRefresh").click()
        expect(save).to_be_enabled()
        expect(native).to_be_checked()
        save.click()
        expect(loc("#mobileNote")).to_contain_text("新建的持久 Shell")
        assert calls[-2]["native"] and calls[-1]["action"] == "status"
        expect(diagnostics).not_to_contain_text("旧版")
        expect(save).to_be_disabled()
        host["workspaceRouting"] = False
        loc("#mobileRefresh").click()
        expect(loc("#mobileNote")).to_contain_text("新工作空间需更新微信审批组件")
        assert calls[-1]["action"] == "status"
        host["workspaceRouting"] = True
        # A native-only installation should explicitly offer the service update.
        del host["quickReplies"], host["tasks"]
        loc("#mobileRefresh").click()
        expect(loc("#mobileDiagnosticsHint")).to_contain_text("修复微信连接")
        expect(quick).to_be_hidden()
        tasks.check()
        receipts = loc("#mobileReceipts")
        expect(receipts).to_be_visible()
        expect(receipts).not_to_be_checked()
        receipts.check()
        expect(loc("#mobileTaskHint")).to_contain_text("任务状态")
        expect(loc("#mobileNote")).to_contain_text("自动更新")
        loc("#mobileRefresh").click()
        expect(save).to_be_enabled()
        expect(tasks).to_be_checked()
        task_conflict = True
        save.click()
        expect(loc("#mobileError")).to_contain_text("原课题")
        expect(save).to_be_enabled()
        expect(tasks).to_be_checked()
        task_conflict = False
        host["diagnostics"]["tasks"] = "<b>排队中</b>"
        host["pending"][0]["code"] = "0394"
        save.click()
        expect(loc("#mobileNote")).to_contain_text("新的主会话")
        expect(loc("#mobileNote")).to_contain_text("codex resume")
        assert calls[-2]["notifications"] and calls[-2]["tasks"] and calls[-2]["native"] and calls[-1]["action"] == "status"
        expect(quick).to_be_visible()
        expect(loc("#mobilePending")).to_contain_text("0394")
        expect(loc("#mobilePending")).not_to_contain_text("DEMO")
        expect(diagnostics).to_contain_text("微信任务")
        expect(diagnostics).to_contain_text("<b>排队中</b>")
        expect(diagnostics.locator("dd b")).to_have_count(0)
        native.uncheck()
        loc("#mobileRefresh").click()
        expect(save).to_be_enabled()
        expect(native).not_to_be_checked()
        expect(tasks).to_be_checked()
        persistent.uncheck()
        expect(wechat).not_to_be_checked()
        expect(wechat).to_be_disabled()
        expect(native).to_be_hidden()
        expect(tasks).to_be_hidden()
        # Switching tabs keeps unsaved changes and the scroll offset.
        loc("#tabs [data-panel=terminal]").click()
        expect(loc("#appSettings")).to_be_hidden()
        loc("#settingsTab").click()
        expect(persistent).not_to_be_checked()
        loc("#settingsMain").evaluate("el => el.scrollTop = el.scrollHeight")
        for button in ("#closeSettings", "#settingsDone", "#mobileSave"):
            expect(loc(button)).to_be_in_viewport()
        page.once("dialog", lambda d: d.dismiss())
        loc("#settingsDone").click()
        expect(persistent).not_to_be_checked()
        page.once("dialog", lambda d: d.accept())
        loc("#mobileClose").click()
        loc("#termMobile").click()
        expect(wechat).to_be_checked()
        expect(native).to_be_checked()
        expect(tasks).to_be_checked()
        expect(diagnostics.locator("dl")).to_be_hidden()
        expect(loc("#mobileSetup ol")).to_be_hidden()
        expect(quick).to_be_visible()
        tasks.uncheck()
        expect(receipts).to_be_hidden()
        expect(receipts).not_to_be_checked()
        loc("#mobileRefresh").click()
        expect(save).to_be_enabled()
        expect(tasks).not_to_be_checked()
        native.uncheck()
        save.click()
        expect(loc("#mobileNote")).to_contain_text("/hooks")
        assert not calls[-2]["native"] and not host["native"] and not host["tasks"]
        native.check()
        tasks.check()
        host.update(enabled=False, native=False, tasks=False)
        loc("#mobileRefresh").click()
        expect(wechat).not_to_be_checked()
        expect(native).to_be_hidden()
        expect(tasks).to_be_hidden()
        wechat.check()
        expect(native).not_to_be_checked()
        expect(tasks).not_to_be_checked()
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
        expect(loc("#appSettings #termMobile")).to_be_focused()
        loc("#closeSettings").click()
        loc('#tabs [data-panel="server"]').click()
        print("PASS mobile settings, QR, verification, repair, diagnostics, quick approvals, tasks and revocation")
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

    probe = "http://" + target.netloc + "/api/remote/codex-status"
    assert page.request.post(probe, data=obj).status == 403
    assert page.request.post(probe, data=dict(obj, host="wrong"), headers=headers).status == 400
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
