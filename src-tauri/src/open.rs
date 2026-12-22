use serde::Serialize;
use std::path::Path;
use std::process::Command;

pub const MAX_OPEN_URLS: usize = 500;

#[derive(Debug, Clone, Serialize)]
pub struct OpenOutcome {
    pub opened: usize,
}

fn app_name(target: &str) -> Option<&'static str> {
    match target {
        "chrome" => Some("Google Chrome"),
        "edge" => Some("Microsoft Edge"),
        "firefox" => Some("Firefox"),
        "chromium" => Some("Chromium"),
        _ => None,
    }
}

pub fn validate_urls(urls: &[String]) -> Result<(), String> {
    if urls.is_empty() {
        return Err("没有可打开的链接".into());
    }
    if urls.len() > MAX_OPEN_URLS {
        return Err(format!("一次最多打开 {MAX_OPEN_URLS} 个链接"));
    }
    for raw in urls {
        let parsed = url::Url::parse(raw).map_err(|_| "链接格式无效")?;
        if !matches!(parsed.scheme(), "http" | "https") {
            return Err("只能打开 http/https 链接".into());
        }
    }
    Ok(())
}

pub fn open_argv(target: &str, urls: &[String]) -> Result<Vec<String>, String> {
    validate_urls(urls)?;
    if target == "system" {
        return Ok(urls.to_vec());
    }
    let app = app_name(target).ok_or_else(|| format!("不支持的打开目标：{target}"))?;
    if !Path::new(&format!("/Applications/{app}.app")).exists() {
        return Err(format!("未安装 {app}"));
    }
    let mut argv = vec!["-a".to_string(), app.to_string()];
    argv.extend(urls.iter().cloned());
    Ok(argv)
}

#[tauri::command]
pub fn open_urls(urls: Vec<String>, target: Option<String>) -> Result<OpenOutcome, String> {
    let argv = open_argv(target.as_deref().unwrap_or("system"), &urls)?;
    let out = Command::new("/usr/bin/open")
        .args(&argv)
        .output()
        .map_err(|e| e.to_string())?;
    if !out.status.success() {
        let error = String::from_utf8_lossy(&out.stderr).trim().to_string();
        return Err(if error.is_empty() {
            format!("open 退出码 {}", out.status)
        } else {
            error
        });
    }
    Ok(OpenOutcome { opened: urls.len() })
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn only_http_and_https_are_openable() {
        assert!(validate_urls(&["https://example.com".into()]).is_ok());
        assert!(validate_urls(&["file:///etc/passwd".into()]).is_err());
    }
    #[test]
    fn open_argv_keeps_literal_urls_without_shell_interpretation() {
        let url = "https://example.com/a?x=1&y=2".to_string();
        assert_eq!(open_argv("system", &[url.clone()]).unwrap(), vec![url]);
    }
}
