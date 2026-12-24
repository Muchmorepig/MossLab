"""Project-scoped history, real Linux writer locks and simultaneous SSH PTYs."""
from contextlib import closing, contextmanager
import fcntl
import os
from pathlib import Path
import shlex
import sqlite3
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
while IFS= read -r text; do echo "received-$text"; done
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
        prefix = (f"env -u CODEX_SQLITE_HOME SHELL=/bin/sh PATH={shlex.quote(directory)}:/usr/bin:/bin "
                  f"CODEX_HOME={shlex.quote(directory)} ")
        with (locks / (thread + ".lock")).open("xb") as handle:
            fcntl.flock(handle, fcntl.LOCK_EX | fcntl.LOCK_NB)
            try:
                wrapper.write_text(
                    '#!/bin/bash\nargs=("$@")\n'
                    f'args[-1]={shlex.quote(prefix)}"${{args[-1]}}"\n'
                    f'exec /usr/bin/ssh -F {shlex.quote(str(tmp / "ssh_config"))} "${{args[@]}}"\n'
                )
                yield thread, handle
            finally:
                wrapper.write_bytes(original)


def check_center(page, url, project, tmp):
    base, headers, projects = context(url)
    current = projects["我的目录"]
    body = dict(project=current["id"], host=current["host"], root=str(project))
    assert request(base, ENDPOINT, body, {"Origin": base})[0] == 403
    assert request(base, ENDPOINT, body, dict(headers, Origin="https://example.invalid"))[0] == 403
    for stale in (dict(body, host="stale"), dict(body, root=str(project.parent))):
        assert request(base, ENDPOINT, stale, headers)[0] == 400

    with isolated_codex(tmp, project) as (thread, lock):
        page.locator("#terminalTab").click()
        # The previous SSH probe may have cached a missing Codex.
        page.locator("#termStartSettings").click()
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
        # Leave the file in place to distinguish a live owner from an old file.
        fcntl.flock(lock, fcntl.LOCK_UN)
        page.locator("#centerRefresh").click()
        expect(row).to_have_attribute("data-locked", "false", timeout=20000)
        page.locator("#centerClose").click()
        expect(center).to_be_hidden()
        print("PASS SSH session diagnostics, scoped history, writer lock and release")
        fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
        check_parallel(page, center, row, thread)
    print("PASS independent Codex PTYs, locked thread fork, rename, focus, Shell and close")


def check_parallel(page, center, row, thread):
    visible = page.locator("#termScreen .term-surface:not([hidden])")
    rows = visible.locator(".xterm-rows")
    field = visible.locator("textarea")
    screens = page.locator("#termScreen .xterm")

    def enter(text):
        expect(field).to_be_focused()
        page.keyboard.type(text)
        page.keyboard.press("Enter")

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
