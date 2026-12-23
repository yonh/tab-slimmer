//! Respect XDG_CONFIG_HOME, which auto-launch's Linux backend ignores.
use std::path::{Path, PathBuf};

fn config_home(xdg: Option<PathBuf>, home: Option<PathBuf>) -> Result<PathBuf, String> {
    xdg.filter(|p| p.is_absolute())
        .or_else(|| home.filter(|p| p.is_absolute()).map(|p| p.join(".config")))
        .ok_or_else(|| "无法确定 XDG 配置目录".into())
}

fn entry_path(app: &tauri::AppHandle) -> Result<PathBuf, String> {
    let config = config_home(
        std::env::var_os("XDG_CONFIG_HOME").map(PathBuf::from),
        app.path().home_dir().ok(),
    )?;
    // Retain the old autostart filename after Linux's bundle name became ASCII.
    Ok(config.join("autostart").join("标签归档.desktop"))
}

fn desktop_exec(path: &Path) -> Result<String, String> {
    let literal = path.to_str().ok_or("应用路径不是有效的 UTF-8")?;
    if !path.is_absolute() || literal.chars().any(char::is_control) {
        return Err("应用路径不能写入自启动文件".into());
    }
    // Desktop Entry strings are unescaped before Exec arguments are parsed.
    let mut exec = String::from("\"");
    for c in literal.chars() {
        match c {
            '%' => exec.push_str("%%"),
            '\\' => exec.push_str(r"\\\\"),
            '"' | '$' | '`' => {
                exec.push_str(r"\\");
                exec.push(c);
            }
            _ => exec.push(c),
        }
    }
    exec.push('"');
    Ok(exec)
}

use tauri::Manager;

pub(crate) fn is_enabled(app: &tauri::AppHandle) -> Result<bool, String> {
    match std::fs::read_to_string(entry_path(app)?) {
        Ok(entry) => Ok(!entry.lines().any(|line| line.trim() == "Hidden=true")),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(false),
        Err(e) => Err(e.to_string()),
    }
}

pub(crate) fn set(app: &tauri::AppHandle, enabled: bool) -> Result<(), String> {
    let path = entry_path(app)?;
    if !enabled {
        return match std::fs::remove_file(&path) {
            Ok(()) => Ok(()),
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(()),
            Err(e) => Err(e.to_string()),
        };
    }
    let exe = match app.env().appimage.clone() {
        Some(path) => PathBuf::from(path),
        None => std::env::current_exe().map_err(|e| e.to_string())?,
    };
    let exec = desktop_exec(&exe)?;
    let dir = path.parent().ok_or("无效的自启动目录")?;
    std::fs::create_dir_all(dir).map_err(|e| e.to_string())?;
    let mut temporary = tempfile::NamedTempFile::new_in(dir).map_err(|e| e.to_string())?;
    use std::io::Write;
    writeln!(
        temporary,
        "[Desktop Entry]\nType=Application\nName=TabSlimmer\nExec={exec}\nTerminal=false"
    )
    .map_err(|e| e.to_string())?;
    temporary.persist(path).map_err(|e| e.to_string())?;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn honors_absolute_xdg_config_and_ignores_relative_override() {
        let home = Some(PathBuf::from("/home/qa"));
        assert_eq!(
            config_home(Some("/tmp/preferences".into()), home.clone()).unwrap(),
            Path::new("/tmp/preferences")
        );
        assert_eq!(
            config_home(Some("relative".into()), home).unwrap(),
            Path::new("/home/qa/.config")
        );
    }

    #[test]
    fn desktop_exec_keeps_spaces_and_literal_percent_in_one_argument() {
        assert_eq!(
            desktop_exec(Path::new("/apps/Tab Slimmer 100%.AppImage")).unwrap(),
            "\"/apps/Tab Slimmer 100%%.AppImage\""
        );
        assert_eq!(
            desktop_exec(Path::new(r#"/apps/Tab\Slimmer"$`.AppImage"#)).unwrap(),
            r#""/apps/Tab\\\\Slimmer\\"\\$\\`.AppImage""#
        );
        assert!(desktop_exec(Path::new("/tmp/line\nbreak")).is_err());
    }
}
