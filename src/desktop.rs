//! Native Windows host. The event loop owns the workbench, figure preview and paper readers.
use rfd::{FileDialog, MessageDialog, MessageLevel};
use std::{
    cell::RefCell, collections::HashMap, error::Error, path::{Component, Path, PathBuf, Prefix},
    process::Command, rc::Rc, sync::{Arc, atomic::{AtomicBool, Ordering}},
};
use tao::{
    dpi::{LogicalSize, PhysicalSize},
    event::{Event, WindowEvent},
    event_loop::{ControlFlow, EventLoopBuilder, EventLoopProxy, EventLoopWindowTarget},
    platform::{
        run_return::EventLoopExtRunReturn,
        windows::{IconExtWindows, WindowBuilderExtWindows},
    },
    window::{Icon, ResizeDirection, Window, WindowBuilder, WindowId},
};
use url::Url;
use wry::{NewWindowResponse, PageLoadEvent, WebContext, WebView, WebViewBuilder, WebViewBuilderExtWindows, WebViewExtWindows};

const TITLE: &str = "苔序 · MossLab";
type DesktopResult<T> = Result<T, Box<dyn Error>>;

#[derive(Clone)]
enum Action {
    WorkbenchFrame(bool),
    Terminal(WindowId, TermCommand),
    ReleasePreview(WindowId),
    Read(Url),
    Follow(WindowId, Url),
    OpenFigure(String),
    CloseFigure(String),
    FocusWorkbench(String),
    ResetFigure,
    Export(i64),
    Download(String),
    CancelDownload(String),
    Transfer(String, serde_json::Value),
    PickFolder(i64, bool),
    OpenFolder(i64),
    SetupSsh(String, String),
    SetupFinished(String, Option<&'static str>),
    CancelSetup(String),
    Exit,
}

fn setup_result(view: &WebView, token: &str, error: Option<&str>) {
    let reply = serde_json::json!([token, error]);
    let _ = view.evaluate_script(&format!("window.mossSshSetupDone?.(...{reply})"));
}

fn approve_setup(window: &Window, host: &str) -> bool {
    MessageDialog::new().set_parent(window).set_title("MossLab · 配置免密登录")
        .set_description(format!(
            "允许这台电脑以后通过密钥登录 {host} 吗？\n\n\
             MossLab 会在本机用户的 .ssh\\mosslab 目录中创建或复用一把无口令的专用密钥，将公钥追加到该账号的 ~/.ssh/authorized_keys。仅在你有权为此账号添加密钥时继续。\n\n\
             在接下来的 OpenSSH 窗口中，请先向管理员核对新主机的指纹，再输入服务器密码。输入时不会显示字符。MossLab 不会接收密码。"
        )).set_buttons(rfd::MessageButtons::YesNo).show() == rfd::MessageDialogResult::Yes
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
    build_window(target, title, true)
}

fn build_window(
    target: &EventLoopWindowTarget<Action>,
    title: &str,
    decorations: bool,
) -> DesktopResult<Rc<Window>> {
    let mut size = LogicalSize::new(1180.0_f64, 820.0_f64);
    if let Some(screen) = target.primary_monitor() {
        let bounds = screen.size().to_logical::<f64>(screen.scale_factor());
        size.width = size.width.min(bounds.width * 0.92);
        size.height = size.height.min(bounds.height * 0.86);
    }
    let window = WindowBuilder::new()
        .with_title(title)
        .with_decorations(decorations)
        .with_undecorated_shadow(!decorations)
        .with_resizable(true)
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

fn focus(window: &Window, view: &WebView) {
    if window.is_minimized() {
        window.set_minimized(false);
    }
    window.set_focus();
    let _ = view.focus();
}

// Use WebView2's new-window contract, not a second navigation. The browser
// associates this blank view with the opener and keeps the original JS objects,
// PTYs and SSH sockets alive when their DOM is moved to the new window.
#[derive(Clone, Copy)]
enum TermCommand {
    Notice,
    Release,
    Minimize,
    Maximize,
    Drag,
    Resize(ResizeDirection),
}

impl TermCommand {
    fn parse(message: &str) -> Option<Self> {
        use ResizeDirection::*;
        Some(match message {
            "notice" => Self::Notice,
            "close" => Self::Release,
            "minimize" => Self::Minimize,
            "maximize" => Self::Maximize,
            "drag" => Self::Drag,
            "resize-n" => Self::Resize(North),
            "resize-ne" => Self::Resize(NorthEast),
            "resize-e" => Self::Resize(East),
            "resize-se" => Self::Resize(SouthEast),
            "resize-s" => Self::Resize(South),
            "resize-sw" => Self::Resize(SouthWest),
            "resize-w" => Self::Resize(West),
            "resize-nw" => Self::Resize(NorthWest),
            _ => return None,
        })
    }
}

fn show_maximized(view: &WebView, maximized: bool) {
    let _ = view.evaluate_script(&format!(
        "document.documentElement.classList.toggle('mt-maximized',{maximized})"));
}

fn request_workbench_close(view: &WebView, proxy: EventLoopProxy<Action>, flow: &mut ControlFlow) {
    let check = view.evaluate_script_with_callback(
        "typeof confirmDesktopClose === 'function' ? confirmDesktopClose() : true",
        move |answer| {
            if answer == "true" {
                let _ = proxy.send_event(Action::Exit);
            }
        },
    );
    if check.is_err() { *flow = ControlFlow::Exit; }
}

fn open_terminal_window(
    target: &EventLoopWindowTarget<Action>,
    proxy: EventLoopProxy<Action>,
    popup_url: String,
    features: wry::NewWindowFeatures,
    previews: PreviewHost,
) -> DesktopResult<Reader> {
    let window = build_window(target, "MossTerm", false)?;
    let id = window.id();
    let navigation = popup_url.clone();
    let title_bar = window.clone();
    // The child only controls its own frame. No SSH launch key, filesystem
    // commands or workbench IPC handler are installed in this WebView.
    let view = WebViewBuilder::new()
        .with_environment(features.opener.environment)
        .with_navigation_handler(move |uri| uri == navigation)
        .with_new_window_req_handler(move |uri, features| previews.request(uri, features))
        .with_document_title_changed_handler(move |title| {
            if title.starts_with("MossTerm · ") { title_bar.set_title(&title); }
        })
        .with_ipc_handler(move |request| {
            if request.uri().to_string() != popup_url { return; }
            if let Some(cmd) = TermCommand::parse(request.body()) {
                let _ = proxy.send_event(Action::Terminal(id, cmd));
            }
        })
        .with_devtools(false)
        .with_default_context_menus(false)
        .with_browser_accelerator_keys(false)
        .with_background_color((33, 43, 44, 255))
        .build(window.as_ref())?;
    window.set_visible(true);
    focus(&window, &view);
    Ok(Reader { view, window })
}

// A preview is an independent, decorated WebView2 window in the same browser
// environment as its opener. The opener moves only its existing viewer nodes.
// Neither a path nor an access capability is embedded in the popup URL.
#[derive(Clone)]
struct PreviewHost {
    url: String,
    target: EventLoopWindowTarget<Action>,
    proxy: EventLoopProxy<Action>,
    active: Rc<RefCell<HashMap<WindowId, Reader>>>,
}

impl PreviewHost {
    fn request(&self, uri: String, features: wry::NewWindowFeatures) -> NewWindowResponse {
        if uri != self.url { return request_reader(&self.proxy, &uri); }
        let Ok(window) = new_window(&self.target, "MossTerm · 文件预览") else {
            return NewWindowResponse::Deny;
        };
        let id = window.id();
        let title_bar = window.clone();
        let reader = self.proxy.clone();
        let close = self.proxy.clone();
        let navigation = self.url.clone();
        let view = WebViewBuilder::new()
            .with_environment(features.opener.environment)
            .with_navigation_handler(move |url| url == navigation)
            .with_new_window_req_handler(move |url, _| request_reader(&reader, &url))
            .with_document_title_changed_handler(move |title| {
                if title.starts_with("MossTerm · ") { title_bar.set_title(&title); }
            })
            .with_ipc_handler(move |request| {
                if request.uri().to_string() != uri { return; }
                if request.body() == "close" {
                    let _ = close.send_event(Action::ReleasePreview(id));
                }
            })
            .with_devtools(false)
            .with_default_context_menus(false)
            .with_browser_accelerator_keys(false)
            .with_download_started_handler(|_, _| false)
            .build(window.as_ref());
        let Ok(view) = view else { return NewWindowResponse::Deny };
        window.set_visible(true);
        focus(&window, &view);
        let webview = view.webview();
        self.active.borrow_mut().insert(id, Reader { view, window });
        NewWindowResponse::Create { webview }
    }
}

fn open_figure(
    target: &EventLoopWindowTarget<Action>,
    context: &mut WebContext,
    proxy: EventLoopProxy<Action>,
    origin: &str,
    token: &str,
) -> DesktopResult<Reader> {
    let window = new_window(target, "MossLab · Codex 文件预览")?;
    // Share the workbench's BroadcastChannel origin, but never its key or IPC handler.
    let url = format!("{origin}figure-window.html#{token}");
    let view = WebViewBuilder::new_with_web_context(context)
        .with_url(url.as_str())
        .with_navigation_handler(move |uri| uri == url)
        .with_new_window_req_handler(move |uri, _| request_reader(&proxy, &uri))
        .with_download_started_handler(|_, _| false)
        .with_devtools(false)
        .with_default_context_menus(false)
        .with_browser_accelerator_keys(false)
        .with_background_color((246, 246, 239, 255))
        .build(window.as_ref())?;
    window.set_visible(true);
    focus(&window, &view);
    Ok(Reader { view, window })
}

fn figure_closed(workbench: &WebView, token: &str) {
    let token = serde_json::json!(token);
    let _ = workbench.evaluate_script(&format!("window.figureWindowClosed?.({token})"));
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

// Keep both local views on their own page. Only the event loop can open a
// separate web reader, without the workbench's IPC bridge or SSH launch key.
fn request_reader(proxy: &EventLoopProxy<Action>, uri: &str) -> NewWindowResponse {
    if let Some(url) = Url::parse(uri).ok().filter(is_web_link) {
        let _ = proxy.send_event(Action::Read(url));
    }
    NewWindowResponse::Deny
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
           tickets: super::remote_files::Tickets, runtime: tokio::runtime::Handle, standalone: bool) -> DesktopResult<()> {
    wry::webview_version().map_err(|_| {
        "启动 MossLab 需要 Microsoft Edge WebView2 Runtime。请安装或修复该运行时，再重新打开工作台。"
    })?;
    let mut events = EventLoopBuilder::<Action>::with_user_event().build();
    let mut context = WebContext::new(Some(data_dir.join("WebView2")));
    let window = new_window(&events, if standalone { "MossTerm" } else { TITLE })?;
    let workbench_id = window.id();
    let mut custom_frame = false;
    let mut workbench_maximized = false;
    let origin = format!("http://127.0.0.1:{port}/");
    let read = events.create_proxy();
    let ipc = events.create_proxy();
    let export = events.create_proxy();
    let reload = events.create_proxy();
    let allowed = origin.clone();
    let ipc_origin = origin.clone();
    let terminal_popup = format!("{origin}mossterm-window.html");
    let terminal: Rc<RefCell<Option<Reader>>> = Rc::new(RefCell::new(None));
    let term_holder = terminal.clone();
    let term_target: EventLoopWindowTarget<Action> = (*events).clone();
    let previews = Rc::new(RefCell::new(HashMap::new()));
    let preview_host = PreviewHost {
        url: format!("{origin}preview-window.html"),
        target: term_target.clone(), proxy: read.clone(), active: previews.clone(),
    };
    let mut term_maximized = false;
    let workbench = WebViewBuilder::new_with_web_context(&mut context)
        .with_initialization_script(format!(
            "if (location.href === '{origin}' && window === top) {{window.mossTerminalKey = '{terminal_key}'; window.mossStartTerm = {standalone}; window.mossNativeFrame = true;}}"
        ))
        .with_url(&origin)
        .with_devtools(false)
        .with_default_context_menus(false)
        .with_browser_accelerator_keys(false)
        .with_background_color((246, 246, 239, 255))
        .with_on_page_load_handler(move |event, _| {
            // A new workbench document no longer owns the old preview channel.
            if matches!(event, PageLoadEvent::Started) {
                let _ = reload.send_event(Action::ResetFigure);
            }
        })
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
        .with_new_window_req_handler(move |uri, features| {
            if uri != terminal_popup { return preview_host.request(uri, features); }
            if term_holder.borrow().is_some() { return NewWindowResponse::Deny; }
            match open_terminal_window(&term_target, read.clone(), uri, features, preview_host.clone()) {
                Ok(child) => {
                    let webview = child.view.webview();
                    *term_holder.borrow_mut() = Some(child);
                    NewWindowResponse::Create { webview }
                }
                Err(_) => NewWindowResponse::Deny,
            }
        })
        .with_ipc_handler(move |request| {
            if request.uri().to_string() != ipc_origin { return; }
            // Only the trusted root document can switch the main window's
            // chrome. A popup always uses its own, separately bound window ID.
            if let Some(message) = request.body().strip_prefix("mt-frame:") {
                let action = match message {
                    "enter" => Action::WorkbenchFrame(true),
                    "leave" => Action::WorkbenchFrame(false),
                    _ => match TermCommand::parse(message) {
                        Some(cmd) => Action::Terminal(workbench_id, cmd),
                        None => return,
                    },
                };
                let _ = ipc.send_event(action);
                return;
            }
            if request.body() == "discard-and-close" {
                let _ = ipc.send_event(Action::Exit);
                return;
            }
            let Ok(message) = serde_json::from_str::<serde_json::Value>(request.body()) else { return };
            let positive = |key: &str| message[key].as_i64().filter(|&n| n > 0);
            let ticket = || message["ticket"].as_str().filter(|s| s.len()==32).map(str::to_owned);
            let request_token = || message["token"].as_str().filter(|s| {
                s.len() == 32 && s.bytes().all(|b| matches!(b, b'0'..=b'9' | b'a'..=b'f'))
            }).map(str::to_owned);
            let action = match message["action"].as_str() {
                Some("open-figure") => request_token().map(Action::OpenFigure),
                Some("close-figure") => request_token().map(Action::CloseFigure),
                Some("focus-workbench") => request_token().map(Action::FocusWorkbench),
                Some("setup-ssh") => request_token().and_then(|token| {
                    let host = message["host"].as_str()?;
                    if !super::directory::valid_host(host) || message.as_object()?.len() != 3 { return None; }
                    Some(Action::SetupSsh(token, host.to_owned()))
                }),
                Some("cancel-ssh-setup") => request_token().map(Action::CancelSetup),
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
    let mut figure: Option<(String, Reader)> = None;
    let mut downloads = HashMap::<String, tokio::sync::oneshot::Sender<()>>::new();
    let mut setup: Option<(String, Arc<AtomicBool>)> = None;
    let actions = events.create_proxy();
    events.run_return(|event, target, flow| {
        *flow = ControlFlow::Wait;
        match event {
            Event::WindowEvent { window_id, event: WindowEvent::CloseRequested, .. }
                if previews.borrow().contains_key(&window_id) =>
            {
                // Let the opener re-adopt the viewer before WebView2 disappears.
                let proxy = actions.clone();
                let result = previews.borrow()[&window_id].view.evaluate_script_with_callback(
                    "window.mtRecallPreview?.()",
                    move |_| { let _ = proxy.send_event(Action::ReleasePreview(window_id)); },
                );
                if result.is_err() { let _ = actions.send_event(Action::ReleasePreview(window_id)); }
            }
            Event::UserEvent(Action::ReleasePreview(id))
            | Event::WindowEvent { window_id: id, event: WindowEvent::Destroyed, .. }
                if previews.borrow().contains_key(&id) =>
            {
                let old = previews.borrow_mut().remove(&id);
                drop(old);
            }
            Event::UserEvent(Action::WorkbenchFrame(enabled)) => {
                if custom_frame != enabled {
                    custom_frame = enabled;
                    window.set_decorations(!enabled);
                }
                if enabled {
                    workbench_maximized = window.is_maximized();
                    show_maximized(&workbench, workbench_maximized);
                }
            }
            Event::WindowEvent { window_id, event: WindowEvent::Resized(_), .. }
                if custom_frame && window_id == workbench_id =>
            {
                let maximized = window.is_maximized();
                if maximized != workbench_maximized {
                    workbench_maximized = maximized;
                    show_maximized(&workbench, maximized);
                }
            }
            Event::UserEvent(Action::Terminal(id, cmd)) => {
                let frame = if id == workbench_id {
                    if !custom_frame && !matches!(cmd, TermCommand::Notice) { return; }
                    window.clone()
                } else {
                    let Some(child) = terminal.borrow().as_ref()
                        .filter(|t| t.window.id() == id).map(|t| t.window.clone()) else { return };
                    child
                };
                match cmd {
                    TermCommand::Release if id == workbench_id => {
                        request_workbench_close(&workbench, actions.clone(), flow);
                    }
                    TermCommand::Release => {
                        term_maximized = false;
                        let old = terminal.borrow_mut().take();
                        drop(old);
                        focus(&window, &workbench);
                    }
                    // An unfocused window may flag its taskbar button. No log
                    // text enters IPC and the active application keeps focus.
                    TermCommand::Notice => {
                        if !frame.is_focused() {
                            frame.request_user_attention(Some(tao::window::UserAttentionType::Informational));
                        }
                    }
                    TermCommand::Minimize => frame.set_minimized(true),
                    TermCommand::Maximize => frame.set_maximized(!frame.is_maximized()),
                    TermCommand::Drag => { let _ = frame.drag_window(); }
                    TermCommand::Resize(direction) => {
                        if !frame.is_maximized() { let _ = frame.drag_resize_window(direction); }
                    }
                }
            }
            Event::WindowEvent { window_id, event, .. }
                if terminal.borrow().as_ref().is_some_and(|t| t.window.id() == window_id) =>
            {
                match event {
                    WindowEvent::CloseRequested => {
                        // Alt+F4 or taskbar close: return the live DOM before dropping the host.
                        let proxy = actions.clone();
                        let result = workbench.evaluate_script_with_callback(
                            "if (window.mossTerm?.floating) window.mossTerm.route('terminal')",
                            move |_| { let _ = proxy.send_event(Action::Terminal(window_id, TermCommand::Release)); },
                        );
                        if result.is_err() {
                            let _ = actions.send_event(Action::Terminal(window_id, TermCommand::Release));
                        }
                    }
                    WindowEvent::Destroyed => {
                        let old = terminal.borrow_mut().take();
                        drop(old);
                    }
                    WindowEvent::Resized(_) => {
                        if let Some(child) = terminal.borrow().as_ref() {
                            let maximized = child.window.is_maximized();
                            if maximized != term_maximized {
                                term_maximized = maximized;
                                show_maximized(&child.view, maximized);
                            }
                        }
                    }
                    _ => {}
                }
            }
            Event::WindowEvent { window_id, event: WindowEvent::CloseRequested | WindowEvent::Destroyed, .. }
                if matches!(&figure, Some((_, reader)) if reader.window.id() == window_id) =>
            {
                if let Some((token, _)) = figure.take() {
                    figure_closed(&workbench, &token);
                }
            }
            Event::WindowEvent { window_id, event: WindowEvent::CloseRequested, .. } => {
                if window_id != window.id() {
                    readers.remove(&window_id);
                    return;
                }
                request_workbench_close(&workbench, actions.clone(), flow);
            }
            Event::UserEvent(Action::OpenFigure(token)) => {
                if let Some((active, reader)) = &figure {
                    if active == &token {
                        focus(&reader.window, &reader.view);
                        return;
                    }
                }
                if let Some((old, _)) = figure.take() {
                    figure_closed(&workbench, &old);
                }
                match open_figure(target, &mut context, actions.clone(), &origin, &token) {
                    Ok(reader) => figure = Some((token, reader)),
                    Err(error) => {
                        figure_closed(&workbench, &token);
                        report_error(error.as_ref());
                    }
                }
            }
            Event::UserEvent(Action::CloseFigure(token)) => {
                if matches!(&figure, Some((active, _)) if active == &token) {
                    figure = None;
                }
            }
            Event::UserEvent(Action::FocusWorkbench(token)) => {
                if matches!(&figure, Some((active, _)) if active == &token) {
                    focus(&window, &workbench);
                }
            }
            Event::UserEvent(Action::ResetFigure) => {
                // A reload may interrupt unmount before the JS cleanup runs.
                if custom_frame {
                    custom_frame = false;
                    window.set_decorations(true);
                }
                let old_previews = std::mem::take(&mut *previews.borrow_mut());
                drop(old_previews);
                let old = terminal.borrow_mut().take();
                drop(old);
                figure = None;
                if let Some((_, stop)) = &setup { stop.store(true, Ordering::Release); }
            }
            Event::UserEvent(Action::SetupSsh(token, host)) => {
                if setup.is_some() {
                    setup_result(&workbench, &token, Some("已有一项登录配置正在进行，请稍后重试。"));
                    return;
                }
                if !approve_setup(&window, &host) {
                    setup_result(&workbench, &token, Some("已取消配置，原有连接未更改。"));
                    return;
                }
                let stop = Arc::new(AtomicBool::new(false));
                setup = Some((token.clone(), stop.clone()));
                let proxy = actions.clone();
                let job = runtime.spawn_blocking(move || super::ssh_setup::run(&host, &stop));
                runtime.spawn(async move {
                    let error = job.await.unwrap_or(Err("配置未完成，请重新测试连接。")).err();
                    let _ = proxy.send_event(Action::SetupFinished(token, error));
                });
            }
            Event::UserEvent(Action::CancelSetup(token)) => {
                if let Some((id, stop)) = &setup {
                    if *id == token { stop.store(true, Ordering::Release); }
                }
            }
            Event::UserEvent(Action::SetupFinished(token, error)) => {
                if setup.as_ref().is_some_and(|(id, _)| *id == token) {
                    setup = None;
                    setup_result(&workbench, &token, error);
                }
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
    if let Some((_, stop)) = setup { stop.store(true, Ordering::Release); }
    Ok(())
}
