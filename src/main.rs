#![deny(unsafe_code)]
#![cfg_attr(windows, windows_subsystem = "windows")]

#[cfg(windows)]
mod desktop;

mod chat;
mod credentials;
mod models;
mod preferences;
mod personal;
mod project_state;
mod directory;
#[cfg(any(windows, test))]
mod ssh_setup;
mod nas;
mod research;
mod result_records;
mod hypothesis_history;
mod evidence_reviews;
mod experience;
mod agenda;
mod remote_files;
mod workbook;
mod storage;
mod terminal;
mod mossterm;
mod local_terminal;
mod mobile;
mod codex_sessions;
mod context_share;

use axum::{
    body::{to_bytes, Body}, extract::{Request, State},
    http::{header, HeaderMap, Method, StatusCode}, response::Response, Router,
};
use base64::{engine::general_purpose::STANDARD, Engine};
use rusqlite::{params, Connection, OptionalExtension};
use serde_json::{json, Value};
use std::{
    env, fs, io::{self, Cursor, Write}, net::Ipv4Addr,
    path::{Path, PathBuf}, sync::Arc, time::Duration,
};
use tokio::{net::TcpListener, sync::Semaphore};
use zip::{write::SimpleFileOptions, CompressionMethod, ZipWriter};

const PAGE: &str = include_str!("../mosslab/index.html");
const LOGO: &[u8] = include_bytes!("../mosslab/assets/mosslab-logo.webp");
const PLOT: &str = include_str!("../mosslab/plot_marker.py");
const SAMPLE: &str = "gene\tcell_type\tfraction\tmean_expression\nGene_A\tCell_A\t0.85\t2.4\nGene_A\tCell_B\t0.12\t0.3\nGene_B\tCell_A\t0.22\t0.5\nGene_B\tCell_B\t0.76\t1.8\n";
const SCHEMA: &str = "
CREATE TABLE IF NOT EXISTS project(id INTEGER PRIMARY KEY, name TEXT NOT NULL UNIQUE);
CREATE TABLE IF NOT EXISTS project_directory(
 project INTEGER PRIMARY KEY REFERENCES project(id), host TEXT NOT NULL, root TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS mobile_terminal(
 project INTEGER NOT NULL REFERENCES project(id), host TEXT NOT NULL, root TEXT NOT NULL,
 slot TEXT NOT NULL UNIQUE, persistent INTEGER NOT NULL DEFAULT 0, wechat INTEGER NOT NULL DEFAULT 0,
 PRIMARY KEY(project,host,root)
);
CREATE TABLE IF NOT EXISTS shell_integration(
 slot TEXT PRIMARY KEY, enabled INTEGER NOT NULL CHECK(enabled IN (0,1))
);
CREATE TABLE IF NOT EXISTS codex_terminal_names(
 slot TEXT NOT NULL REFERENCES mobile_terminal(slot) ON DELETE CASCADE,
 lane INTEGER NOT NULL CHECK(lane BETWEEN 0 AND 31), name TEXT NOT NULL,
 PRIMARY KEY(slot,lane)
);
CREATE TABLE IF NOT EXISTS app_preferences(
 id INTEGER PRIMARY KEY CHECK(id=1), theme TEXT NOT NULL DEFAULT 'auto', history INTEGER NOT NULL DEFAULT 6,
 nav_icons_only INTEGER NOT NULL DEFAULT 0 CHECK(nav_icons_only IN (0,1)),
 language TEXT NOT NULL DEFAULT 'zh-CN' CHECK(language IN ('zh-CN','en'))
);
CREATE TABLE IF NOT EXISTS template(
 id INTEGER PRIMARY KEY, project INTEGER NOT NULL REFERENCES project(id), title TEXT NOT NULL,
 source TEXT NOT NULL, note TEXT NOT NULL, color TEXT NOT NULL, created TEXT NOT NULL,
 image BLOB, mime TEXT
);
";
const IMAGE_LIMIT: usize = 3 * 1024 * 1024;
const TERMINAL_LIMIT: usize = 32;

#[derive(Clone)]
struct App {
    db: Arc<PathBuf>,
    port: u16,
    slots: Arc<Semaphore>,
    terminals: Arc<Semaphore>,
    transfers: Arc<Semaphore>,
    search_slots: Arc<Semaphore>,
    local_search_slots: Arc<Semaphore>,
    nas_slots: Arc<Semaphore>,
    tickets: remote_files::Tickets,
    workbooks: remote_files::Workbooks,
    terminal_key: Arc<str>,
}

struct Problem(StatusCode, &'static str);
type Result<T> = std::result::Result<T, Problem>;
fn bad(message: &'static str) -> Problem { Problem(StatusCode::BAD_REQUEST, message) }
fn internal<E: std::fmt::Display>(err: E) -> Problem {
    eprintln!("MossLab: {err}");
    Problem(StatusCode::INTERNAL_SERVER_ERROR, "操作失败，请检查数据目录的读写权限和可用空间后重试")
}
impl From<rusqlite::Error> for Problem {
    fn from(e: rusqlite::Error) -> Self { internal(e) }
}
fn response(status: StatusCode, mime: &str, body: impl Into<Body>) -> Response {
    Response::builder().status(status)
        .header(header::CONTENT_TYPE, mime).header(header::CACHE_CONTROL, "no-store")
        .header("X-Content-Type-Options", "nosniff")
        .header("X-Frame-Options", "DENY")
        .header("Content-Security-Policy", "default-src 'none'; script-src 'self' 'unsafe-inline'; worker-src 'self'; style-src 'self' 'unsafe-inline'; font-src 'self'; img-src 'self' blob:; connect-src 'self' https://www.ebi.ac.uk http://127.0.0.1:11434; frame-ancestors 'none'; base-uri 'none'; form-action 'none'")
        .body(body.into()).expect("static response headers")
}
fn json_response(status: StatusCode, value: Value) -> Response {
    response(status, "application/json; charset=utf-8", value.to_string())
}
fn connection(path: &Path) -> rusqlite::Result<Connection> {
    let db = Connection::open(path)?;
    db.busy_timeout(Duration::from_secs(5))?;
    db.execute_batch("PRAGMA foreign_keys=ON;")?;
    Ok(db)
}
fn field<'a>(obj: &'a Value, key: &str, limit: usize, optional: bool) -> Result<&'a str> {
    let text = match obj.get(key) {
        None if optional => "",
        value => value.and_then(Value::as_str).ok_or_else(|| bad("文本字段缺失或类型错误"))?,
    };
    if text.chars().count() > limit || (!optional && text.trim().is_empty()) {
        return Err(bad("文本为空或过长"));
    }
    Ok(text.trim())
}
fn image_data(input: &str) -> Result<(Option<Vec<u8>>, Option<&'static str>)> {
    if input.is_empty() { return Ok((None, None)); }
    let (mime, data, signature): (_, _, &[u8]) =
        if let Some(data) = input.strip_prefix("data:image/png;base64,") {
            ("image/png", data, b"\x89PNG\r\n\x1a\n")
        } else if let Some(data) = input.strip_prefix("data:image/jpeg;base64,") {
            ("image/jpeg", data, b"\xff\xd8\xff")
        } else { return Err(bad("仅支持 PNG 或 JPEG")); };
    if data.len() > IMAGE_LIMIT * 4 / 3 { return Err(bad("截图超过 3 MiB")); }
    let bytes = STANDARD.decode(data).map_err(|_| bad("截图编码无效"))?;
    if !bytes.starts_with(signature) { return Err(bad("图片格式不匹配")); }
    Ok((Some(bytes), Some(mime)))
}
fn package(meta: &Value) -> Result<Vec<u8>> {
    let readme = format!("# {}\n\n来源：{}\n\n收藏备注：{}\n\n示例表为模拟数据。安装 matplotlib>=3.7 后运行：\n\n`python plot_marker.py example.tsv preview.pdf`\n\n替换 TSV 即可重画，fraction 为 0–1 的检出比例，mean_expression 为平均表达量。行列按首次出现顺序排列。可修改 template.json 中的 color。支持 PDF 和 PNG。\n",
                         meta["title"].as_str().unwrap_or(""), meta["source"].as_str().unwrap_or(""), meta["note"].as_str().unwrap_or(""));
    let config = serde_json::to_string_pretty(meta).map_err(internal)?;
    let mut writer = ZipWriter::new(Cursor::new(Vec::new()));
    let options = SimpleFileOptions::default().compression_method(CompressionMethod::Stored);
    for (name, text) in [("plot_marker.py", PLOT), ("example.tsv", SAMPLE),
                         ("template.json", config.as_str()), ("README.md", readme.as_str())] {
        writer.start_file(name, options).map_err(internal)?;
        writer.write_all(text.as_bytes()).map_err(internal)?;
    }
    Ok(writer.finish().map_err(internal)?.into_inner())
}
fn list_workspace(db: &Connection) -> Result<Value> {
    let mut project_query = db.prepare(
        "SELECT p.id,p.name,d.host,d.root,COALESCE(t.auto_collapse,0),
                EXISTS(SELECT 1 FROM project_nas n WHERE n.project=p.id) FROM project p
         LEFT JOIN project_directory d ON d.project=p.id
         LEFT JOIN project_terminal_settings t ON t.project=p.id ORDER BY p.id")?;
    let projects = project_query.query_map([], |r| Ok(json!({
        "id":r.get::<_,i64>(0)?, "name":r.get::<_,String>(1)?,
        "host":r.get::<_,Option<String>>(2)?, "root":r.get::<_,Option<String>>(3)?,
        "terminal_auto_collapse":r.get::<_,bool>(4)?, "has_nas":r.get::<_,bool>(5)?
    })))?.collect::<rusqlite::Result<Vec<_>>>()?;
    let mut template_query = db.prepare("SELECT id,project,title,source,note,color,created,image IS NOT NULL FROM template ORDER BY id DESC")?;
    let templates = template_query.query_map([], |r| Ok(json!({
        "id":r.get::<_,i64>(0)?, "project":r.get::<_,i64>(1)?,
        "title":r.get::<_,String>(2)?, "source":r.get::<_,String>(3)?,
        "note":r.get::<_,String>(4)?, "color":r.get::<_,String>(5)?,
        "created":r.get::<_,String>(6)?, "has_image":r.get::<_,i64>(7)?
    })))?.collect::<rusqlite::Result<Vec<_>>>()?;
    let status_bar = db.query_row("SELECT status_bar FROM terminal_settings WHERE id=1", [],
        |r| r.get::<_,bool>(0)).optional()?.unwrap_or(true);
    let figure_layout = db.query_row("SELECT figure_layout FROM terminal_figure_settings WHERE id=1", [],
        |r| r.get::<_,String>(0)).optional()?.unwrap_or_else(|| "top".to_owned());
    Ok(json!({"projects":projects, "templates":templates, "default_location":storage::default_location(db)?,
              "terminal_status_bar":status_bar, "figure_layout":figure_layout}))
}
fn template_archive(db: &Connection, id: i64) -> Result<Vec<u8>> {
    let meta = db.query_row("SELECT title,source,note,color,created FROM template WHERE id=?", [id],
        |r| Ok(json!({"title":r.get::<_,String>(0)?, "source":r.get::<_,String>(1)?,
                      "note":r.get::<_,String>(2)?, "color":r.get::<_,String>(3)?, "created":r.get::<_,String>(4)?})))
        .optional()?.ok_or(Problem(StatusCode::NOT_FOUND, "未找到图表模板"))?;
    package(&meta)
}
fn stored_file(db: &Connection, path: &str) -> Result<Response> {
    let missing = || Problem(StatusCode::NOT_FOUND, "未找到");
    let (id, action) = path.strip_prefix("/templates/").and_then(|p| p.split_once('/')).ok_or_else(missing)?;
    let id: i64 = id.parse().map_err(|_| missing())?;
    match action {
        "image" => {
            let (bytes, mime): (Vec<u8>, String) = db.query_row(
                "SELECT image,mime FROM template WHERE id=? AND image IS NOT NULL", [id],
                |r| Ok((r.get(0)?,r.get(1)?))).optional()?.ok_or_else(missing)?;
            let content_type = match mime.as_str() {
                "image/png" => "image/png", "image/jpeg" => "image/jpeg", _ => return Err(missing())
            };
            Ok(response(StatusCode::OK, content_type, bytes))
        }
        "download" => {
            let mut reply = response(StatusCode::OK, "application/zip", template_archive(db, id)?);
            reply.headers_mut().insert(header::CONTENT_DISPOSITION,
                format!("attachment; filename=\"mosslab-template-{id}.zip\"").parse().map_err(internal)?);
            Ok(reply)
        }
        _ => Err(missing()),
    }
}
fn store_record(db: &Connection, path: &str, obj: &Value) -> Result<Response> {
    if path == "/api/projects" {
        let name = field(obj,"name",120,false)?;
        let location = if obj.get("host").is_some() || obj.get("root").is_some() {
            Some(directory::verified_root(obj)?)
        } else { None };
        let tx = db.unchecked_transaction()?;
        let changed = tx.execute("INSERT INTO project(name) VALUES (?) ON CONFLICT(name) DO NOTHING",
                                 [name])?;
        if changed == 0 { return Err(Problem(StatusCode::CONFLICT, "已有同名课题")); }
        let id = tx.last_insert_rowid();
        if let Some((host,root,_)) = location {
            tx.execute("INSERT INTO project_directory VALUES(?,?,?)",params![id,host,root])?;
        }
        models::init_project(&tx, id)?;
        storage::create(&tx, id, obj)?;
        tx.commit()?;
        return Ok(json_response(StatusCode::CREATED,json!({"id":id})));
    } else {
        let project = obj["project"].as_i64().ok_or_else(|| bad("请选择课题"))?;
        if !db.query_row("SELECT EXISTS(SELECT 1 FROM project WHERE id=?)",[project],|r| r.get::<_,bool>(0))? {
            return Err(bad("请选择有效的课题"));
        }
        let color = field(obj,"color",7,false)?;
        if color.len()!=7 || !color.starts_with('#') || !color.as_bytes()[1..].iter().all(u8::is_ascii_hexdigit) {
            return Err(bad("颜色格式应为 #RRGGBB"));
        }
        let (image, mime) = image_data(field(obj,"image",5*1024*1024,true)?)?;
        db.execute("INSERT INTO template(project,title,source,note,color,created,image,mime) VALUES (?,?,?,?,?,date('now'),?,?)",
                   params![project,field(obj,"title",160,false)?,field(obj,"source",1000,false)?,
                           field(obj,"note",4000,true)?,color,image,mime])?;
    }
    Ok(json_response(StatusCode::CREATED, json!({"id":db.last_insert_rowid()})))
}

fn local_request(headers: &HeaderMap, port: u16) -> bool {
    let host = headers.get(header::HOST).and_then(|h| h.to_str().ok()).unwrap_or("");
    (host == format!("127.0.0.1:{port}") || host == format!("localhost:{port}"))
        && headers.get(header::ORIGIN).is_none_or(|h| h.as_bytes() == format!("http://{host}").as_bytes())
}
async fn handle(app: App, request: Request) -> Result<Response> {
    if !local_request(request.headers(), app.port) { return Err(Problem(StatusCode::FORBIDDEN,"仅限本机访问")); }
    let method = request.method().clone();
    let path = request.uri().path().to_owned();
    if method == Method::GET && matches!(path.as_str(), "/" | "/mossterm-space.html") {
        let nested = path == "/mossterm-space.html";
        let markup = if nested {
            PAGE.replacen("<title>", r#"<script src="/term-child.js"></script><title>"#, 1)
        } else { PAGE.to_owned() };
        let mut page = response(StatusCode::OK, "text/html; charset=utf-8", markup.replace("<!--native-settings-->", include_str!("../mosslab/settings.html")).replace(
            "<!--native-terminal-->", &format!(r#"{}<link rel="stylesheet" href="/remote-files.css"><link rel="stylesheet" href="/settings.css"><link rel="stylesheet" href="/theme.css"><script src="/ui-en.js"></script><script src="/ui-lab-en.js"></script><script src="/ui-locale.js"></script><script src="/settings.js"></script><script src="/markdown-links.js"></script><script src="/file-content.js"></script><link rel="stylesheet" href="/script-editor.css"><script src="/script-editor.js"></script><link rel="stylesheet" href="/preview-window.css"><script src="/preview-window.js"></script><script src="/remote-files.js"></script><link rel="stylesheet" href="/file-search.css"><script src="/file-search.js"></script><script src="/nas.js"></script><link rel="stylesheet" href="/codex-center.css"><link rel="stylesheet" href="/conversation-reader.css"><script src="/conversation-reader.js"></script><script src="/codex-center.js"></script><script src="/terminal-panes.js"></script><link rel="stylesheet" href="/mossterm.css"><link rel="stylesheet" href="/term-home.css"><script src="/term-landscape.js"></script><link rel="stylesheet" href="/theme-center.css"><link rel="stylesheet" href="/theme-studio.css"><script src="/theme-studio.js"></script><script src="/theme-center.js"></script><script src="/term-home.js"></script><link rel="stylesheet" href="/term-workspace.css"><script src="/term-workspace.js"></script><link rel="stylesheet" href="/term-dock.css"><script src="/term-layout.js"></script><link rel="stylesheet" href="/terminal-appearance.css"><script src="/terminal-appearance.js"></script><script src="/workbench-controls.js"></script><script src="/term-dock.js"></script><script src="/mossterm.js"></script><script src="/cli-activity.js"></script><script src="/terminal.js" data-terminal-limit="{TERMINAL_LIMIT}"></script>"#, include_str!("../mosslab/mossterm.html"))));
        let csp = page.headers()[header::CONTENT_SECURITY_POLICY].to_str().unwrap()
            .replace("connect-src 'self'", &format!("connect-src 'self' ws://127.0.0.1:{0} ws://localhost:{0}", app.port));
        // Only the extra, same-origin terminal view can be embedded. The main
        // page and every download still reject all ancestors. No launch token
        // is included in the HTML, frame URL or browsing history.
        let csp = if nested {
            page.headers_mut().insert(header::X_FRAME_OPTIONS, header::HeaderValue::from_static("SAMEORIGIN"));
            csp.replace("frame-ancestors 'none'", "frame-ancestors 'self'")
        } else {
            let host = request.headers()[header::HOST].to_str().unwrap();
            format!("{csp}; frame-src http://{host}/mossterm-space.html")
        };
        page.headers_mut().insert(header::CONTENT_SECURITY_POLICY, csp.parse().unwrap());
        return Ok(page);
    }
    if method == Method::GET && path == "/mosslab-logo.webp" {
        return Ok(response(StatusCode::OK, "image/webp", LOGO));
    }
    if method == Method::GET {
        let asset: Option<(&str, &'static [u8])> = match path.as_str() {
            "/file-tree.js" => Some(("text/javascript", include_bytes!("../mosslab/file-tree.js"))),
            "/term-child.js" => Some(("text/javascript", include_bytes!("../mosslab/term-child.js"))),
            "/theme-center.js" => Some(("text/javascript", include_bytes!("../mosslab/theme-center.js"))),
            "/theme-center.css" => Some(("text/css", include_bytes!("../mosslab/theme-center.css"))),
            "/theme-studio.js" => Some(("text/javascript", include_bytes!("../mosslab/theme-studio.js"))),
            "/theme-studio.css" => Some(("text/css", include_bytes!("../mosslab/theme-studio.css"))),
            "/scenes/aurora-ink.webp" => Some(("image/webp", include_bytes!("../mosslab/scenes/aurora-ink.webp"))),
            "/scenes/aurora-print.webp" => Some(("image/webp", include_bytes!("../mosslab/scenes/aurora-print.webp"))),
            "/scenes/bamboo-ink.webp" => Some(("image/webp", include_bytes!("../mosslab/scenes/bamboo-ink.webp"))),
            "/scenes/bamboo-print.webp" => Some(("image/webp", include_bytes!("../mosslab/scenes/bamboo-print.webp"))),
            "/scenes/dune-ink.webp" => Some(("image/webp", include_bytes!("../mosslab/scenes/dune-ink.webp"))),
            "/scenes/dune-print.webp" => Some(("image/webp", include_bytes!("../mosslab/scenes/dune-print.webp"))),
            "/scenes/fern-ink.webp" => Some(("image/webp", include_bytes!("../mosslab/scenes/fern-ink.webp"))),
            "/scenes/fern-print.webp" => Some(("image/webp", include_bytes!("../mosslab/scenes/fern-print.webp"))),
            "/scenes/forest-ink.webp" => Some(("image/webp", include_bytes!("../mosslab/scenes/forest-ink.webp"))),
            "/scenes/forest-print.webp" => Some(("image/webp", include_bytes!("../mosslab/scenes/forest-print.webp"))),
            "/scenes/ginkgo-ink.webp" => Some(("image/webp", include_bytes!("../mosslab/scenes/ginkgo-ink.webp"))),
            "/scenes/ginkgo-print.webp" => Some(("image/webp", include_bytes!("../mosslab/scenes/ginkgo-print.webp"))),
            "/scenes/moss-ink.webp" => Some(("image/webp", include_bytes!("../mosslab/scenes/moss-ink.webp"))),
            "/scenes/moss-print.webp" => Some(("image/webp", include_bytes!("../mosslab/scenes/moss-print.webp"))),
            "/scenes/sea-ink.webp" => Some(("image/webp", include_bytes!("../mosslab/scenes/sea-ink.webp"))),
            "/scenes/sea-print.webp" => Some(("image/webp", include_bytes!("../mosslab/scenes/sea-print.webp"))),
            "/scenes/snow-ink.webp" => Some(("image/webp", include_bytes!("../mosslab/scenes/snow-ink.webp"))),
            "/scenes/snow-print.webp" => Some(("image/webp", include_bytes!("../mosslab/scenes/snow-print.webp"))),
            "/scenes/stars-day.webp" => Some(("image/webp", include_bytes!("../mosslab/scenes/stars-day.webp"))),
            "/scenes/stars-ink.webp" => Some(("image/webp", include_bytes!("../mosslab/scenes/stars-ink.webp"))),
            "/scenes/stars-print.webp" => Some(("image/webp", include_bytes!("../mosslab/scenes/stars-print.webp"))),
            "/term-home.js" => Some(("text/javascript", include_bytes!("../mosslab/term-home.js"))),
            "/term-home.css" => Some(("text/css", include_bytes!("../mosslab/term-home.css"))),
            "/term-workspace.js" => Some(("text/javascript", include_bytes!("../mosslab/term-workspace.js"))),
            "/term-workspace.css" => Some(("text/css", include_bytes!("../mosslab/term-workspace.css"))),
            "/mossterm.js" => Some(("text/javascript", include_bytes!("../mosslab/mossterm.js"))),
            "/mossterm.css" => Some(("text/css", include_bytes!("../mosslab/mossterm.css"))),
            "/term-landscape.js" => Some(("text/javascript", include_bytes!("../mosslab/term-landscape.js"))),
            "/term-dock.js" => Some(("text/javascript", include_bytes!("../mosslab/term-dock.js"))),
            "/workbench-controls.js" => Some(("text/javascript", include_bytes!("../mosslab/workbench-controls.js"))),
            "/term-layout.js" => Some(("text/javascript", include_bytes!("../mosslab/term-layout.js"))),
            "/term-dock.css" => Some(("text/css", include_bytes!("../mosslab/term-dock.css"))),
            "/preview-window.js" => Some(("text/javascript", include_bytes!("../mosslab/preview-window.js"))),
            "/preview-window.css" => Some(("text/css", include_bytes!("../mosslab/preview-window.css"))),
            "/mossterm-window.html" | "/preview-window.html" => Some(("text/html; charset=utf-8", b"<!doctype html><meta charset=utf-8><title>MossTerm</title><body>")),
            "/research-workspace.js" => Some(("application/javascript; charset=utf-8",include_bytes!("../mosslab/research-workspace.js"))),
            "/research-workspace.css" => Some(("text/css; charset=utf-8",include_bytes!("../mosslab/research-workspace.css"))),
            "/project-home.js" => Some(("application/javascript; charset=utf-8",include_bytes!("../mosslab/project-home.js"))),
            "/results.js" => Some(("text/javascript; charset=utf-8",include_bytes!("../mosslab/results.js"))),
            "/results.css" => Some(("text/css; charset=utf-8",include_bytes!("../mosslab/results.css"))),
            "/hypothesis-history.js" => Some(("text/javascript; charset=utf-8",include_bytes!("../mosslab/hypothesis-history.js"))),
            "/hypothesis-history.css" => Some(("text/css; charset=utf-8",include_bytes!("../mosslab/hypothesis-history.css"))),
            "/evidence-reviews.js" => Some(("text/javascript; charset=utf-8",include_bytes!("../mosslab/evidence-reviews.js"))),
            "/evidence-reviews.css" => Some(("text/css; charset=utf-8",include_bytes!("../mosslab/evidence-reviews.css"))),
            "/experience-core.js" => Some(("text/javascript; charset=utf-8",include_bytes!("../mosslab/experience-core.js"))),
            "/agenda-core.js" => Some(("text/javascript; charset=utf-8",include_bytes!("../mosslab/agenda-core.js"))),
            "/agenda-model.js" => Some(("text/javascript; charset=utf-8",include_bytes!("../mosslab/agenda-model.js"))),
            "/agenda-state.js" => Some(("text/javascript; charset=utf-8",include_bytes!("../mosslab/agenda-state.js"))),
            "/agenda-view.js" => Some(("text/javascript; charset=utf-8",include_bytes!("../mosslab/agenda-view.js"))),
            "/agenda.js" => Some(("text/javascript; charset=utf-8",include_bytes!("../mosslab/agenda.js"))),
            "/agenda.css" => Some(("text/css; charset=utf-8",include_bytes!("../mosslab/agenda.css"))),
            "/experience-view.js" => Some(("text/javascript; charset=utf-8",include_bytes!("../mosslab/experience-view.js"))),
            "/experience.js" => Some(("text/javascript; charset=utf-8",include_bytes!("../mosslab/experience.js"))),
            "/experience.css" => Some(("text/css; charset=utf-8",include_bytes!("../mosslab/experience.css"))),
            "/project-home.css" => Some(("text/css; charset=utf-8",include_bytes!("../mosslab/project-home.css"))),
            "/project-suggestions.js" => Some(("application/javascript; charset=utf-8",include_bytes!("../mosslab/project-suggestions.js"))),
            "/research.js" => Some(("application/javascript; charset=utf-8",include_bytes!("../mosslab/research.js"))),
            "/keybindings.js" => Some(("application/javascript; charset=utf-8",include_bytes!("../mosslab/keybindings.js"))),
            "/shortcuts.js" => Some(("application/javascript; charset=utf-8",include_bytes!("../mosslab/shortcuts.js"))),
            "/shortcuts.css" => Some(("text/css",include_bytes!("../mosslab/shortcuts.css"))),
            "/file-search.js" => Some(("application/javascript; charset=utf-8",include_bytes!("../mosslab/file-search.js"))),
            "/file-search.css" => Some(("text/css",include_bytes!("../mosslab/file-search.css"))),
            "/study-language.css" => Some(("text/css",include_bytes!("../mosslab/study-language.css"))),
            "/study-home.css" => Some(("text/css",include_bytes!("../mosslab/study-home.css"))),
            "/study-figures.css" => Some(("text/css",include_bytes!("../mosslab/study-figures.css"))),
            "/study-desk.css" => Some(("text/css",include_bytes!("../mosslab/study-desk.css"))),
            "/study-term.css" => Some(("text/css",include_bytes!("../mosslab/study-term.css"))),
            "/study-figures.js" => Some(("application/javascript; charset=utf-8",include_bytes!("../mosslab/study-figures.js"))),
            "/study-desk.js" => Some(("application/javascript; charset=utf-8",include_bytes!("../mosslab/study-desk.js"))),
            "/study-search.css" => Some(("text/css",include_bytes!("../mosslab/study-search.css"))),
            "/study-search.js" => Some(("application/javascript; charset=utf-8",include_bytes!("../mosslab/study-search.js"))),
            "/workbench.css" => Some(("text/css",include_bytes!("../mosslab/workbench.css"))),
            "/context-share.js" => Some(("application/javascript; charset=utf-8",include_bytes!("../mosslab/context-share.js"))),
            "/context-share.css" => Some(("text/css",include_bytes!("../mosslab/context-share.css"))),
            "/personal.css" => Some(("text/css",include_bytes!("../mosslab/personal.css"))),
            "/personal-core.js" => Some(("application/javascript; charset=utf-8",include_bytes!("../mosslab/personal-core.js"))),
            "/personal-space.js" => Some(("application/javascript; charset=utf-8",include_bytes!("../mosslab/personal-space.js"))),
            "/personal-chat.js" => Some(("application/javascript; charset=utf-8",include_bytes!("../mosslab/personal-chat.js"))),
            "/chat.js" => Some(("application/javascript; charset=utf-8",include_bytes!("../mosslab/chat.js"))),
            "/chat-view.js" => Some(("application/javascript; charset=utf-8",include_bytes!("../mosslab/chat-view.js"))),
            "/chat-markdown.js" => Some(("application/javascript; charset=utf-8",include_bytes!("../mosslab/chat-markdown.js"))),
            "/ui-en.js" => Some(("application/javascript; charset=utf-8",include_bytes!("../mosslab/ui-en.js"))),
            "/ui-lab-en.js" => Some(("application/javascript; charset=utf-8",include_bytes!("../mosslab/ui-lab-en.js"))),
            "/ui-locale.js" => Some(("application/javascript; charset=utf-8",include_bytes!("../mosslab/ui-locale.js"))),
            "/settings.js" => Some(("application/javascript; charset=utf-8",include_bytes!("../mosslab/settings.js"))),
            "/settings.css" => Some(("text/css",include_bytes!("../mosslab/settings.css"))),
            "/theme.css" => Some(("text/css",include_bytes!("../mosslab/theme.css"))),
            "/chat.css" => Some(("text/css",include_bytes!("../mosslab/chat.css"))),
            "/pdf.mjs" => Some(("text/javascript",include_bytes!("../target/mosslab-web/pdf.mjs"))),
            "/pdf.worker.mjs" => Some(("text/javascript",include_bytes!("../target/mosslab-web/pdf.worker.mjs"))),
            "/jszip.js" => Some(("text/javascript",include_bytes!("../target/mosslab-web/jszip.js"))),
            "/pdfjs-LICENSE.txt" => Some(("text/plain",include_bytes!("../target/mosslab-web/pdfjs-LICENSE.txt"))),
            "/jszip-LICENSE.txt" => Some(("text/plain",include_bytes!("../target/mosslab-web/jszip-LICENSE.txt"))),
            _ => terminal::asset(&path).or_else(|| remote_files::asset(&path)),
        };
        if let Some((mime,bytes)) = asset { return Ok(response(StatusCode::OK,mime,bytes)); }
    }
    if method == Method::GET {
        if let Some(id) = path.strip_prefix("/api/remote/download/") {
            return remote_files::browser_download(&app.tickets, id).await;
        }
    }
    let launched = request.headers().contains_key(header::ORIGIN)
        && request.headers().get("X-MossLab-SSH").map(|v| v.as_bytes()) == Some(app.terminal_key.as_bytes());
    if method == Method::POST && matches!(path.as_str(), "/api/mossterm" | "/api/remote/context" | "/api/remote/mobile" | "/api/remote/codex-status" | "/api/remote/codex-sessions" | "/api/remote/save-script" | "/api/remote/preview" | "/api/remote/prepare" | "/api/remote/nas" | "/api/remote/sheet" | "/api/remote/search") {
        if !launched {
            return Err(Problem(StatusCode::FORBIDDEN,"请从桌面版或本次启动的 SSH 专用地址打开。"));
        }
        // A reviewed 64 KiB snapshot may expand when escaped in the local JSON request.
        let limit = match path.as_str() {
            // Only theme-save can exceed the standard 128 KiB MossTerm limit.
            "/api/mossterm" => 5 * 1024,
            "/api/remote/save-script" => 2048,
            "/api/remote/context" => 256,
            _ => 128,
        } * 1024;
        let body = tokio::time::timeout(Duration::from_secs(15), to_bytes(request.into_body(), limit))
            .await.map_err(|_| bad("请求超时"))?.map_err(|_| bad("文件请求过大"))?;
        if path == "/api/mossterm" { return mossterm::handle(app, &body).await; }
        if path == "/api/remote/save-script" { return remote_files::save_script(app, &body).await; }
        if path == "/api/remote/context" { return context_share::handle(app, &body).await; }
        if path == "/api/remote/mobile" { return mobile::handle(app, &body).await; }
        if path == "/api/remote/codex-status" { return terminal::codex_status(app, &body).await; }
        if path == "/api/remote/codex-sessions" { return codex_sessions::handle(app, &body).await; }
        if path == "/api/remote/nas" { return nas::handle(app, &body).await; }
        if path == "/api/remote/sheet" { return remote_files::sheet(app, &body).await; }
        if path == "/api/remote/search" { return remote_files::search(app, &body).await; }
        return remote_files::handle(app, &body, path == "/api/remote/prepare").await;
    }
    let slot = app.slots.clone().try_acquire_owned().map_err(|_| Problem(StatusCode::SERVICE_UNAVAILABLE, "请稍后重试"))?;
    let chat_request = matches!(path.as_str(), "/api/chat/models" | "/api/chat/complete" | "/api/chat/settings" | "/api/preferences");
    if method == Method::POST && path == "/api/personal" && !request.headers().contains_key(header::ORIGIN) {
        // local_request above checks the origin against this process's loopback address.
        return Err(Problem(StatusCode::FORBIDDEN, "个人空间仅限本机工作台访问"));
    }
    if path == "/api/research/results" && !request.headers().contains_key(header::ORIGIN) {
        return Err(Problem(StatusCode::FORBIDDEN,"研究结果仅限本机工作台访问"));
    }
    if path == "/api/research/hypothesis-history" && !request.headers().contains_key(header::ORIGIN) {
        return Err(Problem(StatusCode::FORBIDDEN,"研究假设仅限本机工作台访问"));
    }
    if path == "/api/research/evidence-reviews" && !request.headers().contains_key(header::ORIGIN) {
        return Err(Problem(StatusCode::FORBIDDEN,"假设复评仅限本机工作台访问"));
    }
    if path == "/api/research/experience" && !request.headers().contains_key(header::ORIGIN) {
        return Err(Problem(StatusCode::FORBIDDEN,"研究经验仅限本机工作台访问"));
    }
    if path == "/api/research/agenda" && !request.headers().contains_key(header::ORIGIN) {
        return Err(Problem(StatusCode::FORBIDDEN,"研究议程仅限本机工作台访问"));
    }
    if path == "/api/directory/test" && !request.headers().contains_key(header::ORIGIN) {
        return Err(Problem(StatusCode::FORBIDDEN, "请从本机工作台测试连接"));
    }
    let data = if method == Method::POST && (chat_request || path.starts_with("/api/research/") || matches!(path.as_str(), "/api/projects"|"/api/templates"|"/api/directory"|"/api/directory/test"|"/api/tree"|"/api/personal")) {
        let mime = request.headers().get(header::CONTENT_TYPE).and_then(|h|h.to_str().ok()).unwrap_or("");
        if !mime.split(';').next().unwrap_or("").trim().eq_ignore_ascii_case("application/json") {
            return Err(Problem(StatusCode::UNSUPPORTED_MEDIA_TYPE, "需要 JSON"));
        }
        // Only document imports can include an original (40 MiB, base64) plus extracted text.
        let limit = if path == "/api/research/import" { 64 } else { 5 } * 1024 * 1024;
        let bytes = tokio::time::timeout(Duration::from_secs(30), to_bytes(request.into_body(), limit))
            .await.map_err(|_| Problem(StatusCode::REQUEST_TIMEOUT,"请求超时"))?
            .map_err(|_| Problem(StatusCode::PAYLOAD_TOO_LARGE,"请求无效或超过大小限制"))?;
        Some(bytes)
    } else if method == Method::GET && (path == "/api/workspace" || path.starts_with("/templates/")) {
        None
    } else { return Err(Problem(StatusCode::NOT_FOUND, "未找到")); };
    tokio::task::spawn_blocking(move || {
        let data = data.map(|bytes| serde_json::from_slice::<Value>(&bytes))
            .transpose().map_err(|_| bad("无效 JSON"))?;
        if let Some(obj) = data.as_ref().filter(|_| path == "/api/directory/test") {
            directory::verified_root(obj)?;
            return Ok(json_response(StatusCode::OK, json!({"ok":true})));
        }
        if let Some(obj) = data.as_ref().filter(|_| chat_request) {
            // The unprivileged compatibility API can only use credentials supplied
            // by its caller. Stored connections require this launch's capability.
            if matches!(path.as_str(), "/api/chat/settings" | "/api/preferences") || obj.get("service_id").is_some() {
                if !launched {
                    return Err(Problem(StatusCode::FORBIDDEN, "请使用桌面版或本次启动的 SSH 专用地址管理模型与密钥。"));
                }
                let db = connection(&app.db)?;
                if path == "/api/chat/settings" { return models::handle(&db, obj); }
                if path == "/api/preferences" { return preferences::handle(&db, obj); }
                let key = models::resolve(&db, obj)?.map(zeroize::Zeroizing::new);
                drop(db);
                return chat::handle(&path, obj, key.as_ref().map(|value| value.as_str()), slot);
            }
            return chat::handle(&path, obj, None, slot);
        }
        let db = connection(&app.db)?;
        match data {
            Some(obj) if path == "/api/personal" => personal::handle(&db, &obj),
            Some(obj) if path == "/api/directory" || path == "/api/tree" => directory::handle(&db, &path, &obj),
            Some(obj) if path == "/api/research/results" => result_records::handle(&db, &obj),
            Some(obj) if path == "/api/research/hypothesis-history" => hypothesis_history::handle(&db, &obj),
            Some(obj) if path == "/api/research/evidence-reviews" => evidence_reviews::handle(&db, &obj),
            Some(obj) if path == "/api/research/experience" => experience::handle(&db, &obj),
            Some(obj) if path == "/api/research/agenda" => agenda::handle(&db, &obj),
            Some(obj) if path.starts_with("/api/research/") => research::handle(&db,&path,&obj),
            Some(obj) => store_record(&db, &path, &obj),
            None if path == "/api/workspace" => Ok(json_response(StatusCode::OK,list_workspace(&db)?)),
            None => stored_file(&db,&path),
        }
    }).await.map_err(internal)?
}
async fn dispatch(State(app): State<App>, request: Request) -> Response {
    handle(app, request).await.unwrap_or_else(|e| {
        let mut body = json!({"error":e.1});
        if directory::offer_setup(e.1) {
            body["ssh_setup"] = Value::Bool(true);
        }
        json_response(e.0, body)
    })
}

fn main() {
    if let Err(error) = run() {
        eprintln!("MossLab: {error}");
        #[cfg(windows)]
        if env::args_os().len() == 1 || (env::args_os().len() == 2 &&
            env::args_os().nth(1).is_some_and(|arg| arg == "--mossterm")) {
            desktop::report_error(error.as_ref());
        }
        std::process::exit(1);
    }
}

fn run() -> std::result::Result<(), Box<dyn std::error::Error>> {
    let mut args: Vec<_> = env::args().skip(1).collect();
    let standalone = if let Some(index) = args.iter().position(|arg| arg == "--mossterm") {
        args.remove(index);
        true
    } else { false };
    let usage = if cfg!(target_os = "macos") {
        "mosslab [--mossterm] [--port PORT | --browser]"
    } else { "mosslab [--mossterm] [--port PORT]" };
    let port = match args.as_slice() {
        [] if cfg!(windows) || standalone => 0,
        [] => 8765,
        #[cfg(target_os = "macos")]
        [flag] if flag == "--browser" => 0,
        [flag, n] if flag == "--port" => n.parse::<u16>()?,
        [flag] if flag == "--help" || flag == "-h" => { println!("{usage}"); return Ok(()); }
        _ => return Err(format!("用法：{usage}").into()),
    };
    let dir = match env::var_os("MOSSLAB_DATA_DIR") {
        Some(path) => PathBuf::from(path),
        None => {
            let key = if cfg!(windows) { "USERPROFILE" } else { "HOME" };
            PathBuf::from(env::var_os(key).ok_or("请设置 MOSSLAB_DATA_DIR")?).join(".mosslab")
        }
    };
    fs::create_dir_all(&dir)?;
    let path = dir.join("workspace.sqlite3");
    let db = connection(&path)?;
    db.execute_batch(SCHEMA)?;
    db.execute_batch(mossterm::SCHEMA)?;
    db.execute_batch(personal::SCHEMA)?;
    db.execute_batch(include_str!("../mosslab/research.sql"))?;
    db.execute_batch(include_str!("../mosslab/result_records.sql"))?;
    db.execute_batch(include_str!("../mosslab/hypothesis_history.sql"))?;
    db.execute_batch(include_str!("../mosslab/evidence_reviews.sql"))?;
    db.execute_batch(include_str!("../mosslab/experience.sql"))?;
    db.execute_batch(include_str!("../mosslab/agenda.sql"))?;
    codex_sessions::migrate_names(&db)?;
    preferences::migrate(&db)?;
    models::migrate(&db)?;
    drop(db);
    #[cfg(windows)]
    let runtime = tokio::runtime::Builder::new_multi_thread().worker_threads(2).enable_all().build()?;
    #[cfg(not(windows))]
    let runtime = tokio::runtime::Builder::new_current_thread().enable_all().build()?;
    let listener = runtime.block_on(TcpListener::bind((Ipv4Addr::LOCALHOST, port)))?;
    let port = listener.local_addr()?.port();
    // Only the desktop WebView or a browser opened with this launch's private
    // fragment can use SSH and saved model connections. Never return the key from a local API.
    let mut random = [0u8; 32];
    getrandom::fill(&mut random)?;
    let key = base64::engine::general_purpose::URL_SAFE_NO_PAD.encode(random);
    let state = App {
        db:Arc::new(path.clone()), port, slots:Arc::new(Semaphore::new(8)),
        nas_slots:Arc::new(Semaphore::new(4)),
        search_slots:Arc::new(Semaphore::new(2)),
        local_search_slots:Arc::new(Semaphore::new(2)),
        transfers:Arc::new(Semaphore::new(4)), tickets:Default::default(), workbooks:Default::default(),
        terminals:Arc::new(Semaphore::new(TERMINAL_LIMIT)), terminal_key:Arc::from(key.as_str()),
    };
    #[cfg(windows)]
    let tickets = state.tickets.clone();
    runtime.spawn(remote_files::expire_workbooks(state.workbooks.clone()));
    let service = async move {
        axum::serve(listener, Router::new().route("/api/terminal", axum::routing::get(terminal::upgrade)).fallback(dispatch).with_state(state)).await
    };
    #[cfg(windows)]
    if args.is_empty() {
        let server = runtime.spawn(service);
        let result = desktop::run(port, &dir, &key, tickets, runtime.handle().clone(), standalone);
        server.abort();
        runtime.shutdown_background();
        return result;
    }
    let mode = if standalone { "&mode=mossterm" } else { "" };
    let link = format!("http://127.0.0.1:{port}/#terminal={key}{mode}");
    #[cfg(target_os = "macos")]
    if matches!(args.as_slice(), [flag] if flag == "--browser") {
        // Keep the launch capability out of shell scripts, terminal output and files.
        let name = if standalone { "MossTerm" } else { "MossLab" };
        if !std::process::Command::new("/usr/bin/open").arg(&link)
            .stdout(std::process::Stdio::null()).stderr(std::process::Stdio::null())
            .status()?.success() {
            return Err("无法打开默认浏览器，请检查 macOS 默认浏览器设置。".into());
        }
        println!("{name} 已启动。使用期间请保留此窗口，退出时按 Control+C。");
        runtime.block_on(service)?;
        return Ok(());
    }
    println!("MossLab http://127.0.0.1:{port}");
    println!("SSH {link}");
    println!("SQLite: {}", path.display());
    io::stdout().flush()?;
    runtime.block_on(service)?;
    Ok(())
}
