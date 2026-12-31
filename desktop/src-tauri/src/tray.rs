use super::{can_restore_direct, local_page, request, Host};
use serde_json::{json, Value};
use std::sync::atomic::{AtomicBool, Ordering::SeqCst};
use tauri::{
    menu::{Menu, MenuItem},
    tray::{MouseButton, MouseButtonState, TrayIconBuilder, TrayIconEvent},
    AppHandle, Emitter, Manager, PhysicalPosition, PhysicalSize, WebviewUrl,
    WebviewWindow, WebviewWindowBuilder,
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
    opening: AtomicBool,
}

pub fn refresh(app: &AppHandle) {
    if let Some(window) = app.get_webview_window("main") {
        let _ = window.emit("roamdeck-refresh", ());
    }
}

pub fn restore(app: &AppHandle) {
    if let Some(state) = app.try_state::<Closing>() {
        state.pending.store(false, SeqCst);
    }
    if let Some(popup) = app.get_webview_window("tray-menu") {
        let _ = popup.hide();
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
    waiting: bool,
    resume: bool,
}

impl Snapshot {
    fn read(s: &Value) -> Option<Self> {
        let entries = s["activeEntries"].as_array()?;
        let hosted = s["hostedTasks"].as_bool()?;
        let shared = s["shared"].as_bool()? || s["sharingStarted"].as_bool()?;
        let waiting = s["startup"]["waiting"] == true;
        let mut labels = Vec::new();
        if waiting {
            labels.push("等待 Codex 恢复直连");
        }
        for entry in entries {
            labels.push(match entry.as_str()? {
                "direct" if s["direct"]["degraded"] == true => "IPv6 直连已开启，有警告",
                "direct" if s["direct"]["online"] == true => "IPv6 直连已开启",
                "direct" if s["direct"]["error"].as_str().is_some_and(|e| !e.is_empty()) => "直连待重试",
                "direct" => "直连启动中",
                "lan" => "局域网已开启",
                "tailscale" if s["tailscale"]["error"].as_str().is_some_and(|e| !e.is_empty()) => "Tailscale 已暂停",
                "tailscale" => "Tailscale IPv4 已开启",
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
            waiting,
            resume: s["startup"]["armed"] == true,
        })
    }

    fn keep_running(&self) -> bool {
        self.remote || self.hosted || self.shared || self.waiting
    }

    fn exit_warning(&self) -> Option<&'static str> {
        match (self.remote, self.hosted) {
            (true, true) => Some("退出会关闭所有手机入口，并可能中断漫游终端托管的任务。"),
            (true, false) if self.resume => Some("退出会断开手机。下次启动将恢复 IPv6 直连。若要保持关闭，请先在菜单中关闭直连。"),
            (true, false) => Some("退出会关闭所有手机入口，手机将无法继续连接。"),
            (false, true) => Some("退出可能中断漫游终端托管的任务。"),
            _ => None,
        }
    }
}

// Restrict this second window to display labels and a small number of explicit
// menu actions. In particular it never receives the desktop status object.
fn menu_info(s: &Value) -> Option<Value> {
    let snapshot = Snapshot::read(s)?;
    let direct = &s["direct"];
    let paused = s["tailscale"]["error"].as_str().is_some_and(|e| !e.is_empty());
    let problem = direct["degraded"] == true
        || [&s["startup"]["error"], &s["startup"]["readError"], &direct["error"]]
            .iter().any(|field| field.as_str().is_some_and(|v| !v.is_empty()));
    let ready = can_restore_direct(s) && s["bridge"] != "read"
        && s["passwordError"] == "" && s["configError"] == "";
    let (operation, label) = if snapshot.waiting { ("stop", "取消恢复直连") }
        else if snapshot.direct { ("stop", "关闭 IPv6 直连") }
        else if ready { ("start", "开启 IPv6 直连") }
        else { ("home", "管理手机入口") };
    let badge = if s["shared"] == true { "Codex 已共享" }
        else if s["sharingStarted"] == true { "Codex 启动中" }
        else if s["desktop"] == "running" { "独立运行" }
        else { "Codex 未启动" };
    let line = if problem && !snapshot.direct { "直连需要检查" } else if !snapshot.remote && !snapshot.waiting && !snapshot.hosted {
        "手机入口已关闭"
    } else { &snapshot.line };
    let extra = line.matches(" · ").count();
    let summary = if extra > 0 {
        let first = match line.split(" · ").next().unwrap_or_default() {
            "IPv6 直连已开启，有警告" => "直连开启，有警告",
            "等待 Codex 恢复直连" => "等待 Codex",
            label => label,
        };
        format!("{first} · 另 {extra} 项")
    } else { line.to_string() };
    let tone = if problem || paused { "warn" } else if direct["online"] == true || s["lan"].is_object()
        || s["tailscale"].is_object() || s["edge"] == "online" {
        "on"
    } else if snapshot.remote || snapshot.waiting { "busy" } else { "off" };
    Some(json!({"line":summary, "detail":line, "badge":badge, "tone":tone, "operation":operation, "label":label,
                "auto":s["startup"]["autoStart"] == true}))
}

#[tauri::command]
pub async fn tray_action(window: WebviewWindow, action: String) -> Result<Value, String> {
    if !local_page(&window, "tray-menu") {
        return Err("菜单来源不可用".into());
    }
    let app = window.app_handle().clone();
    if action == "status" {
        let host = app.state::<Host>().inner().clone();
        return tauri::async_runtime::spawn_blocking(move || {
            let value = request(&host, "status", json!({}))?;
            menu_info(&value).ok_or_else(|| "状态不可用".to_owned())
        }).await.map_err(|_| "无法检查连接")?;
    }
    if action == "start" || action == "stop" {
        let host = app.state::<Host>().inner().clone();
        let result = tauri::async_runtime::spawn_blocking(move || {
            // Hold the same lock for the recheck and the action. A stale
            // click must never toggle the new state in the opposite direction.
            let mut slot = host.lock().map_err(|_| "状态不可用")?;
            let backend = slot.as_mut().ok_or("本地服务不可用")?;
            let current = menu_info(&backend.call("status", json!({}))?).ok_or("状态不可用")?;
            if current["operation"] != action { return Ok(current); }
            let method = if action == "start" { "direct_start" } else { "direct_stop" };
            let value = backend.call(method, json!({}))?;
            menu_info(&value).ok_or_else(|| "状态不可用".to_owned())
        }).await.map_err(|_| "未完成操作")?;
        refresh(&app);
        return result;
    }
    let _ = window.hide();
    match action.as_str() {
        "hide" => {}
        "open" | "home" | "settings" => {
            restore(&app);
            if action != "open" {
                if let Some(main) = app.get_webview_window("main") {
                    let _ = main.emit("roamdeck-navigate", action.as_str());
                }
            }
        }
        "quit" => close(&app, true),
        _ => return Err("菜单操作不可用".into()),
    }
    Ok(Value::Null)
}

// Windows reports the cursor and the monitor's usable area in physical pixels.
// Prefer the space above the icon, including on monitors with negative origins.
fn popup_rect(cursor: (i32, i32), origin: (i32, i32), area: (u32, u32), scale: f64) -> (i32, i32, u32, u32) {
    let width = ((292.0 * scale).round() as u32).min(area.0);
    let height = ((264.0 * scale).round() as u32).min(area.1);
    let left = cursor.0 - width as i32 + (26.0 * scale) as i32;
    let above = cursor.1 - height as i32;
    let top = if above >= origin.1 { above } else { cursor.1 };
    (left.clamp(origin.0, origin.0 + (area.0 - width) as i32),
     top.clamp(origin.1, origin.1 + (area.1 - height) as i32), width, height)
}

fn popup(app: &AppHandle, pos: PhysicalPosition<f64>) -> tauri::Result<()> {
    let Some(monitor) = app.monitor_from_point(pos.x, pos.y)?.or(app.primary_monitor()?) else {
        restore(app);
        return Ok(());
    };
    let area = monitor.work_area();
    let (x, y, w, h) = popup_rect((pos.x as i32, pos.y as i32),
        (area.position.x, area.position.y), (area.size.width, area.size.height), monitor.scale_factor());
    let menu = match app.get_webview_window("tray-menu") {
        Some(window) => window,
        None => WebviewWindowBuilder::new(app, "tray-menu", WebviewUrl::App("tray.html".into()))
            .title("漫游终端快捷菜单").visible(false).focused(false)
            .decorations(false).shadow(false).transparent(true)
            .always_on_top(true).skip_taskbar(true).resizable(false)
            .minimizable(false).maximizable(false).disable_drag_drop_handler()
            .inner_size(292., 264.).build()?,
    };
    menu.set_position(PhysicalPosition::new(x, y))?;
    menu.set_size(PhysicalSize::new(w, h))?;
    menu.show()?;
    menu.set_focus()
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
            TrayIconEvent::Click { button: MouseButton::Right, button_state: MouseButtonState::Up, position, .. } => {
                if tray.app_handle().state::<Closing>().opening.swap(true, SeqCst) { return; }
                let (tray, summary, stop) = (tray.clone(), summary.clone(), stop.clone());
                tauri::async_runtime::spawn_blocking(move || {
                    let shown = popup(tray.app_handle(), position);
                    tray.app_handle().state::<Closing>().opening.store(false, SeqCst);
                    if shown.is_ok() { return; }
                    // Retain a native fallback if WebView2 cannot create the flyout.
                    let snapshot = status(tray.app_handle());
                    let line = snapshot.as_ref().map_or("暂时无法读取状态", |s| s.line.as_str());
                    let _ = summary.set_text(line);
                    let _ = stop.set_enabled(snapshot.is_some_and(|s| s.direct || s.waiting));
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
                    } else {
                        refresh(&app);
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
                  snapshot(&["tailscale"], false, false, false),
                  snapshot(&["ngrok"], false, false, false), snapshot(&["direct"], false, false, false),
                  snapshot(&["lan", "ngrok", "direct", "tailscale"], true, true, false)] {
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

    #[test]
    fn popup_stays_in_work_area_at_different_dpi_and_origins() {
        for (cursor, origin, area, scale) in [
            ((1805,1068), (0,0), (1920,1040), 1.0),
            ((-2390,44), (-2400,40), (2400,1360), 1.5),
            ((3900,-60), (2200,-1300), (1700,1210), 2.0),
            ((100,25), (0,30), (200,180), 1.0),
        ] {
            let (x,y,w,h) = popup_rect(cursor, origin, area, scale);
            assert!(x >= origin.0 && x + w as i32 <= origin.0 + area.0 as i32);
            assert!(y >= origin.1 && y + h as i32 <= origin.1 + area.1 as i32);
        }
    }

    #[test]
    fn tray_exposes_only_safe_labels_and_rechecks_start_conditions() {
        let mut state = json!({"activeEntries":[], "hostedTasks":false, "desktop":"running",
            "shared":true, "sharingStarted":false, "passwordError":"", "configError":"", "bridge":"off",
            "startup":{"waiting":false,"autoStart":true}, "direct":{"host":"never-show.test",
                "configured":true, "active":false, "certStatus":"valid", "configError":"",
                "devicesError":"", "code":"sensitive-code","devices":[{"id":"sensitive-id"}]}});
        let info = menu_info(&state).unwrap();
        assert_eq!(info["operation"], "start");
        assert_eq!(info["auto"], true);
        assert!(!info.to_string().contains("sensitive"));
        assert!(!info.to_string().contains("never-show"));
        state["bridge"] = json!("read");
        assert_eq!(menu_info(&state).unwrap()["operation"], "home");
        state["bridge"] = json!("off");
        state["desktop"] = json!("stopped");
        state["shared"] = json!(false);
        assert_eq!(menu_info(&state).unwrap()["operation"], "home");
        state["startup"]["waiting"] = json!(true);
        assert!(Snapshot::read(&state).unwrap().keep_running());
        assert_eq!(menu_info(&state).unwrap()["operation"], "stop");
        state["startup"]["waiting"] = json!(false);
        state["activeEntries"] = json!(["direct"]);
        state["direct"]["active"] = json!(true);
        state["direct"]["online"] = json!(true);
        assert_eq!(menu_info(&state).unwrap()["tone"], "on");
        state["direct"]["degraded"] = json!(true);
        assert_eq!(menu_info(&state).unwrap()["tone"], "warn");
        assert_eq!(menu_info(&state).unwrap()["operation"], "stop");
    }
}
