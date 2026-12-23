use std::path::PathBuf;
use std::sync::{Arc, Mutex};
use tauri::{
    menu::{Menu, MenuItem},
    tray::{MouseButton, MouseButtonState, TrayIcon, TrayIconBuilder, TrayIconEvent},
    Emitter, Manager, Window,
};

pub mod autoclose;
pub mod browsers;
pub mod db;
pub mod events;
pub mod excluded_hosts;
pub mod ext_bridge;
pub mod library;
pub mod lifecycle;
pub mod links_fts;
#[cfg(target_os = "linux")]
mod linux_autostart;
pub mod migrate;
pub mod open;
pub mod projector;
pub mod snapshot;

fn unix_now() -> i64 {
    library::unix_now()
}

#[tauri::command]
fn set_always_on_top(window: Window, on: bool) -> Result<(), String> {
    window.set_always_on_top(on).map_err(|e| e.to_string())
}

fn data_dir_override() -> Option<PathBuf> {
    std::env::var("VT_DATA_DIR")
        .ok()
        .map(|v| v.trim().to_string())
        .filter(|v| !v.is_empty())
        .map(PathBuf::from)
}
fn data_dir(app: &tauri::AppHandle) -> Result<PathBuf, String> {
    if let Some(dir) = data_dir_override() {
        return Ok(dir);
    }
    app.path().app_data_dir().map_err(|e| e.to_string())
}

#[derive(Debug, serde::Serialize)]
struct AppInfo {
    data_dir: String,
    db_path: String,
    schema_version: String,
    ws_addr: String,
    db_state: String,
    db_error: String,
}
#[tauri::command]
fn app_info(
    app: tauri::AppHandle,
    state: tauri::State<'_, db::DbHandle>,
) -> Result<AppInfo, String> {
    let dir = data_dir(&app)?;
    let status = state.status();
    Ok(AppInfo {
        data_dir: dir.display().to_string(),
        db_path: dir.join(db::DB_FILE_NAME).display().to_string(),
        schema_version: status.schema_version.unwrap_or_default(),
        ws_addr: ext_bridge::ws_addr(),
        db_state: match status.state {
            db::DbState::Ok => "ok",
            db::DbState::Error => "error",
        }
        .into(),
        db_error: status.error.unwrap_or_default(),
    })
}

#[tauri::command]
fn autoclose_get(
    state: tauri::State<'_, db::DbHandle>,
) -> Result<autoclose::AutocloseSettings, String> {
    state
        .db()
        .ok_or("数据库不可用")?
        .autoclose_settings()
        .map_err(|e| e.to_string())
}
#[tauri::command]
fn autoclose_set(
    app: tauri::AppHandle,
    state: tauri::State<'_, db::DbHandle>,
    bridge: tauri::State<'_, Arc<ext_bridge::ExtBridge>>,
    settings: autoclose::AutocloseSettingsPatch,
) -> Result<autoclose::AutocloseSettings, String> {
    let saved = state
        .db()
        .ok_or("数据库不可用")?
        .patch_autoclose_settings(settings, unix_now())
        .map_err(|e| e.to_string())?;
    notify_settings_changed(&app, bridge.inner(), &saved);
    Ok(saved)
}
#[tauri::command]
fn autoclose_recent_log(
    state: tauri::State<'_, db::DbHandle>,
    limit: Option<usize>,
    offset: Option<usize>,
    query: Option<String>,
) -> Result<autoclose::AutocloseSummary, String> {
    state
        .db()
        .ok_or("数据库不可用")?
        .autoclose_summary_filtered(
            autoclose::local_day_start_or_fallback(unix_now()),
            query.as_deref(),
            limit.unwrap_or(100),
            offset.unwrap_or(0),
        )
        .map_err(|e| e.to_string())
}
#[tauri::command]
fn excluded_hosts_get(state: tauri::State<'_, db::DbHandle>) -> Result<Vec<String>, String> {
    state
        .db()
        .ok_or("数据库不可用")?
        .excluded_hosts()
        .map_err(|e| e.to_string())
}
#[tauri::command]
fn excluded_hosts_set(
    app: tauri::AppHandle,
    state: tauri::State<'_, db::DbHandle>,
    bridge: tauri::State<'_, Arc<ext_bridge::ExtBridge>>,
    hosts: Vec<String>,
) -> Result<Vec<String>, String> {
    let saved = state
        .db()
        .ok_or("数据库不可用")?
        .set_excluded_hosts(&hosts)
        .map_err(|e| e.to_string())?;
    ext_bridge::refresh_live_states(&app, bridge.inner());
    let _ = app.emit("library-changed", "excluded");
    refresh_tray(&app);
    Ok(saved)
}
#[tauri::command]
fn archive_links(
    state: tauri::State<'_, db::DbHandle>,
    from: Option<i64>,
    to: Option<i64>,
    query: Option<String>,
    host: Option<String>,
    browser: Option<String>,
    autoclosed_only: Option<bool>,
    limit: Option<usize>,
    offset: Option<usize>,
) -> Result<Vec<library::ArchiveLink>, String> {
    state
        .db()
        .ok_or("数据库不可用")?
        .archive_links_page(
            from,
            to,
            query.as_deref(),
            host.as_deref(),
            browser.as_deref(),
            autoclosed_only.unwrap_or(false),
            limit,
            offset,
        )
        .map_err(|e| e.to_string())
}
#[tauri::command]
fn archive_links_count(
    state: tauri::State<'_, db::DbHandle>,
    from: Option<i64>,
    to: Option<i64>,
    query: Option<String>,
    host: Option<String>,
    browser: Option<String>,
    autoclosed_only: Option<bool>,
) -> Result<i64, String> {
    state
        .db()
        .ok_or("数据库不可用")?
        .archive_links_count(
            from,
            to,
            query.as_deref(),
            host.as_deref(),
            browser.as_deref(),
            autoclosed_only.unwrap_or(false),
        )
        .map_err(|e| e.to_string())
}
#[tauri::command]
fn archive_stats(state: tauri::State<'_, db::DbHandle>) -> Result<library::ArchiveStats, String> {
    state
        .db()
        .ok_or("数据库不可用")?
        .archive_stats(autoclose::local_day_start_or_fallback(unix_now()))
        .map_err(|e| e.to_string())
}

#[derive(serde::Serialize)]
struct ExtStatusInfo {
    status: &'static str,
    connections: usize,
    browsers: Vec<String>,
    ws_addr: String,
}
#[tauri::command]
fn ext_status(bridge: tauri::State<'_, Arc<ext_bridge::ExtBridge>>) -> ExtStatusInfo {
    let (live, connections, browsers) = bridge.status();
    ExtStatusInfo {
        status: if live { "live" } else { "offline" },
        connections,
        browsers,
        ws_addr: ext_bridge::ws_addr(),
    }
}
#[tauri::command]
fn live_tabs_snapshot(
    state: tauri::State<'_, db::DbHandle>,
    bridge: tauri::State<'_, Arc<ext_bridge::ExtBridge>>,
) -> Vec<serde_json::Value> {
    match state.db().and_then(|db| db.live_policy().ok()) {
        Some((settings, excluded)) => bridge.live_snapshot(&settings, &excluded),
        None => bridge.live_snapshot(&autoclose::AutocloseSettings::default(), &[]),
    }
}

fn launch_at_login_enabled(app: &tauri::AppHandle) -> Result<bool, String> {
    #[cfg(target_os = "linux")]
    {
        linux_autostart::is_enabled(app)
    }
    #[cfg(not(target_os = "linux"))]
    {
        use tauri_plugin_autostart::ManagerExt;
        app.autolaunch().is_enabled().map_err(|e| e.to_string())
    }
}

#[tauri::command]
fn autostart_status(app: tauri::AppHandle) -> lifecycle::AutostartStatus {
    match launch_at_login_enabled(&app) {
        Ok(enabled) => lifecycle::AutostartStatus {
            supported: true,
            enabled,
            reason: String::new(),
        },
        Err(e) => lifecycle::AutostartStatus {
            supported: false,
            enabled: false,
            reason: format!("无法读取系统自启动状态：{e}"),
        },
    }
}
#[tauri::command]
fn set_launch_at_login(app: tauri::AppHandle, enabled: bool) -> Result<(), String> {
    #[cfg(target_os = "linux")]
    let result = linux_autostart::set(&app, enabled);
    #[cfg(not(target_os = "linux"))]
    let result = {
        use tauri_plugin_autostart::ManagerExt;
        let manager = app.autolaunch();
        (if enabled { manager.enable() } else { manager.disable() }).map_err(|e| e.to_string())
    };
    result.map_err(|e| format!("设置登录自启动失败：{e}"))?;
    match launch_at_login_enabled(&app) {
        Ok(actual) if actual == enabled => Ok(()),
        Ok(actual) => Err(format!(
            "自启动状态校验不一致（期望 {enabled}，实际 {actual}）"
        )),
        Err(e) => Err(format!("无法回读自启动状态：{e}")),
    }
}

#[tauri::command]
fn quit_app(app: tauri::AppHandle) {
    if let Some(state) = app.try_state::<db::DbHandle>() {
        if let Some(db) = state.db() {
            let _ = db.end_all_sessions(unix_now());
        }
    }
    app.exit(0);
}

#[tauri::command]
async fn reveal_data_dir(app: tauri::AppHandle) -> Result<(), String> {
    tauri::async_runtime::spawn_blocking(move || {
        let path = data_dir(&app)?;
        browsers::open_directory(&path)
    })
    .await
    .map_err(|err| err.to_string())?
}

fn notify_settings_changed(
    app: &tauri::AppHandle,
    bridge: &Arc<ext_bridge::ExtBridge>,
    settings: &autoclose::AutocloseSettings,
) {
    let _ = app.emit("autoclose-settings-changed", settings);
    let _ = app.emit("library-changed", "settings");
    ext_bridge::refresh_live_states(app, bridge);
    refresh_tray(app);
}

#[derive(Default)]
struct TrayState {
    icon: Mutex<Option<TrayIcon>>,
}

fn show_main(app: &tauri::AppHandle) {
    if let Some(window) = app.get_webview_window("main") {
        let _ = window.show();
        let _ = window.unminimize();
        let _ = window.set_focus();
    }
}

fn read_settings(app: &tauri::AppHandle) -> Option<autoclose::AutocloseSettings> {
    app.try_state::<db::DbHandle>()
        .and_then(|s| s.db().and_then(|db| db.autoclose_settings().ok()))
}

#[derive(Clone, Copy)]
enum TrayAutomation { Sleep, Archive, Off }

fn tray_toggle(app: &tauri::AppHandle, action: TrayAutomation) {
    let Some(state) = app.try_state::<db::DbHandle>() else {
        return;
    };
    let Some(db) = state.db() else {
        return;
    };
    let result = db.with_autoclose_settings(|conn, cur| {
        let enabling = match action {
            TrayAutomation::Sleep => !cur.sleep_enabled,
            TrayAutomation::Archive => !cur.enabled,
            TrayAutomation::Off => false,
        };
        if enabling && cur.allowed_browsers.is_empty() {
            return Ok(None);
        }
        let patch = match action {
            TrayAutomation::Sleep => autoclose::AutocloseSettingsPatch { sleep_enabled: Some(enabling), ..Default::default() },
            TrayAutomation::Archive => autoclose::AutocloseSettingsPatch { enabled: Some(enabling), ..Default::default() },
            TrayAutomation::Off => autoclose::AutocloseSettingsPatch { enabled: Some(false), sleep_enabled: Some(false), ..Default::default() },
        };
        autoclose::patch(
            conn,
            patch,
            unix_now(),
        )
        .map(Some)
    });
    match result {
        Ok(Ok(None)) => {
            show_main(app);
            let _ = app.emit("tray-notice", "请先授权至少一个浏览器，再开启自动休眠或自动归档。");
        }
        Ok(Ok(Some(saved))) => {
            if let Some(bridge) = app.try_state::<Arc<ext_bridge::ExtBridge>>() {
                notify_settings_changed(app, bridge.inner(), &saved);
            }
        }
        _ => {}
    }
}
fn tray_pause(app: &tauri::AppHandle) {
    let Some(state) = app.try_state::<db::DbHandle>() else {
        return;
    };
    let Some(db) = state.db() else {
        return;
    };
    let now = unix_now();
    let result = db.with_autoclose_settings(|conn, cur| {
        let paused_until = if cur.is_paused_at(now) {
            0
        } else {
            now + 30 * 60
        };
        autoclose::patch(
            conn,
            autoclose::AutocloseSettingsPatch {
                paused_until: Some(paused_until),
                ..Default::default()
            },
            now,
        )
    });
    if let Ok(Ok(saved)) = result {
        if let Some(bridge) = app.try_state::<Arc<ext_bridge::ExtBridge>>() {
            notify_settings_changed(app, bridge.inner(), &saved);
        }
    }
}

fn setup_tray(app: &tauri::App) -> tauri::Result<TrayIcon> {
    let menu = build_tray_menu(app.handle())?;
    TrayIconBuilder::new()
        .icon(
            app.default_window_icon()
                .cloned()
                .expect("default window icon")
                .into(),
        )
        .tooltip(tray_tooltip(app.handle()))
        .menu(&menu)
        .show_menu_on_left_click(cfg!(target_os = "linux"))
        .on_menu_event(|app, event| match event.id.as_ref() {
            "show" => show_main(app),
            "toggle-sleep" => tray_toggle(app, TrayAutomation::Sleep),
            "toggle-archive" => tray_toggle(app, TrayAutomation::Archive),
            "automation-off" => tray_toggle(app, TrayAutomation::Off),
            "pause" => tray_pause(app),
            "quit" => quit_app(app.clone()),
            _ => {}
        })
        .on_tray_icon_event(|tray, event| {
            if let TrayIconEvent::Click {
                button: MouseButton::Left,
                button_state: MouseButtonState::Up,
                ..
            } = event
            {
                show_main(&tray.app_handle());
            }
        })
        .build(app)
}

fn build_tray_menu(app: &tauri::AppHandle) -> tauri::Result<Menu<tauri::Wry>> {
    let settings = read_settings(app).unwrap_or_default();
    let sleep = if settings.sleep_enabled { "自动休眠：已开启" } else { "自动休眠：已关闭" };
    let archive = if settings.enabled { "自动归档：已开启" } else { "自动归档：已关闭" };
    let pause = if settings.is_paused_at(unix_now()) {
        "恢复自动化"
    } else {
        "暂停 30 分钟"
    };
    let show = MenuItem::with_id(app, "show", "显示主窗口", true, None::<&str>)?;
    let sleep = MenuItem::with_id(app, "toggle-sleep", sleep, true, None::<&str>)?;
    let archive = MenuItem::with_id(app, "toggle-archive", archive, true, None::<&str>)?;
    let off = MenuItem::with_id(app, "automation-off", "关闭全部自动化", settings.sleep_enabled || settings.enabled, None::<&str>)?;
    let pause = MenuItem::with_id(app, "pause", pause, true, None::<&str>)?;
    let quit = MenuItem::with_id(app, "quit", "退出", true, None::<&str>)?;
    Menu::with_items(app, &[&show, &sleep, &archive, &off, &pause, &quit])
}

pub(crate) fn refresh_tray(app: &tauri::AppHandle) {
    let Some(state) = app.try_state::<TrayState>() else {
        return;
    };
    let Ok(icon) = state.icon.lock() else {
        return;
    };
    let Some(icon) = icon.as_ref() else {
        return;
    };
    if let Ok(menu) = build_tray_menu(app) {
        let _ = icon.set_menu(Some(menu));
    }
    let _ = icon.set_tooltip(Some(tray_tooltip(app)));
}

fn tray_tooltip(app: &tauri::AppHandle) -> String {
    let settings = read_settings(app).unwrap_or_default();
    let count = app
        .try_state::<db::DbHandle>()
        .and_then(|s| {
            s.db().and_then(|db| {
                db.autoclose_summary(autoclose::local_day_start_or_fallback(unix_now()), 1)
                    .ok()
            })
        })
        .map(|s| s.today_count)
        .unwrap_or(0);
    let sleep = if settings.sleep_enabled { "开" } else { "关" };
    let archive = if settings.enabled { "开" } else { "关" };
    format!("精简标签 · 休眠{sleep} / 归档{archive} · 今日已关 {count}")
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run(context: tauri::Context<tauri::Wry>) {
    tauri::Builder::default()
        .plugin(tauri_plugin_autostart::init(
            tauri_plugin_autostart::MacosLauncher::LaunchAgent,
            None,
        ))
        .plugin(tauri_plugin_updater::Builder::new().build())
        .plugin(tauri_plugin_process::init())
        .invoke_handler(tauri::generate_handler![
            set_always_on_top,
            app_info,
            autoclose_get,
            autoclose_set,
            autoclose_recent_log,
            excluded_hosts_get,
            excluded_hosts_set,
            archive_links,
            archive_links_count,
            archive_stats,
            open::open_urls,
            ext_bridge::ext_command,
            ext_status,
            live_tabs_snapshot,
            autostart_status,
            set_launch_at_login,
            browsers::detect_browsers,
            browsers::open_ext_page,
            browsers::reveal_build_directory,
            reveal_data_dir,
            quit_app
        ])
        .setup(|app| {
            let dir = data_dir_override().or_else(|| app.path().app_data_dir().ok());
            let handle = match &dir {
                Some(dir) => db::DbHandle::open(&dir.join(db::DB_FILE_NAME)),
                None => db::DbHandle::Failed(db::DbStatus {
                    path: String::new(),
                    schema_version: None,
                    state: db::DbState::Error,
                    error: Some("应用数据目录不可解析".into()),
                }),
            };
            app.manage(handle);
            let bridge = Arc::new(ext_bridge::ExtBridge::default());
            app.manage(bridge.clone());
            app.manage(TrayState::default());
            if let Ok(icon) = setup_tray(app) {
                if let Some(state) = app.try_state::<TrayState>() {
                    if let Ok(mut slot) = state.icon.lock() {
                        *slot = Some(icon);
                    }
                }
            }
            ext_bridge::start(app.handle().clone(), bridge);
            let tray_app = app.handle().clone();
            std::thread::spawn(move || loop {
                std::thread::sleep(std::time::Duration::from_secs(30));
                refresh_tray(&tray_app);
            });
            Ok(())
        })
        .build(context)
        .expect("error while building TabSlimmer")
        .run(|app, event| match event {
            tauri::RunEvent::WindowEvent {
                label,
                event: tauri::WindowEvent::CloseRequested { api, .. },
                ..
            } if label == "main" =>
            {
                api.prevent_close();
                if let Some(w) = app.get_webview_window("main") {
                    let _ = match lifecycle::on_close_request() {
                        lifecycle::CloseOutcome::Minimize => w.minimize(),
                        lifecycle::CloseOutcome::HideToTray => w.hide(),
                    };
                }
            }
            tauri::RunEvent::ExitRequested { .. } | tauri::RunEvent::Exit => {
                if let Some(state) = app.try_state::<db::DbHandle>() {
                    if let Some(db) = state.db() {
                        let _ = db.end_all_sessions(unix_now());
                    }
                }
            }
            _ => {}
        });
}
