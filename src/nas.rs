//! Read-only NAS attachments. A project can have both an SSH workspace and
//! an independent mounted share (or a second SSH directory) at the same time.
use super::{bad, connection, directory, field, internal, json_response, storage, App, Problem, Result};
use axum::{http::StatusCode, response::Response};
use base64::{
    engine::general_purpose::{STANDARD, URL_SAFE_NO_PAD},
    Engine,
};
use cap_fs_ext::{DirExt, FollowSymlinks, OpenOptionsFollowExt};
use cap_std::{
    ambient_authority,
    fs::{Dir, Metadata, OpenOptions},
};
use rusqlite::{params, Connection, OptionalExtension, TransactionBehavior};
use serde_json::{json, Value};
use std::{
    collections::BinaryHeap,
    fs, io,
    path::Path,
    time::{Duration, Instant},
};

const STALE: &str = "NAS 关联已更改，请刷新后再试。";
const INVALID: &str = "文件或目录不可用，请刷新 NAS 目录。";
const PATH_HINT: &str = r"请填写完整共享路径，如 \\NAS\research 或 Z:\课题。";
const PAGE: usize = 200;
const WAIT: Duration = Duration::from_secs(40);

struct Binding {
    id: String,
    root: String,
    // None means a share already accessible to the current OS account.
    host: Option<String>,
}

impl Binding {
    fn read(db: &Connection, project: i64) -> Result<Option<Self>> {
        if !db.query_row(
            "SELECT EXISTS(SELECT 1 FROM project WHERE id=?)",
            [project],
            |r| r.get::<_, bool>(0),
        )? {
            return Err(bad("请选择有效的课题。"));
        }
        Ok(db
            .query_row(
                "SELECT binding,root,host FROM project_nas WHERE project=?",
                [project],
                |r| {
                    Ok(Self {
                        id: r.get(0)?,
                        root: r.get(1)?,
                        host: r.get(2)?,
                    })
                },
            )
            .optional()?)
    }

    fn describe(&self) -> Value {
        json!({"binding":self.id,"root":self.root,"host":self.host})
    }

    fn check(&self) -> Result<()> {
        if self.root.is_empty()
            || self.root.chars().count() > 4096
            || self.root.chars().any(char::is_control)
        {
            return Err(bad("请检查 NAS 路径。"));
        }
        if let Some(host) = &self.host {
            if !directory::valid_host(host)
                || !self.root.starts_with('/')
                || self.root.split('/').any(|s| s == "..")
            {
                return Err(bad("请填写 SSH 别名和服务器上的绝对挂载路径。"));
            }
        } else if cfg!(windows) {
            if !valid_windows_root(&self.root) {
                return Err(bad(PATH_HINT));
            }
        } else if !self.root.starts_with('/')
            || self.root.starts_with("//")
            || self.root.split('/').any(|p| p == "..")
        {
            return Err(bad(
                "请输入本机已挂载的共享目录绝对路径，如 /mnt/nas/research。",
            ));
        }
        Ok(())
    }

    fn page(&self, parts: &Value, offset: u64) -> Result<Value> {
        self.check()?;
        if let Some(host) = &self.host {
            return directory::read_page(host, &self.root, parts, offset);
        }
        let names = components(parts, 256)?;
        let dir = open_folder(&self.root, &names)?;
        let mut entries = Vec::new();
        for item in dir.entries().map_err(unavailable)? {
            let item = item.map_err(unavailable)?;
            let Ok(name) = item.file_name().into_string() else {
                continue;
            };
            if !visible(&name) {
                continue;
            }
            #[cfg(windows)]
            let (kind, details) = {
                let Ok(m) = item.metadata() else { continue };
                if hidden(&m) {
                    continue;
                }
                let kind = if link(&m) {
                    "link"
                } else if m.is_dir() {
                    "dir"
                } else if m.is_file() {
                    "file"
                } else {
                    "special"
                };
                // Reuse the Windows share's directory data without a second lookup.
                (kind, Some(list_details(&m)))
            };
            #[cfg(not(windows))]
            let kind = {
                let Ok(t) = item.file_type() else { continue };
                if t.is_symlink() {
                    "link"
                } else if t.is_dir() {
                    "dir"
                } else if t.is_file() {
                    "file"
                } else {
                    "special"
                }
            };
            #[cfg(not(windows))]
            let details = None;
            entries.push((kind != "dir", name.to_ascii_lowercase(), name, kind, details));
        }
        entries.sort_unstable();
        let start = usize::try_from(offset)
            .unwrap_or(usize::MAX)
            .min(entries.len());
        let end = (start + PAGE).min(entries.len());
        let items: Vec<_> = entries[start..end]
            .iter()
            .map(|(_, _, name, kind, details)| {
                let mut row = json!({"name":name,"kind":kind,"key":STANDARD.encode(name)});
                if matches!(*kind, "file" | "dir") {
                    // On Unix only stat this page. Preserve the name even if stat fails.
                    let details = details.or_else(|| {
                        let meta = dir.symlink_metadata(name).ok()?;
                        (!link(&meta) && !hidden(&meta)).then(|| list_details(&meta))
                    });
                    if let Some((size, modified)) = details {
                        if *kind == "file" {
                            row["size"] = json!(size);
                        }
                        if let Some(time) = modified {
                            row["mtime"] = json!(time);
                        }
                    }
                }
                row
            })
            .collect();
        Ok(json!({"entries":items,"next":(end<entries.len()).then_some(end)}))
    }
}

fn list_details(meta: &Metadata) -> (u64, Option<u64>) {
    let modified = meta
        .modified()
        .ok()
        .and_then(|time| time.into_std().duration_since(std::time::UNIX_EPOCH).ok())
        .map(|elapsed| elapsed.as_secs());
    (meta.len(), modified)
}

fn valid_windows_root(root: &str) -> bool {
    let path = root.replace('/', r"\");
    let rest = if let Some(unc) = path.strip_prefix(r"\\") {
        let Some((host, share)) = unc.split_once('\\') else {
            return false;
        };
        if host.is_empty()
            || host.starts_with('.')
            || host.ends_with('.')
            || !host
                .chars()
                .all(|c| c.is_alphanumeric() || "._-".contains(c))
            || share.is_empty()
            || share.starts_with('\\')
        {
            return false;
        }
        share
    } else if path.as_bytes().first().is_some_and(u8::is_ascii_alphabetic)
        && path.get(1..3) == Some(r":\")
    {
        &path[3..]
    } else {
        return false;
    };
    rest.split('\\').all(|s| s.is_empty() || win_component(s))
}

fn win_component(s: &str) -> bool {
    if s.ends_with(['.', ' '])
        || s.contains([':', '*', '?', '"', '<', '>', '|'])
        || s.chars().any(char::is_control)
    {
        return false;
    }
    let base = s
        .split('.')
        .next()
        .unwrap_or("")
        .trim()
        .to_ascii_uppercase();
    !(matches!(
        base.as_str(),
        "AUX" | "NUL" | "CON" | "PRN" | "CONIN$" | "CONOUT$"
    ) || ((base.starts_with("COM") || base.starts_with("LPT"))
        && base.chars().count() == 4
        && base.ends_with(|c: char| c.is_ascii_digit() || "¹²³".contains(c))))
}

fn visible(name: &str) -> bool {
    !name.is_empty()
        && name.len() <= 255
        && !name.starts_with('.')
        && !name.contains(['/', '\\', '\0'])
        && !matches!(
            name.to_ascii_lowercase().as_str(),
            "@eadir" | "#recycle" | "@recycle" | "#snapshot" | "$recycle.bin"
        )
        && (!cfg!(windows) || win_component(name))
}

fn components(parts: &Value, max: usize) -> Result<Vec<String>> {
    let keys = parts
        .as_array()
        .filter(|v| v.len() <= max)
        .ok_or_else(|| bad(INVALID))?;
    keys.iter()
        .map(|v| {
            let k = v
                .as_str()
                .filter(|s| s.len() <= 400)
                .ok_or_else(|| bad(INVALID))?;
            let raw = STANDARD.decode(k).map_err(|_| bad(INVALID))?;
            String::from_utf8(raw)
                .ok()
                .filter(|s| visible(s))
                .ok_or_else(|| bad(INVALID))
        })
        .collect()
}

fn unavailable(err: io::Error) -> Problem {
    if err.kind() == io::ErrorKind::PermissionDenied {
        bad("没有读取权限。请先在系统文件管理器中登录 NAS，并确认有权访问该目录。")
    } else {
        bad("无法访问 NAS。请检查网络、共享路径和登录状态，确认系统文件管理器能打开该目录。")
    }
}

fn hidden(meta: &Metadata) -> bool {
    #[cfg(windows)]
    {
        use cap_std::fs::MetadataExt;
        meta.file_attributes() & 0x6 != 0
    }
    #[cfg(not(windows))]
    {
        let _ = meta;
        false
    }
}
fn link(meta: &Metadata) -> bool {
    #[cfg(windows)]
    {
        use cap_std::fs::MetadataExt;
        if meta.file_attributes() & 0x400 != 0 {
            return true;
        }
    }
    meta.file_type().is_symlink()
}

// Each untrusted component is opened relative to its parent handle, never as
// a path joined to the root string supplied by the WebView.
fn open_folder(root: &str, parts: &[String]) -> Result<Dir> {
    let root_meta = fs::symlink_metadata(root).map_err(unavailable)?;
    if !root_meta.is_dir() || root_meta.is_symlink() {
        return Err(bad("请选择实际共享目录，不能选择文件或符号链接。"));
    }
    #[cfg(windows)]
    {
        use std::os::windows::fs::MetadataExt;
        if root_meta.file_attributes() & 0x400 != 0 {
            return Err(bad("请选择实际共享目录。"));
        }
    }
    let mut dir = Dir::open_ambient_dir(root, ambient_authority()).map_err(unavailable)?;
    for name in parts {
        let meta = dir.symlink_metadata(name).map_err(unavailable)?;
        if hidden(&meta) || link(&meta) || !meta.is_dir() {
            return Err(bad(INVALID));
        }
        dir = dir.open_dir_nofollow(name).map_err(unavailable)?;
    }
    Ok(dir)
}

pub(super) enum Target {
    Ssh(String, String),
    Share(fs::File, fs::Metadata),
}

fn checked_binding(db: &Path, obj: &Value) -> Result<Binding> {
    let project = project_id(obj)?;
    let binding = Binding::read(&connection(db)?, project)?
        .filter(|b| obj["nas"] == b.id)
        .ok_or_else(|| bad(STALE))?;
    binding.check()?;
    Ok(binding)
}

pub(super) fn check_binding(db: &Path, obj: &Value) -> Result<()> {
    checked_binding(db, obj).map(drop)
}

pub(super) fn target(db: &Path, obj: &Value) -> Result<Target> {
    let binding = checked_binding(db, obj)?;
    if let Some(host) = binding.host {
        return Ok(Target::Ssh(host, binding.root));
    }
    file_target(&binding.root, &obj["parts"])
}

fn file_target(root: &str, keys: &Value) -> Result<Target> {
    let mut parts = components(keys, 257)?;
    let name = parts.pop().ok_or_else(|| bad(INVALID))?;
    let dir = open_folder(root, &parts)?;
    let meta = dir.symlink_metadata(&name).map_err(unavailable)?;
    if hidden(&meta) || link(&meta) || !meta.is_file() {
        return Err(bad(INVALID));
    }
    let mut opts = OpenOptions::new();
    opts.read(true).follow(FollowSymlinks::No);
    let file = dir.open_with(name, &opts).map_err(unavailable)?;
    let meta = file.metadata().map_err(unavailable)?;
    if hidden(&meta) || link(&meta) || !meta.is_file() {
        return Err(bad(INVALID));
    }
    let file = file.into_std();
    let meta = file.metadata().map_err(unavailable)?;
    Ok(Target::Share(file, meta))
}

// A local path from the WebView is only a stale-view guard. Use the path
// verified against SQLite and the project ownership marker for every read.
fn local_root(db: &Path, obj: &Value) -> Result<String> {
    let path = storage::project_folder(&connection(db)?, project_id(obj)?)?;
    let root = path
        .into_os_string()
        .into_string()
        .map_err(|_| bad("课题路径无效。"))?;
    if obj["local"] != root {
        return Err(bad("本地课题文件夹已更改，请重新搜索。"));
    }
    Ok(root)
}

pub(super) fn check_local(db: &Path, obj: &Value) -> Result<()> {
    local_root(db, obj).map(drop)
}

pub(super) fn local_target(db: &Path, obj: &Value) -> Result<Target> {
    let root = local_root(db, obj)?;
    let file = file_target(&root, &obj["parts"])
        .map_err(|_| bad("本地文件不可用，请检查读取权限或重新搜索。"))?;
    check_local(db, obj)?;
    Ok(file)
}

struct LocalSearch<'a> {
    query: &'a str,
    words: Vec<&'a str>,
    started: Instant,
    scanned: usize,
    skipped: usize,
    truncated: bool,
    // Keep only the 60 best (rank, folded relative path, original path)
    // tuples. Traversal order must not decide which matches survive.
    hits: BinaryHeap<(u8, String, String)>,
}

impl LocalSearch<'_> {
    fn consider(&mut self, path: String) {
        let folded = path.to_lowercase();
        if !self.words.iter().all(|&w| folded.contains(w)) {
            return;
        }
        let name = folded.rsplit('/').next().unwrap_or_default();
        let rank = if name == self.query {
            0
        } else if name.starts_with(self.query) {
            1
        } else if self.words.iter().all(|&w| name.contains(w)) {
            2
        } else {
            3
        };
        self.hits.push((rank, folded, path));
        if self.hits.len() > 60 {
            self.hits.pop();
            self.truncated = true;
        }
    }

    fn walk(&mut self, dir: &Dir, prefix: &str, depth: usize) -> io::Result<()> {
        for entry in dir.entries()? {
            if self.scanned >= 20_000 || self.started.elapsed() >= Duration::from_secs(5) {
                self.truncated = true;
                break;
            }
            self.scanned += 1;
            let Some(name) = entry.ok().and_then(|e| e.file_name().into_string().ok()) else {
                self.skipped += 1;
                continue;
            };
            if !visible(&name) {
                continue;
            }
            if prefix.len() + name.len() > 4095 {
                self.skipped += 1;
                continue;
            }
            let Ok(meta) = dir.symlink_metadata(&name) else {
                self.skipped += 1;
                continue;
            };
            if hidden(&meta) || link(&meta) {
                continue;
            }
            if meta.is_file() {
                self.consider(format!("{prefix}{name}"));
            } else if meta.is_dir() {
                if depth >= 32 {
                    self.skipped += 1;
                    continue;
                }
                if dir
                    .open_dir_nofollow(&name)
                    .and_then(|d| self.walk(&d, &format!("{prefix}{name}/"), depth + 1))
                    .is_err()
                {
                    self.skipped += 1;
                }
            }
        }
        Ok(())
    }
}

pub(super) fn local_search(db: &Path, obj: &Value) -> Result<Value> {
    let query = obj["query"]
        .as_str()
        .map(str::trim)
        .filter(|q| !q.is_empty() && !q.contains('\0') && q.chars().count() <= 200)
        .ok_or_else(|| bad("请输入 1 至 200 个字符的文件名或相对路径。"))?
        .to_lowercase();
    let root = local_root(db, obj)?;
    let folder = open_folder(&root, &[]).map_err(|_| bad("无法打开本地课题文件夹。"))?;
    let mut scan = LocalSearch {
        query: &query,
        words: query.split_whitespace().collect(),
        started: Instant::now(),
        scanned: 0,
        skipped: 0,
        truncated: false,
        hits: BinaryHeap::new(),
    };
    scan.walk(&folder, "", 0)
        .map_err(|_| bad("无法读取本地课题文件夹。"))?;
    check_local(db, obj)?;
    let results: Vec<_> = scan
        .hits
        .into_sorted_vec()
        .into_iter()
        .map(|(_, _, path)| {
            let names: Vec<_> = path.split('/').collect();
            let parts: Vec<_> = names.iter().map(|s| STANDARD.encode(s)).collect();
            json!({"names":names,"parts":parts})
        })
        .collect();
    Ok(json!({
        "results":results, "truncated":scan.truncated || scan.skipped > 0,
        "scanned":scan.scanned, "skipped":scan.skipped
    }))
}

fn project_id(obj: &Value) -> Result<i64> {
    obj["project"]
        .as_i64()
        .filter(|id| *id > 0)
        .ok_or_else(|| bad("请选择课题。"))
}

// SMB access can block when a NAS is offline. Hold the worker slot until the
// operation actually finishes, even after the UI has timed out.
pub(super) async fn blocking<T: Send + 'static>(
    app: &App,
    f: impl FnOnce() -> Result<T> + Send + 'static,
) -> Result<T> {
    let permit = app
        .nas_slots
        .clone()
        .try_acquire_owned()
        .map_err(|_| bad("NAS 正在响应其他请求，请稍后重试。"))?;
    tokio::time::timeout(
        WAIT,
        tokio::task::spawn_blocking(move || {
            let _permit = permit;
            f()
        }),
    )
    .await
    .map_err(|_| bad("访问 NAS 超时，请检查网络或挂载状态。"))?
    .map_err(internal)?
}

pub(super) async fn handle(app: App, body: &[u8]) -> Result<Response> {
    let obj: Value = serde_json::from_slice(body).map_err(|_| bad("请求无效"))?;
    let project = project_id(&obj)?;
    let db = app.db.clone();
    let saved = blocking(&app, move || Binding::read(&connection(&db)?, project)).await?;
    let action = obj["action"].as_str().unwrap_or_default();
    if action == "status" {
        return Ok(json_response(
            StatusCode::OK,
            json!({"location":saved.as_ref().map(Binding::describe),"windows":cfg!(windows)}),
        ));
    }
    let expected = saved.as_ref().map(|s| s.id.clone());
    if obj["nas"].as_str() != expected.as_deref() {
        return Err(bad(STALE));
    }
    let result = match action {
        "connect" => {
            let root = field(&obj, "root", 4096, false)?.to_owned();
            let host = match obj["mode"].as_str() {
                Some("share") => None,
                Some("ssh") => Some(field(&obj, "host", 250, false)?.to_owned()),
                _ => return Err(bad("请选择 NAS 连接方式。")),
            };
            let mut token = [0u8; 16];
            getrandom::fill(&mut token).map_err(internal)?;
            let root = if cfg!(windows) && host.is_none() {
                root.replace('/', r"\")
            } else {
                root
            };
            let binding = Binding {
                id: URL_SAFE_NO_PAD.encode(token),
                root,
                host,
            };
            // Only commit after a successful directory read, outside the timeout.
            let (binding, first) = blocking(&app, move || {
                let page = binding.page(&json!([]), 0)?;
                Ok((binding, page))
            })
            .await?;
            let db = app.db.clone();
            tokio::task::spawn_blocking(move || -> Result<Value> {
                let mut db = connection(&db)?;
                let tx = db.transaction_with_behavior(TransactionBehavior::Immediate)?;
                if Binding::read(&tx, project)?.map(|b| b.id) != expected {
                    return Err(bad(STALE));
                }
                tx.execute(
                    "INSERT INTO project_nas(project,binding,root,host) VALUES (?,?,?,?)
                     ON CONFLICT(project) DO UPDATE SET binding=excluded.binding,
                     root=excluded.root, host=excluded.host",
                    params![project, binding.id, binding.root, binding.host],
                )?;
                tx.commit()?;
                Ok(json!({"location":binding.describe(),"page":first}))
            })
            .await
            .map_err(internal)??
        }
        "disconnect" => {
            let id = expected.ok_or_else(|| bad(STALE))?;
            let db = app.db.clone();
            blocking(&app, move || {
                if connection(&db)?.execute(
                    "DELETE FROM project_nas WHERE project=? AND binding=?",
                    params![project, id],
                )? != 1
                {
                    return Err(bad(STALE));
                }
                Ok(json!({"location":null}))
            })
            .await?
        }
        "list" => {
            let binding = saved.ok_or_else(|| bad(STALE))?;
            let offset = obj["offset"]
                .as_u64()
                .filter(|n| *n <= i32::MAX as u64)
                .ok_or_else(|| bad(INVALID))?;
            blocking(&app, move || binding.page(&obj["parts"], offset)).await?
        }
        _ => return Err(bad("未知 NAS 操作。")),
    };
    Ok(json_response(StatusCode::OK, result))
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn share_names() {
        for p in [
            r"\\nas\research",
            r"\\192.168.1.10\共享文件\课题 A",
            r"Z:\",
            r"X:\研究\结果",
            "//lab-nas/data",
        ] {
            assert!(valid_windows_root(p), "{p}");
        }
        for p in [
            r"\\nas",
            r"\\nas\",
            r"\\.\device",
            r"\\?\GLOBALROOT\test",
            r"\\user:password@nas\team",
            r"Z:temp",
            r"\\nas\team\..",
            r"\\nas\team\sample:stream",
            "smb://nas/team",
        ] {
            assert!(!valid_windows_root(p), "{p}");
        }
    }
}
