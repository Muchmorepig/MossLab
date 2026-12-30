//! Read-only remote snapshots. Only user-assigned terminal names are kept locally.
use super::{bad, connection, directory, internal, json_response, mobile, terminal, App, Response,
            Result, StatusCode, TERMINAL_LIMIT};
use rusqlite::params;
use serde_json::{json, Value};
use std::{process::Stdio, time::Duration};
use tokio::{io::{AsyncReadExt, AsyncWriteExt}, process::Command, time::timeout};

const SCRIPT: &[u8] = include_bytes!("../mosslab/codex_sessions.py");
const FAILED: &str = "无法读取会话，请检查 SSH、远端 Python 和课题目录权限。";

pub(super) fn valid_thread(s: &str) -> bool {
    s.len() == 36 && s.bytes().enumerate().all(|(i, b)| {
        if matches!(i, 8 | 13 | 18 | 23) { b == b'-' }
        else { b.is_ascii_digit() || (b'a'..=b'f').contains(&b) }
    })
}

async fn inspect(host: &str, root: &str, slot: &str) -> std::result::Result<Value, &'static str> {
    let mut child = Command::from(directory::ssh_connection(host))
        .arg(format!("python3 -I -u -c 'import sys;exec(sys.stdin.buffer.read({}))' codex-sessions", SCRIPT.len()))
        .stdin(Stdio::piped()).stdout(Stdio::piped()).stderr(Stdio::null())
        .kill_on_drop(true).spawn().map_err(|_| FAILED)?;
    let mut tx = child.stdin.take().ok_or(FAILED)?;
    let mut rx = child.stdout.take().ok_or(FAILED)?.take(262145);
    let mut data = Vec::new();
    let payload = json!({"root":root,"slot":slot});
    let status = timeout(Duration::from_secs(15), async {
        tx.write_all(SCRIPT).await?;
        tx.write_all(format!("{payload}\n").as_bytes()).await?;
        drop(tx);
        rx.read_to_end(&mut data).await?;
        if data.len() > 262144 { return Err(std::io::Error::other("response too large")); }
        child.wait().await
    }).await.map_err(|_| "会话诊断超时，请检查 SSH 后重试。")?.map_err(|_| FAILED)?;
    if !status.success() { return Err(FAILED); }
    let result: Value = serde_json::from_slice(&data).map_err(|_| FAILED)?;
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

pub(super) async fn handle(app: App, body: &[u8]) -> Result<Response> {
    let v: Value = serde_json::from_slice(body).map_err(|_| bad("会话请求无效"))?;
    let action = match v.get("action").map(Value::as_str) {
        None | Some(Some("inspect")) => "inspect",
        Some(Some("names")) => "names",
        Some(Some("rename")) => "rename",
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
