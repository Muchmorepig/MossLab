//! Local agenda snapshots and explicit, bounded source projections. See mosslab/agenda.py.
use super::{bad, internal, json_response, Connection, Problem, Response, Result, StatusCode};
use rusqlite::{params, OptionalExtension, Transaction, TransactionBehavior};
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::collections::HashMap;

const PER_KIND: usize = 768 * 1024;
const FIELDS: [&str; 4] = ["results", "hypotheses", "papers", "notes"];

fn validate(data: &Value) -> Result<String> {
    if data["schema"].as_i64() != Some(1)
        || !matches!(data["mode"].as_i64(), Some(0..=2))
        || !FIELDS.iter().all(|&k| data["scope"][k].is_boolean())
        || !["items", "plans"].iter().all(|&k| {
            data[k]
                .as_array()
                .is_some_and(|a| a.len() <= 4096 && a.iter().all(Value::is_object))
        })
    {
        return Err(bad("研究议程格式或版本无效。"));
    }
    let snapshot = serde_json::to_string(data).map_err(internal)?;
    if snapshot.len() > 4 * 1024 * 1024 {
        return Err(Problem(
            StatusCode::PAYLOAD_TOO_LARGE,
            "课题研究议程超过 4 MiB，请整理记录。",
        ));
    }
    Ok(snapshot)
}

fn text<'a>(obj: &'a Value, k: &str) -> &'a str {
    obj[k].as_str().unwrap_or("")
}
fn join(obj: &Value, keys: &[&str]) -> String {
    keys.iter()
        .map(|k| text(obj, k))
        .filter(|s| !s.is_empty())
        .collect::<Vec<_>>()
        .join("\n")
}
fn clip<'a>(s: &'a str, n: usize, cut: &mut bool) -> &'a str {
    if let Some((at, _)) = s.char_indices().nth(n) {
        *cut = true;
        &s[..at]
    } else {
        s
    }
}
fn object(raw: String) -> Result<Value> {
    serde_json::from_str(&raw).map_err(internal)
}
fn identity(v: &Value) -> String {
    v.as_str().map(str::to_owned).unwrap_or_else(|| v.to_string())
}

#[derive(Default)]
struct Sources {
    rows: Vec<Value>,
    sizes: HashMap<&'static str, (usize, usize)>,
    truncated: bool,
}

impl Sources {
    // Each source type has its own budget. A very large paper cannot crowd out reviews.
    fn add(
        &mut self,
        kind: &'static str,
        title: &str,
        body: &str,
        created: &str,
        meta: &Value,
        group: &str,
        mut cut: bool,
    ) -> bool {
        let key = if kind == "hypothesis" && !meta["legacy_id"].is_null() {
            format!("legacy-{}", meta["legacy_id"])
        } else {
            identity(&meta["id"])
        };
        let version = identity(meta.get("seq").unwrap_or(&meta["version"]));
        let title = clip(title, 500, &mut cut);
        let body = clip(body, 3000, &mut cut);
        let item = json!({"id":format!("{kind}:{key}:v{version}"),"kind":kind,"title":title,"text":body,
            "created":created,"group":group,"ref":meta,"truncated":cut});
        let (size, count) = self.sizes.entry(kind).or_default();
        *size += item.to_string().len();
        if *size > PER_KIND || *count >= 100 {
            self.truncated = true;
            return false;
        }
        *count += 1;
        self.truncated |= cut;
        self.rows.push(item);
        true
    }

    fn results(&mut self, db: &Connection, pid: i64) -> Result<()> {
        let mut stmt =
            db.prepare("SELECT * FROM agenda_result WHERE project=? ORDER BY id DESC LIMIT 101")?;
        let mut rows = stmt.query([pid])?;
        while let Some(r) = rows.next()? {
            let raw = object(r.get("sources")?)?;
            let mut meta = json!({"id":r.get::<_,i64>("id")?,"version":r.get::<_,i64>("version")?,
                "question":r.get::<_,String>("question")?,"question_id":r.get::<_,Option<i64>>("question_id")?,
                "path":r.get::<_,String>("path")?,"latest":r.get::<_,bool>("latest")?});
            for k in ["script", "input", "note", "parameters"] {
                meta[k] = json!(text(&raw, k));
            }
            let fp = text(&raw, "input_fingerprint").to_ascii_lowercase();
            let group = if fp
                .strip_prefix("sha256:")
                .is_some_and(|s| s.len() == 64 && s.bytes().all(|c| c.is_ascii_hexdigit()))
            {
                &fp
            } else {
                ""
            };
            let title = if meta["question"] == "" {
                text(&meta, "path")
            } else {
                text(&meta, "question")
            };
            if !self.add(
                "result",
                title,
                &join(&meta, &["note", "parameters", "path"]),
                &r.get::<_, String>("created")?,
                &meta,
                group,
                false,
            ) {
                break;
            }
        }
        Ok(())
    }

    fn hypothesis(&mut self, data: &Value, created: &str, mut meta: Value) -> bool {
        for k in [
            "question",
            "prediction",
            "scope",
            "rationale",
            "alternative",
            "counter",
            "test",
            "reason",
        ] {
            meta[k] = json!(text(data, k));
        }
        if meta["id"].is_string() {
            if meta["rationale"] == "" {
                meta["rationale"] = meta["reason"].clone();
            }
            meta["reason"] = json!("");
        }
        let body = join(
            &meta,
            &[
                "prediction",
                "counter",
                "alternative",
                "test",
                "rationale",
                "scope",
                "reason",
            ],
        );
        self.add(
            "hypothesis",
            text(&meta, "question"),
            &body,
            created,
            &meta,
            "",
            false,
        )
    }

    fn hypotheses(&mut self, db: &Connection, pid: i64, scope: &Value) -> Result<()> {
        let mut stmt = db.prepare(
            "SELECT * FROM agenda_hypothesis WHERE project=?
            ORDER BY created DESC,id DESC,version DESC LIMIT 101",
        )?;
        let mut rows = stmt.query([pid])?;
        while let Some(r) = rows.next()? {
            let results = if scope["results"] == true {
                object(r.get("results")?)?
            } else {
                json!([])
            };
            let meta = json!({"id":r.get::<_,i64>("id")?,"version":r.get::<_,i64>("version")?,
                "group_id":r.get::<_,i64>("group_id")?,"question_id":r.get::<_,Option<i64>>("question_id")?,
                "legacy_id":r.get::<_,Option<i64>>("legacy_id")?,"latest":r.get::<_,bool>("latest")?,"results":results});
            if !self.hypothesis(
                &object(r.get("content")?)?,
                &r.get::<_, Option<String>>("created")?.unwrap_or_default(),
                meta,
            ) {
                return Ok(());
            }
        }
        // Existing notebooks can add old-format entries at any time. Reading
        // these must neither migrate them nor copy any embedded source quotes.
        let mut stmt = db.prepare(
            "SELECT id,content FROM untracked_hypothesis WHERE project=? ORDER BY id DESC LIMIT 101",
        )?;
        let mut rows = stmt.query([pid])?;
        while let Some(r) = rows.next()? {
            let Ok(data) = serde_json::from_str::<Value>(&r.get::<_, String>("content")?) else {
                continue;
            };
            if text(&data, "question").trim().is_empty() {
                continue;
            }
            let legacy = r.get::<_, i64>("id")?;
            let key = format!("legacy-{legacy}");
            if !self.hypothesis(
                &data,
                "",
                json!({"id":key,"version":1,"group_id":key,"question_id":null,
                "legacy_id":legacy,"latest":true,"results":[]}),
            ) {
                break;
            }
        }
        Ok(())
    }

    fn reviews(&mut self, db: &Connection, pid: i64, scope: &Value) -> Result<()> {
        let mut stmt =
            db.prepare("SELECT * FROM agenda_review WHERE project=? ORDER BY id DESC LIMIT 101")?;
        let mut rows = stmt.query([pid])?;
        while let Some(r) = rows.next()? {
            let raw = object(r.get("content")?)?;
            let mut meta = json!({"id":r.get::<_,i64>("id")?,"hypothesis":r.get::<_,i64>("hypothesis")?,
                "version":r.get::<_,i64>("version")?,"seq":r.get::<_,i64>("seq")?,
                "latest":r.get::<_,bool>("latest")?,"current":r.get::<_,bool>("current")?});
            for k in ["decision", "opinion", "unresolved", "reason"] {
                meta[k] = json!(text(&raw, k));
            }
            let mut evidence = Vec::new();
            let mut cut = false;
            let items = raw["evidence"]
                .as_array()
                .ok_or_else(|| bad("请检查复评材料。"))?;
            for item in items {
                if (item["kind"] == "document" && scope["papers"] != true)
                    || (item["kind"] == "result" && scope["results"] != true)
                {
                    continue;
                }
                let mut record = json!({});
                for k in ["kind", "ref", "source", "relation", "stance"] {
                    record[k] = item[k].clone();
                }
                for k in ["label", "locator", "quote", "basis", "interpretation"] {
                    record[k] = json!(clip(text(item, k), 500, &mut cut));
                }
                evidence.push(record);
            }
            let excluded = items.len() - evidence.len();
            let group = match evidence.first() {
                Some(first) if excluded == 0 && evidence.iter().all(|e| e["source"] == first["source"]) => {
                    format!("review:{}", text(first, "source"))
                }
                _ => String::new(),
            };
            meta["evidence"] = Value::Array(evidence);
            meta["excluded"] = json!(excluded);
            if !self.add(
                "review",
                text(&raw, "title"),
                &join(&meta, &["opinion", "unresolved", "reason"]),
                &r.get::<_, String>("created")?,
                &meta,
                &group,
                cut,
            ) {
                break;
            }
        }
        Ok(())
    }

    fn papers(&mut self, db: &Connection, pid: i64) -> Result<()> {
        let mut stmt = db.prepare("SELECT * FROM agenda_paper WHERE project=? ORDER BY id DESC LIMIT 101")?;
        let mut rows = stmt.query([pid])?;
        while let Some(r) = rows.next()? {
            let id: i64 = r.get("id")?;
            let meta = json!({"id":id,"version":1,"source":r.get::<_,String>("source")?,"scope":r.get::<_,String>("scope")?});
            if !self.add(
                "paper",
                &r.get::<_, String>("title")?,
                &r.get::<_, String>("excerpt")?,
                "",
                &meta,
                &r.get::<_, String>("source_group")?,
                false,
            ) {
                break;
            }
        }
        Ok(())
    }

    fn notes(&mut self, db: &Connection, pid: i64) -> Result<()> {
        let mut stmt = db.prepare(
            "SELECT b.revision,b.direction,b.plan,b.datasets,h.created FROM project_brief b
            LEFT JOIN project_history h ON h.project=b.project AND h.kind='brief' AND h.revision=b.revision
            WHERE b.project=?",
        )?;
        let mut rows = stmt.query([pid])?;
        if let Some(r) = rows.next()? {
            let parts = [
                r.get::<_, String>("direction")?,
                r.get("plan")?,
                r.get("datasets")?,
            ];
            let mut cut = false;
            let body = parts
                .iter()
                .filter(|s| !s.is_empty())
                .map(|s| clip(s, 1000, &mut cut))
                .collect::<Vec<_>>()
                .join("\n");
            if !body.is_empty() {
                self.add(
                    "brief",
                    "课题概况",
                    &body,
                    &r.get::<_, Option<String>>("created")?.unwrap_or_default(),
                    &json!({"id":pid,"version":r.get::<_,i64>("revision")?}),
                    "",
                    cut,
                );
            }
        }
        let state = db
            .query_row("SELECT snapshot FROM project_state WHERE project=?", [pid], |r| {
                r.get::<_, String>(0)
            })
            .optional()?;
        if let Some(state) = state {
            let data = object(state)?;
            for note in data["notes"].as_array().into_iter().flatten() {
                let (key, title, body) = (text(note, "id"), text(note, "title"), text(note, "body"));
                if key.is_empty() || key.chars().count() > 120 || body.trim().is_empty() {
                    continue;
                }
                // A change to suggestions must not create a new version of an unchanged note.
                let digest: String = Sha256::digest(format!("{title}\0{body}").as_bytes())
                    .iter()
                    .take(8)
                    .map(|b| format!("{b:02x}"))
                    .collect();
                if !self.add(
                    "note",
                    title,
                    body,
                    text(note, "updatedAt"),
                    &json!({"id":key,"version":digest}),
                    "",
                    false,
                ) {
                    break;
                }
            }
        }
        // Only approved, enabled summaries. No source excerpts or cross-project grants.
        let saved = db
            .query_row(
                "SELECT snapshot FROM project_experience WHERE project=?",
                [pid],
                |r| r.get::<_, String>(0),
            )
            .optional()?;
        if let Some(saved) = saved {
            let data = object(saved)?;
            for exp in data["rows"].as_array().into_iter().flatten() {
                if exp["group"] != 1 || exp["paused"] != false {
                    continue;
                }
                let Some(versions) = exp["versions"].as_array().filter(|v| !v.is_empty()) else {
                    continue;
                };
                let mut meta = json!({"id":exp["key"],"key":exp["key"],"version":versions.len()});
                let mut cut = false;
                for k in ["when", "except", "reminder", "recheck"] {
                    meta[k] = json!(clip(text(exp, k), 1000, &mut cut));
                }
                if !self.add(
                    "experience",
                    text(exp, "title"),
                    &join(&meta, &["reminder", "when", "except", "recheck"]),
                    text(&versions[versions.len() - 1], "created"),
                    &meta,
                    "",
                    cut,
                ) {
                    break;
                }
            }
        }
        Ok(())
    }
}

pub(super) fn handle(db: &Connection, obj: &Value) -> Result<Response> {
    let invalid = || bad("请核对课题或研究议程操作。");
    let project = obj["project"]
        .as_i64()
        .filter(|&p| p > 0 && p < (1_i64 << 53))
        .ok_or_else(invalid)?;
    let action = text(obj, "action");
    let tx = match action {
        "write" => Transaction::new_unchecked(db, TransactionBehavior::Immediate)?,
        "read" | "sources" => db.unchecked_transaction()?,
        _ => return Err(invalid()),
    };
    if !tx.query_row(
        "SELECT EXISTS(SELECT 1 FROM project WHERE id=?)",
        [project],
        |r| r.get::<_, bool>(0),
    )? {
        return Err(bad("课题不存在。"));
    }
    let old = tx
        .query_row(
            "SELECT revision,snapshot FROM project_agenda WHERE project=?",
            [project],
            |r| Ok((r.get::<_, i64>(0)?, r.get::<_, String>(1)?)),
        )
        .optional()?;
    let (revision, data) = match old {
        Some((rev, snapshot)) => (rev, object(snapshot)?),
        None => (0, Value::Null),
    };
    let response = match action {
        "sources" => {
            let default = json!({"results":true,"hypotheses":true,"notes":true,"papers":false});
            let scope = data.get("scope").unwrap_or(&default);
            let mut out = Sources::default();
            if scope["results"] == true {
                out.results(&tx, project)?;
            }
            if scope["hypotheses"] == true {
                out.hypotheses(&tx, project, scope)?;
                out.reviews(&tx, project, scope)?;
            }
            if scope["papers"] == true {
                out.papers(&tx, project)?;
            }
            if scope["notes"] == true {
                out.notes(&tx, project)?;
            }
            json!({"revision":revision,"sources":out.rows,"truncated":out.truncated})
        }
        "write" => {
            let base = obj["revision"]
                .as_i64()
                .filter(|&r| r >= 0 && r < (1_i64 << 53))
                .ok_or_else(|| bad("请核对研究议程版本。"))?;
            if base != revision {
                return Err(Problem(
                    StatusCode::CONFLICT,
                    "研究议程已在其他窗口更新，请保留草稿并刷新后再试。",
                ));
            }
            let snapshot = validate(&obj["data"])?;
            tx.execute(
                "INSERT INTO project_agenda(project,revision,snapshot) VALUES(?,?,?)
                ON CONFLICT(project) DO UPDATE SET revision=excluded.revision,snapshot=excluded.snapshot",
                params![project, revision + 1, snapshot],
            )?;
            json!({"revision":revision+1,"data":obj["data"]})
        }
        _ => json!({"revision":revision,"data":data}),
    };
    tx.commit()?;
    Ok(json_response(StatusCode::OK, response))
}
