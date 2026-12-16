use super::{bad, field, json_response, Connection, Problem, Result, Response, StatusCode};
use rusqlite::{params, OptionalExtension};
use serde_json::{json, Value};

// Keep credentials out of SQLite by selecting only the public configuration fields.
fn chat_settings(obj: &Value) -> Result<(&str, &str, &str)> {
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
        "SELECT provider,base_url,model FROM project_chat_settings WHERE project=?", [project],
        |r| Ok(json!({"provider":r.get::<_, String>(0)?, "base_url":r.get::<_, String>(1)?,
                      "model":r.get::<_, String>(2)?})),
    ).optional()?;
    let mut stmt = db.prepare("SELECT id,provider,base_url,model,question,reply FROM project_chat_turn
        WHERE project=? AND id<=? ORDER BY id DESC LIMIT 51")?;
    let mut turns = stmt.query_map(params![project, last], |r| Ok(json!({
        "id":r.get::<_, i64>(0)?, "provider":r.get::<_, String>(1)?, "base_url":r.get::<_, String>(2)?,
        "model":r.get::<_, String>(3)?, "question":r.get::<_, String>(4)?, "reply":r.get::<_, String>(5)?
    })))?.collect::<rusqlite::Result<Vec<_>>>()?;
    let more = turns.len() > 50;
    turns.truncate(50);
    turns.reverse();
    Ok(json!({"settings":settings, "turns":turns, "more":more}))
}

pub(super) fn handle(db: &Connection, path: &str, obj: &Value) -> Result<Response> {
    let project = obj["project"].as_i64().ok_or_else(|| bad("请选择课题"))?;
    if !db.query_row("SELECT EXISTS(SELECT 1 FROM project WHERE id=?)", [project], |r| r.get::<_,bool>(0))? {
        return Err(bad("课题不存在"));
    }
    let result = match path {
        "/api/research/chat-history" => chat_history(db, project, obj)?,
        "/api/research/chat-settings" => {
            let (provider, base_url, model) = chat_settings(obj)?;
            db.execute("INSERT INTO project_chat_settings(project,provider,base_url,model) VALUES(?,?,?,?)
                ON CONFLICT(project) DO UPDATE SET provider=excluded.provider,base_url=excluded.base_url,model=excluded.model",
                params![project, provider, base_url, model])?;
            json!({"saved":true})
        }
        "/api/research/chat-turn" => {
            let (provider, base_url, model) = chat_settings(obj)?;
            db.execute("INSERT INTO project_chat_turn(project,provider,base_url,model,question,reply) VALUES(?,?,?,?,?,?)",
                params![project, provider, base_url, model, field(obj, "question", 12000, false)?,
                        field(obj, "reply", 100000, false)?])?;
            json!({"id":db.last_insert_rowid()})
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
            let key = field(obj,"fingerprint",128,false)?;
            let inserted = db.execute("INSERT INTO research_document(project,fingerprint,title,source,scope,body)
                                       VALUES(?,?,?,?,?,?) ON CONFLICT(project,fingerprint) DO NOTHING",
                params![project,key,field(obj,"title",1000,false)?,field(obj,"source",3000,false)?,
                        field(obj,"scope",80,false)?,field(obj,"body",1_000_000,false)?])?;
            json!({"added":inserted==1})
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
    Ok(json_response(StatusCode::OK,result))
}
