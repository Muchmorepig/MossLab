//! Native Windows host. The event loop owns the workbench and any paper readers.
use rfd::{FileDialog, MessageDialog, MessageLevel};
use std::{collections::HashMap, error::Error, path::Path, rc::Rc};
use tao::{
    dpi::{LogicalSize, PhysicalSize},
    event::{Event, WindowEvent},
    event_loop::{ControlFlow, EventLoopBuilder, EventLoopWindowTarget},
    platform::{
        run_return::EventLoopExtRunReturn,
        windows::{IconExtWindows, WindowBuilderExtWindows},
    },
    window::{Icon, Window, WindowBuilder},
};
use url::Url;
use wry::{NewWindowResponse, WebContext, WebView, WebViewBuilder, WebViewBuilderExtWindows};

const TITLE: &str = "苔序 · MossLab";
type DesktopResult<T> = Result<T, Box<dyn Error>>;

enum Action {
    Read(Url),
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
    _view: WebView,
    window: Rc<Window>,
}

fn open_reader(
    target: &EventLoopWindowTarget<Action>,
    context: &mut WebContext,
    url: Url,
) -> DesktopResult<Reader> {
    let title = match url.host_str() {
        Some("127.0.0.1") => "MossLab · 参考图".to_owned(),
        host => format!("MossLab · {}", host.unwrap_or("文献")),
    };
    let window = new_window(target, &title)?;
    let view = WebViewBuilder::new_with_web_context(context)
        .with_url(url.as_str())
        .with_navigation_handler(|uri| matches!(Url::parse(&uri), Ok(u) if is_web_link(&u)))
        .with_new_window_req_handler(|_, _| NewWindowResponse::Deny)
        .with_devtools(false)
        .build(window.as_ref())?;
    window.set_visible(true);
    Ok(Reader { _view: view, window })
}

fn is_web_link(url: &Url) -> bool {
    matches!(url.scheme(), "https" | "http") && url.host().is_some()
}

pub fn run(port: u16, data_dir: &Path) -> DesktopResult<()> {
    wry::webview_version().map_err(|_| {
        "启动 MossLab 需要 Microsoft Edge WebView2 Runtime。请安装或修复该运行时，再重新打开工作台。"
    })?;
    let mut events = EventLoopBuilder::<Action>::with_user_event().build();
    let mut context = WebContext::new(Some(data_dir.join("WebView2")));
    let window = new_window(&events, TITLE)?;
    let origin = format!("http://127.0.0.1:{port}/");
    let read = events.create_proxy();
    let close = events.create_proxy();
    let save_parent = window.clone();
    let allowed = origin.clone();
    let workbench = WebViewBuilder::new_with_web_context(&mut context)
        .with_url(&origin)
        .with_devtools(false)
        .with_default_context_menus(false)
        .with_browser_accelerator_keys(false)
        .with_background_color((246, 246, 239, 255))
        .with_navigation_handler(move |uri| uri.starts_with(&allowed))
        .with_new_window_req_handler(move |uri, _| {
            if let Ok(url) = Url::parse(&uri) {
                if is_web_link(&url) {
                    let _ = read.send_event(Action::Read(url));
                }
            }
            NewWindowResponse::Deny
        })
        .with_download_started_handler(move |_, path| {
            let Some(name) = path.file_name() else { return false };
            let save = FileDialog::new()
                .set_parent(save_parent.as_ref())
                .set_title("保存图表模板")
                .set_file_name(name.to_string_lossy())
                .add_filter("ZIP", &["zip"]);
            if let Some(dest) = save.save_file() {
                *path = dest;
                return true;
            }
            false
        })
        .with_ipc_handler(move |request| {
            if request.body() == "discard-and-close" && request.uri().to_string() == origin {
                let _ = close.send_event(Action::Exit);
            }
        })
        .build(window.as_ref())?;
    window.set_visible(true);
    let mut readers = HashMap::new();
    let exit = events.create_proxy();
    events.run_return(|event, target, flow| {
        *flow = ControlFlow::Wait;
        match event {
            Event::WindowEvent { window_id, event: WindowEvent::CloseRequested, .. } => {
                if window_id != window.id() {
                    readers.remove(&window_id);
                    return;
                }
                let proxy = exit.clone();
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
                match open_reader(target, &mut context, url) {
                    Ok(reader) => { readers.insert(reader.window.id(), reader); }
                    Err(error) => report_error(error.as_ref()),
                }
            }
            Event::UserEvent(Action::Exit) => *flow = ControlFlow::Exit,
            _ => {}
        }
    });
    Ok(())
}
