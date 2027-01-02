//! A dedicated, authenticated WebSocket owns one SSH process and one remote PTY.
//! No terminal commands, output, or session credentials go to the project store.
use super::{connection, directory, local_request, App};
use axum::{
    extract::{
        ws::{Message, WebSocket, WebSocketUpgrade},
        State,
    },
    http::{header, HeaderMap, StatusCode},
    response::Response,
};
use serde_json::{json, Value};
use std::{path::Path, process::Stdio, time::Duration};
use tokio::{
    io::{AsyncReadExt, AsyncWriteExt},
    process::{ChildStdin, ChildStdout, Command},
    time::{sleep, timeout, Instant},
};

const PTY: &[u8] = concat!(
    include_str!("../mosslab/workspace.py"), "\n",
    include_str!("../mosslab/tmux_control.py"), "\n",
    include_str!("../mosslab/shell_hooks.py"), "\n",
    include_str!("../mosslab/cli_foreground.py"), "\n",
    include_str!("../mosslab/remote_pty.py")
).as_bytes();
const SCRIPT_PTY: &[u8] = concat!(
    include_str!("../mosslab/read_remote_file.py"),
    "\n",
    include_str!("../mosslab/script_file.py"),
    "\n",
    include_str!("../mosslab/remote_pty.py")
).as_bytes();
const CODEX_STATUS: &[u8] = include_bytes!("../mosslab/codex_status.py");
const WINDOW: usize = 256 * 1024;
// Control messages are separate from the raw PTY stream in both directions.
const CONTROL: u32 = 1 << 31;
const HISTORY_LIMIT: usize = 1024 * 1024;
// The relay uses UTF-8 JSON. Escaping quotes, backslashes, tabs and newlines
// can double the text byte count. Optional styles must fit in the same frame.
const HISTORY_FRAME: usize = 2 * HISTORY_LIMIT + 128;
const WAIT: Duration = Duration::from_secs(20);
const CONNECTION: &str = "SSH 连接失败。请核对主机指纹、密钥或 agent，并检查远端 Python 3。";
const LOST: &str = "SSH 连接已中断，请检查网络后重新连接。";
const INVALID: &str = "终端请求无效。";
type Result<T> = std::result::Result<T, &'static str>;

pub(super) fn asset(path: &str) -> Option<(&'static str, &'static [u8])> {
    let js = "text/javascript; charset=utf-8";
    let css = "text/css; charset=utf-8";
    Some(match path {
        "/mobile.js" => (js, include_bytes!("../mosslab/mobile.js")),
        "/mobile.css" => (css, include_bytes!("../mosslab/mobile.css")),
        "/qrcode.js" => (js, include_bytes!("../target/mosslab-web/qrcode.js")),
        "/terminal-panes.js" => (js, include_bytes!("../mosslab/terminal-panes.js")),
        "/cli-activity.js" => (js, include_bytes!("../mosslab/cli-activity.js")),
        "/conversation-reader.js" => (js, include_bytes!("../mosslab/conversation-reader.js")),
        "/conversation-reader.css" => (css, include_bytes!("../mosslab/conversation-reader.css")),
        "/terminal.js" => (js, include_bytes!("../mosslab/terminal.js")),
        "/codex-center.js" => (js, include_bytes!("../mosslab/codex-center.js")),
        "/codex-center.css" => (css, include_bytes!("../mosslab/codex-center.css")),
        "/terminal.css" => (css, include_bytes!("../mosslab/terminal.css")),
        "/terminal-appearance.css" => (css, include_bytes!("../mosslab/terminal-appearance.css")),
        "/terminal-appearance.js" => (js, include_bytes!("../mosslab/terminal-appearance.js")),
        "/fonts/P0.woff2" => ("font/woff2", include_bytes!("../mosslab/fonts/P0.woff2")),
        "/fonts/P1.woff2" => ("font/woff2", include_bytes!("../mosslab/fonts/P1.woff2")),
        "/fonts/P2-400.woff2" => ("font/woff2", include_bytes!("../mosslab/fonts/P2-400.woff2")),
        "/fonts/P2-600.woff2" => ("font/woff2", include_bytes!("../mosslab/fonts/P2-600.woff2")),
        "/fonts/P3.woff2" => ("font/woff2", include_bytes!("../mosslab/fonts/P3.woff2")),
        "/fonts/P4.woff2" => ("font/woff2", include_bytes!("../mosslab/fonts/P4.woff2")),
        "/fonts/font-licenses.txt" => (
            "text/plain; charset=utf-8",
            include_bytes!("../mosslab/fonts/font-licenses.txt"),
        ),
        "/figure-links.js" => (js, include_bytes!("../mosslab/figure-links.js")),
        "/figure-review.js" => (js, include_bytes!("../mosslab/figure-review.js")),
        "/figure-window.js" => (js, include_bytes!("../mosslab/figure-window.js")),
        "/figure-window.html" => ("text/html; charset=utf-8", include_bytes!("../mosslab/figure-window.html")),
        "/figure-review.css" => (css, include_bytes!("../mosslab/figure-review.css")),
        "/figure-crop.js" => (js, include_bytes!("../mosslab/figure-crop.js")),
        "/figure-crop.css" => (css, include_bytes!("../mosslab/figure-crop.css")),
        "/figure-tiff.js" => (js, include_bytes!("../mosslab/figure-tiff.js")),
        "/utif.js" => (js, include_bytes!("../target/mosslab-web/utif.js")),
        "/pako.js" => (js, include_bytes!("../target/mosslab-web/pako.js")),
        "/utif-LICENSE.txt" => ("text/plain", include_bytes!("../target/mosslab-web/utif-LICENSE.txt")),
        "/pako-LICENSE.txt" => ("text/plain", include_bytes!("../target/mosslab-web/pako-LICENSE.txt")),
        "/xterm.js" => (js, include_bytes!("../target/mosslab-web/xterm.js")),
        "/xterm.css" => (css, include_bytes!("../target/mosslab-web/xterm.css")),
        "/addon-fit.js" => (js, include_bytes!("../target/mosslab-web/addon-fit.js")),
        "/xterm-LICENSE.txt" => (
            "text/plain",
            include_bytes!("../target/mosslab-web/xterm-LICENSE.txt"),
        ),
        "/fit-LICENSE.txt" => (
            "text/plain",
            include_bytes!("../target/mosslab-web/fit-LICENSE.txt"),
        ),
        _ => return None,
    })
}

pub(super) async fn upgrade(
    State(app): State<App>,
    headers: HeaderMap,
    ws: WebSocketUpgrade,
) -> std::result::Result<Response, StatusCode> {
    let ws = ws.protocols([format!("mosslab.{}", app.terminal_key)]);
    if !headers.contains_key(header::ORIGIN)
        || !local_request(&headers, app.port)
        || ws.selected_protocol().is_none()
    {
        return Err(StatusCode::FORBIDDEN);
    }
    let permit = app
        .terminals
        .clone()
        .try_acquire_owned()
        .map_err(|_| StatusCode::TOO_MANY_REQUESTS)?;
    Ok(ws
        .max_frame_size(65536)
        .max_message_size(65536)
        .on_upgrade(move |mut socket| async move {
            let _permit = permit;
            let result = session(&mut socket, app).await;
            let status = match result {
                Ok(code) => json!({"exit":code}),
                Err(reason) => json!({"error":reason}),
            };
            // A final parse ACK may still be in flight. Dropping a TCP socket
            // with unread data can reset it before the exit status is delivered.
            let _ = timeout(Duration::from_secs(3), async {
                socket
                    .send(Message::Text(status.to_string().into()))
                    .await?;
                socket.send(Message::Close(None)).await?;
                while let Some(Ok(message)) = socket.recv().await {
                    if matches!(message, Message::Close(_)) {
                        break;
                    }
                }
                Ok::<_, axum::Error>(())
            })
            .await;
        }))
}

fn dimensions(v: &Value) -> Result<(u16, u16)> {
    let rows = v["rows"]
        .as_u64()
        .filter(|n| (2..=300).contains(n))
        .ok_or(INVALID)?;
    let cols = v["cols"]
        .as_u64()
        .filter(|n| (2..=500).contains(n))
        .ok_or(INVALID)?;
    Ok((rows as u16, cols as u16))
}

pub(super) fn target(db: &Path, request: &Value) -> Result<(String, String)> {
    let db = connection(db).map_err(|_| "无法读取终端设置。")?;
    binding(&db, request)
}

pub(super) fn binding(db: &super::Connection, request: &Value) -> Result<(String, String)> {
    let project = request["project"].as_i64().filter(|n| *n != 0).ok_or(INVALID)?;
    let query = if project < 0 {
        "SELECT host,root FROM mossterm_target WHERE id=-?"
    } else {
        "SELECT host,root FROM project_directory WHERE project=?"
    };
    let (host, root): (String, String) = db
        .query_row(
            query,
            [project],
            |r| Ok((r.get(0)?, r.get(1)?)),
        )
        .map_err(|_| if project < 0 { "独立连接已移除，请重新连接。" } else { "请先关联服务器目录。" })?;
    // Only a verified, saved binding may supply the destination. Reject stale
    // views if another window has since bound the project to a different host.
    if !(directory::valid_host(&host) || (project < 0 && super::mossterm::is_local(&host)))
        || !root.starts_with('/')
        || root.contains('\0')
        || root.chars().count() > 4096
        || request["host"] != host
        || request["root"] != root
    {
        return Err("课题目录已更改或无效，请重新打开课题并检查服务器设置。");
    }
    Ok((host, root))
}

pub(super) async fn codex_status(app: App, body: &[u8]) -> super::Result<Response> {
    let request: Value = serde_json::from_slice(body).map_err(|_| super::bad(INVALID))?;
    let _permit = app.slots.clone().try_acquire_owned().map_err(|_| super::bad("请稍后重试"))?;
    let (host, root) = tokio::task::spawn_blocking(move || target(&app.db, &request))
        .await.map_err(super::internal)?.map_err(super::bad)?;
    let available = timeout(Duration::from_secs(7), probe_codex(&host, &root))
        .await.ok().flatten();
    Ok(super::json_response(StatusCode::OK, json!({"available":available})))
}

// Only a complete reply from a successful SSH session can disable the launcher.
// Never treat a connection error, shell banner or failed startup as "missing".
async fn probe_codex(host: &str, root: &str) -> Option<bool> {
    let mut child = Command::from(super::local_terminal::relay(host, CODEX_STATUS.len(), true))
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .kill_on_drop(true)
        .spawn().ok()?;
    let mut tx = child.stdin.take()?;
    let mut rx = child.stdout.take()?.take(10);
    let config = json!({"root":root});
    tx.write_all(CODEX_STATUS).await.ok()?;
    tx.write_all(format!("{config}\n").as_bytes()).await.ok()?;
    drop(tx);
    let mut bytes = Vec::new();
    rx.read_to_end(&mut bytes).await.ok()?;
    let available = match bytes.as_slice() {
        b"MLCODEX1\n" => true,
        b"MLCODEX0\n" => false,
        _ => return None,
    };
    child.wait().await.ok()?.success().then_some(available)
}

pub(super) fn valid_instance(id: &str) -> bool {
    id.len() <= 100 && id.split('-').count() == 4
        && id.split('-').all(|part| !part.is_empty() && part.bytes().all(|c| c.is_ascii_digit()))
}

async fn session(socket: &mut WebSocket, app: App) -> Result<i32> {
    let Some(Ok(Message::Text(hello))) = timeout(WAIT, socket.recv()).await.map_err(|_| INVALID)?
    else {
        return Err(INVALID);
    };
    let v: Value = serde_json::from_str(&hello).map_err(|_| INVALID)?;
    let (rows, cols) = dimensions(&v)?;
    let mode = match v["mode"].as_str() {
        Some("shell") => "shell",
        Some("codex") => "codex",
        Some("resume") => "resume",
        Some("fork") => "fork",
        _ => return Err(INVALID),
    };
    let lane = match v.get("lane") {
        None => 0,
        Some(n) => n.as_u64().filter(|n| *n < super::TERMINAL_LIMIT as u64).ok_or(INVALID)?,
    };
    let intent = match v.get("intent").map(Value::as_str) {
        None | Some(Some("auto")) => "auto",
        Some(Some("attach")) => "attach",
        Some(Some("new")) => "new",
        _ => return Err(INVALID),
    };
    let thread = match &v["thread"] {
        Value::Null => None,
        Value::String(id) if super::codex_sessions::valid_thread(id) => Some(id.clone()),
        _ => return Err(INVALID),
    };
    let shell_first = v["shellFirst"] == true && v.get("script").is_none();
    let instance = v["instance"].as_str().filter(|s| valid_instance(s)).map(str::to_owned);
    if (mode == "shell" && !shell_first && (lane != 0 || intent != "auto"))
        || (shell_first && intent == "attach" && instance.is_none())
        || (shell_first && mode == "codex" && intent != "attach")
        || (mode == "fork" && thread.is_none())
        || (thread.is_some() && (!matches!(mode, "resume" | "fork") || intent != "new"))
        || (intent == "attach" && mode != "codex" && !(shell_first && mode == "shell")) {
        return Err(INVALID);
    }
    let db = app.db.clone();
    let (host, root, mut prefs, v) = tokio::task::spawn_blocking(move || {
        let (host, root) = target(&db, &v)?;
        let local = super::mossterm::is_local(&host);
        if local && (intent == "attach" || !v["thread"].is_null() || mode == "fork") {
            return Err(INVALID);
        }
        let prefs = if (mode == "shell" && !shell_first) || local {
            super::mobile::Settings::default()
        } else {
            super::mobile::settings(&db, &v, true).map_err(|_| "无法读取持久会话设置。")?
        };
        Ok::<_, &'static str>((host, root, prefs, v))
    })
        .await
        .map_err(|_| INVALID)??;
    // Existing bindings may predate shell integration. Only a new interactive
    // shell should prompt. Never change a running pane, or infer consent from a
    // pre-existing setting for the legacy launcher.
    if shell_first && mode == "shell" && intent != "attach" && prefs.wechat {
        if prefs.shell_hook.is_none() {
            socket.send(Message::Text(json!({"shellChoice":true}).to_string().into()))
                .await.map_err(|_| LOST)?;
            let Some(Ok(Message::Text(answer))) = timeout(Duration::from_secs(120), socket.recv())
                .await.map_err(|_| INVALID)? else { return Err(INVALID) };
            let enabled = serde_json::from_str::<Value>(&answer).map_err(|_| INVALID)?
                ["shellHook"].as_bool().ok_or(INVALID)?;
            let db = app.db.clone();
            let slot = prefs.slot.clone();
            let request = v.clone();
            prefs = tokio::task::spawn_blocking(move || {
                target(&db, &request)?;
                let conn = connection(&db).map_err(|_| INVALID)?;
                conn.execute("INSERT OR IGNORE INTO shell_integration(slot,enabled) VALUES(?,?)",
                    rusqlite::params![slot,enabled]).map_err(|_| INVALID)?;
                let p = super::mobile::settings(&db, &request, false).map_err(|_| INVALID)?;
                if p.slot != slot || p.shell_hook != Some(enabled) || !p.wechat {
                    return Err("微信设置已更改，请重新打开 Shell。");
                }
                Ok(p)
            }).await.map_err(|_| INVALID)??;
        }
        prefs.wechat = prefs.shell_hook == Some(true);
    }
    let script = match v.get("script") {
        Some(spec) if mode == "shell" && !super::remote_files::unsafe_script_path(&root) => {
            Some(super::remote_files::script_spec(spec).map_err(|_| INVALID)?)
        }
        Some(_) => return Err(INVALID),
        None => None,
    };
    let pty = if script.is_some() { SCRIPT_PTY } else { PTY };
    let managed = v.get("managed").and_then(Value::as_bool).unwrap_or(false);
    if managed && (mode == "shell" || intent != "new" || super::mossterm::is_local(&host)) {
        return Err(INVALID);
    }
    if intent == "attach" || managed { prefs.persistent = true; }
    let split_request = v.get("split").cloned();
    if let Some(id) = &thread {
        super::codex_sessions::check_thread(&host, &root, &prefs.slot, id, mode == "fork").await?;
        tokio::task::spawn_blocking(move || target(&app.db, &v)).await.map_err(|_| INVALID)??;
    }
    // The remote command contains only a compile-time byte count. Paths and
    // other parameters are separate JSON on stdin, never shell arguments.
    let local = super::mossterm::is_local(&host);
    let mut child = Command::from(super::local_terminal::relay(&host, pty.len(), false))
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .kill_on_drop(true)
        .spawn()
        .map_err(|_| super::local_terminal::launch_error(&host))?;
    let mut tx = child.stdin.take().ok_or(CONNECTION)?;
    let mut rx = child.stdout.take().ok_or(CONNECTION)?;
    let mut config = json!({"mode":mode,"root":root,"rows":rows,"cols":cols,
        "lane":lane,"intent":intent,"thread":thread,
        "shellFirst":shell_first,"trackCli":shell_first,"instance":instance,
        "slot":prefs.slot,"persistent":prefs.persistent,"wechat":prefs.wechat});
    if let Some(split) = split_request {
        if !shell_first || mode != "shell" || intent == "attach" { return Err(INVALID); }
        let axis = split["axis"].as_str().filter(|s| matches!(*s, "x" | "y")).ok_or(INVALID)?;
        let parent = split["instance"].as_str().filter(|s| valid_instance(s)).ok_or(INVALID)?;
        config["split"] = json!({"axis":axis,"instance":parent});
    }
    if let Some(script) = script {
        config["script"] = script;
    }
    if managed {
        config["managed"] = json!(true);
        config["managedScript"] = json!(super::codex_sessions::AGENT);
    }
    let init = async {
        tx.write_all(pty).await?;
        tx.write_all(format!("{config}\n").as_bytes()).await?;
        let mut banner = [0u8; 7];
        rx.read_exact(&mut banner).await?;
        Ok::<_, std::io::Error>(banner)
    };
    let banner = tokio::select! {
        bytes = timeout(WAIT, init) => bytes
            .map_err(|_| if local { "本机终端启动超时。" } else { "SSH 启动超时。" })?
            .map_err(|_| if local { "无法启动本机终端，请检查 python3 和 Shell 配置。" } else { CONNECTION })?,
        _ = socket.recv() => return Err(LOST),
    };
    match &banner {
        b"MLPTY2\n" => (),
        b"NO_DIR\n" if local => return Err("本机目录不存在或无法进入，请重新选择文件夹。"),
        b"NO_DIR\n" => return Err("远程目录不存在或无法进入，请检查课题目录。"),
        _ => return Err("服务器启动信息干扰了终端，请检查非交互式 Shell 的输出。"),
    }
    let mut ready = json!({"ready":true});
    if managed { ready["managed"] = json!(true); }
    if prefs.persistent {
        ready["pending"] = json!(shell_first);
        ready["persistent"] = json!(true);
        ready["wechat"] = json!(prefs.wechat);
    }
    socket
        .send(Message::Text(ready.to_string().into()))
        .await
        .map_err(|_| LOST)?;
    pump(socket, &mut tx, &mut rx, prefs.persistent && !shell_first).await
        .map_err(|message| if local && message == LOST { "本机终端已断开。" } else { message })?;
    drop(tx);
    let code = timeout(WAIT, child.wait())
        .await
        .map_err(|_| LOST)?
        .map_err(|_| LOST)?
        .code()
        .unwrap_or(255);
    match code {
        255 if !local => Err(LOST),
        127 if local && mode != "shell" => Err("找不到本机 Codex CLI，请在本机 Shell 检查 codex --version 和 PATH。"),
        127 if mode != "shell" => {
            Err("找不到 Codex CLI，请在 SSH Shell 中检查 codex --version 和 PATH。")
        }
        _ => Ok(code),
    }
}

fn control_frame(v: Value) -> Vec<u8> {
    let body = v.to_string();
    let mut frame = (CONTROL | body.len() as u32).to_be_bytes().to_vec();
    frame.extend_from_slice(body.as_bytes());
    frame
}

fn history_error(id: u64) -> Message {
    Message::Text(json!({"scrollback":{"id":id,"error":true}}).to_string().into())
}

// The browser slices UTF-16 strings. Walk the text once to check both ends
// of every ordered span, including boundaries beside supplementary characters.
fn history_styles<'a>(text: &str, styles: &'a Value) -> Option<&'a Value> {
    let spans = styles.as_array().filter(|v| (1..=4096).contains(&v.len()))?;
    let mut chars = text.chars();
    let mut offset = 0;
    for span in spans {
        let [start, end, flags, fg] = span.as_array()?.as_slice() else { return None };
        let (start, end) = (start.as_u64()?, end.as_u64()?);
        if start < offset || start >= end || flags.as_u64()? > 31
            || !(-1..=16_777_471).contains(&fg.as_i64()?) {
            return None;
        }
        for boundary in [start, end] {
            while offset < boundary {
                offset += chars.next()?.len_utf16() as u64;
            }
            if offset != boundary { return None; }
        }
    }
    Some(styles)
}

fn control_reply(bytes: &[u8], waiting: &mut Option<u64>) -> Result<Option<Message>> {
    let v: Value = serde_json::from_slice(bytes).map_err(|_| LOST)?;
    // Rebuild the envelope. A remote reply must never impersonate a ready,
    // exit or error notification, or supply a different snapshot request ID.
    let value = if let Some(history) = v.get("scrollback") {
        let Some(id) = *waiting else { return Ok(None) };
        if history["id"].as_u64() != Some(id) {
            return Ok(None);
        }
        *waiting = None;
        let Some(text) = history["text"].as_str().filter(|s| {
            s.len() <= HISTORY_LIMIT && !s.chars().any(|c| c.is_control() && c != '\n' && c != '\t')
        }) else { return Ok(Some(history_error(id))) };
        if history.get("error").is_some() {
            return Ok(Some(history_error(id)));
        }
        let mut reply = json!({"scrollback":{"id":id,"text":text}});
        if let Some(styles) = history_styles(text, &history["styles"]) {
            reply["scrollback"]["styles"] = styles.clone();
        }
        reply
    } else {
        if bytes.len() > 512 { return Err(LOST); }
        if let Some(fg) = v.get("foreground") {
            let cli = fg["cli"].as_str()
                .filter(|kind| matches!(*kind, "" | "codex" | "claude" | "gemini")).ok_or(LOST)?;
            let generation = fg["generation"].as_u64().filter(|n| (1..(1u64 << 53)).contains(n)).ok_or(LOST)?;
            json!({"foreground":{"cli":cli,"generation":generation,"hooked":cli == "codex" && fg["hooked"] == true}})
        } else if let Some(channel) = v.get("channel") {
            let lane = channel["lane"].as_u64().filter(|n| *n < super::TERMINAL_LIMIT as u64).ok_or(LOST)?;
            let id = channel["instance"].as_str().filter(|s| valid_instance(s)).ok_or(LOST)?;
            json!({"channel":{"lane":lane,"instance":id,
                "workspace":channel["workspace"] == true,
                "shell":channel["shell"] == true,"wechat":channel["wechat"] == true}})
        } else {
            let image = v.get("image").filter(|v| v.is_object()).ok_or(LOST)?;
            json!({"image":image})
        }
    };
    Ok(Some(Message::Text(value.to_string().into())))
}

async fn pump(
    socket: &mut WebSocket,
    tx: &mut ChildStdin,
    rx: &mut ChildStdout,
    persistent: bool,
) -> Result<()> {
    // xterm acknowledges bytes on parse completion, not when the browser
    // receives them. Stop draining SSH at the high-water mark, but continue
    // accepting keystrokes, resizes and disconnects.
    let mut pending = 0;
    let mut buf = [0u8; 32768];
    // Track header and body across select! iterations: input or an ACK may
    // interrupt an output read at any byte boundary. Never scan terminal text
    // for an end marker or count framing bytes against xterm's flow window.
    let mut header = [0u8; 4];
    let mut filled = 0usize;
    let mut remaining = 0usize;
    let mut control: Option<Vec<u8>> = None;
    let mut waiting = None;
    let mut next_capture = Instant::now();
    let capture_timeout = sleep(Duration::ZERO);
    tokio::pin!(capture_timeout);
    let mut eof = false;
    let drain = sleep(Duration::ZERO);
    tokio::pin!(drain);
    loop {
        if eof && pending == 0 {
            return Ok(());
        }
        // Large snapshots may span many reads. They do not consume xterm's
        // parse credit, even if a previous PTY packet nearly filled the window.
        let capacity = if control.is_some() { buf.len() } else { WINDOW - pending };
        let limit = remaining.min(buf.len()).min(capacity);
        let dest = if remaining == 0 {
            &mut header[filled..]
        } else {
            &mut buf[..limit]
        };
        tokio::select! {
            _ = &mut drain, if eof => return Ok(()),
            _ = &mut capture_timeout, if waiting.is_some() => {
                if let Some(id) = waiting.take() {
                    timeout(WAIT, socket.send(history_error(id))).await.map_err(|_| LOST)?.map_err(|_| LOST)?;
                }
            }
            part = rx.read(dest), if !eof && pending < WINDOW => {
                let n = part.map_err(|_| LOST)?;
                if n == 0 { return Err(LOST); }
                if remaining == 0 {
                    filled += n;
                    if filled < header.len() { continue; }
                    filled = 0;
                    let frame = u32::from_be_bytes(header);
                    remaining = (frame & !CONTROL) as usize;
                    if frame & CONTROL != 0 {
                        let max = if persistent { HISTORY_FRAME } else { 512 };
                        if !(1..=max).contains(&remaining) { return Err(LOST); }
                        control = Some(Vec::with_capacity(remaining));
                    } else if remaining > buf.len() {
                        return Err(LOST);
                    }
                    if remaining == 0 {
                        // Don't wait for ssh.exe to exit before closing its stdin.
                        // Bound the wait for xterm to acknowledge the last batch.
                        eof = true;
                        drain.as_mut().reset(Instant::now() + Duration::from_secs(3));
                    }
                    continue;
                }
                remaining -= n;
                let data = if let Some(reply) = control.as_mut() {
                    reply.extend_from_slice(&buf[..n]);
                    if remaining > 0 { continue; }
                    let data = control_reply(reply, &mut waiting)?;
                    control = None;
                    let Some(message) = data else { continue };
                    message
                } else {
                    pending += n;
                    Message::Binary(buf[..n].to_vec().into())
                };
                timeout(WAIT, socket.send(data)).await.map_err(|_| LOST)?.map_err(|_| LOST)?;
            }
            msg = socket.recv() => {
                let frame = match msg {
                    Some(Ok(Message::Text(text))) => {
                        let v: Value = serde_json::from_str(&text).map_err(|_| INVALID)?;
                        if let Some(ack) = v.get("ack") {
                            let n = ack.as_u64().filter(|&n| n > 0 && n <= pending as u64).ok_or(INVALID)?;
                            pending -= n as usize;
                            continue;
                        }
                        if let Some(history) = v.get("scrollback") {
                            let Some(id) = history["id"].as_u64().filter(|n| (1..(1u64 << 53)).contains(n))
                                else { continue };
                            let now = Instant::now();
                            if !persistent || waiting.is_some() || now < next_capture {
                                timeout(WAIT, socket.send(history_error(id))).await.map_err(|_| LOST)?.map_err(|_| LOST)?;
                                continue;
                            }
                            waiting = Some(id);
                            next_capture = now + Duration::from_millis(400);
                            capture_timeout.as_mut().reset(now + Duration::from_secs(7));
                            control_frame(json!({"scrollback":{"id":id}}))
                        } else if v["image"].is_object() {
                            // Only the PTY owner can verify a manually started
                            // Codex. Keep image controls separate from input.
                            control_frame(json!({"image":v["image"]}))
                        } else {
                            let (rows, cols) = dimensions(&v)?;
                            let mut size = vec![0u8; 4];
                            size.extend(rows.to_be_bytes());
                            size.extend(cols.to_be_bytes());
                            size
                        }
                    }
                    Some(Ok(Message::Binary(data))) if !data.is_empty() => {
                        let mut frame = (data.len() as u32).to_be_bytes().to_vec();
                        frame.extend_from_slice(&data);
                        frame
                    }
                    Some(Ok(Message::Ping(_) | Message::Pong(_))) => continue,
                    _ => return Err(LOST),
                };
                if !eof {
                    timeout(WAIT, tx.write_all(&frame)).await.map_err(|_| LOST)?.map_err(|_| LOST)?;
                }
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn foreground_requires_a_safe_generation_number() {
        for generation in [json!(false), json!(null), json!(-1), json!(0), json!(1u64 << 53), json!("1")] {
            let frame = json!({"foreground":{"cli":"codex","generation":generation}});
            assert!(control_reply(frame.to_string().as_bytes(), &mut None).is_err());
        }
        let frame = json!({"foreground":{"cli":"codex","generation":7,"hooked":true}});
        let Some(Message::Text(reply)) = control_reply(frame.to_string().as_bytes(), &mut None).unwrap()
            else { panic!("expected foreground event") };
        assert_eq!(serde_json::from_str::<Value>(&reply).unwrap(), frame);
    }

    #[test]
    fn history_reply_is_bounded_and_cannot_impersonate_other_messages() {
        let mut waiting = Some(19);
        assert!(control_reply(br#"{"scrollback":{"id":20,"text":"stale"}}"#, &mut waiting)
            .unwrap().is_none());
        assert_eq!(waiting, Some(19));
        let text = "\"".repeat(HISTORY_LIMIT);
        let frame = control_frame(json!({"exit":0,"ready":true,
            "scrollback":{"id":19,"text":text,"path":"not an image"}}));
        assert!(frame.len() > WINDOW && frame.len() <= HISTORY_FRAME + 4);
        let Message::Text(data) = control_reply(&frame[4..], &mut waiting).unwrap().unwrap()
            else { panic!("expected a text message") };
        assert_eq!(serde_json::from_str::<Value>(&data).unwrap(),
                   json!({"scrollback":{"id":19,"text":text}}));
        assert_eq!(waiting, None);
        assert!(control_reply(&frame[4..], &mut waiting).unwrap().is_none());

        for bad in ["\x1b[0m".to_owned(), "x".repeat(HISTORY_LIMIT + 1)] {
            let frame = control_frame(json!({"scrollback":{"id":5,"text":bad}}));
            let mut waiting = Some(5);
            let Message::Text(data) = control_reply(&frame[4..], &mut waiting).unwrap().unwrap()
                else { panic!("expected a text message") };
            assert_eq!(serde_json::from_str::<Value>(&data).unwrap(),
                       json!({"scrollback":{"id":5,"error":true}}));
        }
    }

    #[test]
    fn history_styles_are_optional_and_use_utf16_boundaries() {
        fn read(text: &str, styles: &Value) -> Value {
            let data = json!({"scrollback":{"id":5,"text":text,"styles":styles}}).to_string();
            let mut waiting = Some(5);
            let Some(Message::Text(message)) = control_reply(data.as_bytes(), &mut waiting).unwrap()
                else { panic!("expected a snapshot") };
            assert_eq!(waiting, None);
            serde_json::from_str(&message).unwrap()
        }
        let text = "A🌱文\n";
        let styles = json!([[0,1,31,-1],[1,3,2,255],[3,4,0,256],[4,5,1,16_777_471]]);
        assert_eq!(read(text, &styles), json!({"scrollback":{"id":5,"text":text,"styles":styles}}));
        assert_eq!(read("\x1b[31m", &styles), json!({"scrollback":{"id":5,"error":true}}));
        for bad in [
            json!([]), json!("\x1b[31m"), json!([[0,1,1]]), json!([[0,1,1,0,"extra"]]),
            json!([[1,2,1,0]]), json!([[2,3,1,0]]), json!([[0,6,1,0]]), json!([[3,3,1,0]]),
            json!([[0,3,1,0],[1,4,1,0]]), json!([[3,4,1,0],[0,1,1,0]]),
            json!([[0,1,-1,0]]), json!([[0,1,32,0]]), json!([[0,1,true,0]]),
            json!([[0,1,0,-2]]), json!([[0,1,0,16_777_472]]), json!([[0,1,0,1.5]]),
        ] {
            assert_eq!(read(text, &bad), json!({"scrollback":{"id":5,"text":text}}));
        }
        let text = "x".repeat(4097);
        let mut spans = json!((0..4097).map(|i| [i, i+1, 1, -1]).collect::<Vec<_>>());
        assert_eq!(read(&text, &spans), json!({"scrollback":{"id":5,"text":text}}));
        spans.as_array_mut().unwrap().pop();
        assert_eq!(read(&text, &spans)["scrollback"]["styles"], spans);
    }

    #[test]
    fn reject_invalid_size_and_ssh_options() {
        assert!(dimensions(&json!({"cols":0,"rows":24})).is_err());
        assert!(dimensions(&json!({"cols":100,"rows":65537})).is_err());
        assert_eq!(dimensions(&json!({"cols":132,"rows":40})), Ok((40, 132)));
        assert!(directory::valid_host("me@lab.cluster-1"));
        for host in ["-p22", "me@-x", "host;ls", "lab\n", "x@@lab", "a b"] {
            assert!(!directory::valid_host(host));
        }
    }
}
