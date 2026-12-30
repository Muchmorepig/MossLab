//! Append-only, local result provenance. No path is opened and no command is run
//! here. Previewing a source still goes through the file API's access checks.
use super::{bad, field, internal, json_response, Connection, Problem, Response, Result, StatusCode};
use rusqlite::{params, OptionalExtension, Transaction, TransactionBehavior};
use serde_json::{json, Value};

const CHANGED: &str = "文件目录已更改，请从当前课题重新打开文件。";
const CONFLICT: &str = "研究结果已在其他窗口更新，请保留草稿并重新打开。";
const INVALID_PATH: &str = "请填写课题目录内的相对路径，使用 / 分隔，不含隐藏目录。";

fn relative<'a>(obj: &'a Value, key: &str) -> Result<&'a str> {
    // Preserve spaces in names: trimming can silently point to another file.
    let s = match obj.get(key) {
        None => "",
        Some(v) => v.as_str().ok_or_else(|| bad(INVALID_PATH))?,
    };
    if s.is_empty() && key != "path" {
        return Ok("");
    }
    if s.trim().is_empty() || s.chars().count() > 4096 || s.chars().any(char::is_control)
        || s.contains(['\\', ':']) || s.split('/').count() > 257
        || s.split('/').any(|p| p.is_empty() || p.starts_with('.') || p.len() > 255)
    {
        return Err(bad(INVALID_PATH));
    }
    Ok(s)
}

fn sources(obj: &Value) -> Result<Value> {
    // Explicit allowlist: never persist the whole request, credentials or file contents.
    let mut data = json!({});
    for key in ["script", "input"] {
        data[key] = json!(relative(obj, key)?);
    }
    for (key, path) in [("fingerprint", "path"), ("script_fingerprint", "script"),
                        ("input_fingerprint", "input")] {
        let s = field(obj, key, 256, true)?;
        if !s.is_empty() && (data[path] == "" || !s.bytes().all(|b| b.is_ascii_graphic())) {
            return Err(bad("请检查文件路径和指纹。"));
        }
        data[key] = json!(s);
    }
    for key in ["parameters", "command", "note"] {
        let s = field(obj, key, 4000, true)?;
        if s.contains('\0') { return Err(bad("研究记录不能含空字符。")); }
        data[key] = json!(s);
    }
    Ok(data)
}

fn location_id(db: &Connection, project: i64, loc: &Value) -> Result<i64> {
    let n = loc.as_object().ok_or_else(|| bad(CHANGED))?.len();
    let (kind, host, root) = match (n, loc.get("local"), loc.get("nas")) {
        (1, Some(_), _) => ("local", "", loc["local"].as_str()),
        (1, _, Some(_)) => ("nas", "", loc["nas"].as_str()),
        (2, None, None) => ("ssh", loc["host"].as_str().ok_or_else(|| bad(CHANGED))?, loc["root"].as_str()),
        _ => return Err(bad(CHANGED)),
    };
    let root = root.ok_or_else(|| bad(CHANGED))?;
    let args = (project, kind, host, root);
    if !db.query_row("SELECT EXISTS(SELECT 1 FROM current_result_location
         WHERE project=? AND kind=? AND host=? AND root=?)", args, |r| r.get::<_,bool>(0))? {
        return Err(bad(CHANGED));
    }
    db.execute("INSERT INTO result_location(project,kind,host,root) VALUES(?,?,?,?)
                ON CONFLICT(project,kind,host,root) DO NOTHING", args)?;
    Ok(db.query_row("SELECT id FROM result_location WHERE project=? AND kind=? AND host=? AND root=?",
                    args, |r| r.get(0))?)
}

fn save(db: &Connection, project: i64, obj: &Value) -> Result<()> {
    let path = relative(obj, "path")?;
    let metadata = sources(obj)?;
    let title = field(obj, "question", 240, true)?;
    if title.chars().any(char::is_control) { return Err(bad("研究问题应为单行文字。")); }
    let base = match obj.get("base") {
        None => 0,
        Some(v) => v.as_i64().filter(|&id| id >= 0).ok_or_else(|| bad("无效的结果版本。"))?,
    };
    let location = location_id(db, project, &obj["location"])?;
    let prev = db.query_row(
        "SELECT id,version,question,sources FROM result_history
         WHERE project=? AND location=? AND path=? ORDER BY version DESC LIMIT 1",
        params![project, location, path], |r| Ok((r.get::<_,i64>(0)?,r.get::<_,i64>(1)?,
            r.get::<_,String>(2)?,r.get::<_,String>(3)?))
    ).optional()?;
    let (last_id, version) = if let Some((id, v, question, raw)) = prev {
        // A double-click or a retry after a lost response must not mint a version.
        if title == question && serde_json::from_str::<Value>(&raw).map_err(internal)? == metadata {
            return Ok(());
        }
        (id, v)
    } else { (0, 0) };
    if base != last_id { return Err(Problem(StatusCode::CONFLICT, CONFLICT)); }

    let question: Option<i64> = if title.is_empty() {
        None
    } else {
        db.execute("INSERT INTO result_question(project,title) VALUES(?,?)
                    ON CONFLICT(project,title) DO NOTHING", params![project,title])?;
        Some(db.query_row("SELECT id FROM result_question WHERE project=? AND title=?",
                           params![project,title], |r| r.get(0))?)
    };
    db.execute("INSERT INTO result_version(project,location,path,version,question_id,sources)
        VALUES(?,?,?,?,?,?)", params![project,location,path,version+1,question,metadata.to_string()])?;
    Ok(())
}

fn history(db: &Connection, project: i64) -> Result<Value> {
    let mut query = db.prepare("SELECT * FROM result_history WHERE project=? ORDER BY id DESC")?;
    let mut rows = query.query([project])?;
    let mut records = Vec::new();
    while let Some(row) = rows.next()? {
        let bound = row.get::<_,bool>("bound")?;
        let root = row.get::<_,String>("root")?;
        let location = match row.get::<_,String>("kind")?.as_str() {
            "local" => json!({"local":root}),
            "nas" if bound => json!({"nas":root}),
            "nas" => json!({"nas":format!("archived-{}",row.get::<_,i64>("location")?)}),
            _ => json!({"host":row.get::<_,String>("host")?,"root":root}),
        };
        let mut entry: Value = serde_json::from_str(&row.get::<_,String>("sources")?).map_err(internal)?;
        entry["location"] = location;
        entry["bound"] = json!(bound);
        for key in ["project","id","version","question_id"] {
            entry[key] = json!(row.get::<_,Option<i64>>(key)?);
        }
        for key in ["question","path","created"] {
            entry[key] = json!(row.get::<_,String>(key)?);
        }
        records.push(entry);
    }
    Ok(json!({"records":records}))
}

pub(super) fn handle(db: &Connection, obj: &Value) -> Result<Response> {
    let project = obj["project"].as_i64().filter(|&v| v > 0).ok_or_else(|| bad("请选择课题。"))?;
    let write = match obj["action"].as_str() {
        Some("list") => false,
        Some("save") => true,
        _ => return Err(bad("未知的研究结果操作。")),
    };
    let mode = if write { TransactionBehavior::Immediate } else { TransactionBehavior::Deferred };
    let tx = Transaction::new_unchecked(db, mode)?;
    if !tx.query_row("SELECT EXISTS(SELECT 1 FROM project WHERE id=?)", [project], |r| r.get::<_,bool>(0))? {
        return Err(bad("该课题不存在。"));
    }
    if write { save(&tx, project, obj)?; }
    let result = history(&tx, project)?;
    tx.commit()?;
    Ok(json_response(StatusCode::OK, result))
}
