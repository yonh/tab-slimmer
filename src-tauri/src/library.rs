use crate::db::{DbError, LibraryDb};
use crate::events::EventBatch;
use crate::links_fts;
use crate::projector::{ConnProjector, LiveTab};
use crate::snapshot::Snapshot;
use rusqlite::{params, params_from_iter, OptionalExtension, TransactionBehavior};
use serde::Serialize;
use sha2::{Digest, Sha256};
use std::collections::HashMap;
use std::time::SystemTime;

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct NormalizedUrl {
    pub url: String,
    pub host: String,
}

pub fn normalize_url(raw: &str) -> Option<NormalizedUrl> {
    let mut parsed = url::Url::parse(raw).ok()?;
    if !matches!(parsed.scheme(), "http" | "https") {
        return None;
    }
    let host = parsed
        .host_str()?
        .trim_end_matches('.')
        .to_ascii_lowercase();
    if host.is_empty() {
        return None;
    }
    if parsed.path().is_empty() {
        parsed.set_path("/");
    }
    if parsed.fragment() == Some("") {
        parsed.set_fragment(None);
    }
    Some(NormalizedUrl {
        url: parsed.to_string(),
        host,
    })
}

pub fn url_hash(url: &str) -> String {
    let digest = Sha256::digest(url.as_bytes());
    digest.iter().map(|b| format!("{b:02x}")).collect()
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum EndReason {
    Clean,
    Interrupted,
}
impl EndReason {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Clean => "clean",
            Self::Interrupted => "interrupted",
        }
    }
}

#[derive(Debug, Clone, Copy)]
pub struct ApplyOutcome {
    pub appearances_created: usize,
    pub skipped_tabs: usize,
}

#[derive(Debug, Clone, Serialize)]
pub struct ArchiveLink {
    pub id: i64,
    pub url: String,
    pub host: String,
    pub title: String,
    pub first_seen_at: i64,
    pub last_seen_at: i64,
    pub browsers: Vec<String>,
    pub autoclose_count: i64,
    pub last_autoclosed_at: Option<i64>,
}

#[derive(Debug, Clone, Serialize)]
pub struct ArchiveStats {
    pub total_links: i64,
    pub total_visits: i64,
    pub today_autoclosed: i64,
    pub active_sessions: i64,
}

impl LibraryDb {
    pub fn apply_snapshot(
        &self,
        connection_session_id: &str,
        snap: &Snapshot,
        now: i64,
    ) -> Result<ApplyOutcome, DbError> {
        let mut conn = self.lock_conn()?;
        let tx = conn.transaction_with_behavior(TransactionBehavior::Immediate)?;
        let existing = tx
            .query_row(
                "SELECT browser FROM recording_sessions WHERE connection_session_id=?1",
                [connection_session_id],
                |r| r.get::<_, String>(0),
            )
            .optional()?;
        let session_id = match existing {
            Some(browser) if browser != snap.browser => return Err(DbError::BrowserMismatch { existing: browser, claimed: snap.browser.clone() }),
            Some(_) => tx.query_row("SELECT id FROM recording_sessions WHERE connection_session_id=?1", [connection_session_id], |r| r.get::<_, i64>(0))?,
            None => tx.query_row(
                "INSERT INTO recording_sessions(browser,connection_session_id,started_at,last_seen_at) VALUES (?1,?2,?3,?3) RETURNING id",
                params![snap.browser, connection_session_id, now], |r| r.get(0),
            )?,
        };
        tx.execute("UPDATE recording_sessions SET last_seen_at=MAX(last_seen_at,?2), ended_at=NULL, end_reason=NULL WHERE id=?1", params![session_id, now])?;
        tx.execute(
            "UPDATE browser_sources SET last_connected_at=?2,last_state='live' WHERE browser=?1",
            params![snap.browser, now],
        )?;
        tx.execute("UPDATE page_appearances SET ended_at=?2 WHERE connection_session_id=?1 AND ended_at IS NULL", params![connection_session_id, now])?;

        let mut created = 0;
        let mut skipped = 0;
        for tab in &snap.tabs {
            let Some(normalized) = normalize_url(&tab.url) else {
                skipped += 1;
                continue;
            };
            if crate::excluded_hosts::is_excluded(&tx, &normalized.host)? {
                skipped += 1;
                continue;
            }
            let link_id = upsert_link(&tx, &normalized, &tab.title, now)?;
            tx.execute(
                "INSERT INTO page_appearances(link_id,browser,connection_session_id,tab_id,window_id,tab_index,observed_at,origin,tab_group_title,tab_group_color)
                 VALUES (?1,?2,?3,?4,?5,?6,?7,'reconnect_snapshot',NULLIF(?8,''),NULLIF(?9,''))",
                params![link_id, snap.browser, connection_session_id, tab.tab_id, tab.window_id, tab.index, now, tab.group_title, tab.group_color],
            )?;
            created += 1;
        }
        tx.commit()?;
        Ok(ApplyOutcome {
            appearances_created: created,
            skipped_tabs: skipped,
        })
    }

    pub fn apply_event_batch(
        &self,
        projector: &mut ConnProjector,
        batch: &EventBatch,
    ) -> Result<(), DbError> {
        let mut conn = self.lock_conn()?;
        let tx = conn.transaction_with_behavior(TransactionBehavior::Immediate)?;
        let existing = tx
            .query_row(
                "SELECT browser,end_reason FROM recording_sessions WHERE connection_session_id=?1",
                [&batch.session_id],
                |r| Ok((r.get::<_, String>(0)?, r.get::<_, Option<String>>(1)?)),
            )
            .optional()?;
        match existing {
            None => {
                return Err(DbError::SessionNotFound {
                    session_id: batch.session_id.clone(),
                })
            }
            Some((browser, _)) if browser != batch.browser => {
                return Err(DbError::BrowserMismatch {
                    existing: browser,
                    claimed: batch.browser.clone(),
                })
            }
            Some((_, Some(_))) => {
                return Err(DbError::SessionNotFound {
                    session_id: batch.session_id.clone(),
                })
            }
            _ => {}
        }
        let mut next = projector.clone();
        next.apply(&tx, &batch.session_id, &batch.browser, batch)?;
        if let Some(last) = batch.events.last() {
            tx.execute("UPDATE recording_sessions SET last_seen_at=MAX(last_seen_at,?2) WHERE connection_session_id=?1", params![batch.session_id, last.at()])?;
        }
        tx.commit()?;
        *projector = next;
        Ok(())
    }

    pub fn tick_connection(
        &self,
        projector: &mut ConnProjector,
        session: &str,
        now: i64,
    ) -> Result<(), DbError> {
        let mut conn = self.lock_conn()?;
        let tx = conn.transaction_with_behavior(TransactionBehavior::Immediate)?;
        let mut next = projector.clone();
        next.tick(&tx, now)?;
        tx.execute("UPDATE recording_sessions SET last_seen_at=MAX(last_seen_at,?2) WHERE connection_session_id=?1 AND end_reason IS NULL", params![session, now])?;
        tx.commit()?;
        *projector = next;
        Ok(())
    }

    pub fn live_tabs(&self, session: &str) -> Result<HashMap<i64, LiveTab>, DbError> {
        let conn = self.lock_conn()?;
        let mut stmt = conn.prepare(
            "SELECT p.tab_id,p.window_id,l.url,l.host,l.latest_title,p.id,p.link_id,p.tab_index,COALESCE(p.tab_group_title,''),COALESCE(p.tab_group_color,'')
             FROM page_appearances p JOIN links l ON l.id=p.link_id
             WHERE p.connection_session_id=?1 AND p.ended_at IS NULL ORDER BY p.id",
        )?;
        let rows = stmt.query_map([session], |r| {
            let mut display = crate::projector::TabDisplay::default();
            display.index = r.get(7)?;
            display.group_title = r.get(8)?;
            display.group_color = r.get(9)?;
            Ok((
                r.get::<_, i64>(0)?,
                LiveTab {
                    window_id: r.get(1)?,
                    url: r.get(2)?,
                    host: r.get(3)?,
                    title: r.get(4)?,
                    appearance_id: Some(r.get(5)?),
                    link_id: Some(r.get(6)?),
                    display,
                },
            ))
        })?;
        Ok(rows.collect::<Result<_, _>>()?)
    }

    pub fn link_id_for_url(&self, normalized: &NormalizedUrl) -> Result<Option<i64>, DbError> {
        Ok(self
            .lock_conn()?
            .query_row(
                "SELECT id FROM links WHERE url_hash=?1 AND url=?2",
                params![url_hash(&normalized.url), normalized.url],
                |r| r.get(0),
            )
            .optional()?)
    }

    pub fn end_connection(
        &self,
        session: &str,
        now: i64,
        reason: EndReason,
    ) -> Result<(), DbError> {
        let mut conn = self.lock_conn()?;
        let tx = conn.transaction_with_behavior(TransactionBehavior::Immediate)?;
        tx.execute("UPDATE recording_sessions SET ended_at=?2,end_reason=?3,last_seen_at=MAX(last_seen_at,?2) WHERE connection_session_id=?1 AND end_reason IS NULL", params![session, now, reason.as_str()])?;
        tx.execute("UPDATE page_appearances SET ended_at=?2 WHERE connection_session_id=?1 AND ended_at IS NULL", params![session, now])?;
        tx.execute(
            "UPDATE visits SET
               ended_at=CASE WHEN EXISTS (
                 SELECT 1 FROM links l JOIN excluded_hosts e
                 ON l.host=e.host OR substr(l.host,-length(e.host)-1)='.'||e.host
                 WHERE l.id=visits.link_id
               ) THEN last_seen_at ELSE ?2 END,
               last_seen_at=CASE WHEN EXISTS (
                 SELECT 1 FROM links l JOIN excluded_hosts e
                 ON l.host=e.host OR substr(l.host,-length(e.host)-1)='.'||e.host
                 WHERE l.id=visits.link_id
               ) THEN last_seen_at ELSE MAX(last_seen_at,?2) END,
               interrupted=?3
             WHERE ended_at IS NULL AND page_appearance_id IN (SELECT id FROM page_appearances WHERE connection_session_id=?1)",
            params![session, now, (reason == EndReason::Interrupted) as i64],
        )?;
        tx.execute(
            "UPDATE browser_sources SET last_state='offline' WHERE browser=(SELECT browser FROM recording_sessions WHERE connection_session_id=?1)
             AND NOT EXISTS (SELECT 1 FROM recording_sessions rs WHERE rs.browser=browser_sources.browser AND rs.end_reason IS NULL)",
            [session],
        )?;
        tx.commit()?;
        Ok(())
    }

    fn archive_where_clause(
        from: Option<i64>,
        to: Option<i64>,
        query: Option<&str>,
        host: Option<&str>,
        browser: Option<&str>,
        autoclosed_only: bool,
    ) -> (String, Vec<rusqlite::types::Value>) {
        let mut where_sql = String::from(" WHERE NOT EXISTS (SELECT 1 FROM excluded_hosts e WHERE l.host=e.host OR substr(l.host,-length(e.host)-1)='.'||e.host)");
        let mut values: Vec<rusqlite::types::Value> = Vec::new();
        if let Some(v) = from {
            values.push(v.into());
            where_sql.push_str(&format!(" AND l.last_seen_at >= ?{}", values.len()));
        }
        if let Some(v) = to {
            values.push(v.into());
            where_sql.push_str(&format!(" AND l.last_seen_at <= ?{}", values.len()));
        }
        if let Some(v) = query.map(str::trim).filter(|v| !v.is_empty()) {
            values.push(v.to_lowercase().into());
            let i = values.len();
            where_sql.push_str(&format!(" AND (instr(lower(l.latest_title),?{i})>0 OR instr(lower(l.url),?{i})>0 OR instr(lower(l.host),?{i})>0)"));
        }
        if let Some(v) = host.map(str::trim).filter(|v| !v.is_empty()) {
            let h = v.trim_end_matches('.').to_ascii_lowercase();
            for _ in 0..3 {
                values.push(h.clone().into());
            }
            let i = values.len() - 2;
            where_sql.push_str(&format!(" AND (lower(l.host)=?{i} OR (length(l.host)>length(?{}) AND substr(lower(l.host),-length(?{})-1)='.'||?{}))", i + 1, i + 1, i + 2));
        }
        if let Some(v) = browser {
            values.push(v.to_string().into());
            where_sql.push_str(&format!(
                " AND EXISTS (SELECT 1 FROM page_appearances p WHERE p.link_id=l.id AND p.browser=?{})",
                values.len()
            ));
        }
        if autoclosed_only {
            where_sql.push_str(" AND EXISTS (SELECT 1 FROM autoclose_log a WHERE a.link_id=l.id AND NOT EXISTS (SELECT 1 FROM excluded_hosts e WHERE l.host=e.host OR substr(l.host,-length(e.host)-1)='.'||e.host))");
        }
        (where_sql, values)
    }

    pub fn archive_links_count(
        &self,
        from: Option<i64>,
        to: Option<i64>,
        query: Option<&str>,
        host: Option<&str>,
        browser: Option<&str>,
        autoclosed_only: bool,
    ) -> Result<i64, DbError> {
        let conn = self.lock_conn()?;
        let (where_sql, values) =
            Self::archive_where_clause(from, to, query, host, browser, autoclosed_only);
        let sql = format!("SELECT COUNT(*) FROM links l{where_sql}");
        let count: i64 = conn.query_row(&sql, params_from_iter(values), |r| r.get(0))?;
        Ok(count)
    }

    pub fn archive_links(
        &self,
        from: Option<i64>,
        to: Option<i64>,
        query: Option<&str>,
        host: Option<&str>,
        browser: Option<&str>,
        autoclosed_only: bool,
        limit: Option<usize>,
    ) -> Result<Vec<ArchiveLink>, DbError> {
        self.archive_links_page(from, to, query, host, browser, autoclosed_only, limit, None)
    }

    pub fn archive_links_page(
        &self,
        from: Option<i64>,
        to: Option<i64>,
        query: Option<&str>,
        host: Option<&str>,
        browser: Option<&str>,
        autoclosed_only: bool,
        limit: Option<usize>,
        offset: Option<usize>,
    ) -> Result<Vec<ArchiveLink>, DbError> {
        let conn = self.lock_conn()?;
        let (where_sql, mut values) =
            Self::archive_where_clause(from, to, query, host, browser, autoclosed_only);
        let mut sql = format!(
            "SELECT l.id,l.url,l.host,l.latest_title,l.first_seen_at,l.last_seen_at FROM links l{where_sql}"
        );
        let limit = limit.unwrap_or(200).clamp(1, 500) as i64;
        values.push(limit.into());
        let limit_idx = values.len();
        let offset = offset.unwrap_or(0) as i64;
        values.push(offset.into());
        let offset_idx = values.len();
        sql.push_str(&format!(
            " ORDER BY l.last_seen_at DESC,l.id DESC LIMIT ?{limit_idx} OFFSET ?{offset_idx}"
        ));
        let mut stmt = conn.prepare(&sql)?;
        let base = stmt
            .query_map(params_from_iter(values), |r| {
                Ok((
                    r.get::<_, i64>(0)?,
                    r.get::<_, String>(1)?,
                    r.get::<_, String>(2)?,
                    r.get::<_, String>(3)?,
                    r.get::<_, i64>(4)?,
                    r.get::<_, i64>(5)?,
                ))
            })?
            .collect::<Result<Vec<_>, _>>()?;
        let mut out = Vec::with_capacity(base.len());
        for (id, url, host, title, first_seen_at, last_seen_at) in base {
            let browsers = {
                let mut s=conn.prepare("SELECT DISTINCT browser FROM page_appearances WHERE link_id=?1 ORDER BY browser")?;
                let values = s
                    .query_map([id], |r| r.get(0))?
                    .collect::<Result<Vec<String>, _>>()?;
                values
            };
            let (autoclose_count, last_autoclosed_at): (i64, Option<i64>) = conn.query_row(
                "SELECT COUNT(*),MAX(closed_at) FROM autoclose_log WHERE link_id=?1",
                [id],
                |r| Ok((r.get(0)?, r.get(1)?)),
            )?;
            out.push(ArchiveLink {
                id,
                url,
                host,
                title,
                first_seen_at,
                last_seen_at,
                browsers,
                autoclose_count,
                last_autoclosed_at,
            });
        }
        Ok(out)
    }

    pub fn archive_stats(&self, today_start: i64) -> Result<ArchiveStats, DbError> {
        let conn = self.lock_conn()?;
        let excluded="NOT EXISTS (SELECT 1 FROM excluded_hosts e WHERE l.host=e.host OR substr(l.host,-length(e.host)-1)='.'||e.host)";
        let total_links = conn.query_row(
            &format!("SELECT COUNT(*) FROM links l WHERE {excluded}"),
            [],
            |r| r.get(0),
        )?;
        let total_visits = conn.query_row(
            &format!(
                "SELECT COUNT(*) FROM visits v JOIN links l ON l.id=v.link_id WHERE {excluded}"
            ),
            [],
            |r| r.get(0),
        )?;
        let today_autoclosed=conn.query_row(&format!("SELECT COUNT(*) FROM autoclose_log a JOIN links l ON l.id=a.link_id WHERE {excluded} AND a.closed_at>=?1"),[today_start],|r|r.get(0))?;
        let active_sessions = conn.query_row(
            "SELECT COUNT(*) FROM recording_sessions WHERE end_reason IS NULL",
            [],
            |r| r.get(0),
        )?;
        Ok(ArchiveStats {
            total_links,
            total_visits,
            today_autoclosed,
            active_sessions,
        })
    }

    pub fn visit_count(&self) -> Result<i64, DbError> {
        Ok(self
            .lock_conn()?
            .query_row("SELECT COUNT(*) FROM visits", [], |r| r.get(0))?)
    }
}

fn upsert_link(
    conn: &rusqlite::Connection,
    n: &NormalizedUrl,
    title: &str,
    at: i64,
) -> Result<i64, DbError> {
    let id=conn.query_row(
        "INSERT INTO links(url_hash,url,host,latest_title,first_seen_at,last_seen_at) VALUES (?1,?2,?3,?4,?5,?5)
         ON CONFLICT(url_hash,url) DO UPDATE SET last_seen_at=MAX(links.last_seen_at,excluded.last_seen_at),
         latest_title=CASE WHEN excluded.latest_title<>'' THEN excluded.latest_title ELSE links.latest_title END RETURNING id",
        params![url_hash(&n.url),n.url,n.host,title,at],|r|r.get(0),
    )?;
    if let Err(e) = links_fts::upsert(conn, id) {
        eprintln!("[links_fts] upsert failed: {e}");
    }
    Ok(id)
}

pub fn unix_now() -> i64 {
    SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_secs() as i64)
        .unwrap_or(0)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::snapshot::SnapshotTab;
    use tempfile::tempdir;

    #[test]
    fn url_identity_normalizes_and_rejects_non_web_urls() {
        assert_eq!(
            normalize_url("HTTPS://Example.COM:443").unwrap().url,
            "https://example.com/"
        );
        assert!(normalize_url("chrome://settings").is_none());
    }

    #[test]
    fn snapshot_archive_filters_excluded_hosts_and_literal_query_wildcards() {
        let dir = tempdir().unwrap();
        let db = LibraryDb::open(&dir.path().join("slimmer.db")).unwrap();
        let snap = Snapshot {
            snapshot_id: "s".into(),
            browser: "chrome".into(),
            browser_product: "chrome_family".into(),
            tabs: vec![
                SnapshotTab {
                    tab_id: 1,
                    window_id: 1,
                    url: "https://example.com/a_%".into(),
                    title: "A_% title".into(),
                    ..Default::default()
                },
                SnapshotTab {
                    tab_id: 2,
                    window_id: 1,
                    url: "https://private.example/".into(),
                    title: "private".into(),
                    ..Default::default()
                },
                SnapshotTab {
                    tab_id: 3,
                    window_id: 1,
                    url: "https://sub.example.com/".into(),
                    title: "subdomain".into(),
                    ..Default::default()
                },
            ],
        };
        db.set_excluded_hosts(&["private.example".into()]).unwrap();
        db.apply_snapshot("session", &snap, 100).unwrap();
        let found = db
            .archive_links(None, None, Some("_%"), None, None, false, None)
            .unwrap();
        assert_eq!(found.len(), 1);
        assert_eq!(found[0].host, "example.com");
        assert_eq!(
            db.archive_links(None, None, None, Some("example.com"), None, false, None)
                .unwrap()
                .len(),
            2,
            "host filters match exact/subdomains without treating . or other syntax as patterns"
        );
        assert_eq!(
            db.archive_links(None, None, None, Some("example"), None, false, None)
                .unwrap()
                .len(),
            0
        );
        assert_eq!(
            db.archive_links_count(None, None, None, Some("example.com"), None, false)
                .unwrap(),
            2
        );
        let first_page = db
            .archive_links_page(None, None, None, Some("example.com"), None, false, Some(1), Some(0))
            .unwrap();
        let second_page = db
            .archive_links_page(None, None, None, Some("example.com"), None, false, Some(1), Some(1))
            .unwrap();
        assert_eq!(first_page.len(), 1);
        assert_eq!(second_page.len(), 1);
        assert_ne!(first_page[0].id, second_page[0].id);
    }

    #[test]
    fn excluded_visits_are_not_extended_when_sessions_end() {
        let dir = tempdir().unwrap();
        let db = LibraryDb::open(&dir.path().join("slimmer.db")).unwrap();
        let add_visit = |session: &str| {
            let snapshot = Snapshot {
                snapshot_id: format!("snapshot-{session}"),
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
            db.apply_snapshot(session, &snapshot, 100).unwrap();
            db.with_conn(|conn| {
                let (appearance, link): (i64, i64) = conn
                    .query_row(
                        "SELECT p.id,p.link_id FROM page_appearances p
                         WHERE p.connection_session_id=?1",
                        [session],
                        |row| Ok((row.get(0)?, row.get(1)?)),
                    )
                    .unwrap();
                conn.execute(
                    "INSERT INTO visits(link_id,page_appearance_id,browser,started_at,last_seen_at,url_snapshot,title_snapshot)
                     VALUES (?1,?2,'chrome',100,100,'https://private.example/page','private')",
                    params![link, appearance],
                )
                .unwrap();
                conn.last_insert_rowid()
            })
            .unwrap()
        };
        let disconnect_visit = add_visit("session-disconnect");
        let quit_visit = add_visit("session-quit");
        db.set_excluded_hosts(&["private.example".into()]).unwrap();

        db.end_connection("session-disconnect", 300, EndReason::Clean)
            .unwrap();
        let disconnected: (i64, Option<i64>) = db
            .with_conn(|conn| {
                conn.query_row(
                    "SELECT last_seen_at,ended_at FROM visits WHERE id=?1",
                    [disconnect_visit],
                    |row| Ok((row.get(0)?, row.get(1)?)),
                )
                .unwrap()
            })
            .unwrap();
        assert_eq!(disconnected, (100, Some(100)));

        db.end_all_sessions(500).unwrap();
        let quit: (i64, Option<i64>) = db
            .with_conn(|conn| {
                conn.query_row(
                    "SELECT last_seen_at,ended_at FROM visits WHERE id=?1",
                    [quit_visit],
                    |row| Ok((row.get(0)?, row.get(1)?)),
                )
                .unwrap()
            })
            .unwrap();
        assert_eq!(quit, (100, Some(100)));
    }
}
