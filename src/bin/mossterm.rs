//! Small second entry point. All application logic stays in the sibling MossLab.
#![deny(unsafe_code)]
#![cfg_attr(windows, windows_subsystem = "windows")]

use std::{env, io, process::Command};

fn launch() -> io::Result<()> {
    let core = env::current_exe()?.with_file_name(format!("mosslab{}", env::consts::EXE_SUFFIX));
    let mut app = Command::new(core);
    app.arg("--mossterm").args(env::args_os().skip(1));

    #[cfg(unix)]
    {
        use std::os::unix::process::CommandExt;
        Err(app.exec())
    }
    #[cfg(windows)]
    {
        if env::args_os().len() == 1 {
            app.spawn()?;
            return Ok(());
        }
        // Preserve exit codes when invoked from a terminal or build script.
        std::process::exit(app.status()?.code().unwrap_or(1))
    }
}

fn main() {
    if let Err(error) = launch() {
        let message = format!("无法启动 MossTerm。请完整解压并保留同一目录中的 MossLab 主程序。\n{error}");
        eprintln!("{message}");
        #[cfg(windows)]
        if env::args_os().len() == 1 {
            rfd::MessageDialog::new()
                .set_title("MossTerm")
                .set_level(rfd::MessageLevel::Error)
                .set_description(message)
                .show();
        }
        std::process::exit(1);
    }
}
