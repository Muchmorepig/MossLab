//! Device-wide wallpaper library. Keep the photo separate from both the
//! frequently read display settings and the catalog shared between windows.
use super::{bad, internal, read_display, Connection, OptionalExtension, Result, Transaction,
            TransactionBehavior};
use base64::{engine::general_purpose::STANDARD, Engine};
use rusqlite::params;
use serde_json::{json, Value};

pub(super) fn valid_light(value: &Value) -> bool {
    matches!(value.as_str(), Some("base" | "theme" | "natural" | "dawn" | "day" | "dusk" | "night"))
}

pub(super) fn valid_art(value: &Value) -> bool {
    matches!(value.as_str(), Some("ink" | "print"))
}

fn built_in(value: &Value) -> bool {
    matches!(value.as_str(), Some("forest" | "sea" | "stars" | "aurora" | "dune"
        | "snow" | "moss" | "fern" | "ginkgo" | "bamboo"))
}

fn custom_id(value: &Value) -> Result<i64> {
    value.as_str().and_then(|s| s.strip_prefix("custom:"))
        .filter(|s| !s.starts_with('0') && s.bytes().all(|b| b.is_ascii_digit()))
        .and_then(|s| s.parse::<i64>().ok())
        .ok_or_else(|| bad("主题编号无效"))
}

pub(super) fn exists(db: &Connection, scene: &Value) -> Result<bool> {
    if built_in(scene) { return Ok(true); }
    Ok(db.query_row("SELECT EXISTS(SELECT 1 FROM mossterm_theme WHERE id=?)",
        [custom_id(scene)?], |r| r.get(0))?)
}

pub(super) fn list(db: &Connection) -> Result<Value> {
    let tx = db.unchecked_transaction()?;
    let mut saved = Vec::new();
    {
        let mut query = tx.prepare("SELECT id,metadata FROM mossterm_theme ORDER BY id DESC")?;
        let mut rows = query.query([])?;
        while let Some(row) = rows.next()? {
            let mut item: Value = serde_json::from_str(&row.get::<_, String>(1)?).map_err(internal)?;
            if !item.is_object() { continue; }
            item["id"] = json!(format!("custom:{}", row.get::<_, i64>(0)?));
            saved.push(item);
        }
    }
    let favorites = {
        let mut query = tx.prepare("SELECT scene FROM mossterm_theme_favorite ORDER BY rowid DESC")?;
        let rows = query.query_map([], |r| r.get::<_, String>(0))?;
        rows.collect::<rusqlite::Result<Vec<_>>>()?
    };
    tx.commit()?;
    Ok(json!({"saved":saved,"favorites":favorites}))
}

pub(super) fn image(db: &Connection, obj: &Value) -> Result<Value> {
    let photo: Option<Vec<u8>> = db.query_row(
        "SELECT photo FROM mossterm_theme WHERE id=?", [custom_id(&obj["id"])?], |r| r.get(0),
    ).optional()?.ok_or_else(|| bad("主题不存在"))?;
    let url = photo.map(|bytes| format!("data:image/jpeg;base64,{}", STANDARD.encode(bytes)))
        .unwrap_or_default();
    Ok(json!({"image":url}))
}

fn valid_color(value: &Value) -> bool {
    value.as_str().and_then(|s| s.strip_prefix('#'))
        .is_some_and(|s| s.len() == 6 && s.bytes().all(|b| b.is_ascii_hexdigit()))
}

pub(super) fn save(db: &Connection, obj: &Value) -> Result<Value> {
    let name = crate::field(obj, "name", 64, false)?;
    if name.chars().any(char::is_control)
        || !built_in(&obj["scene"]) || !valid_art(&obj["art"]) || !valid_light(&obj["forestMode"])
        || !obj["strength"].as_u64().is_some_and(|n| n <= 100)
        || !matches!(obj["theme"].as_str(), Some("scene" | "auto" | "light" | "dark" | "mist"
            | "one-dark-pro" | "night-flat" | "clear-light"))
        || !obj["palette"].as_array().is_some_and(|p| p.len() == 5 && p.iter().all(valid_color))
    {
        return Err(bad("主题设置无效"));
    }
    // The browser re-encodes photos locally. Never accept files, remote URLs
    // or markup, and never retain image bytes for a palette-only theme.
    let photo = match (obj["mode"].as_str(), obj["image"].as_str()) {
        (Some("colors"), Some("")) => None,
        (Some("original" | "art"), Some(url)) => {
            let (bytes, mime) = crate::image_data(url)?;
            if mime != Some("image/jpeg") || !bytes.as_deref().is_some_and(|v| v.ends_with(b"\xff\xd9")) {
                return Err(bad("需要 JPEG 格式的主题照片"));
            }
            bytes
        }
        _ => return Err(bad("主题照片设置无效")),
    };
    let metadata = json!({
        "name": name, "scene": obj["scene"], "art": obj["art"], "mode": obj["mode"],
        "theme": obj["theme"], "strength": obj["strength"], "forestMode": obj["forestMode"],
        "palette": obj["palette"]
    });
    db.execute("INSERT INTO mossterm_theme(metadata,photo) VALUES(?,?)",
        params![metadata.to_string(), photo])?;
    Ok(json!({"id":format!("custom:{}", db.last_insert_rowid())}))
}

pub(super) fn favorite(db: &Connection, obj: &Value) -> Result<Value> {
    let favorite = obj["favorite"].as_bool().ok_or_else(|| bad("收藏设置无效"))?;
    let tx = Transaction::new_unchecked(db, TransactionBehavior::Immediate)?;
    if !exists(&tx, &obj["id"])? { return Err(bad("主题不存在")); }
    let id = obj["id"].as_str().ok_or_else(|| bad("主题编号无效"))?;
    if favorite {
        tx.execute("INSERT OR IGNORE INTO mossterm_theme_favorite(scene) VALUES(?)", [id])?;
    } else {
        tx.execute("DELETE FROM mossterm_theme_favorite WHERE scene=?", [id])?;
    }
    tx.commit()?;
    Ok(json!({"ok":true}))
}

pub(super) fn delete(db: &Connection, obj: &Value) -> Result<Value> {
    let id = custom_id(&obj["id"])?;
    let tx = Transaction::new_unchecked(db, TransactionBehavior::Immediate)?;
    if tx.execute("DELETE FROM mossterm_theme WHERE id=?", [id])? == 0 {
        return Err(bad("主题不存在"));
    }
    tx.execute("DELETE FROM mossterm_theme_favorite WHERE scene=?", [format!("custom:{id}")])?;
    let mut layout = read_display(&tx)?;
    if layout["scene"] == obj["id"] {
        layout["scene"] = json!("forest");
        tx.execute("UPDATE mossterm_display SET layout=? WHERE id=1", [layout.to_string()])?;
    }
    tx.commit()?;
    Ok(json!({"ok":true}))
}
