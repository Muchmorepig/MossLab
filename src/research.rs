use super::{bad, field, json_response, project_state, storage, Connection, Problem, Result, Response, StatusCode};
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

fn latest_conversation(db: &Connection, project: i64) -> Result<i64> {
    Ok(db.query_row("SELECT id FROM project_chat_conversation WHERE project=?
        ORDER BY activity DESC,id DESC LIMIT 1", [project], |r| r.get(0))?)
}

fn conversation_id(db: &Connection, project: i64, obj: &Value, action: &str) -> Result<i64> {
    let selected = if let Some(value) = obj.get("conversation") {
        let id = value.as_i64().filter(|&id| id > 0).ok_or_else(|| bad("无效的对话编号"))?;
        db.query_row("SELECT id FROM project_chat_conversation WHERE project=? AND id=?",
            [project,id], |r| r.get(0)).optional()?
    } else if matches!(action, "chat-rename" | "chat-delete") {
        return Err(bad("请选择对话"));
    } else if action == "chat-history" && obj["latest"] == true {
        return latest_conversation(db, project);
    } else {
        // An unscoped legacy client must never clear an unrelated conversation.
        db.query_row("SELECT id FROM project_chat_conversation WHERE project=? AND legacy=1",
            [project], |r| r.get(0)).optional()?
    };
    selected.ok_or_else(|| bad("此对话已删除或不属于当前课题，请刷新对话列表。"))
}

fn conversation_list(db: &Connection, project: i64, id: i64, mut result: Value) -> Result<Value> {
    let mut stmt = db.prepare("SELECT id,title,count,updated FROM project_chat_list
        WHERE project=? ORDER BY activity DESC,id DESC")?;
    let list = stmt.query_map([project], |r| Ok(json!({
        "id":r.get::<_,i64>(0)?, "title":r.get::<_,String>(1)?,
        "count":r.get::<_,i64>(2)?, "updated":r.get::<_,String>(3)?
    })))?.collect::<rusqlite::Result<Vec<_>>>()?;
    result["conversation"] = json!(id);
    result["conversations"] = Value::Array(list);
    Ok(result)
}

fn chat_history(db: &Connection, project: i64, obj: &Value, recent: bool) -> Result<Value> {
    let last = match obj.get("before") {
        None => i64::MAX,
        Some(value) => value.as_i64().filter(|&id| id > 0).ok_or_else(|| bad("无效的对话位置"))? - 1,
    };
    // Only the local project review requests mixed recent turns. Model context
    // and pagination always come from one conversation in the current project.
    let id = if recent { None } else { Some(conversation_id(db, project, obj, "chat-history")?) };
    let mut stmt = db.prepare("SELECT t.id,t.provider,t.base_url,t.model,t.question,t.reply,s.service_id,
        COALESCE(p.items,0),m.conversation FROM project_chat_turn t
        JOIN chat_turn_conversation m ON m.turn=t.id
        LEFT JOIN chat_turn_service s ON s.turn=t.id LEFT JOIN personal_chat_turn p ON p.turn=t.id
        WHERE t.project=?1 AND t.id<=?2 AND (?3 IS NULL OR m.conversation=?3)
        ORDER BY t.id DESC LIMIT 51")?;
    let mut turns = stmt.query_map(params![project, last, id], |r| Ok(json!({
        "id":r.get::<_, i64>(0)?, "provider":r.get::<_, String>(1)?, "base_url":r.get::<_, String>(2)?,
        "model":r.get::<_, String>(3)?, "question":r.get::<_, String>(4)?, "reply":r.get::<_, String>(5)?,
        "service_id":r.get::<_,Option<i64>>(6)?, "personal":r.get::<_,i64>(7)?,
        "conversation":r.get::<_,i64>(8)?
    })))?.collect::<rusqlite::Result<Vec<_>>>()?;
    let more = turns.len() > 50;
    turns.truncate(50);
    turns.reverse();
    let mut result = json!({"turns":turns,"more":more});
    let Some(id) = id else { return Ok(result); };
    let settings = db.query_row(
        "SELECT c.provider,c.base_url,c.model,m.service_id FROM project_chat_settings c
         LEFT JOIN project_chat_model a ON a.project=c.project
         LEFT JOIN chat_model m ON m.id=a.model_id WHERE c.project=?", [project],
        |r| Ok(json!({"provider":r.get::<_, String>(0)?, "base_url":r.get::<_, String>(1)?,
                      "model":r.get::<_, String>(2)?, "service_id":r.get::<_, Option<i64>>(3)?})),
    ).optional()?;
    result["settings"] = json!(settings);
    conversation_list(db, project, id, result)
}

fn change_chat(db: &Connection, project: i64, obj: &Value, action: &str) -> Result<Value> {
    if action == "chat-create" {
        db.execute("INSERT INTO project_chat_conversation(project,activity)
            SELECT ?1,COALESCE(max(activity),0)+1 FROM project_chat_conversation WHERE project=?1", [project])?;
        return conversation_list(db, project, db.last_insert_rowid(), json!({}));
    }
    let mut id = conversation_id(db, project, obj, action)?;
    let mut result = json!({});
    match action {
        "chat-rename" => {
            let title = field(obj, "title", 80, false)?;
            if title.chars().any(|c| c.is_control() || matches!(c,'\u{2028}'|'\u{2029}')) {
                return Err(bad("对话标题应为单行文字"));
            }
            db.execute("UPDATE project_chat_conversation SET title=? WHERE project=? AND id=?",
                params![title,project,id])?;
        }
        "chat-turn" => {
            let (provider, base_url, model) = chat_settings(obj)?;
            let question = field(obj, "question", 12000, false)?;
            db.execute("INSERT INTO project_chat_turn(project,provider,base_url,model,question,reply) VALUES(?,?,?,?,?,?)",
                params![project, provider, base_url, model, question, field(obj, "reply", 100000, false)?])?;
            let turn = db.last_insert_rowid();
            if let Some(count) = obj.get("personal") {
                let count = count.as_i64().filter(|n| (0..=6).contains(n))
                    .ok_or_else(|| bad("个人记忆数量无效"))?;
                if count > 0 {
                    db.execute("INSERT INTO personal_chat_turn(turn,items) VALUES(?,?)", [turn, count])?;
                }
            }
            if let Some(service) = obj.get("service_id").filter(|s| !s.is_null()) {
                let service = service.as_i64().filter(|&id| id > 0).ok_or_else(|| bad("无效的服务编号"))?;
                db.execute("INSERT INTO chat_turn_service(turn,service_id)
                    SELECT ?,id FROM chat_service WHERE id=? AND provider=? AND base_url=?",
                    params![turn,service,provider,base_url])?;
            }
            db.execute("INSERT INTO chat_turn_conversation(turn,conversation) VALUES(?,?)", [turn,id])?;
            let words = question.split_whitespace().collect::<Vec<_>>().join(" ");
            let summary: String = words.chars().take(32).collect();
            db.execute("UPDATE project_chat_conversation SET suggested=COALESCE(suggested,?)
                WHERE project=? AND id=?", params![summary.trim_end(),project,id])?;
            result["id"] = json!(turn);
        }
        "chat-clear" | "chat-delete" => {
            db.execute("DELETE FROM project_chat_turn WHERE project=? AND id IN
                (SELECT turn FROM chat_turn_conversation WHERE conversation=?)", [project,id])?;
            if action == "chat-clear" {
                db.execute("UPDATE project_chat_conversation SET suggested=NULL WHERE project=? AND id=?", [project,id])?;
                result["cleared"] = json!(true);
            } else {
                db.execute("DELETE FROM project_chat_conversation WHERE project=? AND id=?", [project,id])?;
                db.execute("INSERT INTO project_chat_conversation(project,legacy) SELECT ?1,1
                    WHERE NOT EXISTS(SELECT 1 FROM project_chat_conversation WHERE project=?1)", [project])?;
                id = latest_conversation(db, project)?;
            }
        }
        _ => return Err(bad("未知对话操作")),
    }
    conversation_list(db, project, id, result)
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
    let tx = match path {
        "/api/research/index" | "/api/research/document" => None,
        "/api/research/chat-history" | "/api/research/chat-recent" => Some(db.unchecked_transaction()?),
        _ => Some(Transaction::new_unchecked(db, TransactionBehavior::Immediate)?),
    };
    let mut document = None;
    let mut result = match path {
        "/api/research/storage" | "/api/research/location" | "/api/research/sync"
            | "/api/research/default-location" => storage::manage(db, project, path, obj)?,
        "/api/research/project-state" => project_state::handle(db, project, obj)?,
        "/api/research/memory" => project_state::save(db, project, "memory", obj)?,
        "/api/research/brief" => project_state::save(db, project, "brief", obj)?,
        "/api/research/terminal-settings" => {
            // The status bar and figure layout are shared across projects.
            let auto = obj.get("auto_collapse").map(|v| v.as_bool().ok_or_else(|| bad("无效的终端收起设置"))).transpose()?;
            let mut saved = super::preferences::update_terminal(db, obj)?;
            if auto.is_none() && saved.is_empty() { return Err(bad("缺少终端设置")); }
            if let Some(auto) = auto {
                db.execute("INSERT INTO project_terminal_settings(project,auto_collapse) VALUES(?,?)
                            ON CONFLICT(project) DO UPDATE SET auto_collapse=excluded.auto_collapse",
                           params![project,auto])?;
                saved.insert("auto_collapse".into(), Value::Bool(auto));
            }
            Value::Object(saved)
        }
        "/api/research/chat-history" => chat_history(db, project, obj, false)?,
        "/api/research/chat-recent" => chat_history(db, project, obj, true)?,
        "/api/research/chat-settings" => {
            let (provider, base_url, model) = chat_settings(obj)?;
            db.execute("INSERT INTO project_chat_settings(project,provider,base_url,model) VALUES(?,?,?,?)
                ON CONFLICT(project) DO UPDATE SET provider=excluded.provider,base_url=excluded.base_url,model=excluded.model",
                params![project, provider, base_url, model])?;
            super::models::import_legacy(db)?;
            json!({"saved":true})
        }
        "/api/research/chat-turn" | "/api/research/chat-clear" | "/api/research/chat-create"
            | "/api/research/chat-rename" | "/api/research/chat-delete" =>
            change_chat(db, project, obj, path.trim_start_matches("/api/research/"))?,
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
        | "/api/research/chat-turn" | "/api/research/chat-clear" | "/api/research/chat-delete"
        | "/api/research/chat-rename" | "/api/research/save-hypothesis") {
        storage::export_change(db, project, path, document, &mut result)?;
    }
    if let Some(tx) = tx { tx.commit()?; }
    Ok(json_response(StatusCode::OK,result))
}
