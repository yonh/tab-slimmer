use crate::browsers::{launch_browser, open_system, Browser};
use serde::Serialize;
use std::ffi::OsStr;

pub const MAX_OPEN_URLS: usize = 500;

#[derive(Debug, Clone, Serialize)]
pub struct OpenOutcome {
    pub opened: usize,
}

pub fn validate_urls(urls: &[String]) -> Result<(), String> {
    if urls.is_empty() {
        return Err("没有可打开的链接".into());
    }
    if urls.len() > MAX_OPEN_URLS {
        return Err(format!("一次最多打开 {MAX_OPEN_URLS} 个链接"));
    }
    for raw in urls {
        if raw.trim() != raw || raw.chars().any(char::is_control) {
            return Err("链接含无效字符".into());
        }
        let parsed = url::Url::parse(raw).map_err(|_| "链接格式无效")?;
        if !matches!(parsed.scheme(), "http" | "https") {
            return Err("只能打开 http/https 链接".into());
        }
    }
    Ok(())
}

#[tauri::command]
pub async fn open_urls(urls: Vec<String>, target: Option<String>) -> Result<OpenOutcome, String> {
    validate_urls(&urls)?;
    tauri::async_runtime::spawn_blocking(move || {
        let target = target.as_deref().unwrap_or("system");
        if target != "system" {
            launch_browser(Browser::for_target(target)?, &urls)?;
        } else {
            for (opened, url) in urls.iter().enumerate() {
                if let Err(err) = open_system(OsStr::new(url)) {
                    return Err(format!("已提交 {opened}/{} 个链接；{err}", urls.len()));
                }
            }
        }
        Ok(OpenOutcome { opened: urls.len() })
    })
    .await
    .map_err(|err| err.to_string())?
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn only_http_and_https_are_openable() {
        assert!(validate_urls(&["https://example.com/a?x=1&y=2".into()]).is_ok());
        assert!(validate_urls(&["file:///etc/passwd".into()]).is_err());
        assert!(validate_urls(&["https://example.com", "--incognito"].map(String::from)).is_err());
        assert!(validate_urls(&["https://example.com\n".into()]).is_err());
    }
}
