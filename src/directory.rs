use super::{bad, field, internal, json_response, Connection, Result, Response, StatusCode};
use base64::{engine::general_purpose::STANDARD, Engine};
use rusqlite::{params, OptionalExtension};
use serde_json::{json, Value};
use std::{
    io::{Read, Write},
    process::{Command, Stdio},
    thread,
    time::{Duration, Instant},
};

const SCRIPT: &str = include_str!("../mosslab/list_directory.py");
const SSH_FAILURE: &str = "SSH 读取失败，请检查主机、密钥登录与远端 python3";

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

pub(super) fn ssh_connection(host: &str) -> Command {
    let mut ssh = ssh_client();
    if let Some(config) = std::env::var_os("MOSSLAB_SSH_CONFIG") {
        ssh.arg("-F").arg(config);
    }
    ssh.args(["-T", "-oBatchMode=yes", "-oStrictHostKeyChecking=yes", "-oClearAllForwardings=yes",
              "-oForwardAgent=no", "-oForwardX11=no", "-oConnectTimeout=8", "-oServerAliveInterval=20",
              "-oServerAliveCountMax=3", "-oEscapeChar=none", host]);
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
    let mut child = ssh_connection(host)
        .arg("python3 -I -")
        .stdin(Stdio::piped()).stdout(Stdio::piped()).stderr(Stdio::inherit())
        .spawn().map_err(|_| bad("无法启动本机 OpenSSH 客户端"))?;

    let mut input = child.stdin.take().expect("piped stdin");
    let output = child.stdout.take().expect("piped stdout");
    // Drain concurrently so that a full pipe cannot block timeout enforcement.
    let worker = thread::spawn(move || -> std::io::Result<Vec<u8>> {
        input.write_all(script.as_bytes())?;
        drop(input);
        let mut bytes = Vec::new();
        output.take(4 * 1024 * 1024).read_to_end(&mut bytes)?;
        Ok(bytes)
    });
    let deadline = Instant::now() + Duration::from_secs(35);
    let status = loop {
        if let Some(status) = child.try_wait().map_err(internal)? { break status; }
        if Instant::now() >= deadline {
            let _ = child.kill();
            let _ = child.wait();
            return Err(bad("连接超时，请检查服务器并重试"));
        }
        thread::sleep(Duration::from_millis(50));
    };
    if !status.success() { return Err(bad(SSH_FAILURE)); }
    let bytes = worker.join().map_err(|_| bad(SSH_FAILURE))?.map_err(|_| bad(SSH_FAILURE))?;
    let value: Value = serde_json::from_slice(&bytes).map_err(|_| bad("服务器返回了无效的目录数据"))?;
    if value["entries"].is_array() { return Ok(value); }
    Err(bad(match value["error"].as_str() {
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
        // A second window may have changed the project binding since this tree opened.
        if (obj.get("host").is_some() && obj["host"] != host)
            || (obj.get("root").is_some() && obj["root"] != root)
        {
            return Err(bad("服务器目录已更改，请重新打开课题"));
        }
        let offset = obj.get("offset").map_or(Some(0), Value::as_u64).ok_or_else(|| bad("无效的分页位置"))?;
        read_page(&host, &root, &obj["parts"], offset)?
    };
    Ok(json_response(StatusCode::OK, result))
}
