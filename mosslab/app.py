"""Start MossLab locally with python app.py."""
import argparse
import agenda
import base64
import binascii
import chat
import context_share
import evidence_reviews
import experience
import secrets
import io
import json
import os
import personal_store
import project_store
import re
import sqlite3
import remote_tree
import research_store
import result_records
import hypothesis_history
import storage
from contextlib import closing
from datetime import datetime, timezone
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from urllib.parse import urlsplit
from zipfile import ZIP_DEFLATED, ZipFile

ROOT = Path(__file__).resolve().parent
CONTEXT_KEY = secrets.token_hex(32)
DATA = Path(os.environ.get("MOSSLAB_DATA_DIR", Path.home() / ".mosslab"))
SCHEMA = """
CREATE TABLE IF NOT EXISTS project(id INTEGER PRIMARY KEY, name TEXT NOT NULL UNIQUE);
CREATE TABLE IF NOT EXISTS template(
 id INTEGER PRIMARY KEY, project INTEGER NOT NULL REFERENCES project(id), title TEXT NOT NULL,
 source TEXT NOT NULL, note TEXT NOT NULL, color TEXT NOT NULL, created TEXT NOT NULL,
 image BLOB, mime TEXT
);
"""
SAMPLE = """gene\tcell_type\tfraction\tmean_expression
Gene_A\tCell_A\t0.85\t2.4
Gene_A\tCell_B\t0.12\t0.3
Gene_B\tCell_A\t0.22\t0.5
Gene_B\tCell_B\t0.76\t1.8
"""


def connect():
    db = sqlite3.connect(DATA / "workspace.sqlite3", timeout=10)
    db.row_factory = sqlite3.Row
    db.execute("PRAGMA foreign_keys=ON")
    return db


def field(obj, key, limit, optional=False):
    value = obj.get(key, "")
    if not isinstance(value, str) or len(value) > limit or (not optional and not value.strip()):
        raise ValueError(f"请检查字段 {key}")
    return value.strip()


def unpack_image(encoded):
    if not encoded:
        return None, None
    header, sep, payload = encoded.partition(",")
    mime = {"data:image/png;base64": "image/png", "data:image/jpeg;base64": "image/jpeg"}.get(header)
    if not mime or not sep:
        raise ValueError("截图支持 PNG 和 JPEG")
    image = base64.b64decode(payload, validate=True)
    signature = b"\x89PNG\r\n\x1a\n" if mime == "image/png" else b"\xff\xd8\xff"
    if not image.startswith(signature) or len(image) > 3*1024**2:
        raise ValueError("请使用 3 MiB 以内的 PNG 或 JPEG 图片")
    return image, mime


def package(row):
    stream = io.BytesIO()
    with ZipFile(stream, "w", ZIP_DEFLATED) as archive:
        archive.write(ROOT / "plot_marker.py", "plot_marker.py")
        archive.writestr("example.tsv", SAMPLE)
        keys = ("title", "source", "note", "color", "created")
        archive.writestr("template.json", json.dumps({k:row[k] for k in keys}, ensure_ascii=False, indent=2))
        archive.writestr("README.md", "# " + row["title"] + "\n\n来源：" + row["source"] +
                         "\n\n收藏备注：" + row["note"] +
                         "\n\n示例表为模拟数据。安装 matplotlib>=3.7 后运行：\n\n"
                         "`python plot_marker.py example.tsv preview.pdf`\n\n"
                         "替换为自己的 TSV 即可重画。fraction 为 0–1 的检出比例，决定点面积；"
                         "mean_expression 为已计算的平均表达量，决定颜色。行列按首次出现顺序排列。"
                         "template.json 中的 color 可修改。输出文件支持 PDF 或 PNG。\n")
    return stream.getvalue()


class Handler(BaseHTTPRequestHandler):
    def send_bytes(self, code, body, mime, attachment=None):
        self.send_response(code)
        self.send_header("Content-Type", mime)
        self.send_header("Content-Length", str(len(body)))
        self.send_header("Cache-Control", "no-store")
        self.send_header("X-Frame-Options", "DENY")
        self.send_header("X-Content-Type-Options", "nosniff")
        if attachment:
            self.send_header("Content-Disposition", f'attachment; filename="{attachment}"')
        self.end_headers()
        self.wfile.write(body)

    def reply(self, code, value):
        self.send_bytes(code, json.dumps(value, ensure_ascii=False).encode(), "application/json; charset=utf-8")

    def stream_chat(self, obj):
        started = False

        def open_stream():
            nonlocal started
            # HTTP/1.0 delimits the live response by closing the connection.
            started = self.close_connection = True
            self.send_response(200)
            self.send_header("Content-Type", "application/x-ndjson; charset=utf-8")
            self.send_header("Cache-Control", "no-store")
            self.send_header("X-Content-Type-Options", "nosniff")
            self.send_header("Connection", "close")
            self.end_headers()
            return lambda text: send({"delta": text})

        def send(event):
            self.wfile.write(json.dumps(event, ensure_ascii=False).encode() + b"\n")
            self.wfile.flush()

        try:
            try:
                chat.handle(self.path, obj, field, open_stream)
            except chat.ModelError as error:
                if not started:
                    raise  # The HTTP status can still report an upstream error.
                send({"error": str(error)})
            else:
                send({"done": True})
        except OSError:
            self.close_connection = True  # The reader left or stopped generation.

    def local(self):
        port = self.server.server_port
        return self.headers.get("Host") in {f"localhost:{port}", f"127.0.0.1:{port}"}

    def do_GET(self):
        if not self.local():
            return self.reply(403, {"error":"仅限本机访问"})
        path = urlsplit(self.path).path
        if path == "/":
            launch = f'<script>window.mossContextCompat="{CONTEXT_KEY}";document.currentScript.remove()</script>'
            page = (ROOT / "index.html").read_bytes().replace(b"<!--context-compat-->", launch.encode())
            return self.send_bytes(200, page, "text/html; charset=utf-8")
        local_assets = {"/file-tree.js", "/context-share.js", "/context-share.css", "/research.js", "/research-workspace.js", "/research-workspace.css",
                        "/project-home.js", "/project-home.css", "/project-suggestions.js", "/results.js", "/results.css",
                        "/hypothesis-history.js", "/hypothesis-history.css",
                        "/evidence-reviews.js", "/evidence-reviews.css",
                        "/experience-core.js", "/experience-view.js", "/experience.js", "/experience.css",
                        "/agenda-core.js", "/agenda-model.js", "/agenda-state.js", "/agenda-view.js", "/agenda.js", "/agenda.css",
                        "/study-language.css",
                        "/study-home.css",
                        "/study-figures.css",
                        "/study-desk.css",
                        "/study-term.css",
                        "/study-figures.js",
                        "/study-desk.js",
                        "/study-search.css",
                        "/study-search.js",
                        "/workbench.css", "/chat.js", "/chat.css", "/chat-view.js",
                        "/chat-markdown.js", "/keybindings.js", "/shortcuts.js", "/shortcuts.css",
                        "/personal-core.js", "/personal-space.js", "/personal-chat.js", "/personal.css"}
        if path in local_assets or path in {"/markdown-it.js", "/markdown-it-LICENSE.txt", "/pdf.mjs", "/pdf.worker.mjs", "/jszip.js",
                    "/pdfjs-LICENSE.txt", "/jszip-LICENSE.txt"}:
            base = ROOT if path in local_assets else ROOT.parent / "target/mosslab-web"
            file = base / path[1:]
            if not file.is_file():
                return self.reply(404, {"error":"运行 python tools/prepare_web.py 准备解析组件"})
            mime = {".js":"text/javascript",".mjs":"text/javascript",".css":"text/css",".txt":"text/plain"}[file.suffix]
            return self.send_bytes(200,file.read_bytes(),mime+"; charset=utf-8")
        if path == "/mosslab-logo.webp":
            return self.send_bytes(200, (ROOT / "assets" / "mosslab-logo.webp").read_bytes(), "image/webp")
        if path in {"/fonts/P0.woff2", "/fonts/P1.woff2", "/fonts/P2-400.woff2", "/fonts/P2-600.woff2",
                    "/fonts/P3.woff2", "/fonts/P4.woff2", "/fonts/font-licenses.txt"}:
            mime = "font/woff2" if path.endswith(".woff2") else "text/plain; charset=utf-8"
            return self.send_bytes(200, (ROOT / path[1:]).read_bytes(), mime)
        with closing(connect()) as db:
            if path == "/api/workspace":
                projects = db.execute(remote_tree.PROJECTS).fetchall()
                rows = db.execute("SELECT id,project,title,source,note,color,created,image IS NOT NULL AS has_image FROM template ORDER BY id DESC").fetchall()
                return self.reply(200, {"projects":list(map(dict, projects)), "templates":list(map(dict, rows)),
                                        "default_location":storage.default_location(db)})
            route = re.fullmatch(r"/templates/(\d+)/(image|download)", path)
            if route:
                row = db.execute("SELECT * FROM template WHERE id=?", (route[1],)).fetchone()
                if row and route[2] == "download":
                    return self.send_bytes(200, package(row), "application/zip", f"mosslab-template-{row['id']}.zip")
                if row and row["image"]:
                    return self.send_bytes(200, row["image"], row["mime"])
        self.reply(404, {"error":"未找到"})

    def do_POST(self):
        origin = self.headers.get("Origin")
        if not self.local() or (origin and origin != "http://" + self.headers["Host"]):
            return self.reply(403, {"error":"仅限本机工作台"})
        if self.path == "/api/remote/context" and (
                not origin or self.headers.get("X-MossLab-SSH") != CONTEXT_KEY):
            return self.reply(403, {"error":"请从本次启动的工作台打开共享窗口。"})
        if self.path == "/api/personal" and not origin:
            return self.reply(403, {"error":"个人空间仅限本机工作台访问"})
        if self.path == "/api/research/results" and not origin:
            return self.reply(403, {"error":"研究结果仅限本机工作台访问"})
        if self.path == "/api/research/hypothesis-history" and not origin:
            return self.reply(403, {"error":"研究假设仅限本机工作台访问"})
        if self.path == "/api/research/evidence-reviews" and not origin:
            return self.reply(403, {"error":"假设复评仅限本机工作台访问"})
        if self.path == "/api/research/agenda" and not origin:
            return self.reply(403, {"error":"研究议程仅限本机工作台访问"})
        if self.path == "/api/research/experience" and not origin:
            return self.reply(403, {"error":"研究经验仅限本机工作台访问"})
        if self.path == "/api/directory/test" and not origin:
            return self.reply(403, {"error":"请从本机工作台测试连接"})
        if self.headers.get_content_type() != "application/json":
            return self.reply(415, {"error":"需要 JSON"})
        try:
            length = int(self.headers.get("Content-Length", "0"))
            limit = 64 if self.path == "/api/research/import" else 5
            if not 0 < length <= limit*1024**2:
                return self.reply(413, {"error":"输入内容过大或为空"})
            obj = json.loads(self.rfile.read(length))
            if not isinstance(obj, dict):
                raise ValueError("请求应为对象")
            if self.path == "/api/chat/complete" and obj.get("stream") is True:
                return self.stream_chat(obj)
            if self.path in ("/api/chat/models", "/api/chat/complete"):
                return self.reply(200, chat.handle(self.path, obj, field))
            if self.path == "/api/directory/test":
                host, root = field(obj, "host", 250), field(obj, "root", 4096)
                remote_tree.location(host, root)
                remote_tree.page(host, root, [], 0)
                return self.reply(200, {"ok": True})
            with closing(connect()) as db, db:
                if self.path == "/api/remote/context":
                    return self.reply(200, context_share.run(db, obj))
                if self.path == "/api/personal":
                    status, result = personal_store.run(db, obj)
                    db.commit()
                    return self.reply(status, result)
                if self.path == "/api/research/results":
                    result = result_records.run(db, obj)
                    db.commit()
                    return self.reply(200, result)
                if self.path == "/api/research/hypothesis-history":
                    result = hypothesis_history.run(db, obj)
                    db.commit()
                    return self.reply(200, result)
                if self.path == "/api/research/evidence-reviews":
                    result = evidence_reviews.run(db, obj, field)
                    db.commit()
                    return self.reply(200, result)
                if self.path == "/api/research/experience":
                    result = experience.run(db, obj)
                    db.commit()
                    return self.reply(200, result)
                if self.path == "/api/research/agenda":
                    result = agenda.run(db, obj)
                    db.commit()
                    return self.reply(200, result)
                if self.path.startswith("/api/research/"):
                    result = research_store.run(db, self.path, obj, field)
                    db.commit()
                    return self.reply(200,result)
                if self.path == "/api/projects":
                    attach = "host" in obj or "root" in obj
                    if attach:
                        host,root = field(obj,"host",250),field(obj,"root",4096)
                        remote_tree.location(host,root)
                        remote_tree.page(host,root,[],0)
                    cur = db.execute("INSERT INTO project(name) VALUES (?)", (field(obj,"name",120),))
                    if attach:
                        db.execute("INSERT INTO project_directory VALUES(?,?,?)", (cur.lastrowid,host,root))
                    storage.assign(db, cur.lastrowid, obj, field, new=True)
                elif self.path in ("/api/directory", "/api/tree"):
                    project = obj.get("project")
                    if type(project) is not int or not db.execute("SELECT 1 FROM project WHERE id=?", (project,)).fetchone():
                        raise ValueError("请选择有效的课题")
                    if self.path == "/api/directory":
                        host, root = field(obj, "host", 250), field(obj, "root", 4096)
                        remote_tree.location(host, root)
                        result = remote_tree.page(host, root, [], 0)
                        db.execute("INSERT INTO project_directory(project,host,root) VALUES (?,?,?) "
                                   "ON CONFLICT(project) DO UPDATE SET host=excluded.host,root=excluded.root",
                                   (project, host, root))
                        db.commit()
                    else:
                        loc = db.execute("SELECT host,root FROM project_directory WHERE project=?", (project,)).fetchone()
                        if loc is None:
                            raise ValueError("请先关联服务器目录")
                        if obj.get("host", loc[0]) != loc[0] or obj.get("root", loc[1]) != loc[1]:
                            raise ValueError("服务器目录已更改，请重新打开课题")
                        result = remote_tree.page(*loc, obj.get("parts"), obj.get("offset", 0))
                    return self.reply(200, result)
                elif self.path == "/api/templates":
                    project = obj.get("project")
                    if type(project) is not int or not db.execute("SELECT 1 FROM project WHERE id=?", (project,)).fetchone():
                        raise ValueError("请选择有效的项目")
                    color = field(obj, "color", 7)
                    if not re.fullmatch(r"#[0-9a-fA-F]{6}", color):
                        raise ValueError("请选择有效颜色")
                    image, mime = unpack_image(field(obj,"image",5*1024**2,True))
                    cur = db.execute("INSERT INTO template(project,title,source,note,color,created,image,mime) VALUES (?,?,?,?,?,?,?,?)",
                                     (project,field(obj,"title",160),field(obj,"source",1000),field(obj,"note",4000,True),color,
                                      datetime.now(timezone.utc).date().isoformat(),image,mime))
                else:
                    return self.reply(404, {"error":"未找到"})
                record_id = cur.lastrowid
            self.reply(201, {"id":record_id})
        except chat.ModelError as error:
            self.reply(error.status, {"error": str(error)})
        except sqlite3.IntegrityError:
            self.reply(409, {"error":"已有同名项目"})
        except project_store.StateTooLarge as error:
            self.reply(413, {"error":str(error)})
        except project_store.RevisionConflict as error:
            self.reply(409, {"error":str(error)})
        except (ValueError, binascii.Error) as error:
            self.reply(400, {"error":str(error)})
        except (OSError, sqlite3.Error):
            self.reply(500, {"error":"操作失败，请检查本地文件夹、读写权限和可用空间后重试"})


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--port", type=int, default=8765)
    args = parser.parse_args()
    DATA.mkdir(parents=True, exist_ok=True)
    with closing(connect()) as db:
        db.executescript(SCHEMA)
        db.executescript(personal_store.SCHEMA)
        db.execute(remote_tree.SCHEMA)
        db.executescript((ROOT / "research.sql").read_text(encoding="utf-8"))
        db.executescript((ROOT / "result_records.sql").read_text(encoding="utf-8"))
        db.executescript((ROOT / "hypothesis_history.sql").read_text(encoding="utf-8"))
        db.executescript((ROOT / "evidence_reviews.sql").read_text(encoding="utf-8"))
        db.executescript((ROOT / "experience.sql").read_text(encoding="utf-8"))
        db.executescript((ROOT / "agenda.sql").read_text(encoding="utf-8"))
        db.commit()
    server = ThreadingHTTPServer(("127.0.0.1", args.port), Handler)
    print(f"苔序已启动：http://127.0.0.1:{server.server_port}\n项目数据库：{DATA / 'workspace.sqlite3'}", flush=True)
    server.serve_forever()
