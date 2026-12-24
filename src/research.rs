use super::{bad, field, json_response, storage, Connection, Problem, Result, Response, StatusCode};
use base64::{engine::general_purpose::STANDARD, Engine};
use rusqlite::{params, OptionalExtension, Transaction, TransactionBehavior};
use serde_json::{json, Value};

// Keep credentials out of SQLite by selecting only the public configuration fields.
pub(super) fn chat_settings(obj: &Value) -> Result<(&str, &str, &str)> {
    let provider = field(obj, "provider", 16, false)?;
    if !matches!(provider, "ollama" | "openai") {
        return Err(bad("不支持的模型服务"));
    }
    let base_url = field(obj, "base_url", 2000, false)?;
    super::chat::validate_url(base_url)?;
    let model = field(obj, "model", 256, false)?;
    if model.chars().any(char::is_control) {
        return Err(bad("无效的模型名称"));
    }
    Ok((provider, base_url, model))
}

fn chat_history(db: &Connection, project: i64, obj: &Value) -> Result<Value> {
    let last = match obj.get("before") {
        None => i64::MAX,
        Some(value) => value.as_i64().filter(|&id| id > 0).ok_or_else(|| bad("无效的对话位置"))? - 1,
    };
    let settings = db.query_row(
        "SELECT c.provider,c.base_url,c.model,m.service_id FROM project_chat_settings c
         LEFT JOIN project_chat_model a ON a.project=c.project
         LEFT JOIN chat_model m ON m.id=a.model_id WHERE c.project=?", [project],
        |r| Ok(json!({"provider":r.get::<_, String>(0)?, "base_url":r.get::<_, String>(1)?,
                      "model":r.get::<_, String>(2)?, "service_id":r.get::<_, Option<i64>>(3)?})),
    ).optional()?;
    let mut stmt = db.prepare("SELECT t.id,t.provider,t.base_url,t.model,t.question,t.reply,s.service_id
        FROM project_chat_turn t LEFT JOIN chat_turn_service s ON s.turn=t.id
        WHERE t.project=? AND t.id<=? ORDER BY t.id DESC LIMIT 51")?;
    let mut turns = stmt.query_map(params![project, last], |r| Ok(json!({
        "id":r.get::<_, i64>(0)?, "provider":r.get::<_, String>(1)?, "base_url":r.get::<_, String>(2)?,
        "model":r.get::<_, String>(3)?, "question":r.get::<_, String>(4)?, "reply":r.get::<_, String>(5)?,
        "service_id":r.get::<_,Option<i64>>(6)?
    })))?.collect::<rusqlite::Result<Vec<_>>>()?;
    let more = turns.len() > 50;
    turns.truncate(50);
    turns.reverse();
    Ok(json!({"settings":settings, "turns":turns, "more":more}))
}

fn import_document(db: &Connection, project: i64, obj: &Value) -> Result<(i64, bool)> {
    const LIMIT: usize = 40 * 1024 * 1024;
    let key = field(obj, "fingerprint", 128, false)?;
    let title = field(obj, "title", 1000, false)?;
    let source = field(obj, "source", 3000, false)?;
    let scope = field(obj, "scope", 80, false)?;
    let body = field(obj, "body", 1_000_000, false)?;
    let (ext, original) = if let Some(encoded) = obj.get("original") {
        let ext = field(obj, "extension", 5, false)?;
        if !matches!(ext, "pdf" | "docx" | "md" | "txt") {
            return Err(bad("原件仅支持 PDF、DOCX、Markdown 和 TXT"));
        }
        let encoded = encoded.as_str().filter(|s| !s.is_empty() && s.len() <= LIMIT.div_ceil(3)*4)
            .ok_or_else(|| bad("文献原件为空或超过 40 MiB"))?;
        let bytes = STANDARD.decode(encoded).map_err(|_| bad("文献原件编码无效"))?;
        if bytes.len() > LIMIT { return Err(bad("文献原件超过 40 MiB")); }
        (Some(ext), Some(bytes))
    } else {
        (None, None)
    };
    let kind = match field(obj, "kind", 16, true)? {
        "" if original.is_some() || source.starts_with("本地") || scope.contains("本地")
            || matches!(scope, "PDF 可提取文本" | "Word 正文") => "local",
        "" => "online",
        k @ ("local" | "online" | "expanded") => k,
        _ => return Err(bad("文献来源类型无效")),
    };
    let inserted = db.execute("INSERT INTO research_document(project,fingerprint,title,source,scope,body)
        VALUES(?,?,?,?,?,?) ON CONFLICT(project,fingerprint) DO NOTHING",
        params![project,key,title,source,scope,body])?;
    let id = db.query_row("SELECT id FROM research_document WHERE project=? AND fingerprint=?",
        params![project,key], |r| r.get::<_,i64>(0))?;
    // A repeat import can supply a missing pre-upgrade original, never replace one.
    db.execute("INSERT INTO document_archive(document,kind,extension,original) VALUES(?,?,?,?)
        ON CONFLICT(document) DO UPDATE SET extension=excluded.extension,original=excluded.original
        WHERE document_archive.original IS NULL AND excluded.original IS NOT NULL",
        params![id,kind,ext,original])?;
    Ok((id, inserted == 1))
}

pub(super) fn handle(db: &Connection, path: &str, obj: &Value) -> Result<Response> {
    let project = obj["project"].as_i64().ok_or_else(|| bad("请选择课题"))?;
    if !db.query_row("SELECT EXISTS(SELECT 1 FROM project WHERE id=?)", [project], |r| r.get::<_,bool>(0))? {
        return Err(bad("课题不存在"));
    }
    // Serialize each change with its on-disk snapshot, including across app windows.
    let write = !matches!(path,"/api/research/index"|"/api/research/chat-history"|"/api/research/document");
    let tx = write.then(|| Transaction::new_unchecked(db, TransactionBehavior::Immediate)).transpose()?;
    let mut document = None;
    let mut result = match path {
        "/api/research/storage" | "/api/research/location" | "/api/research/sync"
            | "/api/research/default-location" => storage::manage(db, project, path, obj)?,
        "/api/research/memory" => {
            let revision = obj["revision"].as_i64().filter(|&n| (0..i64::MAX).contains(&n))
                .ok_or_else(|| bad("缺少记忆版本"))?;
            if obj.get("memory").is_none() { return Err(bad("缺少课题记忆")); }
            let memory = field(obj, "memory", 24000, true)?;
            let changed = if revision == 0 {
                db.execute("INSERT OR IGNORE INTO project_memory VALUES(?,?,1)",params![project,memory])?
            } else {
                db.execute("UPDATE project_memory SET memory=?, revision=revision+1 WHERE project=? AND revision=?",
                    params![memory,project,revision])?
            };
            if changed == 0 {
                return Err(Problem(StatusCode::CONFLICT,"记忆已在其他窗口更新，请复制草稿并重新打开课题"));
            }
            json!({"revision":revision+1})
        }
        "/api/research/terminal-settings" => {
            // The status bar and figure layout are shared across projects.
            let auto = obj.get("auto_collapse").map(|v| v.as_bool().ok_or_else(|| bad("无效的终端收起设置"))).transpose()?;
            let bar = obj.get("status_bar").map(|v| v.as_bool().ok_or_else(|| bad("无效的终端状态栏设置"))).transpose()?;
            let layout = obj.get("figure_layout").map(|v| {
                v.as_str().filter(|s| matches!(*s, "top" | "side" | "window"))
                    .ok_or_else(|| bad("无效的图表预览布局"))
            }).transpose()?;
            if auto.is_none() && bar.is_none() && layout.is_none() { return Err(bad("缺少终端设置")); }
            let mut saved = json!({});
            if let Some(auto) = auto {
                db.execute("INSERT INTO project_terminal_settings(project,auto_collapse) VALUES(?,?)
                            ON CONFLICT(project) DO UPDATE SET auto_collapse=excluded.auto_collapse",
                           params![project,auto])?;
                saved["auto_collapse"] = Value::Bool(auto);
            }
            if let Some(bar) = bar {
                db.execute("INSERT INTO terminal_settings(id,status_bar) VALUES(1,?)
                            ON CONFLICT(id) DO UPDATE SET status_bar=excluded.status_bar", [bar])?;
                saved["status_bar"] = Value::Bool(bar);
            }
            if let Some(layout) = layout {
                db.execute("INSERT INTO terminal_figure_settings(id,figure_layout) VALUES(1,?)
                            ON CONFLICT(id) DO UPDATE SET figure_layout=excluded.figure_layout", [layout])?;
                saved["figure_layout"] = Value::String(layout.to_owned());
            }
            saved
        }
        "/api/research/chat-history" => chat_history(db, project, obj)?,
        "/api/research/chat-settings" => {
            let (provider, base_url, model) = chat_settings(obj)?;
            db.execute("INSERT INTO project_chat_settings(project,provider,base_url,model) VALUES(?,?,?,?)
                ON CONFLICT(project) DO UPDATE SET provider=excluded.provider,base_url=excluded.base_url,model=excluded.model",
                params![project, provider, base_url, model])?;
            super::models::import_legacy(db)?;
            json!({"saved":true})
        }
        "/api/research/chat-turn" => {
            let (provider, base_url, model) = chat_settings(obj)?;
            db.execute("INSERT INTO project_chat_turn(project,provider,base_url,model,question,reply) VALUES(?,?,?,?,?,?)",
                params![project, provider, base_url, model, field(obj, "question", 12000, false)?,
                        field(obj, "reply", 100000, false)?])?;
            let turn = db.last_insert_rowid();
            if let Some(service) = obj.get("service_id").filter(|s| !s.is_null()) {
                let service = service.as_i64().ok_or_else(|| bad("无效的服务编号"))?;
                db.execute("INSERT INTO chat_turn_service(turn,service_id)
                    SELECT ?,id FROM chat_service WHERE id=? AND provider=? AND base_url=?",
                    params![turn,service,provider,base_url])?;
            }
            json!({"id":turn})
        }
        "/api/research/chat-clear" => {
            db.execute("DELETE FROM project_chat_turn WHERE project=?", [project])?;
            json!({"cleared":true})
        }
        "/api/research/brief" => {
            let rev = obj["revision"].as_i64().ok_or_else(|| bad("缺少课题版本"))?;
            let direction = field(obj,"direction",12000,true)?;
            let plan = field(obj,"plan",30000,true)?;
            let datasets = field(obj,"datasets",30000,true)?;
            let changed = if rev == 0 {
                db.execute("INSERT OR IGNORE INTO project_brief VALUES(?,?,?,?,1)", params![project,direction,plan,datasets])?
            } else {
                db.execute("UPDATE project_brief SET direction=?,plan=?,datasets=?,revision=revision+1 WHERE project=? AND revision=?",
                           params![direction,plan,datasets,project,rev])?
            };
            if changed == 0 { return Err(Problem(StatusCode::CONFLICT,"课题已在其他窗口更新，请保留当前草稿并重新打开课题")); }
            json!({"revision":rev+1})
        }
        "/api/research/import" => {
            let (id, added) = import_document(db, project, obj)?;
            document = Some(id);
            json!({"added":added})
        }
        "/api/research/document" => {
            let id = obj["id"].as_i64().ok_or_else(|| bad("缺少文献编号"))?;
            db.query_row("SELECT title,source,scope,body FROM research_document WHERE project=? AND id=?", [project,id],
                |r| Ok(json!({"id":id,"title":r.get::<_,String>(0)?,"source":r.get::<_,String>(1)?,
                              "scope":r.get::<_,String>(2)?,"body":r.get::<_,String>(3)?})))
                .optional()?.ok_or_else(|| bad("此课题中没有该文献"))?
        }
        "/api/research/save-hypothesis" => {
            let content = field(obj,"content",24000,false)?;
            db.execute("INSERT OR IGNORE INTO project_hypothesis(project,content) VALUES(?,?)", params![project,content])?;
            json!({"saved":true})
        }
        "/api/research/index" => {
            let query = field(obj,"query",300,true)?;
            let brief = db.query_row("SELECT direction,plan,datasets,revision FROM project_brief WHERE project=?", [project],
                |r| Ok(json!({"direction":r.get::<_,String>(0)?,"plan":r.get::<_,String>(1)?,
                              "datasets":r.get::<_,String>(2)?,"revision":r.get::<_,i64>(3)?}))).optional()?;
            let mut docs = db.prepare("SELECT id,title,source,scope FROM research_document WHERE project=?
                AND (?2='' OR instr(lower(title),lower(?2)) OR instr(lower(source),lower(?2)) OR instr(lower(body),lower(?2))) ORDER BY id DESC")?;
            let docs = docs.query_map(params![project,query], |r| Ok(json!({"id":r.get::<_,i64>(0)?,"title":r.get::<_,String>(1)?,
                     "source":r.get::<_,String>(2)?,"scope":r.get::<_,String>(3)?})))?.collect::<rusqlite::Result<Vec<_>>>()?;
            let mut ideas = db.prepare("SELECT content FROM project_hypothesis WHERE project=? ORDER BY id DESC")?;
            let ideas = ideas.query_map([project], |r| r.get::<_,String>(0))?.collect::<rusqlite::Result<Vec<_>>>()?;
            json!({"brief":brief,"documents":docs,"hypotheses":ideas})
        }
        _ => return Err(Problem(StatusCode::NOT_FOUND,"未找到")),
    };
    if matches!(path, "/api/research/memory" | "/api/research/brief" | "/api/research/import"
        | "/api/research/chat-turn" | "/api/research/chat-clear" | "/api/research/save-hypothesis") {
        storage::export_change(db, project, path, document, &mut result)?;
    }
    if let Some(tx) = tx { tx.commit()?; }
    Ok(json_response(StatusCode::OK,result))
}
