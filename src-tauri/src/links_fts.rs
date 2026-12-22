use rusqlite::{params, Connection};

pub fn upsert(conn: &Connection, link_id: i64) -> Result<(), rusqlite::Error> {
    conn.execute("DELETE FROM links_fts WHERE link_id = ?1", [link_id])?;
    conn.execute(
        "INSERT INTO links_fts(link_id, title, url, host)
         SELECT id, latest_title, url, host FROM links WHERE id = ?1",
        [link_id],
    )?;
    Ok(())
}

pub fn rebuild(conn: &Connection) -> Result<(), rusqlite::Error> {
    conn.execute("DELETE FROM links_fts", [])?;
    conn.execute(
        "INSERT INTO links_fts(link_id, title, url, host)
         SELECT id, latest_title, url, host FROM links",
        [],
    )?;
    Ok(())
}

/// FTS5 treats the input as query syntax. Wrap it as a quoted phrase and escape quote
/// characters so user text can never add operators or malformed grammar.
pub fn literal_phrase(query: &str) -> String {
    format!("\"{}\"", query.replace('"', "\"\""))
}

pub fn contains_literal(
    conn: &Connection,
    link_id: i64,
    query: &str,
) -> Result<bool, rusqlite::Error> {
    let phrase = literal_phrase(query);
    conn.query_row(
        "SELECT EXISTS(SELECT 1 FROM links_fts WHERE link_id = ?1 AND links_fts MATCH ?2)",
        params![link_id, phrase],
        |r| r.get(0),
    )
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn quotes_user_text_as_fts_phrase() {
        assert_eq!(literal_phrase("one OR two"), "\"one OR two\"");
        assert_eq!(literal_phrase("a\"b"), "\"a\"\"b\"");
    }
}
