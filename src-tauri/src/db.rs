use crate::migrate::{self, MigrateError};
use rusqlite::Connection;
use serde::Serialize;
use std::fmt;
use std::ops::{Deref, DerefMut};
use std::path::{Path, PathBuf};
use std::sync::{Mutex, MutexGuard};
use std::time::Duration;

pub const DB_FILE_NAME: &str = "slimmer.db";
pub const EMBEDDED_MIGRATIONS: &[(&str, &str)] = &[
    ("1.0.0.sql", include_str!("../migrations/1.0.0.sql")),
    ("1.1.0.sql", include_str!("../migrations/1.1.0.sql")),
];

#[derive(Debug)]
pub enum DbError {
    Io(std::io::Error),
    Sqlite(rusqlite::Error),
    Migrate(MigrateError),
    Lock,
    BrowserMismatch { existing: String, claimed: String },
    SessionNotFound { session_id: String },
    Restoring,
}

impl fmt::Display for DbError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::Io(e) => write!(f, "文件错误：{e}"),
            Self::Sqlite(e) => write!(f, "SQLite 错误：{e}"),
            Self::Migrate(e) => write!(f, "{e}"),
            Self::Lock => write!(f, "数据库连接不可用"),
            Self::BrowserMismatch { existing, claimed } => {
                write!(f, "连接浏览器来源冲突：已绑定 {existing}，收到 {claimed}")
            }
            Self::SessionNotFound { session_id } => {
                write!(f, "找不到连接采集时段：{session_id}")
            }
            Self::Restoring => write!(f, "数据库连接不可用"),
        }
    }
}

impl std::error::Error for DbError {}
impl From<std::io::Error> for DbError {
    fn from(value: std::io::Error) -> Self {
        Self::Io(value)
    }
}
impl From<rusqlite::Error> for DbError {
    fn from(value: rusqlite::Error) -> Self {
        Self::Sqlite(value)
    }
}
impl From<MigrateError> for DbError {
    fn from(value: MigrateError) -> Self {
        Self::Migrate(value)
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum DbState {
    Ok,
    Error,
}

#[derive(Debug, Clone, Serialize)]
pub struct DbStatus {
    pub path: String,
    pub schema_version: Option<String>,
    pub state: DbState,
    pub error: Option<String>,
}

pub struct LibraryDb {
    conn: Mutex<Option<Connection>>,
    path: PathBuf,
}

pub struct ConnGuard<'a>(MutexGuard<'a, Option<Connection>>);
impl Deref for ConnGuard<'_> {
    type Target = Connection;
    fn deref(&self) -> &Self::Target {
        self.0.as_ref().expect("locked connection exists")
    }
}
impl DerefMut for ConnGuard<'_> {
    fn deref_mut(&mut self) -> &mut Self::Target {
        self.0.as_mut().expect("locked connection exists")
    }
}

impl fmt::Debug for LibraryDb {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("LibraryDb")
            .field("path", &self.path)
            .finish()
    }
}

impl LibraryDb {
    pub fn open(path: &Path) -> Result<Self, DbError> {
        Self::open_with(path, EMBEDDED_MIGRATIONS)
    }

    pub fn open_with(path: &Path, files: &[(&str, &str)]) -> Result<Self, DbError> {
        if let Some(parent) = path.parent() {
            std::fs::create_dir_all(parent)?;
        }
        let mut conn = Connection::open(path)?;
        conn.busy_timeout(Duration::from_secs(5))?;
        conn.pragma_update(None, "foreign_keys", true)?;
        conn.query_row("PRAGMA journal_mode = WAL", [], |row| {
            row.get::<_, String>(0)
        })?;
        migrate::migrate(&mut conn, path, files)?;
        let db = Self {
            conn: Mutex::new(Some(conn)),
            path: path.to_path_buf(),
        };
        db.close_orphaned_sessions()?;
        Ok(db)
    }

    pub(crate) fn lock_conn(&self) -> Result<ConnGuard<'_>, DbError> {
        let guard = self.conn.lock().map_err(|_| DbError::Lock)?;
        if guard.is_none() {
            return Err(DbError::Restoring);
        }
        Ok(ConnGuard(guard))
    }

    pub fn path(&self) -> &Path {
        &self.path
    }

    pub fn with_conn<R>(&self, f: impl FnOnce(&Connection) -> R) -> Option<R> {
        self.conn.lock().ok().and_then(|g| g.as_ref().map(f))
    }

    pub fn status(&self) -> DbStatus {
        let base = |schema_version, state, error| DbStatus {
            path: self.path.display().to_string(),
            schema_version,
            state,
            error,
        };
        match self.conn.lock() {
            Err(_) => base(None, DbState::Error, Some("数据库连接不可用".into())),
            Ok(guard) => match guard.as_ref() {
                None => base(None, DbState::Error, Some("数据库连接不可用".into())),
                Some(conn) => match migrate::read_applied(conn) {
                    Ok(applied) => base(
                        applied
                            .iter()
                            .map(|m| m.version)
                            .max()
                            .map(|v| v.to_string()),
                        DbState::Ok,
                        None,
                    ),
                    Err(e) => base(None, DbState::Error, Some(e.to_string())),
                },
            },
        }
    }

    pub fn close_orphaned_sessions(&self) -> Result<(), DbError> {
        let mut conn = self.lock_conn()?;
        let tx = conn.transaction()?;
        tx.execute(
            "UPDATE recording_sessions SET ended_at = last_seen_at, end_reason = 'interrupted' WHERE end_reason IS NULL",
            [],
        )?;
        tx.execute(
            "UPDATE page_appearances SET ended_at = (
                 SELECT rs.ended_at FROM recording_sessions rs
                 WHERE rs.connection_session_id = page_appearances.connection_session_id
             ) WHERE ended_at IS NULL AND connection_session_id IN (
                 SELECT connection_session_id FROM recording_sessions WHERE end_reason = 'interrupted'
             )",
            [],
        )?;
        tx.execute(
            "UPDATE visits SET ended_at = last_seen_at, interrupted = 1 WHERE ended_at IS NULL",
            [],
        )?;
        tx.execute(
            "UPDATE browser_sources SET last_state = 'offline'
             WHERE browser IN (SELECT browser FROM recording_sessions WHERE end_reason = 'interrupted')",
            [],
        )?;
        tx.commit()?;
        Ok(())
    }

    pub fn end_all_sessions(&self, now: i64) -> Result<(), DbError> {
        let mut conn = self.lock_conn()?;
        let tx = conn.transaction()?;
        tx.execute(
            "UPDATE visits SET
               ended_at=CASE WHEN EXISTS (
                 SELECT 1 FROM links l JOIN excluded_hosts e
                 ON l.host=e.host OR substr(l.host,-length(e.host)-1)='.'||e.host
                 WHERE l.id=visits.link_id
               ) THEN last_seen_at ELSE ?1 END,
               last_seen_at=CASE WHEN EXISTS (
                 SELECT 1 FROM links l JOIN excluded_hosts e
                 ON l.host=e.host OR substr(l.host,-length(e.host)-1)='.'||e.host
                 WHERE l.id=visits.link_id
               ) THEN last_seen_at ELSE MAX(last_seen_at,?1) END
             WHERE ended_at IS NULL",
            [now],
        )?;
        tx.execute(
            "UPDATE page_appearances SET ended_at = ?1 WHERE ended_at IS NULL",
            [now],
        )?;
        tx.execute(
            "UPDATE recording_sessions SET ended_at = ?1, end_reason = 'clean', last_seen_at = MAX(last_seen_at, ?1)
             WHERE end_reason IS NULL",
            [now],
        )?;
        tx.execute("UPDATE browser_sources SET last_state = 'offline'", [])?;
        tx.commit()?;
        Ok(())
    }

    #[doc(hidden)]
    pub fn exec_for_test(&self, sql: &str) -> Result<(), DbError> {
        self.lock_conn()?.execute_batch(sql)?;
        Ok(())
    }
}

#[derive(Clone)]
pub enum DbHandle {
    Ready(std::sync::Arc<LibraryDb>),
    Failed(DbStatus),
}
impl DbHandle {
    pub fn open(path: &Path) -> Self {
        match LibraryDb::open(path) {
            Ok(db) => Self::Ready(std::sync::Arc::new(db)),
            Err(e) => Self::Failed(DbStatus {
                path: path.display().to_string(),
                schema_version: None,
                state: DbState::Error,
                error: Some(e.to_string()),
            }),
        }
    }
    pub fn db(&self) -> Option<&LibraryDb> {
        match self {
            Self::Ready(db) => Some(db),
            Self::Failed(_) => None,
        }
    }
    pub fn status(&self) -> DbStatus {
        match self {
            Self::Ready(db) => db.status(),
            Self::Failed(s) => s.clone(),
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use tempfile::tempdir;

    #[test]
    fn upgrade_preserves_existing_archive_policy_and_sleep_defaults_to_off() {
        use crate::autoclose::AutocloseSettingsPatch;
        let dir = tempdir().unwrap();
        let path = dir.path().join(DB_FILE_NAME);
        let legacy = LibraryDb::open_with(&path, &EMBEDDED_MIGRATIONS[..1]).unwrap();
        legacy.with_conn(|conn| conn.execute(
            "UPDATE autoclose_settings SET enabled=1, after_seconds=600, paused_until=999, allowed_browsers='[\"firefox\"]'",
            [],
        )).unwrap().unwrap();
        drop(legacy);
        let db = LibraryDb::open(&path).unwrap();
        assert!(std::fs::read_dir(dir.path().join("backups"))
            .unwrap()
            .any(|entry| {
                let entry = entry.unwrap();
                let name = entry.file_name();
                let name = name.to_string_lossy();
                entry.path().is_file()
                    && name.contains("-premigration-1.0.0-to-1.1.0-")
                    && name.ends_with(".db")
            }));
        let initial = db.autoclose_settings().unwrap();
        assert!(initial.enabled);
        assert!(!initial.sleep_enabled);
        assert_eq!(initial.sleep_after_seconds, 60);
        assert_eq!(initial.after_seconds, 600);
        assert_eq!(initial.paused_until, 999);
        assert_eq!(initial.allowed_browsers, vec!["firefox"]);
        let both = db
            .patch_autoclose_settings(
                AutocloseSettingsPatch {
                    sleep_enabled: Some(true),
                    sleep_after_seconds: Some(300),
                    ..Default::default()
                },
                1000,
            )
            .unwrap();
        assert!(both.enabled && both.sleep_enabled);
        drop(db);
        let db = LibraryDb::open(&path).unwrap();
        assert_eq!(db.autoclose_settings().unwrap(), both);
        let off = db
            .patch_autoclose_settings(
                AutocloseSettingsPatch {
                    enabled: Some(false),
                    sleep_enabled: Some(false),
                    ..Default::default()
                },
                1001,
            )
            .unwrap();
        assert!(!off.enabled && !off.sleep_enabled);
        assert_eq!((off.after_seconds, off.sleep_after_seconds), (600, 300));
    }

    #[test]
    fn version_1_schema_is_minimal_and_defaults_to_closed() {
        let dir = tempdir().unwrap();
        let path = dir.path().join(DB_FILE_NAME);
        let db = LibraryDb::open(&path).unwrap();

        db.with_conn(|conn| {
            let journal: String = conn
                .query_row("PRAGMA journal_mode", [], |row| row.get(0))
                .unwrap();
            assert_eq!(journal.to_ascii_lowercase(), "wal");

            let mut stmt = conn
                .prepare("SELECT name FROM sqlite_master WHERE type='table'")
                .unwrap();
            let tables = stmt
                .query_map([], |row| row.get::<_, String>(0))
                .unwrap()
                .collect::<Result<Vec<_>, _>>()
                .unwrap();
            for required in [
                "browser_sources",
                "recording_sessions",
                "links",
                "page_appearances",
                "visits",
                "excluded_hosts",
                "autoclose_settings",
                "autoclose_whitelist",
                "autoclose_log",
                "schema_migrations",
                "links_fts",
            ] {
                assert!(
                    tables.iter().any(|name| name == required),
                    "missing {required}"
                );
            }
            for removed in [
                "capture_batches",
                "capture_items",
                "trash",
                "backup_settings",
                "favicons",
                "capture_policy",
                "retention_policy",
            ] {
                assert!(
                    !tables.iter().any(|name| name == removed),
                    "unexpected {removed}"
                );
            }

            let sources: i64 = conn
                .query_row("SELECT COUNT(*) FROM browser_sources", [], |row| row.get(0))
                .unwrap();
            assert_eq!(sources, 3);
            let (enabled, allowed): (i64, String) = conn
                .query_row(
                    "SELECT enabled, allowed_browsers FROM autoclose_settings WHERE id=1",
                    [],
                    |row| Ok((row.get(0)?, row.get(1)?)),
                )
                .unwrap();
            assert_eq!((enabled, allowed.as_str()), (0, "[]"));
            let version: String = conn
                .query_row(
                    "SELECT version FROM schema_migrations ORDER BY rowid DESC LIMIT 1",
                    [],
                    |row| row.get(0),
                )
                .unwrap();
            assert_eq!(version, "1.1.0");
            let schema_sql: String = conn
                .query_row(
                    "SELECT group_concat(sql, ' ') FROM sqlite_master WHERE sql IS NOT NULL",
                    [],
                    |row| row.get(0),
                )
                .unwrap();
            assert!(!schema_sql.to_ascii_lowercase().contains("deleted_at"));
        })
        .unwrap();
    }
}
