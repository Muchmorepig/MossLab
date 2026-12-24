"""Offline checks for the same directory-only helper passed over SSH."""
import base64
import json
import os
from pathlib import Path
import subprocess
import sys
import tempfile
import unittest
from unittest.mock import patch


SCRIPT = (Path(__file__).resolve().parents[1] / "mosslab/search_project.py").read_text("utf-8")


def paths(result):
    return [b"/".join(base64.b64decode(p, validate=True) for p in parts)
            for parts in result["matches"]]


@unittest.skipUnless(sys.platform.startswith("linux"), "SSH helper runs on Linux")
class SearchProjectTests(unittest.TestCase):
    def setUp(self):
        folder = tempfile.TemporaryDirectory()
        self.addCleanup(folder.cleanup)
        self.root = Path(folder.name) / "课题 'A'"
        self.root.mkdir()
        self.ns = {}
        exec(SCRIPT, self.ns)

    def query(self, text):
        return self.ns["search"](str(self.root), text)

    def test_wire_paths_are_exact_and_only_metadata_is_read(self):
        sub = self.root / "RNA 定量"
        sub.mkdir()
        name = "Fig.1 $(test) 'é'.PDF"
        (sub / name).write_bytes(b"must never leak")
        payload = {"root": str(self.root), "query": " rNa   FIG.1   定量 "}
        encoded = base64.b64encode(json.dumps(payload).encode()).decode()
        source = SCRIPT + f"\nrun('{encoded}')\n"
        raw = subprocess.run([sys.executable, "-I", "-"], input=source.encode(), timeout=8,
                             stdout=subprocess.PIPE, check=True).stdout
        self.assertNotIn(b"must never leak", raw)
        self.assertEqual(paths(json.loads(raw)), [("RNA 定量/" + name).encode()])
        fd = os.open(os.fsencode(sub) + b"/\xff.pdf", os.O_CREAT | os.O_WRONLY, 0o600)
        os.close(fd)
        original = os.open
        def only_dirs(path, flags, **kwargs):
            self.assertTrue(flags & os.O_DIRECTORY and flags & os.O_NOFOLLOW)
            return original(path, flags, **kwargs)
        with patch("os.open", only_dirs), patch("os.read", side_effect=AssertionError):
            self.assertIn("RNA 定量/".encode() + b"\xff.pdf", paths(self.query("pdf")))

    def test_rank_visibility_and_special_files(self):
        for name in ("Z/FIG", "a/fig-2.pdf", "b/1fig.pdf", "figs/other.txt",
                     ".git/fig", "visible/.fig", "visible/.mosslab/fig"):
            path = self.root / name
            path.parent.mkdir(parents=True, exist_ok=True)
            path.touch()
        os.mkfifo(self.root / "fig.fifo")
        (self.root / "fig.alias").symlink_to("Z/FIG")
        (self.root / "fig.dir").symlink_to(self.root)
        result = self.query("Fig")
        self.assertEqual(paths(result), [b"Z/FIG", b"a/fig-2.pdf", b"b/1fig.pdf", b"figs/other.txt"])
        self.assertFalse(result["truncated"])
        self.assertEqual(paths(self.query("figs/other")), [b"figs/other.txt"])
        for text in (" ", "\0", "a" * 201):
            with self.assertRaises(ValueError):
                self.query(text)

    def test_top_results_and_limits(self):
        for i in range(67, -1, -1):
            (self.root / f"report-{i:02}").touch()
        (self.root / "REPORT").touch()
        rows = self.query("report")
        self.assertEqual(paths(rows), [b"REPORT"] + [f"report-{i:02}".encode() for i in range(59)])
        self.assertTrue(rows["truncated"])
        self.assertEqual(rows["scanned"], 69)
        self.ns["MAX_ENTRIES"] = 7
        rows = self.query("missing")
        self.assertTrue(rows["truncated"])
        self.assertEqual(rows["scanned"], 7)
        with patch("time.monotonic", side_effect=[0, 4]):
            self.assertTrue(self.query("missing")["truncated"])

    def test_directory_swaps_and_symlinked_ancestors(self):
        outside = self.root.parent / "elsewhere"
        outside.mkdir()
        (outside / "needle").touch()
        child = self.root / "sub"
        child.mkdir()
        original = os.open
        def swap(name, flags, **kwargs):
            if name == b"sub" and not child.is_symlink():
                child.rmdir()
                child.symlink_to(outside, target_is_directory=True)
            return original(name, flags, **kwargs)
        with patch("os.open", swap):
            rows = self.query("needle")
        self.assertEqual(paths(rows), [])
        self.assertTrue(rows["truncated"] and rows["skipped"])
        (outside / "nested").mkdir()
        with self.assertRaises(OSError):
            self.ns["search"](str(child / "nested"), "needle")


if __name__ == "__main__":
    unittest.main()
