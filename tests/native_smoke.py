"""Exercise a release binary against a database created by the Python prototype."""
import base64
import io
import json
import os
from pathlib import Path
import sqlite3
import subprocess
import tempfile
import urllib.error
import urllib.request
import zipfile

from model_settings import check_models
from result_records_smoke import check_fingerprints, run as check_result_records

ROOT = Path(__file__).resolve().parents[1]
EXE = ROOT / "target/release" / ("mosslab.exe" if os.name == "nt" else "mosslab")
PNG = base64.b64decode("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAusB9Wl6D5cAAAAASUVORK5CYII=")


def launch(exe, folder):
    # Tests that start their own databases (e.g. model settings) may also
    # get a temporary path under macOS's /var alias.
    folder = Path(folder).resolve()
    return subprocess.Popen([str(exe), "--port", "0"], stdout=subprocess.PIPE,
                            env={**os.environ, "MOSSLAB_DATA_DIR": str(folder)}, text=True, encoding="utf-8")


def request(base, path, data=None, headers=None):
    body = json.dumps(data).encode() if data is not None else None
    req = urllib.request.Request(base + path, data=body, headers={"Content-Type": "application/json", **(headers or {})})
    try:
        with urllib.request.urlopen(req, timeout=10) as reply:
            return reply.status, reply.read()
    except urllib.error.HTTPError as error:
        return error.code, error.read()


def check_terminal_fonts(base):
    for path in ("/", "/mossterm-space.html"):
        with urllib.request.urlopen(base + path, timeout=10) as page:
            assert "font-src 'self'" in page.headers["Content-Security-Policy"].split("; ")
            html = page.read()
            assert b'href="/terminal-appearance.css"' in html
            assert html.index(b'src="/terminal-appearance.js"') < html.index(b'src="/workbench-controls.js"')
    names = ["P0.woff2", "P1.woff2", "P2-400.woff2", "P2-600.woff2", "P3.woff2", "P4.woff2"]
    for name in names:
        with urllib.request.urlopen(base + "/fonts/" + name, timeout=10) as reply:
            assert reply.headers.get_content_type() == "font/woff2"
            data = reply.read()
            assert data.startswith(b"wOF2") and data == (ROOT / "mosslab/fonts" / name).read_bytes()
    status, licenses = request(base, "/fonts/font-licenses.txt")
    assert status == 200 and all(name.encode() in licenses for name in names)
    print("PASS embedded terminal fonts, licenses and same-origin CSP on both entry points")


def check_conversations(base, project, headers):
    def chat(action, **fields):
        status, body = request(base, "/api/research/chat-" + action, dict(project=project, **fields), headers)
        assert status == 200, body
        return json.loads(body)

    first = chat("history")["conversation"]
    args = dict(provider="ollama", model="demo", base_url="http://127.0.0.1:11434", reply="独立回复")
    chat("turn", conversation=first, question="保留的提问", **args)
    other = chat("create")["conversation"]
    assert first != other and chat("history", latest=True)["turns"] == []
    chat("turn", conversation=other, question="另一个话题", personal=1, **args)
    chat("rename", conversation=other, title="图表设计")
    page = chat("history", conversation=other)
    assert page["conversations"][0]["title"] == "图表设计"
    assert len(page["turns"]) == 1 and page["turns"][0]["personal"] == 1
    assert len(chat("recent")["turns"]) == 2
    assert request(base, "/api/research/chat-delete", dict(project=13, conversation=other), headers)[0] == 400
    chat("clear", conversation=other)
    assert not chat("history", conversation=other)["turns"]
    chat("delete", conversation=other)
    assert chat("history", conversation=first)["turns"][0]["question"] == "保留的提问"
    print("PASS native project conversations, isolated history, scoped delete and personal metadata")


def check_nas(base, headers, tmp, project):
    root = tmp / 'NAS 共享'
    root.mkdir()
    (root/'.secret').touch()
    (root/'#recycle').mkdir()
    (root/'@eaDir').mkdir()
    for i in range(202):
        (root/f'{i:03}.txt').write_bytes(b'contents')
    if os.name != 'nt':
        (root/'external').symlink_to(tmp)
        (root/'link.txt').symlink_to(root/'001.txt')
    route = '/api/remote/nas'
    setup = dict(action='connect', project=project, mode='share', root=str(root))
    assert request(base,route,setup,{'Origin':base})[0] == 403
    assert request(base,route,setup,{**headers,'Origin':'https://example.org'})[0] == 403
    status, body = request(base,route,setup,headers)
    assert status == 200, body
    saved = json.loads(body)
    token = saved['location']['binding']
    page = saved['page']
    assert page['next'] == 200 and len(page['entries']) == 200
    query = dict(project=project,nas=token,parts=[],action='list',offset=200)
    rest = json.loads(request(base,route,query,headers)[1])
    assert rest['next'] is None
    assert [e['name'] for e in page['entries'] + rest['entries'] if e['kind']=='file'] == [
        f'{i:03}.txt' for i in range(202)]
    assert request(base,route,dict(query,project=13),headers)[0] == 400
    assert request(base,route,dict(query,nas='old'),headers)[0] == 400
    def preview(*parts):
        keys = [base64.b64encode(s.encode()).decode() for s in parts]
        return request(base,'/api/remote/preview',dict(project=project,nas=token,parts=keys),headers)
    assert preview('001.txt') == (200,b'contents')
    for parts in [('..','001.txt'), ('.secret',), ('link.txt',), ('external','file.txt'),
                  ('#recycle','a.txt'), ('dir\\file.txt',), ('a/b.txt',)]:
        assert preview(*parts)[0] == 400
    assert request(base,route,dict(setup,nas=token),headers)[0] == 200
    assert preview('001.txt')[0] == 400
    assert request(base,route,dict(query,action='disconnect'),headers)[0] == 400
    print("PASS NAS authorization, paging, project boundaries and stale binding rejection")


def run():
    with tempfile.TemporaryDirectory() as folder:
        # On macOS, tempfile typically lives under the /var -> /private/var alias.
        # The managed storage API requires a path with no symlink components.
        folder = str(Path(folder).resolve())
        path = Path(folder) / "workspace.sqlite3"
        with sqlite3.connect(path) as db:
            db.executescript("""
            CREATE TABLE project(id INTEGER PRIMARY KEY, name TEXT NOT NULL UNIQUE);
            CREATE TABLE app_preferences(id INTEGER PRIMARY KEY CHECK(id=1),
              theme TEXT NOT NULL DEFAULT 'auto', history INTEGER NOT NULL DEFAULT 6);
            INSERT INTO app_preferences VALUES(1,'dark',3);
            CREATE TABLE template(id INTEGER PRIMARY KEY, project INTEGER NOT NULL REFERENCES project(id),
              title TEXT NOT NULL, source TEXT NOT NULL, note TEXT NOT NULL, color TEXT NOT NULL,
              created TEXT NOT NULL, image BLOB, mime TEXT);
            INSERT INTO project VALUES(13,'旧课题');
            """)
            db.execute("INSERT INTO template VALUES (9,13,'图一','Fig 1','备注','#446655','2026-01-01',?,'image/png')", (PNG,))
        db.close()
        record = None
        for attempt in range(2):
            proc = launch(EXE, folder)
            try:
                base = proc.stdout.readline().strip().split()[-1]
                key = proc.stdout.readline().strip().split('#terminal=')[-1]
                headers = {'Origin':base,'X-MossLab-SSH':key}
                if not attempt:
                    check_terminal_fonts(base)
                appearance = dict(terminalFont="plex", terminalFontSize=17, terminalLineHeight=155,
                                  terminalArtwork=0, terminalBoldDirectories=False)
                display = dict(action="display")
                if not attempt:
                    display["layout"] = appearance
                status, body = request(base, "/api/mossterm", display, headers)
                assert status == 200, body
                restored = json.loads(body)
                assert all(restored[k] == v for k, v in appearance.items())
                # Upgrade the old schema in place without losing the theme or chat settings.
                def preferences(**fields):
                    status, body = request(base, "/api/preferences", fields, headers)
                    assert status == 200, body
                    return json.loads(body)

                prefs = preferences()
                bindings = {"fileSearch": "Ctrl+Shift+P", "terminalToggle": "Ctrl+`",
                            "help": "Ctrl+Shift+/", "terminalJump": "Alt+Shift+L"}
                assert prefs["shortcuts"] == (bindings if attempt else {})
                assert prefs["cli_alerts"] is (not attempt)
                if not attempt:
                    assert request(base, "/api/preferences", {"cli_alerts": "true"}, headers)[0] == 400
                    assert preferences(cli_alerts=False) == dict(prefs, cli_alerts=False)
                    prefs["cli_alerts"] = False
                assert prefs["nav_icons_only"] is bool(attempt)
                assert prefs["language"] == ("en" if attempt else "zh-CN")
                assert prefs["theme"] == ("night-flat" if attempt else "dark")
                assert prefs["history"] == (1 if attempt else 3)
                assert prefs["figure_layout"] == ("window" if attempt else "top")
                if not attempt:
                    assert request(base, "/api/preferences", {"language": "en"}, {"Origin": base})[0] == 403
                    for invalid in (None, "", "zh", "en ", "EN", 1, False, ["en"]):
                        fields = dict(theme="light", language=invalid)
                        assert request(base, "/api/preferences", fields, headers)[0] == 400
                    assert preferences() == prefs
                    assert preferences(language="en") == dict(prefs, language="en")
                    prefs["language"] = "en"
                    assert request(base, "/api/preferences", dict(language="zh-CN", status_bar="bad"), headers)[0] == 400
                    assert preferences() == prefs
                    assert request(base, "/api/preferences", {"shortcuts": bindings}, {"Origin": base})[0] == 403
                    assert preferences(shortcuts=bindings) == dict(prefs, shortcuts=bindings)
                    prefs["shortcuts"] = bindings
                    for invalid in (None, 1, False, [], "Ctrl+P", {"": "Ctrl+P"}, {"a" * 65: "F1"},
                                    {"file-search": "F1"}, {"fileSearch": "Ctrl++P"},
                                    {"fileSearch": "Ctrl+P\n"}, {"fileSearch": "a" * 49},
                                    {"fileSearch": {}}, {"fileSearch": ""}, {"fileSearch": 1},
                                    {"fileSearch": "Ctrl+L", "help": None}):
                        fields = dict(theme="light", shortcuts=invalid)
                        assert request(base, "/api/preferences", fields, headers)[0] == 400
                    assert request(base, "/api/preferences", dict(shortcuts={}, status_bar="bad"), headers)[0] == 400
                    assert preferences() == prefs
                    assert preferences(nav_icons_only=True) == dict(prefs, nav_icons_only=True)
                    updated = preferences(history=1)
                    assert updated == dict(prefs, nav_icons_only=True, history=1)
                    for invalid in (1, "false", None):
                        fields = dict(theme="light", nav_icons_only=invalid)
                        assert request(base, "/api/preferences", fields, headers)[0] == 400
                    # Before selecting a project, the launch capability is still required.
                    assert request(base, "/api/preferences", {"figure_layout": "side"}, {"Origin": base})[0] == 403
                    for invalid in ("bottom", "side ", "", None, 1, True, ["top"]):
                        fields = dict(theme="light", status_bar=False, figure_layout=invalid)
                        assert request(base, "/api/preferences", fields, headers)[0] == 400
                    assert preferences() == updated
                    for layout in ("side", "window", "top"):
                        assert preferences(figure_layout=layout) == dict(updated, figure_layout=layout)
                        assert json.loads(request(base, "/api/workspace")[1])["figure_layout"] == layout
                    print("PASS shared preview preferences without a project, validation and rollback")
                    for theme in ("mist", "clear-light", "one-dark-pro", "night-flat"):
                        assert preferences(theme=theme) == dict(updated, theme=theme)
                        assert preferences()["theme"] == theme
                    assert request(base, "/api/preferences", {"theme": "unknown"}, headers)[0] == 400
                    assert preferences()["theme"] == "night-flat"
                else:
                    assert preferences(nav_icons_only=False) == dict(prefs, nav_icons_only=False)
                    print("PASS navigation preference upgrade, partial updates, validation and restart")
                    assert preferences(shortcuts={"fileSearch": "Ctrl+P"})["shortcuts"] == {"fileSearch": "Ctrl+P"}
                    assert preferences(shortcuts={}) == dict(prefs, nav_icons_only=False, shortcuts={})
                    assert preferences()["shortcuts"] == {}
                    print("PASS device shortcuts, authorization, rollback, restart, replace and reset")
                    assert preferences(language="zh-CN") == dict(prefs, nav_icons_only=False, shortcuts={}, language="zh-CN")
                    assert preferences()["language"] == "zh-CN"
                    print("PASS language upgrade, validation, transactional rollback and restart")
                page = request(base, "/")[1]
                assert "苔序".encode() in page and b'src="/mosslab-logo.webp"' in page
                scripts = ("ui-en.js", "ui-lab-en.js", "ui-locale.js", "settings.js")
                positions = [page.index(f'<script src="/{name}">'.encode()) for name in scripts]
                assert positions == sorted(positions)
                for name in scripts[:-1]:
                    status, script = request(base, "/" + name)
                    assert status == 200 and script == (ROOT / "mosslab" / name).read_bytes()
                status, image = request(base, "/mosslab-logo.webp")
                assert status == 200 and image == (ROOT / "mosslab/assets/mosslab-logo.webp").read_bytes()
                workspace = json.loads(request(base, "/api/workspace")[1])
                assert any(t["id"] == 9 and t["project"] == 13 for t in workspace["templates"])
                assert request(base, "/templates/9/image") == (200, PNG)
                legacy = next(p for p in workspace["projects"] if p["id"] == 13)
                assert legacy["terminal_auto_collapse"] is bool(attempt)
                assert workspace["terminal_status_bar"] is (not attempt)
                assert workspace["figure_layout"] == ("window" if attempt else "top")
                pref = "/api/research/terminal-settings"
                if attempt:
                    assert any(t["id"] == record for t in workspace["templates"])
                    assert not next(p for p in workspace["projects"] if p["id"] == project)["terminal_auto_collapse"]
                    status, result = request(base, pref, dict(project=project, status_bar=True))
                    assert status == 200 and json.loads(result) == {"status_bar": True}
                    updated = json.loads(request(base, "/api/workspace")[1])
                    assert updated["terminal_status_bar"] is True
                    assert updated["figure_layout"] == "window"
                    assert updated["projects"] == workspace["projects"]
                    status, result = request(base, pref, dict(project=13, figure_layout="top"))
                    assert status == 200 and json.loads(result) == {"figure_layout": "top"}
                    assert json.loads(request(base, "/api/workspace")[1]) == dict(updated, figure_layout="top")
                    assert preferences()["figure_layout"] == "top"
                    print("PASS shared figure layout, independent updates and restart")
                    assert not legacy["has_nas"]
                    assert next(p for p in workspace["projects"] if p["id"] == project)["has_nas"]
                    nas = json.loads(request(base, "/api/remote/nas", dict(project=project,action='status'), headers)[1])
                    assert nas['location']['root'] == str(Path(folder)/'NAS 共享')
                    break
                assert request(base, pref, dict(project=-1, auto_collapse=True))[0] == 400
                assert request(base, pref, dict(project=-1, status_bar=False))[0] == 400
                assert request(base, pref, dict(project=-1, figure_layout="side"))[0] == 400
                status, result = request(base, pref, dict(project=13, figure_layout="side"))
                assert status == 200 and json.loads(result) == {"figure_layout": "side"}
                for invalid in ("bottom", "side ", "", None, 1, True, ["top"]):
                    fields = dict(project=13, auto_collapse=True, status_bar=False, figure_layout=invalid)
                    assert request(base, pref, fields)[0] == 400
                assert json.loads(request(base, "/api/workspace")[1]) == dict(workspace, figure_layout="side")
                status, result = request(base, pref, dict(project=13, status_bar=False))
                assert status == 200 and json.loads(result) == {"status_bar": False}
                status, result = request(base, pref, dict(project=13, auto_collapse=True))
                assert status == 200 and json.loads(result) == {"auto_collapse": True}
                for invalid in ({}, {"auto_collapse": "yes"}, {"status_bar": 1}, {"status_bar": None},
                                {"auto_collapse": False, "status_bar": "on"},
                                {"auto_collapse": 0, "status_bar": True}):
                    assert request(base, pref, dict(project=13, **invalid))[0] == 400
                assert request(base, "/api/projects", {"name": "unsafe"}, {"Origin": "https://example.org"})[0] == 403
                assert request(base, "/", headers={"Host": "example.org"})[0] == 403
                status, result = request(base, "/api/projects", {"name": "new"})
                assert status == 201, (status, result)
                project = json.loads(result)["id"]
                assert json.loads(request(base, "/api/workspace")[1])["figure_layout"] == "side"
                status, result = request(base, pref, dict(project=project, figure_layout="window", status_bar=False))
                assert status == 200 and json.loads(result) == {"figure_layout": "window", "status_bar": False}
                after_project = preferences()
                assert after_project["figure_layout"] == "window" and not after_project["status_bar"]
                check_conversations(base,project,headers)
                check_fingerprints(base, headers, project, request)
                check_nas(base,headers,Path(folder),project)
                assert request(base, "/api/projects", {"name": "new"})[0] == 409
                template = dict(project=project, title="Demo", source="Fig 2", color="#223344",
                                note="remark", image="data:image/png;base64," + base64.b64encode(PNG).decode())
                assert request(base, "/api/templates", dict(template, project=-1))[0] == 400
                assert request(base, "/api/templates", dict(template, image="not-image"))[0] == 400
                status, result = request(base, "/api/templates", template)
                assert status == 201
                record = json.loads(result)["id"]
                assert request(base, f"/templates/{record}/image") == (200, PNG)
                status, archive = request(base, f"/templates/{record}/download")
                assert status == 200
                with zipfile.ZipFile(io.BytesIO(archive)) as z:
                    assert set(z.namelist()) == {"example.tsv","README.md","plot_marker.py","template.json"}
                    assert json.loads(z.read("template.json"))["note"] == "remark"
            finally:
                proc.terminate()
                proc.wait(timeout=10)
                proc.stdout.close()
    check_models(EXE, launch, request)
    print("PASS native API, prior SQLite data, validation, export and restart")


if __name__ == "__main__":
    run()
    check_result_records()
