/**
 * lifecycle.rs — 窗口/进程生命周期决策与登录自启动能力（票据 04，spec「Recording Coverage」）
 *
 * - 关闭主窗口时保留后台采集：Linux 最小化，其他平台隐藏到托盘。
 *   on_close_request 是纯决策 seam，供 lib.rs 的窗口事件与单测共用。
 * - 登录自启动：真实能力由 tauri-plugin-autostart 提供（lib.rs 命令），
 *   本文件只保留 UI 所需的可序列化状态结构与关闭决策。
 */
use serde::Serialize;

/// 主窗口关闭请求的处置。
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum CloseOutcome {
    /// 隐藏到托盘，采集继续（spec：关闭窗口不停止记录）
    HideToTray,
    /// 保留任务栏入口；Linux 不保证桌面提供托盘。
    Minimize,
}

/// 关闭不停止采集，而且在没有托盘入口的 Linux 桌面仍能复原窗口。
pub fn on_close_request() -> CloseOutcome {
    if cfg!(target_os = "linux") {
        CloseOutcome::Minimize
    } else {
        CloseOutcome::HideToTray
    }
}

/// 自启动状态的可观察结构（设置页展示；由 lib.rs 用 autostart 插件如实填充）。
#[derive(Debug, Clone, Serialize)]
pub struct AutostartStatus {
    /// 系统自启动查询是否成功（失败时 reason 带诊断，开关禁用）
    pub supported: bool,
    pub enabled: bool,
    pub reason: String,
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    #[cfg(target_os = "linux")]
    fn close_keeps_a_recoverable_window_without_a_tray() {
        assert_eq!(on_close_request(), CloseOutcome::Minimize);
    }
}
