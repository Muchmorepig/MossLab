"""Run from local_terminal_browser.py with a new, project-free MossTerm window."""
from playwright.sync_api import expect


def check_home(page):
    get = page.locator
    expect(get("#mtLinked")).to_be_hidden()
    expect(get("#mtForm")).to_be_hidden()
    expect(get("#mtRestoreLayout")).to_be_checked()
    page.wait_for_function("""() => {
        const canvas = document.getElementById('mtForest')
        return canvas.width > 300 && canvas.getContext('2d').getImageData(1, 1, 1, 1).data[3] === 255
    }""")
    for enabled in (False, True):
        with page.expect_response(lambda response: response.url.endswith("/api/mossterm")
                                  and response.request.post_data_json.get("layout", {}).get("restoreLayout") is enabled) as saved:
            get("#mtRestoreLayout").set_checked(enabled)
        assert saved.value.json()["restoreLayout"] is enabled
    with page.expect_response(lambda response: response.url.endswith("/api/mossterm")
                              and response.request.post_data_json.get("layout", {}).get("forestMode") == "natural") as saved:
        get("#mtNatural").click()
    assert saved.value.json()["forestMode"] == "natural"
    expect(get("#mtNatural")).to_have_attribute("aria-pressed", "true")
    local = get("#mtRoot").input_value()
    get("#mtSsh").click()
    expect(get("#mtHost")).to_be_visible()
    expect(get("#mtRoot")).to_have_value("")
    get("#mtRoot").fill("/data/example")
    get("#mtLocal").click()
    expect(get("#mtRoot")).to_have_value(local)
    get("#mtSsh").click()
    expect(get("#mtRoot")).to_have_value("/data/example")
    get("#mtLocal").click()

    # The chooser grants read access to one file and never creates a connection.
    uploads = []

    def track(request):
        if request.method == "POST":
            uploads.append(request.url)

    page.on("request", track)
    try:
        for name, data, result in [
            ("report.txt", b"<b>local</b>", "pre"),
            ("notes.md", b"# local\n\n![example](https://invalid.invalid/x)", "article h1"),
            ("results.tsv", b"column\tsecond\nlocal\t1\n", "tbody td"),
        ]:
            with page.expect_file_chooser() as chooser:
                get("#mtRead").click()
            chooser.value.set_files({"name": name, "mimeType": "text/plain", "buffer": data})
            expect(get("#mtReadName")).to_have_text(name)
            expect(get("#mtReadContent " + result).first).to_contain_text("local")
            expect(get("#mtReadContent img, #mtReadContent b")).to_have_count(0)
            get("#mtReadClose").click()
            expect(get("#mtReadName")).to_be_empty()
    finally:
        page.remove_listener("request", track)
    assert not uploads, uploads
    expect(get("#mtRecent .mt-recent")).to_have_count(0)

    get("#mtAppearanceButton").click()
    expect(get("#mtForestMode")).to_have_value("natural")
    for mode in ("night", "dawn", "theme"):
        with page.expect_response(lambda response: response.url.endswith("/api/mossterm")
                                  and response.request.post_data_json.get("layout", {}).get("forestMode") == mode) as saved:
            get("#mtForestMode").select_option(mode)
        assert saved.value.json()["forestMode"] == mode
        if mode != "theme":
            page.wait_for_function("dark => document.getElementById('mtHome').classList.contains('mt-dim') === dark",
                                   arg=mode == "night")
    previous = get("#mtTheme").input_value()
    theme = "dark" if previous != "dark" else "light"
    get("#mtTheme").select_option(theme)
    expect(get("html")).to_have_attribute("data-theme", theme)
    get("#mtTheme").select_option(previous)
    expect(get("#mtTheme")).to_be_enabled()
    expect(get("#appTheme")).to_have_value(previous)
    with page.expect_response(lambda response: response.url.endswith("/api/mossterm")
                              and response.request.post_data_json.get("layout", {}).get("workspaceForest") is True) as saved:
        get("#mtPattern").select_option("forest")
    assert saved.value.json()["workspaceForest"] is True
    for pattern in ("off", "wave", "ridge"):
        with page.expect_response(lambda r: r.url.endswith("/api/mossterm")
                                  and r.request.post_data_json.get("layout", {}).get("background") == pattern) as saved:
            get("#mtPattern").select_option(pattern)
        assert saved.value.json()["background"] == pattern
        assert saved.value.json()["workspaceForest"] is False
        expect(get("#mtHills")).to_have_attribute("data-pattern", pattern)
        if pattern == "off":
            expect(get("#mtStrength")).to_be_disabled()
        else:
            expect(get("#mtStrength")).to_be_enabled()
    get("#mtAppearanceClose").click()
    expect(get("#mtAppearance")).to_be_hidden()
