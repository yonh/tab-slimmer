use crate::db::{DbError, LibraryDb};
use rusqlite::{params, Connection};
use serde::{Deserialize, Serialize};
use std::collections::HashSet;

pub const SUPPORTED_BROWSER_IDS: [&str; 3] = ["chrome", "edge", "firefox"];

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct AutocloseSettings {
    pub enabled: bool,
    pub after_seconds: i64,
    pub sleep_enabled: bool,
    pub sleep_after_seconds: i64,
    #[serde(default)]
    pub paused_until: i64,
    #[serde(default)]
    pub whitelist: Vec<String>,
    #[serde(default)]
    pub allowed_browsers: Vec<String>,
}
impl Default for AutocloseSettings {
    fn default() -> Self {
        Self {
            enabled: false,
            after_seconds: 300,
            sleep_enabled: false,
            sleep_after_seconds: 60,
            paused_until: 0,
            whitelist: vec![],
            allowed_browsers: vec![],
        }
    }
}

#[derive(Debug, Clone, Default, Deserialize)]
#[serde(default)]
pub struct AutocloseSettingsPatch {
    pub enabled: Option<bool>,
    pub after_seconds: Option<i64>,
    pub sleep_enabled: Option<bool>,
    pub sleep_after_seconds: Option<i64>,
    pub paused_until: Option<i64>,
    pub whitelist: Option<Vec<String>>,
    pub allowed_browsers: Option<Vec<String>>,
}
impl AutocloseSettingsPatch {
    fn apply(self, mut base: AutocloseSettings) -> AutocloseSettings {
        if let Some(v) = self.enabled {
            base.enabled = v;
        }
        if let Some(v) = self.after_seconds {
            base.after_seconds = v;
        }
        if let Some(v) = self.sleep_enabled {
            base.sleep_enabled = v;
        }
        if let Some(v) = self.sleep_after_seconds {
            base.sleep_after_seconds = v;
        }
        if let Some(v) = self.paused_until {
            base.paused_until = v;
        }
        if let Some(v) = self.whitelist {
            base.whitelist = v;
        }
        if let Some(v) = self.allowed_browsers {
            base.allowed_browsers = v;
        }
        base
    }
}

impl AutocloseSettings {
    pub fn normalized(mut self) -> Self {
        self.after_seconds = self.after_seconds.clamp(60, 3600);
        self.sleep_after_seconds = self.sleep_after_seconds.clamp(60, 3600);
        self.paused_until = self.paused_until.max(0);
        let mut seen = HashSet::new();
        self.whitelist = self
            .whitelist
            .iter()
            .filter_map(|h| {
                let host = h.trim().trim_end_matches('.').to_ascii_lowercase();
                if host.is_empty()
                    || host.contains('/')
                    || host.contains(':')
                    || host.chars().any(char::is_whitespace)
                {
                    return None;
                }
                if seen.insert(host.clone()) {
                    Some(host)
                } else {
                    None
                }
            })
            .collect();
        self.allowed_browsers = normalize_allowed_browsers(&self.allowed_browsers);
        self
    }
    pub fn is_paused_at(&self, now: i64) -> bool {
        self.paused_until > now
    }
}

pub fn normalize_allowed_browsers(input: &[String]) -> Vec<String> {
    let mut out = Vec::new();
    for browser in input {
        if SUPPORTED_BROWSER_IDS.contains(&browser.as_str()) && !out.contains(browser) {
            out.push(browser.clone());
        }
    }
    out
}
pub fn browser_type_allowed(browser: &str, allowed: &[String]) -> bool {
    allowed.iter().any(|v| v == browser)
}
pub fn host_in_whitelist(host: &str, whitelist: &[String]) -> bool {
    whitelist
        .iter()
        .any(|entry| crate::excluded_hosts::host_matches(host, entry))
}

fn read_inner(conn: &Connection) -> Result<AutocloseSettings, rusqlite::Error> {
    let (enabled, after_seconds, paused_until, raw, sleep_enabled, sleep_after_seconds): (i64, i64, i64, String, i64, i64) = conn.query_row(
        "SELECT enabled, after_seconds, paused_until, allowed_browsers, sleep_enabled, sleep_after_seconds FROM autoclose_settings WHERE id = 1",
        [], |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?, r.get(4)?, r.get(5)?)),
    )?;
    let allowed_browsers = serde_json::from_str(&raw).map_err(|e| {
        rusqlite::Error::FromSqlConversionFailure(3, rusqlite::types::Type::Text, Box::new(e))
    })?;
    let mut stmt = conn.prepare("SELECT host FROM autoclose_whitelist ORDER BY host")?;
    let whitelist = stmt
        .query_map([], |r| r.get(0))?
        .collect::<Result<_, _>>()?;
    Ok(AutocloseSettings {
        enabled: enabled != 0,
        sleep_enabled: sleep_enabled != 0,
        sleep_after_seconds,
        after_seconds,
        paused_until,
        whitelist,
        allowed_browsers,
    })
}
pub fn read(conn: &Connection) -> Result<AutocloseSettings, DbError> {
    Ok(read_inner(conn)?.normalized())
}

fn write(conn: &Connection, settings: &AutocloseSettings, now: i64) -> Result<(), rusqlite::Error> {
    conn.execute(
        "UPDATE autoclose_settings SET enabled=?1, after_seconds=?2, paused_until=?3, allowed_browsers=?4, updated_at=?5, sleep_enabled=?6, sleep_after_seconds=?7 WHERE id=1",
        params![settings.enabled as i64, settings.after_seconds, settings.paused_until, serde_json::to_string(&settings.allowed_browsers).map_err(|e| rusqlite::Error::ToSqlConversionFailure(Box::new(e)))?, now, settings.sleep_enabled as i64, settings.sleep_after_seconds],
    )?;
    conn.execute("DELETE FROM autoclose_whitelist", [])?;
    for host in &settings.whitelist {
        conn.execute(
            "INSERT INTO autoclose_whitelist(host, created_at) VALUES (?1, ?2)",
            params![host, now],
        )?;
    }
    Ok(())
}

pub fn patch(
    conn: &Connection,
    patch: AutocloseSettingsPatch,
    now: i64,
) -> Result<AutocloseSettings, DbError> {
    let tx = conn.unchecked_transaction()?;
    let merged = patch.apply(read_inner(&tx)?).normalized();
    write(&tx, &merged, now)?;
    tx.commit()?;
    Ok(merged)
}

#[derive(Debug, Clone, Serialize)]
pub struct AutocloseLogEntry {
    pub id: i64,
    pub link_id: i64,
    pub url: String,
    pub title: String,
    pub host: String,
    pub browser: String,
    pub closed_at: i64,
}
#[derive(Debug, Clone, Serialize)]
pub struct AutocloseSummary {
    pub today_count: i64,
    pub total_count: i64,
    pub matched_count: i64,
    pub recent: Vec<AutocloseLogEntry>,
}

pub fn record_log(
    conn: &Connection,
    hit: &crate::ext_bridge::AutocloseMatch,
    browser: &str,
) -> Result<bool, DbError> {
    let tx = conn.unchecked_transaction()?;
    let changed = tx.execute(
        "INSERT INTO autoclose_log(link_id, url, title, host, browser, closed_at)
         SELECT ?1, ?2, ?3, ?4, ?5, ?6 WHERE EXISTS (
           SELECT 1 FROM links l WHERE l.id=?1 AND l.url=?2
             AND NOT EXISTS (SELECT 1 FROM excluded_hosts e WHERE l.host=e.host OR substr(l.host,-length(e.host)-1)='.'||e.host)
         )",
        params![hit.link_id, hit.url, hit.title, hit.host, browser, hit.closed_at],
    )?;
    tx.commit()?;
    Ok(changed == 1)
}

pub fn summary(
    conn: &Connection,
    day_start: i64,
    limit: usize,
) -> Result<AutocloseSummary, DbError> {
    summary_filtered(conn, day_start, None, limit, 0)
}

pub fn summary_filtered(
    conn: &Connection,
    day_start: i64,
    query: Option<&str>,
    limit: usize,
    offset: usize,
) -> Result<AutocloseSummary, DbError> {
    let limit = limit.clamp(1, 500) as i64;
    let offset = offset as i64;
    let visible = "NOT EXISTS (SELECT 1 FROM excluded_hosts e WHERE l.host=e.host OR substr(l.host,-length(e.host)-1)='.'||e.host)";
    let today_count: i64 = conn.query_row(
        &format!("SELECT COUNT(*) FROM autoclose_log a JOIN links l ON l.id=a.link_id WHERE {visible} AND a.closed_at >= ?1"),
        [day_start],
        |r| r.get(0),
    )?;
    let total_count: i64 = conn.query_row(
        &format!(
            "SELECT COUNT(*) FROM autoclose_log a JOIN links l ON l.id=a.link_id WHERE {visible}"
        ),
        [],
        |r| r.get(0),
    )?;
    let trimmed_query = query
        .map(str::trim)
        .filter(|v| !v.is_empty())
        .map(str::to_lowercase);
    let (matched_count, recent) = if let Some(q) = trimmed_query {
        let cond = "(instr(lower(a.title),?1)>0 OR instr(lower(a.url),?1)>0 OR instr(lower(a.host),?1)>0 OR instr(lower(a.browser),?1)>0)";
        let matched_count: i64 = conn.query_row(
            &format!("SELECT COUNT(*) FROM autoclose_log a JOIN links l ON l.id=a.link_id WHERE {visible} AND {cond}"),
            params![q],
            |r| r.get(0),
        )?;
        let mut stmt = conn.prepare(&format!(
            "SELECT a.id,a.link_id,a.url,a.title,a.host,a.browser,a.closed_at FROM autoclose_log a JOIN links l ON l.id=a.link_id WHERE {visible} AND {cond} ORDER BY a.closed_at DESC,a.id DESC LIMIT ?2 OFFSET ?3"
        ))?;
        let rows = stmt
            .query_map(params![q, limit, offset], |r| {
                Ok(AutocloseLogEntry {
                    id: r.get(0)?,
                    link_id: r.get(1)?,
                    url: r.get(2)?,
                    title: r.get(3)?,
                    host: r.get(4)?,
                    browser: r.get(5)?,
                    closed_at: r.get(6)?,
                })
            })?
            .collect::<Result<_, _>>()?;
        (matched_count, rows)
    } else {
        let mut stmt = conn.prepare(&format!(
            "SELECT a.id,a.link_id,a.url,a.title,a.host,a.browser,a.closed_at FROM autoclose_log a JOIN links l ON l.id=a.link_id WHERE {visible} ORDER BY a.closed_at DESC,a.id DESC LIMIT ?1 OFFSET ?2"
        ))?;
        let rows = stmt
            .query_map(params![limit, offset], |r| {
                Ok(AutocloseLogEntry {
                    id: r.get(0)?,
                    link_id: r.get(1)?,
                    url: r.get(2)?,
                    title: r.get(3)?,
                    host: r.get(4)?,
                    browser: r.get(5)?,
                    closed_at: r.get(6)?,
                })
            })?
            .collect::<Result<_, _>>()?;
        (total_count, rows)
    };
    Ok(AutocloseSummary {
        today_count,
        total_count,
        matched_count,
        recent,
    })
}

impl LibraryDb {
    pub(crate) fn with_autoclose_settings<R>(
        &self,
        action: impl FnOnce(&Connection, AutocloseSettings) -> R,
    ) -> Result<R, DbError> {
        let conn = self.lock_conn()?;
        Ok(action(&conn, read(&conn)?))
    }
    pub fn live_policy(&self) -> Result<(AutocloseSettings, Vec<String>), DbError> {
        let conn = self.lock_conn()?;
        Ok((read(&conn)?, crate::excluded_hosts::all(&conn)?))
    }
    pub fn autoclose_settings(&self) -> Result<AutocloseSettings, DbError> {
        let conn = self.lock_conn()?;
        read(&conn)
    }
    pub fn patch_autoclose_settings(
        &self,
        patch: AutocloseSettingsPatch,
        now: i64,
    ) -> Result<AutocloseSettings, DbError> {
        let conn = self.lock_conn()?;
        patch_fn(&conn, patch, now)
    }
    pub fn autoclose_summary(
        &self,
        day_start: i64,
        limit: usize,
    ) -> Result<AutocloseSummary, DbError> {
        let conn = self.lock_conn()?;
        summary(&conn, day_start, limit)
    }
    pub fn autoclose_summary_filtered(
        &self,
        day_start: i64,
        query: Option<&str>,
        limit: usize,
        offset: usize,
    ) -> Result<AutocloseSummary, DbError> {
        let conn = self.lock_conn()?;
        summary_filtered(&conn, day_start, query, limit, offset)
    }
    pub fn autoclose_recoverable_links(&self, ids: &[i64]) -> Result<HashSet<i64>, DbError> {
        let conn = self.lock_conn()?;
        recoverable_links(&conn, ids)
    }
}

/// Confirm links and privacy exclusions against the same connection lock used by enqueue.
pub(crate) fn recoverable_links(conn: &Connection, ids: &[i64]) -> Result<HashSet<i64>, DbError> {
    let mut out = HashSet::new();
    for chunk in ids.chunks(500) {
        if chunk.is_empty() {
            continue;
        }
        let marks = std::iter::repeat("?")
            .take(chunk.len())
            .collect::<Vec<_>>()
            .join(",");
        let sql = format!("SELECT id FROM links l WHERE id IN ({marks}) AND NOT EXISTS (SELECT 1 FROM excluded_hosts e WHERE l.host=e.host OR substr(l.host,-length(e.host)-1)='.'||e.host)");
        let mut stmt = conn.prepare(&sql)?;
        out.extend(
            stmt.query_map(rusqlite::params_from_iter(chunk), |r| r.get::<_, i64>(0))?
                .collect::<Result<Vec<_>, _>>()?,
        );
    }
    Ok(out)
}
fn patch_fn(
    conn: &Connection,
    p: AutocloseSettingsPatch,
    now: i64,
) -> Result<AutocloseSettings, DbError> {
    patch(conn, p, now)
}

#[cfg(any(windows, test))]
const WINDOWS_EPOCH_DIFF_SECS: i64 = 11_644_473_600;
#[cfg(any(windows, test))]
const WINDOWS_TICKS_PER_SEC: u64 = 10_000_000;

#[cfg(any(windows, test))]
fn unix_secs_to_windows_ticks(secs: i64) -> Option<u64> {
    let win_secs = secs.checked_add(WINDOWS_EPOCH_DIFF_SECS)?;
    u64::try_from(win_secs)
        .ok()?
        .checked_mul(WINDOWS_TICKS_PER_SEC)
}

#[cfg(any(windows, test))]
fn windows_ticks_to_unix_secs(ticks: u64) -> Option<i64> {
    let win_secs = i64::try_from(ticks / WINDOWS_TICKS_PER_SEC).ok()?;
    win_secs.checked_sub(WINDOWS_EPOCH_DIFF_SECS)
}

#[cfg(windows)]
fn windows_local_day_start(now: i64) -> Option<i64> {
    use windows_sys::Win32::Foundation::{FILETIME, SYSTEMTIME};
    use windows_sys::Win32::System::Time::{
        FileTimeToSystemTime, SystemTimeToFileTime, SystemTimeToTzSpecificLocalTime,
        TzSpecificLocalTimeToSystemTime,
    };

    let ticks = unix_secs_to_windows_ticks(now)?;
    let ft = FILETIME {
        dwLowDateTime: ticks as u32,
        dwHighDateTime: (ticks >> 32) as u32,
    };
    let mut utc: SYSTEMTIME = unsafe { std::mem::zeroed() };
    let mut local: SYSTEMTIME = unsafe { std::mem::zeroed() };
    let mut midnight_utc: SYSTEMTIME = unsafe { std::mem::zeroed() };
    let mut midnight_ft: FILETIME = unsafe { std::mem::zeroed() };
    unsafe {
        if FileTimeToSystemTime(&ft, &mut utc) == 0 {
            return None;
        }
        if SystemTimeToTzSpecificLocalTime(std::ptr::null(), &utc, &mut local) == 0 {
            return None;
        }
        local.wHour = 0;
        local.wMinute = 0;
        local.wSecond = 0;
        local.wMilliseconds = 0;
        if TzSpecificLocalTimeToSystemTime(std::ptr::null(), &local, &mut midnight_utc) == 0 {
            return None;
        }
        if SystemTimeToFileTime(&midnight_utc, &mut midnight_ft) == 0 {
            return None;
        }
    }
    let midnight_ticks =
        (u64::from(midnight_ft.dwHighDateTime) << 32) | u64::from(midnight_ft.dwLowDateTime);
    windows_ticks_to_unix_secs(midnight_ticks).filter(|&day| day > 0)
}

pub fn local_day_start_or_fallback(now: i64) -> i64 {
    #[cfg(unix)]
    unsafe {
        let t = now as libc::time_t;
        let mut tm: libc::tm = std::mem::zeroed();
        if libc::localtime_r(&t, &mut tm).is_null() {
            return now - 86_400;
        }
        tm.tm_hour = 0;
        tm.tm_min = 0;
        tm.tm_sec = 0;
        let day = libc::mktime(&mut tm) as i64;
        if day > 0 {
            return day;
        }
    }
    #[cfg(windows)]
    if let Some(day) = windows_local_day_start(now) {
        return day;
    }
    now - 86_400
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::snapshot::{Snapshot, SnapshotTab};
    use tempfile::tempdir;
    #[test]
    fn browser_authorization_is_exact_and_defaults_closed() {
        let s = AutocloseSettings::default();
        assert!(!s.enabled);
        assert!(s.allowed_browsers.is_empty());
        assert!(!browser_type_allowed("Chrome", &["chrome".into()]));
        assert_eq!(
            normalize_allowed_browsers(&["chrome".into(), "chrome".into(), "chromium".into()]),
            vec!["chrome"]
        );
    }
    #[test]
    fn settings_normalize_and_whitelist_uses_suffix_boundaries() {
        let s = AutocloseSettings {
            whitelist: vec![" Example.com ".into(), "example.com".into()],
            ..Default::default()
        }
        .normalized();
        assert_eq!(s.whitelist, vec!["example.com"]);
        assert!(host_in_whitelist("a.example.com", &s.whitelist));
        assert!(!host_in_whitelist("notexample.com", &s.whitelist));
        assert_eq!(s.after_seconds, 300);
    }

    #[test]
    fn excluded_hosts_hide_archive_and_autoclose_history_and_block_rechecks() {
        let dir = tempdir().unwrap();
        let db = LibraryDb::open(&dir.path().join("slimmer.db")).unwrap();
        let snapshot = Snapshot {
            snapshot_id: "snap".into(),
            browser: "chrome".into(),
            browser_product: "chrome_family".into(),
            tabs: vec![SnapshotTab {
                tab_id: 1,
                window_id: 1,
                url: "https://private.example/page".into(),
                title: "private".into(),
                ..Default::default()
            }],
        };
        db.apply_snapshot("session-a", &snapshot, 100).unwrap();
        let link_id = db
            .archive_links(None, None, None, None, None, false, None)
            .unwrap()[0]
            .id;
        let hit = crate::ext_bridge::AutocloseMatch {
            link_id,
            url: snapshot.tabs[0].url.clone(),
            title: "private".into(),
            host: "private.example".into(),
            closed_at: 200,
        };
        db.with_conn(|conn| record_log(conn, &hit, "chrome").unwrap())
            .unwrap();
        assert_eq!(db.autoclose_summary(0, 20).unwrap().today_count, 1);

        db.set_excluded_hosts(&["example".into()]).unwrap();
        assert!(db
            .archive_links(None, None, None, None, None, false, None)
            .unwrap()
            .is_empty());
        let summary = db.autoclose_summary(0, 20).unwrap();
        assert_eq!(summary.today_count, 0);
        assert!(summary.recent.is_empty());
        assert!(db
            .autoclose_recoverable_links(&[link_id])
            .unwrap()
            .is_empty());
        assert!(db
            .with_autoclose_settings(|conn, _| {
                recoverable_links(conn, &[link_id]).unwrap().is_empty()
            })
            .unwrap());

        let mut later_snapshot = snapshot;
        later_snapshot.snapshot_id = "snap-2".into();
        db.apply_snapshot("session-b", &later_snapshot, 300)
            .unwrap();
        let total_links: i64 = db
            .with_conn(|conn| {
                conn.query_row("SELECT COUNT(*) FROM links", [], |row| row.get(0))
                    .unwrap()
            })
            .unwrap();
        assert_eq!(total_links, 1, "排除状态下的新快照不能再写入链接");
    }

    #[test]
    fn autoclose_summary_supports_pagination_and_sql_search() {
        let dir = tempdir().unwrap();
        let db = LibraryDb::open(&dir.path().join("slimmer.db")).unwrap();
        let snapshot = Snapshot {
            snapshot_id: "snap-log-page".into(),
            browser: "firefox".into(),
            browser_product: "firefox".into(),
            tabs: (0..3)
                .map(|i| SnapshotTab {
                    tab_id: i + 1,
                    window_id: 1,
                    url: format!("https://example.com/page-{i}"),
                    title: if i == 0 {
                        "Special Needle".into()
                    } else {
                        format!("Normal Tab {i}")
                    },
                    ..Default::default()
                })
                .collect(),
        };
        db.apply_snapshot("session-log", &snapshot, 100).unwrap();
        let links = db
            .archive_links(None, None, None, None, None, false, None)
            .unwrap();
        db.with_conn(|conn| {
            for (i, link) in links.iter().enumerate() {
                let hit = crate::ext_bridge::AutocloseMatch {
                    link_id: link.id,
                    url: link.url.clone(),
                    title: link.title.clone(),
                    host: link.host.clone(),
                    closed_at: 200 + i as i64,
                };
                record_log(conn, &hit, "firefox").unwrap();
            }
        })
        .unwrap();

        let page1 = db.autoclose_summary_filtered(0, None, 2, 0).unwrap();
        assert_eq!(page1.total_count, 3);
        assert_eq!(page1.matched_count, 3);
        assert_eq!(page1.recent.len(), 2);

        let page2 = db.autoclose_summary_filtered(0, None, 2, 2).unwrap();
        assert_eq!(page2.total_count, 3);
        assert_eq!(page2.recent.len(), 1);
        assert_ne!(page1.recent[0].id, page2.recent[0].id);

        let searched = db
            .autoclose_summary_filtered(0, Some("needle"), 2, 0)
            .unwrap();
        assert_eq!(searched.total_count, 3);
        assert_eq!(searched.matched_count, 1);
        assert_eq!(searched.recent.len(), 1);
        assert_eq!(searched.recent[0].title, "Special Needle");
    }

    #[test]
    fn windows_filetime_epoch_conversion_roundtrips_and_guards_overflow() {
        assert_eq!(unix_secs_to_windows_ticks(0), Some(116_444_736_000_000_000));
        assert_eq!(windows_ticks_to_unix_secs(116_444_736_000_000_000), Some(0));
        let sample = 1_766_476_634_i64;
        let ticks = unix_secs_to_windows_ticks(sample).unwrap();
        assert_eq!(windows_ticks_to_unix_secs(ticks), Some(sample));
        assert_eq!(unix_secs_to_windows_ticks(-WINDOWS_EPOCH_DIFF_SECS - 1), None);
        assert_eq!(unix_secs_to_windows_ticks(i64::MAX), None);
    }
}
