"""Exercise the native file tree in Chrome against an ephemeral loopback SSH server (Linux)."""
import getpass
import remote_files_browser
import os
from pathlib import Path
import socket
import subprocess
import tempfile

from chat_browser import check_chat
from settings_browser import check_settings
from nas_browser import check_navigation, check_nas
from terminal_browser import check_access, check_scrollback
from dual_terminal import check_dual, check_limit
from research_browser import check_project_overview, check_research
from playwright.sync_api import expect, sync_playwright

ROOT = Path(__file__).resolve().parents[1]


def available_port():
    with socket.socket() as sock:
        sock.bind(("127.0.0.1", 0))
        return sock.getsockname()[1]


def project_folder(page):
    page.locator("#storageButton").click()
    dialog = page.locator("#storageDialog")
    expect(dialog).to_be_visible()
    expect(dialog.locator("#folderPath")).not_to_have_text("")
    folder = Path(dialog.locator("#folderPath").inner_text().strip())
    dialog.locator(".closeDialog").click()
    assert folder.is_absolute() and folder.is_dir()
    return folder


def check_browser(url, project_path, tmp):
    with sync_playwright() as playwright:
        browser = playwright.chromium.launch(channel="chrome", args=["--no-sandbox"])
        page = browser.new_page()
        page.goto(url)
        saved = page.locator("#savedProjects")
        expect(saved).to_be_hidden()
        expect(page.locator("#landing").get_by_role("button")).to_have_count(5 if "#terminal=" in url else 3)
        expect(page.locator("#homePersonal")).to_have_accessible_name("个人空间")
        help_button = page.locator("#landingShortcuts")
        expect(help_button).to_have_accessible_name("查看快捷键")
        expect(help_button.locator("svg")).to_be_visible()
        if "#terminal=" in url:
            expect(page.locator("#landingSettings")).to_have_accessible_name("MossLab 设置")
            assert not page.locator("#landingSettings").inner_text().strip()
        expect(page.get_by_role("button", name="添加已有课题")).to_have_count(0)
        # Measure the artwork rather than the transparent padding in the asset.
        left_ink, right_ink = page.locator(".start img").evaluate("""async img => {
            await img.decode();
            const c = document.createElement('canvas');
            c.width = img.naturalWidth; c.height = img.naturalHeight;
            const ctx = c.getContext('2d');
            ctx.drawImage(img, 0, 0);
            const rgba = ctx.getImageData(0, 0, c.width, c.height).data;
            let left = c.width, right = 0;
            for (let i = 3; i < rgba.length; i += 4) {
                if (rgba[i] < 128) continue;
                const x = (i >> 2) % c.width;
                left = Math.min(left, x); right = Math.max(right, x + 1);
            }
            return [left / c.width, right / c.width];
        }""")
        for width, height in [(1280, 800), (375, 667), (320, 568)]:
            page.set_viewport_size({"width": width, "height": height})
            group = page.locator(".start").bounding_box()
            if "#terminal=" in url and width >= 880:
                # Desktop launch actions sit on the clear left side of the
                # illustration. Narrow and compatibility windows stay centred.
                assert abs(group["x"] - width * .09) <= 1, group
                assert group["x"] + group["width"] < width * .55, group
                expect(page.locator("#mtLaunch")).to_be_visible()
            else:
                assert abs(group["x"] + group["width"]/2 - width/2) <= 1
            assert abs(group["y"] + group["height"]/2 - height/2) <= 1
            logo = page.locator(".start img").bounding_box()
            actions = page.locator("#createStart").bounding_box()
            assert logo["x"] + logo["width"] * left_ink < actions["x"]
            assert logo["x"] + logo["width"] * right_ink > actions["x"] + actions["width"]
            assert page.evaluate("document.documentElement.scrollWidth") == width
            expect(page.get_by_role("button", name="新建课题", exact=True)).to_be_visible()
            expect(page.locator("#createStart .folder-icon")).to_be_visible()
        # This also exercises the read-only shortcut sheet without the private launch token.
        help_button.click()
        help_sheet = page.locator("#shortcutDialog")
        expect(help_sheet).to_be_visible()
        assert help_sheet.evaluate("d=>d.scrollWidth<=d.clientWidth+1 && d.getBoundingClientRect().right<=innerWidth")
        page.locator("#shortcutClose").click()
        expect(help_sheet).to_be_hidden()
        page.set_viewport_size({"width": 1280, "height": 800})
        page.locator("#createStart").click()
        page.locator("#name").fill("我的目录")
        local = tmp / "课题 资料"
        page.locator("#newLocation").fill(str(local))
        page.locator("#newDefault").check()
        page.locator("#registerServer summary").click()
        page.locator("#attachHost").fill("test-new")
        page.locator("#attachRoot").fill(project_path)
        page.locator("#testProject").click()
        expect(page.locator("#projectError")).to_contain_text("尚未信任", timeout=45000)
        page.locator("#createProject").click()
        expect(page.locator("#projectError")).to_contain_text("尚未信任", timeout=45000)
        expect(page.locator("#attachHost")).to_be_enabled(timeout=45000)
        page.locator("#attachHost").fill("test-lab")
        expect(page.locator("#projectError")).to_be_empty()
        with page.expect_response(lambda r: r.url.endswith("/api/directory/test"), timeout=45000) as checked:
            page.locator("#testProject").click()
        assert checked.value.json() == {"ok": True}
        expect(page.locator("#projectTestStatus")).to_contain_text("连接成功")
        assert not page.request.get(url.split("#")[0].rstrip("/") + "/api/workspace").json()["projects"]
        print("PASS first-use SSH failure and read-only retry without creating a project")
        with page.expect_response(lambda r: r.url.endswith("/api/projects"), timeout=45000) as bind:
            page.get_by_role("button", name="创建", exact=True).click()
        assert bind.value.ok, (bind.value.status, bind.value.text().encode("unicode_escape"))
        check_project_overview(page)
        from project_overview_browser import check_overview
        check_overview(page)
        if os.name != "nt" and "#terminal=" in url:
            from context_browser import check_context
            check_context(page, Path(project_path))
        check_navigation(page, has_settings="#terminal=" in url)
        if "#terminal=" not in url:
            page.keyboard.press("Control+Alt+p")
            expect(page.locator("#fileSearchDialog")).to_be_hidden()
        first = project_folder(page)
        assert first.parent.samefile(local)
        if os.name != "nt" and "#terminal=" in url:
            from results_browser import check_results
            check_results(page, first)
        page.locator("#tabs").get_by_role("button", name="文件", exact=True).click()
        sqanti = page.locator("summary", has_text="SQANTI3")
        sqanti.click()
        page.locator("summary", has_text="filter").click()
        leaf = page.get_by_text("tama.filtered.gtf", exact=True)
        expect(leaf).to_be_visible()
        tree = page.locator("#tree")
        for hidden in (".vscode", ".env", ".cache", ".index"):
            expect(tree.get_by_text(hidden, exact=True)).to_have_count(0)
        expect(tree.get_by_role("button", name="显示更多")).to_have_count(0)
        sqanti.click()
        expect(leaf).to_be_hidden()
        page.locator("summary", has_text="empty").click()
        expect(page.get_by_text("空目录", exact=True)).to_be_visible()
        if os.name != "nt":
            remote_files_browser.check_files(page, url, Path(project_path))
            remote_files_browser.check_access(url, Path(project_path))
            check_nas(page, tmp)
            from mobile_browser import check_mobile, check_mobile_api
            check_mobile_api(page, url)
            check_mobile(page)
            check_scrollback(page, project_path)
            from search_browser import check_search
            check_search(page, url, Path(project_path), first)
            from session_center_browser import check_center
            check_center(page, url, Path(project_path), tmp)
            previous = page.viewport_size
            try:
                page.set_viewport_size({"width": 760, "height": 640})
                check_dual(page, project_path, tmp)
                check_limit(page, tmp)
            finally:
                page.set_viewport_size(previous)
        page.get_by_role("button", name="返回开始页").click()
        expect(page.locator("#termScreen .xterm")).to_have_count(0)
        existing = saved.get_by_role("button", name="我的目录", exact=True)
        expect(existing).to_be_visible()
        create = page.locator("#createStart").bounding_box()
        assert existing.bounding_box()["y"] >= create["y"] + create["height"]
        page.get_by_role("button", name="新建课题").click()
        expect(page.locator("#newLocation")).to_have_value(str(local))
        page.locator("#name").fill("另一个课题")
        page.locator("#registerServer summary").click()
        expect(page.locator("#attachHost")).to_have_value("")
        page.locator("#attachHost").fill("test-new")
        page.locator("#attachRoot").fill(project_path)
        with page.expect_request("**/api/projects") as local_request:
            page.locator("#localOnly").click()
        assert not {"host", "root"}.intersection(local_request.value.post_data_json)
        check_project_overview(page)
        page.locator("#tabs [data-panel=server]").click()
        page.locator("#linkDirectory").click()
        expect(page.locator("#serverHost")).to_have_value("test-new")
        expect(page.locator("#serverRoot")).to_have_value(project_path)
        page.locator("#serverHost").fill("test-lab")
        page.locator("#testDirectory").click()
        expect(page.locator("#directoryTestStatus")).to_contain_text("连接成功", timeout=45000)
        page.locator("#closeDirectory").click()
        page.locator("#tabs [data-panel=overview]").click()
        projects = page.request.get(url.split("#")[0].rstrip("/") + "/api/workspace").json()["projects"]
        assert projects[0]["host"] == "test-lab" and not projects[1]["host"]
        print("PASS local creation with draft server settings and unchanged bindings after testing")
        second = project_folder(page)
        assert second.parent.samefile(local) and not first.samefile(second)
        if os.name != "nt":
            from search_browser import check_cross_project
            check_cross_project(url, first)
        check_research(page, second)
        check_chat(page, second)
        # Moving one project preserves the old snapshot and the shared default.
        relocated = tmp / "新位置"
        page.locator("#storageButton").click()
        page.locator("#locationInput").fill(str(relocated))
        page.locator("#changeLocation").click()
        expect(page.locator("#folderPath")).to_contain_text(str(relocated))
        moved = Path(page.locator("#folderPath").inner_text().strip())
        assert moved.parent.samefile(relocated)
        for marker in ("memory/MEMORY.md", "memory/对话记录.md"):
            assert (moved / marker).read_bytes() == (second / marker).read_bytes()
        page.locator("#storageDialog .closeDialog").click()
        page.locator("#backHome").click()
        expect(saved.get_by_role("button")).to_have_count(2)
        existing.click()
        check_project_overview(page)
        expect(page.locator("#direction")).to_have_value("")
        assert first.samefile(project_folder(page))
        page.locator("#tabs [data-panel=chat]").click()
        expect(page.locator("#chatMessages .answer")).to_have_count(0)
        page.locator("#chatContext").click()
        expect(page.locator("#includeMemory")).to_be_disabled()
        page.locator("#contextDialog .closeDialog").click()
        page.locator("#tabs [data-panel=overview]").click()
        page.locator("#projectMemoryTab").click()
        expect(page.locator("#memoryText")).to_be_visible()
        expect(page.locator("#memoryText")).to_have_value("")
        assert not (first / "memory/MEMORY.md").read_bytes()
        page.locator("#tabs").get_by_role("button", name="研究", exact=True).click()
        expect(page.locator("#library")).to_be_visible()
        expect(page.locator("#docList")).to_contain_text("还没有导入文献。")
        page.locator("#tabs").get_by_role("button", name="文件", exact=True).click()
        expect(sqanti).to_be_visible()
        if "#terminal=" in url:
            check_settings(page, url)
        browser.close()


def check(tmp):
    host, client = tmp / "host", tmp / "client"
    for key in (host, client):
        subprocess.run(["ssh-keygen", "-q", "-t", "ed25519", "-N", "", "-f", key], check=True)
    port = available_port()
    config = tmp / "sshd_config"
    config.write_text(f"ListenAddress 127.0.0.1\nPort {port}\nHostKey {host}\nPidFile {tmp}/pid\n"
                      f"AuthorizedKeysFile {client}.pub\nStrictModes no\nPasswordAuthentication no\nUsePAM no\n")
    public = (tmp / "host.pub").read_text().split()
    (tmp / "known").write_text(f"[127.0.0.1]:{port} {public[0]} {public[1]}\n")
    (tmp / "ssh_config").write_text("Host test-new\n UserKnownHostsFile /dev/null\n GlobalKnownHostsFile /dev/null\n"
                                    f"Host test-lab test-new\n HostName 127.0.0.1\n Port {port}\n User {getpass.getuser()}\n"
                                    f" IdentityFile {client}\n IdentitiesOnly yes\n UserKnownHostsFile {tmp}/known\n")
    wrapper = tmp / "ssh"
    wrapper.write_text(f'#!/bin/sh\nexec /usr/bin/ssh -F "{tmp}/ssh_config" "$@"\n')
    wrapper.chmod(0o700)
    project = tmp / "地钱 课题'目录"
    nested = project / "SQANTI3" / "filter"
    nested.mkdir(parents=True)
    (project / ".vscode").mkdir()
    (project / ".env").touch()
    (project / "SQANTI3" / ".cache").mkdir()
    (nested / ".index").touch()
    # Hidden entries must not consume the first page or create a second page.
    for index in range(200):
        (nested / f".temp-{index}").touch()
    (nested / "tama.filtered.gtf").touch()
    (project / "empty").mkdir()
    (project / "empty" / ".keep").touch()
    remote_files_browser.fixtures(project)
    with subprocess.Popen(["/usr/sbin/sshd", "-D", "-e", "-f", config]) as sshd:
        try:
            env = dict(os.environ, PATH=str(tmp) + ":" + os.environ["PATH"], MOSSLAB_DATA_DIR=str(tmp / "db"))
            with subprocess.Popen([ROOT / "target/release/mosslab", "--port", "0"], env=env,
                                  stdout=subprocess.PIPE, text=True) as app:
                try:
                    app.stdout.readline()  # The ordinary URL has no terminal capability.
                    url = app.stdout.readline().strip().split()[-1]
                    check_access(url)
                    check_browser(url, str(project), tmp)
                finally:
                    app.terminate()
        finally:
            sshd.terminate()


if __name__ == "__main__":
    from personal_browser import run as personal_browser
    from personal_store import run as personal_store
    from project_home_browser import run as project_home
    from project_overview_browser import run as project_overview
    from project_state import run as project_state
    for backend in (False, True):
        for case in (project_overview, personal_store, personal_browser, project_state, project_home):
            with tempfile.TemporaryDirectory() as folder:
                case(Path(folder), backend)
    from codex_launch import check_launch
    check_launch()
    import unittest
    for name in ("test_chat_conversations.py", "test_install_ssh_key.py", "test_persistent_pty.py", "test_wechat_ilink.py", "test_mobile_approval.py", "test_approval_sequence.py",
                 "test_listener_upgrade.py", "test_context_remote.py", "test_context_share.py",
                 "test_codex_socket.py", "test_wechat_tasks.py", "test_managed_codex.py", "test_task_receipts.py", "test_search_project.py", "test_codex_sessions.py"):
        suite = unittest.defaultTestLoader.discover(str(ROOT / "tests"), pattern=name)
        if not unittest.TextTestRunner(verbosity=2).run(suite).wasSuccessful():
            raise SystemExit(1)
    with tempfile.TemporaryDirectory() as directory:
        check(Path(directory))
    print("PASS native file tree over OpenSSH in Chrome")
