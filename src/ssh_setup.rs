//! Windows desktop enrollment. Passwords and fingerprint prompts belong to
//! OpenSSH's own console. There is no password field, askpass hook or HTTP API.
use crate::directory;
use base64::{engine::general_purpose::STANDARD, Engine};
use sha2::{Digest, Sha256};
use std::{
    env, fs, io,
    path::{Path, PathBuf},
    process::{Command, Stdio},
    sync::atomic::{AtomicBool, Ordering},
    thread,
    time::{Duration, Instant},
};

type Setup<T> = Result<T, &'static str>;
const SCRIPT: &[u8] = include_bytes!("../mosslab/install_ssh_key.py");
const STORAGE: &str = "无法安全使用本机 .ssh/mosslab 目录。请检查目录权限、链接和密钥文件。";
const OPENSSH: &str = "无法启动系统 OpenSSH。请确认已安装 Windows OpenSSH 客户端及 ssh-keygen。";
const CANCELED: &str = "已取消配置。可以重新连接或先在本地创建课题。";
const UNVERIFIED: &str = "尚未通过免密登录验证。公钥可能已添加，请检查服务器是否允许公钥单独登录，或是否要求二次验证。";

fn key_dir(profile: &Path, host: &str) -> PathBuf {
    // Stable across projects, distinct for different usernames and SSH aliases.
    // Only hex characters enter the path, even for Windows reserved names.
    let digest = Sha256::digest(host.as_bytes());
    let tag: String = digest[..16].iter().map(|b| format!("{b:02x}")).collect();
    profile.join(".ssh").join("mosslab").join(tag)
}

fn local_path(host: &str) -> Setup<PathBuf> {
    let profile = env::var_os("USERPROFILE").map(PathBuf::from)
        .filter(|path| path.is_absolute()).ok_or(STORAGE)?;
    Ok(key_dir(&profile, host))
}

fn check_path(path: &Path, folder: bool) -> Setup<()> {
    let metadata = fs::symlink_metadata(path).map_err(|_| STORAGE)?;
    #[cfg(windows)]
    {
        use std::os::windows::fs::MetadataExt;
        if metadata.file_attributes() & 0x400 != 0 { return Err(STORAGE); } // reparse point
    }
    if (folder && metadata.is_dir()) || (!folder && metadata.is_file()) {
        Ok(())
    } else {
        Err(STORAGE)
    }
}

fn ensure_folder(path: &Path) -> Setup<()> {
    match fs::create_dir(path) {
        Ok(()) => (),
        Err(e) if e.kind() == io::ErrorKind::AlreadyExists => (),
        Err(_) => return Err(STORAGE),
    }
    check_path(path, true)
}

fn trusted_path(dir: &Path) -> Setup<()> {
    for path in dir.ancestors().take(3) { check_path(path, true)?; }
    check_path(&dir.join("id_ed25519"), false)
}

fn identity(ssh: &mut Command, dir: &Path) {
    ssh.arg("-i").arg(dir.join("id_ed25519"))
        .args(["-oIdentitiesOnly=yes", "-oControlMaster=no", "-oControlPath=none"]);
}

// All desktop features share directory::ssh_connection. An interrupted or
// unsuccessful setup must not replace a working SSH configuration.
pub(super) fn apply_identity(ssh: &mut Command, host: &str) {
    if let Ok(dir) = local_path(host) {
        if check_path(&dir.join("verified"), false).is_ok() && trusted_path(&dir).is_ok() {
            identity(ssh, &dir);
        }
    }
}

#[cfg(windows)]
fn tool(name: &str, visible: bool) -> Setup<Command> {
    use std::os::windows::process::CommandExt;
    let path = env::var_os("SystemRoot").map(PathBuf::from).filter(|p| p.is_absolute())
        .ok_or(OPENSSH)?.join("System32").join("OpenSSH").join(format!("{name}.exe"));
    if !path.is_file() { return Err(OPENSSH); }
    let mut cmd = Command::new(path);
    const NEW_CONSOLE: u32 = 0x10;
    const NO_WINDOW: u32 = 0x08000000;
    cmd.creation_flags(if visible { NEW_CONSOLE } else { NO_WINDOW });
    Ok(cmd)
}

#[cfg(not(windows))]
fn tool(name: &str, _visible: bool) -> Setup<Command> {
    // Test builds only. Non-Windows releases have no enrollment entry point.
    Ok(Command::new(name))
}

fn keygen() -> Setup<Command> {
    let mut cmd = tool("ssh-keygen", false)?;
    cmd.stdin(Stdio::null()).stderr(Stdio::null())
        .env_remove("SSH_ASKPASS").env("SSH_ASKPASS_REQUIRE", "never");
    Ok(cmd)
}

fn prepare_key(dir: &Path) -> Setup<String> {
    let base = dir.parent().ok_or(STORAGE)?;
    ensure_folder(base.parent().ok_or(STORAGE)?)?;
    ensure_folder(base)?;
    if !dir.try_exists().map_err(|_| STORAGE)? {
        // A private staging directory on the same volume avoids overwriting
        // anything, even if another instance generates a key concurrently.
        let tmp = tempfile::tempdir_in(base).map_err(|_| STORAGE)?;
        let status = keygen()?.args(["-q", "-t", "ed25519", "-N", "", "-C", "mosslab", "-f"])
            .arg(tmp.path().join("id_ed25519")).stdout(Stdio::null()).status().map_err(|_| OPENSSH)?;
        if !status.success() { return Err("创建专用 SSH 密钥失败，请检查本机 OpenSSH 和目录权限。"); }
        fs::rename(tmp.path(), dir).map_err(|_| STORAGE)?;
    }
    trusted_path(dir)?;
    // Derive the public half via OpenSSH. Never trust an editable .pub file
    // as the source of the identity that receives access.
    let output = keygen()?.args(["-y", "-P", "", "-f"]).arg(dir.join("id_ed25519"))
        .output().map_err(|_| OPENSSH)?;
    if !output.status.success() { return Err(STORAGE); }
    let mut words = std::str::from_utf8(&output.stdout).map_err(|_| STORAGE)?.split_whitespace();
    if words.next() != Some("ssh-ed25519") { return Err(STORAGE); }
    let key = words.next().ok_or(STORAGE)?;
    let bytes = STANDARD.decode(key).map_err(|_| STORAGE)?;
    if bytes.len() != 51 || !bytes.starts_with(b"\x00\x00\x00\x0bssh-ed25519\x00\x00\x00\x20") {
        return Err(STORAGE);
    }
    Ok(STANDARD.encode(bytes))
}

fn installer(host: &str, key: &str) -> Setup<Command> {
    if !directory::valid_host(host) || key.len() != 68 || STANDARD.decode(key).is_err() {
        return Err("无效的 SSH 主机或公钥。");
    }
    let mut cmd = tool("ssh", true)?;
    directory::common_options(&mut cmd);
    // Neither the project root nor any user-supplied shell text is executed.
    // Both arguments to the fixed Python expression are single base64 words.
    let payload = STANDARD.encode(SCRIPT);
    cmd.env_remove("SSH_ASKPASS").env("SSH_ASKPASS_REQUIRE", "never")
        .args(["-oBatchMode=no", "-oStrictHostKeyChecking=ask", "-oUpdateHostKeys=no",
               "-oControlMaster=no", "-oControlPath=none", "-oNumberOfPasswordPrompts=1",
               "-oPreferredAuthentications=password,keyboard-interactive", "-oPubkeyAuthentication=no",
               "-oPermitLocalCommand=no", host])
        .arg(format!("python3 -I -c 'import base64,sys;exec(base64.b64decode(sys.argv.pop()))' {key} {payload}"));
    Ok(cmd)
}

fn verifier(host: &str, dir: &Path) -> Setup<Command> {
    let mut cmd = tool("ssh", false)?;
    directory::common_options(&mut cmd);
    identity(&mut cmd, dir);
    cmd.args(["-oBatchMode=yes", "-oStrictHostKeyChecking=yes", "-oUpdateHostKeys=no",
              "-oPreferredAuthentications=publickey", "-oIdentityAgent=none", "-oPermitLocalCommand=no",
              host, "true"])
        .stdin(Stdio::null()).stdout(Stdio::null()).stderr(Stdio::null());
    Ok(cmd)
}

fn wait(mut command: Command, seconds: u64, cancel: &AtomicBool) -> Setup<i32> {
    if cancel.load(Ordering::Acquire) { return Err(CANCELED); }
    let mut child = command.spawn().map_err(|_| OPENSSH)?;
    let deadline = Instant::now() + Duration::from_secs(seconds);
    loop {
        match child.try_wait() {
            Ok(Some(status)) => return Ok(status.code().unwrap_or(-1)),
            Ok(None) if Instant::now() < deadline && !cancel.load(Ordering::Acquire) => {
                thread::sleep(Duration::from_millis(100));
            }
            _ => {
                let _ = child.kill();
                let _ = child.wait();
                return Err(if cancel.load(Ordering::Acquire) { CANCELED }
                    else { "配置或验证超时。请先测试连接，确认公钥是否已经生效。" });
            }
        }
    }
}

pub(super) fn run(host: &str, cancel: &AtomicBool) -> Setup<()> {
    if !directory::valid_host(host) { return Err("请核对 SSH 主机。"); }
    let dir = local_path(host)?;
    let key = prepare_key(&dir)?;
    // Recover if the app was closed after adding the key but before verification.
    if wait(verifier(host, &dir)?, 20, cancel)? != 0 {
        match wait(installer(host, &key)?, 180, cancel)? {
            0 => (),
            41 => return Err("公钥格式无效，未添加公钥。"),
            42 => return Err("远端主目录、.ssh 或 authorized_keys 的权限或链接不安全。请联系管理员核对。"),
            43 => return Err("远端无法保存公钥。请检查文件权限、磁盘空间和账户限制。"),
            44 | 126 | 127 => return Err("远端需能在 SSH 命令中运行 Python 3.7 或以上版本。"),
            255 => return Err("SSH 登录未完成。请核对指纹、账号及密码，并确认服务器允许密码登录。"),
            _ => return Err("OpenSSH 窗口已关闭或配置未完成，请先测试连接。"),
        }
        if wait(verifier(host, &dir)?, 20, cancel)? != 0 { return Err(UNVERIFIED); }
    }
    trusted_path(&dir)?;
    let verified = dir.join("verified");
    if !verified.try_exists().map_err(|_| STORAGE)? {
        fs::File::create_new(&verified).map_err(|_| STORAGE)?;
    }
    check_path(&verified, false)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn per_host_key_is_reused_and_an_edited_public_file_is_ignored() {
        let home = tempfile::tempdir().unwrap();
        let dir = key_dir(home.path(), "alice@lab");
        assert_ne!(dir, key_dir(home.path(), "bob@lab"));
        assert_ne!(dir, key_dir(home.path(), "alice@other"));
        let public = prepare_key(&dir).unwrap();
        assert_eq!(public.len(), 68);
        assert!(!dir.join("verified").exists());
        fs::write(dir.join("id_ed25519.pub"), "not the correct key").unwrap();
        assert_eq!(prepare_key(&dir).unwrap(), public);
        assert!(!dir.join("verified").exists());
        assert!(installer("-oProxyCommand=invalid", &public).is_err());
        assert!(installer("me@lab", &".".repeat(68)).is_err());
        let cmd = installer("me@lab", &public).unwrap();
        let args: Vec<_> = cmd.get_args().map(|a| a.to_string_lossy().into_owned()).collect();
        assert!(args.iter().any(|s| s == "-oStrictHostKeyChecking=ask"));
        assert!(args.iter().any(|s| s == "-oNumberOfPasswordPrompts=1"));
        assert!(args.last().unwrap().contains(&public));
        assert!(!args.last().unwrap().contains("id_ed25519"));
        let cmd = verifier("me@lab", &dir).unwrap();
        let args: Vec<_> = cmd.get_args().collect();
        for item in ["-oStrictHostKeyChecking=yes", "-oBatchMode=yes", "-oControlPath=none",
                     "-oPreferredAuthentications=publickey", "-oIdentityAgent=none"] {
            assert!(args.contains(&std::ffi::OsStr::new(item)));
        }
        assert!(wait(cmd, 1, &AtomicBool::new(true)).is_err());
    }

    #[test]
    fn missing_or_unsafe_existing_key_does_not_get_replaced() {
        let home = tempfile::tempdir().unwrap();
        let dir = key_dir(home.path(), "test-lab");
        fs::create_dir_all(&dir).unwrap();
        fs::write(dir.join("id_ed25519"), b"unexpected existing file").unwrap();
        assert!(prepare_key(&dir).is_err());
        assert_eq!(fs::read(dir.join("id_ed25519")).unwrap(), b"unexpected existing file");
        assert!(!dir.join("verified").exists());
    }
}
