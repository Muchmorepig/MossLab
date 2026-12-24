//! Device-wide preferences, including settings available before creating a project.
use super::{
    bad, field, json_response, storage, Connection, OptionalExtension, Response, Result, StatusCode,
};
use rusqlite::{Transaction, TransactionBehavior};
use serde_json::{json, Map, Value};

pub(super) fn migrate(db: &Connection) -> rusqlite::Result<()> {
    // Serialize the column check and upgrade if two windows start together.
    let tx = Transaction::new_unchecked(db, TransactionBehavior::Immediate)?;
    let has_icons = tx.query_row(
        "SELECT EXISTS(SELECT 1 FROM pragma_table_info('app_preferences') WHERE name='nav_icons_only')",
        [],
        |row| row.get::<_, bool>(0),
    )?;
    if !has_icons {
        tx.execute_batch(
            "ALTER TABLE app_preferences ADD COLUMN nav_icons_only INTEGER NOT NULL
             DEFAULT 0 CHECK(nav_icons_only IN (0,1))",
        )?;
    }
    tx.commit()
}

// Both the landing page and an open project change these device-wide values.
// The caller's transaction also covers any other settings in the same request.
pub(super) fn update_terminal(db: &Connection, obj: &Value) -> Result<Map<String, Value>> {
    let mut saved = Map::new();
    if let Some(show) = obj.get("status_bar") {
        let bar = show.as_bool().ok_or_else(|| bad("无效的终端状态栏设置"))?;
        db.execute(
            "INSERT INTO terminal_settings(id,status_bar) VALUES(1,?)
                    ON CONFLICT(id) DO UPDATE SET status_bar=excluded.status_bar",
            [bar],
        )?;
        saved.insert("status_bar".into(), Value::Bool(bar));
    }
    if let Some(layout) = obj.get("figure_layout") {
        let layout = layout.as_str()
            .filter(|s| matches!(*s, "top" | "side" | "window"))
            .ok_or_else(|| bad("无效的图表预览布局"))?;
        db.execute(
            "INSERT INTO terminal_figure_settings(id,figure_layout) VALUES(1,?)
                    ON CONFLICT(id) DO UPDATE SET figure_layout=excluded.figure_layout",
            [layout],
        )?;
        saved.insert("figure_layout".into(), Value::String(layout.to_owned()));
    }
    Ok(saved)
}

pub(super) fn handle(db: &Connection, obj: &Value) -> Result<Response> {
    let tx = db.unchecked_transaction()?;
    if obj.get("location").is_some() {
        storage::update_default(&tx, obj)?;
    }
    if obj.get("theme").is_some() {
        let theme = field(obj, "theme", 16, false)?;
        if !matches!(theme, "auto" | "light" | "dark") {
            return Err(bad("不支持的外观设置"));
        }
        tx.execute(
            "INSERT INTO app_preferences(id,theme) VALUES(1,?)
                    ON CONFLICT(id) DO UPDATE SET theme=excluded.theme",
            [theme],
        )?;
    }
    if let Some(history) = obj.get("history") {
        let turns = history
            .as_i64()
            .filter(|n| matches!(*n, 0 | 1 | 3 | 6))
            .ok_or_else(|| bad("请选择有效的对话轮数"))?;
        tx.execute(
            "INSERT INTO app_preferences(id,history) VALUES(1,?)
                    ON CONFLICT(id) DO UPDATE SET history=excluded.history",
            [turns],
        )?;
    }
    if let Some(icons) = obj.get("nav_icons_only") {
        let icons = icons.as_bool().ok_or_else(|| bad("无效的导航栏显示设置"))?;
        tx.execute(
            "INSERT INTO app_preferences(id,nav_icons_only) VALUES(1,?)
                    ON CONFLICT(id) DO UPDATE SET nav_icons_only=excluded.nav_icons_only",
            [icons],
        )?;
    }
    update_terminal(&tx, obj)?;
    let (theme, history, nav_icons_only) = tx
        .query_row(
            "SELECT theme,history,nav_icons_only FROM app_preferences WHERE id=1",
            [],
            |row| Ok((row.get::<_, String>(0)?, row.get::<_, i64>(1)?, row.get::<_, bool>(2)?)),
        )
        .optional()?
        .unwrap_or(("auto".into(), 6, false));
    let bar = tx
        .query_row(
            "SELECT status_bar FROM terminal_settings WHERE id=1",
            [],
            |row| row.get::<_, bool>(0),
        )
        .optional()?
        .unwrap_or(true);
    let layout = tx
        .query_row(
            "SELECT figure_layout FROM terminal_figure_settings WHERE id=1",
            [],
            |row| row.get::<_, String>(0),
        )
        .optional()?
        .unwrap_or_else(|| "top".to_owned());
    let default = storage::default_location(&tx)?;
    tx.commit()?;
    Ok(json_response(
        StatusCode::OK,
        json!({"theme":theme,"history":history,"nav_icons_only":nav_icons_only,
               "status_bar":bar,"figure_layout":layout,"default_location":default}),
    ))
}
