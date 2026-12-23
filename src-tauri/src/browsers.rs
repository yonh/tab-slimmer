//! Native browser detection and launch. IPC accepts known browser identities, not executable paths.
use std::ffi::OsStr;
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::time::{Duration, Instant};

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum Browser {
    Chrome,
    Chromium,
    Edge,
    Firefox,
}

impl Browser {
    fn from_app(app: &str) -> Option<Self> {
        match app {
            "Google Chrome" => Some(Self::Chrome),
            "Chromium" => Some(Self::Chromium),
            "Microsoft Edge" => Some(Self::Edge),
            "Firefox" => Some(Self::Firefox),
            _ => None,
        }
    }

    fn app(self) -> &'static str {
        match self {
            Self::Chrome => "Google Chrome",
            Self::Chromium => "Chromium",
            Self::Edge => "Microsoft Edge",
            Self::Firefox => "Firefox",
        }
    }

    fn extensions_url(self) -> &'static str {
        match self {
            Self::Chrome | Self::Chromium => "chrome://extensions",
            Self::Edge => "edge://extensions",
            Self::Firefox => "about:debugging#/runtime/this-firefox",
        }
    }

    pub(crate) fn for_target(target: &str) -> Result<&'static [Self], String> {
        match target {
            "chrome" => Ok(&[Self::Chrome, Self::Chromium]),
            "chromium" => Ok(&[Self::Chromium, Self::Chrome]),
            "edge" => Ok(&[Self::Edge]),
            "firefox" => Ok(&[Self::Firefox]),
            _ => Err(format!("不支持的打开目标：{target}")),
        }
    }
}

#[derive(Debug)]
struct Launcher {
    program: PathBuf,
    prefix: Vec<String>,
}

impl Launcher {
    fn new(program: impl Into<PathBuf>, prefix: &[&str]) -> Self {
        Self {
            program: program.into(),
            prefix: prefix.iter().map(|arg| (*arg).into()).collect(),
        }
    }

    fn launch(&self, args: &[impl AsRef<OsStr>]) -> Result<(), String> {
        let mut command = Command::new(&self.program);
        command.args(&self.prefix).args(args);
        launch_process(command)
    }
}

/// Detect spawn errors and early nonzero exits without waiting for a GUI browser to quit.
fn launch_process(mut command: Command) -> Result<(), String> {
    let program = command.get_program().to_string_lossy().into_owned();
    let mut child = command
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .spawn()
        .map_err(|err| format!("{program}：{err}"))?;
    let deadline = Instant::now() + Duration::from_millis(200);
    loop {
        match child.try_wait() {
            Ok(Some(status)) if status.success() => return Ok(()),
            Ok(Some(status)) => return Err(format!("{program}：{status}")),
            Err(err) => return Err(format!("{program}：{err}")),
            Ok(None) if Instant::now() >= deadline => {
                // Reap Linux children even when the app remains open for a long time.
                std::thread::spawn(move || {
                    let _ = child.wait();
                });
                return Ok(());
            }
            Ok(None) => std::thread::sleep(Duration::from_millis(10)),
        }
    }
}

#[cfg(any(target_os = "linux", target_os = "windows"))]
fn find_on_path(name: &str) -> Option<PathBuf> {
    std::env::var_os("PATH").and_then(|path| {
        std::env::split_paths(&path)
            .filter(|dir| dir.is_absolute())
            .map(|dir| dir.join(name))
            .find(|path| is_executable(path))
    })
}

#[cfg(target_os = "linux")]
fn is_executable(path: &Path) -> bool {
    use std::os::unix::fs::PermissionsExt;
    path.metadata()
        .is_ok_and(|meta| meta.is_file() && meta.permissions().mode() & 0o111 != 0)
}

#[cfg(target_os = "windows")]
fn is_executable(path: &Path) -> bool {
    path.is_absolute() && path.is_file()
}

#[cfg(target_os = "linux")]
fn browser_launcher(browser: Browser) -> Option<Launcher> {
    let (names, flatpak): (&[&str], &str) = match browser {
        Browser::Chrome => (
            &["google-chrome-stable", "google-chrome"],
            "com.google.Chrome",
        ),
        Browser::Chromium => (&["chromium", "chromium-browser"], "org.chromium.Chromium"),
        Browser::Edge => (
            &["microsoft-edge-stable", "microsoft-edge"],
            "com.microsoft.Edge",
        ),
        Browser::Firefox => (&["firefox", "firefox-esr"], "org.mozilla.firefox"),
    };
    for name in names {
        if let Some(binary) = find_on_path(name).or_else(|| {
            ["/usr/bin", "/usr/local/bin", "/snap/bin"]
                .iter()
                .map(|dir| Path::new(dir).join(name))
                .find(|path| is_executable(path))
        }) {
            return Some(Launcher::new(binary, &[]));
        }
    }
    let binary = find_on_path("flatpak")?;
    let installed = Command::new(&binary)
        .args(["info", "--show-location", flatpak])
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .status()
        .is_ok_and(|status| status.success());
    installed.then(|| Launcher::new(binary, &["run", flatpak]))
}

#[cfg(target_os = "macos")]
fn browser_launcher(browser: Browser) -> Option<Launcher> {
    let bundle = format!("{}.app", browser.app());
    let mut dirs = vec![
        PathBuf::from("/Applications"),
        PathBuf::from("/System/Applications"),
    ];
    if let Some(home) = std::env::var_os("HOME") {
        dirs.push(PathBuf::from(home).join("Applications"));
    }
    let app = dirs
        .into_iter()
        .map(|dir| dir.join(&bundle))
        .find(|path| path.is_dir())?;
    Some(Launcher::new("/usr/bin/open", &["-a", app.to_str()?]))
}

#[cfg(any(target_os = "windows", test))]
fn expand_windows_env_vars(
    input: &str,
    lookup_env: impl Fn(&str) -> Option<String>,
) -> Option<String> {
    let mut out = String::with_capacity(input.len());
    let mut rest = input;
    while let Some(start) = rest.find('%') {
        out.push_str(&rest[..start]);
        let after_start = &rest[start + 1..];
        if let Some(end) = after_start.find('%') {
            let name = &after_start[..end];
            if name.is_empty() || name.contains(['\\', '/']) {
                out.push('%');
                rest = after_start;
                continue;
            }
            let val = lookup_env(name)?;
            out.push_str(&val);
            rest = &after_start[end + 1..];
        } else {
            out.push('%');
            out.push_str(after_start);
            return Some(out);
        }
    }
    out.push_str(rest);
    Some(out)
}

#[cfg(any(target_os = "windows", test))]
fn normalize_windows_app_path(
    raw: &str,
    lookup_env: impl Fn(&str) -> Option<String>,
) -> Option<PathBuf> {
    let mut value = raw.trim();
    if let Some(inner) = value.strip_prefix('"').and_then(|s| s.strip_suffix('"')) {
        value = inner.trim();
    }
    if value.is_empty() {
        return None;
    }
    let expanded = expand_windows_env_vars(value, lookup_env)?;
    let trimmed = expanded.trim();
    if trimmed.is_empty() {
        return None;
    }
    Some(PathBuf::from(trimmed))
}

#[cfg(target_os = "windows")]
fn lookup_env_case_insensitive(name: &str) -> Option<String> {
    std::env::vars_os().find_map(|(key, val)| {
        key.to_str()
            .filter(|k| k.eq_ignore_ascii_case(name))
            .and_then(|_| val.into_string().ok())
    })
}

#[cfg(target_os = "windows")]
fn browser_launcher(browser: Browser) -> Option<Launcher> {
    use winreg::{enums::*, RegKey};
    let (exe, relative) = match browser {
        Browser::Chrome => ("chrome.exe", "Google/Chrome/Application/chrome.exe"),
        Browser::Chromium => ("chromium.exe", "Chromium/Application/chrome.exe"),
        Browser::Edge => ("msedge.exe", "Microsoft/Edge/Application/msedge.exe"),
        Browser::Firefox => ("firefox.exe", "Mozilla Firefox/firefox.exe"),
    };
    let key = format!(r"Software\Microsoft\Windows\CurrentVersion\App Paths\{exe}");
    for root in [HKEY_CURRENT_USER, HKEY_LOCAL_MACHINE] {
        for view in [0, KEY_WOW64_64KEY, KEY_WOW64_32KEY] {
            let path = RegKey::predef(root)
                .open_subkey_with_flags(&key, KEY_READ | view)
                .and_then(|entry| entry.get_value::<std::ffi::OsString, _>(""))
                .ok()
                .and_then(|raw| raw.into_string().ok())
                .and_then(|raw| normalize_windows_app_path(&raw, lookup_env_case_insensitive));
            if let Some(path) = path.filter(|path| is_executable(path)) {
                return Some(Launcher::new(path, &[]));
            }
        }
    }
    [
        "LOCALAPPDATA",
        "ProgramFiles",
        "ProgramFiles(x86)",
        "ProgramW6432",
    ]
    .into_iter()
    .filter_map(std::env::var_os)
    .map(|dir| Path::new(&dir).join(relative))
    .find(|path| is_executable(path))
    .or_else(|| find_on_path(exe))
    .map(|path| Launcher::new(path, &[]))
}

#[cfg(not(any(target_os = "windows", target_os = "linux", target_os = "macos")))]
fn browser_launcher(_browser: Browser) -> Option<Launcher> {
    None
}

pub(crate) fn launch_browser(choices: &[Browser], urls: &[String]) -> Result<(), String> {
    for &browser in choices {
        if let Some(launcher) = browser_launcher(browser) {
            // No fallback to another browser when an explicitly selected launch fails.
            return launcher.launch(urls);
        }
    }
    Err(format!(
        "未安装或找不到 {}",
        choices
            .iter()
            .map(|b| b.app())
            .collect::<Vec<_>>()
            .join(" / ")
    ))
}

#[tauri::command]
pub async fn detect_browsers(apps: Vec<String>) -> Vec<String> {
    tauri::async_runtime::spawn_blocking(move || {
        apps.into_iter()
            .filter(|app| Browser::from_app(app).and_then(browser_launcher).is_some())
            .collect()
    })
    .await
    .unwrap_or_else(|err| {
        eprintln!("检测浏览器任务失败：{err}");
        Vec::new()
    })
}

fn allowed_extension_browser(app: &str, url: &str) -> Result<Browser, String> {
    Browser::from_app(app)
        .filter(|browser| browser.extensions_url() == url)
        .ok_or_else(|| "不支持的浏览器扩展管理页".into())
}

#[tauri::command]
pub async fn open_ext_page(app: String, url: String) -> Result<(), String> {
    let browser = allowed_extension_browser(&app, &url)?;
    tauri::async_runtime::spawn_blocking(move || launch_browser(&[browser], &[url]))
        .await
        .map_err(|err| err.to_string())?
}

#[tauri::command]
pub async fn reveal_build_directory(path: String) -> Result<(), String> {
    tauri::async_runtime::spawn_blocking(move || open_directory(Path::new(&path)))
        .await
        .map_err(|err| err.to_string())?
}

pub(crate) fn open_directory(path: &Path) -> Result<(), String> {
    // Canonicalize to an absolute directory so names beginning with '-' are not options.
    let path = path
        .canonicalize()
        .map_err(|err| format!("无法定位目录：{err}"))?;
    if !path.is_dir() {
        return Err("该路径不是目录".into());
    }
    #[cfg(target_os = "windows")]
    {
        // ShellExecute accepts ordinary Win32/UNC paths, not Rust's verbatim canonical form.
        return shell_open_windows(
            std::path::absolute(path_for_windows(&path))
                .map_err(|err| err.to_string())?
                .as_os_str(),
        );
    }
    #[cfg(not(target_os = "windows"))]
    open_system(path.as_os_str())
}

#[cfg(target_os = "windows")]
fn path_for_windows(path: &Path) -> PathBuf {
    use std::path::{Component, Prefix};
    let mut components = path.components();
    match components.next() {
        Some(Component::Prefix(prefix)) => match prefix.kind() {
            Prefix::VerbatimDisk(drive) => {
                PathBuf::from(format!("{}:\\", char::from(drive))).join(components.as_path())
            }
            Prefix::VerbatimUNC(server, share) => {
                let mut unc = std::ffi::OsString::from(r"\\");
                unc.push(server);
                unc.push(r"\");
                unc.push(share);
                unc.push(r"\");
                PathBuf::from(unc).join(components.as_path())
            }
            _ => path.to_path_buf(),
        },
        _ => path.to_path_buf(),
    }
}

#[cfg(target_os = "windows")]
fn shell_open_windows(path_or_url: &OsStr) -> Result<(), String> {
    use std::os::windows::ffi::OsStrExt;
    use std::ptr::null;
    use windows_sys::Win32::UI::Shell::ShellExecuteW;
    use windows_sys::Win32::UI::WindowsAndMessaging::SW_SHOWNORMAL;

    let wide: Vec<u16> = path_or_url.encode_wide().collect();
    if wide.contains(&0) {
        return Err("目标含无效字符".into());
    }
    let wide: Vec<u16> = wide.into_iter().chain([0]).collect();
    // No command shell, switches, or user-controlled verb.
    let result = unsafe {
        ShellExecuteW(
            std::ptr::null_mut(),
            null(),
            wide.as_ptr(),
            null(),
            null(),
            SW_SHOWNORMAL,
        )
    } as isize;
    if result > 32 {
        Ok(())
    } else {
        Err(format!("系统无法打开目标（ShellExecuteW: {result}）"))
    }
}

pub(crate) fn open_system(path_or_url: &OsStr) -> Result<(), String> {
    #[cfg(target_os = "macos")]
    {
        Launcher::new("/usr/bin/open", &[]).launch(&[path_or_url])
    }
    #[cfg(target_os = "windows")]
    {
        shell_open_windows(path_or_url)
    }
    #[cfg(target_os = "linux")]
    {
        if let Some(gio) = find_on_path("gio") {
            if let Err(gio_err) = Launcher::new(gio, &["open"]).launch(&[path_or_url]) {
                if let Some(xdg) = find_on_path("xdg-open") {
                    return Launcher::new(xdg, &[])
                        .launch(&[path_or_url])
                        .map_err(|xdg_err| format!("{gio_err}；{xdg_err}"));
                }
                return Err(gio_err);
            }
            Ok(())
        } else if let Some(xdg) = find_on_path("xdg-open") {
            Launcher::new(xdg, &[]).launch(&[path_or_url])
        } else {
            Err("找不到 gio 或 xdg-open，无法打开系统默认应用".into())
        }
    }
    #[cfg(not(any(target_os = "windows", target_os = "linux", target_os = "macos")))]
    {
        let _ = path_or_url;
        Err("当前系统不支持打开系统默认应用".into())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn browser_names_do_not_accept_paths_or_unknown_values() {
        for invalid in [
            "../etc/passwd",
            r"..\Firefox",
            "/Applications/Firefox.app",
            "Safari",
            "",
        ] {
            assert_eq!(Browser::from_app(invalid), None, "{invalid:?}");
        }
    }

    #[test]
    fn only_known_browser_extension_pages_are_allowed() {
        assert_eq!(
            allowed_extension_browser("Chromium", "chrome://extensions"),
            Ok(Browser::Chromium)
        );
        assert!(
            allowed_extension_browser("Firefox", "about:debugging#/runtime/this-firefox").is_ok()
        );
        assert!(allowed_extension_browser("Firefox", "chrome://extensions").is_err());
        assert!(allowed_extension_browser("Google Chrome", "chrome://settings").is_err());
        assert!(
            allowed_extension_browser("../Firefox", "about:debugging#/runtime/this-firefox")
                .is_err()
        );
    }

    #[test]
    fn chromium_variants_can_restore_each_others_archives_only_if_preferred_missing() {
        assert_eq!(
            Browser::for_target("chromium").unwrap(),
            &[Browser::Chromium, Browser::Chrome]
        );
        assert_eq!(Browser::for_target("edge").unwrap(), &[Browser::Edge]);
        assert!(Browser::for_target("not-a-browser").is_err());
    }

    #[cfg(target_os = "linux")]
    #[test]
    fn rejects_non_executable_file_as_browser() {
        let dir = tempfile::tempdir().unwrap();
        let binary = dir.path().join("chromium");
        std::fs::write(&binary, "").unwrap();
        assert!(!is_executable(&binary));
        assert!(!is_executable(dir.path()));
    }

    #[test]
    fn directory_open_rejects_a_file() {
        let file = tempfile::NamedTempFile::new().unwrap();
        assert_eq!(open_directory(file.path()).unwrap_err(), "该路径不是目录");
    }

    #[test]
    fn normalize_windows_app_path_handles_quotes_env_and_invalid_values() {
        let lookup = |name: &str| match name.to_ascii_lowercase().as_str() {
            "programfiles" => Some(r"C:\Program Files".to_string()),
            "programfiles(x86)" => Some(r"C:\Program Files (x86)".to_string()),
            "localappdata" => Some(r"C:\Users\Alice\AppData\Local".to_string()),
            "self" => Some("%SELF%".to_string()),
            _ => None,
        };
        assert_eq!(
            normalize_windows_app_path(
                r"C:\Program Files\Google\Chrome\Application\chrome.exe",
                lookup
            ),
            Some(PathBuf::from(
                r"C:\Program Files\Google\Chrome\Application\chrome.exe"
            ))
        );
        assert_eq!(
            normalize_windows_app_path(
                r#"  "  C:\Program Files\Google\Chrome\Application\chrome.exe  "  "#,
                lookup
            ),
            Some(PathBuf::from(
                r"C:\Program Files\Google\Chrome\Application\chrome.exe"
            ))
        );
        assert_eq!(
            normalize_windows_app_path(
                r"%ProgramFiles%\Google\Chrome\Application\chrome.exe",
                lookup
            ),
            Some(PathBuf::from(
                r"C:\Program Files\Google\Chrome\Application\chrome.exe"
            ))
        );
        assert_eq!(
            normalize_windows_app_path(
                r#""%localappdata%\Google\Chrome\Application\chrome.exe""#,
                lookup
            ),
            Some(PathBuf::from(
                r"C:\Users\Alice\AppData\Local\Google\Chrome\Application\chrome.exe"
            ))
        );
        assert_eq!(
            normalize_windows_app_path(
                r"%ProgramFiles(x86)%\Microsoft\Edge\Application\msedge.exe",
                lookup
            ),
            Some(PathBuf::from(
                r"C:\Program Files (x86)\Microsoft\Edge\Application\msedge.exe"
            ))
        );
        // Single-pass expansion prevents infinite recursion when values contain '%'.
        assert_eq!(
            normalize_windows_app_path(r"%SELF%\chrome.exe", lookup),
            Some(PathBuf::from(r"%SELF%\chrome.exe"))
        );
        // Unresolved %VAR% placeholders are rejected so browser detection falls through safely.
        assert_eq!(
            normalize_windows_app_path(r"%UNKNOWN%\chrome.exe", lookup),
            None
        );
        // Lone '%' or '%' separated by path separators are left intact.
        assert_eq!(
            normalize_windows_app_path(r"C:\a%b\c%d\chrome.exe", lookup),
            Some(PathBuf::from(r"C:\a%b\c%d\chrome.exe"))
        );
        // Empty, whitespace-only, and empty quoted strings are rejected.
        for empty in ["", "   ", r#""""#, r#"  "   "  "#] {
            assert_eq!(normalize_windows_app_path(empty, lookup), None, "{empty:?}");
        }
    }
}
