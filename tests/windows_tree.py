"""Run the Windows binary, system SSH client and browser against a keyed test SSH endpoint."""
import asyncio
import base64
from contextlib import contextmanager
import json
import logging
import os
from pathlib import Path
import re
import subprocess
import sys
import tempfile

import asyncssh
from tree_browser import ROOT, check_browser


class KeyLogin(asyncssh.SSHServer):
    def __init__(self, client_key):
        self.client_key = client_key

    def begin_auth(self, username):
        return True

    def public_key_auth_supported(self):
        return True

    def validate_public_key(self, username, key):
        return username == "research" and key == self.client_key


async def serve(tmp):
    # The Linux CI job executes the production directory reader. Here the SSH
    # peer models its reply so the Windows job can exercise the actual client.
    async def directory(process):
        script = await process.stdin.read()
        match = re.search(r"\nrun\('([A-Za-z0-9+/=]+)'\)\s*\Z", script)
        if process.command != "python3 -I -" or not match:
            process.exit(1)
            return
        query = json.loads(base64.b64decode(match[1]))
        assert query["root"] == "/data/地钱 课题" and query["offset"] == 0
        parts = tuple(base64.b64decode(k).decode() for k in query["parts"])
        tree = {(): [("SQANTI3", "dir"), ("empty", "dir")],
                ("SQANTI3",): [("filter", "dir")], ("empty",): [],
                ("SQANTI3", "filter"): [("tama.filtered.gtf", "file")]}
        entries = [dict(name=name, kind=kind, key=base64.b64encode(name.encode()).decode())
                   for name, kind in tree[parts]]
        process.stdout.write(json.dumps(dict(entries=entries, next=None)) + "\n")
        process.exit(0)

    logging.basicConfig(level=logging.INFO)
    client = asyncssh.read_public_key(tmp / "client.pub")
    listener = await asyncssh.create_server(lambda: KeyLogin(client), "127.0.0.1", 0,
                                            server_host_keys=[str(tmp / "host")], process_factory=directory)
    print(listener.get_port(), flush=True)
    await listener.wait_closed()


@contextmanager
def running(command, **kwargs):
    with subprocess.Popen(command, stdout=subprocess.PIPE, text=True, encoding="utf-8", **kwargs) as proc:
        try:
            yield proc
        finally:
            proc.terminate()


def check(tmp):
    for name in ("client", "host"):
        key = asyncssh.generate_private_key("ssh-ed25519")
        key.write_private_key(tmp / name)
        key.write_public_key(tmp / (name + ".pub"))
    # The runner's temp directory grants OWNER RIGHTS through inheritance.
    # Scope the disposable client key to this test account, like an SSH key in .ssh.
    account = subprocess.check_output(["whoami"], text=True).strip()
    client = tmp / "client"
    subprocess.run(["icacls", client, "/inheritance:r", "/grant:r", f"{account}:F"], check=True)
    subprocess.run(["icacls", client, "/remove:g", "*S-1-3-4"], check=True)
    with running([sys.executable, __file__, "--serve", str(tmp)]) as server:
        port = int(server.stdout.readline())
        known = tmp / "known"
        known.write_bytes(f"[127.0.0.1]:{port} ".encode() + (tmp / "host.pub").read_bytes())
        config = tmp / "课题 SSH 配置"
        config.write_text(f'Host test-lab\n HostName 127.0.0.1\n Port {port}\n User research\n'
                          f' IdentityFile "{(tmp / "client").as_posix()}"\n IdentitiesOnly yes\n'
                          f' UserKnownHostsFile "{known.as_posix()}"\n', encoding="utf-8")
        ssh = Path(os.environ["SystemRoot"]) / "System32/OpenSSH/ssh.exe"
        payload = base64.b64encode(json.dumps(dict(root="/data/地钱 课题", parts=[], offset=0)).encode()).decode()
        probe = subprocess.run([ssh, "-T", "-F", config, "-oBatchMode=yes", "-oStrictHostKeyChecking=yes",
                                "test-lab", "python3 -I -"], input=f"\nrun('{payload}')\n".encode(),
                               stdout=subprocess.PIPE, timeout=15)
        assert probe.returncode == 0, "The system OpenSSH client could not connect to the test endpoint"
        env = dict(os.environ, MOSSLAB_DATA_DIR=str(tmp / "研究 数据"), MOSSLAB_SSH_CONFIG=str(config))
        # Occupy the default port to exercise the normal Windows launch fallback.
        import socket
        with socket.socket() as occupied:
            try:
                occupied.bind(("127.0.0.1", 8765))
                occupied.listen()
            except OSError:
                pass  # Another service already occupies the port.
            with running([ROOT / "target/release/mosslab.exe"], env=env) as app:
                url = app.stdout.readline().strip().split()[-1]
                assert url != "http://127.0.0.1:8765"
                check_browser(url, "/data/地钱 课题")


if __name__ == "__main__":
    if len(sys.argv) == 3 and sys.argv[1] == "--serve":
        asyncio.run(serve(Path(sys.argv[2])))
    else:
        with tempfile.TemporaryDirectory(prefix="mosslab test ") as tmp:
            check(Path(tmp))
        print("PASS Windows startup, native SSH client, project switching and file tree in Chrome")
