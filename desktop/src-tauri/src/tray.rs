use super::{request, Host};
use serde_json::{json, Value};
use std::sync::atomic::{AtomicBool, Ordering::SeqCst};
use tauri::{
    menu::{Menu, MenuItem},
    tray::{MouseButton, MouseButtonState, TrayIconBuilder, TrayIconEvent},
    AppHandle, Emitter, Manager,
};
use windows::{
    core::{w, HSTRING},
    Win32::UI::WindowsAndMessaging::{
        MessageBoxW, IDYES, MB_DEFBUTTON2, MB_ICONWARNING, MB_SETFOREGROUND, MB_YESNO,
    },
};

#[derive(Default)]
pub struct Closing {
    pending: AtomicBool,
    hinted: AtomicBool,
}

pub fn restore(app: &AppHandle) {
    if let Some(state) = app.try_state::<Closing>() {
        state.pending.store(false, SeqCst);
    }
    if let Some(window) = app.get_webview_window("main") {
        let _ = window.show();
        let _ = window.unminimize();
        let _ = window.set_focus();
        let _ = window.emit("roamdeck-refresh", ());
    }
}

// Discard URLs, QR codes and all credentials before crossing into the tray.
#[derive(Debug, PartialEq)]
struct Snapshot {
    line: String,
    direct: bool,
    remote: bool,
    hosted: bool,
    shared: bool,
}

impl Snapshot {
    fn read(s: &Value) -> Option<Self> {
        let entries = s["activeEntries"].as_array()?;
        let hosted = s["hostedTasks"].as_bool()?;
        let shared = s["shared"].as_bool()? || s["sharingStarted"].as_bool()?;
        let mut labels = Vec::new();
        for entry in entries {
            labels.push(match entry.as_str()? {
                "direct" if s["direct"]["degraded"] == true => "IPv6 直连已开启，有警告",
                "direct" if s["direct"]["online"] == true => "IPv6 直连已开启",
                "direct" if s["direct"]["error"].as_str().is_some_and(|e| !e.is_empty()) => "直连待重试",
                "direct" => "直连启动中",
                "lan" => "局域网已开启",
                "ngrok" if s["edge"] == "online" => "ngrok 已开启",
                "ngrok" => "ngrok 连接中",
                _ => return None,
            });
        }
        if hosted {
            labels.push("有托管任务");
        }
        if labels.is_empty() {
            labels.push(if s["shared"] == true { "Codex 已共享" }
                        else if shared { "Codex 启动中" } else { "手机入口已关闭" });
        }
        Some(Self {
            line: labels.join(" · "),
            direct: entries.iter().any(|entry| entry == "direct"),
            remote: !entries.is_empty(),
            hosted,
            shared,
        })
    }

    fn keep_running(&self) -> bool {
        self.remote || self.hosted || self.shared
    }

    fn exit_warning(&self) -> Option<&'static str> {
        match (self.remote, self.hosted) {
            (true, true) => Some("退出会关闭所有手机入口，并可能中断漫游终端托管的任务。"),
            (true, false) => Some("退出会关闭所有手机入口，手机将无法继续连接。"),
            (false, true) => Some("退出可能中断漫游终端托管的任务。"),
            _ => None,
        }
    }
}

fn status(app: &AppHandle) -> Option<Snapshot> {
    let value = request(&app.state::<Host>(), "status", json!({})).ok()?;
    Snapshot::read(&value)
}

fn confirm_exit(warning: &str) -> bool {
    let message = HSTRING::from(format!("{warning}\n\n要完全退出漫游终端吗？"));
    unsafe {
        MessageBoxW(None, &message, w!("漫游终端 · 完全退出"),
                    MB_YESNO | MB_ICONWARNING | MB_DEFBUTTON2 | MB_SETFOREGROUND) == IDYES
    }
}

pub fn close(app: &AppHandle, explicit: bool) {
    if app.state::<Closing>().pending.swap(true, SeqCst) {
        return;
    }
    let app = app.clone();
    // Neither the stdio lock nor a Windows dialog should block the Tauri event loop.
    tauri::async_runtime::spawn_blocking(move || {
        let snapshot = status(&app);
        let closing = app.state::<Closing>();
        if !closing.pending.load(SeqCst) {
            return;
        }
        if !explicit && snapshot.as_ref().is_none_or(Snapshot::keep_running) {
            if let Some(window) = app.get_webview_window("main") {
                if !closing.hinted.swap(true, SeqCst) {
                    let _ = window.emit("roamdeck-tray-hint", "漫游终端将继续在后台运行，可从系统托盘完全退出。");
                    std::thread::sleep(std::time::Duration::from_millis(1400));
                }
                if closing.pending.load(SeqCst) {
                    let _ = window.hide();
                }
            }
        } else {
            let warning = match snapshot {
                Some(ref s) => s.exit_warning(),
                None => Some("当前状态无法读取。退出可能断开手机连接或中断托管任务。"),
            };
            if warning.is_none_or(confirm_exit) && closing.pending.load(SeqCst) {
                app.exit(0);
                return;
            }
        }
        closing.pending.store(false, SeqCst);
    });
}

pub fn install(app: &tauri::App) -> tauri::Result<()> {
    let open = MenuItem::with_id(app, "restore", "打开漫游终端", true, None::<&str>)?;
    let summary = MenuItem::with_id(app, "summary", "正在读取状态…", false, None::<&str>)?;
    let stop = MenuItem::with_id(app, "stop-direct", "关闭直连", false, None::<&str>)?;
    let quit = MenuItem::with_id(app, "quit", "完全退出", true, None::<&str>)?;
    let menu = Menu::with_items(app, &[&open, &summary, &stop, &quit])?;
    TrayIconBuilder::with_id("roamdeck")
        .icon(app.default_window_icon().expect("缺少漫游终端图标").clone())
        .tooltip("漫游终端 · 点击打开，右键管理")
        .menu(&menu)
        .show_menu_on_left_click(false)
        .show_menu_on_right_click(false)
        .on_tray_icon_event(move |tray, event| match event {
            TrayIconEvent::Click { button: MouseButton::Left, button_state: MouseButtonState::Up, .. }
            | TrayIconEvent::DoubleClick { button: MouseButton::Left, .. } => restore(tray.app_handle()),
            TrayIconEvent::Click { button: MouseButton::Right, button_state: MouseButtonState::Up, .. } => {
                // The hidden WebView can be suspended. Refresh on demand without a poll loop.
                let (tray, summary, stop) = (tray.clone(), summary.clone(), stop.clone());
                tauri::async_runtime::spawn_blocking(move || {
                    let snapshot = status(tray.app_handle());
                    let line = snapshot.as_ref().map_or("暂时无法读取状态", |s| s.line.as_str());
                    let _ = summary.set_text(line);
                    let _ = stop.set_enabled(snapshot.is_some_and(|s| s.direct));
                    let _ = tray.show_menu();
                });
            }
            _ => {}
        })
        .on_menu_event(|app, event| match event.id().as_ref() {
            "restore" => restore(app),
            "stop-direct" => {
                let app = app.clone();
                tauri::async_runtime::spawn_blocking(move || {
                    if request(&app.state::<Host>(), "direct_stop", json!({})).is_err() {
                        restore(&app);
                    } else if let Some(window) = app.get_webview_window("main") {
                        let _ = window.emit("roamdeck-refresh", ());
                    }
                });
            }
            "quit" => close(app, true),
            _ => {}
        })
        .build(app)?;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn snapshot(entries: &[&str], hosted: bool, shared: bool, starting: bool) -> Snapshot {
        Snapshot::read(&json!({"activeEntries": entries, "hostedTasks": hosted,
            "shared": shared, "sharingStarted": starting})).unwrap()
    }

    #[test]
    fn idle_exits_and_shared_stays_without_exit_warning() {
        assert!(!snapshot(&[], false, false, false).keep_running());
        for s in [snapshot(&[], false, true, false), snapshot(&[], false, false, true)] {
            assert!(s.keep_running());
            assert_eq!(s.exit_warning(), None);
        }
    }

    #[test]
    fn warn_on_hosted_tasks_and_each_running_or_starting_entry() {
        for s in [snapshot(&[], true, false, false), snapshot(&["lan"], false, false, false),
                  snapshot(&["ngrok"], false, false, false), snapshot(&["direct"], false, false, false),
                  snapshot(&["lan", "ngrok", "direct"], true, true, false)] {
            assert!(s.keep_running());
            assert!(s.exit_warning().is_some());
            assert_eq!(s.direct, s.line.contains("直连"));
        }
    }

    #[test]
    fn unavailable_state_never_means_idle() {
        assert!(Snapshot::read(&json!({})).is_none());
        assert!(Snapshot::read(&json!({"activeEntries": ["unexpected"], "hostedTasks": false,
                "shared": false, "sharingStarted": false})).is_none());
    }
}
