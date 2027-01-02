"""Shared MossTerm and MossLab appearance checks for browser fixtures."""
from playwright.sync_api import expect


def check_forest(page, selector):
    forest = page.locator(selector)
    expect(forest).to_be_visible()
    expect(forest).to_have_css("pointer-events", "none")
    page.wait_for_function("""selector => {
        const canvas = document.querySelector(selector);
        return canvas.width > 300 && canvas.height > 150 &&
            canvas.getContext('2d').getImageData(1, 1, 1, 1).data[3] === 255;
    }""", arg=selector)
    return forest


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
    expect(get("#mtPattern")).to_have_value("forest")
    expect(get("#mtBackgroundScope")).to_have_value("workspace")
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
    for pattern in ("off", "wave", "ridge"):
        with page.expect_response(lambda r: r.url.endswith("/api/mossterm")
                                  and r.request.post_data_json.get("layout", {}).get("background") == pattern) as saved:
            get("#mtPattern").select_option(pattern)
        assert saved.value.json()["background"] == pattern
        assert saved.value.json()["workspaceForest"] is False
        expect(get("#mtHills")).to_have_attribute("data-pattern", pattern)
        if pattern == "off":
            expect(get("#mtStrength")).to_be_disabled()
            expect(get("#mtBackgroundScope")).to_be_disabled()
        else:
            expect(get("#mtStrength")).to_be_enabled()
            expect(get("#mtBackgroundScope")).to_be_enabled()
    with page.expect_response(lambda response: response.url.endswith("/api/mossterm")
                              and response.request.post_data_json.get("layout", {}).get("workspaceForest") is True) as saved:
        get("#mtPattern").select_option("forest")
    assert saved.value.json()["workspaceForest"] is True
    get("#mtAppearanceClose").click()
    expect(get("#mtAppearance")).to_be_hidden()


def check_workspace_background(page):
    """A single landscape behind the live Markdown, script and terminal tiles."""
    get = page.locator
    forest = check_forest(page, "#mtStage > #mtWorkspaceForest")
    expect(get("#mtLiveForest:visible, #mtStartForest:visible")).to_have_count(0)
    assert forest.evaluate("""canvas => canvas.offsetWidth === canvas.parentElement.clientWidth &&
        canvas.offsetHeight === canvas.parentElement.clientHeight""")
    expect(get(".mt-deck .mt-script-source")).to_be_visible()
    assert get(".mt-deck .mt-file-pane:visible").evaluate_all("""panes => {
        const ctx=document.createElement('canvas').getContext('2d');
        const translucent=el=>{
            ctx.clearRect(0,0,1,1);
            ctx.fillStyle=getComputedStyle(el).backgroundColor;
            ctx.fillRect(0,0,1,1);
            return ctx.getImageData(0,0,1,1).data[3] < 255;
        };
        return panes.some(el=>el.querySelector('.remote-md')) &&
               panes.some(el=>el.querySelector('.mt-script-source')) &&
               panes.every(el=>translucent(el) && translucent(el.querySelector('[data-mt-field=fileView]')));
    }""")
    get("#mtPreferences").click()
    get("#settingsNav [data-pref=appearance]").click()
    get("#settingsBackdrop").click()
    expect(get("#mtPattern")).to_have_value("forest")
    for enabled in (False, True):
        with page.expect_response(lambda r: r.url.endswith("/api/mossterm") and
                                  r.request.post_data_json.get("layout", {}).get("backgroundGlobal") is enabled) as saved:
            get("#mtBackgroundScope").select_option("workspace" if enabled else "terminal")
        prefs = saved.value.json()
        assert prefs["backgroundGlobal"] is enabled and prefs["workspaceForest"] is True
        if enabled:
            expect(forest).to_be_visible()
        else:
            expect(forest).to_be_hidden()
    get("#mtAppearanceClose").click()
    if get("#appSettings").is_visible():
        get("#closeSettings").click()
    expect(get("#fileView")).to_contain_text("RESULT_VIEW")
    print("PASS one workspace landscape, translucent Markdown/editor and persistent terminal-only switch")


def check_theme_center(page, link):
    """Run last, in a fresh launcher, against the fixture's local SQLite database."""
    page.goto(link)
    page.locator("#mtThemes").click()
    center = page.locator("#mtThemeCenter")
    get = center.locator

    def apply(button, action="display"):
        def matches(response):
            if not response.url.endswith("/api/mossterm"):
                return False
            data = response.request.post_data_json
            return data.get("action") == action and (action != "display" or "layout" in data)

        with page.expect_response(matches) as saved:
            button.click()
        assert saved.value.ok, saved.value.text()
        return saved.value.json()

    stars = get("button[data-scene='stars']")
    layout = apply(stars)
    assert layout["scene"] == "stars" and layout["art"] == "ink" and layout["followScene"] is True
    expect(center).to_have_attribute("data-scene", "stars")
    assert apply(get("button[data-art='print']"))["art"] == "print"
    expect(center).to_have_attribute("data-art", "print")
    apply(get("#mtThemeFavorite"), "theme-favorite")
    get("[data-filter='favorites']").click()
    expect(stars).to_be_visible()
    expect(get("button[data-scene='forest']")).to_be_hidden()
    get("[data-filter='all']").click()
    apply(get("#mtThemeFavorite"), "theme-favorite")

    get("#mtCreateTheme").click()
    studio = page.locator("#mtThemeStudio")
    studio.locator("#mtStudioDemo").click()
    expect(studio.locator("#mtStudioPalette span")).to_have_count(5, timeout=15000)
    studio.locator("[data-mode='colors']").click()
    expect(studio.locator("#mtStudioScenes")).to_be_visible()
    studio.locator("[data-mode='original']").click()
    studio.locator("#mtStudioName").fill("Local coast")
    layout = apply(studio.locator("#mtStudioSave"))
    expect(studio).to_be_hidden()
    custom = layout["scene"]
    assert custom.startswith("custom:")
    expect(center).to_have_attribute("data-scene", custom)
    catalog = page.evaluate("window.mossTerm.command('themes')")
    entry = next(item for item in catalog["saved"] if item["id"] == custom)
    assert entry["name"] == "Local coast" and entry["mode"] == "original"
    assert len(entry["palette"]) == 5 and "image" not in entry
    assert "stars" not in catalog["favorites"]
    assert page.evaluate("""async id => {
        const {image} = await window.mossTerm.command('theme-image', null, {id});
        return image.startsWith('data:image/jpeg;base64,/9j/');
    }""", custom)

    get("#mtDeleteTheme").click()
    apply(get("#mtConfirmDeleteTheme"), "theme-delete")
    expect(center).to_have_attribute("data-scene", "forest")
    assert all(item["id"] != custom for item in page.evaluate("window.mossTerm.command('themes')")["saved"])
    # A palette-only theme must work with an explicit brightness, even
    # when a new page opens the other entry point with no in-memory state.
    get("#mtCreateTheme").click()
    studio.locator("#mtStudioDemo").click()
    expect(studio.locator("#mtStudioPalette span")).to_have_count(5, timeout=15000)
    studio.locator("[data-mode='colors']").click()
    studio.locator("[data-choice='light']").click()
    studio.locator("[data-scene='sea']").click()
    studio.locator("#mtStudioName").fill("Ocean palette")
    palette_id = apply(studio.locator("#mtStudioSave"))["scene"]
    expect(studio).to_be_hidden()
    palette = page.evaluate("""async id => {
        const {saved} = await window.mossTerm.command('themes');
        const {image} = await window.mossTerm.command('theme-image', null, {id});
        return {item: saved.find(x => x.id === id), image};
    }""", palette_id)
    assert palette["image"] == "" and palette["item"]["scene"] == "sea"
    tone = " ".join(palette["item"]["palette"])
    expect(page.locator("html")).to_have_attribute("data-moss-tone", tone)
    page.goto("about:blank")
    page.goto(link.split("&mode=", 1)[0])
    expect(page.locator("html")).to_have_attribute("data-moss-tone", tone)
    expect(page.locator("html")).to_have_attribute("data-theme", "light")
    page.locator("#landingSettings").click()
    page.locator("[data-pref=appearance]").click()
    page.locator("#labThemes").click()
    expect(center).to_have_attribute("data-scene", palette_id)
    get("#mtDeleteTheme").click()
    apply(get("#mtConfirmDeleteTheme"), "theme-delete")
    expect(page.locator("html")).to_have_attribute("data-moss-tone", "")
    layout = apply(get("#mtThemeReset"))
    assert layout["scene"] == "forest" and layout["art"] == "ink"
    assert layout["forestMode"] == "theme" and layout["followScene"] is False
    get("#mtThemeDone").click()
    expect(center).to_be_hidden()
    print("PASS theme gallery, favorites, local photo, metadata-only catalog, delete and reset")
