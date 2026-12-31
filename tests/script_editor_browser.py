"""End-to-end editor smoke test using the release binary and an isolated local PTY."""
from pathlib import Path
import subprocess
import tempfile

from playwright.sync_api import expect, sync_playwright
from local_terminal import EXE, fixture


def check(page, link, folder):
    errors = []
    page.on("pageerror", lambda error: errors.append(str(error)))
    path = folder / "plot.py"
    path.write_bytes(b'\xef\xbb\xbfprint(1)\r\n')
    page.goto(link)
    get = page.locator
    expect(get("#mtLocal")).to_have_attribute("aria-pressed", "true")
    get("#mtLocal").click()
    expect(get("#mtConnect")).to_be_enabled()
    get("#mtRoot").fill(str(folder))
    get("#mtConnect").click()
    entry = get("#tree .remote-open").filter(has_text="plot.py")
    entry.click()
    source = get(".mt-script-source")
    expect(source).to_have_value("print(1)\n")
    expect(get(".mt-script-save")).to_be_disabled()
    source.fill("print(2)\n")
    assert page.evaluate("remoteFiles.hasDraft()")
    page.once("dialog", lambda d: d.dismiss())
    get("#fileClose").click()
    expect(source).to_have_value("print(2)\n")
    page.once("dialog", lambda d: d.dismiss())
    get(".mt-script-run").click()
    assert path.read_bytes() == b'\xef\xbb\xbfprint(1)\r\n'
    source.press("Control+s")
    expect(get(".mt-script-status")).to_have_text("已保存")
    assert path.read_bytes() == b'\xef\xbb\xbfprint(2)\r\n'
    assert not page.evaluate("remoteFiles.hasDraft()")
    source.fill('print("SCRIPT_MARKER")\n')
    prompts = []

    def accept(dialog):
        prompts.append(dialog.message)
        dialog.accept()

    page.once("dialog", accept)
    page.set_viewport_size({"width": 670, "height": 720})
    source.press("Control+Enter")
    expect(get("#termScreen")).to_contain_text("SCRIPT_MARKER", timeout=15000)
    expect(source).to_be_hidden()
    get("#mtScriptBack").click()
    expect(source).to_be_focused()
    assert "本机" in prompts[0] and str(path) in prompts[0]
    assert path.read_bytes() == b'\xef\xbb\xbfprint("SCRIPT_MARKER")\r\n'
    source.fill('print("stale")')
    path.write_text('print("newer")\n')
    page.once("dialog", accept)
    get(".mt-script-run").click()
    expect(get("#fileHint")).to_contain_text("草稿已保留")
    assert path.read_text() == 'print("newer")\n'
    assert page.evaluate("remoteFiles.hasDraft()")
    page.once("dialog", accept)
    get("#fileClose").click()
    assert not page.evaluate("remoteFiles.hasDraft()")
    # The 670px workspace uses a drawer. Reopen it like a user would.
    expect(get("#projectFiles")).to_be_hidden()
    get("#mtTree").click()
    expect(get("#projectFiles")).to_be_visible()
    get("#tree .remote-open").filter(has_text="report.txt").click()
    expect(get("#fileView")).to_contain_text("LOCAL_MARKER")
    assert not errors, errors


if __name__ == "__main__":
    with tempfile.TemporaryDirectory() as tmp, sync_playwright() as pw:
        folder, env = fixture(Path(tmp).resolve())
        with subprocess.Popen([EXE, "--mossterm", "--port", "0"], env=env,
                              stdout=subprocess.PIPE, encoding="utf-8") as proc:
            try:
                proc.stdout.readline()
                url = proc.stdout.readline().strip().split()[-1]
                browser = pw.chromium.launch(channel="chrome", args=["--no-sandbox"])
                try:
                    check(browser.new_page(), url, folder)
                finally:
                    browser.close()
                assert not (Path(tmp) / "unexpected-ssh").exists()
            finally:
                proc.terminate()
                proc.wait(timeout=10)
    print("PASS local script edit, save, confirm, real PTY, conflict and draft protection")
