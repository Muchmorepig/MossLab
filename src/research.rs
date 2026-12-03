use super::{bad, field, json_response, Connection, Problem, Result, Response, StatusCode};
use rusqlite::{params, OptionalExtension};
use serde_json::{json, Value};

pub(super) fn handle(db: &Connection, path: &str, obj: &Value) -> Result<Response> {
    let project = obj["project"].as_i64().ok_or_else(|| bad("请选择课题"))?;
    if !db.query_row("SELECT EXISTS(SELECT 1 FROM project WHERE id=?)", [project], |r| r.get::<_,bool>(0))? {
        return Err(bad("课题不存在"));
    }
    let result = match path {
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
