"""Multiple real SSH PTYs with a deterministic, offline Codex stand-in on Linux."""
from contextlib import contextmanager
from pathlib import Path
import shlex

from playwright.sync_api import expect
from terminal_browser import close_session


@contextmanager
def mock_codex(tmp):
    # Change only this fixture's ssh wrapper. The application still goes through
    # /usr/bin/ssh, sshd, the shipped remote_pty.py and an interactive shell.
    codex = tmp / "codex"
    codex.write_text(r"""#!/bin/sh
set -eu
if [ "$1" = "--help" ]; then echo '  --no-daemon'; exit; fi
case " $* " in *" --no-daemon "*) ;; *) exit 2 ;; esac
echo codex-ready
for turn in 1 2; do
    while [ ! -e ".approval-$turn" ]; do sleep .05; done
    printf '\033]7501;state=blocked:app=codex:kind=permission\007'
    printf 'request-%d?\n' "$turn"
    read -r answer
    printf 'received-%d-%s\n' "$turn" "$answer"
    printf '\033]7501;state=done:app=codex\007'
done
read -r unused
""")
    codex.chmod(0o700)
    wrapper = tmp / "ssh"
    original = wrapper.read_bytes()
    prefix = f"env SHELL=/bin/sh PATH={shlex.quote(str(tmp))}:/usr/bin:/bin "
    try:
        wrapper.write_text(
            '#!/bin/bash\nargs=("$@")\n'
            f'args[-1]={shlex.quote(prefix)}"${{args[-1]}}"\n'
            f'exec /usr/bin/ssh -F {shlex.quote(str(tmp / "ssh_config"))} "${{args[@]}}"\n'
        )
        yield
    finally:
        wrapper.write_bytes(original)
        codex.unlink()


def check_dual(page, project_path, tmp):
    project = Path(project_path)
    visible = page.locator("#termScreen .term-surface:not([hidden])")
    rows = visible.locator(".xterm-rows")
    codex = page.locator("#termTabCodex")
    shell = page.locator("#termTabShell")
    shells = page.locator("#termTabs [data-kind=shell]")
    second = shells.nth(1)
    sockets = []

    def observe(socket):
        sockets.append(socket)

    page.on("websocket", observe)

    def enter(text):
        expect(visible.locator("textarea")).to_be_focused()
        page.keyboard.type(text)
        page.keyboard.press("Enter")

    def reply(turn):
        page.keyboard.press("Control+Alt+j")
        expect(codex).to_have_attribute("aria-pressed", "true")
        expect(rows).to_contain_text(f"request-{turn}?")
        expect(rows).not_to_contain_text("shell-one")
        expect(rows).not_to_contain_text("shell-two")
        enter("decline")
        expect(rows).to_contain_text(f"received-{turn}-decline")
        expect(page.locator("#termAlert")).to_be_hidden()
        expect(page.locator("#termLatest")).to_be_hidden()

    with mock_codex(tmp):
        page.locator("#termCodex").click()
        expect(rows).to_contain_text("codex-ready", timeout=25000)
        shell.click()
        expect(shell).to_have_attribute("aria-pressed", "true")
        expect(page.locator("#termState")).to_have_text("已连接", timeout=25000)
        expect(page.locator("#termScreen .xterm")).to_have_count(2)
        enter("ml=one; echo shell-$ml")
        expect(rows).to_contain_text("shell-one")
        page.locator("#termNewShell").click()
        expect(shells).to_have_count(2)
        expect(second).to_have_attribute("aria-pressed", "true")
        expect(page.locator("#termState")).to_have_text("已连接", timeout=25000)
        expect(page.locator("#termScreen .xterm")).to_have_count(3)
        enter("ml=two; echo shell-$ml; touch .approval-1")
        expect(rows).to_contain_text("shell-two")
        expect(rows).not_to_contain_text("shell-one")
        expect(page.locator("#termAlert")).to_contain_text("待确认")
        expect(visible.locator("textarea")).to_be_focused()
        expect(rows).not_to_contain_text("codex-ready")
        reply(1)

        shell.click()
        expect(rows).to_contain_text("shell-one")
        expect(rows).not_to_contain_text("shell-two")
        codex.click()
        expect(rows).to_contain_text("received-1-decline")
        second.click()
        expect(rows).to_contain_text("shell-two")
        page.locator('[data-panel="server"]').click()
        page.locator("#tree").get_by_role("button", name="review.md", exact=True).click()
        view = page.locator("#fileView")
        expect(view.locator("h1")).to_have_text("Review", timeout=15000)
        view.evaluate("v => {v.scrollTop=360; v.focus()}")
        (project / ".approval-2").touch()
        expect(page.locator("#termPeekState")).to_contain_text("待确认")
        expect(view).to_be_focused()
        reply(2)
        expect(view).to_be_visible()
        assert view.evaluate("v=>v.scrollTop") == 360
        page.locator("#terminalTab").click()
        expect(codex).to_have_attribute("aria-pressed", "true")
        page.once("dialog", lambda d: d.accept())
        page.locator("#termStop").click()
        expect(second).to_have_attribute("aria-pressed", "true")
        expect(page.locator("#termScreen .xterm")).to_have_count(2)
        enter("echo surviving-$ml")
        expect(rows).to_contain_text("surviving-two")
        page.keyboard.press("Control+Alt+k")
        expect(shell).to_have_attribute("aria-pressed", "true")
        enter("echo surviving-$ml")
        expect(rows).to_contain_text("surviving-one")
        page.once("dialog", lambda d: d.accept())
        page.locator("#termStop").click()
        expect(page.locator("#termScreen .xterm")).to_have_count(1)
        expect(rows).to_contain_text("surviving-two")
        enter("echo remaining-$ml")
        expect(rows).to_contain_text("remaining-two")
        assert len(sockets) == 3
        close_session(page)
        expect(page.locator("#termStart")).to_be_visible()
    page.remove_listener("websocket", observe)
    print("PASS independent SSH shells and Codex, background approvals, Markdown and targeted close")
