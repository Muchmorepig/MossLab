//! Version hypotheses independently of approved project memory or model context.
//! The compatibility server uses the same schema, field limits and retry rules.
use super::{bad, field, internal, json_response, Connection, Problem, Response, Result, StatusCode};
use rusqlite::{params, OptionalExtension, Transaction, TransactionBehavior};
use serde_json::{json, Value};

const CONFLICT: &str = "假设已在其他窗口更新，请保留草稿并核对最新版本。";
const TOKEN_CONFLICT: &str = "保存编号已用于另一项修改，请核对历史记录。";
const FIELDS: [&str; 9] = ["question", "prediction", "scope", "rationale", "alternative",
    "counter", "test", "reason", "author"];

fn number(value: &Value, minimum: i64) -> Result<i64> {
    value.as_i64().filter(|&n| n >= minimum && n < (1_i64 << 53))
        .ok_or_else(|| bad("无效的版本或记录编号。"))
}

fn content(obj: &Value, revision: bool) -> Result<Value> {
    // Persist only known hypothesis fields, never the raw request.
    let mut data = json!({});
    for key in FIELDS {
        let limit = match key { "question" => 500, "author" => 120, _ => 4000 };
        let text = field(obj, key, limit, true)?;
        if text.contains('\0') { return Err(bad("假设字段类型错误、过长或含空字符。")); }
        if matches!(key, "question" | "author") && text.chars().any(char::is_control) {
            return Err(bad("问题和记录人应为单行文字。"));
        }
        data[key] = json!(text);
    }
    if data["question"] == "" || data["prediction"] == "" || (revision && data["reason"] == "") {
        return Err(bad("请填写研究问题和预测，修订时还需填写修订理由。"));
    }
    Ok(data)
}

fn import_notes(db: &Connection, project: i64) -> Result<()> {
    // Existing notebooks can append new entries after the first upgrade.
    let mut stmt = db.prepare("SELECT id,content FROM untracked_hypothesis WHERE project=? ORDER BY id")?;
    let notes = stmt.query_map([project], |r| Ok((r.get::<_,i64>(0)?, r.get::<_,String>(1)?)))?
        .collect::<rusqlite::Result<Vec<_>>>()?;
    for (legacy, raw) in notes {
        let Ok(note) = serde_json::from_str::<Value>(&raw) else { continue };
        if !note["question"].as_str().is_some_and(|q| !q.trim().is_empty()) { continue; }
        let mut data = json!({});
        for key in FIELDS {
            data[key] = json!(note[key].as_str().unwrap_or(""));
        }
        // The old 'reason' meant supporting rationale, not a revision note.
        if data["rationale"] == "" { data["rationale"] = data["reason"].clone(); }
        data["reason"] = json!("");
        data["author"] = json!("");
        db.execute("INSERT INTO hypothesis_record(project,legacy_id) VALUES(?,?)", [project, legacy])?;
        db.execute("INSERT INTO hypothesis_version(project,hypothesis,version,content,created)
                    VALUES(?,?,1,?,NULL)", params![project, db.last_insert_rowid(), data.to_string()])?;
    }
    Ok(())
}

fn new_record(db: &Connection, project: i64, parent: Option<i64>, qid: Option<i64>) -> Result<i64> {
    let (root, question) = if let Some(id) = parent {
        let (root, q) = db.query_row("SELECT COALESCE(root_id,id),question_id FROM hypothesis_record
            WHERE project=? AND id=?", [project,id], |r| Ok((r.get::<_,i64>(0)?, r.get::<_,Option<i64>>(1)?)))
            .optional()?.ok_or_else(|| bad("本课题中没有该假设。"))?;
        (Some(root), q)
    } else if let Some(id) = qid {
        if !db.query_row("SELECT EXISTS(SELECT 1 FROM result_question WHERE project=? AND id=?)",
                         [project,id], |r| r.get::<_,bool>(0))? {
            return Err(bad("本课题中没有该研究问题。"));
        }
        let root = db.query_row("SELECT COALESCE(root_id,id) FROM hypothesis_record
            WHERE project=? AND question_id=? ORDER BY id LIMIT 1", [project,id], |r| r.get::<_,i64>(0)).optional()?;
        (root, qid)
    } else {
        (None, None)
    };
    db.execute("INSERT INTO hypothesis_record(project,root_id,parent,question_id) VALUES(?,?,?,?)",
               params![project,root,parent,question])?;
    Ok(db.last_insert_rowid())
}

fn save(db: &Connection, project: i64, obj: &Value) -> Result<i64> {
    let optional = |key: &str| obj.get(key).map(|v| number(v, 1)).transpose();
    let (id, parent, qid) = (optional("id")?, optional("parent")?, optional("question_id")?);
    let base = number(&obj["base"], 0)?;
    if id.is_some() != (base > 0) || [id, parent, qid].iter().flatten().count() > 1 {
        return Err(bad("请检查假设编号、版本和关联方式。"));
    }
    let token = obj["token"].as_str().filter(|s| (1..=100).contains(&s.len())
        && s.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'_' || b == b'-'))
        .ok_or_else(|| bad("保存编号无效。"))?;
    let data = content(obj, id.is_some())?;
    let mut results = Vec::new();
    for value in obj["results"].as_array().ok_or_else(|| bad("请检查成果版本列表。"))? {
        let rid = number(value, 1)?;
        if results.len() >= 64 || results.contains(&rid) {
            return Err(bad("每版最多关联 64 项不同的研究结果。"));
        }
        results.push(rid);
    }
    // A retry must identify the same request, even if a later version exists.
    let prior = db.query_row("SELECT id,version,parent,question_id,content,results FROM hypothesis_history
        WHERE project=? AND token=?", params![project,token], |r| Ok((r.get::<_,i64>(0)?, r.get::<_,i64>(1)?,
            r.get::<_,Option<i64>>(2)?, r.get::<_,Option<i64>>(3)?, r.get::<_,String>(4)?, r.get::<_,String>(5)?)))
        .optional()?;
    if let Some((hid, version, p, q, raw, links)) = prior {
        let same_record = match id {
            Some(id) => id == hid,
            None => parent == p && (parent.is_some() || qid == q),
        };
        if !same_record || version != base + 1 || serde_json::from_str::<Value>(&raw).map_err(internal)? != data
            || serde_json::from_str::<Vec<i64>>(&links).map_err(internal)? != results
        {
            return Err(Problem(StatusCode::CONFLICT, TOKEN_CONFLICT));
        }
        return Ok(hid);
    }
    for &rid in &results {
        if !db.query_row("SELECT EXISTS(SELECT 1 FROM result_version WHERE project=? AND id=?)",
                         [project,rid], |r| r.get::<_,bool>(0))? {
            return Err(bad("本课题中没有该成果版本。"));
        }
    }
    let hid = if let Some(id) = id {
        let current = db.query_row("SELECT MAX(version) FROM hypothesis_version WHERE project=? AND hypothesis=?",
            [project,id], |r| r.get::<_,Option<i64>>(0))?.ok_or_else(|| bad("本课题中没有该假设。"))?;
        if current != base { return Err(Problem(StatusCode::CONFLICT, CONFLICT)); }
        id
    } else {
        new_record(db, project, parent, qid)?
    };
    db.execute("INSERT INTO hypothesis_version(project,hypothesis,version,content,token) VALUES(?,?,?,?,?)",
               params![project,hid,base+1,data.to_string(),token])?;
    for (pos, rid) in results.iter().enumerate() {
        db.execute("INSERT INTO hypothesis_result(project,hypothesis,version,position,result_id) VALUES(?,?,?,?,?)",
                   params![project,hid,base+1,pos as i64,rid])?;
    }
    Ok(hid)
}

fn history(db: &Connection, project: i64) -> Result<Vec<Value>> {
    let mut stmt = db.prepare("SELECT * FROM hypothesis_history WHERE project=? ORDER BY id DESC,version DESC")?;
    let mut rows = stmt.query([project])?;
    let mut items: Vec<Value> = Vec::new();
    while let Some(row) = rows.next()? {
        let id = row.get::<_,i64>("id")?;
        if !items.last().is_some_and(|h| h["id"] == id) {
            items.push(json!({"id":id, "versions":[],
                "group_id":row.get::<_,i64>("group_id")?,
                "question_id":row.get::<_,Option<i64>>("question_id")?,
                "legacy_id":row.get::<_,Option<i64>>("legacy_id")?,
                "legacy_content":row.get::<_,Option<String>>("legacy_content")?}));
        }
        let mut v: Value = serde_json::from_str(&row.get::<_,String>("content")?).map_err(internal)?;
        v["version"] = json!(row.get::<_,i64>("version")?);
        v["created"] = json!(row.get::<_,Option<String>>("created")?);
        v["results"] = serde_json::from_str(&row.get::<_,String>("results")?).map_err(internal)?;
        items.last_mut().unwrap()["versions"].as_array_mut().unwrap().push(v);
    }
    Ok(items)
}

pub(super) fn handle(db: &Connection, obj: &Value) -> Result<Response> {
    let project = number(&obj["project"], 1)?;
    let write = match obj["action"].as_str() {
        Some("list") => false,
        Some("save") => true,
        _ => return Err(bad("未知的假设操作。")),
    };
    // Listing can import old entries. Serialize that with any concurrent saves.
    let tx = Transaction::new_unchecked(db, TransactionBehavior::Immediate)?;
    if !tx.query_row("SELECT EXISTS(SELECT 1 FROM project WHERE id=?)", [project], |r| r.get::<_,bool>(0))? {
        return Err(bad("该课题不存在。"));
    }
    import_notes(&tx, project)?;
    let mut response = json!({});
    if write { response["saved_id"] = json!(save(&tx, project, obj)?); }
    response["items"] = Value::Array(history(&tx, project)?);
    tx.commit()?;
    Ok(json_response(StatusCode::OK, response))
}
