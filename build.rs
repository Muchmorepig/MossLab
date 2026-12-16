use std::process::Command;
fn main() {
    #[cfg(windows)]
    windows_resources();
    println!("cargo:rerun-if-changed=tools/prepare_web.py");
    for python in ["python3", "python"] {
        if let Ok(status) = Command::new(python).arg("tools/prepare_web.py").status() {
            assert!(status.success(), "Unable to prepare the bundled document parsers");
            return;
        }
    }
    panic!("Building MossLab requires Python 3 to prepare the bundled document parsers");
}

#[cfg(windows)]
fn windows_resources() {
    use image::{codecs::ico::{IcoEncoder, IcoFrame}, imageops::FilterType, ExtendedColorType};
    use std::{env, fs::File, path::PathBuf};

    println!("cargo:rerun-if-changed=mosslab/assets/mosslab-logo.webp");
    // Use the plant mark on the left of the existing wordmark for the taskbar.
    let mark = image::open("mosslab/assets/mosslab-logo.webp").unwrap().crop_imm(25, 28, 186, 186);
    let frames: Vec<_> = [16, 24, 32, 48, 64, 128, 256].into_iter().map(|size| {
        let scaled = mark.resize_exact(size, size, FilterType::Lanczos3).to_rgba8();
        IcoFrame::as_png(&scaled, size, size, ExtendedColorType::Rgba8).unwrap()
    }).collect();
    let path = PathBuf::from(env::var_os("OUT_DIR").unwrap()).join("mosslab.ico");
    IcoEncoder::new(File::create(&path).unwrap()).encode_images(&frames).unwrap();
    winresource::WindowsResource::new()
        .set_icon(path.to_str().unwrap())
        .set("ProductName", "MossLab")
        .set("FileDescription", "MossLab")
        .compile().expect("Failed to embed the MossLab icon");
}
