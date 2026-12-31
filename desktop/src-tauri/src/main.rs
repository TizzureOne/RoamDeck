#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

use serde_json::{json, Value};
use std::io::{BufRead, BufReader, Write};
use std::os::windows::process::CommandExt;
use std::path::Path;
use std::process::{Child, ChildStdin, ChildStdout, Command, Stdio};
use std::sync::{Arc, Mutex};
use tauri::Manager;
use windows::Win32::{
    Graphics::Dwm::{DwmSetWindowAttribute, DWMWA_BORDER_COLOR, DWMWA_CAPTION_COLOR,
                    DWMWA_COLOR_NONE, DWMWA_TEXT_COLOR},
    UI::Accessibility::{HCF_HIGHCONTRASTON, HIGHCONTRASTW},
    UI::WindowsAndMessaging::{SystemParametersInfoW, SPI_GETHIGHCONTRAST},
};

mod tray;

struct Backend {
    child: Child,
    input: ChildStdin,
    output: BufReader<ChildStdout>,
}

impl Backend {
    fn start(root: &Path) -> Result<Self, String> {
        let mut child = Command::new(root.join("runtime/python.exe"))
            .args(["-I", "-B", "-u"])
            .arg(root.join("bridge/desktop_host.py"))
            .current_dir(root)
            .creation_flags(0x08000000)
            .stdin(Stdio::piped()).stdout(Stdio::piped()).stderr(Stdio::null())
            .spawn().map_err(|_| "无法启动运行环境，请重新安装或完整解压程序。")?;
        let input = child.stdin.take().ok_or("启动通信失败")?;
        let output = BufReader::new(child.stdout.take().ok_or("启动通信失败")?);
        Ok(Self { child, input, output })
    }

    fn call(&mut self, action: &str, fields: Value) -> Result<Value, String> {
        let request = json!({"action": action, "fields": fields});
        serde_json::to_writer(&mut self.input, &request).map_err(|_| "本地服务已断开")?;
        self.input.write_all(b"\n").and_then(|_| self.input.flush()).map_err(|_| "本地服务已断开")?;
        let mut line = String::new();
        self.output.read_line(&mut line).map_err(|_| "读取本地状态失败")?;
        let reply: Value = serde_json::from_str(&line).map_err(|_| "本地服务未就绪，请重新打开应用。")?;
        if reply["ok"] == true { Ok(reply["value"].clone()) }
        else { Err(reply["error"].as_str().unwrap_or("操作未完成").to_owned()) }
    }
}

type Host = Arc<Mutex<Option<Backend>>>;

fn request(host: &Host, action: &str, fields: Value) -> Result<Value, String> {
    let mut slot = host.lock().map_err(|_| "本地服务不可用")?;
    if slot.is_none() {
        let exe = std::env::current_exe().map_err(|_| "无法定位程序目录")?;
        *slot = Some(Backend::start(exe.parent().ok_or("无法定位程序目录")?)?);
    }
    let backend = slot.as_mut().ok_or("本地服务不可用")?;
    let result = backend.call(action, fields);
    if backend.child.try_wait().ok().flatten().is_some() { *slot = None; }
    result
}

fn local_page(window: &tauri::WebviewWindow, label: &str) -> bool {
    window.label() == label && window.url().is_ok_and(|url|
        matches!((url.scheme(), url.host_str()), ("http" | "https", Some("tauri.localhost")) | ("tauri", Some("localhost"))))
}

#[tauri::command]
async fn control(window: tauri::WebviewWindow, state: tauri::State<'_, Host>, action: String, fields: Value) -> Result<Value, String> {
    if !local_page(&window, "main") || !matches!(action.as_str(),
        "startup_configure"|
        "status"|"setup"|"configure"|"start"|"stop"|"publish"|"disconnect"|"dashboard"|"shared_start"|
        "local_page"|"bridge_note"|"unlock_login"|"lan_networks"|"lan_start"|"lan_stop"|"lan_allow"|"lan_remove"|
        "tailscale_start"|"tailscale_https"|"tailscale_stop"|"tailscale_remove"|"tailscale_admin"|
        "direct_configure"|"direct_start"|"direct_stop"|"direct_pair"|"direct_cancel"|"direct_revoke"|"direct_renew"|"direct_approval"|
        "direct_allow"|"direct_remove"|"direct_provider"|"direct_terms"|"direct_retry"|
        "update_check"|"update_download"|"update_configure"|"update_defer"|"update_full"|"update_prepare"|"update_install") {
        return Err("操作不可用".into());
    }
    let host = state.inner().clone();
    let installing = action == "update_install";
    let value = tauri::async_runtime::spawn_blocking(move || request(&host, &action, fields))
        .await.map_err(|_| "本地操作未完成")??;
    if installing && value["update"]["state"] == "installing" {
        window.app_handle().exit(0);
    }
    Ok(value)
}

fn style_frame(window: &tauri::WebviewWindow) -> windows::core::Result<bool> {
    let Ok(hwnd) = window.hwnd() else { return Ok(false) };
    let mut contrast = HIGHCONTRASTW {
        cbSize: std::mem::size_of::<HIGHCONTRASTW>() as u32,
        ..Default::default()
    };
    // Keep the user's accessibility palette. Only style this window.
    unsafe {
        SystemParametersInfoW(SPI_GETHIGHCONTRAST, contrast.cbSize,
            Some(std::ptr::addr_of_mut!(contrast).cast()), Default::default())?;
    }
    if contrast.dwFlags.contains(HCF_HIGHCONTRASTON) { return Ok(false) }
    // COLORREF is 0x00BBGGRR. Match --bg and --muted in desk.css.
    for (attr, color) in [
        (DWMWA_CAPTION_COLOR, 0x221310u32),
        (DWMWA_TEXT_COLOR, 0xd1b3a9),
        (DWMWA_BORDER_COLOR, DWMWA_COLOR_NONE),
    ] {
        unsafe {
            DwmSetWindowAttribute(hwnd, attr, std::ptr::addr_of!(color).cast(),
                                  std::mem::size_of_val(&color) as u32)?;
        }
    }
    Ok(true)
}

#[tauri::command]
fn ready(window: tauri::WebviewWindow) -> bool {
    if !local_page(&window, "main") { return false; }
    // Older Windows builds keep their system caption if these attributes aren't supported.
    let styled = style_frame(&window).unwrap_or(false);
    // An isolated packaging test can construct the actual WebView without showing a window.
    if std::env::var_os("ROAMDECK_TEST_HIDDEN").is_none() && !autostart() { let _ = window.show(); }
    styled
}

fn autostart() -> bool {
    std::env::args_os().skip(1).eq(["--autostart"])
}

// A hidden WebView may be suspended at sign-in. Only the original native launch
// can initiate recovery. A respawned backend receives ticks but no new begin.
fn resume_at_launch(app: &tauri::App, action: &'static str) {
    let host = app.state::<Host>().inner().clone();
    match request(&host, action, json!({})) {
        Ok(Value::String(state)) if state == "installing" => {
            app.handle().exit(0);
            return;
        }
        Ok(Value::Bool(true)) => {}
        _ => return,
    }
    let handle = app.handle().clone();
    tauri::async_runtime::spawn_blocking(move || {
        loop {
            std::thread::sleep(std::time::Duration::from_secs(3));
            if !matches!(request(&host, "startup_tick", json!({})), Ok(Value::Bool(true))) {
                tray::refresh(&handle);
                break;
            }
        }
    });
}

fn startup_action(args: &[std::ffi::OsString]) -> Option<&'static str> {
    match args {
        [] => Some("startup_begin"),
        [arg] if arg == "--autostart" => Some("startup_logon"),
        [arg] if arg == "--restore-shared-once" => Some("startup_update"),
        _ => None,
    }
}

fn can_restore_direct(status: &Value) -> bool {
    let direct = &status["direct"];
    status["desktop"] == "running"
        && direct["configured"] == true && direct["active"] == false
        && direct["configError"] == "" && direct["devicesError"] == ""
        && matches!(direct["certStatus"].as_str(), Some("valid" | "expiring"))
}

fn main() {
    tauri::Builder::default()
        .plugin(tauri_plugin_single_instance::init(|app, args, _| {
            // Windows can deliver a delayed sign-in launch after a manual one.
            if !args.iter().skip(1).eq(["--autostart"]) { tray::restore(app); }
        }))
        .manage(Arc::new(Mutex::new(None::<Backend>)))
        .manage(tray::Closing::default())
        .setup(|app| {
            tray::install(app)?;
            // Only the original process launch can opt in. Never replay on
            // a webview reload, a second shortcut launch or a backend restart.
            if std::env::args_os().skip(1).eq(["--restore-direct-once"]) {
                let host = app.state::<Host>();
                if request(&host, "status", json!({})).as_ref().is_ok_and(can_restore_direct) {
                    let _ = request(&host, "direct_start", json!({}));
                }
            } else if std::env::var_os("ROAMDECK_TEST_HIDDEN").is_none() {
                if let Some(action) = startup_action(&std::env::args_os().skip(1).collect::<Vec<_>>()) {
                    resume_at_launch(app, action);
                }
            }
            Ok(())
        })
        .on_window_event(|window, event| {
            if window.label() == "tray-menu" {
                match event {
                    tauri::WindowEvent::CloseRequested { api, .. } => {
                        api.prevent_close();
                        let _ = window.hide();
                    }
                    tauri::WindowEvent::Focused(false) => { let _ = window.hide(); }
                    _ => {}
                }
                return;
            }
            if let tauri::WindowEvent::CloseRequested { api, .. } = event {
                if window.label() == "main" {
                    api.prevent_close();
                    tray::close(window.app_handle(), false);
                }
            }
        })
        .invoke_handler(tauri::generate_handler![control, ready, tray::tray_action])
        .run(tauri::generate_context!()).expect("无法启动漫游终端 · RoamDeck");
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn shared_update_is_a_single_exact_launch_argument() {
        assert_eq!(startup_action(&[]), Some("startup_begin"));
        assert_eq!(startup_action(&["--autostart".into()]), Some("startup_logon"));
        assert_eq!(startup_action(&["--restore-shared-once".into()]), Some("startup_update"));
        assert_eq!(startup_action(&["--restore-direct-once".into()]), None);
        assert_eq!(startup_action(&["--restore-shared-once".into(), "--autostart".into()]), None);
    }

    #[test]
    fn restore_only_reuses_a_ready_configuration() {
        let mut status = json!({"desktop":"running", "direct":{
            "configured":true, "active":false, "configError":"", "devicesError":"", "certStatus":"valid"
        }});
        assert!(can_restore_direct(&status));
        for (field, value) in [
            ("configured", json!(false)), ("active", json!(true)),
            ("configError", json!("error")), ("devicesError", json!("error")),
            ("certStatus", json!("expired")), ("certStatus", json!("missing"))
        ] {
            let mut blocked = status.clone();
            blocked["direct"][field] = value;
            assert!(!can_restore_direct(&blocked));
        }
        status["desktop"] = json!("stopped");
        assert!(!can_restore_direct(&status));
        assert!(!can_restore_direct(&Value::Null));
    }
}
