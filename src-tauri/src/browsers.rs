/**
 * browsers.rs — 安装引导面板的本机能力：浏览器检测 / 扩展管理页唤起 / Finder 定位
 *
 * 前端浏览器注册表（src/browser-registry.ts）给出 macOS App 名与扩展管理页 URL；
 * 这里只做最薄的 `open` 封装，失败返回 Err 由前端走降级路径（复制路径 + 指引）。
 */
use std::path::Path;
use std::process::Command;

const OPEN: &str = "/usr/bin/open";

/// 检测 `/Applications/<app>.app` 存在性，返回已装的 App 名子集（保序）。
#[tauri::command]
pub fn detect_browsers(apps: Vec<String>) -> Vec<String> {
    apps.into_iter()
        .filter(|a| !a.contains('/'))
        .filter(|a| Path::new(&format!("/Applications/{a}.app")).exists())
        .collect()
}

/// `open -a "<app>" "<url>"` —— 用指定浏览器打开扩展管理页。
#[tauri::command]
pub fn open_ext_page(app: String, url: String) -> Result<(), String> {
    run_open(&["-a", &app, &url])
}

/// `open -R "<path>"` —— 在 Finder 中定位构建产物目录（便于拖拽选择）。
#[tauri::command]
pub fn reveal_in_finder(path: String) -> Result<(), String> {
    run_open(&["-R", &path])
}

fn run_open(args: &[&str]) -> Result<(), String> {
    let out = Command::new(OPEN)
        .args(args)
        .output()
        .map_err(|e| e.to_string())?;
    if out.status.success() {
        Ok(())
    } else {
        let stderr = String::from_utf8_lossy(&out.stderr).trim().to_string();
        Err(if stderr.is_empty() {
            format!("open 退出码 {}", out.status)
        } else {
            stderr
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    // macOS 上 /Applications/Safari.app 恒存在；FakeXyz 恒不存在
    #[test]
    #[cfg(target_os = "macos")]
    fn detect_browsers_returns_only_installed_subset() {
        let found = detect_browsers(vec![
            "Safari".to_string(),
            "DefinitelyNotInstalledAppXyz123".to_string(),
        ]);
        assert_eq!(found, vec!["Safari".to_string()]);
    }

    #[test]
    #[cfg(target_os = "macos")]
    fn detect_browsers_rejects_path_traversal() {
        let found = detect_browsers(vec!["../etc/passwd".to_string()]);
        assert!(found.is_empty());
    }
}
