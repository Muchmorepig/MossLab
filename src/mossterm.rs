//! Standalone SSH connections never need a project, storage folder or research state.
//! Only the launch-authorized API exposes this list. Negative IDs distinguish these
//! immutable bindings from projects on the shared terminal and file protocols.
use super::{bad, connection, directory, internal, json_response, preferences, terminal, App,
            Connection, Response, Result, StatusCode};
use rusqlite::{params, OptionalExtension, Transaction, TransactionBehavior};
use serde_json::{json, Value};

mod themes;

// This reserved marker can never be an OpenSSH hostname. The WebView cannot
// opt an arbitrary SSH binding into a local process by changing its payload.
const LOCAL: &str = "@local";

pub(super) fn is_local(host: &str) -> bool {
    cfg!(unix) && host == LOCAL
}

pub(super) const SCHEMA: &str = "
CREATE TABLE IF NOT EXISTS mossterm_display(
 id INTEGER PRIMARY KEY CHECK(id=1), layout TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS mossterm_theme(
 id INTEGER PRIMARY KEY AUTOINCREMENT, metadata TEXT NOT NULL, photo BLOB
);
CREATE TABLE IF NOT EXISTS mossterm_theme_favorite(
 scene TEXT PRIMARY KEY NOT NULL
);
CREATE TABLE IF NOT EXISTS mossterm_target(
 id INTEGER PRIMARY KEY AUTOINCREMENT, host TEXT NOT NULL, root TEXT NOT NULL,
 recent INTEGER NOT NULL, auto_collapse INTEGER NOT NULL DEFAULT 0,
 slot TEXT NOT NULL UNIQUE DEFAULT (lower(hex(randomblob(16)))),
 persistent INTEGER NOT NULL DEFAULT 0, wechat INTEGER NOT NULL DEFAULT 0,
 UNIQUE(host,root)
);
CREATE TABLE IF NOT EXISTS mossterm_terminal_names(
 slot TEXT NOT NULL REFERENCES mossterm_target(slot) ON DELETE CASCADE,
 lane INTEGER NOT NULL CHECK(lane BETWEEN 0 AND 31), name TEXT NOT NULL,
 PRIMARY KEY(slot,lane)
);
CREATE TABLE IF NOT EXISTS mossterm_tree_layout(
 binding INTEGER NOT NULL, host TEXT NOT NULL, root TEXT NOT NULL, layout TEXT NOT NULL,
 PRIMARY KEY(binding,host,root)
);
CREATE TRIGGER IF NOT EXISTS mossterm_tree_forget AFTER DELETE ON mossterm_target
 BEGIN DELETE FROM mossterm_tree_layout WHERE binding=-OLD.id; END;
CREATE TRIGGER IF NOT EXISTS mossterm_tree_project_delete AFTER DELETE ON project
 BEGIN DELETE FROM mossterm_tree_layout WHERE binding=OLD.id; END;
";

fn targets(db: &Connection) -> Result<Vec<Value>> {
    let mut query = db.prepare("SELECT -id,host,root,auto_collapse FROM mossterm_target
                                WHERE host<>? OR ? ORDER BY recent DESC")?;
    let rows = query.query_map(params![LOCAL,cfg!(unix)], |row| {
        let host: String = row.get(1)?;
        let local = is_local(&host);
        let name = if local { "本机" } else { host.as_str() };
        Ok(json!({"id":row.get::<_,i64>(0)?, "host":host, "name":name, "local_shell":local,
                  "root":row.get::<_,String>(2)?, "has_nas":false,
                  "terminal_auto_collapse":row.get::<_,bool>(3)?}))
    })?;
    Ok(rows.collect::<rusqlite::Result<Vec<_>>>()?)
}

// Always verify the directory before the transaction. Reconnecting keeps the same slot
// and tab names; after a forget, AUTOINCREMENT makes old windows fail closed.
fn remember(db: &Connection, host: &str, root: &str, page: Value) -> Result<Value> {
    let tx = db.unchecked_transaction()?;
    tx.execute("INSERT INTO mossterm_target(host,root,recent)
                VALUES(?,?,(SELECT coalesce(max(recent),0)+1 FROM mossterm_target))
                ON CONFLICT(host,root) DO UPDATE SET recent=excluded.recent", params![host, root])?;
    let list = targets(&tx)?;
    tx.commit()?;
    Ok(json!({"targets":list,"target":list.first(),"page":page}))
}

// The only file references accepted for reopening are visible paths relative
// to the verified directory. Sessions are slot numbers, never commands.
fn valid_file(path: &str) -> bool {
    path.len() <= 4096 && !path.chars().any(char::is_control)
        && path.split('/').all(|p| !p.is_empty() && !p.starts_with('.'))
}

// Stored separately from the open tab tree so closing a document cannot
// reopen it. No document text, heading labels, URLs or scripts are accepted.
fn valid_reading(value: &Value) -> bool {
    let Some(items) = value.as_object() else { return false };
    items.len() <= 24 && value.to_string().len() <= 24576 && items.iter().all(|(key, state)| {
        key.strip_prefix("f:").is_some_and(valid_file)
            && state.as_object().is_some_and(|o| o.len() == 7)
            && state["open"].is_boolean() && state["pinned"].is_boolean()
            && state["folded"].as_array().is_some_and(|ids| ids.len() <= 256 &&
                ids.iter().all(|id| id.as_u64().is_some_and(|n| n <= 1_000_000)))
            && state["index"].as_u64().is_some_and(|i| i <= 1_000_000)
            && state["page"].as_u64().is_some_and(|n| (1..=1_000_000).contains(&n))
            && state["top"].as_u64().is_some_and(|n| n <= 33_554_432)
            && state["offset"].as_i64().is_some_and(|n| (-33_554_432..=33_554_432).contains(&n))
    })
}

fn valid_deck(value: &Value) -> bool {
    use std::collections::HashSet;
    fn visit(n: &Value, depth: usize, ids: &mut HashSet<String>) -> bool {
        let Some(fields) = n.as_object() else { return false };
        if depth > 9 { return false; }
        if let Some(tabs) = n["tabs"].as_array() {
            return fields.len() == 2 && !tabs.is_empty() && tabs.contains(&n["active"]) &&
                tabs.iter().all(|raw| {
                    let Some(id) = raw.as_str() else { return false };
                    let valid = match id.strip_prefix("f:") {
                        Some(path) => valid_file(path),
                        None => id == "start" || id.get(1..).is_some_and(|v| {
                            v.parse::<usize>().is_ok_and(|k| k.to_string() == v && match id.as_bytes()[0] {
                                b's' => (1..=super::TERMINAL_LIMIT).contains(&k),
                                b'c' => k < super::TERMINAL_LIMIT,
                                _ => false,
                            })
                        }),
                    };
                    valid && ids.insert(id.to_owned())
                });
        }
        fields.len() == 4 && matches!(n["axis"].as_str(), Some("x" | "y")) &&
            n["ratio"].as_f64().is_some_and(|r| (0.05..=0.95).contains(&r)) &&
            visit(&n["a"], depth + 1, ids) && visit(&n["b"], depth + 1, ids)
    }
    let mut ids = HashSet::new();
    if value.to_string().len() > 32768 || !visit(&value["tree"], 0, &mut ids) { return false; }
    let session = |s: &String| s.starts_with('c') || s.starts_with('s') && s != "start";
    let count = ids.iter().filter(|s| session(s)).count();
    let Some(order) = value["order"].as_array() else { return false };
    let Some(zoom) = value["zoom"].as_object() else { return false };
    // Older snapshots contain only the tree. An optional document strip
    // may only permute that exact set of already-validated relative paths.
    let explicit = value.get("documents");
    if let Some(raw) = explicit {
        let Some(tabs) = raw.as_array() else { return false };
        let mut seen = HashSet::new();
        if tabs.len() != ids.iter().filter(|s| s.starts_with("f:")).count() ||
            !tabs.iter().all(|v| v.as_str().is_some_and(|s|
                s.starts_with("f:") && ids.contains(s) && seen.insert(s))) {
            return false;
        }
    }
    value.as_object().is_some_and(|obj| obj.len() == 5 + usize::from(explicit.is_some())) &&
        value["focus"].as_str().is_some_and(|s| ids.contains(s)) && value["solo"].is_boolean() &&
        count <= super::TERMINAL_LIMIT && (count == 0) == ids.contains("start") &&
        ids.iter().filter(|s| s.starts_with("f:")).count() <= 16 &&
        order.len() == count && order.iter().all(|v| v.as_str().is_some_and(|s| {
            ids.get(s).is_some_and(session) && order.iter().filter(|x| *x == v).count() == 1
        })) && zoom.iter().all(|(id, v)| id.starts_with("f:") && ids.contains(id)
            && v.as_f64().is_some_and(|x| (0.4..=3.1).contains(&x)))
}

// WebView and browser origins use a random port on each launch. Store display
// preferences with the verified local binding, never on the research server.
fn tree_layout(db: &Connection, obj: &Value) -> Result<Value> {
    let tx = Transaction::new_unchecked(db, TransactionBehavior::Immediate)?;
    let (host, root) = terminal::binding(&tx, obj).map_err(bad)?;
    let id = obj["project"].as_i64().ok_or_else(|| bad("无效的工作目录"))?;
    let stored: Option<String> = tx.query_row(
        "SELECT layout FROM mossterm_tree_layout WHERE binding=? AND host=? AND root=?",
        params![id, host, root], |row| row.get(0),
    ).optional()?;
    let mut layout: Value = stored.and_then(|s| serde_json::from_str(&s).ok())
        .filter(Value::is_object).unwrap_or_else(|| json!({}));
    if let Some(patch) = obj.get("layout") {
        let fields = patch.as_object().ok_or_else(|| bad("文件树设置无效"))?;
        for (name, value) in fields {
            let valid = match name.as_str() {
                "visible" | "follow" => value.is_boolean(),
                "workRatio" => value.as_u64().is_some_and(|n| (10..=90).contains(&n)),
                "outlineWidth" => value.is_null() || value.as_u64().is_some_and(|n| (170..=500).contains(&n)),
                "deck" => valid_deck(value),
                "reading" => valid_reading(value),
                "width" => value.is_null() || value.as_u64().is_some_and(|w| (190..=560).contains(&w)),
                "favorites" => value.as_array().is_some_and(|rows| rows.len() <= 24 &&
                    rows.iter().all(|v| v.as_str().is_some_and(|s| s.len() <= 4096 &&
                        !s.chars().any(char::is_control) && s.split('/').all(|part|
                            !part.is_empty() && !part.starts_with('.'))))),
                _ => false,
            };
            if !valid { return Err(bad("请检查文件树设置或收藏路径")); }
            layout[name.as_str()] = value.clone();
        }
        let encoded = layout.to_string();
        if encoded.len() > 65536 + layout.get("reading").map_or(0, |v| v.to_string().len() + 12) { return Err(bad("收藏路径过长，请减少收藏")); }
        tx.execute("INSERT INTO mossterm_tree_layout(binding,host,root,layout) VALUES(?,?,?,?)
            ON CONFLICT(binding,host,root) DO UPDATE SET layout=excluded.layout",
            params![id, host, root, encoded])?;
    }
    tx.commit()?;
    Ok(layout)
}

fn read_display(db: &Connection) -> Result<Value> {
    let raw: Option<String> = db.query_row(
        "SELECT layout FROM mossterm_display WHERE id=1", [], |row| row.get(0),
    ).optional()?;
    Ok(raw.and_then(|s| serde_json::from_str::<Value>(&s).ok())
        .filter(Value::is_object).unwrap_or_else(|| json!({})))
}

// Device-wide presentation settings. Only allow known controls and opaque
// connection IDs. Never persist a PTY handle, command, credential or file body.
fn display(db: &Connection, obj: &Value) -> Result<Value> {
    let tx = Transaction::new_unchecked(db, TransactionBehavior::Immediate)?;
    let mut layout = read_display(&tx)?;
    if let Some(patch) = obj.get("layout") {
        let entries = patch.as_object().ok_or_else(|| bad("布局设置无效"))?;
        for (name, value) in entries {
            let valid = match name.as_str() {
                "top" | "rail" | "restoreLayout" | "workspaceForest" | "backgroundGlobal"
                    | "followScene" | "terminalBoldDirectories" => value.is_boolean(),
                "terminalTone" => matches!(value.as_str(), Some("theme" | "pine" | "light")),
                "terminalSize" => matches!(value.as_str(), Some("small" | "auto" | "large")),
                "terminalFont" => matches!(value.as_str(), Some("jetbrains" | "cascadia" | "plex" | "source" | "fira")),
                "terminalFontSize" => matches!(value.as_u64(), Some(12..=22)),
                "terminalLineHeight" => matches!(value.as_u64(), Some(120 | 135 | 155)),
                "readerSize" => value.as_u64().is_some_and(|n| (13..=24).contains(&n)),
                "readerSerif" => value.is_boolean(),
                "readerSpacing" => matches!(value.as_u64(), Some(160 | 185 | 210)),
                "readerWidth" => matches!(value.as_u64(), Some(36 | 47 | 68)),
                "scene" => themes::exists(&tx, value)?,
                "art" => themes::valid_art(value),
                "forestMode" => themes::valid_light(value),
                "strength" | "terminalArtwork" => value.as_u64().is_some_and(|n| n <= 100),
                "background" => matches!(value.as_str(), Some("off" | "ridge" | "wave")),
                "tools" | "hiddenTools" => value.as_array().is_some_and(|v| v.len() <= 8 &&
                    v.iter().all(|t| matches!(t.as_str(), Some("spaces" | "files" | "search" |
                        "sessions" | "codex" | "appearance" | "settings")))),
                "order" | "hiddenSpaces" => value.as_array().is_some_and(|v| v.len() <= 256 &&
                    v.iter().all(|id| id.as_i64().is_some_and(|n| n < 0))),
                _ => false,
            };
            if !valid { return Err(bad("布局选项无效")); }
            layout[name.as_str()] = value.clone();
        }
        tx.execute("INSERT INTO mossterm_display(id,layout) VALUES(1,?)
                    ON CONFLICT(id) DO UPDATE SET layout=excluded.layout", [layout.to_string()])?;
    }
    tx.commit()?;
    Ok(layout)
}

fn run(db: &Connection, obj: &Value) -> Result<Value> {
    let action = obj["action"].as_str().ok_or_else(|| bad("缺少连接操作"))?;
    match action {
        "display" => return display(db, obj),
        "themes" => return themes::list(db),
        "theme-image" => return themes::image(db, obj),
        "theme-save" => return themes::save(db, obj),
        "theme-favorite" => return themes::favorite(db, obj),
        "theme-delete" => return themes::delete(db, obj),
        "tree-layout" => return tree_layout(db, obj),
        "list" => {
            let home = if cfg!(unix) { std::env::var("HOME").unwrap_or_default() } else { String::new() };
            return Ok(json!({"targets":targets(db)?, "local_supported":cfg!(unix), "home":home}));
        }
        "local" => {
            if !is_local(LOCAL) { return Err(bad("当前系统不支持本机终端。")); }
            let root = super::field(obj, "root", 4096, false)?;
            if !root.starts_with('/') || root.contains('\0') {
                return Err(bad("请填写本机的绝对目录。"));
            }
            // Resolve macOS's /tmp and /var aliases once, before saving a binding.
            let path = std::fs::canonicalize(root).map_err(|_| bad("无法访问本机目录。"))?;
            let root = path.to_str().filter(|s| s.chars().count() <= 4096 && path.is_dir())
                .ok_or_else(|| bad("请检查本机目录和路径长度。"))?;
            let page = directory::read_page(LOCAL, root, &json!([]), 0)?;
            return remember(db, LOCAL, root, page);
        }
        "connect" => {
            let (host, root, page) = directory::verified_root(obj)?;
            return remember(db, host, root, page);
        }
        "tree" | "settings" | "forget" => (),
        _ => return Err(bad("未知的连接操作")),
    }
    let id = obj["project"].as_i64().filter(|id| *id < 0).ok_or_else(|| bad("请选择独立连接"))?;
    if action == "tree" {
        let (host, root) = terminal::binding(db, obj).map_err(bad)?;
        let page = directory::tree_page(&host, &root, obj)?;
        terminal::binding(db, obj).map_err(bad)?;
        return Ok(page);
    }
    let tx = Transaction::new_unchecked(db, TransactionBehavior::Immediate)?;
    terminal::binding(&tx, obj).map_err(bad)?;
    let result = if action == "forget" {
        // Never strand an active approval relay by discarding its local slot.
        if tx.execute("DELETE FROM mossterm_target WHERE id=-? AND wechat=0", [id])? == 0 {
            return Err(bad("请先在终端设置中停用这个连接的微信审批，再移除连接。"));
        }
        json!({"targets":targets(&tx)?})
    } else {
        let mut saved = preferences::update_terminal(&tx, obj)?;
        if let Some(value) = obj.get("auto_collapse") {
            let auto = value.as_bool().ok_or_else(|| bad("无效的终端收起设置"))?;
            tx.execute("UPDATE mossterm_target SET auto_collapse=? WHERE id=-?", params![auto,id])?;
            saved.insert("auto_collapse".into(), Value::Bool(auto));
        }
        if saved.is_empty() { return Err(bad("缺少终端设置")); }
        Value::Object(saved)
    };
    tx.commit()?;
    Ok(result)
}

pub(super) async fn handle(app: App, body: &[u8]) -> Result<Response> {
    let obj: Value = serde_json::from_slice(body).map_err(|_| bad("连接请求无效"))?;
    // Only a user-saved wallpaper can contain an encoded photo.
    if body.len() > 128 * 1024 && obj["action"] != "theme-save" {
        return Err(bad("文件请求过大"));
    }
    let _permit = app.slots.clone().try_acquire_owned().map_err(|_| bad("请稍后重试"))?;
    let _serial = if obj["action"] == "forget" {
        Some(super::mobile::SAVE.lock().await)
    } else { None };
    let result = tokio::task::spawn_blocking(move || run(&connection(&app.db)?, &obj))
        .await.map_err(internal)??;
    Ok(json_response(StatusCode::OK, result))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn reading_preferences_have_no_content_and_require_safe_paths() {
        let mut prefs = json!({"f:doc/report.md":{"open":true,"pinned":false,"index":9,
            "page":1,"folded":[1,7],"offset":-25,"top":680}});
        assert!(valid_reading(&prefs));
        let entry = prefs["f:doc/report.md"].clone();
        assert!(!valid_reading(&json!({"f:../report.md":entry})));
        assert!(!valid_reading(&json!({"f:.hidden/notes":entry})));
        for (field, bad) in [("offset", json!(33554433)), ("open", json!("yes")),
                             ("folded", json!([1,"text"])), ("page", json!(0)), ("body", json!("draft"))] {
            prefs["f:doc/report.md"] = entry.clone();
            prefs["f:doc/report.md"][field] = bad;
            assert!(!valid_reading(&prefs));
        }
    }

    #[test]
    fn deck_schema_never_stores_script_contents_or_commands() {
        let mut deck = json!({"tree":{"axis":"x","ratio":0.45,
            "a":{"tabs":["s1","c0"],"active":"c0"},
            "b":{"tabs":["f:results/plot.pdf"],"active":"f:results/plot.pdf"}},
            "order":["s1","c0"],"focus":"s1","solo":false,"zoom":{"f:results/plot.pdf":1.25}});
        assert!(valid_deck(&deck));
        for bad in [json!("f:../secret"),json!("f:/tmp/report"),json!("f:dir/.hidden"),json!("s2"),json!(""),json!("c0")] {
            let mut altered = deck.clone();
            altered["tree"]["b"] = json!({"tabs":[bad],"active":bad});
            altered["zoom"] = json!({});
            assert!(!valid_deck(&altered));
        }
        deck["documents"] = json!(["f:results/plot.pdf"]);
        assert!(valid_deck(&deck));
        for invalid in [json!(["s1"]), json!([]), json!(["f:../secret"]), json!(null)] {
            let mut altered = deck.clone();
            altered["documents"] = invalid;
            assert!(!valid_deck(&altered));
        }
        deck["tree"]["a"]["command"] = json!("echo unexpected");
        assert!(!valid_deck(&deck));
    }

    fn database() -> Connection {
        let db = Connection::open_in_memory().unwrap();
        db.execute_batch("PRAGMA foreign_keys=ON").unwrap();
        db.execute_batch(crate::SCHEMA).unwrap();
        db.execute_batch(SCHEMA).unwrap();
        db.execute_batch(include_str!("../mosslab/research.sql")).unwrap();
        db
    }

    #[test]
    fn display_settings_merge_with_appearance_and_reject_unknown_controls() {
        let db = database();
        let save = |layout| run(&db, &json!({"action":"display","layout":layout}));
        assert!(save(json!({"rail":false,"tools":["files","spaces"],"order":[-3,-1]})).is_ok());
        assert!(save(json!({"strength":42,"background":"wave"})).is_ok());
        assert!(save(json!({"terminalTone":"pine","terminalSize":"auto","readerSize":17,
                           "readerSerif":true,"readerWidth":47,"readerSpacing":185})).is_ok());
        for patch in [json!({"terminalTone":"blue"}),json!({"terminalSize":13}),
                      json!({"readerSize":25}),json!({"readerSerif":1}),json!({"readerWidth":400}),
                      json!({"readerSpacing":185.3}),json!({"workRatio":70}),json!({"strength":101}),json!({"tools":["unknown"]}),json!({"order":[1]}),
                      json!({"rail":true,"command":"invalid"})] {
            assert!(save(patch).is_err());
        }
        let prefs = run(&db, &json!({"action":"display"})).ok().unwrap();
        assert_eq!(prefs["readerSize"], 17);
        assert_eq!(prefs["terminalTone"], "pine");
        assert_eq!(prefs["rail"], false);
        assert_eq!(prefs["strength"], 42);
        assert_eq!(prefs["order"], json!([-3,-1]));
    }

    #[test]
    fn terminal_typography_is_device_wide_and_does_not_overwrite_scene_or_reader() {
        let db = database();
        let save = |layout| run(&db, &json!({"action":"display", "layout":layout}));
        let initial = json!({"terminalTone":"light", "terminalSize":"large", "strength":54, "readerSize":19});
        assert!(save(initial).is_ok());
        for font in ["jetbrains", "cascadia", "plex", "source", "fira"] {
            assert!(save(json!({"terminalFont":font})).is_ok());
        }
        for (size, height, art) in [(12, 120, 0), (22, 155, 100), (16, 135, 76)] {
            assert!(save(json!({"terminalFontSize":size, "terminalLineHeight":height,
                                "terminalArtwork":art, "terminalBoldDirectories":false})).is_ok());
        }
        let expected = json!({"terminalTone":"light", "terminalSize":"large", "strength":54,
                              "readerSize":19, "terminalFont":"fira", "terminalFontSize":16,
                              "terminalLineHeight":135, "terminalArtwork":76, "terminalBoldDirectories":false});
        for patch in [
            json!({"terminalFont":"Arial"}), json!({"terminalFont":null}),
            json!({"terminalFontSize":11}), json!({"terminalFontSize":23}), json!({"terminalFontSize":15.5}),
            json!({"terminalLineHeight":130}), json!({"terminalLineHeight":"135"}),
            json!({"terminalArtwork":-1}), json!({"terminalArtwork":101}),
            json!({"strength":0, "terminalBoldDirectories":1}),
        ] {
            assert!(save(patch).is_err());
        }
        assert_eq!(read_display(&db).ok().unwrap(), expected);
    }

    fn theme_request() -> Value {
        json!({"action":"theme-save","name":"海风","scene":"sea","mode":"colors","art":"ink",
               "theme":"scene","strength":48,"forestMode":"natural","image":"",
               "palette":["#aabbcc","#ddeeff","#123456","#6789AB","#FFFFFF"]})
    }

    #[test]
    fn themes_keep_photos_out_of_list_and_forget_deleted_ids() {
        let db = database();
        let mut request = theme_request();
        request["mode"] = json!("art");
        request["image"] = json!("data:image/jpeg;base64,/9j/4AAC/9k=");
        request["command"] = json!("unrelated");
        let id = run(&db, &request).ok().unwrap()["id"].clone();
        let photo = json!({"action":"theme-image","id":id});
        assert_eq!(run(&db, &photo).ok().unwrap()["image"], request["image"]);
        for scene in [json!("stars"), id.clone(), id.clone()] {
            assert!(run(&db, &json!({"action":"theme-favorite","id":scene,"favorite":true})).is_ok());
        }
        let list = || run(&db, &json!({"action":"themes"})).ok().unwrap();
        let catalog = list();
        assert_eq!(catalog["saved"][0]["id"], id);
        assert_eq!(catalog["saved"][0]["palette"], request["palette"]);
        assert!(catalog["saved"][0].get("image").is_none());
        assert!(catalog["saved"][0].get("command").is_none());
        assert_eq!(catalog["favorites"], json!([id,"stars"]));

        let select = json!({"action":"display","layout":{"scene":id,"art":"print","followScene":true,
                                                        "forestMode":"base","rail":false}});
        assert!(run(&db, &select).is_ok());
        let delete = json!({"action":"theme-delete","id":id});
        db.execute_batch("CREATE TRIGGER refuse BEFORE UPDATE ON mossterm_display
                          BEGIN SELECT RAISE(ABORT,'unavailable'); END;").unwrap();
        assert!(run(&db, &delete).is_err());
        assert_eq!(list(), catalog);
        db.execute_batch("DROP TRIGGER refuse").unwrap();
        assert!(run(&db, &delete).is_ok());
        assert_eq!(list(), json!({"saved":[],"favorites":["stars"]}));
        assert_eq!(read_display(&db).ok().unwrap(),
                   json!({"scene":"forest","art":"print","followScene":true,"forestMode":"base","rail":false}));
        let next = run(&db, &theme_request()).ok().unwrap()["id"].clone();
        assert_ne!(next, id);
        assert_eq!(run(&db, &json!({"action":"theme-image","id":next})).ok().unwrap()["image"], "");
        assert!(run(&db, &photo).is_err());
        assert!(run(&db, &select).is_err());
        assert!(run(&db, &json!({"action":"theme-favorite","id":id,"favorite":true})).is_err());
    }

    #[test]
    fn themes_reject_invalid_palettes_photos_and_display_values() {
        let db = database();
        for (key, value) in [
            ("palette", json!(["#123456"])), ("palette", json!(["#000000","#aaaaaa","#555555","#abcdef","red"])),
            ("scene", json!("custom:1")), ("art", json!("url(photo)")), ("theme", json!("unknown")),
            ("strength", json!(101)), ("name", json!("  ")), ("mode", json!("original")),
            ("image", json!("data:image/jpeg;base64,/9j/4AAC/9k=")),
        ] {
            let mut request = theme_request();
            request[key] = value;
            assert!(run(&db, &request).is_err());
        }
        let mut request = theme_request();
        request["mode"] = json!("original");
        for photo in ["https://example.com/photo.jpg", "data:image/png;base64,iVBORw0KGgo=",
                      "data:image/jpeg;base64,/9j/", "data:image/jpeg;base64,invalid"] {
            request["image"] = json!(photo);
            assert!(run(&db, &request).is_err());
        }
        let padding = "A".repeat(crate::IMAGE_LIMIT * 4 / 3);
        request["image"] = json!(format!("data:image/jpeg;base64,/9j/{padding}/9k="));
        assert!(run(&db, &request).is_err());
        assert_eq!(run(&db, &json!({"action":"themes"})).ok().unwrap()["saved"], json!([]));
        for layout in [json!({"scene":"custom:0"}), json!({"scene":"custom:01"}), json!({"scene":"url(x)"}),
                       json!({"art":"invalid"}), json!({"followScene":"yes"})] {
            assert!(run(&db, &json!({"action":"display","layout":layout})).is_err());
        }
        assert!(run(&db, &json!({"action":"theme-delete","id":"forest"})).is_err());
        assert!(run(&db, &json!({"action":"theme-favorite","id":"forest","favorite":1})).is_err());
    }

    #[test]
    fn independent_connections_preserve_settings_and_reject_stale_windows() {
        let db = database();
        let open = |host: &str| remember(&db, host, "/data", json!({})).ok().unwrap();
        let t = open("lab")["target"].clone();
        let id = t["id"].as_i64().unwrap();
        assert!(id < 0);
        assert_eq!(db.query_row("SELECT count(*) FROM project", [], |r| r.get::<_,i64>(0)).unwrap(), 0);
        let mut request = json!({"action":"settings","project":id,"host":"lab","root":"/data",
                                 "auto_collapse":true,"figure_layout":"side"});
        let saved = run(&db, &request).ok().unwrap();
        assert_eq!(saved["figure_layout"], "side");
        assert_eq!(saved["auto_collapse"], true);
        open("other");
        let renewed = open("lab");
        assert_eq!(renewed["targets"].as_array().unwrap().len(), 2);
        assert_eq!(renewed["target"]["id"], id);
        assert_eq!(renewed["targets"][0]["terminal_auto_collapse"], true);
        request["action"] = json!("forget");
        request["root"] = json!("/wrong");
        assert!(run(&db, &request).is_err());
        request["root"] = json!("/data");
        request["project"] = json!(-id);
        assert!(run(&db, &request).is_err());
        request["project"] = json!(id);
        db.execute("UPDATE mossterm_target SET wechat=1", []).unwrap();
        assert!(run(&db, &request).is_err());
        db.execute("UPDATE mossterm_target SET wechat=0", []).unwrap();
        assert!(run(&db, &request).is_ok());
        assert_ne!(open("lab")["target"]["id"], id);
        assert!(terminal::binding(&db, &request).is_err());
    }

    #[test]
    fn tree_layout_is_scoped_and_separate_from_terminal_settings() {
        let db = database();
        let rec = remember(&db, "lab", "/data", json!({})).ok().unwrap();
        let id = &rec["target"]["id"];
        let mut q = json!({"action":"tree-layout", "project":id,"host":"lab","root":"/data"});
        assert_eq!(run(&db, &q).ok(), Some(json!({})));
        q["layout"] = json!({"visible":false,"favorites":["figures/plot 1.pdf"]});
        assert!(run(&db, &q).is_ok());
        q["layout"] = json!({"width":280,"workRatio":60,"outlineWidth":251});
        assert_eq!(run(&db, &q).ok().unwrap()["visible"], false);
        for bad in [json!({"workRatio":95}), json!({"workRatio":0}), json!({"outlineWidth":100}),
                    json!({"terminalTone":"pine"}), json!({"width":570}), json!({"follow":1}), json!({"favorites":["../elsewhere"]})] {
            q["layout"] = bad;
            assert!(run(&db, &q).is_err());
        }
        q.as_object_mut().unwrap().remove("layout");
        q["root"] = json!("/other");
        assert!(run(&db, &q).is_err());
        q["root"] = json!("/data");
        db.execute("INSERT INTO project VALUES(1,'P')", []).unwrap();
        db.execute("INSERT INTO project_directory VALUES(1,'lab','/data')", []).unwrap();
        q["project"] = json!(1);
        assert_eq!(run(&db, &q).ok(), Some(json!({})));
        q["project"] = id.clone();
        assert_eq!(run(&db, &q).ok().unwrap()["width"], 280);
        q["action"] = json!("forget");
        assert!(run(&db, &q).is_ok());
        assert_eq!(db.query_row("SELECT count(*) FROM mossterm_tree_layout", [], |r| r.get::<_,i64>(0)).unwrap(), 0);
    }

    #[test]
    fn local_marker_is_never_an_ssh_host_or_project() {
        let db = database();
        let mut request = json!({"action":"connect","project":1,"host":LOCAL,"root":"/data"});
        assert!(run(&db, &request).is_err());
        db.execute("INSERT INTO project VALUES(1,'P')", []).unwrap();
        db.execute("INSERT INTO project_directory VALUES(1,?,'/data')", [LOCAL]).unwrap();
        assert!(terminal::binding(&db, &request).is_err());
        assert!(directory::handle(&db, "/api/tree", &request).is_err());
        request["action"] = json!("local");
        request["root"] = json!("../relative");
        assert!(run(&db, &request).is_err());
        let data = remember(&db, LOCAL, "/data", json!({})).ok().unwrap();
        request["project"] = json!(-1);
        request["root"] = json!("/data");
        assert_eq!(terminal::binding(&db, &request).is_ok(), cfg!(unix));
        assert_eq!(data["targets"].as_array().unwrap().len(), if cfg!(unix) { 1 } else { 0 });
    }
}
