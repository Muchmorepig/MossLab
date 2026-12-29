//! SQLite holds the authoritative records. Publish readable snapshots into a
//! project-owned directory, while the caller serializes changes in a transaction.
use super::{bad, field, Connection, Problem, Result};
use rusqlite::{params, types::ValueRef, OptionalExtension};
use serde_json::{json, Value};
#[cfg(unix)]
use std::os::unix::fs::{DirBuilderExt, OpenOptionsExt};
use std::{
    env,
    fs::{self, File, Metadata, OpenOptions},
    hash::{BuildHasher, RandomState},
    io::{self, BufWriter, ErrorKind, Write},
    path::{Path, PathBuf},
};

const MARKER: &str = ".mosslab-project";
const UNSYNCED: &str = "数据已保存在工作台，请检查课题文件夹权限与剩余空间，然后重新同步。";
const UNSAFE: &str = "课题目录中存在链接或无效路径，请选择普通本地文件夹。";

impl From<io::Error> for Problem {
    fn from(error: io::Error) -> Self {
        eprintln!("MossLab storage: {error}");
        bad("无法读写课题目录，请检查路径、权限和剩余空间。")
    }
}

pub(super) fn default_location(db: &Connection) -> Result<String> {
    if let Some(base) = db
        .query_row("SELECT base FROM storage_setting WHERE id=1", [], |r| {
            r.get(0)
        })
        .optional()?
    {
        return Ok(base);
    }
    let path = match env::var_os("MOSSLAB_DATA_DIR") {
        Some(data) => std::path::absolute(PathBuf::from(data).join("projects"))?,
        None => {
            let home = env::var_os(if cfg!(windows) { "USERPROFILE" } else { "HOME" })
                .ok_or_else(|| bad("请选择本地保存位置"))?;
            PathBuf::from(home).join("MossLab")
        }
    };
    Ok(path.to_string_lossy().into_owned())
}

fn safe_name(text: &str) -> String {
    let invalid = |c: char| c.is_control() || r#"<>:"/\|?*"#.contains(c);
    let name: String = text
        .chars()
        .map(|c| if invalid(c) { '_' } else { c })
        .collect();
    let name: String = name.trim_matches([' ', '.']).chars().take(48).collect();
    let name = name.trim_matches([' ', '.']);
    let stem = name
        .split('.')
        .next()
        .unwrap_or("")
        .trim_end()
        .to_ascii_uppercase();
    if name.is_empty() {
        "课题".into()
    } else if matches!(stem.as_str(), "CON" | "PRN" | "AUX" | "NUL")
        || matches!(
            stem.as_bytes(),
            [b'C', b'O', b'M', b'1'..=b'9'] | [b'L', b'P', b'T', b'1'..=b'9']
        )
    {
        format!("_{name}")
    } else {
        name.to_string()
    }
}

fn validate(path: &Path) -> Result<()> {
    let raw = path.to_string_lossy();
    if !path.is_absolute()
        || raw.starts_with("//")
        || raw.starts_with(r"\\")
        || raw.chars().any(char::is_control)
        || raw.split(['/', '\\']).any(|c| c == "..")
    {
        return Err(bad("请输入本地绝对路径，不支持网络路径或上级目录。"));
    }
    #[cfg(windows)]
    {
        use std::path::{Component, Prefix};
        match path.components().next() {
            Some(Component::Prefix(prefix)) if matches!(prefix.kind(), Prefix::Disk(_)) => (),
            _ => return Err(bad(UNSAFE)),
        }
        for part in path.components() {
            if let Component::Normal(name) = part {
                let name = name.to_string_lossy();
                if name.contains(':') || name.ends_with(['.', ' ']) {
                    return Err(bad(UNSAFE));
                }
            }
        }
    }
    Ok(())
}

fn make_dir(path: &Path) -> io::Result<()> {
    let builder = &mut fs::DirBuilder::new();
    #[cfg(unix)]
    builder.mode(0o700);
    builder.create(path)
}

fn new_file(path: &Path) -> io::Result<File> {
    let options = &mut OpenOptions::new();
    #[cfg(unix)]
    options.mode(0o600);
    options.write(true).create_new(true).open(path)
}

// Reject Windows junctions as well as symbolic links. Check each parent before
// creating its child, so a link anywhere in a managed path cannot redirect it.
fn inspect(path: &Path) -> Result<Option<Metadata>> {
    let meta = match fs::symlink_metadata(path) {
        Ok(m) => m,
        Err(e) if e.kind() == ErrorKind::NotFound => return Ok(None),
        Err(e) => return Err(e.into()),
    };
    #[cfg(windows)]
    {
        use std::os::windows::fs::MetadataExt;
        if meta.file_attributes() & 0x400 != 0 {
            return Err(bad(UNSAFE));
        }
    }
    if meta.is_symlink() {
        return Err(bad(UNSAFE));
    }
    Ok(Some(meta))
}

fn directory(path: &Path, create: bool) -> Result<()> {
    validate(path)?;
    // A trailing separator or '/.' can make an lstat follow the last link.
    let path: PathBuf = path.components().collect();
    for dir in path.ancestors().collect::<Vec<_>>().into_iter().rev() {
        match inspect(dir)? {
            Some(m) if m.is_dir() => (),
            None if create => make_dir(dir)?,
            None => return Err(bad("课题文件夹不可用，请检查保存位置或重新同步。")),
            _ => return Err(bad(UNSAFE)),
        }
    }
    Ok(())
}

// A fresh same-directory file avoids both partial replacements and writing
// through a hard link. Only remove the temporary file we created ourselves.
fn temporary(dir: &Path) -> Result<(PathBuf, File)> {
    let nonce = RandomState::new().hash_one(dir);
    let tmp = dir.join(format!(".mosslab-{nonce:016x}.tmp"));
    let file = new_file(&tmp)?;
    Ok((tmp, file))
}

fn publish(path: &Path, write: impl FnOnce(&mut BufWriter<File>) -> Result<()>) -> Result<()> {
    if inspect(path)?.is_some_and(|m| !m.is_file()) {
        return Err(bad(UNSAFE));
    }
    let (tmp, file) = temporary(path.parent().ok_or_else(|| bad(UNSAFE))?)?;
    let result = (|| {
        let mut writer = BufWriter::new(file);
        write(&mut writer)?;
        writer.flush()?;
        drop(writer);
        fs::rename(&tmp, path)?;
        Ok(())
    })();
    if result.is_err() {
        let _ = fs::remove_file(tmp);
    }
    result
}

struct Folder {
    path: PathBuf,
    owner: String,
    dirty: bool,
}

impl Folder {
    fn load(db: &Connection, project: i64) -> Result<Option<Self>> {
        Ok(db
            .query_row(
                "SELECT path,owner,dirty FROM project_storage WHERE project=?",
                [project],
                |r| {
                    Ok(Self {
                        path: PathBuf::from(r.get::<_, String>(0)?),
                        owner: r.get(1)?,
                        dirty: r.get(2)?,
                    })
                },
            )
            .optional()?)
    }

    fn mark(&self) -> Result<()> {
        new_file(&self.path.join(MARKER))?.write_all(self.owner.as_bytes())?;
        Ok(())
    }

    fn verify(&self) -> Result<()> {
        directory(&self.path, false)?;
        let marker = self.path.join(MARKER);
        if !inspect(&marker)?.is_some_and(|m| m.is_file() && m.len() == 32)
            || fs::read(marker)? != self.owner.as_bytes()
        {
            return Err(bad("文件夹标识缺失或与此课题不符，请更换保存位置。"));
        }
        Ok(())
    }

    fn new(db: &Connection, project: i64, base: &Path) -> Result<Self> {
        let (name, owner): (String, String) = db.query_row(
            "SELECT name,lower(hex(randomblob(16))) FROM project WHERE id=?",
            [project],
            |r| Ok((r.get(0)?, r.get(1)?)),
        )?;
        let label = format!("{} - {project}", safe_name(&name));
        for i in 1..=1000 {
            let path = if i == 1 {
                base.join(&label)
            } else {
                base.join(format!("{label} ({i})"))
            };
            match make_dir(&path) {
                Ok(()) => {
                    let folder = Self {
                        path,
                        owner,
                        dirty: false,
                    };
                    folder.mark()?;
                    return Ok(folder);
                }
                Err(e) if e.kind() == ErrorKind::AlreadyExists => continue,
                Err(e) => return Err(e.into()),
            }
        }
        Err(bad("同名目录过多，请更换保存位置。"))
    }
}

pub(super) fn project_folder(db: &Connection, project: i64) -> Result<PathBuf> {
    let folder = Folder::load(db, project)?.ok_or_else(|| bad("请先设置课题目录"))?;
    folder.verify()?;
    Ok(folder.path)
}

fn memory(db: &Connection, project: i64) -> Result<(String, i64)> {
    Ok(db
        .query_row(
            "SELECT memory,revision FROM project_memory WHERE project=?",
            [project],
            |r| Ok((r.get(0)?, r.get(1)?)),
        )
        .optional()?
        .unwrap_or_default())
}

fn write_idea(f: &mut impl Write, content: &str) -> io::Result<()> {
    let idea = serde_json::from_str::<Value>(content).unwrap_or_default();
    let Some(question) = idea["question"].as_str().filter(|q| !q.is_empty()) else {
        return writeln!(f, "\n{content}");
    };
    writeln!(f, "\n## {question}")?;
    for (key, label) in [
        ("reason", "依据"),
        ("test", "验证方式"),
        ("counter", "可削弱假设的结果"),
        ("method", "整理方式"),
    ] {
        if let Some(text) = idea[key].as_str().filter(|s| !s.is_empty()) {
            writeln!(f, "\n**{label}**　{text}")?;
        }
    }
    if let Some(sources) = idea["sources"].as_array() {
        for source in sources {
            if let Some(quote) = source["quote"].as_str().filter(|s| !s.is_empty()) {
                let title = source["title"].as_str().unwrap_or("");
                let page = source["page"].as_str().unwrap_or("");
                let space = if page.is_empty() { "" } else { " " };
                writeln!(
                    f,
                    "\n> {}\n\n{title}{space}{page}",
                    quote.replace('\n', "\n> ")
                )?;
            }
        }
    }
    Ok(())
}

fn export_notes(db: &Connection, project: i64, root: &Path, change: &str) -> Result<()> {
    let dir = root.join("memory");
    directory(&dir, true)?;
    if change.is_empty() || change == "memory" {
        let (text, _) = memory(db, project)?;
        publish(
            &dir.join("MEMORY.md"),
            |f| Ok(f.write_all(text.as_bytes())?),
        )?;
    }
    if change.is_empty() || change == "brief" {
        let (direction, plan, datasets): (String, String, String) = db
            .query_row(
                "SELECT direction,plan,datasets FROM project_brief WHERE project=?",
                [project],
                |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)),
            )
            .optional()?
            .unwrap_or_default();
        publish(&dir.join("课题概况.md"), |f| {
            Ok(writeln!(f,
            "# 课题概况\n\n## 研究方向\n\n{direction}\n\n## 已有方案\n\n{plan}\n\n## 已有数据\n\n{datasets}")?)
        })?;
    }
    if matches!(change, "" | "chat-turn" | "chat-clear" | "chat-delete" | "chat-rename") {
        publish(&dir.join("对话记录.md"), |f| {
            writeln!(f, "# 对话记录")?;
            let mut stmt = db.prepare(
                "SELECT c.id,c.title,t.question,t.reply FROM project_chat_list c
                 JOIN chat_turn_conversation m ON m.conversation=c.id
                 JOIN project_chat_turn t ON t.id=m.turn AND t.project=c.project
                 WHERE c.project=? ORDER BY c.id,t.id",
            )?;
            let mut rows = stmt.query([project])?;
            let mut previous = None;
            while let Some(row) = rows.next()? {
                let id: i64 = row.get(0)?;
                if previous != Some(id) {
                    writeln!(f, "\n## {} · 对话 #{id}", row.get::<_, String>(1)?)?;
                    previous = Some(id);
                }
                writeln!(
                    f,
                    "\n### 提问\n\n{}\n\n### 回复\n\n{}",
                    row.get::<_, String>(2)?,
                    row.get::<_, String>(3)?
                )?;
            }
            Ok(())
        })?;
    }
    if change.is_empty() || change == "save-hypothesis" {
        publish(&dir.join("研究方向.md"), |f| {
            writeln!(f, "# 研究方向")?;
            let mut stmt =
                db.prepare("SELECT content FROM project_hypothesis WHERE project=? ORDER BY id")?;
            let mut rows = stmt.query([project])?;
            while let Some(row) = rows.next()? {
                write_idea(f, &row.get::<_, String>(0)?)?;
            }
            Ok(())
        })?;
    }
    Ok(())
}

fn export_documents(
    db: &Connection,
    project: i64,
    root: &Path,
    document: Option<i64>,
) -> Result<()> {
    let dir = root.join("文献");
    for category in ["本地", "在线", "扩展", "原件"] {
        directory(&dir.join(category), true)?;
    }
    // Process one row at a time, borrowing each original directly from SQLite.
    let mut stmt = db.prepare(
        "SELECT d.id,d.title,d.source,d.scope,d.body,a.kind,a.extension,a.original
         FROM research_document d LEFT JOIN document_archive a ON a.document=d.id
         WHERE d.project=?1 AND (?2 IS NULL OR d.id=?2)",
    )?;
    let mut rows = stmt.query(params![project, document])?;
    while let Some(row) = rows.next()? {
        let id: i64 = row.get(0)?;
        let title: String = row.get(1)?;
        let source: String = row.get(2)?;
        let scope: String = row.get(3)?;
        let body: String = row.get(4)?;
        let category = match row.get::<_, Option<String>>(5)?.as_deref() {
            Some("expanded") => "扩展",
            Some("local") => "本地",
            None if source.starts_with("本地")
                || scope.contains("本地")
                || matches!(scope.as_str(), "PDF 可提取文本" | "Word 正文") =>
            {
                "本地"
            }
            _ => "在线",
        };
        let path = dir
            .join(category)
            .join(format!("{id}-{}.md", safe_name(&title)));
        publish(&path, |f| {
            Ok(writeln!(
                f,
                "# {title}\n\n来源：{source}\n\n收录范围：{scope}\n\n{body}"
            )?)
        })?;
        if let ValueRef::Blob(bytes) = row.get_ref(7)? {
            let ext: String = row.get(6)?;
            if !matches!(ext.as_str(), "pdf" | "docx" | "md" | "txt") {
                return Err(bad("文献原件类型无效"));
            }
            let stem = match title.rsplit_once('.') {
                Some((name, suffix)) if suffix.eq_ignore_ascii_case(&ext) => name,
                _ => &title,
            };
            let file = dir
                .join("原件")
                .join(format!("{id}-{}.{ext}", safe_name(stem)));
            publish(&file, |f| Ok(f.write_all(bytes)?))?;
        }
    }
    Ok(())
}

fn export_all(db: &Connection, project: i64, folder: &Folder) -> Result<()> {
    folder.verify()?;
    export_notes(db, project, &folder.path, "")?;
    export_documents(db, project, &folder.path, None)
}

fn set_default(db: &Connection, base: &Path) -> Result<()> {
    db.execute(
        "INSERT INTO storage_setting(id,base) VALUES (1,?)
                ON CONFLICT(id) DO UPDATE SET base=excluded.base",
        [base.to_string_lossy().as_ref()],
    )?;
    Ok(())
}

// Switch the association only once all managed material has been published.
// The previous folder and any user-created contents remain in place.
pub(super) fn create(db: &Connection, project: i64, obj: &Value) -> Result<()> {
    let make_default = match obj.get("make_default") {
        None => false,
        Some(value) => value.as_bool().ok_or_else(|| bad("无效的默认位置选项"))?,
    };
    let base = match field(obj, "location", 4096, true)? {
        "" => PathBuf::from(default_location(db)?),
        text => PathBuf::from(text),
    };
    directory(&base, true)?;
    let folder = match Folder::load(db, project)? {
        Some(existing) if existing.path.parent() == Some(&base) && existing.verify().is_ok() => {
            existing
        }
        _ => Folder::new(db, project, &base)?,
    };
    export_all(db, project, &folder)?;
    db.execute(
        "INSERT INTO project_storage(project,path,owner,dirty) VALUES(?,?,?,0)
                ON CONFLICT(project) DO UPDATE SET path=excluded.path,owner=excluded.owner,dirty=0",
        params![project, folder.path.to_string_lossy(), folder.owner],
    )?;
    if make_default {
        set_default(db, &base)?;
    }
    Ok(())
}

fn sync(db: &Connection, project: i64) -> Result<()> {
    let Some(folder) = Folder::load(db, project)? else {
        return create(db, project, &Value::Null);
    };
    validate(&folder.path)?;
    directory(folder.path.parent().ok_or_else(|| bad(UNSAFE))?, true)?;
    // Only an explicit repair may recreate a lost folder. Existing directories
    // without a matching marker are never adopted.
    if inspect(&folder.path)?.is_none() {
        make_dir(&folder.path)?;
        folder.mark()?;
    }
    export_all(db, project, &folder)?;
    db.execute(
        "UPDATE project_storage SET dirty=0 WHERE project=?",
        [project],
    )?;
    Ok(())
}

pub(super) fn update_default(db: &Connection, obj: &Value) -> Result<()> {
    let base = Path::new(field(obj, "location", 4096, false)?);
    directory(base, true)?;
    let (probe, file) = temporary(base)?;
    drop(file);
    fs::remove_file(probe)?;
    set_default(db, base)
}

pub(super) fn manage(db: &Connection, project: i64, path: &str, obj: &Value) -> Result<Value> {
    let mut warning = None;
    match path {
        "/api/research/storage" => {
            if Folder::load(db, project)?.is_none() {
                // Legacy projects must remain readable even on a disconnected drive.
                if let Err(error) = create(db, project, &Value::Null) {
                    warning = Some(error.1);
                }
            }
        }
        "/api/research/location" => {
            field(obj, "location", 4096, false)?;
            create(db, project, obj)?;
        }
        "/api/research/sync" => sync(db, project)?,
        "/api/research/default-location" => {
            update_default(db, obj)?;
        }
        _ => return Err(bad("未知存储操作")),
    }
    let (memory, revision) = memory(db, project)?;
    let mut result = json!({"folder":"","default_location":default_location(db)?,"memory":memory,"revision":revision});
    if let Some(folder) = Folder::load(db, project)? {
        result["folder"] = json!(folder.path);
        if let Err(error) = folder.verify() {
            db.execute(
                "UPDATE project_storage SET dirty=1 WHERE project=?",
                [project],
            )?;
            warning = Some(error.1);
        } else if folder.dirty {
            warning = Some(UNSYNCED);
        }
    }
    if let Some(message) = warning {
        result["storage_warning"] = json!(message);
    }
    Ok(result)
}

pub(super) fn export_change(
    db: &Connection,
    project: i64,
    path: &str,
    document: Option<i64>,
    result: &mut Value,
) -> Result<()> {
    let Some(folder) = Folder::load(db, project)? else {
        return Ok(());
    };
    let export = folder.verify().and_then(|_| match path {
        "/api/research/import" => export_documents(db, project, &folder.path, document),
        _ => export_notes(
            db,
            project,
            &folder.path,
            path.trim_start_matches("/api/research/"),
        ),
    });
    // Keep local edits available in the database when, for example, a drive
    // has disconnected. A partial write cannot resolve a prior failed export.
    if let Err(error) = export {
        db.execute(
            "UPDATE project_storage SET dirty=1 WHERE project=?",
            [project],
        )?;
        result["storage_warning"] =
            json!(format!("数据已保存在工作台，文件夹尚未同步。{}", error.1));
    } else if folder.dirty {
        result["storage_warning"] = json!(UNSYNCED);
    }
    Ok(())
}
