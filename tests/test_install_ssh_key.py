"""Run the SSH enrollment payload in an isolated temporary home, without SSH."""
import base64
import os
from pathlib import Path
import stat
import subprocess
import sys
import tempfile
import unittest
from concurrent.futures import ThreadPoolExecutor


SCRIPT = Path(__file__).resolve().parents[1] / "mosslab" / "install_ssh_key.py"
COMMAND = [sys.executable, "-I", "-c", SCRIPT.read_text(encoding="utf-8")]
HEADER = b"\0\0\0\x0bssh-ed25519\0\0\0\x20"
KEY = base64.b64encode(HEADER + bytes(range(32)))
OTHER = base64.b64encode(HEADER + bytes(range(32, 64)))
ENTRY = b"ssh-ed25519 " + KEY + b" mosslab\n"


@unittest.skipUnless(sys.platform.startswith("linux"), "Linux remote payload")
class KeyEnrollment(unittest.TestCase):
    def setUp(self):
        folder = tempfile.TemporaryDirectory()
        self.addCleanup(folder.cleanup)
        self.home = Path(folder.name) / "home with spaces"
        self.home.mkdir(mode=0o700)
        self.ssh = self.home / ".ssh"
        self.keys = self.ssh / "authorized_keys"

    def invoke(self, *args, status=0):
        result = subprocess.run(COMMAND + list(args), env=dict(os.environ, HOME=str(self.home)),
                                stdin=subprocess.DEVNULL, capture_output=True, timeout=8)
        self.assertEqual(result.returncode, status, result.stderr)
        self.assertEqual((result.stdout, result.stderr), (b"", b""))

    def test_creation_and_parallel_retry(self):
        with ThreadPoolExecutor(max_workers=4) as pool:
            list(pool.map(self.invoke, [KEY] * 4))
        self.assertEqual(self.keys.read_bytes(), ENTRY)
        self.assertEqual(stat.S_IMODE(self.ssh.stat().st_mode), 0o700)
        self.assertEqual(stat.S_IMODE(self.keys.stat().st_mode), 0o600)
        self.assertEqual(list(self.ssh.iterdir()), [self.keys])

    def test_preserves_bytes_and_existing_restrictions(self):
        self.ssh.mkdir(mode=0o700)
        restricted = b'command="run task",restrict ssh-ed25519 ' + KEY + b' locked\r\n'
        self.keys.write_bytes(restricted)
        self.keys.chmod(0o640)
        self.invoke(KEY)
        self.assertEqual(self.keys.read_bytes(), restricted)
        prior = b"  # " + ENTRY + b"ssh-ed25519 " + OTHER + b" previous\xff"
        self.keys.write_bytes(prior)
        self.invoke(KEY)
        self.invoke(KEY)
        self.assertEqual(self.keys.read_bytes(), prior + b"\n" + ENTRY)
        self.assertEqual(stat.S_IMODE(self.keys.stat().st_mode), 0o640)

    def test_rejects_malformed_and_multiple_keys_before_writing(self):
        for args in [(), (KEY, OTHER), (KEY + b"\n" + OTHER,), (KEY[:-1] + b"!",),
                     (b"A" * 68,), (base64.b64encode(HEADER + bytes(31)),),
                     (base64.b64encode(HEADER.replace(b"ssh-", b"bad-") + bytes(32)),)]:
            self.invoke(*args, status=41)
            self.assertFalse(self.ssh.exists())

    def test_rejects_links_and_non_regular_files(self):
        other = self.home.parent / "other"
        other.mkdir()
        self.ssh.symlink_to(other)
        self.invoke(KEY, status=42)
        self.assertFalse(list(other.iterdir()))
        self.ssh.unlink()
        self.ssh.mkdir(mode=0o700)
        target = other / "target"
        target.write_bytes(b"original")
        self.keys.symlink_to(target)
        self.invoke(KEY, status=42)
        self.keys.unlink()
        os.link(target, self.keys)
        self.invoke(KEY, status=42)
        self.assertEqual(target.read_bytes(), b"original")
        self.keys.unlink()
        os.mkfifo(self.keys)
        self.invoke(KEY, status=42)

    def test_insecure_modes_are_left_alone(self):
        self.ssh.mkdir(mode=0o700)
        self.keys.write_bytes(b"keep")
        self.keys.chmod(0o600)
        for path, mode in [(self.home, 0o777), (self.ssh, 0o770),
                           (self.keys, 0o666), (self.keys, 0o400)]:
            old = stat.S_IMODE(path.stat().st_mode)
            path.chmod(mode)
            self.invoke(KEY, status=42)
            self.assertEqual(stat.S_IMODE(path.stat().st_mode), mode)
            path.chmod(old)
            self.assertEqual(self.keys.read_bytes(), b"keep")


if __name__ == "__main__":
    unittest.main()
