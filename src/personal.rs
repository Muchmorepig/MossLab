//! A single workspace-owned snapshot, separate from project archives and model credentials.
use super::{
    bad, internal, json_response, Connection, OptionalExtension, Problem, Response, Result, StatusCode,
};
use rusqlite::params;
use serde_json::{json, Value};

pub(super) const SCHEMA: &str = "
CREATE TABLE IF NOT EXISTS personal_context(
    id INTEGER PRIMARY KEY CHECK(id=1),
    revision INTEGER NOT NULL CHECK(revision>0),
    snapshot TEXT NOT NULL
);";

pub(super) fn handle(db: &Connection, obj: &Value) -> Result<Response> {
    match obj["action"].as_str() {
        Some("read") => {
            let row = db.query_row(
                "SELECT revision,snapshot FROM personal_context WHERE id=1",
                [],
                |r| Ok((r.get::<_, i64>(0)?, r.get::<_, String>(1)?)),
            ).optional()?;
            let (revision, data) = match row {
                Some((revision, text)) => (revision, serde_json::from_str(&text).map_err(internal)?),
                None => (0, Value::Null),
            };
            Ok(json_response(StatusCode::OK, json!({"revision":revision, "data":data})))
        }
        Some("write") => {
            let revision = obj["revision"].as_i64()
                .filter(|n| (0..9_007_199_254_740_991_i64).contains(n))
                .ok_or_else(|| bad("无效的个人空间版本"))?;
            let data = &obj["data"];
            if data["schema"].as_i64() != Some(1)
                || !data["settings"].is_object() || !data["entries"].is_array()
            {
                return Err(bad("个人空间数据格式或版本无效"));
            }
            let text = serde_json::to_string(data).map_err(internal)?;
            if text.len() > 4 * 1024 * 1024 {
                return Err(Problem(StatusCode::PAYLOAD_TOO_LARGE, "个人空间数据超过 4 MiB，请先导出并整理"));
            }
            // Each compare-and-swap is one SQL statement, including the first write.
            let changed = if revision == 0 {
                db.execute(
                    "INSERT INTO personal_context(id,revision,snapshot) VALUES(1,1,?)
                     ON CONFLICT(id) DO NOTHING",
                    [text],
                )?
            } else {
                db.execute(
                    "UPDATE personal_context SET snapshot=?, revision=revision+1 WHERE id=1 AND revision=?",
                    params![text, revision],
                )?
            };
            if changed != 1 {
                return Err(Problem(StatusCode::CONFLICT, "个人空间已在其他窗口更新，请重新打开后再试"));
            }
            Ok(json_response(StatusCode::OK, json!({"revision":revision+1})))
        }
        _ => Err(bad("无效的个人空间操作")),
    }
}
