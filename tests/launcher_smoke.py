"""Exercise the two release entry points from a different working directory."""
import os
from pathlib import Path
import shutil
import subprocess
import tempfile
from urllib.parse import parse_qs, urlsplit

ROOT = Path(__file__).resolve().parents[1]
RELEASE = ROOT / "target/release"


def check_http(program, args, folder, standalone):
    with subprocess.Popen([program, *args, "--port", "0"], cwd=folder,
                          env={**os.environ, "MOSSLAB_DATA_DIR": str(folder)},
                          stdout=subprocess.PIPE, encoding="utf-8") as proc:
        try:
            base = proc.stdout.readline().strip().split()[-1]
            label, link = proc.stdout.readline().strip().split()
            assert label == "SSH" and link.startswith(base + "/#")
            params = parse_qs(urlsplit(link).fragment)
            assert len(params["terminal"][0]) == 43
            assert params.get("mode") == (["mossterm"] if standalone else None)
        finally:
            if proc.poll() is None:
                proc.terminate()
                proc.wait(timeout=10)


def check_commands(folder):
    # Validate the packaged argument vectors without opening a browser in CI.
    folder.mkdir()
    (folder / "bin").mkdir()
    core = folder / "bin/mosslab"
    core.write_text('#!/bin/sh\nprintf "%s\\n" "$@"\n')
    core.chmod(0o755)
    for name in ("MossLab", "MossTerm"):
        script = shutil.copy(ROOT / f"tools/macos/{name}.command", folder)
        args = subprocess.check_output(["/bin/sh", script], text=True).splitlines()
        assert args == ["--browser"] + (["--mossterm"] if name == "MossTerm" else [])


if __name__ == "__main__":
    with tempfile.TemporaryDirectory() as tmp:
        folder = Path(tmp)
        windows = os.name == "nt"
        core = RELEASE / ("mosslab.exe" if windows else "mosslab")
        term = RELEASE / ("mossterm.exe" if windows else "mossterm")
        subprocess.run([term, "--help"], cwd=folder, check=True, timeout=15)
        check_http(core, [], folder, False)
        check_http(core, ["--mossterm"], folder, True)
        if not windows:
            check_http(term, [], folder, True)
            check_commands(folder / "苔序 & MossLab")
    print("PASS launcher modes, temporary ports and private launch fragments")
