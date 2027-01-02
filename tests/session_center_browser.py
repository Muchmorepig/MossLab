"""Project-scoped history, real Linux writer locks and simultaneous SSH PTYs."""
from contextlib import closing, contextmanager
import fcntl
import json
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
READER_TEXT = ("**ATAC[1]+**\n\n```python\nprint('地钱')\n```\n\n"
               "<img src=bad onerror=alert(1)>\n\n![image](https://example.invalid/private)")


def create_rollout(home, project, thread):
    folder = home / "sessions/2026/12/25"
    folder.mkdir(parents=True)
    rows = [dict(type="session_meta", payload=dict(cwd=str(project), id=thread, source="cli"))]
    for index in range(44):
        role = "user" if index % 2 == 0 else "assistant"
        text = {0: "earliest ATAC[1]+", 43: READER_TEXT}.get(index, f"message {index}")
        item = dict(type="input_text" if role == "user" else "output_text", text=text)
        rows.append(dict(type="response_item", timestamp="2026-12-25T01:00:00Z",
                         payload=dict(type="message", role=role, content=[item])))
    rows.append(dict(type="response_item", payload=dict(type="message", role="developer",
                                                       content="not-for-display")))
    path = folder / f"rollout-2026-12-25T12-00-00-{thread}.jsonl"
    path.write_text("".join(json.dumps(row) + "\n" for row in rows))


@contextmanager
def isolated_codex(tmp, project):
    # Only the disposable test ssh wrapper is modified. Never inspect the user's
    # real Codex history or launch a real model, even on a provisioned runner.
    with tempfile.TemporaryDirectory(dir=tmp) as directory:
        home = Path(directory)
        binary = home / "codex"
        # Make the foreground executable and raw TTY verifiable without
        # installing a real CLI or contacting an external service.
        native = home / "bin" / "codex"
        native.parent.mkdir()
        shutil.copy("/usr/bin/python3", native)
        driver = home / "driver.py"
        driver.write_text(r"""
import os, sys, termios, tty

def reply(s):
    os.write(1, (s + "\r\n").encode())

def input_line():
    line = bytearray()
    while True:
        c = os.read(0, 1)
        if c in (b"", b"\r", b"\n"):
            return line.decode()
        line.extend(c)

if "--help" in sys.argv:
    print("  --no-daemon")
    sys.exit()
saved = termios.tcgetattr(0)
try:
    tty.setraw(0)
    reply("center-ready-" + os.environ.get("MOSSLAB_LANE", "shell"))
    for op in ("fork", "resume"):
        if op in sys.argv:
            reply(op + "-" + sys.argv[sys.argv.index(op) + 1])
    while True:
        text = input_line()
        if text == "/exit":
            break
        if text != "history-test":
            reply("received-" + text)
            continue
        reply("<em>tmux-early-output</em>")
        reply("  > Group A > 0")
        reply("  > report.md")
        reply("review (notes.md#L3)")
        reply("\033[1;4;31mstyled-text\033[0m")
        reply("## Markdown heading")
        reply("**Strong** and `inline` [Review](notes.md#L3)")
        for i in range(180):
            reply("tmux-line-%03d" % i)
        reply("tmux-tail")
finally:
    termios.tcsetattr(0, termios.TCSANOW, saved)
""")
        binary.write_text(f'#!/bin/sh\nexec {shlex.quote(str(native))} -I {shlex.quote(str(driver))} "$@"\n')
        if tmux := shutil.which("tmux"):
            (home / "tmux").symlink_to(tmux)
        binary.chmod(0o700)
        thread = str(uuid.uuid4())
        create_rollout(home, project, thread)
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
        prefix = (f"env -u CODEX_SQLITE_HOME SHELL=/bin/bash PATH={quoted}:/usr/bin:/bin "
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


def check_reader(page, center, row, requests):
    # The locked thread is safe to read. It must not be possible to resume it.
    assert not requests
    center.locator("#centerFilter").fill("PCA")
    row.locator("[data-action=read]").click()
    reader = center.locator("#conversationReader")
    messages = reader.locator(".cr-message")
    expect(messages).to_have_count(40, timeout=20000)
    expect(reader.locator("#crLaunch [data-action=resume]")).to_be_disabled()
    expect(reader.locator("img,em,script")).to_have_count(0)
    expect(reader).not_to_contain_text("not-for-display")
    expect(messages.last.locator("pre code")).to_have_text("print('地钱')")
    messages.last.locator(".cr-copy").click()
    expect(messages.last.locator(".cr-copy")).to_have_text("已复制")
    assert page.evaluate("navigator.clipboard.readText()") == READER_TEXT
    # Search all pages, including the first message that has not been loaded.
    query = reader.locator("#crQuery")
    query.fill("atac[1]+")
    assert len(requests) == 1
    query.press("Enter")
    expect(reader.locator("mark")).to_have_count(2, timeout=20000)
    expect(messages.first).to_contain_text("earliest")
    reader.locator("#crNext").click()
    expect(messages.last).to_have_attribute("aria-current", "true")
    reader.locator("#crPrev").click()
    expect(messages.first).to_have_attribute("aria-current", "true")
    original = page.viewport_size
    try:
        page.set_viewport_size(dict(width=320, height=600))
        assert reader.evaluate("""root => [root,...root.querySelectorAll('.cr-top,.cr-toolbar,.cr-body')]
            .every(el => el.scrollWidth <= el.clientWidth + 1)""")
    finally:
        page.set_viewport_size(original)
    reader.locator("#crReset").click()
    expect(messages).to_have_count(40)
    assert len(requests) == 2
    reader.locator("#crEarlier").click()
    expect(messages).to_have_count(44, timeout=20000)
    expect(messages.first).to_contain_text("earliest")
    assert requests[-1]["before"]
    page.keyboard.press("Escape")
    expect(reader).to_be_hidden()
    expect(messages).to_have_count(0)
    expect(center.locator("#centerFilter")).to_have_value("PCA")
    expect(center.locator("#centerLocked")).to_have_attribute("aria-pressed", "true")
    center.locator("#centerFilter").fill("")
    print("PASS read-only conversation, paged SSH history, literal search, copy and resume guard")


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
        expect(page.locator("#termProbeResult")).to_contain_text("可使用 Codex", timeout=20000)
        expect(page.locator("#termCodex,#termResume,#termTabCodex")).to_have_count(0)
        page.locator("#closeSettings").click()
        center = page.locator("#codexCenter")
        reads = []

        def track_reads(event):
            if event.url.endswith(ENDPOINT) and event.post_data_json.get("action") == "transcript":
                reads.append(event.post_data_json)

        page.on("request", track_reads)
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
        page.context.grant_permissions(["clipboard-read", "clipboard-write"], origin=base)
        check_reader(page, center, row, reads)
        page.remove_listener("request", track_reads)
        locked.click()
        print("PASS session center themes, narrow layout and occupancy filter")
        # Leave the file in place to distinguish a live owner from an old file.
        fcntl.flock(lock, fcntl.LOCK_UN)
        page.locator("#centerRefresh").click()
        expect(row).to_have_attribute("data-locked", "false", timeout=20000)
        page.locator("#centerClose").click()
        expect(center).to_be_hidden()
        check_managed_center(page, center)
        check_legacy_shells(page, center)
        print("PASS SSH session diagnostics, scoped history, writer lock and release")
        check_parallel(page, center, row, thread, lock)
        page.context.clear_permissions()
        check_tmux_scrollback(page, base, headers, body, home)
    print("PASS scoped resume, locked thread fork, rename, focus, new Shell and close")


def check_legacy_shells(page, center):
    """Ending idle old shells never attaches, guesses a target or closes the center."""
    endpoint = "**" + ENDPOINT
    writes = []
    lanes = [
        dict(lane=i, instance=f"11-22-{100+i}-44", legacy=True, workspace=False,
             shell=True, attached=False, clients=0, canEndLegacy=not reason, endLegacyReason=reason)
        for i, reason in enumerate(("protected", "", "busy", "", ""))
    ]
    lanes[0]["wechat"] = True
    lanes.append(dict(lane=5, instance="11-22-105-44", workspace=True, shell=True,
                      legacy=False, attached=False, clients=0))

    def fixture(route):
        req = route.request.post_data_json
        if req["action"] == "inspect":
            return route.fulfill(json=dict(names=[], history=[], tmux=True, persistent=True,
                                           wechat=True, lanes=lanes))
        assert req["action"] == "endLegacy" and req["confirmed"] is True
        lane = req["lane"]
        assert lane in (1, 3, 4) and req["instance"] == f"11-22-{100+lane}-44"
        writes.append(lane)
        target = next(p for p in lanes if p["lane"] == lane)
        if lane == 3:  # A job started between the confirmation and the fresh server check.
            target.update(canEndLegacy=False, endLegacyReason="busy")
            return route.fulfill(json=dict(released=False, reason="busy"))
        lanes.remove(target)
        return route.fulfill(json=dict(released=True, reason=""))

    def row(lane):
        return center.locator(f"#centerLive [data-lane='{lane}']")

    previous = page.viewport_size
    page.route(endpoint, fixture)
    try:
        page.set_viewport_size({"width": 760, "height": 540})
        page.locator("#termCenterStart").click()
        batch = center.locator("#centerEndLegacy")
        expect(batch).to_be_enabled()
        expect(center.locator("[data-action=end-legacy]:enabled")).to_have_count(3)
        for lane in (0, 2, 5):
            expect(row(lane).locator("[data-action=end-legacy]:enabled")).to_have_count(0)
        expect(row(5).locator("[data-action=end]")).to_be_enabled()
        check_center_layout(page, center)
        center.locator("#centerFilter").fill("preserved")
        center.locator("#centerLocked").click()
        end = row(4).locator("[data-action=end-legacy]")
        page.once("dialog", lambda d: d.dismiss())
        end.click()
        expect(row(4)).to_be_visible()
        assert not writes
        scroll = center.locator("#centerScroll")
        assert scroll.evaluate("el => el.scrollTop") > 0
        page.once("dialog", lambda d: d.accept())
        end.click()
        expect(row(4)).to_have_count(0)
        expect(batch).to_be_enabled()
        assert writes == [4]
        assert scroll.evaluate("el => el.scrollTop") > 0
        page.once("dialog", lambda d: d.dismiss())
        batch.click()
        assert writes == [4]
        page.once("dialog", lambda d: d.accept())
        batch.click()
        expect(row(1)).to_have_count(0)
        expect(batch).to_be_hidden()
        expect(row(3).locator("[data-action=end-legacy]:enabled")).to_have_count(0)
        assert sorted(writes) == [1, 3, 4]
        for lane in (0, 2, 3, 5):
            expect(row(lane)).to_be_visible()
        expect(center.locator("#centerFilter")).to_have_value("preserved")
        expect(center.locator("#centerLocked")).to_have_attribute("aria-pressed", "true")
        center.locator("#centerClose").click()
        expect(center).to_be_hidden()
    finally:
        page.unroute(endpoint, fixture)
        page.set_viewport_size(previous)
    print("PASS individual and batch legacy cleanup, cancellation, task protection and center state")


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
        expect(center.locator("#centerManaged")).to_have_count(0)
        expect(center.locator("#centerNew")).to_contain_text("Shell")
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


def check_parallel(page, center, row, thread, lock):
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

    # Only explicit selected history may start a Codex process. Pass the
    # selected UUID as an argument, never as keystrokes to another shell.
    for count, (action, name) in enumerate((("resume", "alpha"), ("fork", "beta")), 1):
        if count == 2:
            fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
        page.keyboard.press("Control+Alt+m")
        expect(center).to_be_visible()
        expect(row).to_have_attribute("data-locked", str(count == 2).lower(), timeout=20000)
        expect(row.locator("[data-action=resume]")).to_be_enabled(enabled=count == 1)
        if action == "resume":
            row.locator("[data-action=read]").click()
            expect(center.locator(".cr-message")).to_have_count(40, timeout=20000)
            center.locator("#crLaunch [data-action=resume]").click()
        else:
            row.locator(f"[data-action={action}]").click()
        expect(center).to_be_hidden()
        expect(screens).to_have_count(count)
        expect(rows).to_contain_text(f"center-ready-{count - 1}", timeout=25000)
        expect(rows).to_contain_text(action + "-" + thread)
        enter(name)
        expect(rows).to_contain_text("received-" + name)
    expect(rows).not_to_contain_text("received-alpha")
    drag_output("received-beta")

    page.locator("#termCenter").click()
    page.locator("#centerNew").click()
    expect(center).to_be_hidden()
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
    page.locator('#termTabs [data-kind=codex][data-lane="0"]').click()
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


def check_tmux_scrollback(page, base, headers, body, home):
    """Run a CLI in a new persistent Shell and verify the native xterm buffer."""
    tmux = shutil.which("tmux")
    if not tmux:
        print("SKIP persistent Shell scrollback (tmux not installed)")
        return

    def mobile(action, **options):
        response = page.request.post(base + "/api/remote/mobile", headers=headers,
                                     data=dict(body, action=action, **options))
        assert response.ok, response.status
        return response.json()

    surface = page.locator("#termScreen .term-surface:not([hidden])")
    rows = surface.locator(".xterm-rows")
    tab = page.locator("#termTabShell")
    latest = page.locator("#termLatest")

    def enter(text):
        expect(surface.locator("textarea")).to_be_focused()
        page.keyboard.type(text)
        page.keyboard.press("Enter")

    def wheel_until(direction, marker):
        # xterm normalizes a wheel event to a small number of rows regardless
        # of its raw pixel magnitude. Exercise real wheel input to the target.
        surface.locator(".xterm-screen").hover()
        for step in range(240):
            page.mouse.wheel(0, direction * 140)
            if step % 6 == 5:
                visible = rows.inner_text().splitlines()
                if direction < 0 and marker in visible[:8]:
                    return
                if direction > 0 and latest.is_hidden() and marker in visible:
                    return

    def scroll_up():
        wheel_until(-1, "<em>tmux-early-output</em>")
        expect(rows).to_contain_text("<em>tmux-early-output</em>", timeout=15000)
        expect(rows.locator("em")).to_have_count(0)
        expect(rows).to_contain_text("## Markdown heading")
        expect(rows).to_contain_text("**Strong**")
        expect(page.locator(".term-history, #termHistoryMode")).to_have_count(0)
        expect(latest).to_be_visible()

    original = mobile("prefs")
    assert not original["wechat"]
    try:
        mobile("save", persistent=True, wechat=False)
        # Simulate a pre-upgrade preference in the disposable desktop DB.
        # No account, remote service, or messages are created for this check.
        dbfile = home.parent / "db" / "workspace.sqlite3"
        with closing(sqlite3.connect(dbfile)) as db, db:
            db.execute("UPDATE mobile_terminal SET wechat=1 WHERE project=?", (body["project"],))
        choices = []
        def keep_manual_commands(dialog):
            choices.append(dialog.message)
            dialog.dismiss()
        page.once("dialog", keep_manual_commands)
        page.locator("#termShell").click()
        expect(page.locator("#termState")).to_have_text("已连接 · tmux", timeout=25000)
        assert len(choices)==1 and "手动命令原样" in choices[0]
        assert mobile("prefs")["shellHook"] is False
        expect(page.locator("#termPasteImage")).to_have_js_property("hidden", True)
        enter("codex")
        expect(rows).to_contain_text("center-ready-0", timeout=25000)
        expect(tab).to_have_attribute("data-cli", "codex")
        enter("history-test")
        expect(rows).to_contain_text("tmux-tail")
        expect(rows).not_to_contain_text("tmux-early-output")
        scroll_up()
        # A normal click must neither navigate nor replace the scrollback.
        line = rows.locator(":scope > div").filter(has_text="review (notes.md#L3)")
        box = line.bounding_box()
        x, y = box["x"] + 112, box["y"] + box["height"]/2
        page.mouse.click(x, y)
        expect(page.locator("#reviewDocument")).to_be_hidden()
        page.keyboard.down("Control")
        try:
            page.mouse.click(x, y)
        finally:
            page.keyboard.up("Control")
        expect(page.locator("#reviewDocument pre mark")).to_have_text("**预览**", timeout=15000)
        page.keyboard.press("Escape")
        expect(surface.locator("textarea")).to_be_focused()
        expect(rows).to_contain_text("tmux-early-output")
        latest.click()
        expect(latest).to_be_hidden()
        enter("after-click")
        expect(rows).to_contain_text("received-after-click")
        scroll_up()
        wheel_until(1, "received-after-click")
        expect(latest).to_be_hidden()
        enter("after-wheel")
        expect(rows).to_contain_text("received-after-wheel")

        # Closing a busy persistent tab silently detaches. Reopen the exact
        # pane from the start page, without a trip to the session center.
        page.locator(".shell-close").click()
        expect(surface).to_have_count(0)
        page.locator("#termShell").click()
        expect(page.locator("#termState")).to_have_text("已连接 · tmux", timeout=25000)
        expect(rows).to_contain_text("received-after-wheel")
        center = page.locator("#codexCenter")
        page.keyboard.press("Control+Alt+m")
        pane = page.locator('#centerLive [data-lane="0"]')
        expect(pane).to_contain_text("主会话", timeout=15000)
        disconnect = pane.locator("[data-action=close]")
        expect(disconnect).to_have_text("断开")
        disconnect.click()
        expect(surface).to_have_count(0)
        expect(center).to_be_visible()
        expect(center.locator("#centerRefresh")).to_be_enabled(timeout=20000)
        if not pane.locator("[data-action=attach]:enabled").count():
            center.locator("#centerRefresh").click()
        pane.locator("[data-action=attach]").click()
        expect(page.locator("#termState")).to_have_text("已连接 · tmux", timeout=25000)
        expect(tab).to_have_attribute("data-cli", "codex")
        expect(rows).to_contain_text("received-after-wheel")
        enter("after-reconnect")
        expect(rows).to_contain_text("received-after-reconnect")
        enter("/exit")
        expect(page.locator("#termPasteImage")).to_have_js_property("hidden", True)
        enter("echo intact-$((4+5))")
        expect(rows).to_contain_text("intact-9")
        enter("exit")
        expect(page.locator("#termState")).to_have_attribute("data-state", "closed", timeout=15000)
        if page.locator("#termRestore").is_visible():
            page.locator("#termRestore").click()
        page.keyboard.press("Control+Alt+m")
        remove = pane.locator("[data-action=close]")
        expect(remove).to_have_text("移除记录")
        remove.click()
        expect(page.locator("#termScreen .xterm")).to_have_count(0)
        expect(center).to_be_visible()
        expect(center.locator("#centerLive .cc-empty")).to_be_visible(timeout=20000)
        center.locator("#centerClose").click()
    finally:
        try:
            # Only this fake Codex's private socket directory, even on failure.
            for sock in home.glob("tmux-*/mosslab-*"):
                if sock.is_socket():
                    subprocess.run([tmux, "-S", str(sock), "kill-server"], capture_output=True, timeout=5)
        finally:
            restored = mobile("save", **original)
            assert restored == original
    print("PASS real tmux native scrollback, Ctrl-click, latest, reconnect and live Shell after CLI exit")
