//! Project-scoped session inspection and explicit control of managed threads.
//! Only user-assigned terminal names are kept locally.
use super::{bad, connection, directory, internal, json_response, mobile, terminal, App, Response,
            Result, StatusCode, TERMINAL_LIMIT};
use rusqlite::params;
use serde_json::{json, Value};
use std::{process::Stdio, time::Duration};
use tokio::{io::{AsyncReadExt, AsyncWriteExt}, process::Command, time::timeout};

const SCRIPT: &[u8] = concat!(include_str!("../mosslab/workspace.py"), "\n",
                              include_str!("../mosslab/codex_sessions.py")).as_bytes();

// SQLite CHECK constraints cannot be widened in place. Preserve every old
// project binding and name, including on an interrupted application update.
pub(super) fn migrate_names(db: &rusqlite::Connection) -> rusqlite::Result<()> {
    let tx = db.unchecked_transaction()?;
    for (table, owner) in [("codex_terminal_names", "mobile_terminal"),
                           ("mossterm_terminal_names", "mossterm_target")] {
        let sql: String = tx.query_row("SELECT sql FROM sqlite_master WHERE name=? AND type='table'",
            [table], |row| row.get(0))?;
        if sql.contains("BETWEEN 0 AND 4") {
            tx.execute_batch(&format!("ALTER TABLE {table} RENAME TO {table}_old;
                CREATE TABLE {table}(slot TEXT NOT NULL REFERENCES {owner}(slot) ON DELETE CASCADE,
                  lane INTEGER NOT NULL CHECK(lane BETWEEN 0 AND 31), name TEXT NOT NULL,
                  PRIMARY KEY(slot,lane));
                INSERT INTO {table}(slot,lane,name) SELECT slot,lane,name FROM {table}_old;
                DROP TABLE {table}_old;"))?;
        }
    }
    tx.commit()
}
pub(super) const AGENT: &str = concat!(
    include_str!("../mosslab/codex_socket.py"), "\n",
    include_str!("../mosslab/managed_codex.py"), "\n"
);
const FAILED: &str = "无法读取会话，请检查 SSH、远端 Python 和课题目录权限。";

pub(super) fn valid_thread(s: &str) -> bool {
    s.len() == 36 && s.bytes().enumerate().all(|(i, b)| {
        if matches!(i, 8 | 13 | 18 | 23) { b == b'-' }
        else { b.is_ascii_digit() || (b'a'..=b'f').contains(&b) }
    })
}

async fn remote(host: &str, payload: Value) -> std::result::Result<Value, &'static str> {
    let mut child = Command::from(directory::ssh_connection(host))
        // Neither the remote command nor the executable source contains user input.
        .arg(format!("python3 -I -u -c 'import sys;agent=dict(__name__=\"mosslab_agent\");exec(sys.stdin.buffer.read({}),agent);exec(sys.stdin.buffer.read({}))' codex-sessions", AGENT.len(), SCRIPT.len()))
        .stdin(Stdio::piped()).stdout(Stdio::piped()).stderr(Stdio::null())
        .kill_on_drop(true).spawn().map_err(|_| FAILED)?;
    let mut tx = child.stdin.take().ok_or(FAILED)?;
    let mut rx = child.stdout.take().ok_or(FAILED)?.take(262145);
    let mut data = Vec::new();

    let status = timeout(Duration::from_secs(15), async {
        tx.write_all(AGENT.as_bytes()).await?;
        tx.write_all(SCRIPT).await?;
        tx.write_all(format!("{payload}\n").as_bytes()).await?;
        drop(tx);
        rx.read_to_end(&mut data).await?;
        if data.len() > 262144 { return Err(std::io::Error::other("response too large")); }
        child.wait().await
    }).await.map_err(|_| "会话诊断超时，请检查 SSH 后重试。")?.map_err(|_| FAILED)?;
    if !status.success() { return Err(FAILED); }
    let result: Value = serde_json::from_slice(&data).map_err(|_| FAILED)?;
    if !result.is_object() { return Err(FAILED); }
    Ok(result)
}

async fn inspect(host: &str, root: &str, slot: &str) -> std::result::Result<Value, &'static str> {
    let result = remote(host, json!({"root":root,"slot":slot})).await?;
    let lanes = result["lanes"].as_array().ok_or(FAILED)?;
    let history = result["history"].as_array().ok_or(FAILED)?;
    if lanes.len() > TERMINAL_LIMIT || history.len() > 60 ||
        lanes.iter().any(|l| !l["lane"].as_u64().is_some_and(|n| n < TERMINAL_LIMIT as u64)) ||
        history.iter().any(|h| !h["id"].as_str().is_some_and(valid_thread)) {
        return Err(FAILED);
    }
    Ok(result)
}

// Never turn a client-supplied ID into a CLI selector without checking the
// current SSH project's history again. The Codex writer lock remains authoritative.
pub(super) async fn check_thread(host: &str, root: &str, slot: &str, thread: &str, fork: bool)
    -> std::result::Result<(), &'static str> {
    let snapshot = inspect(host, root, slot).await?;
    let entry = snapshot["history"].as_array().and_then(|rows| rows.iter().find(|x| x["id"] == thread))
        .ok_or("当前课题中未找到该对话，请刷新会话中心。")?;
    if !fork && entry["locked"] == true {
        return Err("该对话正被占用。请在会话中心查看占用信息、接回或创建分支。");
    }
    Ok(())
}

// Never accept script, slot, socket or SSH target overrides from the renderer.
fn control_payload(action: &str, v: &Value, root: &str, slot: &str) -> Result<Value> {
    if action == "transcript" {
        let id = v["threadId"].as_str().filter(|id| valid_thread(id))
            .ok_or_else(|| bad("无效的对话编号"))?;
        let query = super::field(v, "query", 160, true)?;
        if query.chars().any(char::is_control) {
            return Err(bad("请输入单行关键词。"));
        }
        let mut req = json!({"root":root, "slot":slot, "action":action, "threadId":id, "query":query});
        if !v["before"].is_null() {
            let cursor = v["before"].as_str().filter(|s| !s.is_empty() && s.len() <= 80 &&
                s.bytes().all(|c| c.is_ascii_hexdigit() || c == b'r' || c == b'.'))
                .ok_or_else(|| bad("请重新打开对话。"))?;
            req["before"] = json!(cursor);
        }
        return Ok(req);
    }
    let lane = v["lane"].as_u64().filter(|n| *n < TERMINAL_LIMIT as u64)
        .ok_or_else(|| bad("无效的会话编号"))?;
    let mut req = json!({"root":root, "slot":slot, "lane":lane, "action":action});
    let identifier = |key: &str| v[key].as_str().filter(|t| !t.is_empty() && t.len() <= 160 &&
        t.bytes().all(|b| b.is_ascii_alphanumeric() || b"-_.:".contains(&b)))
        .map(str::to_owned).ok_or_else(|| bad("请刷新会话后再试。"));
    if action == "endLegacy" {
        // The only user-selectable target is a previously inspected instance.
        // The SSH helper derives the legacy socket and checks it again.
        if lane >= 5 || v["confirmed"].as_bool() != Some(true) {
            return Err(bad("请确认要结束的旧版 Shell。"));
        }
        let instance = v["instance"].as_str().filter(|s| terminal::valid_instance(s))
            .ok_or_else(|| bad("请刷新后核对终端实例"))?;
        return Ok(json!({"root":root,"slot":slot,"lane":lane,"instance":instance,
                         "confirmed":true,"action":action}));
    }
    if action == "release" {
        let instance = v["instance"].as_str().filter(|s| terminal::valid_instance(s))
            .ok_or_else(|| bad("请刷新后核对终端实例"))?;
        let force = v["force"].as_bool().ok_or_else(|| bad("请确认结束方式"))?;
        return Ok(json!({"root":root,"slot":slot,"lane":lane,"instance":instance,"force":force,"action":action}));
    }
    if action == "peek" {
        req["instance"] = json!(identifier("instance")?);
    } else if !matches!(action, "status" | "summary") {
        req["generation"] = json!(identifier("generation")?);
        req["threadId"] = json!(identifier("threadId")?);
        if matches!(action, "steer" | "interrupt") { req["turnId"] = json!(identifier("turnId")?); }
        if action == "cancel" { req["queueId"] = json!(identifier("queueId")?); }
        if matches!(action, "steer" | "add") {
            let text = v["text"].as_str().filter(|t| !t.trim().is_empty() && t.len() <= 6000 &&
                !t.chars().any(|c| c.is_control() && !matches!(c,'\t'|'\n'|'\r')))
                .ok_or_else(|| bad("请输入 1 至 6000 字节的文字。"))?;
            req["text"] = json!(text);
        }
    }
    Ok(req)
}

pub(super) async fn handle(app: App, body: &[u8]) -> Result<Response> {
    let v: Value = serde_json::from_slice(body).map_err(|_| bad("会话请求无效"))?;
    let action = match v.get("action").map(Value::as_str) {
        None | Some(Some("inspect")) => "inspect",
        Some(Some("workspace")) => "workspace",
        Some(Some("release")) => "release",
        Some(Some("endLegacy")) => "endLegacy",
        Some(Some("names")) => "names",
        Some(Some("rename")) => "rename",
        Some(Some("peek")) => "peek",
        Some(Some("transcript")) => "transcript",
        Some(Some("status")) => "status",
        Some(Some("summary")) => "summary",
        Some(Some("add")) => "add",
        Some(Some("cancel")) => "cancel",
        Some(Some("interrupt")) => "interrupt",
        Some(Some("steer")) => "steer",
        _ => return Err(bad("未知的会话操作")),
    };
    let _permit = app.slots.clone().try_acquire_owned().map_err(|_| bad("请稍后重试"))?;
    let path = app.db.clone();
    let (host, root, prefs, names, v) = tokio::task::spawn_blocking(move || {
        let (host, root) = terminal::target(&path, &v).map_err(bad)?;
        let prefs = mobile::settings(&path, &v, action != "names")?;
        let db = connection(&path)?;
        let table = if v["project"].as_i64().is_some_and(|id| id < 0) {
            "mossterm_terminal_names"
        } else {
            "codex_terminal_names"
        };
        if action == "rename" {
            let lane = v["lane"].as_u64().filter(|n| *n < TERMINAL_LIMIT as u64)
                .ok_or_else(|| bad("无效的会话编号"))? as i64;
            let name = v["name"].as_str().map(str::trim)
                .filter(|s| s.chars().count() <= 24 && !s.chars().any(char::is_control))
                .ok_or_else(|| bad("名称最多 24 个字符"))?;
            if name.is_empty() {
                db.execute(&format!("DELETE FROM {table} WHERE slot=? AND lane=?"), params![prefs.slot,lane])?;
            } else {
                db.execute(&format!("INSERT INTO {table}(slot,lane,name) VALUES(?,?,?)
                            ON CONFLICT(slot,lane) DO UPDATE SET name=excluded.name"),
                    params![prefs.slot,lane,name])?;
            }
        }
        let mut names = vec![String::new(); TERMINAL_LIMIT];
        let mut stmt = db.prepare(&format!("SELECT lane,name FROM {table} WHERE slot=?"))?;
        let mut rows = stmt.query([&prefs.slot])?;
        while let Some(row) = rows.next()? {
            if let Some(name) = names.get_mut(row.get::<_, i64>(0)? as usize) {
                *name = row.get(1)?;
            }
        }
        Ok::<_, super::Problem>((host, root, prefs, names, v))
    }).await.map_err(internal)??;
    if action == "workspace" {
        let mut snapshot = if prefs.persistent {
            let data = remote(&host, json!({"action":"workspace","root":root,"slot":prefs.slot}))
                .await.map_err(bad)?;
            tokio::task::spawn_blocking(move || terminal::target(&app.db, &v))
                .await.map_err(internal)?.map_err(bad)?;
            if !data["lanes"].as_array().is_some_and(|list| list.len() <= TERMINAL_LIMIT &&
                list.iter().all(|p| p["lane"].as_u64().is_some_and(|n| n < TERMINAL_LIMIT as u64) &&
                    p["instance"].as_str().is_some_and(terminal::valid_instance))) {
                return Err(bad(FAILED));
            }
            data
        } else { json!({"lanes":[],"partial":false}) };
        snapshot["persistent"] = json!(prefs.persistent);
        snapshot["names"] = json!(names);
        snapshot["wechat"] = json!(prefs.wechat);
        return Ok(json_response(StatusCode::OK, snapshot));
    }
    if !matches!(action, "inspect" | "names" | "rename") {
        let req = control_payload(action, &v, &root, &prefs.slot)?;
        let write = !matches!(action, "peek" | "transcript" | "status" | "summary");
        let unknown = "操作结果未确认。请刷新任务与终端核对，不要重复提交。";
        let reply = remote(&host, req).await.map_err(|err| bad(if write { unknown } else { err }))?;
        tokio::task::spawn_blocking(move || terminal::target(&app.db, &v))
            .await.map_err(internal)?.map_err(|err| bad(if write { unknown } else { err }))?;
        let status = if reply.get("error").is_some() { StatusCode::BAD_REQUEST } else { StatusCode::OK };
        return Ok(json_response(status, reply));
    }
    let mut data = if action == "inspect" {
        let snap = inspect(&host, &root, &prefs.slot).await.map_err(bad)?;
        tokio::task::spawn_blocking(move || terminal::target(&app.db, &v))
            .await.map_err(internal)?.map_err(bad)?;
        snap
    } else { json!({}) };
    data["names"] = json!(names);
    data["persistent"] = json!(prefs.persistent);
    data["wechat"] = json!(prefs.wechat);
    Ok(json_response(StatusCode::OK, data))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn transcript_request_never_forwards_paths_scripts_or_lane_controls() {
        let id = "abcde123-1234-abcd-1234-567890abcdef";
        let request = json!({"threadId":id, "query":"  地钱 β  ", "before":null,
                             "generation":"other", "path":"/etc/passwd", "script":"echo injected",
                             "lane":0, "slot":"other", "root":"/", "action":"steer"});
        let build = |v: &Value| control_payload("transcript", v, "/project", "original");
        assert_eq!(build(&request).ok(), Some(json!({"action":"transcript", "threadId":id,
            "query":"地钱 β", "root":"/project", "slot":"original"})));
        for invalid in [json!({"threadId":"../other"}), json!({"threadId":id, "query":"x".repeat(161)}),
                        json!({"threadId":id, "before":"/other"}), json!({"threadId":id, "before":2})] {
            assert!(build(&invalid).is_err());
        }
    }

    #[test]
    fn grow_existing_names_without_losing_the_binding_or_cascade() {
        let db = rusqlite::Connection::open_in_memory().unwrap();
        db.execute_batch("PRAGMA foreign_keys=ON;").unwrap();
        let tables = [("codex_terminal_names", "mobile_terminal"),
                      ("mossterm_terminal_names", "mossterm_target")];
        for (table, owner) in tables {
            db.execute_batch(&format!("CREATE TABLE {owner}(slot TEXT PRIMARY KEY);
                INSERT INTO {owner} VALUES('existing');
                CREATE TABLE {table}(slot TEXT REFERENCES {owner}(slot) ON DELETE CASCADE,
                    lane INTEGER CHECK(lane BETWEEN 0 AND 4), name TEXT, PRIMARY KEY(slot,lane));
                INSERT INTO {table} VALUES('existing',4,'untouched');")).unwrap();
        }
        migrate_names(&db).unwrap();
        migrate_names(&db).unwrap();
        for (table, owner) in tables {
            let label: String = db.query_row(&format!("SELECT name FROM {table} WHERE lane=4"),
                [], |r| r.get(0)).unwrap();
            assert_eq!(label, "untouched");
            let insert = format!("INSERT INTO {table} VALUES ('existing',?,'last')");
            assert!(db.execute(&insert, [31]).is_ok());
            assert!(db.execute(&insert, [32]).is_err());
            db.execute(&format!("DELETE FROM {owner}"), []).unwrap();
            assert_eq!(db.query_row(&format!("SELECT COUNT(*) FROM {table}"), [],
                |r| r.get::<_, i64>(0)).unwrap(), 0);
        }
    }

    #[test]
    fn legacy_exit_is_confirmed_bounded_and_never_forced() {
        let v = json!({"lane":4,"instance":"4-3-2-1","confirmed":true,"force":true,
                       "root":"/elsewhere","socket":"foreign","slot":"untrusted","command":"exit"});
        let build = |v: &Value| control_payload("endLegacy", v, "/project", "binding");
        assert_eq!(build(&v).ok(), Some(json!({"lane":4,"instance":"4-3-2-1","confirmed":true,
            "root":"/project","slot":"binding","action":"endLegacy"})));
        for (key, value) in [("lane",json!(5)),("lane",json!(-1)),("confirmed",json!("true")),
                             ("confirmed",json!(false)),("confirmed",Value::Null),("instance",json!("4-3-2"))] {
            let mut wrong = v.clone();
            wrong[key] = value;
            assert!(build(&wrong).is_err());
        }
    }

    #[test]
    fn release_requires_instance_and_explicit_mode_and_ignores_client_paths() {
        let v = json!({"lane":31,"instance":"4-3-2-1","force":false,"root":"/elsewhere",
                       "socket":"untrusted", "cmd":"kill-server"});
        let build = |v: &Value| control_payload("release", v, "/project", "binding");
        assert_eq!(build(&v).ok(), Some(json!({"lane":31,"instance":"4-3-2-1","force":false,
            "root":"/project","slot":"binding","action":"release"})));
        for (field, value) in [("lane",json!(32)),("force",json!("true")),("instance",json!("other"))] {
            let mut wrong = v.clone();
            wrong[field] = value;
            assert!(build(&wrong).is_err());
        }
    }
}
