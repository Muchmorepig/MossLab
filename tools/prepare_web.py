"""Prepare version-pinned, local browser assets for the single-binary distribution."""
import base64
import hashlib
import io
import json
from pathlib import Path
import tarfile
from urllib.request import urlopen

ROOT = Path(__file__).resolve().parents[1]
ASSETS = ROOT / "target" / "mosslab-web"
PACKAGES = {
    ("qrcode-generator", "1.4.4"): {"qrcode.js": "qrcode.js"},
    ("markdown-it", "14.1.1"): {"dist/markdown-it.min.js": "markdown-it.js", "LICENSE": "markdown-it-LICENSE.txt"},
    ("papaparse", "5.5.3"): {"papaparse.min.js": "papaparse.js", "LICENSE": "papaparse-LICENSE.txt"},
    # The desktop runtime can lag behind Chrome. Bundle PDF.js's own compatibility
    # build, including its JavaScript polyfills, in both the UI and the worker.
    ("pdfjs-dist", "5.6.205"): {"legacy/build/pdf.min.mjs": "pdf.mjs", "legacy/build/pdf.worker.min.mjs": "pdf.worker.mjs",
                                 "LICENSE": "pdfjs-LICENSE.txt"},
    ("@xterm/xterm", "6.0.0"): {"lib/xterm.js": "xterm.js", "css/xterm.css": "xterm.css",
                                "LICENSE": "xterm-LICENSE.txt"},
    ("@xterm/addon-fit", "0.11.0"): {"lib/addon-fit.js": "addon-fit.js", "LICENSE": "fit-LICENSE.txt"},
    ("@xterm/addon-search", "0.16.0"): {"lib/addon-search.js": "addon-search.js", "LICENSE": "search-LICENSE.txt"},
    ("utif", "3.1.0"): {"UTIF.js": "utif.js", "LICENSE": "utif-LICENSE.txt"},
    ("pako", "2.1.0"): {"dist/pako.min.js": "pako.js", "LICENSE": "pako-LICENSE.txt"},
    ("jszip", "3.10.1"): {"dist/jszip.min.js": "jszip.js", "LICENSE.markdown": "jszip-LICENSE.txt"},
}


def prepare():
    ASSETS.mkdir(exist_ok=True, parents=True)
    for (name, version), members in PACKAGES.items():
        variant = "-legacy" if name == "pdfjs-dist" else ""
        basename = name.rsplit("/", 1)[-1]
        marker = ASSETS / (basename + "-" + version + variant + ".json")
        if marker.is_file():
            hashes = json.loads(marker.read_text())
            if all((ASSETS / n).is_file() and hashlib.sha256((ASSETS / n).read_bytes()).hexdigest() == hashes.get(n)
                   for n in members.values()):
                continue
        url = f"https://registry.npmjs.org/{name}"
        with urlopen(f"{url}/{version}", timeout=45) as response:
            integrity = json.load(response)["dist"]["integrity"]
        with urlopen(f"{url}/-/{basename}-{version}.tgz", timeout=90) as response:
            archive = response.read()
        if "sha512-" + base64.b64encode(hashlib.sha512(archive).digest()).decode() != integrity:
            raise RuntimeError(f"Invalid integrity for {name}@{version}")
        hashes = {}
        with tarfile.open(fileobj=io.BytesIO(archive), mode="r:gz") as tar:
            for member, filename in members.items():
                data = tar.extractfile("package/" + member).read()
                (ASSETS / filename).write_bytes(data)
                hashes[filename] = hashlib.sha256(data).hexdigest()
        marker.write_text(json.dumps(hashes))


if __name__ == "__main__":
    prepare()
