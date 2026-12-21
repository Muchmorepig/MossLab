//! Native Windows host. The event loop owns the workbench and any paper readers.
use rfd::{FileDialog, MessageDialog, MessageLevel};
use std::{
    collections::HashMap, error::Error, path::{Component, Path, PathBuf, Prefix},
    process::Command, rc::Rc,
};
use tao::{
    dpi::{LogicalSize, PhysicalSize},
    event::{Event, WindowEvent},
    event_loop::{ControlFlow, EventLoopBuilder, EventLoopProxy, EventLoopWindowTarget},
    platform::{
        run_return::EventLoopExtRunReturn,
        windows::{IconExtWindows, WindowBuilderExtWindows},
    },
    window::{Icon, Window, WindowBuilder, WindowId},
};
use url::Url;
use wry::{NewWindowResponse, WebContext, WebView, WebViewBuilder, WebViewBuilderExtWindows};

const TITLE: &str = "苔序 · MossLab";
type DesktopResult<T> = Result<T, Box<dyn Error>>;

enum Action {
    Read(Url),
    Follow(WindowId, Url),
    Export(i64),
    Download(String),
    CancelDownload(String),
    Transfer(String, serde_json::Value),
    PickFolder(i64, bool),
    OpenFolder(i64),
    Exit,
}

pub fn report_error(error: &dyn Error) {
    MessageDialog::new()
        .set_title(TITLE)
        .set_level(MessageLevel::Error)
        .set_description(error.to_string())
        .show();
}

fn new_window(
    target: &EventLoopWindowTarget<Action>,
    title: &str,
) -> DesktopResult<Rc<Window>> {
    let mut size = LogicalSize::new(1180.0_f64, 820.0_f64);
    if let Some(screen) = target.primary_monitor() {
        let bounds = screen.size().to_logical::<f64>(screen.scale_factor());
        size.width = size.width.min(bounds.width * 0.92);
        size.height = size.height.min(bounds.height * 0.86);
    }
    let window = WindowBuilder::new()
        .with_title(title)
        .with_inner_size(size)
        .with_min_inner_size(LogicalSize::new(360, 320))
        .with_window_icon(Icon::from_resource(1, Some(PhysicalSize::new(32, 32))).ok())
        .with_taskbar_icon(Icon::from_resource(1, Some(PhysicalSize::new(64, 64))).ok())
        .with_visible(false)
        .build(target)?;
    Ok(Rc::new(window))
}

// A paper or figure gets a separate native window, without the workbench IPC bridge.
struct Reader {
    view: WebView,
    window: Rc<Window>,
}

fn reader_title(url: &Url) -> String {
    match url.host_str() {
        Some("127.0.0.1") if url.path().starts_with("/templates/") => "MossLab · 参考图".to_owned(),
        host => format!("MossLab · {}", host.unwrap_or("文献")),
    }
}

fn open_reader(
    target: &EventLoopWindowTarget<Action>,
    context: &mut WebContext,
    proxy: EventLoopProxy<Action>,
    url: Url,
) -> DesktopResult<Reader> {
    let window = new_window(target, &reader_title(&url))?;
    let id = window.id();
    let title_bar = window.clone();
    let view = WebViewBuilder::new_with_web_context(context)
        .with_url(url.as_str())
        .with_navigation_handler(move |uri| {
            let Ok(url) = Url::parse(&uri) else { return false };
            if !is_web_link(&url) { return false; }
            title_bar.set_title(&reader_title(&url));
            true
        })
        .with_new_window_req_handler(move |uri, _| {
            // Follow publisher PDF links in this reader without spawning browser windows.
            if let Ok(url) = Url::parse(&uri) {
                if is_web_link(&url) {
                    let _ = proxy.send_event(Action::Follow(id, url));
                }
            }
            NewWindowResponse::Deny
        })
        .with_devtools(false)
        .build(window.as_ref())?;
    window.set_visible(true);
    Ok(Reader { view, window })
}

fn is_web_link(url: &Url) -> bool {
    matches!(url.scheme(), "https" | "http") && url.host().is_some()
}

fn save_template(window: &Window, data_dir: &Path, id: i64) -> DesktopResult<()> {
    let destination = FileDialog::new()
        .set_parent(window)
        .set_title("保存图表模板")
        .set_file_name(format!("mosslab-template-{id}.zip"))
        .add_filter("ZIP", &["zip"])
        .save_file();
    if let Some(path) = destination {
        let db = super::connection(&data_dir.join("workspace.sqlite3"))?;
        let bytes = super::template_archive(&db, id).map_err(|problem| problem.1)?;
        std::fs::write(path, bytes).map_err(|e| format!("无法保存图表模板。{e}"))?;
    }
    Ok(())
}

fn pick_folder(window: &Window, view: &WebView, id: i64, nas: bool) -> DesktopResult<()> {
    let folder = FileDialog::new()
        .set_parent(window)
        .set_title(if nas { "选择 NAS 共享目录" } else { "选择课题的本地保存位置" })
        .pick_folder();
    let path = serde_json::to_string(&folder.as_deref().and_then(Path::to_str))?;
    view.evaluate_script(&format!("window.mossFolderPicked({id}, {path})"))?;
    Ok(())
}

fn open_folder(data_dir: &Path, project: i64) -> DesktopResult<()> {
    // Only the database may supply the Explorer target. Never take a path from IPC.
    let db = super::connection(&data_dir.join("workspace.sqlite3"))?;
    let folder = super::storage::project_folder(&db, project).map_err(|problem| problem.1)?;
    let path = folder.to_str().ok_or("课题文件夹路径无效")?;
    let path = Path::new(path.strip_prefix(r"\\?\").unwrap_or(path));
    if !matches!(path.components().next(), Some(Component::Prefix(p)) if matches!(p.kind(), Prefix::Disk(_)))
        || !path.is_absolute() || !path.is_dir()
    {
        return Err("本地课题文件夹不可用，请检查保存位置。".into());
    }
    let windows = std::env::var_os("SystemRoot").ok_or("找不到 Windows 系统目录")?;
    Command::new(PathBuf::from(windows).join("explorer.exe")).arg(path).spawn()?;
    Ok(())
}

pub fn run(port: u16, data_dir: &Path, terminal_key: &str,
           tickets: super::remote_files::Tickets, runtime: tokio::runtime::Handle) -> DesktopResult<()> {
    wry::webview_version().map_err(|_| {
        "启动 MossLab 需要 Microsoft Edge WebView2 Runtime。请安装或修复该运行时，再重新打开工作台。"
    })?;
    let mut events = EventLoopBuilder::<Action>::with_user_event().build();
    let mut context = WebContext::new(Some(data_dir.join("WebView2")));
    let window = new_window(&events, TITLE)?;
    let origin = format!("http://127.0.0.1:{port}/");
    let read = events.create_proxy();
    let ipc = events.create_proxy();
    let export = events.create_proxy();
    let allowed = origin.clone();
    let workbench = WebViewBuilder::new_with_web_context(&mut context)
        .with_initialization_script(format!(
            "if (location.href === '{origin}' && window === top) window.mossTerminalKey = '{terminal_key}';"
        ))
        .with_url(&origin)
        .with_devtools(false)
        .with_default_context_menus(false)
        .with_browser_accelerator_keys(false)
        .with_background_color((246, 246, 239, 255))
        .with_navigation_handler(move |uri| {
            let Some(path) = uri.strip_prefix(&allowed) else { return false };
            if let Some(id) = path.strip_prefix("templates/")
                .and_then(|p| p.strip_suffix("/download"))
                .and_then(|n| n.parse::<i64>().ok())
            {
                // Open the modal dialog from the event loop, outside WebView2's callback.
                let _ = export.send_event(Action::Export(id));
                return false;
            }
            true
        })
        .with_new_window_req_handler(move |uri, _| {
            if let Ok(url) = Url::parse(&uri) {
                if is_web_link(&url) {
                    let _ = read.send_event(Action::Read(url));
                }
            }
            NewWindowResponse::Deny
        })
        .with_ipc_handler(move |request| {
            if request.uri().to_string() != origin { return; }
            if request.body() == "discard-and-close" {
                let _ = ipc.send_event(Action::Exit);
                return;
            }
            let Ok(message) = serde_json::from_str::<serde_json::Value>(request.body()) else { return };
            let positive = |key: &str| message[key].as_i64().filter(|&n| n > 0);
            let ticket = || message["ticket"].as_str().filter(|s| s.len()==32).map(str::to_owned);
            let action = match message["action"].as_str() {
                Some("save-remote") => ticket().map(Action::Download),
                Some("cancel-remote") => ticket().map(Action::CancelDownload),
                Some("pick-folder") => positive("id").map(|id| Action::PickFolder(id, message["nas"] == true)),
                Some("open-folder") => positive("project").map(Action::OpenFolder),
                _ => None,
            };
            if let Some(action) = action { let _ = ipc.send_event(action); }
        })
        .build(window.as_ref())?;
    window.set_visible(true);
    let mut readers = HashMap::new();
    let mut downloads = HashMap::<String, tokio::sync::oneshot::Sender<()>>::new();
    let actions = events.create_proxy();
    events.run_return(|event, target, flow| {
        *flow = ControlFlow::Wait;
        match event {
            Event::WindowEvent { window_id, event: WindowEvent::CloseRequested, .. } => {
                if window_id != window.id() {
                    readers.remove(&window_id);
                    return;
                }
                let proxy = actions.clone();
                let check = workbench.evaluate_script_with_callback(
                    "typeof confirmDesktopClose === 'function' ? confirmDesktopClose() : true",
                    move |answer| {
                        if answer == "true" {
                            let _ = proxy.send_event(Action::Exit);
                        }
                    },
                );
                if check.is_err() { *flow = ControlFlow::Exit; }
            }
            Event::UserEvent(Action::Read(url)) => {
                match open_reader(target, &mut context, actions.clone(), url) {
                    Ok(reader) => { readers.insert(reader.window.id(), reader); }
                    Err(error) => report_error(error.as_ref()),
                }
            }
            Event::UserEvent(Action::Follow(id, url)) => {
                if let Some(reader) = readers.get(&id) {
                    if let Err(error) = reader.view.load_url(url.as_str()) {
                        report_error(&error);
                    }
                }
            }
            Event::UserEvent(Action::Export(id)) => {
                if let Err(error) = save_template(&window, data_dir, id) {
                    report_error(error.as_ref());
                }
            }
            Event::UserEvent(Action::Download(id)) => {
                let proxy = actions.clone();
                let ticket = id.clone();
                let report = move |data| { let _ = proxy.send_event(Action::Transfer(ticket.clone(), data)); };
                match super::remote_files::take(&tickets, &id) {
                    Err(e) => report(serde_json::json!({"done":true, "error":e.1})),
                    Ok(source) => {
                        let path = FileDialog::new().set_parent(window.as_ref())
                            .set_title("下载服务器文件").set_file_name(&source.name).save_file();
                        if let Some(path) = path {
                            let (stop, canceled) = tokio::sync::oneshot::channel();
                            downloads.insert(id, stop);
                            runtime.spawn(async move {
                                let result = tokio::select! {
                                    _ = canceled => serde_json::json!({"done":true,"canceled":true}),
                                    saved = super::remote_files::save(source,path,|bytes,total|{
                                        report(serde_json::json!({"bytes":bytes,"total":total}));
                                    }) => match saved {
                                        Ok(()) => serde_json::json!({"done":true}),
                                        Err(e) => serde_json::json!({"done":true, "error":e.1}),
                                    }
                                };
                                report(result);
                            });
                        } else {
                            report(serde_json::json!({"done":true, "canceled":true}));
                        }
                    }
                }
            }
            Event::UserEvent(Action::CancelDownload(id)) => {
                if let Some(stop) = downloads.remove(&id) { let _ = stop.send(()); }
            }
            Event::UserEvent(Action::Transfer(id,data)) => {
                if data["done"]==true { downloads.remove(&id); }
                let arg = serde_json::json!([id,data]);
                let _ = workbench.evaluate_script(&format!("window.remoteFiles?.transfer(...{arg})"));
            }
            Event::UserEvent(Action::PickFolder(id, nas)) => {
                if let Err(error) = pick_folder(&window, &workbench, id, nas) {
                    report_error(error.as_ref());
                }
            }
            Event::UserEvent(Action::OpenFolder(project)) => {
                if let Err(error) = open_folder(data_dir, project) {
                    report_error(error.as_ref());
                }
            }
            Event::UserEvent(Action::Exit) => *flow = ControlFlow::Exit,
            _ => {}
        }
    });
    Ok(())
}
