//! Standalone SSH connections never need a project, storage folder or research state.
//! Only the launch-authorized API exposes this list. Negative IDs distinguish these
//! immutable bindings from projects on the shared terminal and file protocols.
use super::{bad, connection, directory, internal, json_response, preferences, terminal, App,
            Connection, Response, Result, StatusCode};
use rusqlite::{params, Transaction, TransactionBehavior};
use serde_json::{json, Value};

// This reserved marker can never be an OpenSSH hostname. The WebView cannot
// opt an arbitrary SSH binding into a local process by changing its payload.
const LOCAL: &str = "@local";

pub(super) fn is_local(host: &str) -> bool {
    cfg!(unix) && host == LOCAL
}

pub(super) const SCHEMA: &str = "
CREATE TABLE IF NOT EXISTS mossterm_target(
 id INTEGER PRIMARY KEY AUTOINCREMENT, host TEXT NOT NULL, root TEXT NOT NULL,
 recent INTEGER NOT NULL, auto_collapse INTEGER NOT NULL DEFAULT 0,
 slot TEXT NOT NULL UNIQUE DEFAULT (lower(hex(randomblob(16)))),
 persistent INTEGER NOT NULL DEFAULT 0, wechat INTEGER NOT NULL DEFAULT 0,
 UNIQUE(host,root)
);
CREATE TABLE IF NOT EXISTS mossterm_terminal_names(
 slot TEXT NOT NULL REFERENCES mossterm_target(slot) ON DELETE CASCADE,
 lane INTEGER NOT NULL CHECK(lane BETWEEN 0 AND 4), name TEXT NOT NULL,
 PRIMARY KEY(slot,lane)
);
";

fn targets(db: &Connection) -> Result<Vec<Value>> {
    let mut query = db.prepare("SELECT -id,host,root,auto_collapse FROM mossterm_target
                                WHERE host<>? OR ? ORDER BY recent DESC")?;
    let rows = query.query_map(params![LOCAL,cfg!(unix)], |row| {
        let host: String = row.get(1)?;
        let local = is_local(&host);
        let name = if local { "本机" } else { host.as_str() };
        Ok(json!({"id":row.get::<_,i64>(0)?, "host":host, "name":name, "local_shell":local,
                  "root":row.get::<_,String>(2)?, "has_nas":false,
                  "terminal_auto_collapse":row.get::<_,bool>(3)?}))
    })?;
    Ok(rows.collect::<rusqlite::Result<Vec<_>>>()?)
}

// Always verify the directory before the transaction. Reconnecting keeps the same slot
// and tab names; after a forget, AUTOINCREMENT makes old windows fail closed.
fn remember(db: &Connection, host: &str, root: &str, page: Value) -> Result<Value> {
    let tx = db.unchecked_transaction()?;
    tx.execute("INSERT INTO mossterm_target(host,root,recent)
                VALUES(?,?,(SELECT coalesce(max(recent),0)+1 FROM mossterm_target))
                ON CONFLICT(host,root) DO UPDATE SET recent=excluded.recent", params![host, root])?;
    let list = targets(&tx)?;
    tx.commit()?;
    Ok(json!({"targets":list,"target":list.first(),"page":page}))
}

fn run(db: &Connection, obj: &Value) -> Result<Value> {
    let action = obj["action"].as_str().ok_or_else(|| bad("缺少连接操作"))?;
    match action {
        "list" => {
            let home = if cfg!(unix) { std::env::var("HOME").unwrap_or_default() } else { String::new() };
            return Ok(json!({"targets":targets(db)?, "local_supported":cfg!(unix), "home":home}));
        }
        "local" => {
            if !is_local(LOCAL) { return Err(bad("当前系统不支持本机终端。")); }
            let root = super::field(obj, "root", 4096, false)?;
            if !root.starts_with('/') || root.contains('\0') {
                return Err(bad("请填写本机的绝对目录。"));
            }
            // Resolve macOS's /tmp and /var aliases once, before saving a binding.
            let path = std::fs::canonicalize(root).map_err(|_| bad("无法访问本机目录。"))?;
            let root = path.to_str().filter(|s| s.chars().count() <= 4096 && path.is_dir())
                .ok_or_else(|| bad("请检查本机目录和路径长度。"))?;
            let page = directory::read_page(LOCAL, root, &json!([]), 0)?;
            return remember(db, LOCAL, root, page);
        }
        "connect" => {
            let (host, root, page) = directory::verified_root(obj)?;
            return remember(db, host, root, page);
        }
        "tree" | "settings" | "forget" => (),
        _ => return Err(bad("未知的连接操作")),
    }
    let id = obj["project"].as_i64().filter(|id| *id < 0).ok_or_else(|| bad("请选择独立连接"))?;
    if action == "tree" {
        let (host, root) = terminal::binding(db, obj).map_err(bad)?;
        let page = directory::tree_page(&host, &root, obj)?;
        terminal::binding(db, obj).map_err(bad)?;
        return Ok(page);
    }
    let tx = Transaction::new_unchecked(db, TransactionBehavior::Immediate)?;
    terminal::binding(&tx, obj).map_err(bad)?;
    let result = if action == "forget" {
        // Never strand an active approval relay by discarding its local slot.
        if tx.execute("DELETE FROM mossterm_target WHERE id=-? AND wechat=0", [id])? == 0 {
            return Err(bad("请先在终端设置中停用这个连接的微信审批，再移除连接。"));
        }
        json!({"targets":targets(&tx)?})
    } else {
        let mut saved = preferences::update_terminal(&tx, obj)?;
        if let Some(value) = obj.get("auto_collapse") {
            let auto = value.as_bool().ok_or_else(|| bad("无效的终端收起设置"))?;
            tx.execute("UPDATE mossterm_target SET auto_collapse=? WHERE id=-?", params![auto,id])?;
            saved.insert("auto_collapse".into(), Value::Bool(auto));
        }
        if saved.is_empty() { return Err(bad("缺少终端设置")); }
        Value::Object(saved)
    };
    tx.commit()?;
    Ok(result)
}

pub(super) async fn handle(app: App, body: &[u8]) -> Result<Response> {
    let obj: Value = serde_json::from_slice(body).map_err(|_| bad("连接请求无效"))?;
    let _permit = app.slots.clone().try_acquire_owned().map_err(|_| bad("请稍后重试"))?;
    let _serial = if obj["action"] == "forget" {
        Some(super::mobile::SAVE.lock().await)
    } else { None };
    let result = tokio::task::spawn_blocking(move || run(&connection(&app.db)?, &obj))
        .await.map_err(internal)??;
    Ok(json_response(StatusCode::OK, result))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn database() -> Connection {
        let db = Connection::open_in_memory().unwrap();
        db.execute_batch("PRAGMA foreign_keys=ON").unwrap();
        db.execute_batch(crate::SCHEMA).unwrap();
        db.execute_batch(SCHEMA).unwrap();
        db.execute_batch(include_str!("../mosslab/research.sql")).unwrap();
        db
    }

    #[test]
    fn independent_connections_preserve_settings_and_reject_stale_windows() {
        let db = database();
        let open = |host: &str| remember(&db, host, "/data", json!({})).ok().unwrap();
        let t = open("lab")["target"].clone();
        let id = t["id"].as_i64().unwrap();
        assert!(id < 0);
        assert_eq!(db.query_row("SELECT count(*) FROM project", [], |r| r.get::<_,i64>(0)).unwrap(), 0);
        let mut request = json!({"action":"settings","project":id,"host":"lab","root":"/data",
                                 "auto_collapse":true,"figure_layout":"side"});
        let saved = run(&db, &request).ok().unwrap();
        assert_eq!(saved["figure_layout"], "side");
        assert_eq!(saved["auto_collapse"], true);
        open("other");
        let renewed = open("lab");
        assert_eq!(renewed["targets"].as_array().unwrap().len(), 2);
        assert_eq!(renewed["target"]["id"], id);
        assert_eq!(renewed["targets"][0]["terminal_auto_collapse"], true);
        request["action"] = json!("forget");
        request["root"] = json!("/wrong");
        assert!(run(&db, &request).is_err());
        request["root"] = json!("/data");
        request["project"] = json!(-id);
        assert!(run(&db, &request).is_err());
        request["project"] = json!(id);
        db.execute("UPDATE mossterm_target SET wechat=1", []).unwrap();
        assert!(run(&db, &request).is_err());
        db.execute("UPDATE mossterm_target SET wechat=0", []).unwrap();
        assert!(run(&db, &request).is_ok());
        assert_ne!(open("lab")["target"]["id"], id);
        assert!(terminal::binding(&db, &request).is_err());
    }

    #[test]
    fn local_marker_is_never_an_ssh_host_or_project() {
        let db = database();
        let mut request = json!({"action":"connect","project":1,"host":LOCAL,"root":"/data"});
        assert!(run(&db, &request).is_err());
        db.execute("INSERT INTO project VALUES(1,'P')", []).unwrap();
        db.execute("INSERT INTO project_directory VALUES(1,?,'/data')", [LOCAL]).unwrap();
        assert!(terminal::binding(&db, &request).is_err());
        assert!(directory::handle(&db, "/api/tree", &request).is_err());
        request["action"] = json!("local");
        request["root"] = json!("../relative");
        assert!(run(&db, &request).is_err());
        let data = remember(&db, LOCAL, "/data", json!({})).ok().unwrap();
        request["project"] = json!(-1);
        request["root"] = json!("/data");
        assert_eq!(terminal::binding(&db, &request).is_ok(), cfg!(unix));
        assert_eq!(data["targets"].as_array().unwrap().len(), if cfg!(unix) { 1 } else { 0 });
    }
}
