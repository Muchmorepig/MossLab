"""Revisit a synthetic ATAC figure after its analysis folder has changed."""
import argparse
import base64
import hashlib
import json
from pathlib import Path
import tempfile

from native_smoke import EXE, PNG, launch, request
from result_records_smoke import PATH
from storage_smoke import serve


def stamp(content):
    return "sha256:" + hashlib.sha256(content).hexdigest()


def records(base, project, action="list", **fields):
    status, raw = request(base, PATH, dict(project=project, action=action, **fields), {"Origin": base})
    assert status == 200, (status, raw[:300])
    return json.loads(raw)["records"]


def revisit_native(data, saved, revised_digest):
    """The native preview API checks only files requested after reopening."""
    with launch(EXE, data) as proc:
        try:
            base = proc.stdout.readline().strip().split()[-1]
            token = proc.stdout.readline().strip().split("#terminal=")[1]
            headers = {"Origin": base, "X-MossLab-SSH": token}
            project = saved["project"]
            old, = records(base, project)
            assert old == saved

            def preview(key, fingerprint=True):
                parts = [base64.b64encode(p.encode()).decode() for p in old[key].split("/")]
                body = dict(project=project, parts=parts, fingerprint=fingerprint, **old["location"])
                return request(base, "/api/remote/preview", body, headers)

            def fingerprint(key):
                status, raw = preview(key)
                assert status == 200, (key, status, raw[:300])
                return json.loads(raw)["fingerprint"]

            assert preview("path", False) == (200, PNG)
            assert fingerprint("path") == old["fingerprint"]
            assert fingerprint("script") == revised_digest != old["script_fingerprint"]
            # A missing sample table is unverifiable. It is not a new version.
            status, raw = preview("input")
            assert status == 400 and "fingerprint" not in json.loads(raw)
            assert records(base, project) == [saved]
        finally:
            proc.terminate()


def run(python=False):
    with tempfile.TemporaryDirectory() as tmp:
        data = Path(tmp).resolve()
        with serve(data, python) as (api, base):
            project = api("projects", name="ATAC 组会示例")["id"]
            local = api("storage", project)["folder"]
            folder = Path(local) / "旧图"
            folder.mkdir()
            figure, script, samples = folder / "ATAC.png", folder / "plot.R", folder / "samples.tsv"
            figure.write_bytes(PNG)  # Placeholder only. No real study data.
            script.write_bytes(b"keep_all <- 1\n")
            samples.write_bytes(b"id\tstage\nA\t1d\nB\t3d\n")
            fields = dict(location={"local": local}, path="旧图/ATAC.png", script="旧图/plot.R",
                          input="旧图/samples.tsv", question="峰集筛选是否影响发育趋势？",
                          parameters="keep_all=1", note="保留全部峰作为比较基准。",
                          fingerprint=stamp(PNG), script_fingerprint=stamp(script.read_bytes()),
                          input_fingerprint=stamp(samples.read_bytes()))
            saved, = records(base, project, "save", **fields)
            assert saved["version"] == 1 and saved["question_id"] and saved["bound"]
            assert all(saved[key] == value for key, value in fields.items())

        script.write_bytes(b"keep_all <- 0\n")
        samples.unlink()
        if python:
            # The fallback can recall metadata offline but has no local preview API.
            with serve(data, True) as (_, base):
                assert records(base, project) == [saved]
            print("PASS ATAC record recall after restart without the original sources (Python)")
        else:
            revisit_native(data, saved, stamp(script.read_bytes()))
            print("PASS ATAC figure after restart, changed script, missing samples and intact original record")


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--python", action="store_true")
    run(parser.parse_args().python)
