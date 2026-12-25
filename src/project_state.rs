//! Local review drafts and version history. research::handle holds the transaction
//! until validation, saving both revisions and exporting the approved copy finish.
use super::{bad, field, internal, Connection, Problem, Result, StatusCode};
use rusqlite::{params, OptionalExtension, Row};
use serde_json::{json, Value};

fn integer(value: &Value, minimum: i64) -> Result<i64> {
    value.as_i64().filter(|n| (minimum..9_007_199_254_740_991_i64).contains(n))
        .ok_or_else(|| bad("无效的版本或记录编号"))
}

fn metadata(row: &Row<'_>) -> rusqlite::Result<Value> {
    Ok(json!({
        "id": row.get::<_, i64>("id")?, "kind": row.get::<_, String>("kind")?,
        "revision": row.get::<_, i64>("revision")?, "source": row.get::<_, String>("source")?,
        "created": row.get::<_, String>("created")?
    }))
}

fn history(db: &Connection, project: i64, before: i64) -> Result<Vec<Value>> {
    let mut stmt = db.prepare("SELECT id,kind,revision,source,created FROM project_history
        WHERE project=? AND id<? ORDER BY id DESC LIMIT 100")?;
    let rows = stmt.query_map(params![project, before], metadata)?;
    Ok(rows.collect::<rusqlite::Result<Vec<_>>>()?)
}

fn write(db: &Connection, project: i64, obj: &Value) -> Result<i64> {
    let rev = integer(&obj["revision"], 0)?;
    let data = &obj["data"];
    if data["schema"].as_i64() != Some(1) || !data["enabled"].is_boolean()
        || !["notes", "suggestions"].iter().all(|&key| {
            data[key].as_array().is_some_and(|items| items.iter().all(Value::is_object))
        })
    {
        return Err(bad("课题状态格式或版本无效"));
    }
    let snapshot = serde_json::to_string(data).map_err(internal)?;
    if snapshot.len() > 4 * 1024 * 1024 {
        return Err(Problem(StatusCode::PAYLOAD_TOO_LARGE, "课题状态超过 4 MiB，请整理研究笔记和待确认建议"));
    }
    let changed = if rev == 0 {
        db.execute("INSERT INTO project_state(project,revision,snapshot) VALUES(?,1,?)
                    ON CONFLICT(project) DO NOTHING", params![project, snapshot])?
    } else {
        db.execute("UPDATE project_state SET revision=revision+1,snapshot=?
                    WHERE project=? AND revision=?", params![snapshot, project, rev])?
    };
    if changed == 0 {
        return Err(Problem(StatusCode::CONFLICT, "课题状态已在其他窗口更新，请保留当前草稿并重新打开课题"));
    }
    Ok(rev + 1)
}

pub(super) fn handle(db: &Connection, project: i64, obj: &Value) -> Result<Value> {
    match obj["action"].as_str() {
        Some("write") => Ok(json!({"revision": write(db, project, obj)?})),
        Some("read") => {
            let before = obj.get("before").map(|v| integer(v, 1)).transpose()?.unwrap_or(i64::MAX);
            let row = db.query_row("SELECT revision,snapshot FROM project_state WHERE project=?",
                [project], |r| Ok((r.get::<_, i64>(0)?, r.get::<_, String>(1)?))).optional()?;
            let (revision, data) = match row {
                Some((revision, text)) => (revision, serde_json::from_str(&text).map_err(internal)?),
                None => (0, Value::Null),
            };
            Ok(json!({"revision":revision, "data":data, "history":history(db, project, before)?}))
        }
        Some("history") => {
            let id = integer(&obj["id"], 1)?;
            let row = db.query_row("SELECT id,kind,revision,source,created,direction,plan,datasets,memory
                FROM project_history WHERE project=? AND id=?", params![project, id], |r| {
                let mut item = metadata(r)?;
                item["content"] = if item["kind"] == "memory" {
                    json!({"memory":r.get::<_, String>("memory")?})
                } else {
                    json!({"direction":r.get::<_, String>("direction")?,
                        "plan":r.get::<_, String>("plan")?, "datasets":r.get::<_, String>("datasets")?})
                };
                Ok(item)
            }).optional()?;
            row.ok_or_else(|| bad("此课题中没有该历史记录"))
        }
        _ => Err(bad("无效的课题状态操作")),
    }
}

pub(super) fn save(db: &Connection, project: i64, kind: &str, obj: &Value) -> Result<Value> {
    let mut rev = integer(&obj["revision"], 0)?;
    let source = match field(obj, "source", 2000, true)? {
        "" => "手动编辑",
        note => note,
    };
    let memory = kind == "memory";
    let (direction, plan, datasets, text) = if memory {
        if obj.get("memory").is_none() { return Err(bad("缺少课题记忆")); }
        ("", "", "", field(obj, "memory", 24000, true)?)
    } else {
        (field(obj, "direction", 12000, true)?, field(obj, "plan", 30000, true)?,
         field(obj, "datasets", 30000, true)?, "")
    };
    // BEGIN IMMEDIATE in research::handle keeps this check valid through both writes.
    let check = |r: &Row<'_>| Ok((r.get::<_, i64>(0)?, r.get::<_, bool>(1)?));
    let (current, same) = if memory {
        db.query_row("SELECT revision,memory=? FROM project_memory WHERE project=?",
                     params![text, project], check).optional()?
    } else {
        db.query_row("SELECT revision,direction=? AND plan=? AND datasets=? FROM project_brief WHERE project=?",
                     params![direction, plan, datasets, project], check).optional()?
    }.unwrap_or((0, false));
    if rev != current {
        return Err(Problem(StatusCode::CONFLICT, "课题内容已在其他窗口更新，请保留当前草稿并重新打开课题"));
    }
    let mut result = json!({});
    if let Some(state) = obj.get("state") {
        result["state_revision"] = json!(write(db, project, state)?);
    }
    if !same {
        rev += 1;
        if memory {
            db.execute("INSERT INTO project_memory(project,revision,memory) VALUES(?,?,?)
                ON CONFLICT(project) DO UPDATE SET revision=excluded.revision,memory=excluded.memory",
                params![project, rev, text])?;
            db.execute("INSERT INTO project_history(project,kind,revision,source,memory) VALUES(?,?,?,?,?)",
                params![project, kind, rev, source, text])?;
        } else {
            db.execute("INSERT INTO project_brief(project,revision,direction,plan,datasets) VALUES(?,?,?,?,?)
                ON CONFLICT(project) DO UPDATE SET revision=excluded.revision,direction=excluded.direction,
                plan=excluded.plan,datasets=excluded.datasets", params![project, rev, direction, plan, datasets])?;
            db.execute("INSERT INTO project_history(project,kind,revision,source,direction,plan,datasets)
                VALUES(?,?,?,?,?,?,?)", params![project, kind, rev, source, direction, plan, datasets])?;
        }
    }
    result["revision"] = json!(rev);
    result["history"] = json!(history(db, project, i64::MAX)?);
    Ok(result)
}
