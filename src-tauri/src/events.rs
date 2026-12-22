/**
 * events.rs — event_batch 协议解析与每连接 sequence 校验（票据 03）
 *
 * 线协议（与 vertical-tabs-wxt lib/event-batcher.ts 对齐）：
 *   扩展 → 桌面端 event_batch{
 *     browser, session_id, batch_id,
 *     first_sequence, last_sequence, count, tz_offset_min,
 *     events: [{seq, at, type, ...}]
 *   }
 *   桌面端 → 扩展 batch_ack{ session_id, batch_id, ok, error? }
 *   连接建立时桌面端先下发 connection_ready{ version:1, session_id }，
 *   扩展据此在每批中回填 session_id；桌面端把它与当前连接严格匹配。
 *
 * 事件五类：tab_upsert / active_changed / tab_closed /
 *          window_focus_changed / idle_changed。
 *
 * 校验分两层：parse_event_batch 只查格式；BatchValidator 是每连接状态机，
 * 要求 first_sequence 严格接续、count 与首尾一致、事件 seq 连续递增——
 * 缺口、重复、回退一律拒绝（桥据此回 batch_ack{ok:false}）。
 */
use serde_json::Value;

/// 单批事件上限（spec，与扩展 EVENT_BATCH_MAX_EVENTS 对齐）。
pub const MAX_BATCH_EVENTS: usize = 500;

/// 解析后的一条增量事件；seq/at 为协议公共字段。
#[derive(Debug, Clone)]
pub enum TabEvent {
    TabUpsert {
        seq: u64,
        at: i64,
        tab: EventTab,
    },
    ActiveChanged {
        seq: u64,
        at: i64,
        window_id: i64,
        tab_id: i64,
    },
    TabClosed {
        seq: u64,
        at: i64,
        tab_id: i64,
        window_id: i64,
    },
    WindowFocusChanged {
        seq: u64,
        at: i64,
        window_id: i64,
        focused: bool,
    },
    IdleChanged {
        seq: u64,
        at: i64,
        idle: bool,
        /// 事件到达时浏览器已空闲的秒数（idle API detection interval，当前常量 60）：
        /// 真实空闲起点 = at - idle_for_seconds，而非 at 本身。
        idle_for_seconds: i64,
    },
}

impl TabEvent {
    pub fn seq(&self) -> u64 {
        match self {
            Self::TabUpsert { seq, .. }
            | Self::ActiveChanged { seq, .. }
            | Self::TabClosed { seq, .. }
            | Self::WindowFocusChanged { seq, .. }
            | Self::IdleChanged { seq, .. } => *seq,
        }
    }

    /// 事件发生时刻（UTC unix 秒，批次内按 seq 排序）。
    pub fn at(&self) -> i64 {
        match self {
            Self::TabUpsert { at, .. }
            | Self::ActiveChanged { at, .. }
            | Self::TabClosed { at, .. }
            | Self::WindowFocusChanged { at, .. }
            | Self::IdleChanged { at, .. } => *at,
        }
    }
}

/// tab_upsert 的标签本体；字段与快照 chunk 内标签一致（camelCase 线格式）。
#[derive(Debug, Clone, Default)]
pub struct EventTab {
    pub tab_id: i64,
    pub window_id: i64,
    pub index: i64,
    pub url: String,
    pub title: String,
    pub favicon_url: String,
    pub group_title: String,
    pub group_color: String,
    // 展示态字段（票据 15：实时标签视图改由投影供给，可选缺省）
    pub group_id: i64,
    pub pinned: bool,
    pub muted: bool,
    pub audible: bool,
    pub discarded: bool,
    pub kept: bool,
    pub status: String,
    pub last_access_at: i64,
    /// 该标签是否其窗口当前活动标签（codex 审查 #5b：投影须能由 upsert
    /// 补播激活态——快照期被跳过的标签后来导航到可留痕站点时，
    /// 切走才能正确写停用证据）
    pub active: bool,
}

/// 整数或有限浮点数都接受（Chromium lastAccessed 带小数毫秒，
/// serde_json 的 as_i64 对浮点一律返回 None——只认整数会静默丢弃几乎全部证据）。
fn as_i64_lenient(v: &Value) -> i64 {
    v.as_i64()
        .or_else(|| v.as_f64().filter(|f| f.is_finite()).map(|f| f as i64))
        .unwrap_or(0)
}

/// 通过格式校验的事件批次（sequence 合法性由 BatchValidator 另行裁决）。
#[derive(Debug)]
pub struct EventBatch {
    pub browser: String,
    pub session_id: String,
    pub batch_id: String,
    pub first_sequence: u64,
    pub last_sequence: u64,
    pub tz_offset_min: i64,
    pub events: Vec<TabEvent>,
}

/// 拒绝原因：'static str 便于桥直接回传给扩展做诊断。
#[derive(Debug)]
pub struct BatchReject {
    pub batch_id: Option<String>,
    pub reason: &'static str,
}

impl BatchReject {
    /// 拒绝也应回执：扩展据此关闭当前连接，由重连快照建立新会话。
    pub fn to_ack(&self, session_id: &str) -> Value {
        serde_json::json!({
            "type": "batch_ack",
            "session_id": session_id,
            "batch_id": self.batch_id,
            "ok": false,
            "error": self.reason,
        })
    }
}

/// 批次投影提交成功后的确认帧。
pub fn batch_ack(session_id: &str, batch_id: &str) -> Value {
    serde_json::json!({
        "type": "batch_ack",
        "session_id": session_id,
        "batch_id": batch_id,
        "ok": true,
    })
}

fn reject<T>(batch_id: Option<String>, reason: &'static str) -> Result<T, BatchReject> {
    Err(BatchReject { batch_id, reason })
}

/// 纯格式校验：字段齐全、类型正确、count 与 events 数量一致、不超上限。
/// 不做连接级裁决（session/sequence），那是桥与 BatchValidator 的职责。
pub fn parse_event_batch(msg: &Value) -> Result<EventBatch, BatchReject> {
    if msg.get("type").and_then(Value::as_str) != Some("event_batch") {
        return reject(None, "not_event_batch");
    }
    let batch_id = msg
        .get("batch_id")
        .and_then(Value::as_str)
        .filter(|s| !s.is_empty())
        .map(str::to_string);
    let bad = |reason: &'static str| -> Result<EventBatch, BatchReject> {
        reject(batch_id.clone(), reason)
    };

    let Some(browser) = msg.get("browser").and_then(Value::as_str) else {
        return bad("invalid_browser");
    };
    if !matches!(browser, "chrome" | "edge" | "firefox") {
        return bad("invalid_browser");
    }
    let Some(session_id) = msg
        .get("session_id")
        .and_then(Value::as_str)
        .filter(|s| !s.is_empty())
    else {
        return bad("invalid_session");
    };
    let Some(batch_id) = batch_id else {
        return reject(None, "invalid_batch_id");
    };
    let (Some(first), Some(last), Some(count)) = (
        msg.get("first_sequence").and_then(Value::as_u64),
        msg.get("last_sequence").and_then(Value::as_u64),
        msg.get("count").and_then(Value::as_u64),
    ) else {
        return reject(Some(batch_id), "invalid_sequence_fields");
    };
    let Some(events) = msg.get("events").and_then(Value::as_array) else {
        return reject(Some(batch_id), "missing_events");
    };
    if events.is_empty() {
        return reject(Some(batch_id), "empty_batch");
    }
    if events.len() > MAX_BATCH_EVENTS {
        return reject(Some(batch_id), "oversized_batch");
    }
    if count as usize != events.len() {
        return reject(Some(batch_id), "count_mismatch");
    }
    if first == 0 || last < first || last - first + 1 != count {
        return reject(Some(batch_id), "sequence_range_mismatch");
    }

    let mut parsed = Vec::with_capacity(events.len());
    for (i, e) in events.iter().enumerate() {
        match parse_event(e) {
            Some(ev) => {
                if ev.seq() != first + i as u64 {
                    return reject(Some(batch_id), "event_seq_mismatch");
                }
                parsed.push(ev);
            }
            None => return reject(Some(batch_id), "malformed_event"),
        }
    }

    let tz_offset_min = msg
        .get("tz_offset_min")
        .and_then(Value::as_i64)
        .unwrap_or(0);
    Ok(EventBatch {
        browser: browser.to_string(),
        session_id: session_id.to_string(),
        batch_id,
        first_sequence: first,
        last_sequence: last,
        tz_offset_min,
        events: parsed,
    })
}

fn parse_event(e: &Value) -> Option<TabEvent> {
    let seq = e.get("seq")?.as_u64()?;
    let at = e.get("at")?.as_i64()?;
    let int = |k: &str| e.get(k)?.as_i64();
    match e.get("type")?.as_str()? {
        "tab_upsert" => Some(TabEvent::TabUpsert {
            seq,
            at,
            tab: EventTab {
                tab_id: int("tabId")?,
                window_id: int("windowId")?,
                index: int("index")?,
                url: e.get("url")?.as_str()?.to_string(),
                title: e.get("title").and_then(Value::as_str).unwrap_or("").into(),
                favicon_url: e
                    .get("favIconUrl")
                    .and_then(Value::as_str)
                    .unwrap_or("")
                    .into(),
                group_title: e
                    .get("groupTitle")
                    .and_then(Value::as_str)
                    .unwrap_or("")
                    .into(),
                group_color: e
                    .get("groupColor")
                    .and_then(Value::as_str)
                    .unwrap_or("")
                    .into(),
                group_id: e.get("groupId").and_then(Value::as_i64).unwrap_or(-1),
                pinned: e.get("pinned").and_then(Value::as_bool).unwrap_or(false),
                muted: e.get("muted").and_then(Value::as_bool).unwrap_or(false),
                audible: e.get("audible").and_then(Value::as_bool).unwrap_or(false),
                discarded: e.get("discarded").and_then(Value::as_bool).unwrap_or(false),
                kept: e.get("kept").and_then(Value::as_bool).unwrap_or(false),
                status: e
                    .get("status")
                    .and_then(Value::as_str)
                    .unwrap_or("complete")
                    .into(),
                last_access_at: e.get("lastAccessAt").map(as_i64_lenient).unwrap_or(0),
                active: e.get("active").and_then(Value::as_bool).unwrap_or(false),
            },
        }),
        "active_changed" => Some(TabEvent::ActiveChanged {
            seq,
            at,
            window_id: int("windowId")?,
            tab_id: int("tabId")?,
        }),
        "tab_closed" => Some(TabEvent::TabClosed {
            seq,
            at,
            tab_id: int("tabId")?,
            window_id: int("windowId")?,
        }),
        "window_focus_changed" => Some(TabEvent::WindowFocusChanged {
            seq,
            at,
            window_id: int("windowId")?,
            focused: e.get("focused")?.as_bool()?,
        }),
        "idle_changed" => {
            let state = e.get("state")?.as_str()?;
            if !matches!(state, "active" | "idle" | "locked") {
                return None;
            }
            // idleForSeconds：事件到达时已空闲时长（检测档常量 60）；
            // 缺省/负数视为 0 —— 不阻断旧客户端，只是空闲起点不退让。
            let idle_for = e
                .get("idleForSeconds")
                .and_then(|v| v.as_i64())
                .unwrap_or(0)
                .max(0);
            Some(TabEvent::IdleChanged {
                seq,
                at,
                idle: state != "active",
                idle_for_seconds: idle_for,
            })
        }
        _ => None,
    }
}

/// 每连接 sequence 状态机：批次必须严格接续（无缺、无重）。
/// 首批不必从 1 开始——连接 ready 前扩展侧可能已丢弃过事件，序号仍连续。
/// 但同一连接内相邻批次必须 first == 上一批 last + 1。
///
/// 两阶段使用：check 只校验不推进；accept 在数据库事务提交成功后推进期望。
/// 这样投影/落库失败的批次不会污染序列——扩展按协议关闭连接、重建会话。
pub struct BatchValidator {
    next_first: Option<u64>,
}

impl Default for BatchValidator {
    fn default() -> Self {
        Self::new()
    }
}

impl BatchValidator {
    pub fn new() -> Self {
        Self { next_first: None }
    }

    /// 只校验，不推进期望序列。
    pub fn check(&self, batch: &EventBatch) -> Result<(), &'static str> {
        if let Some(expected) = self.next_first {
            if batch.first_sequence != expected {
                return Err(if batch.first_sequence < expected {
                    "duplicate_sequence"
                } else {
                    "sequence_gap"
                });
            }
        } else if batch.first_sequence == 0 {
            return Err("sequence_gap");
        }
        Ok(())
    }

    /// 批次已成功提交后推进期望序列；只能跟在 check 通过之后调用。
    pub fn accept(&mut self, batch: &EventBatch) {
        self.next_first = Some(batch.last_sequence + 1);
    }
}
