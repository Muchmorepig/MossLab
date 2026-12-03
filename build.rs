use std::process::Command;
fn main() {
    println!("cargo:rerun-if-changed=tools/prepare_web.py");
    for python in ["python3", "python"] {
        if let Ok(status) = Command::new(python).arg("tools/prepare_web.py").status() {
            assert!(status.success(), "Unable to prepare the bundled document parsers");
            return;
        }
    }
    panic!("Building MossLab requires Python 3 to prepare the bundled document parsers");
}
