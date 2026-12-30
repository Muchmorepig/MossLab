use super::{bad, field, internal, json_response, Connection, Result, Response, StatusCode};
use base64::{engine::general_purpose::STANDARD, Engine};
use rusqlite::{params, OptionalExtension};
use serde_json::{json, Value};
use std::{
    io::{Read, Write},
    process::{Command, Stdio},
    sync::mpsc,
    thread,
    time::{Duration, Instant},
};

const SCRIPT: &str = include_str!("../mosslab/list_directory.py");
const SSH_FAILURE: &str = "SSH 连接失败。请在本机终端用同一主机名测试非交互登录。";
const SSH_ERRORS: &str = include_str!("../mosslab/ssh_errors.tsv");
const TIMEOUT: &str = "连接或读取目录超时。请检查内网或 VPN、SSH 端口和服务器负载。";

// OpenSSH diagnostics may include local paths, account names and remote text.
// Only a fixed message from the shared table can reach the UI.
fn ssh_failure(code: Option<i32>, stderr: &[u8]) -> &'static str {
    let text = String::from_utf8_lossy(stderr).to_ascii_lowercase();
    for line in SSH_ERRORS.lines() {
        if let Some((patterns, message)) = line.split_once('\t') {
            if patterns.split('|').any(|pattern| text.contains(pattern)) {
                return message.trim_end_matches("\tsetup");
            }
        }
    }
    match code {
        Some(126 | 127) => "远端无法启动 python3，请检查非交互 SSH 环境中的 PATH 和执行权限。",
        Some(255) | None => SSH_FAILURE,
        _ => "远端目录检查异常退出，请检查非交互 SSH 环境和 python3（需 3.7 或以上）。",
    }
}

// Only an unknown host or an authentication failure may offer enrollment.
// A changed fingerprint, network or folder error must not start this flow.
pub(super) fn offer_setup(message: &str) -> bool {
    SSH_ERRORS.lines().filter_map(|line| line.strip_suffix("\tsetup"))
        .any(|line| line.split_once('\t').is_some_and(|(_, text)| text == message))
}

fn valid_host_part(part: &str) -> bool {
    !part.is_empty() && !part.starts_with(['-', '.'])
        && part.bytes().all(|c| c.is_ascii_alphanumeric() || b"._-".contains(&c))
}

pub(super) fn valid_host(host: &str) -> bool {
    host.len() <= 250 && host.split('@').count() <= 2 && host.split('@').all(valid_host_part)
}

fn ssh_client() -> Command {
    #[cfg(windows)]
    {
        use std::{env, os::windows::process::CommandExt, path::PathBuf};
        let system_ssh = env::var_os("SystemRoot").map(PathBuf::from)
            .map(|p| p.join("System32").join("OpenSSH").join("ssh.exe"));
        let mut cmd = Command::new(system_ssh.filter(|p| p.is_file()).unwrap_or_else(|| "ssh.exe".into()));
        const CREATE_NO_WINDOW: u32 = 0x08000000;
        cmd.creation_flags(CREATE_NO_WINDOW);
        cmd
    }
    #[cfg(not(windows))]
    { Command::new("ssh") }
}

pub(super) fn common_options(ssh: &mut Command) {
    if let Some(config) = std::env::var_os("MOSSLAB_SSH_CONFIG") {
        ssh.arg("-F").arg(config);
    }
    ssh.args(["-T", "-oClearAllForwardings=yes",
              "-oForwardAgent=no", "-oForwardX11=no", "-oConnectTimeout=8", "-oServerAliveInterval=20",
              "-oServerAliveCountMax=3", "-oEscapeChar=none"]);
}

pub(super) fn ssh_connection(host: &str) -> Command {
    let mut ssh = ssh_client();
    common_options(&mut ssh);
    #[cfg(windows)]
    super::ssh_setup::apply_identity(&mut ssh, host);
    ssh.args(["-oBatchMode=yes", "-oStrictHostKeyChecking=yes", host]);
    ssh
}

pub(super) fn read_page(host: &str, root: &str, parts: &Value, offset: u64) -> Result<Value> {
    let parts = parts.as_array().ok_or_else(|| bad("无效的目录层级"))?;
    if parts.len() > 256 || parts.iter().any(|k| !k.as_str().is_some_and(|s| s.len() <= 400))
        || offset > i32::MAX as u64 {
        return Err(bad("无效的目录层级或分页位置"));
    }
    let payload = STANDARD.encode(json!({"root":root,"parts":parts,"offset":offset}).to_string());
    let script = format!("{SCRIPT}\nrun('{payload}')\n");
    let local = super::mossterm::is_local(host);
    let mut child = super::local_terminal::script(host)
        .stdin(Stdio::piped()).stdout(Stdio::piped()).stderr(Stdio::piped())
        .spawn().map_err(|_| bad(super::local_terminal::launch_error(host)))?;

    let mut input = child.stdin.take().expect("piped stdin");
    let output = child.stdout.take().expect("piped stdout");
    let mut errors = child.stderr.take().expect("piped stderr");
    // Drain both pipes even on early authentication failure. A proxy process
    // can inherit a pipe after ssh exits, so waiting must remain time bounded.
    let (sent, diagnostics) = mpsc::channel();
    thread::spawn(move || {
        let mut buf = Vec::new();
        let _ = errors.by_ref().take(16 * 1024).read_to_end(&mut buf);
        let _ = sent.send(buf);
        let _ = std::io::copy(&mut errors, &mut std::io::sink());
    });
    let (sent, result) = mpsc::channel();
    thread::spawn(move || {
        let mut bytes = Vec::new();
        let write = input.write_all(script.as_bytes());
        drop(input);
        let read = output.take(4 * 1024 * 1024).read_to_end(&mut bytes);
        let _ = sent.send(write.and(read).map(|_| bytes));
    });
    let deadline = Instant::now() + Duration::from_secs(35);
    let status = loop {
        if let Some(status) = child.try_wait().map_err(internal)? { break status; }
        if Instant::now() >= deadline {
            let _ = child.kill();
            let _ = child.wait();
            return Err(bad(TIMEOUT));
        }
        thread::sleep(Duration::from_millis(50));
    };
    if !status.success() {
        if local { return Err(bad("本机目录读取失败。请检查本机 python3 版本和文件夹权限。")); }
        let stderr = diagnostics.recv_timeout(Duration::from_secs(1)).unwrap_or_default();
        return Err(bad(ssh_failure(status.code(), &stderr)));
    }
    let bytes = result.recv_timeout(deadline.saturating_duration_since(Instant::now()))
        .map_err(|_| bad(TIMEOUT))?.map_err(|_| bad(SSH_FAILURE))?;
    let value: Value = serde_json::from_slice(&bytes)
        .map_err(|_| bad("服务器返回的目录数据格式异常。请检查非交互 SSH 登录时是否输出了额外文字。"))?;
    if value["entries"].is_array() { return Ok(value); }
    Err(bad(match value["error"].as_str() {
        Some("python_version") if local => "请在本机使用 Python 3.7 或以上版本。",
        Some("python_version") => "服务器上的 python3 版本过低，请使用 Python 3.7 或以上版本。",
        Some("没有读取该目录的权限") => "没有读取该目录的权限",
        Some("目录不存在、已移动或是符号链接") => "目录不存在、已移动或是符号链接",
        _ => "无法读取指定目录，请检查路径",
    }))
}

pub(super) fn verified_root(obj: &Value) -> Result<(&str,&str,Value)> {
    let host = field(obj, "host", 250, false)?;
    let root = field(obj, "root", 4096, false)?;
    if !valid_host(host) {
        return Err(bad("请填写 SSH 别名或 用户名@主机"));
    }
    if !root.starts_with('/') || root.contains('\0') { return Err(bad("请填写服务器上的绝对目录")); }
    let page = read_page(host,root,&json!([]),0)?;
    Ok((host,root,page))
}

pub(super) fn tree_page(host: &str, root: &str, obj: &Value) -> Result<Value> {
    let offset = obj.get("offset").map_or(Some(0), Value::as_u64).ok_or_else(|| bad("无效的分页位置"))?;
    read_page(host, root, &obj["parts"], offset)
}

pub(super) fn handle(db: &Connection, path: &str, obj: &Value) -> Result<Response> {
    let id = obj["project"].as_i64().ok_or_else(|| bad("请选择课题"))?;
    let result = if path == "/api/directory" {
        if !db.query_row("SELECT EXISTS(SELECT 1 FROM project WHERE id=?)", [id], |r| r.get::<_, bool>(0))? {
            return Err(bad("请选择有效的课题"));
        }
        let (host,root,result) = verified_root(obj)?;
        db.execute("INSERT INTO project_directory(project,host,root) VALUES (?,?,?)
                    ON CONFLICT(project) DO UPDATE SET host=excluded.host,root=excluded.root",
                   params![id, host, root])?;
        result
    } else {
        let (host, root): (String, String) = db.query_row(
            "SELECT host,root FROM project_directory WHERE project=?", [id], |r| Ok((r.get(0)?,r.get(1)?))
        ).optional()?.ok_or_else(|| bad("请先关联服务器目录"))?;
        // The compatibility tree has no launch key and must never accept local targets.
        if !valid_host(&host) { return Err(bad("无效的 SSH 主机")); }
        // A second window may have changed the project binding since this tree opened.
        if (obj.get("host").is_some() && obj["host"] != host)
            || (obj.get("root").is_some() && obj["root"] != root)
        {
            return Err(bad("服务器目录已更改，请重新打开课题"));
        }
        tree_page(&host, &root, obj)?
    };
    Ok(json_response(StatusCode::OK, result))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn distinguish_ssh_failures_without_returning_remote_text() {
        for (code, diagnostic, expected) in [
            (255, "No ED25519 host key is known for x\nHost key verification failed.", "尚未信任"),
            (255, "REMOTE HOST IDENTIFICATION HAS CHANGED!\nHost key verification failed.", "指纹已变化"),
            (255, "Permission denied (publickey,password).", "免密登录失败"),
            (255, "Could not resolve hostname", "找不到 SSH 主机"),
            (255, "Connection timed out", "超时"),
            (255, "Connection refused", "拒绝连接"),
            (127, "python3: command not found", "python3"),
            (126, "", "python3"),
            (255, "", "SSH 连接失败"),
        ] {
            let raw = format!("private-account-location {diagnostic}");
            let message = ssh_failure(Some(code), raw.as_bytes());
            assert!(message.contains(expected), "{message}");
            assert_eq!(offer_setup(message), matches!(expected, "尚未信任" | "免密登录失败"));
            assert!(!message.contains("private-account-location"));
        }
    }
}
