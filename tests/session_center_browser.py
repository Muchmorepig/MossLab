"""Project-scoped history, real Linux writer locks and simultaneous SSH PTYs."""
from contextlib import closing, contextmanager
import fcntl
import os
from pathlib import Path
import shlex
import shutil
import sqlite3
import subprocess
import tempfile
import time
import uuid

from playwright.sync_api import expect
from native_smoke import request
from search_browser import context


ENDPOINT = "/api/remote/codex-sessions"


@contextmanager
def isolated_codex(tmp, project):
    # Only the disposable test ssh wrapper is modified. Never inspect the user's
    # real Codex history or launch a real model, even on a provisioned runner.
    with tempfile.TemporaryDirectory(dir=tmp) as directory:
        home = Path(directory)
        binary = home / "codex"
        binary.write_text("""#!/bin/sh
if [ "$1" = "--help" ]; then echo '  --no-daemon'; exit; fi
echo "center-ready-$MOSSLAB_LANE"
while [ "$#" -gt 1 ]; do
    if [ "$1" = fork ]; then echo "forked-$2"; break; fi
    shift
done
while IFS= read -r text; do
    case "$text" in
        history-test)
            echo '<em>tmux-early-output</em>'
            echo '  > Group A > 0'
            echo '  > report.md'
            echo '  >'
            echo '  > Group B'
            echo 'n >= 1'
            echo '  > out.txt'
            echo '  >> log.txt'
            echo 'review (notes.md#L3)'
            printf '\\033[1;4;31mstyled-text\\033[0m\\n'
            echo '## Markdown heading'
            echo '**Strong** and `inline` [Review](notes.md#L3)'
            echo '```sh'
            echo 'echo **literal**'
            echo '```'
            seq -f 'tmux-line-%03g' 1 180
            echo tmux-tail ;;
        /exit) exit 0 ;;
        *) echo "received-$text" ;;
    esac
done
""")
        binary.chmod(0o700)
        thread = str(uuid.uuid4())
        with closing(sqlite3.connect(home / "state_5.sqlite")) as db, db:
            db.execute("CREATE TABLE threads (id TEXT PRIMARY KEY, title TEXT, cwd TEXT, "
                       "updated_at INTEGER, archived INTEGER, source TEXT)")
            for tid, title, path in ((thread, "地钱 <em>PCA</em>", project),
                                     (str(uuid.uuid4()), "其他课题", project.parent)):
                db.execute("INSERT INTO threads VALUES (?,?,?,?,0,'cli')",
                           (tid, title, str(path), int(time.time())))
        locks = home / "thread-writer-locks"
        locks.mkdir(mode=0o700)
        wrapper = tmp / "ssh"
        original = wrapper.read_bytes()
        quoted = shlex.quote(directory)
        prefix = (f"env -u CODEX_SQLITE_HOME SHELL=/bin/sh PATH={quoted}:/usr/bin:/bin "
                  f"HOME={quoted} CODEX_HOME={quoted} TMUX_TMPDIR={quoted} ")
        with (locks / (thread + ".lock")).open("xb") as handle:
            fcntl.flock(handle, fcntl.LOCK_EX | fcntl.LOCK_NB)
            try:
                wrapper.write_text(
                    '#!/bin/bash\nargs=("$@")\n'
                    f'args[-1]={shlex.quote(prefix)}"${{args[-1]}}"\n'
                    f'exec /usr/bin/ssh -F {shlex.quote(str(tmp / "ssh_config"))} "${{args[@]}}"\n'
                )
                yield thread, handle, home
            finally:
                wrapper.write_bytes(original)


def check_center_layout(page, center):
    root = page.locator("html")
    original, previous_theme = page.viewport_size, root.get_attribute("data-theme")
    backgrounds = set()
    try:
        page.mouse.move(0, 0)
        for width, theme in ((1280, "light"), (1280, "dark"), (510, "light"), (320, "dark"),
                             (760, "one-dark-pro"), (760, "night-flat"), (375, "clear-light")):
            page.set_viewport_size({"width": width, "height": 640})
            # Simulate themes without changing saved preferences in this SSH workflow.
            root.evaluate("(el,theme) => el.dataset.theme = theme", theme)
            colors = center.evaluate("""dialog => {
                const style = selector => getComputedStyle(dialog.querySelector(selector));
                const base = getComputedStyle(dialog);
                return [base.backgroundColor, style('.cc-top').backgroundColor,
                        base.color, style('#centerHeading').color, style('#centerRefresh').color];
            }""")
            # A global header rule used to paint the dark dialog's title bar white.
            backgrounds.add(colors[0])
            assert colors[0] == colors[1] and colors[2] == colors[3] == colors[4], (theme, colors)
            assert center.evaluate("""dialog => {
                const box = dialog.getBoundingClientRect();
                return box.left >= -1 && box.right <= innerWidth + 1 &&
                    [dialog, ...dialog.querySelectorAll('.cc-top, #centerScroll, .cc-history, article')]
                        .every(el => el.scrollWidth <= el.clientWidth + 1) &&
                    [...dialog.querySelectorAll('.cc-top button')].every(button => {
                        const b = button.getBoundingClientRect();
                        return button.contains(document.elementFromPoint(b.left+b.width/2, b.top+b.height/2));
                    });
            }"""), (width, theme)
        assert len(backgrounds) == 5, backgrounds
    finally:
        page.set_viewport_size(original)
        root.evaluate("""(el,theme) => {
            if (theme == null) delete el.dataset.theme;
            else el.dataset.theme = theme;
        }""", previous_theme)


def check_center(page, url, project, tmp):
    base, headers, projects = context(url)
    current = projects["我的目录"]
    body = dict(project=current["id"], host=current["host"], root=str(project))
    assert request(base, ENDPOINT, body, {"Origin": base})[0] == 403
    assert request(base, ENDPOINT, body, dict(headers, Origin="https://example.invalid"))[0] == 403
    for stale in (dict(body, host="stale"), dict(body, root=str(project.parent))):
        assert request(base, ENDPOINT, stale, headers)[0] == 400

    with isolated_codex(tmp, project) as (thread, lock, home):
        page.locator("#terminalTab").click()
        # The previous SSH probe may have cached a missing Codex.
        page.locator("#termStartSettings").click()
        expect(page.locator("#pref-general")).to_be_visible()
        page.locator("[data-pref=ssh]").click()
        page.locator("#termRecheckCodex").click()
        expect(page.locator("#termCodex")).to_be_enabled(timeout=20000)
        page.locator("#closeSettings").click()
        center = page.locator("#codexCenter")
        with page.expect_response(lambda r: r.url.endswith(ENDPOINT) and
                                  r.request.post_data_json.get("action", "inspect") == "inspect",
                                  timeout=20000) as result:
            page.locator("#termCenterStart").click()
        expect(center).to_be_visible()
        assert result.value.ok, result.value.status
        record, = result.value.json()["history"]
        assert record["id"] == thread and record["locked"] is True
        assert record["pid"] == os.getpid()
        row = center.locator(f"#centerHistory [data-thread='{thread}']")
        expect(row).to_have_attribute("data-locked", "true")
        expect(row.locator("[data-action=resume]")).to_be_disabled()
        expect(row).to_contain_text("PCA")
        expect(row.locator("em")).to_have_count(0)
        expect(center.locator("#centerScroll")).to_have_attribute("aria-busy", "false")
        expect(center.locator("#centerLive .cc-empty")).to_be_visible()
        check_center_layout(page, center)
        locked = center.locator("#centerLocked")
        locked.click()
        expect(locked).to_have_attribute("aria-pressed", "true")
        expect(row).to_be_visible()
        center.locator("#centerFilter").fill("没有匹配记录")
        expect(center.locator("#centerHistory .cc-empty")).to_be_visible()
        center.locator("#centerFilter").fill("")
        expect(row).to_be_visible()
        locked.click()
        print("PASS session center themes, narrow layout and occupancy filter")
        # Leave the file in place to distinguish a live owner from an old file.
        fcntl.flock(lock, fcntl.LOCK_UN)
        page.locator("#centerRefresh").click()
        expect(row).to_have_attribute("data-locked", "false", timeout=20000)
        page.locator("#centerClose").click()
        expect(center).to_be_hidden()
        check_managed_center(page, center)
        print("PASS SSH session diagnostics, scoped history, writer lock and release")
        fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
        page.context.grant_permissions(["clipboard-read", "clipboard-write"], origin=base)
        check_parallel(page, center, row, thread)
        page.context.clear_permissions()
        check_tmux_scrollback(page, base, headers, body, home)
    print("PASS independent Codex PTYs, locked thread fork, rename, focus, Shell and close")


def check_managed_center(page, center):
    """Exercise controls without a real agent, secrets, phone or model requests."""
    endpoint = "**" + ENDPOINT
    generation = "fixture-generation"
    initial_read = True
    tid = str(uuid.uuid4())
    turn = str(uuid.uuid4())
    writes = []
    queue = [dict(id="queued-1", text="<em>queued</em>")]
    lanes = [
        dict(lane=0, attached=True, wechat=True, managed=True, instance="main", generation=generation),
        dict(lane=1, attached=False, wechat=True, managed=True, instance="other", generation="second"),
    ]

    def fixture(route):
        nonlocal initial_read
        req = route.request.post_data_json
        action = req["action"]
        if action == "inspect":
            return route.fulfill(json=dict(names=["", "", "", "", ""], history=[], tmux=True,
                                           wechat=True, persistent=True, lanes=lanes))
        if action == "peek":
            assert req["instance"] == "other" and req["lane"] == 1
            return route.fulfill(json=dict(text="<em>read-only snapshot</em>"))
        if action == "summary":
            other = req["lane"] == 1
            return route.fulfill(json=dict(managed=True, generation="second" if other else generation,
                                           threadId=tid, turnId=turn, state="approval" if other else "running",
                                           queueCount=len(queue)))
        if action == "status":
            if initial_read:
                initial_read = False
                return route.fulfill(status=503, json=dict(error="暂时离线"))
            other = req["lane"] == 1
            return route.fulfill(json=dict(
                managed=True, generation="second" if other else generation, threadId=tid, turnId=turn,
                state="approval" if other else "running", queue=queue, canQueue=True,
                canSteer=not other, canInterrupt=True, plan="Check the report", diff="+ <b>test</b>",
                context="Example model", commands=[dict(command="du -sh results", exitCode=0)],
                results=["notes.md", "../outside.txt"]))
        assert req["lane"] == 0 and req["threadId"] == tid and req["generation"] == generation
        writes.append(req)
        if action == "cancel":
            assert req["queueId"] == "queued-1"
            queue.clear()
        elif action == "add":
            return route.fulfill(status=400, json=dict(error="操作结果未确认。"))
        else:
            assert action in ("interrupt", "steer") and req["turnId"] == turn
        return route.fulfill(json=dict(managed=True, generation=generation, threadId=tid, message="已接收"))

    page.route(endpoint, fixture)
    # Do not register the mock lanes for ongoing notifications after this dialog closes.
    page.evaluate("""() => {
        const api=window.projectTerminal.center;
        window.originalObserve=api.observe;
        api.observe=()=>{};
    }""")
    try:
        page.locator("#termCenterStart").click()
        expect(center.locator("#centerManaged")).to_be_enabled(timeout=20000)
        primary = center.locator("#centerLive [data-lane='0']")
        other = center.locator("#centerLive [data-lane='1']")
        expect(center.locator("#centerLive article").first).to_have_attribute("data-lane", "1")
        expect(other).to_contain_text("待审批")
        expect(other).to_contain_text("微信")
        # An independent native CLI may share a lane number with a detached
        # managed pane. Its controls and task state must remain separate.
        page.evaluate("""() => {
            const api=window.projectTerminal.center, snapshot=api.snapshot;
            window.originalSnapshot=snapshot;
            api.snapshot=()=>({...snapshot(),items:[{
              lane:1,ready:true,active:true,persistent:false,state:'普通就绪'
            }]});
            window.dispatchEvent(new Event('mosslab:codex-tabs'));
        }""")
        expect(other).to_have_count(2)
        native = other.filter(has_text="普通就绪")
        expect(native.locator("[data-action=focus]")).to_have_count(1)
        expect(native.locator("[data-action=status]")).to_have_count(0)
        expect(other.filter(has_text="待审批").locator("[data-action=close]")).to_have_count(0)
        page.evaluate("""() => {
            window.projectTerminal.center.snapshot=window.originalSnapshot;
            delete window.originalSnapshot;
            window.dispatchEvent(new Event('mosslab:codex-tabs'));
        }""")
        other.locator("[data-action=peek]").click()
        output = center.locator("#ccDisplay")
        expect(output).to_have_text("<em>read-only snapshot</em>")
        expect(output.locator("em")).to_have_count(0)
        expect(center.locator("#ccCompose")).to_be_hidden()
        primary.locator("[data-action=status]").click()
        expect(center.locator("#ccSummary")).to_contain_text("暂时离线")
        expect(center.locator("#ccInterrupt")).to_be_disabled()
        expect(output).to_contain_text("<em>queued</em>", timeout=12000)
        assert not writes
        expect(output.locator("em")).to_have_count(0)
        for tab, expected in (("plan", "Check the report"), ("commands", "退出码 0"),
                              ("context", "Example model"), ("diff", "+ <b>test</b>"), ("results", "notes.md")):
            center.locator(f"#ccTabs [data-action={tab}]").click()
            expect(output).to_contain_text(expected)
        expect(output.locator("[data-action=preview]")).to_have_count(1)
        check_center_layout(page, center)
        center.locator("#ccTabs [data-action=queue]").click()
        page.once("dialog", lambda d: d.accept())
        output.locator("[data-action=cancel]").click()
        expect(output).to_contain_text("暂无排队任务")
        draft = center.locator("#ccDraft")
        draft.fill("只修改图例")
        center.locator("#ccSteer").click()
        expect(draft).to_have_value("")
        page.once("dialog", lambda d: d.accept())
        center.locator("#ccInterrupt").click()
        expect(center.locator("#ccReload")).to_be_enabled()
        draft.fill("保留原始数据")
        center.locator("#ccAdd").click()
        expect(center.locator("#ccMessage")).to_contain_text("操作结果未确认")
        expect(draft).to_have_value("保留原始数据")
        # An in-flight draft must never follow the next turn or a replacement thread.
        turn = str(uuid.uuid4())
        center.locator("#ccReload").click()
        expect(center.locator("#ccReload")).to_be_enabled()
        expect(center.locator("#ccSteer")).to_be_disabled()
        tid = str(uuid.uuid4())
        center.locator("#ccReload").click()
        expect(center.locator("#ccSummary")).to_contain_text("已停止控制")
        expect(center.locator("#ccAdd")).to_be_disabled()
        assert [w["action"] for w in writes] == ["cancel", "steer", "interrupt", "add"]
        draft.fill("")
        center.locator("#centerClose").click()
        expect(center).to_be_hidden()
    finally:
        page.unroute(endpoint, fixture)
        page.evaluate("""() => {
            window.projectTerminal.center.observe=window.originalObserve;
            delete window.originalObserve;
        }""")
    print("PASS managed task controls, read-only snapshot, safe content and stale identity checks")


def check_excerpt(page, selection, source):
    draft = page.locator("#chatInput")
    before = draft.input_value()
    panel = page.locator("#termExcerpt")
    expect(panel).to_have_accessible_name("摘录到对话草稿")
    panel.click()
    expect(draft).to_be_focused()
    after = draft.input_value()
    assert after.startswith(before)
    appended = after[len(before):].strip()
    assert appended.startswith("终端摘录 · " + source + "\n```text\n")
    assert appended.split("\n", 2)[2].removesuffix("\n```").strip() == selection
    draft.fill(before)
    page.locator("#terminalTab").click()


def check_parallel(page, center, row, thread):
    visible = page.locator("#termScreen .term-surface:not([hidden])")
    rows = visible.locator(".xterm-rows")
    field = visible.locator("textarea")
    screens = page.locator("#termScreen .xterm")

    def enter(text):
        expect(field).to_be_focused()
        page.keyboard.type(text)
        page.keyboard.press("Enter")

    def drag_output(marker):
        target = rows.locator(":scope > div").filter(has_text=marker).last
        expect(target).to_be_visible()
        box = target.bounding_box()
        x, y = box["x"] + 1, box["y"] + box["height"]/2
        page.mouse.move(x, y)
        page.mouse.down()
        page.mouse.move(x + 160, y, steps=8)
        page.mouse.up()
        expect(page.locator("#termCopyStatus")).to_be_visible()
        expect(page.locator("#termCopyStatus")).to_have_text("已复制")
        assert page.evaluate("navigator.clipboard.readText()").strip() == marker
        page.evaluate("navigator.clipboard.writeText('unchanged')")
        check_excerpt(page, marker, "Codex 2" if marker == "received-beta" else "Shell 1")
        page.mouse.click(x, y)
        assert page.evaluate("navigator.clipboard.readText()") == "unchanged"

    def close(remaining):
        expect(field).to_be_focused()
        page.once("dialog", lambda d: d.accept())
        page.keyboard.press("Control+Alt+w")
        expect(screens).to_have_count(remaining)

    for count, name in enumerate(("alpha", "beta"), 1):
        if count == 1:
            page.keyboard.press("Control+Alt+m")
        else:
            page.locator("#termCenter").click()
        expect(center).to_be_visible()
        page.locator("#centerNew").click(timeout=20000)
        expect(center).to_be_hidden()
        expect(screens).to_have_count(count)
        expect(rows).to_contain_text(f"center-ready-{count - 1}", timeout=25000)
        enter(name)
        expect(rows).to_contain_text("received-" + name)
    expect(rows).not_to_contain_text("received-alpha")
    drag_output("received-beta")

    # The mock receives a real CLI subcommand, never keystrokes in a running pane.
    page.keyboard.press("Control+Alt+m")
    expect(row).to_have_attribute("data-locked", "true", timeout=20000)
    row.locator("[data-action=fork]").click()
    expect(center).to_be_hidden()
    expect(screens).to_have_count(3)
    expect(rows).to_contain_text("center-ready-2", timeout=25000)
    expect(rows).to_contain_text("forked-" + thread)
    close(2)

    page.keyboard.press("Control+Alt+t")
    expect(screens).to_have_count(3)
    expect(page.locator("#termState")).to_have_text("已连接", timeout=25000)
    enter("marker=gamma; echo shell-$marker")
    expect(rows).to_contain_text("shell-gamma")
    drag_output("shell-gamma")
    page.keyboard.press("Control+Alt+m")
    secondary = center.locator("#centerLive [data-lane='1']")
    secondary.locator("[data-action=rename]").click()
    page.locator("#centerName").fill("分析乙")
    with page.expect_response(lambda r: r.url.endswith(ENDPOINT) and
                              r.request.post_data_json.get("action") == "rename") as saved:
        page.locator("#centerName").press("Enter")
    assert saved.value.ok and saved.value.json()["names"][1] == "分析乙"
    expect(secondary).to_contain_text("分析乙")
    secondary.locator("[data-action=focus]").click()
    expect(center).to_be_hidden()
    expect(rows).to_contain_text("received-beta")
    page.keyboard.press("Control+Alt+0")
    expect(rows).to_contain_text("received-alpha")
    expect(rows).not_to_contain_text("received-beta")
    page.keyboard.press("Control+Alt+k")
    expect(rows).to_contain_text("received-beta")
    close(2)
    page.keyboard.press("Control+Alt+1")
    enter("echo preserved-$marker")
    expect(rows).to_contain_text("preserved-gamma")
    page.keyboard.press("Control+Alt+0")
    enter("alive")
    expect(rows).to_contain_text("received-alive")
    close(1)
    close(0)
    expect(page.locator("#termStart")).to_be_visible()


def check_history_copy(page, history, base):
    page.context.grant_permissions(["clipboard-read", "clipboard-write"], origin=base)
    mode = page.locator("#termHistoryMode")
    expect(history).to_have_attribute("data-mode", "reading")
    expect(history.locator(".history-heading")).to_have_text("Markdown heading")
    expect(history.locator("strong")).to_have_text("Strong")
    expect(history.locator("code")).to_have_text("inline")
    expect(history.locator(".history-code")).to_have_text("echo **literal**")
    expect(history.get_by_role("link", name="Review", exact=True)).to_be_attached()
    styled = history.locator("span").filter(has_text="styled-text").last
    expect(styled).to_have_css("font-weight", "700")
    expect(styled).to_have_css("text-decoration-line", "underline")
    expect(history.locator(".history-quote").first).to_have_text("Group A > 0")
    # Finish on a linked filename without opening it. Copy the preceding
    # quote as well, stripping both marks and keeping the inline comparison.
    height = history.evaluate("el=>{el.scrollTop=0; return parseFloat(getComputedStyle(el).lineHeight)}")
    link = history.get_by_role("link", name="report.md", exact=True)
    box = link.bounding_box()
    y = box["y"] + box["height"]/2
    page.mouse.move(history.bounding_box()["x"] + 1, y - height)
    page.mouse.down()
    page.mouse.move(box["x"] + box["width"] - 1, y, steps=8)
    page.mouse.up()
    expect(page.locator("#termCopyStatus")).to_be_visible()
    expect(page.locator("#termCopyStatus")).to_have_text("已复制")
    assert page.evaluate("navigator.clipboard.readText()") == "Group A > 0\nreport.md"
    check_excerpt(page, "Group A > 0\nreport.md", "Codex · tmux 历史")
    expect(history).to_be_visible()
    before = history.evaluate("el=>el.scrollTop")
    mode.click()
    expect(history).to_have_attribute("data-mode", "source")
    expect(history).to_have_js_property("scrollTop", before)
    original = history.text_content()
    assert "**Strong** and `inline` [Review](notes.md#L3)" in original
    assert "\x1b" not in original
    for chord, start, stop, expected in [
        ("Control+c", "  > Group A", "Group B", "Group A > 0\nreport.md\n\nGroup B"),
        ("Control+Shift+c", "> 0", "Group B", "> 0\nreport.md\n\nGroup B"),
        ("Control+c", "  > report", "report", "report"),
        ("Control+c", "n >=", "log.txt", "n >= 1\n  > out.txt\n  >> log.txt"),
    ]:
        history.evaluate("""(view,[start,stop])=>{
            view.focus({preventScroll:true});
            const walker=document.createTreeWalker(view,NodeFilter.SHOW_TEXT);
            const range=document.createRange();
            const left=view.textContent.indexOf(start), right=view.textContent.indexOf(stop,left)+stop.length;
            if (left<0 || right<=left) throw Error('missing copy fixture');
            let offset=0, node;
            while ((node=walker.nextNode())) {
                const end=offset+node.length;
                if (offset<=left && left<end) range.setStart(node,left-offset);
                if (right<=end) { range.setEnd(node,right-offset); break; }
                offset=end;
            }
            window.getSelection().removeAllRanges();
            window.getSelection().addRange(range);
        }""", [start, stop])
        page.keyboard.press(chord)
        page.wait_for_function("async expected=>await navigator.clipboard.readText()===expected", arg=expected)
    assert history.text_content() == original
    mode.click()
    expect(history).to_have_attribute("data-mode", "reading")
    expect(history).to_be_focused()


def check_tmux_scrollback(page, base, headers, body, home):
    """Exercise the real tmux alternate screen over the fixture's loopback SSH."""
    tmux = shutil.which("tmux", path="/usr/bin:/bin")
    if not tmux:
        print("SKIP persistent Codex scrollback (tmux not installed)")
        return

    def mobile(action, **options):
        response = page.request.post(base + "/api/remote/mobile", headers=headers,
                                     data=dict(body, action=action, **options))
        assert response.ok, response.status
        return response.json()

    surface = page.locator("#termScreen .term-surface:not([hidden])")
    rows = surface.locator(".xterm-rows")
    history = surface.locator(".term-history")
    latest = page.locator("#termLatest")

    def enter(text):
        expect(surface.locator("textarea")).to_be_focused()
        page.keyboard.type(text)
        page.keyboard.press("Enter")

    def scroll_up():
        surface.locator(".xterm-screen").hover()
        page.mouse.wheel(0, -1500)
        expect(history).to_be_visible(timeout=15000)
        expect(history).to_contain_text("<em>tmux-early-output</em>", timeout=15000)
        expect(history.locator("em")).to_have_count(0)
        expect(latest).to_be_visible()
        assert history.evaluate("el => el.scrollHeight > el.clientHeight")

    original = mobile("prefs")
    assert not original["wechat"]
    try:
        mobile("save", persistent=True, wechat=False)
        page.locator("#termCodex").click()
        expect(page.locator("#termState")).to_have_text("已连接 · tmux", timeout=25000)
        expect(rows).to_contain_text("center-ready-0", timeout=25000)
        enter("history-test")
        expect(rows).to_contain_text("tmux-tail")
        expect(rows).not_to_contain_text("tmux-early-output")
        scroll_up()
        check_history_copy(page, history, base)
        history.evaluate("el=>window.getSelection().removeAllRanges()")
        source = history.get_by_role("link", name="notes.md#L3", exact=True)
        source.scroll_into_view_if_needed()
        before = history.evaluate("el=>el.scrollTop")
        source.click()
        expect(page.locator("#fileQuickPreview")).to_be_hidden()
        expect(page.locator("#reviewDocument pre mark")).to_have_text("**预览**", timeout=15000)
        page.keyboard.press("Escape")
        expect(history).to_be_focused()
        expect(history).to_have_js_property("scrollTop", before)
        page.context.clear_permissions()
        latest.click()
        expect(history).to_be_hidden()
        expect(latest).to_be_hidden()
        enter("after-click")
        expect(rows).to_contain_text("received-after-click")
        # A second gesture can arrive within the relay rate limit.
        scroll_up()
        history.hover()
        page.mouse.wheel(0, 100_000)
        expect(history).to_be_hidden()
        expect(latest).to_be_hidden()
        enter("after-wheel")
        expect(rows).to_contain_text("received-after-wheel")
        enter("/exit")
        expect(page.locator("#termState")).to_have_attribute("data-state", "closed", timeout=15000)
        if page.locator("#termRestore").is_visible():
            page.locator("#termRestore").click()
        page.locator("#termCloseCodex").click()
        expect(page.locator("#termScreen .xterm")).to_have_count(0)
    finally:
        try:
            # Only this fake Codex's private socket directory, even on failure.
            for sock in home.glob("tmux-*/mosslab-*"):
                if sock.is_socket():
                    subprocess.run([tmux, "-S", str(sock), "kill-server"], capture_output=True, timeout=5)
        finally:
            restored = mobile("save", **original)
            assert restored == original
    print("PASS real tmux styles, Markdown, source toggle, selection, latest button, wheel return and live input")
