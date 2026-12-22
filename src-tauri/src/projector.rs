use crate::db::{DbError, LibraryDb};
use crate::events::{EventBatch, EventTab, TabEvent};
use crate::library::{normalize_url, url_hash};
use rusqlite::{params, OptionalExtension, Transaction};
use serde_json::Value;
use std::collections::HashMap;

#[derive(Debug, Clone)]
pub struct TabDisplay {
    pub index: i64,
    pub group_title: String,
    pub group_color: String,
    pub pinned: bool,
    pub muted: bool,
    pub audible: bool,
    pub discarded: bool,
    pub kept: bool,
    pub status: String,
    pub last_access_at: i64,
}
impl Default for TabDisplay {
    fn default() -> Self {
        Self {
            index: 0,
            group_title: String::new(),
            group_color: String::new(),
            pinned: false,
            muted: false,
            audible: false,
            discarded: false,
            kept: false,
            status: "complete".into(),
            last_access_at: 0,
        }
    }
}
impl From<&EventTab> for TabDisplay {
    fn from(t: &EventTab) -> Self {
        Self {
            index: t.index,
            group_title: t.group_title.clone(),
            group_color: t.group_color.clone(),
            pinned: t.pinned,
            muted: t.muted,
            audible: t.audible,
            discarded: t.discarded,
            kept: t.kept,
            status: t.status.clone(),
            last_access_at: t.last_access_at,
        }
    }
}
impl From<&crate::snapshot::SnapshotTab> for TabDisplay {
    fn from(t: &crate::snapshot::SnapshotTab) -> Self {
        Self {
            index: t.index,
            group_title: t.group_title.clone(),
            group_color: t.group_color.clone(),
            pinned: t.pinned,
            muted: t.muted,
            audible: t.audible,
            discarded: t.discarded,
            kept: t.kept,
            status: t.status.clone(),
            last_access_at: t.last_access_at,
        }
    }
}

#[derive(Debug, Clone)]
pub struct CloseFacts {
    pub url: String,
    pub title: String,
    pub host: String,
    pub link_id: Option<i64>,
    pub discarded: bool,
    pub last_use: Option<i64>,
}
#[derive(Debug, Clone)]
pub struct LiveTab {
    pub window_id: i64,
    pub url: String,
    pub host: String,
    pub title: String,
    pub appearance_id: Option<i64>,
    pub link_id: Option<i64>,
    pub display: TabDisplay,
}

#[derive(Debug, Clone, Copy)]
struct OpenVisit {
    id: i64,
    tab_id: i64,
    started_at: i64,
}

#[derive(Default, Clone)]
pub struct ConnProjector {
    tabs: HashMap<i64, LiveTab>,
    active_by_window: HashMap<i64, i64>,
    focused_window: Option<i64>,
    idle: bool,
    open_visit: Option<OpenVisit>,
    last_use: HashMap<i64, i64>,
    /// Recently closed/replaced tab IDs → unix second. Prevents stale in-flight
    /// `tab_upsert` / `active_changed` events (e.g. after `tabs.discard` triggers
    /// `onUpdated` + `onReplaced` in Chromium/Edge) from resurrecting ghost tabs.
    closed_tabs: HashMap<i64, i64>,
}

const CLOSED_TAB_TTL_SECS: i64 = 60;
const CLOSED_TAB_CAP: usize = 512;

impl ConnProjector {
    pub fn new() -> Self {
        Self::default()
    }
    fn mark_closed(&mut self, tab_id: i64, at: i64) {
        if self.closed_tabs.len() >= CLOSED_TAB_CAP {
            self.closed_tabs
                .retain(|_, closed_at| at.saturating_sub(*closed_at) <= CLOSED_TAB_TTL_SECS);
            if self.closed_tabs.len() >= CLOSED_TAB_CAP {
                self.closed_tabs.clear();
            }
        }
        self.closed_tabs.insert(tab_id, at);
    }
    fn is_recently_closed(&mut self, tab_id: i64, at: i64) -> bool {
        let Some(&closed_at) = self.closed_tabs.get(&tab_id) else {
            return false;
        };
        if at.saturating_sub(closed_at) <= CLOSED_TAB_TTL_SECS {
            return true;
        }
        self.closed_tabs.remove(&tab_id);
        false
    }
    pub fn reload_live(&mut self, db: &LibraryDb, session: &str) -> Result<(), DbError> {
        let old_display: HashMap<_, _> = self
            .tabs
            .iter()
            .map(|(id, t)| (*id, t.display.clone()))
            .collect();
        self.tabs = db.live_tabs(session)?;
        for (id, tab) in &mut self.tabs {
            if let Some(d) = old_display.get(id) {
                tab.display = d.clone();
            }
        }
        self.last_use.retain(|id, _| self.tabs.contains_key(id));
        self.active_by_window
            .retain(|w, id| self.tabs.get(id).is_some_and(|t| t.window_id == *w));
        Ok(())
    }

    /// Reconcile the durable projection and retain excluded/non-web tabs as ephemeral live state.
    pub fn reload_live_from_snapshot(
        &mut self,
        db: &LibraryDb,
        session: &str,
        snap: &crate::snapshot::Snapshot,
    ) -> Result<(), DbError> {
        self.closed_tabs.clear();
        self.reload_live(db, session)?;
        let excluded = db.excluded_hosts()?;
        let active_seen = snap.tabs.iter().any(|tab| tab.active);
        if active_seen {
            self.active_by_window.clear();
        }
        for tab in &snap.tabs {
            let Some(norm) = normalize_url(&tab.url) else {
                self.tabs.insert(
                    tab.tab_id,
                    LiveTab {
                        window_id: tab.window_id,
                        url: tab.url.clone(),
                        host: String::new(),
                        title: tab.title.clone(),
                        appearance_id: None,
                        link_id: None,
                        display: TabDisplay::from(tab),
                    },
                );
                self.merge_last_use_ms(tab.tab_id, tab.last_access_at);
                if tab.active {
                    self.active_by_window.insert(tab.window_id, tab.tab_id);
                }
                continue;
            };
            let is_excluded = excluded
                .iter()
                .any(|e| crate::excluded_hosts::host_matches(&norm.host, e));
            let existing = self.tabs.get(&tab.tab_id).cloned();
            let (appearance_id, link_id) = if is_excluded {
                (None, None)
            } else {
                match existing {
                    Some(v) => (v.appearance_id, v.link_id),
                    None => (None, db.link_id_for_url(&norm)?),
                }
            };
            self.tabs.insert(
                tab.tab_id,
                LiveTab {
                    window_id: tab.window_id,
                    url: norm.url,
                    host: norm.host,
                    title: tab.title.clone(),
                    appearance_id,
                    link_id,
                    display: TabDisplay::from(tab),
                },
            );
            self.merge_last_use_ms(tab.tab_id, tab.last_access_at);
            if tab.active {
                self.active_by_window.insert(tab.window_id, tab.tab_id);
            }
        }
        if active_seen {
            // Snapshot active flags are authoritative, including clearing tabs absent from it.
            self.active_by_window.retain(|window, id| {
                snap.tabs
                    .iter()
                    .any(|t| t.window_id == *window && t.tab_id == *id && t.active)
            });
        }
        self.last_use.retain(|id, _| self.tabs.contains_key(id));
        Ok(())
    }

    fn note_use(&mut self, id: i64, at: i64) {
        self.last_use
            .entry(id)
            .and_modify(|v| *v = (*v).max(at))
            .or_insert(at);
    }
    fn merge_last_use_ms(&mut self, id: i64, ms: i64) {
        if ms > 0 {
            self.note_use(id, ms / 1000);
        }
    }
    pub fn close_details(&self, id: i64) -> Option<CloseFacts> {
        self.tabs.get(&id).map(|t| CloseFacts {
            url: t.url.clone(),
            title: t.title.clone(),
            host: t.host.clone(),
            link_id: t.link_id,
            discarded: t.display.discarded,
            last_use: self.last_use.get(&id).copied(),
        })
    }

    fn freshest_by_window(&self) -> HashMap<i64, i64> {
        let mut freshest: HashMap<i64, (i64, bool, i64)> = HashMap::new();
        for (id, tab) in &self.tabs {
            let Some(&use_at) = self.last_use.get(id) else {
                continue;
            };
            let active = self.active_by_window.get(&tab.window_id) == Some(id);
            let candidate = (use_at, active, -*id);
            if freshest
                .get(&tab.window_id)
                .map_or(true, |current| candidate > *current)
            {
                freshest.insert(tab.window_id, candidate);
            }
        }
        freshest
            .into_iter()
            .map(|(window, (_, _, neg_id))| (window, -neg_id))
            .collect()
    }

    pub fn autoclose_candidates(&self, now: i64, threshold: i64) -> Vec<i64> {
        let freshest = self.freshest_by_window();
        let mut candidates = Vec::new();
        for (id, tab) in &self.tabs {
            if self.active_by_window.get(&tab.window_id) == Some(id)
                || freshest.get(&tab.window_id) == Some(id)
            {
                continue;
            }
            if tab.display.kept || tab.display.pinned || (tab.display.audible && !tab.display.muted)
            {
                continue;
            }
            if tab.link_id.is_none()
                || !(tab.url.starts_with("http://") || tab.url.starts_with("https://"))
            {
                continue;
            }
            let Some(&used) = self.last_use.get(id) else {
                continue;
            };
            if now.saturating_sub(used) < threshold {
                continue;
            }
            candidates.push((used, *id));
        }
        candidates.sort_unstable();
        candidates.into_iter().map(|(_, id)| id).collect()
    }

    pub fn live_state_json(
        &self,
        browser: &str,
        session: &str,
        lean_allowed: bool,
        paused: bool,
        grace_remaining: i64,
        excluded: &[String],
        whitelist: &[String],
    ) -> Value {
        let freshest = self.freshest_by_window();
        let mut tabs: Vec<_> = self.tabs.iter().collect();
        tabs.sort_by_key(|(id, t)| (t.window_id, t.display.index, **id));
        serde_json::json!({"type":"live_state","connection_session_id":session,"browser":browser,"lean_allowed":lean_allowed,"paused":paused,"grace_remaining_secs":grace_remaining,
            "tabs":tabs.iter().map(|(id,t)|{
                let active=self.active_by_window.get(&t.window_id)==Some(*id);
                let is_excluded=excluded.iter().any(|e|crate::excluded_hosts::host_matches(&t.host,e));
                let protected_whitelist=crate::autoclose::host_in_whitelist(&t.host,whitelist);
                let protection=if active{"active"}else if freshest.get(&t.window_id)==Some(*id){"window_freshest"}else if t.display.pinned{"pinned"}else if t.display.audible&&!t.display.muted{"audible"}else if !(t.url.starts_with("http://")||t.url.starts_with("https://")){"non_http"}else if is_excluded{"excluded"}else if t.link_id.is_none(){"no_record"}else if protected_whitelist{"whitelisted"}else if !self.last_use.contains_key(id){"unknown_use"}else{"none"};
                serde_json::json!({"id":id,"windowId":t.window_id,"index":t.display.index,"url":t.url,"title":t.title,"host":t.host,"status":t.display.status,"pinned":t.display.pinned,"muted":t.display.muted,"audible":t.display.audible,"discarded":t.display.discarded,"active":active,"kept":t.display.kept,"lastAccessAt":t.display.last_access_at,"lastUseSec":self.last_use.get(id),"hasLink":t.link_id.is_some()&&!is_excluded,"protection":protection})
            }).collect::<Vec<_>>()
        })
    }

    pub fn apply(
        &mut self,
        tx: &Transaction<'_>,
        session: &str,
        browser: &str,
        batch: &EventBatch,
    ) -> Result<(), DbError> {
        for event in &batch.events {
            self.apply_one(tx, session, browser, batch.tz_offset_min, event)?;
        }
        Ok(())
    }

    fn ensure_tab(&mut self, tx: &Transaction<'_>, session: &str, id: i64) -> Result<(), DbError> {
        if self.tabs.contains_key(&id) {
            return Ok(());
        }
        let found=tx.query_row(
            "SELECT p.id,p.window_id,l.url,l.host,l.latest_title,p.link_id,p.tab_index,COALESCE(p.tab_group_title,''),COALESCE(p.tab_group_color,'')
             FROM page_appearances p JOIN links l ON l.id=p.link_id WHERE p.connection_session_id=?1 AND p.tab_id=?2 AND p.ended_at IS NULL ORDER BY p.id DESC LIMIT 1",
            params![session,id],|r|{let mut d=TabDisplay::default();d.index=r.get(6)?;d.group_title=r.get(7)?;d.group_color=r.get(8)?;Ok(LiveTab{appearance_id:Some(r.get(0)?),window_id:r.get(1)?,url:r.get(2)?,host:r.get(3)?,title:r.get(4)?,link_id:Some(r.get(5)?),display:d})},
        ).optional()?;
        self.tabs.insert(
            id,
            found.unwrap_or(LiveTab {
                window_id: 0,
                url: String::new(),
                host: String::new(),
                title: String::new(),
                appearance_id: None,
                link_id: None,
                display: TabDisplay::default(),
            }),
        );
        Ok(())
    }

    fn apply_one(
        &mut self,
        tx: &Transaction<'_>,
        session: &str,
        browser: &str,
        tz: i64,
        event: &TabEvent,
    ) -> Result<(), DbError> {
        match event {
            TabEvent::TabUpsert { at, tab, .. } => {
                if self.is_recently_closed(tab.tab_id, *at) {
                    return Ok(());
                }
                self.merge_last_use_ms(tab.tab_id, tab.last_access_at);
                if tab.active {
                    self.active_by_window
                        .entry(tab.window_id)
                        .or_insert(tab.tab_id);
                }
                self.ensure_tab(tx, session, tab.tab_id)?;
                let current = self.tabs.get(&tab.tab_id).cloned().unwrap();
                let normalized = normalize_url(&tab.url);
                let identity = normalized
                    .as_ref()
                    .map(|n| n.url.clone())
                    .unwrap_or_else(|| tab.url.clone());
                let changed = current.url != identity;
                if changed {
                    self.end_appearance(tx, tab.tab_id, *at)?;
                    if self.open_visit.is_some_and(|v| v.tab_id == tab.tab_id) {
                        self.end_visit(tx, *at)?;
                    }
                }
                let (link_id, appearance_id, host) = match normalized {
                    Some(n) if !crate::excluded_hosts::is_excluded(tx, &n.host)? => {
                        let link = upsert_link(tx, &n, &tab.title, *at)?;
                        let appearance = if changed || current.appearance_id.is_none() {
                            Some(insert_appearance(tx, session, browser, tab, link, *at)?)
                        } else {
                            current.appearance_id
                        };
                        (Some(link), appearance, n.host)
                    }
                    Some(n) => {
                        if !changed {
                            self.end_appearance(tx, tab.tab_id, *at)?;
                        }
                        (None, None, n.host)
                    }
                    None => (None, None, String::new()),
                };
                if current.window_id != tab.window_id {
                    self.active_by_window
                        .retain(|w, id| !(*id == tab.tab_id && *w != tab.window_id));
                }
                self.tabs.insert(
                    tab.tab_id,
                    LiveTab {
                        window_id: tab.window_id,
                        url: identity,
                        host,
                        title: tab.title.clone(),
                        appearance_id,
                        link_id,
                        display: TabDisplay::from(tab),
                    },
                );
                self.refresh_visit(tx, browser, tz, *at)?;
            }
            TabEvent::ActiveChanged {
                at,
                window_id,
                tab_id,
                ..
            } => {
                if self.is_recently_closed(*tab_id, *at) {
                    return Ok(());
                }
                self.ensure_tab(tx, session, *tab_id)?;
                if let Some(tab) = self.tabs.get_mut(tab_id) {
                    if tab.window_id == 0 {
                        tab.window_id = *window_id;
                    }
                }
                self.note_use(*tab_id, *at);
                self.touch_tab_link(tx, *tab_id, *at)?;
                if let Some(previous) = self.active_by_window.get(window_id).copied() {
                    if previous != *tab_id {
                        self.note_use(previous, *at);
                        self.touch_tab_link(tx, previous, *at)?;
                    }
                }
                self.active_by_window.insert(*window_id, *tab_id);
                self.refresh_visit(tx, browser, tz, *at)?;
            }
            TabEvent::TabClosed { at, tab_id, .. } => {
                self.end_appearance(tx, *tab_id, *at)?;
                self.tabs.remove(tab_id);
                self.last_use.remove(tab_id);
                self.active_by_window.retain(|_, id| id != tab_id);
                self.mark_closed(*tab_id, *at);
                self.refresh_visit(tx, browser, tz, *at)?;
            }
            TabEvent::WindowFocusChanged {
                at,
                window_id,
                focused,
                ..
            } => {
                if *focused {
                    self.focused_window = Some(*window_id);
                } else if *window_id <= 0 || self.focused_window == Some(*window_id) {
                    self.focused_window = None;
                }
                self.refresh_visit(tx, browser, tz, *at)?;
            }
            TabEvent::IdleChanged { at, idle, .. } => {
                self.idle = *idle;
                self.refresh_visit(tx, browser, tz, *at)?;
            }
        }
        Ok(())
    }

    fn end_appearance(&mut self, tx: &Transaction<'_>, id: i64, at: i64) -> Result<(), DbError> {
        if let Some(tab) = self.tabs.get_mut(&id) {
            if let Some(appearance) = tab.appearance_id.take() {
                tx.execute(
                    "UPDATE page_appearances SET ended_at=?2 WHERE id=?1 AND ended_at IS NULL",
                    params![appearance, at],
                )?;
            }
            if let Some(link) = tab.link_id {
                tx.execute(
                    "UPDATE links SET last_seen_at=MAX(last_seen_at,?2)
                     WHERE id=?1 AND NOT EXISTS (
                       SELECT 1 FROM excluded_hosts e
                       WHERE links.host=e.host OR substr(links.host,-length(e.host)-1)='.'||e.host
                     )",
                    params![link, at],
                )?;
            }
        }
        Ok(())
    }
    fn touch_tab_link(&self, tx: &Transaction<'_>, id: i64, at: i64) -> Result<(), DbError> {
        if let Some(tab) = self.tabs.get(&id) {
            let Some(link) = tab.link_id else {
                return Ok(());
            };
            if crate::excluded_hosts::is_excluded(tx, &tab.host)? {
                return Ok(());
            }
            tx.execute(
                "UPDATE links SET last_seen_at=MAX(last_seen_at,?2) WHERE id=?1",
                params![link, at],
            )?;
        }
        Ok(())
    }
    fn desired_tab(&self) -> Option<i64> {
        if self.idle {
            return None;
        }
        self.focused_window
            .and_then(|w| self.active_by_window.get(&w).copied())
    }
    fn refresh_visit(
        &mut self,
        tx: &Transaction<'_>,
        browser: &str,
        tz: i64,
        at: i64,
    ) -> Result<(), DbError> {
        let open_is_excluded = self
            .open_visit
            .map(|visit| visit_is_excluded(tx, visit.id))
            .transpose()?
            .unwrap_or(false);
        if open_is_excluded {
            self.end_visit(tx, at)?;
        } else if self
            .open_visit
            .is_some_and(|v| self.desired_tab() != Some(v.tab_id))
        {
            self.end_visit(tx, at)?;
        }
        if self.open_visit.is_some() {
            return Ok(());
        }
        let Some(tab_id) = self.desired_tab() else {
            return Ok(());
        };
        let Some(tab) = self.tabs.get(&tab_id) else {
            return Ok(());
        };
        let (Some(link), Some(appearance)) = (tab.link_id, tab.appearance_id) else {
            return Ok(());
        };
        if crate::excluded_hosts::is_excluded(tx, &tab.host)? {
            return Ok(());
        }
        let id=tx.query_row("INSERT INTO visits(link_id,page_appearance_id,browser,started_at,last_seen_at,tz_offset_min,url_snapshot,title_snapshot) VALUES (?1,?2,?3,?4,?4,?5,?6,?7) RETURNING id",params![link,appearance,browser,at,tz,tab.url,tab.title],|r|r.get(0))?;
        self.open_visit = Some(OpenVisit {
            id,
            tab_id,
            started_at: at,
        });
        Ok(())
    }
    fn end_visit(&mut self, tx: &Transaction<'_>, at: i64) -> Result<(), DbError> {
        if let Some(v) = self.open_visit.take() {
            if visit_is_excluded(tx, v.id)? {
                tx.execute(
                    "UPDATE visits SET ended_at=last_seen_at WHERE id=?1 AND ended_at IS NULL",
                    [v.id],
                )?;
            } else {
                tx.execute("UPDATE visits SET ended_at=?2,last_seen_at=MAX(last_seen_at,?2) WHERE id=?1 AND ended_at IS NULL",params![v.id,at.max(v.started_at)])?;
            }
        }
        Ok(())
    }
    pub fn tick(&mut self, tx: &Transaction<'_>, now: i64) -> Result<(), DbError> {
        if let Some(v) = self.open_visit {
            let excluded = visit_is_excluded(tx, v.id)?;
            if excluded {
                self.end_visit(tx, now)?;
            } else {
                tx.execute("UPDATE visits SET last_seen_at=MAX(last_seen_at,?2) WHERE id=?1 AND ended_at IS NULL",params![v.id,now])?;
            }
        }
        Ok(())
    }
}

fn visit_is_excluded(tx: &Transaction<'_>, visit_id: i64) -> Result<bool, DbError> {
    Ok(tx.query_row(
        "SELECT EXISTS(
           SELECT 1 FROM visits v JOIN links l ON l.id=v.link_id
           JOIN excluded_hosts e ON l.host=e.host OR substr(l.host,-length(e.host)-1)='.'||e.host
           WHERE v.id=?1
         )",
        [visit_id],
        |row| row.get(0),
    )?)
}

fn upsert_link(
    tx: &Transaction<'_>,
    n: &crate::library::NormalizedUrl,
    title: &str,
    at: i64,
) -> Result<i64, DbError> {
    let id=tx.query_row("INSERT INTO links(url_hash,url,host,latest_title,first_seen_at,last_seen_at) VALUES (?1,?2,?3,?4,?5,?5) ON CONFLICT(url_hash,url) DO UPDATE SET last_seen_at=MAX(links.last_seen_at,excluded.last_seen_at),latest_title=CASE WHEN excluded.latest_title<>'' THEN excluded.latest_title ELSE links.latest_title END RETURNING id",params![url_hash(&n.url),n.url,n.host,title,at],|r|r.get(0))?;
    if let Err(e) = crate::links_fts::upsert(tx, id) {
        eprintln!("[links_fts] upsert failed: {e}");
    }
    Ok(id)
}
fn insert_appearance(
    tx: &Transaction<'_>,
    session: &str,
    browser: &str,
    tab: &EventTab,
    link: i64,
    at: i64,
) -> Result<i64, DbError> {
    Ok(tx.query_row("INSERT INTO page_appearances(link_id,browser,connection_session_id,tab_id,window_id,tab_index,observed_at,origin,tab_group_title,tab_group_color) VALUES (?1,?2,?3,?4,?5,?6,?7,'live_event',NULLIF(?8,''),NULLIF(?9,'')) RETURNING id",params![link,browser,session,tab.tab_id,tab.window_id,tab.index,at,tab.group_title,tab.group_color],|r|r.get(0))?)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::snapshot::{Snapshot, SnapshotTab};
    use rusqlite::TransactionBehavior;
    use tempfile::tempdir;

    fn tab(id: i64, window: i64, url: &str, host: &str, link_id: Option<i64>) -> LiveTab {
        let mut display = TabDisplay::default();
        display.index = id;
        LiveTab {
            window_id: window,
            url: url.into(),
            host: host.into(),
            title: String::new(),
            appearance_id: None,
            link_id,
            display,
        }
    }

    #[test]
    fn window_freshest_uses_active_then_smallest_tab_id_and_keeps_active_safe() {
        let mut p = ConnProjector::new();
        for id in [8, 4] {
            p.tabs.insert(
                id,
                LiveTab {
                    window_id: 1,
                    url: "https://x.test".into(),
                    host: "x.test".into(),
                    title: String::new(),
                    appearance_id: Some(id),
                    link_id: Some(id),
                    display: TabDisplay::default(),
                },
            );
            p.last_use.insert(id, 100);
        }
        assert_eq!(p.freshest_by_window().get(&1), Some(&4));
        p.active_by_window.insert(1, 8);
        assert_eq!(p.freshest_by_window().get(&1), Some(&8));
        assert_eq!(p.autoclose_candidates(1000, 60), vec![4]);
    }

    #[test]
    fn live_protection_reasons_cover_every_safety_exception() {
        let mut p = ConnProjector::new();
        p.tabs
            .insert(1, tab(1, 1, "https://active.test", "active.test", Some(1)));
        p.active_by_window.insert(1, 1);
        p.tabs
            .insert(2, tab(2, 2, "https://old.test", "old.test", Some(2)));
        p.tabs
            .insert(3, tab(3, 2, "https://fresh.test", "fresh.test", Some(3)));
        p.last_use.insert(2, 10);
        p.last_use.insert(3, 20);

        let mut pinned = tab(4, 3, "https://pin.test", "pin.test", Some(4));
        pinned.display.pinned = true;
        p.tabs.insert(4, pinned);
        let mut audible = tab(5, 4, "https://sound.test", "sound.test", Some(5));
        audible.display.audible = true;
        p.tabs.insert(5, audible);
        p.tabs.insert(6, tab(6, 5, "chrome://settings", "", None));
        p.tabs.insert(
            7,
            tab(7, 6, "https://unrecorded.test", "unrecorded.test", None),
        );
        p.tabs.insert(
            8,
            tab(8, 7, "https://private.test", "private.test", Some(8)),
        );
        p.tabs
            .insert(9, tab(9, 8, "https://allow.test", "allow.test", Some(9)));
        p.tabs.insert(
            10,
            tab(10, 9, "https://unknown.test", "unknown.test", Some(10)),
        );
        p.tabs.insert(
            11,
            tab(11, 10, "https://oldest.test", "oldest.test", Some(11)),
        );
        p.tabs.insert(
            12,
            tab(12, 10, "https://newest.test", "newest.test", Some(12)),
        );
        p.last_use.insert(11, 1);
        p.last_use.insert(12, 2);

        let state = p.live_state_json(
            "chrome",
            "session",
            true,
            false,
            0,
            &["private.test".into()],
            &["allow.test".into()],
        );
        let reasons = state["tabs"]
            .as_array()
            .unwrap()
            .iter()
            .map(|tab| {
                (
                    tab["id"].as_i64().unwrap(),
                    tab["protection"].as_str().unwrap().to_string(),
                )
            })
            .collect::<HashMap<_, _>>();
        for (id, expected) in [
            (1, "active"),
            (3, "window_freshest"),
            (4, "pinned"),
            (5, "audible"),
            (6, "non_http"),
            (7, "no_record"),
            (8, "excluded"),
            (9, "whitelisted"),
            (10, "unknown_use"),
            (11, "none"),
        ] {
            assert_eq!(reasons[&id], expected, "tab {id}");
        }
        let excluded = state["tabs"]
            .as_array()
            .unwrap()
            .iter()
            .find(|tab| tab["id"] == 8)
            .unwrap();
        assert_eq!(excluded["hasLink"], false);
    }

    #[test]
    fn excluded_open_tabs_stop_link_and_visit_updates_immediately() {
        let dir = tempdir().unwrap();
        let db = LibraryDb::open(&dir.path().join("slimmer.db")).unwrap();
        let snapshot = Snapshot {
            snapshot_id: "s".into(),
            browser: "chrome".into(),
            browser_product: "chrome_family".into(),
            tabs: vec![SnapshotTab {
                tab_id: 1,
                window_id: 1,
                url: "https://private.test/page".into(),
                title: "private".into(),
                active: true,
                ..Default::default()
            }],
        };
        db.apply_snapshot("session", &snapshot, 100).unwrap();
        let mut projector = ConnProjector::new();
        projector
            .reload_live_from_snapshot(&db, "session", &snapshot)
            .unwrap();
        projector.focused_window = Some(1);
        {
            let mut conn = db.lock_conn().unwrap();
            let tx = conn
                .transaction_with_behavior(TransactionBehavior::Immediate)
                .unwrap();
            projector.refresh_visit(&tx, "chrome", 0, 100).unwrap();
            tx.commit().unwrap();
        }
        db.set_excluded_hosts(&["private.test".into()]).unwrap();
        {
            let mut conn = db.lock_conn().unwrap();
            let tx = conn
                .transaction_with_behavior(TransactionBehavior::Immediate)
                .unwrap();
            projector.touch_tab_link(&tx, 1, 200).unwrap();
            projector.refresh_visit(&tx, "chrome", 0, 200).unwrap();
            projector.tick(&tx, 300).unwrap();
            tx.commit().unwrap();
        }
        let (link_last_seen, visit_last_seen, visit_ended): (i64, i64, Option<i64>) = db
            .with_conn(|conn| {
                let link: i64 = conn
                    .query_row("SELECT last_seen_at FROM links", [], |row| row.get(0))
                    .unwrap();
                let visit: (i64, Option<i64>) = conn
                    .query_row("SELECT last_seen_at, ended_at FROM visits", [], |row| {
                        Ok((row.get(0)?, row.get(1)?))
                    })
                    .unwrap();
                (link, visit.0, visit.1)
            })
            .unwrap();
        assert_eq!(link_last_seen, 100);
        assert_eq!(visit_last_seen, 100);
        assert_eq!(visit_ended, Some(100));
    }

    #[test]
    fn stale_upsert_after_tab_closed_does_not_resurrect_tab() {
        let dir = tempdir().unwrap();
        let db = LibraryDb::open(&dir.path().join("slimmer.db")).unwrap();
        let snapshot = Snapshot {
            snapshot_id: "s".into(),
            browser: "edge".into(),
            browser_product: "edge".into(),
            tabs: vec![SnapshotTab {
                tab_id: 10,
                window_id: 1,
                url: "https://example.com/a".into(),
                title: "A".into(),
                ..Default::default()
            }],
        };
        db.apply_snapshot("session", &snapshot, 100).unwrap();
        let mut projector = ConnProjector::new();
        projector
            .reload_live_from_snapshot(&db, "session", &snapshot)
            .unwrap();
        {
            let mut conn = db.lock_conn().unwrap();
            let tx = conn
                .transaction_with_behavior(TransactionBehavior::Immediate)
                .unwrap();
            projector
                .apply_one(
                    &tx,
                    "session",
                    "edge",
                    0,
                    &TabEvent::TabClosed {
                        seq: 1,
                        at: 101,
                        tab_id: 10,
                        window_id: 1,
                    },
                )
                .unwrap();
            // Stale onUpdated upsert for the replaced tabId arrives after tab_closed
            projector
                .apply_one(
                    &tx,
                    "session",
                    "edge",
                    0,
                    &TabEvent::TabUpsert {
                        seq: 2,
                        at: 102,
                        tab: crate::events::EventTab {
                            tab_id: 10,
                            window_id: 1,
                            index: 0,
                            url: "https://example.com/a".into(),
                            title: "A".into(),
                            favicon_url: String::new(),
                            group_title: String::new(),
                            group_color: String::new(),
                            group_id: -1,
                            pinned: false,
                            muted: false,
                            audible: false,
                            discarded: false,
                            kept: false,
                            status: "complete".into(),
                            last_access_at: 0,
                            active: false,
                        },
                    },
                )
                .unwrap();
            // Replacement tabId arrives cleanly
            projector
                .apply_one(
                    &tx,
                    "session",
                    "edge",
                    0,
                    &TabEvent::TabUpsert {
                        seq: 3,
                        at: 102,
                        tab: crate::events::EventTab {
                            tab_id: 99,
                            window_id: 1,
                            index: 0,
                            url: "https://example.com/a".into(),
                            title: "A".into(),
                            favicon_url: String::new(),
                            group_title: String::new(),
                            group_color: String::new(),
                            group_id: -1,
                            pinned: false,
                            muted: false,
                            audible: false,
                            discarded: true,
                            kept: false,
                            status: "complete".into(),
                            last_access_at: 0,
                            active: false,
                        },
                    },
                )
                .unwrap();
            tx.commit().unwrap();
        }
        assert!(!projector.tabs.contains_key(&10));
        assert!(projector.tabs.get(&99).is_some_and(|t| t.display.discarded));
    }
}
