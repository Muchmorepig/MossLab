"""Exercise the exact helper composition and PTY framing without an SSH account."""
import base64
import hashlib
import json
import os
from pathlib import Path
import select
import shutil
import stat
import subprocess
import sys
import tempfile
import unittest


MODULES = Path(__file__).resolve().parents[1] / "mosslab"
PREVIEW = (MODULES / "read_remote_file.py").read_bytes()
EDITOR = PREVIEW + b"\n" + (MODULES / "script_file.py").read_bytes()
RELAY = EDITOR + b"\n" + (MODULES / "remote_pty.py").read_bytes()


def encode(value):
    return base64.b64encode(value.encode()).decode()


def invoke(helper, query):
    data = helper + f"\nrun('{encode(json.dumps(query))}')\n".encode()
    return subprocess.run([sys.executable, "-I", "-S", "-"], input=data,
                          stdout=subprocess.PIPE, check=True, timeout=8).stdout


@unittest.skipUnless(os.name == "posix", "MossTerm local or SSH Unix helper")
class ScriptTest(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.root = Path(tmp.name).resolve()
        self.folder = self.root / "脚本 ' & 目录"
        self.folder.mkdir()
        self.file = self.folder / "plot $(touch unexpected).py"
        self.file.write_bytes(b'print("original")\n')
        self.file.chmod(0o750)
        self.query = self.preview(self.file)

    def preview(self, path):
        data = {"root": str(self.root), "parts": [encode(n) for n in path.relative_to(self.root).parts]}
        header, contents = invoke(PREVIEW, dict(data, limit=1024**2, prefix=True, versioned=True)).split(b"\n", 1)
        name, size, version = header.split()
        self.assertEqual((name, int(size)), (b"MLFILE2", len(contents)))
        return dict(data, revision=version.decode(), fingerprint="sha256:" + hashlib.sha256(contents).hexdigest())

    def write(self, query, text):
        return json.loads(invoke(EDITOR + b"\nrun = save_request", dict(query, text=text)))

    def launch(self, query, code=0):
        config = dict(mode="shell", rows=30, cols=100, root=str(self.root),
                      script={k: query[k] for k in ("parts", "revision", "fingerprint")})
        cmd = [sys.executable, "-I", "-S", "-u", "-c", f"import sys;exec(sys.stdin.buffer.read({len(RELAY)}))"]
        with subprocess.Popen(cmd, stdin=subprocess.PIPE, stdout=subprocess.PIPE, bufsize=0) as proc:
            def read(length):
                data = b""
                while len(data) < length:
                    self.assertTrue(select.select([proc.stdout], [], [], 6)[0])
                    chunk = proc.stdout.read(length - len(data))
                    self.assertTrue(chunk, "unexpected end of PTY")
                    data += chunk
                return data

            try:
                proc.stdin.write(RELAY + json.dumps(config).encode() + b"\n")
                self.assertEqual(read(7), b"MLPTY2\n")
                data = b""
                while True:
                    length = int.from_bytes(read(4), "big")
                    if not length:
                        break
                    self.assertLessEqual(length, 32768)
                    data += read(length)
                proc.stdin.close()
                self.assertEqual(proc.wait(timeout=5), code, data)
                return data.decode("utf-8")
            finally:
                if proc.poll() is None:
                    proc.kill()

    def test_atomic_save_and_repeated_revision(self):
        text = '\ufeffprint("地钱")\r\n'
        old = self.file.stat().st_ino
        result = self.write(self.query, text)
        self.assertNotEqual(self.file.stat().st_ino, old)
        self.assertEqual(stat.S_IMODE(self.file.stat().st_mode), 0o750)
        self.assertEqual(self.file.read_bytes(), text.encode())
        self.assertEqual(result["size"], len(text.encode()))
        current = self.preview(self.file)
        for field in ["fingerprint", "revision"]:
            self.assertEqual(current[field], result[field])
        self.assertEqual(self.write(self.query, "late")["error"], "conflict")
        self.assertEqual(self.file.read_bytes(), text.encode())
        self.assertNotIn("error", self.write(current, "print(2)"))
        self.assertEqual(list(self.folder.iterdir()), [self.file])

    def test_read_only_and_non_scripts(self):
        self.file.chmod(0o444)
        self.assertEqual(self.write(self.preview(self.file), "edit")["error"], "denied")
        self.file.chmod(0o640)
        for text in ["a" * (256 * 1024 + 1), "hello\0"]:
            self.assertEqual(self.write(self.preview(self.file), text)["error"], "denied")
        other = self.file.rename(self.folder / "image.pdf")
        self.assertEqual(self.write(self.preview(other), "edit")["error"], "denied")
        self.assertEqual(other.read_bytes(), b'print("original")\n')

    def test_redirected_paths_and_hardlinks(self):
        symlink = self.folder / "alias.py"
        symlink.symlink_to(self.file)
        parent = self.root / "alias"
        parent.symlink_to(self.folder, target_is_directory=True)
        for parts in [[self.folder.name, symlink.name], ["alias", self.file.name],
                      ["..", self.file.name], [".hidden.py"], ["x/y.py"]]:
            query = dict(self.query, parts=list(map(encode, parts)))
            self.assertEqual(self.write(query, "bad")["error"], "denied")
        os.link(self.file, self.folder / "hard.py")
        self.assertEqual(self.write(self.preview(self.file), "bad")["error"], "denied")
        self.assertEqual(self.file.read_bytes(), b'print("original")\n')

    def test_conflict_before_save_or_execution(self):
        self.file.write_text('print("must-not-run")\n')
        new = self.preview(self.file)
        for query in [self.query, dict(new, fingerprint=self.query["fingerprint"])]:
            self.assertEqual(self.write(query, "bad")["error"], "conflict")
            self.assertIn("文件已变化", self.launch(query, 1))
        self.assertEqual(self.file.read_bytes(), b'print("must-not-run")\n')

    def test_python_imports_and_original_path(self):
        (self.folder / "sibling.py").write_text("value = 42\n")
        self.file.write_text("import os, sys, sibling\n"
                             "assert sys.argv == [__file__] == [os.environ['MOSSTERM_SCRIPT_PATH']]\n"
                             "print('sibling', sibling.value)\n")
        self.assertIn("sibling 42", self.launch(self.preview(self.file)))

    def test_real_script_pty_and_no_shell_path_interpretation(self):
        self.assertIn("original", self.launch(self.query))
        self.assertFalse((self.root / "unexpected").exists())
        path = self.folder / "print.sh"
        path.write_text('test -t 0 && test -f "$MOSSTERM_SCRIPT_PATH" && echo script-ok\n')
        self.assertIn("script-ok", self.launch(self.preview(path)))

    @unittest.skipUnless(shutil.which("Rscript"), "R not installed")
    def test_rscript(self):
        path = self.folder / "draw.R"
        path.write_text('print("Rscript-ok")\n')
        self.assertIn("Rscript-ok", self.launch(self.preview(path)))


if __name__ == "__main__":
    unittest.main()
