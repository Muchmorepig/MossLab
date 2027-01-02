"""Exercise the bundled fonts with a real xterm and an offline local PTY."""
from pathlib import Path
import subprocess
import tempfile

from playwright.sync_api import expect
from local_terminal import EXE, fixture


def check(page, url, folder):
    errors = []
    page.on("pageerror", lambda error: errors.append(str(error)))
    page.set_viewport_size({"width": 1400, "height": 860})
    page.goto(url)
    get = page.locator
    expect(get("#mtLocal")).to_have_attribute("aria-pressed", "true")
    get("#mtLocal").click()
    get("#mtRoot").fill(str(folder))
    get("#mtConnect").click()
    get("#mtSessions").click()
    expect(get("#termState")).to_have_text("已连接", timeout=15000)
    rows = get("#termScreen .xterm-rows")
    surface = get("#termScreen .term-surface:visible")
    terminal = get("#termScreen .xterm textarea")
    terminal.focus()
    page.keyboard.type(r"""cat report.txt; printf '\033[01;34mDIRECTORY\033[0m\n'""")
    page.keyboard.press("Enter")
    expect(rows).to_contain_text("LOCAL_MARKER")
    expect(rows).to_have_css("font-size", "16px")
    original = rows.element_handle()
    initial_size = get("#termSize").text_content()
    directory = rows.locator(".xterm-bold").filter(has_text="DIRECTORY")
    expect(directory).to_have_css("font-weight", "600")
    expect(get(".mw-family")).to_have_text("JetBrains Mono")
    get(".mw-type").click()
    tab = get("#termTabs #settingsTab")
    expect(tab).to_have_attribute("aria-selected", "true")
    expect(get("dialog:modal")).to_have_count(0)
    page.keyboard.press("Control+,")
    expect(tab).to_have_count(1)
    get("#termShellTabs button[data-kind=shell]").first.click()
    expect(tab).to_have_attribute("aria-selected", "false")
    expect(get("#appSettings")).to_be_hidden()
    tab.click()
    expect(get("#appSettings #pref-appearance")).to_be_visible()
    expect(get("#termSize")).to_have_text(initial_size)
    expect(get("#terminalFonts button")).to_have_count(5)
    expect(get("#terminalFonts [aria-pressed=true]")).to_have_attribute("data-font", "jetbrains")
    expect(get("#terminalFontSize")).to_have_value("16")
    expect(get("#terminalArtwork")).to_have_value("76")
    expect(get("#terminalSpacing [aria-pressed=true]")).to_have_attribute("data-height", "135")
    for key, family in [("cascadia", "Cascadia Code"), ("plex", "IBM Plex Mono"),
                        ("source", "Source Code Pro"), ("fira", "Fira Code"), ("jetbrains", "JetBrains Mono")]:
        get(f'#terminalFonts [data-font="{key}"]').click()
        page.wait_for_function("""family => {
          const rows=document.querySelector('.xterm-rows');
          return getComputedStyle(rows).fontFamily.includes(family) &&
            [...document.fonts].some(f=>f.family.includes(family)&&f.status==='loaded');
        }""", arg=family)
        expect(get(".mw-family")).to_have_text(family)
    get("#terminalLarger").click()
    expect(rows).to_have_css("font-size", "17px")
    get("#terminalFontSize").press("End")
    expect(rows).to_have_css("font-size", "22px")
    get('#terminalSpacing [data-height="155"]').click()
    expect(get("#termSize")).not_to_have_text(initial_size)
    get("#terminalBoldDirectories").uncheck()
    expect(directory).to_have_css("font-weight", "400")
    for tone, color in [("light", "rgb(250, 250, 246)"), ("pine", "rgb(16, 35, 31)")]:
        get(f'[data-tone="{tone}"]').click()
        expect(get("#termLive")).to_have_css("background-color", color)
        expect(get("#settingsTerminalSample")).to_have_css("background-color", color)
    get("#terminalArtwork").press("Home")
    expect(get("#terminalArtworkLabel")).to_have_text("0%")
    assert surface.evaluate("e=>getComputedStyle(e).getPropertyValue('--moss-terminal-artwork').trim()") == "0"
    page.set_viewport_size({"width": 380, "height": 740})
    assert get("#settingsMain").evaluate("e=>e.scrollWidth<=e.clientWidth+1")
    page.set_viewport_size({"width": 1400, "height": 860})
    get("#terminalTextReset").click()
    expect(rows).to_have_css("font-size", "16px")
    expect(get("#terminalArtwork")).to_have_value("76")
    expect(get("#termSize")).to_have_text(initial_size)
    get("#settingsDone").click()
    expect(tab).to_have_count(0)
    page.keyboard.press("Control+,")
    expect(tab).to_have_attribute("aria-selected", "true")
    page.keyboard.press("Control+w")
    expect(get("#appSettings")).to_be_hidden()
    assert original.evaluate("e=>e===document.querySelector('.xterm-rows')")
    expect(rows).to_contain_text("LOCAL_MARKER")
    terminal.focus()
    page.keyboard.type("seq -f 'line-%g' 1 120")
    page.keyboard.press("Enter")
    expect(rows).to_contain_text("line-120")
    expect(get(".term-surface[data-moss-dense]")).to_have_count(1)
    # Both the native track and xterm's overlay should stay hidden during scrollback.
    viewport = surface.locator(".xterm-viewport")
    expect(viewport).to_have_css("scrollbar-width", "none")
    assert viewport.evaluate("v => v.clientWidth === v.offsetWidth")
    surface.locator(".xterm-screen").hover()
    page.mouse.wheel(0, -1500)
    latest = get("#termLatest")
    expect(latest).to_be_visible()
    expect(rows).not_to_contain_text("line-120")
    expect(surface.locator(".xterm-scrollable-element > .scrollbar.vertical")).to_be_hidden()
    latest.click()
    expect(latest).to_be_hidden()
    expect(rows).to_contain_text("line-120")
    terminal.focus()
    page.keyboard.type("clear")
    page.keyboard.press("Enter")
    expect(get(".term-surface[data-moss-dense]")).to_have_count(0)
    assert not errors, errors
    print("PASS 5 bundled faces, palettes, type settings, reflow, adaptive art and same live PTY")


def check_terminal_appearance(browser):
    with tempfile.TemporaryDirectory() as tmp:
        folder, env = fixture(Path(tmp).resolve())
        with subprocess.Popen([EXE, "--mossterm", "--port", "0"], env=env,
                              stdout=subprocess.PIPE, encoding="utf-8") as proc:
            try:
                proc.stdout.readline()
                url = proc.stdout.readline().strip().split()[-1]
                page = browser.new_page()
                try:
                    check(page, url, folder)
                finally:
                    page.close()
            finally:
                proc.terminate()
                proc.wait(timeout=10)
