//! Manual reviews are immutable snapshots for one version of one hypothesis.
//! Only a separate confirmation can append a review to project memory.
use super::{
    bad, field, internal, json_response, project_state, storage, Connection, Problem, Response, Result,
    StatusCode,
};
use rusqlite::{params, OptionalExtension, Transaction, TransactionBehavior};
use serde_json::{json, Value};
use std::collections::{HashMap, HashSet};

fn number(value: &Value, minimum: i64) -> Result<i64> {
    value
        .as_i64()
        .filter(|&n| n >= minimum && n < (1_i64 << 53))
        .ok_or_else(|| bad("复评记录编号或版本无效。"))
}

fn text<'a>(obj: &'a Value, key: &str, limit: usize, optional: bool) -> Result<&'a str> {
    let s = field(obj, key, limit, optional)?;
    if s.contains('\0') {
        return Err(bad("复评内容含空字符。"));
    }
    if matches!(key, "title" | "author" | "source" | "locator" | "label")
        && s.chars().any(char::is_control)
    {
        return Err(bad("判断标题、记录人、来源、材料名称和定位信息应为单行文字。"));
    }
    Ok(s)
}

fn choice<'a>(obj: &'a Value, key: &str, allowed: &[&str]) -> Result<&'a str> {
    let s = text(obj, key, 32, false)?;
    if !allowed.contains(&s) {
        return Err(bad("请核对材料类型、来源关系、证据方向和复评意见。"));
    }
    Ok(s)
}

fn evidence(db: &Connection, project: i64, entries: &Value) -> Result<Vec<Value>> {
    let entries = entries
        .as_array()
        .filter(|v| (1..=64).contains(&v.len()))
        .ok_or_else(|| bad("每次复评请关联 1 至 64 条材料。"))?;
    let mut materials = HashSet::new();
    let mut groups = HashMap::new();
    let mut snapshot = Vec::with_capacity(entries.len());
    for item in entries {
        let kind = choice(item, "kind", &["result", "document", "sample"])?;
        let reference = number(&item["ref"], if kind == "sample" { 0 } else { 1 })?;
        let locator = text(item, "locator", 200, kind == "result")?;
        let quote = text(item, "quote", 4000, kind == "result")?;

        // Read only from this project's database. Never open a path supplied
        // by a client, or resolve a pinned result to a more recent version.
        let label = match kind {
            "result" => {
                if !quote.is_empty() || !locator.is_empty() {
                    return Err(bad("图表请直接关联指定的成果版本。"));
                }
                db.query_row(
                    "SELECT path,version FROM result_version WHERE project=? AND id=?",
                    [project, reference],
                    |r| Ok(format!("{} · v{}", r.get::<_, String>(0)?, r.get::<_, i64>(1)?)),
                )
                .optional()?
                .ok_or_else(|| bad("本课题中没有该成果版本。"))?
            }
            "document" => db
                .query_row(
                    "SELECT title FROM research_document WHERE project=? AND id=? AND instr(body,?)>0",
                    params![project, reference, quote],
                    |r| r.get::<_, String>(0),
                )
                .optional()?
                .ok_or_else(|| bad("未在本课题的指定文献中找到该原文。"))?,
            "sample" if reference == 0 => text(item, "label", 500, false)?.to_owned(),
            _ => return Err(bad("样本表请填写名称、行列位置和原文快照。")),
        };
        if !materials.insert((kind, reference, label.clone(), locator, quote)) {
            return Err(bad("同一条材料已在本次复评中。"));
        }
        let source = text(item, "source", 120, false)?;
        let relation = choice(item, "relation", &["independent", "partial", "unknown"])?;
        let basis = text(item, "basis", 500, false)?;
        if let Some(other) = groups.insert(source, (relation, basis)) {
            if other != (relation, basis) {
                return Err(bad("同一来源的样本关系和分组理由应保持一致。"));
            }
        }
        let stance = choice(item, "stance", &["support", "refute", "limit", "unclear"])?;
        let interpretation = text(item, "interpretation", 2000, false)?;
        snapshot.push(json!({
            "kind": kind, "ref": reference, "label": label, "locator": locator, "quote": quote,
            "source": source, "relation": relation, "basis": basis,
            "stance": stance, "interpretation": interpretation
        }));
    }
    Ok(snapshot)
}

fn save(db: &Connection, project: i64, obj: &Value) -> Result<i64> {
    let hypothesis = number(&obj["hypothesis"], 1)?;
    let version = number(&obj["version"], 1)?;
    let base = number(&obj["base"], 0)?;
    let token = obj["token"]
        .as_str()
        .filter(|s| (1..=100).contains(&s.len())
            && s.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'_' || b == b'-'))
        .ok_or_else(|| bad("复评保存编号无效。"))?;
    if !db.query_row(
        "SELECT EXISTS(SELECT 1 FROM hypothesis_version WHERE project=? AND hypothesis=? AND version=?)",
        [project, hypothesis, version],
        |r| r.get::<_, bool>(0),
    )? {
        return Err(bad("本课题中没有该假设版本。"));
    }
    let decision = choice(obj, "decision", &["agree", "dissent", "defer"])?;
    let snapshot = json!({
        "title": text(obj, "title", 500, false)?,
        "reason": text(obj, "reason", 4000, false)?,
        "unresolved": text(obj, "unresolved", 2000, true)?,
        "author": text(obj, "author", 120, true)?,
        "decision": decision,
        "opinion": text(obj, "opinion", 2000, decision == "agree")?,
        "evidence": evidence(db, project, &obj["evidence"])?
    });

    // Resolve retries before checking the current head. A later review may
    // have arrived since the successful request whose response was lost.
    let prior = db.query_row(
        "SELECT r.id,r.hypothesis,r.version,r.content,q.base FROM evidence_review_request q
         JOIN evidence_review r ON r.project=q.project AND r.id=q.review WHERE q.project=? AND q.token=?",
        params![project, token],
        |r| Ok((r.get::<_, i64>(0)?, r.get::<_, i64>(1)?, r.get::<_, i64>(2)?,
                r.get::<_, String>(3)?, r.get::<_, i64>(4)?)),
    ).optional()?;
    if let Some((id, h, v, content, initial_base)) = prior {
        if (h, v, initial_base) != (hypothesis, version, base)
            || serde_json::from_str::<Value>(&content).map_err(internal)? != snapshot
        {
            return Err(Problem(StatusCode::CONFLICT, "该保存编号已用于另一项复评。"));
        }
        return Ok(id);
    }
    let latest = db.query_row(
        "SELECT id,seq,content FROM evidence_review WHERE project=? AND hypothesis=? AND version=?
         ORDER BY seq DESC LIMIT 1",
        [project, hypothesis, version],
        |r| Ok((r.get::<_, i64>(0)?, r.get::<_, i64>(1)?, r.get::<_, String>(2)?)),
    ).optional()?;
    if latest.as_ref().map_or(0, |row| row.1) != base {
        return Err(Problem(StatusCode::CONFLICT, "另一个窗口已更新复评，请保留草稿并核对最新记录。"));
    }
    if let Some((id, _, content)) = latest {
        if serde_json::from_str::<Value>(&content).map_err(internal)? == snapshot {
            db.execute(
                "INSERT INTO evidence_review_retry(project,token,review) VALUES(?,?,?)",
                params![project, token, id],
            )?;
            return Ok(id);
        }
    }
    db.execute(
        "INSERT INTO evidence_review(project,hypothesis,version,seq,content,token) VALUES(?,?,?,?,?,?)",
        params![project, hypothesis, version, base + 1, snapshot.to_string(), token],
    )?;
    Ok(db.last_insert_rowid())
}

fn reviews(db: &Connection, project: i64) -> Result<Vec<Value>> {
    let mut stmt = db.prepare(
        "SELECT id,hypothesis,version,seq,created,memory_revision,content
         FROM evidence_review WHERE project=? ORDER BY id DESC",
    )?;
    let mut rows = stmt.query([project])?;
    let mut records = Vec::new();
    while let Some(row) = rows.next()? {
        let mut review: Value = serde_json::from_str(&row.get::<_, String>("content")?)
            .map_err(internal)?;
        review["project"] = json!(project);
        for key in ["id", "hypothesis", "version", "seq", "memory_revision"] {
            review[key] = json!(row.get::<_, Option<i64>>(key)?);
        }
        review["created"] = json!(row.get::<_, String>("created")?);
        records.push(review);
    }
    Ok(records)
}

fn memory(db: &Connection, project: i64, obj: &Value, confirm: bool) -> Result<Value> {
    let id = number(&obj["id"], 1)?;
    let (hypothesis, version, seq, content, blocked) = db.query_row(
        "SELECT r.hypothesis,r.version,r.seq,r.content,
                r.memory_revision IS NOT NULL OR EXISTS(
                    SELECT 1 FROM evidence_review n WHERE n.project=r.project
                    AND n.hypothesis=r.hypothesis AND n.version=r.version AND n.seq>r.seq)
         FROM evidence_review r WHERE r.project=? AND r.id=?",
        [project, id],
        |r| Ok((r.get::<_, i64>(0)?, r.get::<_, i64>(1)?, r.get::<_, i64>(2)?,
                r.get::<_, String>(3)?, r.get::<_, bool>(4)?)),
    ).optional()?.ok_or_else(|| bad("本课题中没有该复评记录。"))?;
    let saved: Value = serde_json::from_str(&content).map_err(internal)?;
    if saved["decision"] != "agree" {
        return Err(bad("只有同意的复评才可追加到课题记忆。"));
    }
    if blocked {
        return Err(Problem(StatusCode::CONFLICT, "该复评已写入记忆或已有新版，请刷新记录。"));
    }
    let (revision, memory) = db.query_row(
        "SELECT revision,memory FROM project_memory WHERE project=?",
        [project],
        |r| Ok((r.get::<_, i64>(0)?, r.get::<_, String>(1)?)),
    ).optional()?.unwrap_or_default();

    // Rebuild the proposal on confirmation. The client cannot supply a
    // replacement for existing project memory, or inject other draft fields.
    let title = text(&saved, "title", 500, false)?;
    let reason = text(&saved, "reason", 4000, false)?;
    let unresolved = text(&saved, "unresolved", 2000, true)?;
    let mut addition = format!("[H{hypothesis:02} · v{version} · 第 {seq} 次复评] {title}\n依据　{reason}");
    if !unresolved.is_empty() {
        addition.push_str("\n待核对　");
        addition.push_str(unresolved);
    }
    let sep = if memory.is_empty() { "" } else { "\n\n" };
    let proposed = format!("{memory}{sep}{addition}");
    if proposed.chars().count() > 24_000 {
        return Err(bad("追加后课题记忆将超过 24000 字，请先整理现有记忆。"));
    }
    if !confirm {
        return Ok(json!({
            "revision": revision, "memory": memory, "addition": addition, "new_memory": proposed
        }));
    }
    if obj["confirmed"].as_bool() != Some(true) {
        return Err(bad("请先预览并确认追加内容。"));
    }
    let update = json!({
        "revision": number(&obj["revision"], 0)?, "source": "假设复评", "memory": proposed
    });
    // The existing save path checks the preview revision and records history.
    let mut result = project_state::save(db, project, "memory", &update)?;
    db.execute(
        "UPDATE evidence_review SET memory_revision=? WHERE project=? AND id=?",
        [number(&result["revision"], 1)?, project, id],
    )?;
    result["memory"] = json!(proposed);
    storage::export_change(db, project, "/api/research/memory", None, &mut result)?;
    Ok(result)
}

pub(super) fn handle(db: &Connection, obj: &Value) -> Result<Response> {
    let project = number(&obj["project"], 1)?;
    let action = obj["action"].as_str().ok_or_else(|| bad("请选择复评操作。"))?;
    let tx = match action {
        "list" | "preview" => db.unchecked_transaction()?,
        "save" | "confirm" => Transaction::new_unchecked(db, TransactionBehavior::Immediate)?,
        _ => return Err(bad("未知的复评操作。")),
    };
    if !tx.query_row("SELECT EXISTS(SELECT 1 FROM project WHERE id=?)", [project], |r| r.get::<_, bool>(0))? {
        return Err(bad("课题不存在。"));
    }
    let response = match action {
        "list" => json!({"reviews": reviews(&tx, project)?}),
        "save" => {
            let id = save(&tx, project, obj)?;
            json!({"reviews": reviews(&tx, project)?, "saved_id": id})
        }
        _ => memory(&tx, project, obj, action == "confirm")?,
    };
    tx.commit()?;
    Ok(json_response(StatusCode::OK, response))
}
