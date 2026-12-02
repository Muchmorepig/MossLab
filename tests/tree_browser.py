"""Exercise the native file tree in Chrome against an ephemeral loopback SSH server (Linux)."""
import getpass
import os
from pathlib import Path
import socket
import subprocess
import tempfile

from playwright.sync_api import expect, sync_playwright

ROOT = Path(__file__).resolve().parents[1]


def available_port():
    with socket.socket() as sock:
        sock.bind(("127.0.0.1", 0))
        return sock.getsockname()[1]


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
    (tmp / "ssh_config").write_text(f"Host test-lab\n HostName 127.0.0.1\n Port {port}\n User {getpass.getuser()}\n"
                                    f" IdentityFile {client}\n IdentitiesOnly yes\n UserKnownHostsFile {tmp}/known\n")
    wrapper = tmp / "ssh"
    wrapper.write_text(f'#!/bin/sh\nexec /usr/bin/ssh -F "{tmp}/ssh_config" "$@"\n')
    wrapper.chmod(0o700)
    project = tmp / "课题"
    nested = project / "SQANTI3" / "filter"
    nested.mkdir(parents=True)
    (nested / "tama.filtered.gtf").touch()
    (project / "empty").mkdir()
    with subprocess.Popen(["/usr/sbin/sshd", "-D", "-e", "-f", config]) as sshd:
        try:
            env = dict(os.environ, PATH=str(tmp) + ":" + os.environ["PATH"], MOSSLAB_DATA_DIR=str(tmp / "db"))
            with subprocess.Popen([ROOT / "target/release/mosslab", "--port", "0"], env=env,
                                  stdout=subprocess.PIPE, text=True) as app:
                try:
                    url = app.stdout.readline().strip().split()[-1]
                    with sync_playwright() as playwright:
                        browser = playwright.chromium.launch(channel="chrome", args=["--no-sandbox"])
                        page = browser.new_page()
                        page.goto(url)
                        page.get_by_role("button", name="关联服务器目录").click()
                        page.get_by_label("SSH 主机").fill("test-lab")
                        page.get_by_label("项目根目录").fill(str(project))
                        page.get_by_role("button", name="连接并保存").click()
                        sqanti = page.locator("summary", has_text="SQANTI3")
                        sqanti.click()
                        page.locator("summary", has_text="filter").click()
                        leaf = page.get_by_text("tama.filtered.gtf", exact=True)
                        expect(leaf).to_be_visible()
                        sqanti.click()
                        expect(leaf).to_be_hidden()
                        page.locator("summary", has_text="empty").click()
                        expect(page.get_by_text("空目录", exact=True)).to_be_visible()
                        page.get_by_role("button", name="新建课题").click()
                        page.get_by_label("课题名称").fill("另一个课题")
                        page.get_by_role("button", name="创建", exact=True).click()
                        expect(page.locator("#tree summary")).to_have_count(0)
                        page.locator("#project").select_option(label="我的第一个课题")
                        expect(sqanti).to_be_visible()
                        page.reload()
                        expect(sqanti).to_be_visible()
                        browser.close()
                finally:
                    app.terminate()
        finally:
            sshd.terminate()


if __name__ == "__main__":
    with tempfile.TemporaryDirectory() as directory:
        check(Path(directory))
    print("PASS native file tree over OpenSSH in Chrome")
