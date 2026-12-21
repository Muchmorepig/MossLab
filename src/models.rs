//! Local chat model directory. SQLite holds public metadata only. Each immutable
//! account has its own credential, even when two accounts use the same URL.
use super::{bad, credentials, field, json_response, Connection, Response, Result, StatusCode};
use rusqlite::{params, OptionalExtension, Transaction, TransactionBehavior};
use serde_json::{json, Value};

const NO_MODEL: &str = "未找到该模型，请刷新设置";
const NO_SERVICE: &str = "未找到该服务连接，请刷新设置";
const BAD_KEY: &str = "请填写有效的 API 密钥";

pub(super) fn migrate(db: &Connection) -> rusqlite::Result<()> {
    let tx = Transaction::new_unchecked(db, TransactionBehavior::Immediate)?;
    import_legacy(&tx)?;
    tx.commit()
}

// Also reconcile settings written through the older single-model API. Its keys
// were project-specific and temporary, so never infer a shared account by URL.
pub(super) fn import_legacy(db: &Connection) -> rusqlite::Result<()> {
    let mut query = db.prepare(
        "SELECT c.project,c.provider,c.base_url,c.model,p.name
         FROM project_chat_settings c JOIN project p ON p.id=c.project
         LEFT JOIN project_chat_model a ON a.project=c.project
         LEFT JOIN chat_model m ON m.id=a.model_id
         LEFT JOIN chat_service s ON s.id=m.service_id
         WHERE m.id IS NULL OR c.provider<>s.provider OR c.base_url<>s.base_url OR c.model<>m.model",
    )?;
    let rows = query
        .query_map([], |r| {
            Ok((
                r.get::<_, i64>(0)?,
                r.get::<_, String>(1)?,
                r.get::<_, String>(2)?,
                r.get::<_, String>(3)?,
                r.get::<_, String>(4)?,
            ))
        })?
        .collect::<rusqlite::Result<Vec<_>>>()?;
    for (project, provider, url, model, name) in rows {
        let service = db.query_row(
            "INSERT INTO chat_service(name,provider,base_url) VALUES(?,?,?) RETURNING id",
            params![format!("{} · {name}", host(&url)), provider, url],
            |r| r.get::<_, i64>(0),
        )?;
        let id = db.query_row(
            "INSERT INTO chat_model(service_id,model,label) VALUES(?1,?2,?2) RETURNING id",
            params![service, model],
            |r| r.get::<_, i64>(0),
        )?;
        db.execute("INSERT OR REPLACE INTO project_chat_model(project,model_id) VALUES(?,?)", [project, id])?;
        db.execute(
            "INSERT OR IGNORE INTO chat_turn_service(turn,service_id)
            SELECT id,? FROM project_chat_turn WHERE project=? AND provider=? AND base_url=?",
            params![service, project, provider, url],
        )?;
    }
    Ok(())
}

fn host(url: &str) -> String {
    url::Url::parse(url).ok().and_then(|u| u.host_str().map(str::to_owned)).unwrap_or_default()
}

fn choose(db: &Connection, project: i64, id: i64) -> Result<()> {
    // Mirror public fields for older readers. Both writes share one transaction.
    if db.execute(
        "INSERT INTO project_chat_settings(project,provider,base_url,model)
         SELECT ?,s.provider,s.base_url,m.model FROM chat_model m
         JOIN chat_service s ON s.id=m.service_id WHERE m.id=?
         ON CONFLICT(project) DO UPDATE SET provider=excluded.provider,
         base_url=excluded.base_url,model=excluded.model",
        [project, id],
    )? == 0
    {
        return Err(bad(NO_MODEL));
    }
    db.execute("INSERT OR REPLACE INTO project_chat_model(project,model_id) VALUES(?,?)", [project, id])?;
    Ok(())
}

fn default_model(db: &Connection) -> rusqlite::Result<Option<i64>> {
    db.query_row("SELECT model_id FROM chat_default WHERE id=1", [], |r| r.get(0)).optional()
}

pub(super) fn init_project(db: &Connection, project: i64) -> Result<()> {
    if let Some(id) = default_model(db)? {
        choose(db, project, id)?;
    }
    Ok(())
}

fn snapshot(db: &Connection, project: Option<i64>, change: Option<&KeyChange<'_>>) -> Result<Value> {
    let selected = db
        .query_row("SELECT model_id FROM project_chat_model WHERE project=?", [project], |r| {
            r.get::<_, i64>(0)
        })
        .optional()?;
    let mut query =
        db.prepare("SELECT id,name,provider,base_url,credential_id,needs_key FROM chat_service ORDER BY id")?;
    let mut rows = query.query([])?;
    let mut services = Vec::new();
    while let Some(row) = rows.next()? {
        let target = row.get::<_, Option<String>>(4)?;
        // One unavailable connection must not hide unrelated models or local
        // chat history. A newly written credential, however, must be readable.
        let (has_key, key_error) = match target {
            Some(id) => {
                let expected = change.filter(|c| c.target == id).and_then(|c| c.after);
                let result = credentials::read(&id).map(|key| key.map(zeroize::Zeroizing::new));
                match (result, expected) {
                    (Err(err), None) => (false, Some(err.1)),
                    (Err(err), Some(_)) => return Err(err),
                    (Ok(key), Some(expected)) if key.as_ref().map(|k| k.as_str()) != Some(expected) => {
                        return Err(bad("未能验证已保存的 API 密钥，请重试"));
                    }
                    (Ok(key), _) => (key.is_some(), None),
                }
            }
            None => (false, None),
        };
        services.push(json!({"id":row.get::<_,i64>(0)?, "name":row.get::<_,String>(1)?,
            "provider":row.get::<_,String>(2)?, "base_url":row.get::<_,String>(3)?,
            "has_key":has_key, "key_error":key_error, "needs_key":row.get::<_,bool>(5)?}));
    }
    let mut query = db.prepare("SELECT id,service_id,model,label FROM chat_model ORDER BY id")?;
    let models = query
        .query_map([], |r| {
            Ok(json!({
                "id":r.get::<_,i64>(0)?, "service_id":r.get::<_,i64>(1)?,
                "model":r.get::<_,String>(2)?, "label":r.get::<_,String>(3)?
            }))
        })?
        .collect::<rusqlite::Result<Vec<_>>>()?;
    Ok(json!({"services":services,"models":models,"selected":selected,
        "default_id":default_model(db)?,"persistent":credentials::AVAILABLE}))
}

fn number(value: &Value) -> Result<i64> {
    value.as_i64().filter(|&id| id > 0).ok_or_else(|| bad("请选择有效的编号"))
}

fn flag(obj: &Value, name: &str) -> Result<bool> {
    obj.get(name).map(|v| v.as_bool().ok_or_else(|| bad("无效的设置选项"))).unwrap_or(Ok(false))
}

fn optional_text<'a>(obj: &'a Value, key: &str, len: usize, fallback: &'a str) -> Result<&'a str> {
    let text = field(obj, key, len, true)?;
    if text.chars().any(char::is_control) {
        return Err(bad("名称含有无效字符"));
    }
    Ok(if text.is_empty() { fallback } else { text })
}

// This lookup must match the exact request destination before a saved secret
// can be used. No credential is ever inferred from the address alone.
pub(super) fn resolve(db: &Connection, obj: &Value) -> Result<Option<String>> {
    let Some(id) = obj.get("service_id") else { return Ok(None) };
    let (target, needed) = db
        .query_row(
            "SELECT credential_id,needs_key FROM chat_service WHERE id=? AND provider=? AND base_url=?",
            params![number(id)?, field(obj, "provider", 16, false)?, field(obj, "base_url", 2000, false)?],
            |r| Ok((r.get::<_, Option<String>>(0)?, r.get::<_, bool>(1)?)),
        )
        .optional()?
        .ok_or_else(|| bad("服务地址或接口类型已变更，请重新选择连接"))?;
    if !field(obj, "api_key", 4096, true)?.is_empty() {
        if credentials::AVAILABLE {
            return Err(bad("请在设置中更换此连接的密钥"));
        }
        return Ok(None); // session-only key supplied by the non-Windows frontend
    }
    if let Some(target) = target {
        if let Some(key) = credentials::read(&target)? {
            return Ok(Some(key));
        }
    }
    if needed {
        return Err(bad("请在模型与密钥设置中补充 API 密钥"));
    }
    Ok(None)
}

// A mutation changes at most one credential. Retain the old value in memory
// only until the database commits, so an error can undo the external change.
struct KeyChange<'a> {
    target: String,
    after: Option<&'a str>,
}

fn set_key<'a>(db: &Connection, service: i64, key: &'a str, forget: bool) -> Result<Option<KeyChange<'a>>> {
    let target = db
        .query_row("SELECT credential_id FROM chat_service WHERE id=?", [service], |r| {
            r.get::<_, Option<String>>(0)
        })
        .optional()?
        .ok_or_else(|| bad(NO_SERVICE))?;
    if forget {
        db.execute("UPDATE chat_service SET credential_id=NULL WHERE id=?", [service])?;
        return Ok(target.map(|target| KeyChange { target, after: None }));
    }
    if !credentials::AVAILABLE && key.is_empty() {
        db.execute("UPDATE chat_service SET needs_key=1 WHERE id=?", [service])?;
        return Ok(None);
    }
    if key.is_empty() || !key.bytes().all(|b| b.is_ascii_graphic()) {
        return Err(bad(BAD_KEY));
    }
    let target = match target {
        Some(target) => target,
        None => {
            let mut bytes = [0u8; 16];
            getrandom::fill(&mut bytes).map_err(|_| bad("无法生成凭据编号"))?;
            format!("{:032x}", u128::from_be_bytes(bytes))
        }
    };
    db.execute("UPDATE chat_service SET credential_id=?,needs_key=1 WHERE id=?", params![target, service])?;
    Ok(Some(KeyChange { target, after: Some(key) }))
}

fn save<'a>(db: &Connection, obj: &'a Value) -> Result<(i64, Option<KeyChange<'a>>)> {
    let model = field(obj, "model", 256, false)?;
    if model.chars().any(char::is_control) {
        return Err(bad("无效的模型名称"));
    }
    let label = optional_text(obj, "label", 256, model)?;
    let key = field(obj, "api_key", 4096, true)?;
    let id = obj.get("id").map(number).transpose()?;
    let existing = match id {
        Some(id) => Some(
            db.query_row("SELECT service_id FROM chat_model WHERE id=?", [id], |r| r.get::<_, i64>(0))
                .optional()?
                .ok_or_else(|| bad(NO_MODEL))?,
        ),
        None => None,
    };
    let mut change = None;
    let service = match obj.get("service_id").map(number).transpose()?.or(existing) {
        Some(service) => {
            if existing.is_some_and(|previous| previous != service) {
                return Err(bad("请在新连接下添加模型"));
            }
            if !key.is_empty() {
                return Err(bad("请单独更换服务密钥"));
            }
            let (provider, url) = db
                .query_row("SELECT provider,base_url FROM chat_service WHERE id=?", [service], |r| {
                    Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?))
                })
                .optional()?
                .ok_or_else(|| bad(NO_SERVICE))?;
            if obj.get("provider").is_some_and(|p| p != &provider)
                || obj.get("base_url").is_some_and(|u| u != &url)
            {
                return Err(bad("更改服务地址或接口类型需要新建连接"));
            }
            service
        }
        None => {
            let (provider, url, _) = super::research::chat_settings(obj)?;
            let default_name = host(url);
            let name = optional_text(obj, "name", 120, &default_name)?;
            let service = db.query_row(
                "INSERT INTO chat_service(name,provider,base_url,needs_key) VALUES(?,?,?,?) RETURNING id",
                params![name, provider, url, flag(obj, "needs_key")?],
                |r| r.get::<_, i64>(0),
            )?;
            if !key.is_empty() {
                change = set_key(db, service, key, false)?;
            }
            service
        }
    };
    if db.query_row(
        "SELECT EXISTS(SELECT 1 FROM chat_model WHERE service_id=? AND model=? AND id IS NOT ?)",
        params![service, model, id],
        |r| r.get::<_, bool>(0),
    )? {
        return Err(bad("此连接中已添加该模型，请直接选择"));
    }
    let id = match id {
        Some(id) => {
            db.execute("UPDATE chat_model SET model=?,label=? WHERE id=?", params![model, label, id])?;
            db.execute(
                "UPDATE project_chat_settings SET model=? WHERE project IN
                (SELECT project FROM project_chat_model WHERE model_id=?)",
                params![model, id],
            )?;
            id
        }
        None => db.query_row(
            "INSERT INTO chat_model(service_id,model,label) VALUES(?,?,?) RETURNING id",
            params![service, model, label],
            |r| r.get::<_, i64>(0),
        )?,
    };
    Ok((id, change))
}

fn delete(db: &Connection, id: i64) -> Result<Option<KeyChange<'static>>> {
    db.execute(
        "DELETE FROM project_chat_settings WHERE project IN
        (SELECT project FROM project_chat_model WHERE model_id=?)",
        [id],
    )?;
    let service = db
        .query_row("DELETE FROM chat_model WHERE id=? RETURNING service_id", [id], |r| r.get::<_, i64>(0))
        .optional()?
        .ok_or_else(|| bad(NO_MODEL))?;
    let target = db.query_row(
        "DELETE FROM chat_service WHERE id=?1 AND NOT EXISTS(SELECT 1 FROM chat_model WHERE service_id=?1)
         RETURNING credential_id",[service],|r|r.get::<_,Option<String>>(0)).optional()?.flatten();
    Ok(target.map(|target| KeyChange { target, after: None }))
}

fn store_secret(target: &str, value: Option<&str>) -> Result<()> {
    match value {
        Some(key) => credentials::write(target, key),
        None => credentials::remove(target),
    }
}

fn apply(db: &Connection, obj: &Value) -> Result<Value> {
    let action = field(obj, "action", 16, false)?;
    let project = obj.get("project").filter(|v| !v.is_null()).map(number).transpose()?;
    let require_project = || project.ok_or_else(|| bad("请选择课题"));
    let mode = if action == "list" { TransactionBehavior::Deferred } else { TransactionBehavior::Immediate };
    let tx = Transaction::new_unchecked(db, mode)?;
    if let Some(id) = project {
        if !db.query_row("SELECT EXISTS(SELECT 1 FROM project WHERE id=?)", [id], |r| r.get::<_, bool>(0))? {
            return Err(bad("课题不存在"));
        }
    }
    let mut saved = None;
    let mut change = None;
    match action {
        "list" => {}
        "save" => {
            let (id, secret) = save(db, obj)?;
            if flag(obj, "use")? {
                choose(db, require_project()?, id)?;
            }
            saved = Some(id);
            change = secret;
        }
        "select" => choose(db, require_project()?, number(&obj["id"])?)?,
        "default" => {
            let id = obj.get("id").ok_or_else(|| bad(NO_MODEL))?;
            if id.is_null() {
                db.execute("DELETE FROM chat_default", [])?;
            } else if db.execute(
                "INSERT OR REPLACE INTO chat_default(id,model_id) SELECT 1,id FROM chat_model WHERE id=?",
                [number(id)?],
            )? == 0
            {
                return Err(bad(NO_MODEL));
            }
        }
        "delete" => change = delete(db, number(&obj["id"])?)?,
        "key" | "forget" => {
            change = set_key(
                db,
                number(&obj["service_id"])?,
                field(obj, "api_key", 4096, true)?,
                action == "forget",
            )?
        }
        _ => return Err(bad("未知的模型设置操作")),
    }
    let finish = || {
        let mut state = snapshot(db, project, change.as_ref())?;
        if let Some(id) = saved {
            state["saved_id"] = json!(id);
        }
        tx.commit()?;
        Ok(state)
    };
    let Some(change) = change.as_ref() else { return finish() };
    let before = match credentials::read(&change.target) {
        // An externally corrupted blob has no usable value to restore. Still
        // allow the user to repair it. Never overwrite on a vault access error.
        Err(err) if err.0 == StatusCode::BAD_REQUEST => None,
        result => result?.map(zeroize::Zeroizing::new),
    };
    store_secret(&change.target, change.after)?;
    let result = finish();
    if result.is_err() {
        store_secret(&change.target, before.as_ref().map(|v| v.as_str()))?;
    }
    result
}

pub(super) fn handle(db: &Connection, obj: &Value) -> Result<Response> {
    Ok(json_response(StatusCode::OK, apply(db, obj)?))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn fixture() -> Connection {
        let db = Connection::open_in_memory().unwrap();
        db.execute_batch("PRAGMA foreign_keys=ON;").unwrap();
        db.execute_batch(crate::SCHEMA).unwrap();
        db.execute_batch(include_str!("../mosslab/research.sql")).unwrap();
        db.execute_batch(
            "INSERT INTO project(name) VALUES('A'),('B');
            INSERT INTO project_chat_settings SELECT id,'openai','https://example.test','v1' FROM project;
            INSERT INTO project_chat_turn(project,provider,base_url,model,question,reply)
            SELECT project,provider,base_url,model,'q','a' FROM project_chat_settings;",
        )
        .unwrap();
        migrate(&db).unwrap();
        db
    }

    fn settings(db: &Connection, args: Value) -> Value {
        apply(db, &args).unwrap_or_else(|error| panic!("{}", error.1))
    }

    #[test]
    fn old_accounts_stay_independent_after_upgrade_edit_and_delete() {
        let db = fixture();
        migrate(&db).unwrap();
        let first = settings(&db, json!({"action":"list","project":1}));
        let second = settings(&db, json!({"action":"list","project":2}));
        assert_ne!(first["selected"], second["selected"]);
        assert_eq!(first["services"].as_array().unwrap().len(), 2);
        let service: i64 =
            db.query_row("SELECT service_id FROM chat_turn_service WHERE turn=1", [], |r| r.get(0)).unwrap();
        settings(&db, json!({"action":"save","id":first["selected"],"model":"v2","label":"Renamed"}));
        migrate(&db).unwrap();
        let selection: String = db
            .query_row("SELECT model FROM project_chat_settings WHERE project=1", [], |r| r.get(0))
            .unwrap();
        assert_eq!(selection, "v2");
        settings(&db, json!({"action":"delete","id":first["selected"]}));
        migrate(&db).unwrap();
        let after = settings(&db, json!({"action":"list","project":1}));
        assert!(after["selected"].is_null());
        assert_eq!(after["services"].as_array().unwrap().len(), 1);
        let new = settings(
            &db,
            json!({"action":"save","provider":"openai","base_url":"https://example.test","model":"v1"}),
        );
        assert!(new["models"].as_array().unwrap().iter().all(|m| m["service_id"] != service));
        assert_eq!(
            db.query_row("SELECT service_id FROM chat_turn_service WHERE turn=1", [], |r| r.get::<_, i64>(0))
                .unwrap(),
            service
        );
    }

    #[test]
    fn service_identity_is_immutable_and_failed_operations_roll_back() {
        let db = fixture();
        let state = settings(&db, json!({"action":"list"}));
        let first = &state["models"][0];
        let service = &first["service_id"];
        for action in [
            json!({"action":"save","id":first["id"],"model":"x","service_id":state["models"][1]["service_id"]}),
            json!({"action":"save","model":"x","service_id":service,"base_url":"https://other.test"}),
            json!({"action":"save","model":"v1","service_id":service}),
            json!({"action":"save","model":"new","provider":"openai","base_url":"https://other.test","use":true}),
            json!({"action":"key","service_id":service,"api_key":"contains spaces"}),
        ] {
            assert!(apply(&db, &action).is_err());
            assert_eq!(settings(&db, json!({"action":"list"})), state);
        }
        assert!(resolve(
            &db,
            &json!({"service_id":service,"provider":"openai","base_url":"https://other.test"})
        )
        .is_err());
    }
}
