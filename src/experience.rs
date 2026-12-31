//! Project-private research experience. Cross-project access is by explicit
//! grant for a single saved version, never by exposing the owner's snapshot.
use super::{bad, internal, json_response, Connection, Problem, Response, Result, StatusCode};
use rusqlite::{params, OptionalExtension, Transaction, TransactionBehavior};
use serde_json::{json, Value};
use std::collections::{HashMap, HashSet};

const PUBLIC: [&str; 6] = ["category", "title", "reminder", "when", "except", "recheck"];

fn number(value: &Value, min: i64, max: i64) -> Result<i64> {
    value.as_i64().filter(|n| (min..=max).contains(n))
        .ok_or_else(|| bad("请核对研究经验编号和版本。"))
}

fn entry(row: &Value) -> Result<()> {
    if !row["src"].is_object() {
        return Err(bad("请核对经验来源。"));
    }
    number(&row["category"], 0, 2)?;
    for &key in &PUBLIC[1..] {
        let required = matches!(key, "title" | "reminder" | "when");
        if !row[key].as_str().is_some_and(|s| !s.contains('\0') && (!required || !s.trim().is_empty())) {
            return Err(bad("请核对经验标题、提醒和适用条件。"));
        }
    }
    Ok(())
}

fn rebuild_grants(db: &Connection, project: i64, data: &Value, prior: &Value) -> Result<()> {
    number(&data["schema"], 1, 1)?;
    number(&data["mode"], 0, 2)?;
    if !data["scope"].as_array().is_some_and(|v| v.len() == 3 && v.iter().all(Value::is_boolean)) {
        return Err(bad("请核对学习来源。"));
    }
    let rows = data["rows"].as_array().ok_or_else(|| bad("请核对研究经验格式。"))?;
    let mut saved = HashMap::new();
    if let Some(old) = prior["rows"].as_array() {
        for row in old {
            if row["group"].as_i64() == Some(1) {
                let key = row["key"].as_str().ok_or_else(|| bad("已保存的经验编号无效。"))?;
                saved.insert(key, row);
            }
        }
    }
    let mut stmt = db.prepare("SELECT id FROM project WHERE id<>?")?;
    let targets = stmt.query_map([project], |r| r.get::<_, i64>(0).map(|n| n.to_string()))?
        .collect::<rusqlite::Result<HashSet<_>>>()?;
    db.execute("DELETE FROM experience_grant WHERE owner=?", [project])?;
    let mut grant = db.prepare(
        "INSERT INTO experience_grant(recipient,owner,entry,summary) VALUES(?,?,?,?)"
    )?;
    let mut seen = HashSet::new();
    for row in rows {
        entry(row)?;
        let invalid = || bad("请核对经验状态和版本。");
        let key = row["key"].as_str().ok_or_else(invalid)?;
        let adopted = number(&row["group"], 0, 2)? == 1;
        let versions = row["versions"].as_array().ok_or_else(invalid)?;
        let grants = row["grants"].as_array().ok_or_else(invalid)?;
        let paused = row["paused"].as_bool().ok_or_else(invalid)?;
        if key.trim().is_empty() || key.chars().count() > 120 || key.contains('\0')
            || !seen.insert(key) || versions.is_empty() == adopted
        {
            return Err(invalid());
        }
        for version in versions {
            entry(version)?;
        }
        if let Some(current) = versions.last() {
            if row["src"] != current["src"] || PUBLIC.iter().any(|&key| row[key] != current[key]) {
                return Err(bad("当前经验与版本记录不一致。"));
            }
        }
        // Keep the entire history, including source snapshots and dates.
        let old = saved.remove(key);
        let history = old.and_then(|r| r["versions"].as_array()).map(Vec::as_slice).unwrap_or_default();
        if versions.len() > history.len() + 1 || !versions.starts_with(history) {
            return Err(bad("已采纳的经验不可删除或改写，每次只能新增一个版本。"));
        }
        if grants.is_empty() {
            continue;
        }
        // Any edit invalidates the previous grants. Only a separate write
        // may authorize the newly saved version, after the client previews it.
        let denied = || bad("请先保存并启用经验，再为当前版本单独授权其他课题。");
        let old = old.ok_or_else(denied)?;
        if !adopted || paused || old["paused"].as_bool() != Some(false) || history.len() != versions.len() {
            return Err(denied());
        }
        let mut summary = json!({"key":key,"owner":project.to_string(),"version":versions.len()});
        for name in PUBLIC {
            summary[name] = row[name].clone();
        }
        let text = summary.to_string();
        let mut recipients = HashSet::new();
        for id in grants {
            let id = id.as_str().ok_or_else(denied)?;
            if !targets.contains(id) || !recipients.insert(id) {
                return Err(denied());
            }
            grant.execute(params![id, project, key, text])?;
        }
    }
    if !saved.is_empty() {
        return Err(bad("已采纳的经验不可删除。"));
    }
    Ok(())
}

pub(super) fn handle(db: &Connection, obj: &Value) -> Result<Response> {
    const MAX: i64 = (1_i64 << 53) - 1;
    let project = number(&obj["project"], 1, MAX)?;
    let write = match obj["action"].as_str() {
        Some("read") => false,
        Some("write") => true,
        _ => return Err(bad("未知的研究经验操作。")),
    };
    let tx = if write {
        Transaction::new_unchecked(db, TransactionBehavior::Immediate)?
    } else {
        db.unchecked_transaction()?
    };
    if !tx.query_row("SELECT EXISTS(SELECT 1 FROM project WHERE id=?)", [project], |r| r.get::<_, bool>(0))? {
        return Err(bad("课题不存在。"));
    }
    let old = tx.query_row(
        "SELECT revision,snapshot FROM project_experience WHERE project=?",
        [project], |r| Ok((r.get::<_, i64>(0)?, r.get::<_, String>(1)?)),
    ).optional()?;
    let (revision, prior) = match old {
        Some((rev, snapshot)) => (rev, serde_json::from_str(&snapshot).map_err(internal)?),
        None => (0, Value::Null),
    };
    let response = if write {
        if number(&obj["revision"], 0, MAX)? != revision {
            return Err(Problem(StatusCode::CONFLICT, "研究经验已在其他窗口更新，请保留草稿并刷新后再试。"));
        }
        let data = &obj["data"];
        let snapshot = serde_json::to_string(data).map_err(internal)?;
        if snapshot.len() > 4 * 1024 * 1024 {
            return Err(Problem(StatusCode::PAYLOAD_TOO_LARGE, "课题研究经验超过 4 MiB，请整理记录。"));
        }
        tx.execute(
            "INSERT INTO project_experience(project,revision,snapshot) VALUES(?,?,?)
             ON CONFLICT(project) DO UPDATE SET revision=excluded.revision,snapshot=excluded.snapshot",
            params![project, revision + 1, snapshot],
        )?;
        rebuild_grants(&tx, project, data, &prior)?;
        json!({"revision": revision + 1})
    } else {
        let mut stmt = tx.prepare("SELECT summary FROM experience_grant WHERE recipient=? ORDER BY owner,entry")?;
        let mut shared = Vec::<Value>::new();
        for item in stmt.query_map([project], |r| r.get::<_, String>(0))? {
            shared.push(serde_json::from_str(&item?).map_err(internal)?);
        }
        json!({"revision": revision, "data": prior, "shared": shared})
    };
    tx.commit()?;
    Ok(json_response(StatusCode::OK, response))
}
