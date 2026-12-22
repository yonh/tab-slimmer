/**
 * migrate.rs — 内置版本 SQL 的自研迁移器（ADR-0003）
 *
 * 迁移文件随应用内置，以引入结构变化的应用语义版本命名（纯数字 major.minor.patch.sql）。
 * 打开数据库时：校验已执行记录 → 迁移前最小保护备份（VACUUM INTO + quick_check）
 * → 单个事务执行全部待执行迁移并记录 version/checksum/applied_at。
 * 不提供向下迁移；已发布 SQL 被篡改（checksum 不一致）或版本倒退一律拒绝。
 */
use rusqlite::{params, Connection, TransactionBehavior};
use sha2::{Digest, Sha256};
use std::fmt;
use std::fs;
use std::path::{Path, PathBuf};
use std::time::{SystemTime, UNIX_EPOCH};

/// 迁移/校验阶段的全部失败原因；Display 输出面向设置页/恢复页的中文诊断。
#[derive(Debug)]
pub enum MigrateError {
    /// 迁移文件名不是纯数字语义版本 + .sql
    InvalidMigrationFileName(String),
    /// 内置列表中同一版本出现两次
    DuplicateMigration(String),
    /// 数据库记录的已执行版本无法解析（损坏或手改）
    BadAppliedVersion(String),
    /// 数据库已执行的版本不在内置列表中（应用倒退或历史文件被删）
    UnknownAppliedVersion(String),
    /// 已执行版本的 SQL 内容与内置文件不一致
    ChecksumMismatch(String),
    /// 存在低于当前版本但从未执行的内置迁移（历史断裂）
    MigrationGap {
        missing: String,
        current: String,
    },
    /// 保护备份创建或校验失败
    Backup(String),
    Sqlite(rusqlite::Error),
    Io(std::io::Error),
}

impl fmt::Display for MigrateError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::InvalidMigrationFileName(n) => write!(f, "非法迁移文件名：{n}"),
            Self::DuplicateMigration(v) => write!(f, "迁移版本重复：{v}"),
            Self::BadAppliedVersion(v) => write!(f, "数据库记录了无法解析的版本：{v}"),
            Self::UnknownAppliedVersion(v) => {
                write!(f, "数据库已应用未知版本 {v}（应用可能倒退或迁移文件缺失）")
            }
            Self::ChecksumMismatch(v) => {
                write!(
                    f,
                    "已发布迁移 {v} 的内容被修改（checksum 不一致），拒绝写入"
                )
            }
            Self::MigrationGap { missing, current } => {
                write!(
                    f,
                    "迁移历史断裂：{missing} 低于当前版本 {current} 但从未执行"
                )
            }
            Self::Backup(msg) => write!(f, "迁移前保护备份失败：{msg}"),
            Self::Sqlite(e) => write!(f, "SQLite 错误：{e}"),
            Self::Io(e) => write!(f, "文件错误：{e}"),
        }
    }
}

impl std::error::Error for MigrateError {}

impl From<rusqlite::Error> for MigrateError {
    fn from(e: rusqlite::Error) -> Self {
        Self::Sqlite(e)
    }
}

impl From<std::io::Error> for MigrateError {
    fn from(e: std::io::Error) -> Self {
        Self::Io(e)
    }
}

/// 纯数字语义版本；Ord 按数值比较（0.10.0 > 0.9.9），不按字符串。
#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord)]
pub struct SchemaVersion {
    pub major: u64,
    pub minor: u64,
    pub patch: u64,
}

impl fmt::Display for SchemaVersion {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        write!(f, "{}.{}.{}", self.major, self.minor, self.patch)
    }
}

/// 解析 "major.minor.patch"：只允许纯数字三段，拒绝前导零/预发布/构建元数据。
pub fn parse_schema_version(text: &str) -> Option<SchemaVersion> {
    let mut parts = text.split('.');
    let (a, b, c) = (parts.next()?, parts.next()?, parts.next()?);
    if parts.next().is_some() {
        return None;
    }
    let num = |s: &str| -> Option<u64> {
        if s.is_empty()
            || !s.bytes().all(|b| b.is_ascii_digit())
            || (s.len() > 1 && s.starts_with('0'))
        {
            return None;
        }
        s.parse().ok()
    };
    Some(SchemaVersion {
        major: num(a)?,
        minor: num(b)?,
        patch: num(c)?,
    })
}

/// 解析迁移文件名 "0.2.0.sql" → 0.2.0；任何不符形式都拒绝。
pub fn migration_file_version(file_name: &str) -> Result<SchemaVersion, MigrateError> {
    let stem = file_name
        .strip_suffix(".sql")
        .ok_or_else(|| MigrateError::InvalidMigrationFileName(file_name.into()))?;
    parse_schema_version(stem)
        .ok_or_else(|| MigrateError::InvalidMigrationFileName(file_name.into()))
}

/// 一条内置迁移：版本 + SQL 全文 + 内容 checksum（SHA-256 hex）。
pub struct Migration {
    pub version: SchemaVersion,
    pub checksum: String,
    pub sql: String,
}

/// 解析并校验内置迁移列表：文件名 → 版本，拒绝重复，按数值语义版本升序。
pub fn load_migrations(files: &[(&str, &str)]) -> Result<Vec<Migration>, MigrateError> {
    let mut out: Vec<Migration> = Vec::with_capacity(files.len());
    for (name, sql) in files {
        let version = migration_file_version(name)?;
        if out.iter().any(|m| m.version == version) {
            return Err(MigrateError::DuplicateMigration(version.to_string()));
        }
        out.push(Migration {
            version,
            checksum: sha256_hex(sql.as_bytes()),
            sql: (*sql).to_string(),
        });
    }
    out.sort_by_key(|m| m.version);
    Ok(out)
}

/// schema_migrations 里的一行已执行记录。
pub struct AppliedMigration {
    pub version: SchemaVersion,
    pub checksum: String,
    #[allow(dead_code)]
    pub applied_at: i64,
}

/// 读取已执行迁移；schema_migrations 不存在（全新库）时为空。
pub fn read_applied(conn: &Connection) -> Result<Vec<AppliedMigration>, MigrateError> {
    let exists: bool = conn.query_row(
        "SELECT COUNT(*) > 0 FROM sqlite_master WHERE type = 'table' AND name = 'schema_migrations'",
        [],
        |r| r.get(0),
    )?;
    if !exists {
        return Ok(vec![]);
    }
    let mut stmt =
        conn.prepare("SELECT version, checksum, applied_at FROM schema_migrations ORDER BY rowid")?;
    let rows = stmt.query_map([], |r| {
        Ok((
            r.get::<_, String>(0)?,
            r.get::<_, String>(1)?,
            r.get::<_, i64>(2)?,
        ))
    })?;
    let mut out = Vec::new();
    for row in rows {
        let (version, checksum, applied_at) = row?;
        let version =
            parse_schema_version(&version).ok_or(MigrateError::BadAppliedVersion(version))?;
        out.push(AppliedMigration {
            version,
            checksum,
            applied_at,
        });
    }
    Ok(out)
}

/// 校验历史 + 保护备份 + 单事务执行全部待执行迁移。
pub fn migrate(
    conn: &mut Connection,
    db_path: &Path,
    files: &[(&str, &str)],
) -> Result<(), MigrateError> {
    let migrations = load_migrations(files)?;
    let applied = read_applied(conn)?;

    // 已执行版本必须能逐一在内置列表中对上号且 checksum 一致
    for a in &applied {
        match migrations.iter().find(|m| m.version == a.version) {
            None => return Err(MigrateError::UnknownAppliedVersion(a.version.to_string())),
            Some(m) if m.checksum != a.checksum => {
                return Err(MigrateError::ChecksumMismatch(a.version.to_string()));
            }
            _ => {}
        }
    }

    // 低于当前版本的内置迁移必须全部已执行，否则历史断裂
    let current = applied.iter().map(|a| a.version).max();
    if let Some(cur) = current {
        if let Some(m) = migrations
            .iter()
            .find(|m| m.version <= cur && !applied.iter().any(|a| a.version == m.version))
        {
            return Err(MigrateError::MigrationGap {
                missing: m.version.to_string(),
                current: cur.to_string(),
            });
        }
    }

    let pending: Vec<&Migration> = migrations
        .iter()
        .filter(|m| current.map_or(true, |c| m.version > c))
        .collect();
    if pending.is_empty() {
        return Ok(());
    }

    // 迁移前最小保护备份：库里已有用户表才值得备份，全新库跳过
    if has_user_tables(conn)? {
        create_premigration_backup(conn, db_path, current, pending.last().unwrap().version)?;
    }

    // 全部待执行迁移在单个事务中完成；任一步失败整体回滚，版本不前进
    let tx = conn.transaction_with_behavior(TransactionBehavior::Immediate)?;
    tx.execute_batch(
        "CREATE TABLE IF NOT EXISTS schema_migrations (
            version    TEXT PRIMARY KEY,
            checksum   TEXT NOT NULL,
            applied_at INTEGER NOT NULL
        )",
    )?;
    for m in &pending {
        tx.execute_batch(&m.sql)?;
        tx.execute(
            "INSERT INTO schema_migrations (version, checksum, applied_at) VALUES (?1, ?2, ?3)",
            params![m.version.to_string(), m.checksum, unix_now()],
        )?;
    }
    tx.commit()?;
    Ok(())
}

fn has_user_tables(conn: &Connection) -> Result<bool, rusqlite::Error> {
    conn.query_row(
        "SELECT COUNT(*) > 0 FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'",
        [],
        |r| r.get(0),
    )
}

/// VACUUM INTO 生成迁移前最小保护备份（不直接复制 WAL 主文件），quick_check 通过才保留；
/// 校验失败的文件改名 .corrupt 标记损坏并拒绝迁移。
fn create_premigration_backup(
    conn: &Connection,
    db_path: &Path,
    from: Option<SchemaVersion>,
    to: SchemaVersion,
) -> Result<PathBuf, MigrateError> {
    let dir = db_path.parent().unwrap_or(Path::new(".")).join("backups");
    fs::create_dir_all(&dir)?;
    let from_label = from.map(|v| v.to_string()).unwrap_or_else(|| "none".into());
    let stem = db_path
        .file_stem()
        .and_then(|s| s.to_str())
        .unwrap_or("library");
    let path = dir.join(format!(
        "{stem}-premigration-{from_label}-to-{to}-{}.db",
        unix_nanos()
    ));
    conn.execute("VACUUM INTO ?1", params![path.display().to_string()])?;
    match quick_check_ok(&path) {
        Ok(true) => Ok(path),
        _ => {
            let corrupt = path.with_extension("corrupt");
            let _ = fs::rename(&path, &corrupt);
            Err(MigrateError::Backup(format!(
                "备份校验失败：{}",
                corrupt.display()
            )))
        }
    }
}

fn quick_check_ok(path: &Path) -> Result<bool, rusqlite::Error> {
    let conn = Connection::open(path)?;
    let mut stmt = conn.prepare("PRAGMA quick_check")?;
    let mut rows = stmt.query([])?;
    while let Some(row) = rows.next()? {
        if row.get::<_, String>(0)? != "ok" {
            return Ok(false);
        }
    }
    Ok(true)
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

fn sha256_hex(bytes: &[u8]) -> String {
    let digest = Sha256::digest(bytes);
    let mut s = String::with_capacity(digest.len() * 2);
    for b in digest {
        s.push_str(&format!("{b:02x}"));
    }
    s
}
