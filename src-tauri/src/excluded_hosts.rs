use crate::db::{DbError, LibraryDb};
use rusqlite::Connection;
use std::collections::HashSet;

pub fn normalize_hosts(hosts: &[String]) -> Vec<String> {
    let mut seen = HashSet::new();
    hosts
        .iter()
        .filter_map(|raw| {
            let host = raw.trim().trim_end_matches('.').to_ascii_lowercase();
            if host.is_empty()
                || host.contains('/')
                || host.contains(':')
                || host.chars().any(char::is_whitespace)
            {
                None
            } else if seen.insert(host.clone()) {
                Some(host)
            } else {
                None
            }
        })
        .collect()
}

pub fn host_matches(host: &str, entry: &str) -> bool {
    let host = host.trim().trim_end_matches('.').to_ascii_lowercase();
    let entry = entry.trim().trim_end_matches('.').to_ascii_lowercase();
    !host.is_empty() && !entry.is_empty() && (host == entry || host.ends_with(&format!(".{entry}")))
}

pub fn all(conn: &Connection) -> Result<Vec<String>, DbError> {
    let mut stmt = conn.prepare("SELECT host FROM excluded_hosts ORDER BY host")?;
    let hosts = stmt
        .query_map([], |r| r.get(0))?
        .collect::<Result<_, _>>()?;
    Ok(hosts)
}

pub fn is_excluded(conn: &Connection, host: &str) -> Result<bool, DbError> {
    let host = host.trim().trim_end_matches('.').to_ascii_lowercase();
    Ok(conn.query_row(
        "SELECT EXISTS(
           SELECT 1 FROM excluded_hosts e
           WHERE ?1 = e.host OR substr(?1, -length(e.host) - 1) = '.' || e.host
         )",
        [host],
        |r| r.get(0),
    )?)
}

pub fn replace(conn: &Connection, hosts: &[String]) -> Result<Vec<String>, DbError> {
    let normalized = normalize_hosts(hosts);
    let tx = conn.unchecked_transaction()?;
    tx.execute("DELETE FROM excluded_hosts", [])?;
    for host in &normalized {
        tx.execute("INSERT INTO excluded_hosts(host) VALUES (?1)", [host])?;
    }
    tx.commit()?;
    Ok(normalized)
}

impl LibraryDb {
    pub fn excluded_hosts(&self) -> Result<Vec<String>, DbError> {
        let conn = self.lock_conn()?;
        all(&conn)
    }
    pub fn set_excluded_hosts(&self, hosts: &[String]) -> Result<Vec<String>, DbError> {
        let conn = self.lock_conn()?;
        replace(&conn, hosts)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn normalizes_and_deduplicates_hosts() {
        assert_eq!(
            normalize_hosts(&[" Example.COM ".into(), "example.com".into(), "".into()]),
            vec!["example.com"]
        );
        assert!(normalize_hosts(&["https://example.com".into()]).is_empty());
    }

    #[test]
    fn exclusion_matches_exact_host_and_subdomains_only() {
        assert!(host_matches("a.example.com", "example.com"));
        assert!(host_matches("example.com", "example.com"));
        assert!(!host_matches("notexample.com", "example.com"));
    }
}
