//! The same helpers and wire formats work over OpenSSH and a local Unix pipe.
//! Only pass a host that came from a verified binding, or a freshly validated
//! connection. The reserved local marker is not a valid OpenSSH destination.
use super::{directory, mossterm};
use std::process::Command;

pub(super) fn script(host: &str) -> Command {
    if mossterm::is_local(host) {
        let mut python = Command::new("python3");
        python.args(["-I", "-S", "-"]);
        python
    } else {
        let mut ssh = directory::ssh_connection(host);
        ssh.arg("python3 -I -");
        ssh
    }
}

// Load exactly the embedded source bytes, leaving the rest of stdin for the
// configuration and PTY frames. Neither paths nor user input enter the argv.
pub(super) fn relay(host: &str, bytes: usize, probe: bool) -> Command {
    let boot = format!("import sys;exec(sys.stdin.buffer.read({bytes}))");
    if mossterm::is_local(host) {
        let mut python = Command::new("python3");
        python.args(["-I", "-S", "-u", "-c", &boot]);
        python
    } else {
        let mut ssh = directory::ssh_connection(host);
        let suffix = if probe { " codex-status" } else { "" };
        ssh.arg(format!("python3 -I -u -c '{boot}'{suffix}"));
        ssh
    }
}

pub(super) fn launch_error(host: &str) -> &'static str {
    if mossterm::is_local(host) {
        "无法启动本机 python3。请安装 Python 3.7 或更高版本，并检查 PATH。"
    } else {
        "无法启动本机 OpenSSH 客户端。"
    }
}
