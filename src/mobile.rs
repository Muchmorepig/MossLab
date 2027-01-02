//! Only the launch-capability protected local endpoint can configure an SSH target.
//! WeChat credentials and the iLink receive cursor never leave the remote Unix account.
use super::{bad, connection, directory, internal, json_response, terminal, App, Response, Result, StatusCode};
use rusqlite::{params, OptionalExtension};
use serde_json::{json, Value};
use std::{path::Path, process::Stdio, time::Duration};
use tokio::{
    io::{AsyncReadExt, AsyncWriteExt},
    process::Command,
    time::timeout,
};

const BOOT: &[u8] = concat!(include_str!("../mosslab/workspace.py"), "\n", include_str!("../mosslab/mobile_setup.py")).as_bytes();
const APPROVAL: &str = concat!(include_str!("../mosslab/workspace.py"), "\n", include_str!("../mosslab/approval.py"));
const TRANSPORT: &str = include_str!("../mosslab/wechat_ilink.py");
const TASKS: &str = include_str!("../mosslab/wechat_tasks.py");
const SOCKET: &str = include_str!("../mosslab/codex_socket.py");
const FAILED: &str = "远端设置失败，请检查 SSH、Python 3.8+、SQLite 和主目录权限。";
pub(super) static SAVE: tokio::sync::Mutex<()> = tokio::sync::Mutex::const_new(());

#[derive(Default)]
pub(super) struct Settings {
    pub slot: String,
    pub persistent: bool,
    pub wechat: bool,
    // None denotes an existing binding whose manual shell commands have
    // never been covered by the user's choice for the old Codex launcher.
    pub shell_hook: Option<bool>,
}

impl Settings {
    fn public(&self) -> Value {
        let mut settings = json!({"persistent":self.persistent,"wechat":self.wechat});
        if self.wechat { settings["shellHook"] = json!(self.shell_hook); }
        settings
    }
}

// Keep the slot stable across app restarts and different across project bindings.
pub(super) fn settings(path: &Path, v: &Value, create: bool) -> Result<Settings> {
    let db = connection(path)?;
    let id = v["project"].as_i64().ok_or_else(|| bad("课题无效"))?;
    let host = v["host"].as_str().ok_or_else(|| bad("主机无效"))?;
    let root = v["root"].as_str().ok_or_else(|| bad("目录无效"))?;
    // Both the session center and the mobile relay are remote-only.
    if !directory::valid_host(host) { return Err(bad("此项功能仅支持 SSH 连接。")); }
    if id < 0 {
        return db.query_row(
            "SELECT slot,persistent,wechat,
                (SELECT enabled FROM shell_integration i WHERE i.slot=mossterm_target.slot) FROM mossterm_target WHERE id=-? AND host=? AND root=?",
            params![id,host,root],
            |r| Ok(Settings {slot:r.get(0)?, persistent:r.get(1)?, wechat:r.get(2)?, shell_hook:r.get(3)?}),
        ).optional()?.ok_or_else(|| bad("独立连接已移除，请重新连接。"));
    }
    if create {
        db.execute("INSERT OR IGNORE INTO mobile_terminal(project,host,root,slot)
                    VALUES(?,?,?,lower(hex(randomblob(16))))", params![id,host,root])?;
    }
    Ok(db.query_row(
        "SELECT slot,persistent,wechat,
                (SELECT enabled FROM shell_integration i WHERE i.slot=mobile_terminal.slot) FROM mobile_terminal WHERE project=? AND host=? AND root=?",
        params![id,host,root],
        |r| Ok(Settings {slot:r.get(0)?, persistent:r.get(1)?, wechat:r.get(2)?, shell_hook:r.get(3)?}),
    ).optional()?.unwrap_or_default())
}

async fn remote(host: &str, mut request: Value) -> Result<Value> {
    // No host-provided string is used as a shell program, including the verification code.
    if matches!(request["action"].as_str(), Some("begin" | "enable" | "repair")) {
        request["scripts"] = json!({"approval.py": APPROVAL, "wechat_ilink.py": TRANSPORT,
                                    "wechat_tasks.py": TASKS, "codex_socket.py": SOCKET});
    }
    let mut child = Command::from(directory::ssh_connection(host))
        .arg(format!("python3 -I -u -c 'import sys;exec(sys.stdin.buffer.read({}))'", BOOT.len()))
        .stdin(Stdio::piped()).stdout(Stdio::piped()).stderr(Stdio::null())
        .kill_on_drop(true).spawn().map_err(|_| bad(FAILED))?;
    let mut tx = child.stdin.take().ok_or_else(|| bad(FAILED))?;
    let mut rx = child.stdout.take().ok_or_else(|| bad(FAILED))?.take(262145);
    let payload = request.to_string();
    let mut data = Vec::new();
    let status = timeout(Duration::from_secs(65), async {
        tx.write_all(BOOT).await?;
        tx.write_all(payload.as_bytes()).await?;
        drop(tx);
        rx.read_to_end(&mut data).await?;
        if data.len() > 262144 {
            return Err(std::io::Error::other("large SSH response"));
        }
        child.wait().await
    }).await.map_err(|_| bad("远程设置超时，请刷新状态。"))?.map_err(|_| bad(FAILED))?;
    if !status.success() { return Err(bad(FAILED)); }
    let result: Value = serde_json::from_slice(&data).map_err(|_| bad(FAILED))?;
    if !result.is_object() { return Err(bad(FAILED)); }
    Ok(result)
}

pub(super) async fn handle(app: App, body: &[u8]) -> Result<Response> {
    let v: Value = serde_json::from_slice(body).map_err(|_| bad("请求无效"))?;
    let action = match v["action"].as_str() {
        Some(a @ ("prefs" | "status" | "save" | "begin" | "poll" | "cancel" | "unbind" | "repair")) => a.to_owned(),
        _ => return Err(bad("未知的远程设置操作")),
    };
    let _permit = app.slots.clone().try_acquire_owned().map_err(|_| bad("请稍后重试"))?;
    let _serial = if matches!(action.as_str(), "save" | "unbind" | "repair") {
        Some(SAVE.lock().await)
    } else { None };
    let path = app.db.clone();
    let (host, root, prefs, v) = tokio::task::spawn_blocking(move || {
        let (host, root) = terminal::target(&path, &v).map_err(bad)?;
        let prefs = settings(&path, &v, true)?;
        Ok::<_, super::Problem>((host, root, prefs, v))
    }).await.map_err(internal)??;
    if action == "prefs" { return Ok(json_response(StatusCode::OK, prefs.public())); }

    let mut req = json!({"root":root,"slot":prefs.slot,"action":action});
    if action == "poll" || action == "cancel" {
        req["nonce"] = v["nonce"].clone();
        req["verify_code"] = v.get("verify_code").cloned().unwrap_or(json!(""));
    }
    let mut persistent = prefs.persistent;
    let mut wechat = prefs.wechat;
    if action == "save" {
        persistent = v["persistent"].as_bool().ok_or_else(|| bad("请选择是否保持会话"))?;
        wechat = v["wechat"].as_bool().ok_or_else(|| bad("请选择是否启用微信"))?;
        if wechat && !persistent { return Err(bad("微信审批需要 tmux 持久会话")); }
        req["action"] = json!(if wechat {"enable"} else {"disable"});
        req["persistent"] = json!(persistent);
        // The opt-in is bound to the remote project slot and cleared on unbind.
        req["native"] = json!(wechat && v["native"].as_bool() == Some(true));
        req["tasks"] = json!(wechat && v["tasks"].as_bool() == Some(true));
        req["notifications"] = json!(wechat && v["tasks"] == true && v["notifications"] == true);
    }
    let result = remote(&host, req).await?;
    if result.get("error").is_some() {
        return Ok(json_response(StatusCode::BAD_REQUEST, json!({"error":result["error"]})));
    }
    if matches!(action.as_str(), "save" | "unbind") {
        if result["ok"] != true { return Err(bad(FAILED)); }
        return tokio::task::spawn_blocking(move || {
            let db = connection(&app.db)?;
            if action == "unbind" {
                let tx = db.unchecked_transaction()?;
                tx.execute("UPDATE mobile_terminal SET wechat=0 WHERE host=?", [&host])?;
                tx.execute("UPDATE mossterm_target SET wechat=0 WHERE host=?", [&host])?;
                tx.commit()?;
                return Ok(json_response(StatusCode::OK, json!({"ok":true})));
            }
            let update = if v["project"].as_i64().is_some_and(|id| id < 0) {
                "UPDATE mossterm_target SET persistent=?,wechat=? WHERE slot=?"
            } else {
                "UPDATE mobile_terminal SET persistent=?,wechat=? WHERE slot=?"
            };
            let tx = db.unchecked_transaction()?;
            if tx.execute(update, params![persistent,wechat,prefs.slot])? != 1 {
                return Err(bad("工作空间已变更，请重新打开设置。"));
            }
            if wechat {
                if let Some(enabled) = v["shellHook"].as_bool() {
                    tx.execute("INSERT OR REPLACE INTO shell_integration(slot,enabled) VALUES(?,?)",
                               params![prefs.slot,enabled])?;
                }
            } else {
                tx.execute("DELETE FROM shell_integration WHERE slot=?", [&prefs.slot])?;
            }
            tx.commit()?;
            Ok(json_response(StatusCode::OK, settings(&app.db, &v, false)?.public()))
        }).await.map_err(internal)?;
    }
    Ok(json_response(StatusCode::OK, result))
}
