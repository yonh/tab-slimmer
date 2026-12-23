use crate::db;
use crate::events::{self, BatchValidator, TabEvent};
use crate::library::EndReason;
use crate::projector::ConnProjector;
use crate::snapshot::{FeedOutcome, ResendRequest, SnapshotAssembler};
use serde_json::Value;
use std::collections::{HashMap, HashSet};
use std::io::ErrorKind;
use std::net::{TcpListener, TcpStream};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::mpsc::{channel, Receiver, Sender};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};
use tauri::{AppHandle, Emitter, Manager};
use tungstenite::{Message, WebSocket};

pub const WS_ADDR: &str = "127.0.0.1:9360";
pub fn ws_addr() -> String {
    std::env::var("VT_WS_ADDR")
        .ok()
        .map(|v| v.trim().to_string())
        .filter(|v| !v.is_empty())
        .unwrap_or_else(|| WS_ADDR.into())
}
pub fn autoclose_scan_secs() -> u64 {
    std::env::var("VT_AUTOCLOSE_SCAN_SECS")
        .ok()
        .and_then(|v| v.trim().parse::<i64>().ok())
        .unwrap_or(30)
        .clamp(1, 3600) as u64
}

#[derive(Debug, Clone)]
pub struct AutocloseAttempt {
    pub msg_id: u64,
    pub tab_id: i64,
    pub link_id: i64,
    pub url: String,
    pub title: String,
    pub host: String,
    pub sent_at: Instant,
}
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct AutocloseMatch {
    pub link_id: i64,
    pub url: String,
    pub title: String,
    pub host: String,
    pub closed_at: i64,
}
impl AutocloseMatch {
    fn from_attempt(a: AutocloseAttempt, closed_at: i64) -> Self {
        Self {
            link_id: a.link_id,
            url: a.url,
            title: a.title,
            host: a.host,
            closed_at,
        }
    }
}
#[derive(Debug)]
enum Evidence {
    Pending(AutocloseAttempt),
    ReplyOk(AutocloseAttempt),
    Closed(AutocloseAttempt, i64),
}
impl Evidence {
    fn attempt(&self) -> &AutocloseAttempt {
        match self {
            Self::Pending(a) | Self::ReplyOk(a) | Self::Closed(a, _) => a,
        }
    }
}
const AUTOCLOSE_ATTEMPT_TTL_SECS: u64 = 30;
const AUTOCLOSE_ATTEMPTS_MAX: usize = 1024;

#[derive(Debug, Default)]
pub struct AutocloseAttribution {
    attempts: HashMap<u64, Evidence>,
    by_tab: HashMap<i64, u64>,
}
impl AutocloseAttribution {
    pub fn begin_attempt(&mut self, attempt: AutocloseAttempt) {
        self.expire(attempt.sent_at);
        self.remove_attempt(attempt.msg_id);
        if let Some(previous) = self.by_tab.get(&attempt.tab_id).copied() {
            self.remove_attempt(previous);
        }
        if self.attempts.len() >= AUTOCLOSE_ATTEMPTS_MAX {
            self.evict_oldest();
        }
        self.insert(Evidence::Pending(attempt));
    }
    pub fn note_command_result(
        &mut self,
        id: u64,
        ok: bool,
        now: Instant,
    ) -> Option<AutocloseMatch> {
        self.expire(now);
        if !ok {
            self.remove_attempt(id);
            return None;
        }
        match self.remove_attempt(id)? {
            Evidence::Pending(a) => {
                self.insert(Evidence::ReplyOk(a));
                None
            }
            Evidence::ReplyOk(a) => {
                self.insert(Evidence::ReplyOk(a));
                None
            }
            Evidence::Closed(a, at) => Some(AutocloseMatch::from_attempt(a, at)),
        }
    }
    pub fn take_committed_batch_matches(
        &mut self,
        batch: &events::EventBatch,
        now: Instant,
    ) -> Vec<AutocloseMatch> {
        self.expire(now);
        let mut out = Vec::new();
        for event in &batch.events {
            let TabEvent::TabClosed { at, tab_id, .. } = event else {
                continue;
            };
            let Some(id) = self.by_tab.get(tab_id).copied() else {
                continue;
            };
            let Some(e) = self.remove_attempt(id) else {
                continue;
            };
            match e {
                Evidence::Pending(a) => self.insert(Evidence::Closed(a, *at)),
                Evidence::ReplyOk(a) => out.push(AutocloseMatch::from_attempt(a, *at)),
                closed @ Evidence::Closed(_, _) => self.insert(closed),
            }
        }
        out
    }
    fn insert(&mut self, e: Evidence) {
        let a = e.attempt();
        self.by_tab.insert(a.tab_id, a.msg_id);
        self.attempts.insert(a.msg_id, e);
    }
    fn remove_attempt(&mut self, id: u64) -> Option<Evidence> {
        let e = self.attempts.remove(&id)?;
        let tab = e.attempt().tab_id;
        if self.by_tab.get(&tab) == Some(&id) {
            self.by_tab.remove(&tab);
        }
        Some(e)
    }
    fn expire(&mut self, now: Instant) {
        let ttl = Duration::from_secs(AUTOCLOSE_ATTEMPT_TTL_SECS);
        let ids = self
            .attempts
            .iter()
            .filter_map(|(id, e)| {
                (now.saturating_duration_since(e.attempt().sent_at) >= ttl).then_some(*id)
            })
            .collect::<Vec<_>>();
        for id in ids {
            self.remove_attempt(id);
        }
    }
    fn evict_oldest(&mut self) {
        if let Some(id) = self
            .attempts
            .iter()
            .min_by(|(a, ea), (b, eb)| {
                ea.attempt()
                    .sent_at
                    .cmp(&eb.attempt().sent_at)
                    .then_with(|| a.cmp(b))
            })
            .map(|(id, _)| *id)
        {
            self.remove_attempt(id);
        }
    }
}

struct ConnSlot {
    session_id: String,
    tx: Sender<String>,
}
struct PendingCmd {
    targets: HashSet<u64>,
    tx: Sender<String>,
}
#[derive(Clone)]
struct LiveStateSlot {
    payload: Value,
    raw_payload: Value,
    identity_ok: bool,
    projector_ok: bool,
    ready_at: Option<Instant>,
}

#[derive(Default)]
pub struct ExtBridge {
    conns: Mutex<HashMap<u64, ConnSlot>>,
    pending: Mutex<HashMap<u64, PendingCmd>>,
    live: Mutex<HashMap<String, LiveStateSlot>>,
    next_msg_id: AtomicU64,
    next_conn_id: AtomicU64,
}
impl ExtBridge {
    fn register(&self, id: u64, session: &str, tx: Sender<String>) -> bool {
        let mut conns = self.conns.lock().unwrap();
        let empty = conns.is_empty();
        conns.insert(
            id,
            ConnSlot {
                session_id: session.into(),
                tx,
            },
        );
        empty
    }
    fn unregister(&self, id: u64) -> Option<(String, bool)> {
        let mut conns = self.conns.lock().unwrap();
        let slot = conns.remove(&id)?;
        Some((slot.session_id, conns.is_empty()))
    }
    fn drop_pending_for(&self, id: u64) -> usize {
        let mut p = self.pending.lock().unwrap();
        let mut dropped = 0;
        p.retain(|_, v| {
            v.targets.remove(&id);
            let keep = !v.targets.is_empty();
            if !keep {
                dropped += 1;
            }
            keep
        });
        dropped
    }
    pub fn allocate_msg_id(&self) -> u64 {
        self.next_msg_id.fetch_add(1, Ordering::Relaxed) + 1
    }
    fn dispatch_command(
        &self,
        session: Option<&str>,
        v: &mut Value,
    ) -> Result<Receiver<String>, String> {
        let id = self.allocate_msg_id();
        v["id"] = id.into();
        let frame = v.to_string();
        let (tx, rx) = channel();
        let mut pending = self.pending.lock().map_err(|_| "命令队列不可用")?;
        let conns = self.conns.lock().map_err(|_| "连接队列不可用")?;
        let targets: HashSet<u64> = if let Some(wanted) = session {
            let Some((id, _)) = conns.iter().find(|(_, s)| s.session_id == wanted) else {
                return Err("目标连接已断开".into());
            };
            HashSet::from([*id])
        } else {
            if conns.is_empty() {
                return Err("扩展未连接".into());
            }
            conns.keys().copied().collect()
        };
        let mut sent = HashSet::new();
        for id in &targets {
            if conns[id].tx.send(frame.clone()).is_ok() {
                sent.insert(*id);
            }
        }
        if sent.is_empty() {
            return Err("目标连接已断开".into());
        }
        pending.insert(id, PendingCmd { targets: sent, tx });
        Ok(rx)
    }
    fn resolve_pending(&self, conn_id: u64, id: u64, payload: String) -> bool {
        let pending = {
            let Ok(mut p) = self.pending.lock() else {
                return false;
            };
            if !p.get(&id).is_some_and(|v| v.targets.contains(&conn_id)) {
                return false;
            }
            p.remove(&id)
        };
        if let Some(p) = pending {
            let _ = p.tx.send(payload);
            true
        } else {
            false
        }
    }
    fn remember_live(&self, session: String, slot: LiveStateSlot) {
        if let Ok(mut live) = self.live.lock() {
            live.insert(session, slot);
        }
    }
    fn remove_live(&self, session: &str) {
        if let Ok(mut live) = self.live.lock() {
            live.remove(session);
        }
    }
    fn live_states(&self) -> Vec<LiveStateSlot> {
        self.live
            .lock()
            .map(|v| v.values().cloned().collect())
            .unwrap_or_default()
    }
    pub fn live_snapshot(
        &self,
        settings: &crate::autoclose::AutocloseSettings,
        excluded: &[String],
    ) -> Vec<Value> {
        self.live_states()
            .into_iter()
            .map(|slot| decorate(slot, settings, excluded))
            .collect()
    }
    pub fn status(&self) -> (bool, usize, Vec<String>) {
        let conns = self.conns.lock().map(|c| c.len()).unwrap_or(0);
        let mut browsers = self
            .live_states()
            .into_iter()
            .filter_map(|v| {
                v.payload
                    .get("browser")
                    .and_then(Value::as_str)
                    .map(str::to_string)
            })
            .collect::<Vec<_>>();
        browsers.sort();
        browsers.dedup();
        (conns > 0, conns, browsers)
    }
}

#[tauri::command]
pub fn ext_command(
    bridge: tauri::State<'_, Arc<ExtBridge>>,
    command: Value,
    connection_session_id: Option<String>,
) -> Result<String, String> {
    validate_manual_command(&command).map_err(str::to_string)?;
    let mut frame = serde_json::json!({"type":"command","command":command});
    let rx = bridge.dispatch_command(connection_session_id.as_deref(), &mut frame)?;
    match rx.recv_timeout(Duration::from_secs(5)) {
        Ok(v) => Ok(v),
        Err(std::sync::mpsc::RecvTimeoutError::Disconnected) => Err("目标连接已断开".into()),
        Err(std::sync::mpsc::RecvTimeoutError::Timeout) => {
            if let Some(id) = frame["id"].as_u64() {
                bridge.pending.lock().ok().map(|mut p| p.remove(&id));
            }
            Err("扩展响应超时".into())
        }
    }
}

fn validate_manual_command(command: &Value) -> Result<(), &'static str> {
    if matches!(
        command.get("type").and_then(Value::as_str),
        Some("autoclose-close-tab" | "autosleep-discard-tab")
    ) {
        return Err("自动化命令只能由后端扫描发出");
    }
    if !command.is_object() {
        return Err("command 必须是对象");
    }
    Ok(())
}

pub fn start(app: AppHandle, bridge: Arc<ExtBridge>) {
    std::thread::spawn(move || {
        let addr = ws_addr();
        let listener = match TcpListener::bind(&addr) {
            Ok(v) => v,
            Err(e) => {
                eprintln!("[ext-bridge] bind {addr} failed: {e}");
                return;
            }
        };
        for stream in listener.incoming() {
            let Ok(stream) = stream else { continue };
            let _ = stream.set_nodelay(true);
            let app = app.clone();
            let bridge = bridge.clone();
            std::thread::spawn(move || handle_conn(stream, app, bridge));
        }
    });
}

struct ConnIngest {
    session_id: String,
    assembler: SnapshotAssembler,
    validator: BatchValidator,
    projector: ConnProjector,
    proto_tx: Sender<String>,
    browser: String,
    browser_product: String,
    lean_browser: Option<String>,
    lean_identity_mismatch: bool,
    ready_sent: bool,
    ready_at: Option<Instant>,
    projector_reload_ok: bool,
}
impl ConnIngest {
    fn note_successful_snapshot_browser(&mut self, browser: &str) {
        if self.lean_browser.is_none() {
            self.lean_browser = Some(browser.into());
        }
    }
    fn note_claimed_source_browser(&mut self, browser: &str) {
        if self.lean_browser.as_deref().is_some_and(|v| v != browser) {
            self.lean_identity_mismatch = true;
        }
    }
    fn identity_ok(&self) -> bool {
        self.lean_browser.is_some() && !self.lean_identity_mismatch
    }
    fn automation_browser_allowed(&self, settings: &crate::autoclose::AutocloseSettings) -> bool {
        self.projector_reload_ok
            && self.lean_browser.as_deref().is_some_and(|b| {
                crate::autoclose::browser_type_allowed(b, &settings.allowed_browsers)
            })
            && !self.lean_identity_mismatch
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash)]
enum IdleAction {
    Archive,
    Sleep,
}

fn ready_thresholds(
    settings: &crate::autoclose::AutocloseSettings,
    connected_secs: i64,
) -> (Option<i64>, Option<i64>) {
    (
        (settings.enabled && connected_secs >= settings.after_seconds)
            .then_some(settings.after_seconds),
        (settings.sleep_enabled && connected_secs >= settings.sleep_after_seconds)
            .then_some(settings.sleep_after_seconds),
    )
}

fn idle_action(
    archive: Option<i64>,
    sleep: Option<i64>,
    idle_secs: i64,
    discarded: bool,
) -> Option<IdleAction> {
    if archive.is_some_and(|t| idle_secs >= t) {
        Some(IdleAction::Archive)
    } else if !discarded && sleep.is_some_and(|t| idle_secs >= t) {
        Some(IdleAction::Sleep)
    } else {
        None
    }
}

fn handle_conn(stream: TcpStream, app: AppHandle, bridge: Arc<ExtBridge>) {
    let _ = stream.set_read_timeout(Some(Duration::from_millis(100)));
    let mut ws: WebSocket<TcpStream> = match tungstenite::accept(stream) {
        Ok(v) => v,
        Err(e) => {
            eprintln!("[ext-bridge] handshake failed: {e}");
            return;
        }
    };
    let id = bridge.next_conn_id.fetch_add(1, Ordering::Relaxed) + 1;
    let (tx, rx) = channel::<String>();
    let mut ingest = ConnIngest {
        session_id: format!("c{id}-{:x}", unix_nanos()),
        assembler: SnapshotAssembler::new(),
        validator: BatchValidator::new(),
        projector: ConnProjector::new(),
        proto_tx: tx.clone(),
        browser: String::new(),
        browser_product: "chrome_family".into(),
        lean_browser: None,
        lean_identity_mismatch: false,
        ready_sent: false,
        ready_at: None,
        projector_reload_ok: false,
    };
    if bridge.register(id, &ingest.session_id, tx) {
        let _ = app.emit("ext-status", "live");
    }
    let mut reason = EndReason::Interrupted;
    let mut cooldown: HashMap<(i64, IdleAction), Instant> = HashMap::new();
    let mut attribution = AutocloseAttribution::default();
    let mut next_tick = Instant::now() + Duration::from_secs(30);
    let scan = Duration::from_secs(autoclose_scan_secs());
    let mut next_scan = Instant::now() + scan;
    'conn: loop {
        while let Ok(frame) = rx.try_recv() {
            if ws.send(Message::Text(frame.into())).is_err() {
                break 'conn;
            }
        }
        match ws.read() {
            Ok(Message::Text(text)) => {
                on_ext_message(&app, &bridge, id, &mut ingest, &mut attribution, &text)
            }
            Ok(Message::Close(_)) => {
                reason = EndReason::Clean;
                break;
            }
            Ok(_) => {}
            Err(tungstenite::Error::Io(ref e))
                if e.kind() == ErrorKind::WouldBlock || e.kind() == ErrorKind::TimedOut => {}
            Err(_) => break,
        }
        let now = Instant::now();
        if now >= next_tick {
            next_tick = now + Duration::from_secs(30);
            attribution.expire(now);
            if let Some(Err(e)) = with_db(&app, |db| {
                db.tick_connection(&mut ingest.projector, &ingest.session_id, unix_now())
            }) {
                eprintln!("[ext-bridge] tick failed: {e}");
            }
            if ingest.ready_sent {
                emit_live_state(&app, &bridge, &ingest);
            }
        }
        if now >= next_scan {
            next_scan = now + scan;
            if ingest.ready_sent && ingest.projector_reload_ok {
                if let Some(settings) = read_settings(&app) {
                    let wall = unix_now();
                    let connected_secs = ingest
                        .ready_at
                        .map_or(0, |at| at.elapsed().as_secs() as i64);
                    let (archive_after, sleep_after) = ready_thresholds(&settings, connected_secs);
                    if let Some(threshold) = archive_after
                        .into_iter()
                        .chain(sleep_after)
                        .min()
                        .filter(|_| {
                            ingest.automation_browser_allowed(&settings)
                                && !settings.is_paused_at(wall)
                        })
                    {
                        let candidates = ingest.projector.autoclose_candidates(wall, threshold);
                        let ids = candidates
                            .iter()
                            .filter_map(|id| {
                                ingest.projector.close_details(*id).and_then(|f| f.link_id)
                            })
                            .collect::<Vec<_>>();
                        let recoverable = with_db(&app, |db| db.autoclose_recoverable_links(&ids))
                            .and_then(Result::ok)
                            .unwrap_or_default();
                        let mut sent = 0;
                        for tab_id in candidates {
                            if sent >= 32 {
                                break;
                            }
                            let Some(facts) = ingest.projector.close_details(tab_id) else {
                                continue;
                            };
                            let Some(used) = facts.last_use else {
                                continue;
                            };
                            let Some(action) = idle_action(
                                archive_after,
                                sleep_after,
                                wall.saturating_sub(used),
                                facts.discarded,
                            ) else {
                                continue;
                            };
                            if cooldown.get(&(tab_id, action)).is_some_and(|at| {
                                now.saturating_duration_since(*at) < Duration::from_secs(300)
                            }) {
                                continue;
                            }
                            let Some(link_id) = facts.link_id else {
                                continue;
                            };
                            if !recoverable.contains(&link_id)
                                || crate::autoclose::host_in_whitelist(
                                    &facts.host,
                                    &settings.whitelist,
                                )
                            {
                                continue;
                            }
                            let msg_id = bridge.allocate_msg_id();
                            let (name, grace) = match action {
                                IdleAction::Archive => ("autoclose-close-tab", 15),
                                IdleAction::Sleep => {
                                    ("autosleep-discard-tab", settings.sleep_after_seconds)
                                }
                            };
                            let frame = serde_json::json!({"type":"command","id":msg_id,"command":{"type":name,"tabId":tab_id,"expectUrl":facts.url,"freshGraceSeconds":grace}}).to_string();
                            let queued = with_db(&app, |db| {
                                db.with_autoclose_settings(|conn, cur| {
                                    cur == settings
                                        && !cur.is_paused_at(unix_now())
                                        && crate::autoclose::recoverable_links(conn, &[link_id])
                                            .is_ok_and(|ids| ids.contains(&link_id))
                                        && ingest.proto_tx.send(frame).is_ok()
                                })
                            })
                            .and_then(Result::ok)
                            .unwrap_or(false);
                            if !queued {
                                break;
                            }
                            cooldown.insert((tab_id, action), now);
                            if action == IdleAction::Archive {
                                attribution.begin_attempt(AutocloseAttempt {
                                    msg_id,
                                    tab_id,
                                    link_id,
                                    url: facts.url,
                                    title: facts.title,
                                    host: facts.host,
                                    sent_at: now,
                                });
                            }
                            sent += 1;
                        }
                        if cooldown.len() > 512 {
                            cooldown.retain(|_, at| {
                                now.saturating_duration_since(*at) < Duration::from_secs(300)
                            });
                        }
                    }
                }
            }
        }
    }
    let _ = with_db(&app, |db| {
        db.end_connection(&ingest.session_id, unix_now(), reason)
    });
    if let Some((session, empty)) = bridge.unregister(id) {
        bridge.remove_live(&session);
        let _ = app.emit(
            "ext-event",
            serde_json::json!({"type":"connection_ended","connection_session_id":session})
                .to_string(),
        );
        bridge.drop_pending_for(id);
        if empty {
            let _ = app.emit("ext-status", "offline");
        }
    }
}

fn with_db<R>(app: &AppHandle, f: impl FnOnce(&db::LibraryDb) -> R) -> Option<R> {
    app.try_state::<db::DbHandle>().and_then(|s| s.db().map(f))
}
fn read_settings(app: &AppHandle) -> Option<crate::autoclose::AutocloseSettings> {
    with_db(app, |db| db.autoclose_settings()).and_then(Result::ok)
}
fn unix_now() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_secs() as i64)
        .unwrap_or(0)
}
fn unix_nanos() -> u128 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_nanos())
        .unwrap_or(0)
}

fn on_ext_message(
    app: &AppHandle,
    bridge: &Arc<ExtBridge>,
    conn_id: u64,
    ingest: &mut ConnIngest,
    attribution: &mut AutocloseAttribution,
    text: &str,
) {
    let Ok(mut value) = serde_json::from_str::<Value>(text) else {
        let _ = app.emit("ext-event", text);
        return;
    };
    value["connection_session_id"] = ingest.session_id.clone().into();
    if value.get("type").and_then(Value::as_str) == Some("command-result") {
        let id = value.get("id").and_then(Value::as_u64);
        let ok = value.get("ok").and_then(Value::as_bool).unwrap_or(false);
        if let Some(id) = id {
            let resolved = bridge.resolve_pending(conn_id, id, text.into());
            if !resolved && ingest.projector_reload_ok {
                if let Some(hit) = attribution.note_command_result(id, ok, Instant::now()) {
                    if record_autoclose_match(app, &hit, &ingest.browser) {
                        let _ = app.emit("library-changed", "autoclose");
                    }
                }
            }
        }
        return;
    }
    if value.get("type").and_then(Value::as_str) == Some("capture_request") {
        let request_id = value.get("request_id").cloned().unwrap_or(Value::Null);
        let _ = ingest
            .proto_tx
            .send(capture_unsupported_reply(request_id).to_string());
        return;
    }
    if let Some(browser) = value.get("browser").and_then(Value::as_str) {
        if matches!(
            value.get("type").and_then(Value::as_str),
            Some("snapshot_begin" | "event_batch")
        ) {
            ingest.note_claimed_source_browser(browser);
        }
    }
    if value.get("type").and_then(Value::as_str) == Some("event_batch") {
        on_event_batch(app, bridge, ingest, attribution, &value);
        return;
    }
    match ingest.assembler.feed(&value) {
        FeedOutcome::NotSnapshot => {
            if value.get("type").and_then(Value::as_str) != Some("state") {
                let _ = app.emit("ext-event", value.to_string());
            }
        }
        FeedOutcome::Collecting => {}
        FeedOutcome::Resend(req) => {
            ingest.projector_reload_ok = false;
            let _ = ingest.proto_tx.send(req.to_message().to_string());
        }
        FeedOutcome::Completed(snap) => {
            let was_desynced = !ingest.projector_reload_ok;
            let applied = with_db(app, |db| {
                db.apply_snapshot(&ingest.session_id, &snap, unix_now())
            });
            if !matches!(applied, Some(Ok(_))) {
                let req = ResendRequest {
                    snapshot_id: Some(snap.snapshot_id),
                    reason: "apply_failed",
                };
                let _ = ingest.proto_tx.send(req.to_message().to_string());
                ingest.projector_reload_ok = false;
                return;
            }
            ingest.browser = snap.browser.clone();
            ingest.browser_product = snap.browser_product.clone();
            ingest.note_successful_snapshot_browser(&snap.browser);
            let reload = with_db(app, |db| {
                ingest
                    .projector
                    .reload_live_from_snapshot(db, &ingest.session_id, &snap)
            });
            match reload {
                Some(Ok(())) => {
                    ingest.projector_reload_ok = true;
                    if was_desynced {
                        ingest.validator = BatchValidator::new();
                        *attribution = AutocloseAttribution::default();
                    }
                    if !ingest.ready_sent {
                        ingest.ready_sent = true;
                        ingest.ready_at = Some(Instant::now());
                        let _=ingest.proto_tx.send(serde_json::json!({"type":"connection_ready","version":1,"session_id":ingest.session_id}).to_string());
                    }
                    emit_live_state(app, bridge, ingest);
                    let _ = app.emit("library-changed", "snapshot");
                }
                _ => {
                    ingest.projector_reload_ok = false;
                    let req = ResendRequest {
                        snapshot_id: Some(snap.snapshot_id),
                        reason: "reload_failed",
                    };
                    let _ = ingest.proto_tx.send(req.to_message().to_string());
                }
            }
        }
    }
}

fn on_event_batch(
    app: &AppHandle,
    bridge: &Arc<ExtBridge>,
    ingest: &mut ConnIngest,
    attribution: &mut AutocloseAttribution,
    value: &Value,
) {
    let session = ingest.session_id.clone();
    let mut reject = |ingest: &mut ConnIngest, reason: &'static str, batch_id: Option<String>| {
        ingest.projector_reload_ok = false;
        *attribution = AutocloseAttribution::default();
        let nack = events::BatchReject { batch_id, reason };
        let _ = ingest.proto_tx.send(nack.to_ack(&session).to_string());
        let req = ResendRequest {
            snapshot_id: None,
            reason: "event_batch_rejected",
        };
        let _ = ingest.proto_tx.send(req.to_message().to_string());
        if ingest.ready_sent {
            emit_live_state(app, bridge, ingest);
        }
    };
    let batch = match events::parse_event_batch(value) {
        Ok(v) => v,
        Err(r) => {
            reject(ingest, r.reason, r.batch_id);
            return;
        }
    };
    if batch.session_id != ingest.session_id {
        reject(ingest, "session_mismatch", Some(batch.batch_id));
        return;
    }
    if !ingest.projector_reload_ok {
        reject(ingest, "projector_desynced", Some(batch.batch_id));
        return;
    }
    if let Err(reason) = ingest.validator.check(&batch) {
        reject(ingest, reason, Some(batch.batch_id));
        return;
    }
    match with_db(app, |db| {
        db.apply_event_batch(&mut ingest.projector, &batch)
    }) {
        Some(Ok(())) => {
            for hit in attribution.take_committed_batch_matches(&batch, Instant::now()) {
                if record_autoclose_match(app, &hit, &batch.browser) {
                    let _ = app.emit("library-changed", "autoclose");
                }
            }
            ingest.validator.accept(&batch);
            let _ = ingest
                .proto_tx
                .send(events::batch_ack(&session, &batch.batch_id).to_string());
            emit_live_state(app, bridge, ingest);
            let _ = app.emit("library-changed", "events");
        }
        _ => reject(ingest, "apply_failed", Some(batch.batch_id)),
    }
}

fn record_autoclose_match(app: &AppHandle, hit: &AutocloseMatch, browser: &str) -> bool {
    let recorded = matches!(
        with_db(app, |db| match db.lock_conn() {
            Ok(conn) => crate::autoclose::record_log(&conn, hit, browser),
            Err(e) => Err(e),
        }),
        Some(Ok(true))
    );
    if recorded {
        let _ = app.emit("autoclose-closed", autoclose_closed_payload(hit, browser));
        crate::refresh_tray(app);
    }
    recorded
}

fn autoclose_closed_payload(hit: &AutocloseMatch, browser: &str) -> Value {
    serde_json::json!({
        "link_id": hit.link_id,
        "url": hit.url,
        "title": hit.title,
        "host": hit.host,
        "browser": browser,
        "closed_at": hit.closed_at
    })
}

fn capture_unsupported_reply(request_id: Value) -> Value {
    serde_json::json!({"type":"capture_result","request_id":request_id,"ok":false,"error":"capture_unsupported"})
}

fn emit_live_state(app: &AppHandle, bridge: &Arc<ExtBridge>, ingest: &ConnIngest) {
    let (settings, excluded) = with_db(app, |db| db.live_policy())
        .and_then(Result::ok)
        .unwrap_or_default();
    let mut raw = ingest.projector.live_state_json(
        &ingest.browser,
        &ingest.session_id,
        false,
        false,
        0,
        &[],
        &[],
    );
    raw["browser_product"] = ingest.browser_product.clone().into();
    let slot = LiveStateSlot {
        payload: raw.clone(),
        raw_payload: raw,
        identity_ok: ingest.identity_ok(),
        projector_ok: ingest.projector_reload_ok,
        ready_at: ingest.ready_at,
    };
    let decorated = decorate(slot.clone(), &settings, &excluded);
    bridge.remember_live(
        ingest.session_id.clone(),
        LiveStateSlot {
            payload: decorated.clone(),
            raw_payload: slot.raw_payload,
            identity_ok: ingest.identity_ok(),
            projector_ok: ingest.projector_reload_ok,
            ready_at: ingest.ready_at,
        },
    );
    let _ = app.emit("ext-event", decorated.to_string());
}

fn decorate(
    slot: LiveStateSlot,
    settings: &crate::autoclose::AutocloseSettings,
    excluded: &[String],
) -> Value {
    let mut payload = slot.raw_payload;
    let browser = payload
        .get("browser")
        .and_then(Value::as_str)
        .unwrap_or("")
        .to_string();
    let allowed = slot.identity_ok
        && slot.projector_ok
        && crate::autoclose::browser_type_allowed(&browser, &settings.allowed_browsers);
    let paused = settings.is_paused_at(unix_now());
    let connected_secs = slot.ready_at.map_or(0, |at| at.elapsed().as_secs() as i64);
    let grace = |after: i64| after.saturating_sub(connected_secs).max(0);
    payload["lean_allowed"] = (allowed && settings.enabled).into();
    payload["grace_remaining_secs"] = grace(settings.after_seconds).into();
    payload["sleep_allowed"] = (allowed && settings.sleep_enabled).into();
    payload["sleep_grace_remaining_secs"] = grace(settings.sleep_after_seconds).into();
    payload["paused"] = paused.into();
    let tabs = payload
        .get("tabs")
        .and_then(Value::as_array)
        .cloned()
        .unwrap_or_default();
    let mut freshest: HashMap<i64, (i64, bool, i64)> = HashMap::new();
    for tab in &tabs {
        let window = tab["windowId"].as_i64().unwrap_or(0);
        let id = tab["id"].as_i64().unwrap_or(0);
        let Some(use_at) = tab["lastUseSec"].as_i64() else {
            continue;
        };
        let active = tab["active"].as_bool().unwrap_or(false);
        let score = (use_at, active, -id);
        if freshest.get(&window).map_or(true, |old| score > *old) {
            freshest.insert(window, score);
        }
    }
    let mut decorated = Vec::with_capacity(tabs.len());
    for mut tab in tabs {
        let id = tab["id"].as_i64().unwrap_or(0);
        let window = tab["windowId"].as_i64().unwrap_or(0);
        let host = tab["host"].as_str().unwrap_or("");
        let url = tab["url"].as_str().unwrap_or("");
        let active = tab["active"].as_bool().unwrap_or(false);
        let is_excluded = excluded
            .iter()
            .any(|e| crate::excluded_hosts::host_matches(host, e));
        let whitelist = crate::autoclose::host_in_whitelist(host, &settings.whitelist);
        let has_link = tab["hasLink"].as_bool().unwrap_or(false);
        let reason = if active {
            "active"
        } else if freshest.get(&window).is_some_and(|(_, _, neg)| -*neg == id) {
            "window_freshest"
        } else if tab["pinned"].as_bool().unwrap_or(false) {
            "pinned"
        } else if tab["audible"].as_bool().unwrap_or(false)
            && !tab["muted"].as_bool().unwrap_or(false)
        {
            "audible"
        } else if !(url.starts_with("http://") || url.starts_with("https://")) {
            "non_http"
        } else if is_excluded {
            "excluded"
        } else if !tab["hasLink"].as_bool().unwrap_or(false) {
            "no_record"
        } else if whitelist {
            "whitelisted"
        } else if tab["lastUseSec"].as_i64().is_none() {
            "unknown_use"
        } else {
            "none"
        };
        tab["hasLink"] = (has_link && !is_excluded).into();
        tab["protection"] = reason.into();
        decorated.push(tab);
    }
    payload["tabs"] = decorated.into();
    payload
}

pub fn refresh_live_states(app: &AppHandle, bridge: &Arc<ExtBridge>) {
    let Some((settings, excluded)) = with_db(app, |db| db.live_policy()).and_then(Result::ok)
    else {
        return;
    };
    let slots = bridge.live_states();
    let mut emitted = Vec::with_capacity(slots.len());
    if let Ok(mut live) = bridge.live.lock() {
        for slot in slots {
            let payload = decorate(slot.clone(), &settings, &excluded);
            let session = payload
                .get("connection_session_id")
                .and_then(Value::as_str)
                .unwrap_or("")
                .to_string();
            live.insert(
                session,
                LiveStateSlot {
                    payload: payload.clone(),
                    raw_payload: slot.raw_payload,
                    identity_ok: slot.identity_ok,
                    projector_ok: slot.projector_ok,
                    ready_at: slot.ready_at,
                },
            );
            emitted.push(payload.to_string());
        }
    }
    for payload in emitted {
        let _ = app.emit("ext-event", payload);
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn decorate_keeps_sleep_and_archive_policies_independent() {
        let make_slot = |browser: &str, identity_ok: bool, projector_ok: bool| LiveStateSlot {
            payload: Value::Null, // decoration consumes raw_payload, not the previous decorated value
            raw_payload: serde_json::json!({"browser": browser, "tabs": []}),
            identity_ok,
            projector_ok,
            ready_at: None,
        };
        let mut settings = crate::autoclose::AutocloseSettings {
            enabled: false,
            sleep_enabled: true,
            after_seconds: 300,
            sleep_after_seconds: 60,
            allowed_browsers: vec!["firefox".into()],
            ..Default::default()
        };
        let flags = |v: &Value| (v["sleep_allowed"].as_bool(), v["lean_allowed"].as_bool());
        assert_eq!(flags(&decorate(make_slot("firefox", true, true), &settings, &[])), (Some(true), Some(false)));
        settings.sleep_enabled = false;
        settings.enabled = true;
        assert_eq!(flags(&decorate(make_slot("firefox", true, true), &settings, &[])), (Some(false), Some(true)));
        settings.sleep_enabled = true;
        let both = decorate(make_slot("firefox", true, true), &settings, &[]);
        assert_eq!(flags(&both), (Some(true), Some(true)));
        assert_eq!(both["sleep_grace_remaining_secs"].as_i64(), Some(60));
        assert_eq!(both["grace_remaining_secs"].as_i64(), Some(300));
        let mut connected = make_slot("firefox", true, true);
        connected.ready_at = Some(Instant::now() - Duration::from_secs(70));
        let connected = decorate(connected, &settings, &[]);
        assert_eq!(connected["sleep_grace_remaining_secs"].as_i64(), Some(0));
        assert!((225..=230).contains(&connected["grace_remaining_secs"].as_i64().unwrap()));
        for slot in [
            make_slot("edge", true, true),
            make_slot("firefox", false, true),
            make_slot("firefox", true, false),
        ] {
            assert_eq!(flags(&decorate(slot, &settings, &[])), (Some(false), Some(false)));
        }
    }


    use std::sync::mpsc::channel;

    fn command(tab_id: i64) -> Value {
        serde_json::json!({"type":"activate-tab","tabId":tab_id})
    }

    fn attempt(id: u64, tab: i64, at: Instant) -> AutocloseAttempt {
        AutocloseAttempt {
            msg_id: id,
            tab_id: tab,
            link_id: 5,
            url: "https://x.test/".into(),
            title: "x".into(),
            host: "x.test".into(),
            sent_at: at,
        }
    }
    fn closed(tab: i64) -> events::EventBatch {
        events::EventBatch {
            browser: "chrome".into(),
            session_id: "s".into(),
            batch_id: "b".into(),
            first_sequence: 1,
            last_sequence: 1,
            tz_offset_min: 0,
            events: vec![events::TabEvent::TabClosed {
                seq: 1,
                at: 10,
                tab_id: tab,
                window_id: 1,
            }],
        }
    }
    #[test]
    fn attribution_requires_both_committed_close_and_ok_reply_in_either_order() {
        let now = Instant::now();
        let mut a = AutocloseAttribution::default();
        a.begin_attempt(attempt(1, 7, now));
        assert!(a.note_command_result(1, true, now).is_none());
        assert_eq!(a.take_committed_batch_matches(&closed(7), now).len(), 1);
        a.begin_attempt(attempt(2, 8, now));
        assert!(a.take_committed_batch_matches(&closed(8), now).is_empty());
        assert_eq!(a.note_command_result(2, true, now).unwrap().closed_at, 10);
    }
    #[test]
    fn attribution_is_tab_bound_ttl_limited_and_bounded() {
        let now = Instant::now();
        let mut a = AutocloseAttribution::default();
        a.begin_attempt(attempt(1, 7, now - Duration::from_secs(30)));
        assert!(a.note_command_result(1, true, now).is_none());
        for i in 0..AUTOCLOSE_ATTEMPTS_MAX as u64 + 1 {
            a.begin_attempt(attempt(10 + i, 100 + i as i64, now));
        }
        assert_eq!(a.attempts.len(), AUTOCLOSE_ATTEMPTS_MAX);
    }
    #[test]
    fn capture_request_has_explicit_unsupported_response_payload() {
        assert_eq!(
            capture_unsupported_reply("r".into()),
            serde_json::json!({"type":"capture_result","request_id":"r","ok":false,"error":"capture_unsupported"})
        );
    }

    #[test]
    fn autoclose_closed_event_has_contract_payload() {
        let hit = AutocloseMatch {
            link_id: 5,
            url: "https://x.test/".into(),
            title: "x".into(),
            host: "x.test".into(),
            closed_at: 123,
        };
        let payload = autoclose_closed_payload(&hit, "chrome");
        assert_eq!(payload["link_id"], 5);
        assert_eq!(payload["url"], "https://x.test/");
        assert_eq!(payload["browser"], "chrome");
        assert_eq!(payload["closed_at"], 123);
    }
    #[test]
    fn idle_modes_support_off_sleep_then_archive_and_due_archive_priority() {
        let settings = crate::autoclose::AutocloseSettings {
            enabled: true,
            sleep_enabled: true,
            ..Default::default()
        };
        assert_eq!(ready_thresholds(&settings, 59), (None, None));
        assert_eq!(ready_thresholds(&settings, 299), (None, Some(60)));
        let (a, s) = ready_thresholds(&settings, 300);
        assert_eq!((a, s), (Some(300), Some(60)));
        assert_eq!(idle_action(None, None, 500, false), None);
        assert_eq!(idle_action(a, s, 59, false), None);
        assert_eq!(idle_action(a, s, 60, false), Some(IdleAction::Sleep));
        assert_eq!(idle_action(a, s, 299, true), None);
        assert_eq!(idle_action(a, s, 300, false), Some(IdleAction::Archive));
        assert_eq!(idle_action(a, s, 300, true), Some(IdleAction::Archive));
        assert_eq!(idle_action(None, s, 300, false), Some(IdleAction::Sleep));
        assert_eq!(idle_action(a, None, 299, false), None);
    }

    #[test]
    fn manual_autoclose_protocol_command_is_rejected() {
        assert!(validate_manual_command(&serde_json::json!({
            "type":"autoclose-close-tab", "tabId":7
        }))
        .is_err());
        assert!(validate_manual_command(&serde_json::json!("not an object")).is_err());
        assert!(validate_manual_command(&command(7)).is_ok());
    }

    #[test]
    fn connection_registry_routes_commands_to_the_named_session() {
        let bridge = ExtBridge::default();
        let (tx_a, rx_a) = channel();
        let (tx_b, rx_b) = channel();
        assert!(bridge.register(1, "session-a", tx_a));
        assert!(!bridge.register(2, "session-b", tx_b));

        let mut frame = serde_json::json!({"type":"command","command":command(42)});
        let _reply = bridge
            .dispatch_command(Some("session-b"), &mut frame)
            .unwrap();
        let sent: Value = serde_json::from_str(&rx_b.recv().unwrap()).unwrap();
        assert_eq!(sent["command"]["tabId"], 42);
        assert!(rx_a.try_recv().is_err());

        let (session, empty) = bridge.unregister(1).unwrap();
        assert_eq!(session, "session-a");
        assert!(!empty);
        assert!(bridge.unregister(2).unwrap().1);
    }

    #[test]
    fn unknown_session_never_falls_back_to_broadcast() {
        let bridge = ExtBridge::default();
        let (tx, rx) = channel();
        bridge.register(1, "session-a", tx);
        let mut frame = serde_json::json!({"type":"command","command":command(1)});
        assert!(bridge.dispatch_command(Some("gone"), &mut frame).is_err());
        assert!(rx.try_recv().is_err());
        assert!(bridge.dispatch_command(None, &mut frame).is_ok());
    }

    #[test]
    fn pending_reply_must_come_from_a_target_connection() {
        let bridge = ExtBridge::default();
        let (tx_a, _rx_a) = channel();
        let (tx_b, _rx_b) = channel();
        bridge.register(1, "session-a", tx_a);
        bridge.register(2, "session-b", tx_b);
        let mut frame = serde_json::json!({"type":"command","command":command(1)});
        let wait = bridge
            .dispatch_command(Some("session-a"), &mut frame)
            .unwrap();
        let id = frame["id"].as_u64().unwrap();
        assert!(!bridge.resolve_pending(2, id, "wrong connection".into()));
        assert!(bridge.resolve_pending(1, id, "correct connection".into()));
        assert_eq!(wait.recv().unwrap(), "correct connection");
    }

    #[test]
    fn broadcast_commands_reach_all_connections() {
        let bridge = ExtBridge::default();
        let (tx_a, rx_a) = channel();
        let (tx_b, rx_b) = channel();
        bridge.register(1, "session-a", tx_a);
        bridge.register(2, "session-b", tx_b);
        let mut frame = serde_json::json!({"type":"command","command":command(9)});
        let _wait = bridge.dispatch_command(None, &mut frame).unwrap();
        assert!(rx_a.recv().is_ok());
        assert!(rx_b.recv().is_ok());
    }

    #[test]
    fn disconnect_drops_only_targeted_pending_commands() {
        let bridge = ExtBridge::default();
        let (tx_a, _rx_a) = channel();
        let (tx_b, _rx_b) = channel();
        bridge.register(1, "session-a", tx_a);
        bridge.register(2, "session-b", tx_b);
        let mut to_a = serde_json::json!({"type":"command","command":command(1)});
        let wait_a = bridge
            .dispatch_command(Some("session-a"), &mut to_a)
            .unwrap();
        let mut all = serde_json::json!({"type":"command","command":command(2)});
        let wait_all = bridge.dispatch_command(None, &mut all).unwrap();

        bridge.unregister(1);
        bridge.drop_pending_for(1);
        assert_eq!(
            wait_a.recv_timeout(Duration::from_secs(1)).unwrap_err(),
            std::sync::mpsc::RecvTimeoutError::Disconnected
        );
        assert!(bridge.resolve_pending(2, all["id"].as_u64().unwrap(), "ok".into()));
        assert_eq!(wait_all.recv().unwrap(), "ok");
    }

    #[test]
    fn lean_identity_pins_first_successful_snapshot_and_mismatch_is_permanent() {
        let (tx, _) = channel();
        let mut ingest = ConnIngest {
            session_id: "s".into(),
            assembler: SnapshotAssembler::new(),
            validator: BatchValidator::new(),
            projector: ConnProjector::new(),
            proto_tx: tx,
            browser: String::new(),
            browser_product: "chrome_family".into(),
            lean_browser: None,
            lean_identity_mismatch: false,
            ready_sent: false,
            ready_at: None,
            projector_reload_ok: true,
        };
        let settings = crate::autoclose::AutocloseSettings {
            enabled: true,
            allowed_browsers: vec!["chrome".into(), "edge".into()],
            ..Default::default()
        };
        assert!(!ingest.automation_browser_allowed(&settings));
        ingest.note_successful_snapshot_browser("chrome");
        assert_eq!(ingest.lean_browser.as_deref(), Some("chrome"));
        assert!(ingest.automation_browser_allowed(&settings));
        ingest.note_successful_snapshot_browser("edge");
        assert_eq!(ingest.lean_browser.as_deref(), Some("chrome"));
        ingest.note_claimed_source_browser("edge");
        ingest.note_claimed_source_browser("chrome");
        assert!(!ingest.automation_browser_allowed(&settings));
    }

    #[test]
    fn live_tabs_snapshot_reflects_policy_and_can_restore_link_visibility() {
        let bridge = ExtBridge::default();
        let raw = serde_json::json!({
            "type":"live_state", "connection_session_id":"s", "browser":"chrome",
            "tabs":[{"id":4,"windowId":1,"index":0,"url":"https://private.example/",
                "host":"private.example","active":false,"pinned":false,"muted":false,
                "audible":false,"hasLink":true}]
        });
        bridge.remember_live(
            "s".into(),
            LiveStateSlot {
                payload: raw.clone(),
                raw_payload: raw,
                identity_ok: true,
                projector_ok: true,
                ready_at: Some(Instant::now()),
            },
        );
        let settings = crate::autoclose::AutocloseSettings {
            enabled: true,
            allowed_browsers: vec!["chrome".into()],
            ..Default::default()
        };
        let excluded = bridge.live_snapshot(&settings, &["example".into()]);
        assert_eq!(excluded[0]["lean_allowed"], true);
        assert!(excluded[0]["grace_remaining_secs"].as_i64().unwrap() <= 300);
        assert_eq!(excluded[0]["tabs"][0]["protection"], "excluded");
        assert_eq!(excluded[0]["tabs"][0]["hasLink"], false);
        let visible = bridge.live_snapshot(&settings, &[]);
        assert_eq!(visible[0]["tabs"][0]["hasLink"], true);
        assert_eq!(visible[0]["tabs"][0]["protection"], "unknown_use");
    }

    #[test]
    fn attribution_negative_duplicate_and_unmatched_evidence_fail_closed() {
        let now = Instant::now();
        let mut attribution = AutocloseAttribution::default();
        attribution.begin_attempt(attempt(10, 3, now));
        assert!(attribution.note_command_result(999, true, now).is_none());
        assert!(attribution.note_command_result(10, false, now).is_none());
        assert!(attribution
            .take_committed_batch_matches(&closed(3), now)
            .is_empty());

        attribution.begin_attempt(attempt(11, 4, now));
        assert!(attribution
            .take_committed_batch_matches(&closed(4), now)
            .is_empty());
        assert!(attribution.note_command_result(11, false, now).is_none());
        assert!(attribution.note_command_result(11, true, now).is_none());
        assert!(attribution.attempts.is_empty());

        attribution.begin_attempt(attempt(12, 5, now));
        assert!(attribution.note_command_result(12, true, now).is_none());
        assert!(attribution.note_command_result(12, true, now).is_none());
        assert_eq!(
            attribution
                .take_committed_batch_matches(&closed(5), now)
                .len(),
            1
        );
        assert!(attribution
            .take_committed_batch_matches(&closed(5), now)
            .is_empty());
    }
}
