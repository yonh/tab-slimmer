/**
 * snapshot.rs — snapshot_begin / snapshot_chunk / snapshot_end 协议解析与快照组装器
 *
 * 每条伴侣桥连接持有一个 SnapshotAssembler：扩展在连接和重连时把当前全部标签
 * 以 begin → N×chunk → end 推来（spec「Full snapshots」）。只有全部 chunk 按序
 * 收齐才产出 Completed；缺块、重复、乱序、超 500、身份不符一律丢弃整份并产出
 * Resend（桥据此向扩展发 snapshot_resend_request）。
 */
use serde_json::Value;

/// 单个 chunk 最多携带的标签数（spec 上限）。
pub const MAX_CHUNK_TABS: usize = 500;

/// 组装完成的一份完整标签快照。
#[derive(Debug, Clone)]
pub struct Snapshot {
    pub snapshot_id: String,
    /// 已校验的浏览器来源：chrome / edge / firefox
    pub browser: String,
    /// 在线界面显示的具体产品；不参与归档与精简授权。
    pub browser_product: String,
    pub tabs: Vec<SnapshotTab>,
}

/// 快照中的一个标签；字段名对齐扩展 TabSnapshot 的 camelCase。
#[derive(Debug, Clone, Default)]
pub struct SnapshotTab {
    pub tab_id: i64,
    pub window_id: i64,
    pub index: i64,
    pub url: String,
    pub title: String,
    pub favicon_url: String,
    pub group_title: String,
    pub group_color: String,
    // 展示态字段（票据 15：实时标签视图改由投影/快照供给，可选缺省）
    pub group_id: i64,
    pub pinned: bool,
    pub muted: bool,
    pub audible: bool,
    pub discarded: bool,
    pub kept: bool,
    pub status: String,
    pub last_access_at: i64,
    /// 该标签是否其窗口的活动标签（精简模式：连接即知激活态，
    /// 否则首次切走时无法为前活动标签写入停用证据——会误关用户刚在读的标签）
    pub active: bool,
}

/// feed() 的产出。
#[derive(Debug)]
pub enum FeedOutcome {
    /// 不是快照协议消息（state / command-result / event_batch 等），走原有路径
    NotSnapshot,
    /// 已接受，仍在组装中
    Collecting,
    /// 整份快照完整、顺序正确
    Completed(Snapshot),
    /// 整份已丢弃，需请求扩展重发
    Resend(ResendRequest),
}

/// 请求扩展重发快照的协议消息。
#[derive(Debug)]
pub struct ResendRequest {
    pub snapshot_id: Option<String>,
    pub reason: &'static str,
}

impl ResendRequest {
    pub fn to_message(&self) -> Value {
        serde_json::json!({
            "type": "snapshot_resend_request",
            "snapshot_id": self.snapshot_id,
            "reason": self.reason,
        })
    }
}

/// 组装中状态：已见 begin，正在等 chunk 0..expected 与 end。
struct Collecting {
    snapshot_id: String,
    browser: String,
    browser_product: String,
    expected_chunks: u64,
    next_seq: u64,
    tabs: Vec<SnapshotTab>,
}

fn default_browser_product(browser: &str) -> Option<&'static str> {
    match browser {
        // 旧版扩展只报告 Chrome API 来源，无法证明它运行在 Chrome 还是 Chromium。
        "chrome" => Some("chrome_family"),
        "edge" => Some("edge"),
        "firefox" => Some("firefox"),
        _ => None,
    }
}

fn browser_product_matches(browser: &str, product: &str) -> bool {
    match browser {
        "chrome" => matches!(product, "chrome" | "chromium" | "chrome_family"),
        "edge" => product == "edge",
        "firefox" => product == "firefox",
        _ => false,
    }
}

#[derive(Default)]
pub struct SnapshotAssembler {
    state: Option<Collecting>,
}

impl SnapshotAssembler {
    pub fn new() -> Self {
        Self::default()
    }

    /// 喂入一条已解析的扩展消息；只消费快照协议三型，其余返回 NotSnapshot。
    pub fn feed(&mut self, msg: &Value) -> FeedOutcome {
        match msg.get("type").and_then(Value::as_str) {
            Some("snapshot_begin") => self.on_begin(msg),
            Some("snapshot_chunk") => self.on_chunk(msg),
            Some("snapshot_end") => self.on_end(msg),
            _ => FeedOutcome::NotSnapshot,
        }
    }

    fn reject(&mut self, snapshot_id: Option<String>, reason: &'static str) -> FeedOutcome {
        self.state = None;
        FeedOutcome::Resend(ResendRequest {
            snapshot_id,
            reason,
        })
    }

    /// begin 永远是合法重启点：收集中途收到新 begin 即丢弃旧组装从头开始。
    fn on_begin(&mut self, msg: &Value) -> FeedOutcome {
        let Some(snapshot_id) = msg
            .get("snapshot_id")
            .and_then(Value::as_str)
            .filter(|s| !s.is_empty())
            .map(str::to_string)
        else {
            return self.reject(None, "invalid_begin");
        };
        let Some(browser) = msg.get("browser").and_then(Value::as_str) else {
            return self.reject(Some(snapshot_id), "invalid_begin");
        };
        if !matches!(browser, "chrome" | "edge" | "firefox") {
            return self.reject(Some(snapshot_id), "invalid_browser");
        }
        let browser_product = msg
            .get("browser_product")
            .and_then(Value::as_str)
            .map(str::to_string)
            .or_else(|| default_browser_product(browser).map(str::to_string));
        let Some(browser_product) = browser_product else {
            return self.reject(Some(snapshot_id), "invalid_browser_product");
        };
        if !browser_product_matches(browser, &browser_product) {
            return self.reject(Some(snapshot_id), "invalid_browser_product");
        }
        let Some(chunks) = msg.get("chunks").and_then(Value::as_u64) else {
            return self.reject(Some(snapshot_id), "invalid_begin");
        };
        self.state = Some(Collecting {
            snapshot_id,
            browser: browser.to_string(),
            browser_product,
            expected_chunks: chunks,
            next_seq: 0,
            tabs: Vec::new(),
        });
        FeedOutcome::Collecting
    }

    fn on_chunk(&mut self, msg: &Value) -> FeedOutcome {
        let msg_sid = msg.get("snapshot_id").and_then(Value::as_str);
        let Some(st) = &mut self.state else {
            return self.reject(msg_sid.map(str::to_string), "no_active_snapshot");
        };
        if msg_sid != Some(st.snapshot_id.as_str()) {
            let sid = st.snapshot_id.clone();
            return self.reject(Some(sid), "snapshot_id_mismatch");
        }
        if st.next_seq >= st.expected_chunks {
            let sid = st.snapshot_id.clone();
            return self.reject(Some(sid), "unexpected_chunk");
        }
        let seq_ok = msg.get("seq").and_then(Value::as_u64) == Some(st.next_seq);
        if !seq_ok {
            let sid = st.snapshot_id.clone();
            return self.reject(Some(sid), "bad_chunk_seq");
        }
        let Some(tabs) = msg.get("tabs").and_then(Value::as_array) else {
            let sid = st.snapshot_id.clone();
            return self.reject(Some(sid), "malformed_chunk");
        };
        if tabs.len() > MAX_CHUNK_TABS {
            let sid = st.snapshot_id.clone();
            return self.reject(Some(sid), "oversized_chunk");
        }
        let mut parsed = Vec::with_capacity(tabs.len());
        for t in tabs {
            let Some(tab) = parse_tab(t) else {
                let sid = st.snapshot_id.clone();
                return self.reject(Some(sid), "malformed_tab");
            };
            parsed.push(tab);
        }
        st.tabs.extend(parsed);
        st.next_seq += 1;
        FeedOutcome::Collecting
    }

    fn on_end(&mut self, msg: &Value) -> FeedOutcome {
        let msg_sid = msg.get("snapshot_id").and_then(Value::as_str);
        let Some(st) = self.state.take() else {
            return self.reject(msg_sid.map(str::to_string), "no_active_snapshot");
        };
        if msg_sid != Some(st.snapshot_id.as_str()) {
            return self.reject(Some(st.snapshot_id), "snapshot_id_mismatch");
        }
        if st.next_seq != st.expected_chunks {
            return self.reject(Some(st.snapshot_id), "missing_chunks");
        }
        FeedOutcome::Completed(Snapshot {
            snapshot_id: st.snapshot_id,
            browser: st.browser,
            browser_product: st.browser_product,
            tabs: st.tabs,
        })
    }
}

fn parse_tab(v: &Value) -> Option<SnapshotTab> {
    Some(SnapshotTab {
        tab_id: v.get("tabId")?.as_i64()?,
        window_id: v.get("windowId")?.as_i64()?,
        index: v.get("index")?.as_i64()?,
        url: v.get("url")?.as_str()?.to_string(),
        title: v.get("title").and_then(Value::as_str).unwrap_or("").into(),
        favicon_url: v
            .get("favIconUrl")
            .and_then(Value::as_str)
            .unwrap_or("")
            .into(),
        group_title: v
            .get("groupTitle")
            .and_then(Value::as_str)
            .unwrap_or("")
            .into(),
        group_color: v
            .get("groupColor")
            .and_then(Value::as_str)
            .unwrap_or("")
            .into(),
        group_id: v.get("groupId").and_then(Value::as_i64).unwrap_or(-1),
        pinned: v.get("pinned").and_then(Value::as_bool).unwrap_or(false),
        muted: v.get("muted").and_then(Value::as_bool).unwrap_or(false),
        audible: v.get("audible").and_then(Value::as_bool).unwrap_or(false),
        discarded: v.get("discarded").and_then(Value::as_bool).unwrap_or(false),
        kept: v.get("kept").and_then(Value::as_bool).unwrap_or(false),
        status: v
            .get("status")
            .and_then(Value::as_str)
            .unwrap_or("complete")
            .into(),
        last_access_at: v.get("lastAccessAt").map(as_i64_lenient).unwrap_or(0),
        active: v.get("active").and_then(Value::as_bool).unwrap_or(false),
    })
}

/// 整数或有限浮点数都接受（Chromium lastAccessed 带小数毫秒，
/// serde_json 的 as_i64 对浮点一律返回 None——只认整数会静默丢弃几乎全部证据）。
fn as_i64_lenient(v: &Value) -> i64 {
    v.as_i64()
        .or_else(|| v.as_f64().filter(|f| f.is_finite()).map(|f| f as i64))
        .unwrap_or(0)
}
