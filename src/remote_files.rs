//! Bound previews, downloads, and explicit version-checked script saves. Never
//! put an SSH key, remote path, or user-supplied destination in a download URL.
use super::{
    bad, internal, json_response, response, terminal, workbook::Workbook, App, Result,
};
use axum::{
    body::Body,
    http::{header, StatusCode},
    response::Response,
};
use base64::{
    engine::general_purpose::{STANDARD, URL_SAFE_NO_PAD},
    Engine,
};
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::{
    collections::HashMap,
    io,
    process::Stdio,
    sync::{Arc, Mutex},
    time::{Duration, Instant},
};
use tokio::{
    io::{AsyncBufReadExt, AsyncReadExt, AsyncWriteExt, BufReader},
    process::{Child, ChildStdout, Command},
    sync::OwnedSemaphorePermit,
    time::timeout,
};

const SCRIPT: &str = include_str!("../mosslab/read_remote_file.py");
const SEARCH_SCRIPT: &str = include_str!("../mosslab/search_project.py");
const MIB: u64 = 1024 * 1024;
const WAIT: Duration = Duration::from_secs(40);
const LOST: &str = "文件读取中断或文件已更改，请刷新后重试。";
const DENIED: &str = "无法读取该文件。请刷新目录，检查权限或确认文件不是符号链接。";
const LARGE: &str = "文件超出预览大小限制，请下载原文件查看。";

pub(super) type Tickets = Arc<Mutex<HashMap<String, Source>>>;
pub(super) type Workbooks = Arc<Mutex<HashMap<String, Snapshot>>>;

const PREVIEW_EXPIRED: &str = "工作簿预览已失效，请重新读取文件。";
const IDLE: Duration = Duration::from_secs(30 * 60);
const MAX_WORKBOOKS: usize = 4;

pub(super) struct Snapshot {
    source: Value,
    book: Arc<tokio::sync::Mutex<Workbook>>,
    used: Instant,
}

fn ticket() -> Result<String> {
    let mut random = [0u8; 24];
    getrandom::fill(&mut random).map_err(internal)?;
    Ok(URL_SAFE_NO_PAD.encode(random))
}

pub(super) fn asset(path: &str) -> Option<(&'static str, &'static [u8])> {
    let js = "text/javascript; charset=utf-8";
    Some(match path {
        "/nas.js" => (js, include_bytes!("../mosslab/nas.js")),
        "/markdown-links.js" => (js, include_bytes!("../mosslab/markdown-links.js")),
        "/file-content.js" => (js, include_bytes!("../mosslab/file-content.js")),
        "/script-editor.js" => (js, include_bytes!("../mosslab/script-editor.js")),
        "/script-editor.css" => ("text/css", include_bytes!("../mosslab/script-editor.css")),
        "/remote-files.js" => (js, include_bytes!("../mosslab/remote-files.js")),
        "/remote-files.css" => ("text/css", include_bytes!("../mosslab/remote-files.css")),
        "/markdown-it.js" => (js, include_bytes!("../target/mosslab-web/markdown-it.js")),
        "/papaparse.js" => (js, include_bytes!("../target/mosslab-web/papaparse.js")),
        "/markdown-it-LICENSE.txt" => (
            "text/plain",
            include_bytes!("../target/mosslab-web/markdown-it-LICENSE.txt"),
        ),
        "/papaparse-LICENSE.txt" => (
            "text/plain",
            include_bytes!("../target/mosslab-web/papaparse-LICENSE.txt"),
        ),
        _ => return None,
    })
}

fn basename(parts: &Value) -> Result<String> {
    let keys = parts
        .as_array()
        .filter(|a| (1..=257).contains(&a.len()))
        .ok_or_else(|| bad(DENIED))?;
    let mut last = Vec::new();
    for k in keys {
        let key = k
            .as_str()
            .filter(|s| s.len() <= 400)
            .ok_or_else(|| bad(DENIED))?;
        last = STANDARD.decode(key).map_err(|_| bad(DENIED))?;
        if last.is_empty()
            || last.len() > 255
            || last.starts_with(b".")
            || last.contains(&0)
            || last.contains(&b'/')
        {
            return Err(bad(DENIED));
        }
    }
    Ok(String::from_utf8_lossy(&last).into_owned())
}

fn suggested(name: &str) -> String {
    let mut s = name.replace(
        |c: char| {
            c.is_control()
                || "<>:\"/\\|?*".contains(c)
                || matches!(c, '\u{202a}'..='\u{202e}'|'\u{2066}'..='\u{2069}')
        },
        "_",
    );
    s.truncate(s.trim_end_matches([' ', '.']).len());
    let base = s
        .split('.')
        .next()
        .unwrap_or("")
        .trim()
        .to_ascii_uppercase();
    if base.is_empty()
        || matches!(
            base.as_str(),
            "CON" | "PRN" | "AUX" | "NUL" | "CONIN$" | "CONOUT$"
        )
        || ((base.starts_with("COM") || base.starts_with("LPT"))
            && base.len() == 4
            && base.ends_with(|c: char| c.is_ascii_digit()))
    {
        s.insert(0, '_');
    }
    s
}

fn preview_options(name: &str, figure: bool) -> Result<(&'static str, u64, bool)> {
    let ext = name
        .rsplit_once('.')
        .map(|(_, s)| s)
        .unwrap_or("")
        .to_ascii_lowercase();
    Ok(match ext.as_str() {
        "pdf" => ("pdf", 64 * MIB, false),
        "svg" | "tif" | "tiff" if figure => ("image", 20 * MIB, false),
        "xlsx" => ("xlsx", 32 * MIB, false),
        "png" | "jpg" | "jpeg" | "webp" => ("image", 20 * MIB, false),
        "csv" | "tsv" | "tab" => ("table", 2 * MIB, true),
        "md" | "markdown" => ("md", 512 * 1024, true),
        "" | "txt" | "log" | "out" | "err" | "json" | "jsonl" | "yaml" | "yml" | "toml" | "ini"
        | "xml" | "py" | "r" | "sh" | "bed" | "gtf" | "gff" | "gff3" | "vcf" | "fa" | "fasta"
        | "fna" | "fq" | "fastq" | "sam" | "rmd" | "qmd" => ("text", MIB, true),
        _ => return Err(bad("此格式暂不支持预览，可直接下载原文件。")),
    })
}

enum Reader {
    Ssh {
        child: Child,
        output: BufReader<ChildStdout>,
        revision: String,
    },
    Share {
        file: tokio::fs::File,
        modified: Option<std::time::SystemTime>,
    },
}

pub(super) struct Source {
    reader: Reader,
    _permit: OwnedSemaphorePermit,
    pub(super) name: String,
    pub(super) size: u64,
    remaining: u64,
    finished: bool,
}

async fn timed<T>(op: impl std::future::Future<Output = io::Result<T>>) -> Result<T> {
    timeout(WAIT, op)
        .await
        .map_err(|_| bad("连接或读取超时，请检查网络和文件来源后重试。"))?
        .map_err(|_| bad(LOST))
}

fn transfer_slot(app: &App) -> Result<OwnedSemaphorePermit> {
    app.transfers
        .clone()
        .try_acquire_owned()
        .map_err(|_| bad("正在读取多个文件，请稍后重试。"))
}

async fn ssh_target(app: &App, obj: &Value) -> Result<(String, String)> {
    let db = app.db.clone();
    let query = obj.clone();
    tokio::task::spawn_blocking(move || terminal::target(&db, &query))
        .await
        .map_err(internal)?
        .map_err(bad)
}

async fn ssh_request(host: &str, request: Value) -> Result<(Child, BufReader<ChildStdout>)> {
    ssh_script(host, SCRIPT, request).await
}

async fn ssh_script(host: &str, script: &str, request: Value) -> Result<(Child, BufReader<ChildStdout>)> {
    let payload = STANDARD.encode(request.to_string());
    let mut child = Command::from(super::local_terminal::script(host))
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .kill_on_drop(true)
        .spawn()
        .map_err(|_| bad(super::local_terminal::launch_error(host)))?;
    let mut input = child.stdin.take().ok_or_else(|| bad(LOST))?;
    let output = BufReader::new(child.stdout.take().ok_or_else(|| bad(LOST))?);
    let script = format!("{script}\nrun('{payload}')\n");
    timed(input.write_all(script.as_bytes())).await?;
    timed(input.flush()).await?;
    drop(input);
    Ok((child, output))
}

pub(super) async fn search(app: App, body: &[u8]) -> Result<Response> {
    let obj: Value = serde_json::from_slice(body).map_err(|_| bad("文件搜索请求无效。"))?;
    if obj.get("nas").is_some() {
        return Err(bad("暂不支持搜索 NAS 目录。"));
    }
    let query = obj["query"].as_str().map(str::trim)
        .filter(|q| !q.is_empty() && !q.contains('\0') && q.chars().count() <= 200)
        .ok_or_else(|| bad("请输入 1 至 200 个字符的文件名或相对路径。"))?;
    if obj.get("local").is_some() {
        if obj.get("host").is_some() || obj.get("root").is_some() {
            return Err(bad("请只选择一个文件来源。"));
        }
        let permit = app.local_search_slots.clone().try_acquire_owned()
            .map_err(|_| bad("本地搜索仍在进行，请稍后重试。"))?;
        let db = app.db.clone();
        let data = timeout(Duration::from_secs(8), tokio::task::spawn_blocking(move || {
            let _permit = permit;
            super::nas::local_search(&db, &obj)
        })).await.map_err(|_| bad("本地文件搜索超时，请稍后重试。"))?.map_err(internal)??;
        return Ok(json_response(StatusCode::OK, data));
    }
    let _permit = app.search_slots.clone().try_acquire_owned()
        .map_err(|_| bad("已有其他文件搜索正在进行，请稍后重试。"))?;
    let (host, root) = ssh_target(&app, &obj).await?;
    let result = timeout(Duration::from_secs(15), search_ssh(&host, &root, query))
        .await.map_err(|_| bad("搜索超时，请检查服务器连接后重试。"))??;
    ssh_target(&app, &obj).await?;
    Ok(result)
}

async fn search_ssh(host: &str, root: &str, query: &str) -> Result<Response> {
    const LIMIT: u64 = 512 * 1024;
    let failed = if super::mossterm::is_local(host) {
        "无法搜索本机目录，请检查文件夹权限和 python3。"
    } else {
        "无法搜索课题目录，请检查 SSH 连接、目录权限和远端 Python 3。"
    };
    let request = json!({"root":root,"query":query});
    let (mut child, output) = ssh_script(host, SEARCH_SCRIPT, request).await?;
    let mut bytes = Vec::new();
    output.take(LIMIT + 1).read_to_end(&mut bytes).await.map_err(|_| bad(failed))?;
    if bytes.len() as u64 > LIMIT || !child.wait().await.map_err(|_| bad(failed))?.success() {
        return Err(bad(failed));
    }
    // Only expose validated components. The server cannot supply an unrelated
    // display path or change the project, host or root of a later preview.
    let data: Value = serde_json::from_slice(&bytes).map_err(|_| bad(failed))?;
    let matches = data["matches"].as_array().filter(|a| a.len() <= 60).ok_or_else(|| bad(failed))?;
    let truncated = data["truncated"].as_bool().ok_or_else(|| bad(failed))?;
    let scanned = data["scanned"].as_u64().filter(|&n| n <= 250_000).ok_or_else(|| bad(failed))?;
    let skipped = data["skipped"].as_u64().ok_or_else(|| bad(failed))?;
    let mut results = Vec::with_capacity(matches.len());
    for parts in matches {
        basename(parts)?;
        let mut names = Vec::new();
        for part in parts.as_array().ok_or_else(|| bad(failed))? {
            let raw = STANDARD.decode(part.as_str().ok_or_else(|| bad(failed))?).map_err(|_| bad(failed))?;
            names.push(String::from_utf8_lossy(&raw).into_owned());
        }
        results.push(json!({"parts":parts,"names":names}));
    }
    Ok(json_response(StatusCode::OK, json!({
        "results":results,"truncated":truncated,"scanned":scanned,"skipped":skipped
    })))
}

fn valid_revision(s: &str) -> bool {
    s.len() <= 128
        && s.split(':').count() == 5
        && s.split(':').all(|v| v.parse::<i128>().is_ok())
}

const SCRIPT_MAX: usize = 256 * 1024;
const SAVE_SCRIPT: &str = concat!(
    include_str!("../mosslab/read_remote_file.py"),
    "\n",
    include_str!("../mosslab/script_file.py"),
    "\nrun = save_request\n"
);

pub(super) fn unsafe_script_path(name: &str) -> bool {
    name.chars().any(|c| {
        c.is_control() || matches!(c, '\u{2028}'..='\u{202e}' | '\u{2066}'..='\u{2069}')
    })
}

// Both operations require the same complete, byte-identified preview. Never
// forward a client-supplied command, interpreter, or extra PTY configuration.
pub(super) fn script_spec(obj: &Value) -> Result<Value> {
    let invalid = || bad("请重新打开完整的 UTF-8 脚本再操作。");
    let name = basename(&obj["parts"])?;
    if !matches!(
        name.rsplit_once('.').map(|(_, s)| s.to_ascii_lowercase()).as_deref(),
        Some("py" | "r" | "sh")
    ) {
        return Err(invalid());
    }
    for part in obj["parts"].as_array().ok_or_else(invalid)? {
        let bytes = STANDARD.decode(part.as_str().ok_or_else(invalid)?).map_err(|_| invalid())?;
        let name = std::str::from_utf8(&bytes).map_err(|_| invalid())?;
        if unsafe_script_path(name) {
            return Err(invalid());
        }
    }
    let revision = obj["revision"].as_str().filter(|s| valid_revision(s)).ok_or_else(invalid)?;
    let fingerprint = obj["fingerprint"].as_str().filter(|s| {
        s.strip_prefix("sha256:").is_some_and(|hex| hex.len() == 64 && hex.bytes().all(|b| b.is_ascii_hexdigit()))
    }).ok_or_else(invalid)?;
    Ok(json!({"parts":obj["parts"],"revision":revision,"fingerprint":fingerprint}))
}

pub(super) async fn save_script(app: App, body: &[u8]) -> Result<Response> {
    let obj: Value = serde_json::from_slice(body).map_err(|_| bad("脚本保存请求无效。"))?;
    if obj.get("nas").is_some() || obj.get("local").is_some() {
        return Err(bad("只允许写入已连接的终端目录。"));
    }
    let mut payload = script_spec(&obj)?;
    let text = obj["text"].as_str()
        .filter(|s| s.len() <= SCRIPT_MAX && !s.contains('\0'))
        .ok_or_else(|| bad("脚本必须为不超过 256 KiB 的 UTF-8 文本。"))?;
    let _permit = transfer_slot(&app)?;
    let (host, root) = ssh_target(&app, &obj).await?;
    if unsafe_script_path(&root) {
        return Err(bad("工作目录含不支持的控制字符。"));
    }
    payload["root"] = json!(root);
    payload["text"] = json!(text);
    let uncertain = || bad("未能确认保存结果，请保留草稿并重新核对文件。");
    let (mut child, output) = ssh_script(&host, SAVE_SCRIPT, payload).await.map_err(|_| uncertain())?;
    let mut bytes = Vec::new();
    timed(output.take(513).read_to_end(&mut bytes)).await.map_err(|_| uncertain())?;
    if bytes.len() > 512 || !timed(child.wait()).await.map_err(|_| uncertain())?.success() {
        return Err(uncertain());
    }
    let result: Value = serde_json::from_slice(&bytes).map_err(|_| uncertain())?;
    match result["error"].as_str() {
        Some("conflict") => return Err(bad("脚本已在其他地方更改或正在保存。草稿已保留，请复制后重新打开比对。")),
        Some(_) => return Err(bad("无法保存。请核对文件和目录权限，链接文件不支持编辑。")),
        None => {}
    }
    let mut hash = Sha256::new();
    hash.update(text.as_bytes());
    let digest = digest_string(hash);
    let revision = result["revision"].as_str().filter(|s| valid_revision(s)).ok_or_else(uncertain)?;
    if result["fingerprint"] != digest || result["size"].as_u64() != Some(text.len() as u64) {
        return Err(uncertain());
    }
    ssh_target(&app, &obj).await.map_err(|_| uncertain())?;
    Ok(json_response(
        StatusCode::OK, json!({"revision":revision,"fingerprint":digest,"size":text.len()}),
    ))
}

// A single bounded SSH process polls metadata for up to 90 seconds. Dropping
// the HTTP request also drops the transfer permit and kills the SSH client.
async fn watch(app: &App, obj: &Value) -> Result<Response> {
    let revision = obj["revision"]
        .as_str()
        .filter(|s| valid_revision(s))
        .ok_or_else(|| bad("预览版本无效，请重新打开图表。"))?;
    let _permit = transfer_slot(app)?;
    let (host, root) = ssh_target(app, obj).await?;
    let request = json!({"root":root,"parts":obj["parts"],"watch":true,"revision":revision});
    let (mut child, mut output) = ssh_request(&host, request).await?;
    for _ in 0..=45 {
        let mut line = String::new();
        timed((&mut output).take(16).read_line(&mut line)).await?;
        match line.as_str() {
            "WAIT\n" => continue,
            "CHANGED\n" | "UNCHANGED\n" => {
                if !timed(child.wait()).await?.success() {
                    return Err(bad(LOST));
                }
                return Ok(json_response(
                    StatusCode::OK,
                    json!({"changed":line == "CHANGED\n"}),
                ));
            }
            "DENIED\n" | "INVALID\n" => return Err(bad(DENIED)),
            _ => return Err(bad(LOST)),
        }
    }
    Err(bad(LOST))
}

async fn resolve_target(app: &App, obj: &Value) -> Result<super::nas::Target> {
    use super::nas::{self, Target};
    let target = if obj.get("local").is_some() {
        let db = app.db.clone();
        let query = obj.clone();
        nas::blocking(app, move || nas::local_target(&db, &query)).await?
    } else if obj.get("nas").is_some() {
        let db = app.db.clone();
        let query = obj.clone();
        nas::blocking(app, move || nas::target(&db, &query)).await?
    } else {
        let (host, root) = ssh_target(app, obj).await?;
        Target::Ssh(host, root)
    };
    Ok(target)
}

fn digest_string(hash: Sha256) -> String {
    let hex: String = hash.finalize().iter().map(|byte| format!("{byte:02x}")).collect();
    format!("sha256:{hex}")
}

// Reuse the preview capability and binding checks, even for files that do
// not have a viewer. A large source gets a clearly labelled metadata stamp.
async fn fingerprint(app: &App, obj: &Value) -> Result<Response> {
    use super::nas::Target;
    let _permit = transfer_slot(app)?;
    let value = match resolve_target(app, obj).await? {
        Target::Ssh(host, root) => {
            let request = json!({"root":root, "parts":obj["parts"], "fingerprint":true});
            let (mut child, output) = ssh_request(&host, request).await?;
            let mut text = String::new();
            timed(output.take(180).read_to_string(&mut text)).await?;
            if !timed(child.wait()).await?.success() || text.len() >= 180 {
                return Err(bad(LOST));
            }
            let stamp = text.trim_end();
            let digest = stamp.strip_prefix("sha256:")
                .is_some_and(|s| s.len() == 64 && s.bytes().all(|b| b.is_ascii_hexdigit()));
            if !digest && !stamp.strip_prefix("stat:").is_some_and(valid_revision) {
                return Err(bad(DENIED));
            }
            stamp.to_owned()
        }
        Target::Share(file, meta) => {
            let modified = meta.modified().map_err(|_| bad(LOST))?;
            if meta.len() > 64 * MIB {
                let ns = modified.duration_since(std::time::UNIX_EPOCH).map_err(|_| bad(LOST))?.as_nanos();
                format!("stat:{}:{ns}", meta.len())
            } else {
                let mut file = tokio::fs::File::from_std(file);
                let mut hash = Sha256::new();
                let mut buffer = vec![0; 128 * 1024];
                let mut left = meta.len();
                while left > 0 {
                    let n = left.min(buffer.len() as u64) as usize;
                    timed(file.read_exact(&mut buffer[..n])).await?;
                    hash.update(&buffer[..n]);
                    left -= n as u64;
                }
                let after = timed(file.metadata()).await?;
                if after.len() != meta.len() || after.modified().ok() != Some(modified) {
                    return Err(bad(LOST));
                }
                digest_string(hash)
            }
        }
    };
    Ok(json_response(StatusCode::OK, json!({"fingerprint":value})))
}

impl Source {
    async fn open(app: &App, obj: &Value, name: String, limit: u64, prefix: bool) -> Result<Self> {
        let permit = transfer_slot(app)?;
        use super::nas::Target;
        let target = resolve_target(app, obj).await?;
        let (reader, size) = match target {
            Target::Ssh(host, root) => Self::ssh(&host, &root, obj, limit, prefix).await?,
            Target::Share(handle, meta) => {
                let file = tokio::fs::File::from_std(handle);
                (
                    Reader::Share {
                        file,
                        modified: meta.modified().ok(),
                    },
                    meta.len(),
                )
            }
        };
        if !prefix && limit > 0 && size > limit {
            return Err(bad(LARGE));
        }
        Ok(Self {
            reader,
            _permit: permit,
            name: suggested(&name),
            size,
            remaining: if limit == 0 { size } else { size.min(limit) },
            finished: false,
        })
    }

    async fn ssh(
        host: &str,
        root: &str,
        obj: &Value,
        limit: u64,
        prefix: bool,
    ) -> Result<(Reader, u64)> {
        let request = json!({
            "root":root,"parts":obj["parts"],"limit":limit,"prefix":prefix,"versioned":true
        });
        let (child, mut output) = ssh_request(host, request).await?;
        let mut line = String::new();
        timed((&mut output).take(160).read_line(&mut line)).await?;
        if line == "DENIED\n" || line == "INVALID\n" {
            return Err(bad(DENIED));
        }
        let (size, revision) = line
            .strip_prefix("MLFILE2 ")
            .and_then(|s| s.strip_suffix('\n'))
            .and_then(|s| s.split_once(' '))
            .filter(|(_, rev)| valid_revision(rev))
            .ok_or_else(|| bad("读取文件失败，请检查 SSH 连接和远端 Python 3。"))?;
        let size = size.parse::<u64>().map_err(|_| bad(LOST))?;
        Ok((
            Reader::Ssh {
                child,
                output,
                revision: revision.to_owned(),
            },
            size,
        ))
    }

    // Publish the last bytes only after verifying the underlying stream.
    async fn next(&mut self) -> Result<Option<Vec<u8>>> {
        if self.finished {
            return Ok(None);
        }
        let mut bytes = vec![0; self.remaining.min(128 * 1024) as usize];
        if !bytes.is_empty() {
            match &mut self.reader {
                Reader::Ssh { output, .. } => timed(output.read_exact(&mut bytes)).await?,
                Reader::Share { file, .. } => timed(file.read_exact(&mut bytes)).await?,
            };
            self.remaining -= bytes.len() as u64;
        }
        if self.remaining == 0 {
            match &mut self.reader {
                Reader::Ssh { output, child, .. } => {
                    let mut test = [0u8; 1];
                    if timed(output.read(&mut test)).await? != 0
                        || !timed(child.wait()).await?.success()
                    {
                        return Err(bad(LOST));
                    }
                }
                Reader::Share { file, modified } => {
                    let info = timed(file.metadata()).await?;
                    if info.len() != self.size || info.modified().ok() != *modified {
                        return Err(bad(LOST));
                    }
                }
            }
            self.finished = true;
        }
        Ok((!bytes.is_empty()).then_some(bytes))
    }
}

pub(super) async fn handle(app: App, body: &[u8], download: bool) -> Result<Response> {
    let obj: Value = serde_json::from_slice(body).map_err(|_| bad("文件请求无效"))?;
    if obj.get("local").is_some() && ["nas","host","root"].iter().any(|k| obj.get(*k).is_some()) {
        return Err(bad("请只选择一个文件来源。"));
    }
    let name = basename(&obj["parts"])?;
    if !download && obj["fingerprint"] == true {
        return fingerprint(&app, &obj).await;
    }
    if download {
        let source = Source::open(&app, &obj, name, 0, false).await?;
        let id = ticket()?;
        let reply = json!({"ticket":id,"name":source.name,"size":source.size});
        app.tickets
            .lock()
            .map_err(internal)?
            .insert(id.clone(), source);
        tokio::spawn(async move {
            tokio::time::sleep(Duration::from_secs(60)).await;
            if let Ok(mut tickets) = app.tickets.lock() {
                tickets.remove(&id);
            }
        });
        return Ok(json_response(StatusCode::OK, reply));
    }
    let ssh = obj.get("nas").is_none() && obj.get("local").is_none();
    let (kind, limit, prefix) = preview_options(&name, ssh && obj["figure"] == true)?;
    if obj["watch"] == true {
        if !ssh || !matches!(kind, "pdf" | "image") {
            return Err(bad("自动刷新仅支持 SSH 课题中的图表。"));
        }
        return watch(&app, &obj).await;
    }
    let mut file = Source::open(&app, &obj, name, limit, prefix).await?;
    let mut bytes = Vec::with_capacity(file.remaining as usize);
    while let Some(part) = file.next().await? {
        bytes.extend_from_slice(&part)
    }
    // Bind a record to the bytes actually displayed, not a later re-read.
    // A truncated text preview cannot attest to the whole file.
    let digest = (bytes.len() as u64 == file.size).then(|| {
        let mut hash = Sha256::new();
        hash.update(&bytes);
        digest_string(hash)
    });
    let mut result = if kind == "xlsx" {
        let book = tokio::task::spawn_blocking(move || Workbook::open(bytes))
            .await
            .map_err(|_| bad("无法解析这个工作簿，请下载查看。"))??;
        let id = ticket()?;
        let reply = json!({"snapshot":id,"names":book.names});
        remember(&app.workbooks, id, obj, book)?;
        json_response(StatusCode::OK, reply)
    } else {
        response(StatusCode::OK, "application/octet-stream", bytes)
    };
    if let Reader::Ssh { revision, .. } = &file.reader {
        result
            .headers_mut()
            .insert("X-File-Revision", revision.parse().map_err(internal)?);
    }
    if let Some(value) = digest {
        result.headers_mut().insert("X-File-Fingerprint", value.parse().map_err(internal)?);
    }
    result.headers_mut().insert("X-File-Size", file.size.into());
    result
        .headers_mut()
        .insert("X-Preview-Kind", header::HeaderValue::from_static(kind));
    Ok(result)
}

// A sheet switch reuses the verified bytes, without holding an SSH/NAS transfer open.
fn remember(books: &Workbooks, id: String, source: Value, book: Workbook) -> Result<()> {
    let mut cache = books.lock().map_err(internal)?;
    if cache.len() >= MAX_WORKBOOKS {
        if let Some(key) = cache
            .iter()
            .min_by_key(|(_, s)| s.used)
            .map(|(k, _)| k.clone())
        {
            cache.remove(&key);
        }
    }
    cache.insert(
        id,
        Snapshot {
            source,
            book: Arc::new(tokio::sync::Mutex::new(book)),
            used: Instant::now(),
        },
    );
    Ok(())
}

// The UI releases on close. Reclaim abandoned previews if a window disappears.
pub(super) async fn expire_workbooks(books: Workbooks) {
    loop {
        tokio::time::sleep(Duration::from_secs(60)).await;
        let Ok(mut cache) = books.lock() else { return };
        cache.retain(|_, entry| entry.used.elapsed() < IDLE);
    }
}

pub(super) async fn sheet(app: App, body: &[u8]) -> Result<Response> {
    let mut obj: Value = serde_json::from_slice(body).map_err(|_| bad("工作表请求无效。"))?;
    let fields = obj.as_object_mut().ok_or_else(|| bad(PREVIEW_EXPIRED))?;
    let id = fields.remove("snapshot").ok_or_else(|| bad(PREVIEW_EXPIRED))?;
    let id = id.as_str().ok_or_else(|| bad(PREVIEW_EXPIRED))?;
    if fields.get("close").and_then(Value::as_bool) == Some(true) {
        app.workbooks.lock().map_err(internal)?.remove(id);
        return Ok(json_response(StatusCode::OK, json!({})));
    }
    let index = fields
        .remove("index")
        .and_then(|v| v.as_u64())
        .and_then(|n| usize::try_from(n).ok())
        .ok_or_else(|| bad("工作表索引无效。"))?;
    let book = {
        let mut cache = app.workbooks.lock().map_err(internal)?;
        let entry = cache
            .get_mut(id)
            .filter(|s| s.source == obj && s.used.elapsed() < IDLE)
            .ok_or_else(|| bad(PREVIEW_EXPIRED))?;
        entry.used = Instant::now();
        entry.book.clone()
    };
    // Serialize reads of this archive only. Never lock the cache during parsing.
    let mut book = book.lock_owned().await;
    tokio::task::spawn_blocking(move || {
        if obj.get("local").is_some() {
            super::nas::check_local(&app.db, &obj)?;
        } else if obj.get("nas").is_some() {
            super::nas::check_binding(&app.db, &obj)?;
        } else {
            terminal::target(&app.db, &obj).map_err(bad)?;
        }
        let data = book.sheet(index)?;
        drop(book);
        Ok(json_response(StatusCode::OK, data))
    })
    .await
    .map_err(|_| bad("无法解析此工作表，请尝试切换其他工作表。"))?
}

pub(super) fn take(tickets: &Tickets, id: &str) -> Result<Source> {
    tickets
        .lock()
        .map_err(internal)?
        .remove(id)
        .ok_or_else(|| bad("下载链接已失效，请重新点击下载。"))
}

pub(super) async fn browser_download(tickets: &Tickets, id: &str) -> Result<Response> {
    let mut file = take(tickets, id)?;
    let size = file.size;
    let name = url::form_urlencoded::byte_serialize(file.name.as_bytes())
        .collect::<String>()
        .replace('+', "%20")
        .replace('*', "%2A");
    if size == 0 {
        file.next().await?;
    }
    let stream = futures_util::stream::try_unfold(file, |mut file| async move {
        let bytes = file.next().await.map_err(|e| io::Error::other(e.1))?;
        Ok::<_, io::Error>(bytes.map(|b| (b, file)))
    });
    let mut resp = response(
        StatusCode::OK,
        "application/octet-stream",
        Body::from_stream(stream),
    );
    resp.headers_mut()
        .insert(header::CONTENT_LENGTH, size.into());
    resp.headers_mut().insert(
        header::CONTENT_DISPOSITION,
        format!("attachment; filename*=UTF-8''{name}")
            .parse()
            .map_err(internal)?,
    );
    Ok(resp)
}

#[cfg(any(windows, test))]
pub(super) async fn save(
    mut file: Source,
    path: std::path::PathBuf,
    mut progress: impl FnMut(u64, u64),
) -> Result<()> {
    use tokio::fs::File;
    let parent = path.parent().ok_or_else(|| bad("请选择保存位置。"))?;
    let tmp = tempfile::NamedTempFile::new_in(parent).map_err(internal)?;
    let (handle, staged) = tmp.into_parts();
    let mut dest = File::from_std(handle);
    let mut last = std::time::Instant::now();
    while let Some(chunk) = file.next().await? {
        dest.write_all(&chunk).await.map_err(internal)?;
        if last.elapsed() >= Duration::from_millis(250) {
            progress(file.size - file.remaining, file.size);
            last = std::time::Instant::now();
        }
    }
    dest.flush().await.map_err(internal)?;
    dest.sync_all().await.map_err(internal)?;
    drop(dest);
    staged.persist(path).map_err(internal)?;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn figure_types_are_opt_in_and_revisions_are_bounded() {
        for name in ["figure.SVG", "a.tif", "b.Tiff"] {
            assert!(preview_options(name, false).is_err());
            assert_eq!(preview_options(name, true).ok(), Some(("image", 20 * MIB, false)));
        }
        assert_eq!(preview_options("a.pdf", true).ok(), Some(("pdf", 64 * MIB, false)));
        assert!(valid_revision("123:456:7:-100000:18440000000000000100"));
        for invalid in ["", "123:", "1:2:3:4:5\r\n", "1:2:3::5", "1:2:3:4:5:6"] {
            assert!(!valid_revision(invalid));
        }
    }

    #[test]
    fn mossterm_script_spec_requires_a_versioned_script_and_strips_extra_arguments() {
        let mut req = json!({
            "parts": [STANDARD.encode("分析"), STANDARD.encode("run.R")],
            "revision": "1:2:3:4:5",
            "fingerprint": format!("sha256:{}", "a".repeat(64)),
            "command": "ignored",
            "root": "ignored"
        });
        let spec = script_spec(&req).ok().unwrap();
        assert_eq!(spec["parts"], req["parts"]);
        assert!(spec.get("root").is_none() && spec.get("command").is_none());
        for name in ["../p.py", "a.txt", "a.sh.bak", "a\u{202e}b.py", "a\n.sh"] {
            req["parts"] = json!([STANDARD.encode(name)]);
            assert!(script_spec(&req).is_err());
        }
        req["parts"] = json!([STANDARD.encode("ok.py")]);
        req["fingerprint"] = json!("sha256:short");
        assert!(script_spec(&req).is_err());
        req["fingerprint"] = spec["fingerprint"].clone();
        req["revision"] = Value::Null;
        assert!(script_spec(&req).is_err());
    }

    #[test]
    fn names_are_confined() {
        for name in ["", ".", "..", ".hidden", "a/b", "a\0b"] {
            assert!(basename(&json!([STANDARD.encode(name)])).is_err());
        }
        assert_eq!(suggested("a\\b:c.csv"), "a_b_c.csv");
        assert_eq!(suggested("CON.pdf"), "_CON.pdf");
        assert_eq!(suggested("地钱 报告.pdf"), "地钱 报告.pdf");
    }
}

#[cfg(test)]
mod transfer_tests {
    use super::*;
    use tokio::sync::Semaphore;

    async fn example(exit: i32, length: u64) -> Source {
        let mut child = Command::new(if cfg!(windows) { "python" } else { "python3" })
            .arg("-c")
            .arg(format!(
                "import sys;sys.stdout.buffer.write(b'abc'*100000);sys.exit({exit})"
            ))
            .stdin(Stdio::null())
            .stdout(Stdio::piped())
            .kill_on_drop(true)
            .spawn()
            .unwrap();
        let output = BufReader::new(child.stdout.take().unwrap());
        Source {
            reader: Reader::Ssh {
                child,
                output,
                revision: String::new(),
            },
            _permit: Arc::new(Semaphore::new(1)).acquire_owned().await.unwrap(),
            name: "样本".into(),
            size: length,
            remaining: length,
            finished: false,
        }
    }

    #[tokio::test]
    async fn only_publish_complete_downloads() {
        let folder = tempfile::tempdir().unwrap();
        let path = folder.path().join("样本.dat");
        std::fs::write(&path, b"keep").unwrap();
        for (code, size) in [(255, 300000), (0, 300010), (0, 299990)] {
            assert!(save(example(code, size).await, path.clone(), |_, _| {})
                .await
                .is_err());
            assert_eq!(std::fs::read(&path).unwrap(), b"keep");
            assert_eq!(std::fs::read_dir(folder.path()).unwrap().count(), 1);
        }
        assert!(save(example(0, 300000).await, path.clone(), |_, _| {})
            .await
            .is_ok());
        assert_eq!(std::fs::read(path).unwrap(), b"abc".repeat(100000));
    }
}
