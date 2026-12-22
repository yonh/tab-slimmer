PRAGMA foreign_keys = ON;

CREATE TABLE IF NOT EXISTS schema_migrations (
    version TEXT PRIMARY KEY,
    checksum TEXT NOT NULL,
    applied_at INTEGER NOT NULL
);

CREATE TABLE browser_sources (
    browser TEXT PRIMARY KEY CHECK (browser IN ('chrome', 'edge', 'firefox')),
    display_name TEXT NOT NULL,
    last_connected_at INTEGER,
    last_state TEXT NOT NULL DEFAULT 'offline'
);

INSERT INTO browser_sources (browser, display_name, last_state) VALUES
    ('chrome', 'Chrome', 'offline'),
    ('edge', 'Edge', 'offline'),
    ('firefox', 'Firefox', 'offline');

CREATE TABLE recording_sessions (
    id INTEGER PRIMARY KEY,
    browser TEXT NOT NULL REFERENCES browser_sources(browser),
    connection_session_id TEXT NOT NULL UNIQUE,
    started_at INTEGER NOT NULL,
    last_seen_at INTEGER NOT NULL,
    ended_at INTEGER,
    end_reason TEXT CHECK (end_reason IN ('clean', 'interrupted'))
);

CREATE TABLE links (
    id INTEGER PRIMARY KEY,
    url_hash TEXT NOT NULL,
    url TEXT NOT NULL,
    host TEXT NOT NULL,
    latest_title TEXT NOT NULL DEFAULT '',
    first_seen_at INTEGER NOT NULL,
    last_seen_at INTEGER NOT NULL,
    UNIQUE (url_hash, url)
);
CREATE INDEX idx_links_host ON links(host);
CREATE INDEX idx_links_last_seen ON links(last_seen_at DESC);

CREATE TABLE page_appearances (
    id INTEGER PRIMARY KEY,
    link_id INTEGER NOT NULL REFERENCES links(id) ON DELETE CASCADE,
    browser TEXT NOT NULL REFERENCES browser_sources(browser),
    connection_session_id TEXT NOT NULL REFERENCES recording_sessions(connection_session_id),
    tab_id INTEGER NOT NULL,
    window_id INTEGER NOT NULL,
    tab_index INTEGER NOT NULL,
    observed_at INTEGER NOT NULL,
    ended_at INTEGER,
    origin TEXT NOT NULL CHECK (origin IN ('live_event', 'reconnect_snapshot')),
    tab_group_title TEXT,
    tab_group_color TEXT
);
CREATE INDEX idx_page_appearances_link_observed ON page_appearances(link_id, observed_at);
CREATE INDEX idx_page_appearances_session_open ON page_appearances(connection_session_id, ended_at);

CREATE TABLE visits (
    id INTEGER PRIMARY KEY,
    link_id INTEGER NOT NULL REFERENCES links(id) ON DELETE CASCADE,
    page_appearance_id INTEGER NOT NULL REFERENCES page_appearances(id) ON DELETE CASCADE,
    browser TEXT NOT NULL REFERENCES browser_sources(browser),
    started_at INTEGER NOT NULL,
    ended_at INTEGER,
    last_seen_at INTEGER NOT NULL,
    tz_offset_min INTEGER NOT NULL DEFAULT 0,
    url_snapshot TEXT NOT NULL,
    title_snapshot TEXT NOT NULL DEFAULT '',
    interrupted INTEGER NOT NULL DEFAULT 0 CHECK (interrupted IN (0, 1))
);
CREATE INDEX idx_visits_link_started ON visits(link_id, started_at);
CREATE INDEX idx_visits_started ON visits(started_at);
CREATE INDEX idx_visits_ended ON visits(ended_at);

CREATE TABLE excluded_hosts (
    host TEXT PRIMARY KEY
);

CREATE TABLE autoclose_settings (
    id INTEGER PRIMARY KEY CHECK (id = 1),
    enabled INTEGER NOT NULL DEFAULT 0 CHECK (enabled IN (0, 1)),
    after_seconds INTEGER NOT NULL DEFAULT 300 CHECK (after_seconds >= 60 AND after_seconds <= 3600),
    paused_until INTEGER NOT NULL DEFAULT 0,
    allowed_browsers TEXT NOT NULL DEFAULT '[]',
    updated_at INTEGER NOT NULL DEFAULT 0
);
INSERT INTO autoclose_settings (id, enabled, after_seconds, paused_until, allowed_browsers, updated_at)
VALUES (1, 0, 300, 0, '[]', 0);

CREATE TABLE autoclose_whitelist (
    host TEXT PRIMARY KEY,
    created_at INTEGER NOT NULL
);

CREATE TABLE autoclose_log (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    link_id INTEGER NOT NULL REFERENCES links(id) ON DELETE CASCADE,
    url TEXT NOT NULL,
    title TEXT NOT NULL DEFAULT '',
    host TEXT NOT NULL,
    browser TEXT NOT NULL,
    closed_at INTEGER NOT NULL
);
CREATE INDEX idx_autoclose_log_closed ON autoclose_log(closed_at DESC);

CREATE VIRTUAL TABLE links_fts USING fts5(link_id UNINDEXED, title, url, host);
