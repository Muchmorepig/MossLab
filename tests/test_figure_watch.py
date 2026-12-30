"""Exercise the isolated SSH helper locally with deterministic sample times."""
import base64
import hashlib
import json
import os
from pathlib import Path
import subprocess
import sys
import tempfile
import unittest


SCRIPT = (Path(__file__).resolve().parents[1] / "mosslab/read_remote_file.py").read_text("utf-8")


@unittest.skipUnless(sys.platform.startswith("linux"), "remote helper runs on Linux")
class FigureWatchTests(unittest.TestCase):
    def setUp(self):
        folder = tempfile.TemporaryDirectory()
        self.addCleanup(folder.cleanup)
        self.root = Path(folder.name)
        self.figure = self.root / "地钱 heatmap.pdf"
        self.figure.write_bytes(b"example")

    def invoke(self, path=None, on_sample="pass", **kwargs):
        parts = (path or self.figure).relative_to(self.root).parts
        query = {
            "root": str(self.root),
            "parts": [base64.b64encode(p.encode()).decode() for p in parts],
            "prefix": False, "limit": 100, "versioned": True, **kwargs,
        }
        payload = base64.b64encode(json.dumps(query).encode()).decode()
        # As in the native client, the script and its request go to stdin.
        script = SCRIPT + f"""
from pathlib import Path
figure = Path({str(self.figure)!r})
def sample(seconds):
    assert seconds == 2
    {on_sample}
time.sleep = sample
run('{payload}')
"""
        return subprocess.run(
            [sys.executable, "-I", "-"], input=script.encode(), check=True,
            stdout=subprocess.PIPE, timeout=5,
        ).stdout

    def revision(self):
        header, content = self.invoke().split(b"\n", 1)
        self.assertEqual(content, self.figure.read_bytes())
        protocol, size, token = header.split()
        self.assertEqual((protocol, int(size)), (b"MLFILE2", len(content)))
        self.assertEqual(len(token.split(b":")), 5)
        return token.decode()

    def test_result_check_returns_only_the_digest_or_a_large_file_stamp(self):
        expected = b"sha256:" + hashlib.sha256(self.figure.read_bytes()).hexdigest().encode() + b"\n"
        self.assertEqual(self.invoke(fingerprint=True), expected)
        self.figure.write_bytes(b"another")
        self.assertNotEqual(self.invoke(fingerprint=True), expected)
        with self.figure.open("wb") as stream:
            stream.truncate(64 * 1024**2 + 1)
        self.assertTrue(self.invoke(fingerprint=True).startswith(b"stat:"))
        link = self.figure.with_suffix(".link")
        link.symlink_to(self.figure)
        self.assertEqual(self.invoke(path=link, fingerprint=True), b"INVALID\n")

    def test_no_transfer_when_unchanged(self):
        token = self.revision()
        self.assertEqual(self.invoke(watch=True, revision=token), b"WAIT\n" * 45 + b"UNCHANGED\n")
        self.assertEqual(self.invoke(versioned=False), b"MLFILE1 7\nexample")
        self.assertEqual(self.invoke(limit=3).split(b"\n", 1)[1], b"")

    def test_atomic_replacement_with_same_timestamp_and_size(self):
        token = self.revision()
        original = self.figure.stat()
        temp = self.figure.with_suffix(".tmp")
        temp.write_bytes(b"changed")
        os.utime(temp, ns=(original.st_atime_ns, original.st_mtime_ns))
        temp.replace(self.figure)
        self.assertNotEqual(self.revision(), token)
        self.assertEqual(self.invoke(watch=True, revision=token), b"WAIT\nCHANGED\n")

    def test_wait_for_complete_rewrite(self):
        token = self.revision()
        self.figure.unlink()
        update = "if not figure.exists() or figure.stat().st_size < 2: figure.open('ab').write(b'x')"
        output = self.invoke(watch=True, revision=token, on_sample=update)
        self.assertEqual(output, b"WAIT\n" * 3 + b"CHANGED\n")
        self.figure.write_bytes(b"")
        self.assertEqual(self.invoke(watch=True, revision=token), b"WAIT\nWAIT\nINVALID\n")

    def test_recheck_paths_every_time(self):
        token = self.revision()
        update = "figure.unlink(); figure.symlink_to('other.pdf')"
        self.assertEqual(self.invoke(watch=True, revision=token, on_sample=update), b"WAIT\nINVALID\n")
        fifo = self.root / "pipe.pdf"
        os.mkfifo(fifo)
        alias = self.root / "alias"
        alias.symlink_to(self.root, target_is_directory=True)
        for path in [alias / "a.pdf", self.root / ".hidden.pdf", fifo, self.root / ".." / "a.pdf"]:
            self.assertEqual(self.invoke(path, watch=True, revision=token), b"INVALID\n")


if __name__ == "__main__":
    unittest.main()
