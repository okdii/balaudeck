//! Multi-engine dispatch for the SQL engines that are NOT MySQL/MariaDB
//! (PostgreSQL, SQL Server, SQLite). MySQL stays in `db.rs` on `mysql_async`;
//! each relevant command there checks `params.engine` and delegates here.
//!
//! Scope for these engines: connect, list databases, browse schema objects, run
//! SQL queries, introspect primary + foreign keys, and inline row-editing
//! (`exec_batch`). Each is implemented natively per dialect below.

use crate::db::{
    DbConnectParams, DbUser, DumpProgress, ExecStatement, ForeignKeyRef, ImportProgress,
    ImportResult, InsertBudget, JobCtl, QueryResult, SchemaObjects, TableSchema, TableSel,
    UserDetail,
};
use std::collections::HashMap;
use crate::sql_import::SqlStatementReader;
use std::fs::File;
use std::io::BufReader;
use std::sync::Arc;
use tauri::ipc::Channel;

/// Concrete statement stream handed to the per-engine importers (always a file).
pub(crate) type ImportReader = SqlStatementReader<BufReader<File>>;

pub mod pg;
pub mod sqlite;
pub mod mssql;

/// Engines handled by this module (everything except mysql/mariadb).
pub fn handles(engine: &str) -> bool {
    matches!(engine, "postgres" | "mssql" | "sqlite")
}

pub async fn query(
    p: &DbConnectParams,
    sql: &str,
    max_rows: Option<usize>,
) -> Result<QueryResult, String> {
    match p.engine.as_str() {
        "postgres" => pg::query(p, sql, max_rows).await,
        "sqlite" => sqlite::query(p, sql, max_rows).await,
        "mssql" => mssql::query(p, sql, max_rows).await,
        e => Err(format!("unsupported database engine: {e}")),
    }
}

/// `query`, stoppable through `ctl`: on cancel the engine's native cancel runs
/// (Postgres CancelToken, SQL Server KILL <spid>, SQLite interrupt) and the
/// result is `None`. Without a job it is plain `query`.
pub async fn query_ctl(
    p: &DbConnectParams,
    sql: &str,
    max_rows: Option<usize>,
    ctl: Option<&JobCtl>,
) -> Result<Option<QueryResult>, String> {
    let Some(ctl) = ctl else {
        return query(p, sql, max_rows).await.map(Some);
    };
    match p.engine.as_str() {
        "postgres" => pg::query_ctl(p, sql, max_rows, ctl).await,
        "sqlite" => sqlite::query_ctl(p, sql, max_rows, ctl).await,
        "mssql" => mssql::query_ctl(p, sql, max_rows, ctl).await,
        e => Err(format!("unsupported database engine: {e}")),
    }
}

pub async fn list_databases(p: &DbConnectParams) -> Result<Vec<String>, String> {
    match p.engine.as_str() {
        "postgres" => pg::list_databases(p).await,
        "sqlite" => sqlite::list_databases(p).await,
        "mssql" => mssql::list_databases(p).await,
        e => Err(format!("unsupported database engine: {e}")),
    }
}

pub async fn schema_objects(
    p: &DbConnectParams,
    database: &str,
) -> Result<SchemaObjects, String> {
    match p.engine.as_str() {
        "postgres" => pg::schema_objects(p, database).await,
        "sqlite" => sqlite::schema_objects(p, database).await,
        "mssql" => mssql::schema_objects(p, database).await,
        e => Err(format!("unsupported database engine: {e}")),
    }
}

pub async fn primary_key(
    p: &DbConnectParams,
    database: &str,
    table: &str,
) -> Result<Vec<String>, String> {
    match p.engine.as_str() {
        "postgres" => pg::primary_key(p, database, table).await,
        "sqlite" => sqlite::primary_key(p, table).await,
        "mssql" => mssql::primary_key(p, database, table).await,
        e => Err(format!("unsupported database engine: {e}")),
    }
}

pub async fn foreign_keys(
    p: &DbConnectParams,
    database: &str,
    table: &str,
) -> Result<Vec<ForeignKeyRef>, String> {
    match p.engine.as_str() {
        "postgres" => pg::foreign_keys(p, database, table).await,
        "sqlite" => sqlite::foreign_keys(p, table).await,
        "mssql" => mssql::foreign_keys(p, database, table).await,
        e => Err(format!("unsupported database engine: {e}")),
    }
}

pub async fn exec_batch(
    p: &DbConnectParams,
    statements: &[ExecStatement],
    require_single: bool,
) -> Result<Vec<u64>, String> {
    match p.engine.as_str() {
        "postgres" => pg::exec_batch(p, statements, require_single).await,
        "sqlite" => sqlite::exec_batch(p, statements, require_single).await,
        "mssql" => mssql::exec_batch(p, statements, require_single).await,
        e => Err(format!("unsupported database engine: {e}")),
    }
}

pub async fn table_schema(
    p: &DbConnectParams,
    database: &str,
    table: &str,
) -> Result<TableSchema, String> {
    match p.engine.as_str() {
        "postgres" => pg::table_schema(p, database, table).await,
        "sqlite" => sqlite::table_schema(p, table).await,
        "mssql" => mssql::table_schema(p, database, table).await,
        e => Err(format!("unsupported database engine: {e}")),
    }
}

pub async fn list_users(p: &DbConnectParams) -> Result<Vec<DbUser>, String> {
    match p.engine.as_str() {
        "postgres" => pg::list_users(p).await,
        "sqlite" => sqlite::list_users(p).await,
        "mssql" => mssql::list_users(p).await,
        e => Err(format!("unsupported database engine: {e}")),
    }
}

pub async fn user_detail(
    p: &DbConnectParams,
    user: &str,
    host: &str,
) -> Result<UserDetail, String> {
    match p.engine.as_str() {
        "postgres" => pg::user_detail(p, user, host).await,
        "sqlite" => sqlite::user_detail(p, user, host).await,
        "mssql" => mssql::user_detail(p, user, host).await,
        e => Err(format!("unsupported database engine: {e}")),
    }
}

pub async fn exec_user_sql(p: &DbConnectParams, statements: &[String]) -> Result<(), String> {
    match p.engine.as_str() {
        "postgres" => pg::exec_user_sql(p, statements).await,
        "sqlite" => sqlite::exec_user_sql(p, statements).await,
        "mssql" => mssql::exec_user_sql(p, statements).await,
        e => Err(format!("unsupported database engine: {e}")),
    }
}

/// Run raw DDL statements in one transaction against the browsed database. Used
/// by the visual table designer (CREATE/ALTER/DROP + SQLite table-rebuild).
pub async fn exec_ddl(
    p: &DbConnectParams,
    database: &str,
    statements: &[String],
) -> Result<(), String> {
    match p.engine.as_str() {
        "postgres" => pg::exec_ddl(p, database, statements).await,
        "sqlite" => sqlite::exec_ddl(p, statements).await,
        "mssql" => mssql::exec_ddl(p, database, statements).await,
        e => Err(format!("unsupported database engine: {e}")),
    }
}

/// Stream a `.sql` dump into the browsed database on ONE held connection,
/// pulling statements from `reader` so memory stays bounded regardless of file
/// size. `autocommit_off && !continue_on_error` runs the whole file in one
/// transaction (all-or-nothing); otherwise each statement runs in autocommit so
/// `continue_on_error` can skip a failure and keep going. Emits byte-based
/// `ImportProgress` and honours `ctl` pause/cancel.
#[allow(clippy::too_many_arguments)]
pub async fn import_stream(
    p: &DbConnectParams,
    database: &str,
    reader: ImportReader,
    ctl: &Arc<JobCtl>,
    continue_on_error: bool,
    autocommit_off: bool,
    on_progress: &Channel<ImportProgress>,
    total_bytes: u64,
) -> Result<ImportResult, String> {
    match p.engine.as_str() {
        "postgres" => {
            pg::import_stream(p, database, reader, ctl, continue_on_error, autocommit_off, on_progress, total_bytes).await
        }
        "sqlite" => {
            sqlite::import_stream(p, reader, ctl, continue_on_error, autocommit_off, on_progress, total_bytes).await
        }
        "mssql" => {
            mssql::import_stream(p, database, reader, ctl, continue_on_error, autocommit_off, on_progress, total_bytes).await
        }
        e => Err(format!("unsupported database engine: {e}")),
    }
}

/// Fused streaming Data Transfer (pg/mssql/sqlite, same-engine): read rows from
/// `source` and write them straight to `target` — no temp dump file, bounded
/// memory. Mirrors `db::mysql_transfer_streaming` for the non-MySQL engines.
#[allow(clippy::too_many_arguments)]
pub async fn transfer_streaming(
    source: &DbConnectParams,
    source_db: &str,
    target: &DbConnectParams,
    target_db: &str,
    selection: &[TableSel],
    budget: InsertBudget,
    continue_on_error: bool,
    ctl: &Arc<JobCtl>,
    on_dump: &Channel<DumpProgress>,
    on_import: &Channel<ImportProgress>,
) -> Result<ImportResult, String> {
    match source.engine.as_str() {
        "postgres" => {
            pg::transfer_streaming(source, source_db, target, target_db, selection, budget, continue_on_error, ctl, on_dump, on_import).await
        }
        "sqlite" => {
            sqlite::transfer_streaming(source, target, selection, budget, continue_on_error, ctl, on_dump, on_import).await
        }
        "mssql" => {
            mssql::transfer_streaming(source, source_db, target, target_db, selection, budget, continue_on_error, ctl, on_dump, on_import).await
        }
        e => Err(format!("unsupported database engine: {e}")),
    }
}

/// Shared plan for a transfer: the base TABLES of `source_db` that appear in the
/// selection, in catalogue order, each with its (want_structure, want_data)
/// flags. Views are skipped (their data isn't transferable and the native dump
/// doesn't reconstruct their DDL).
pub(crate) async fn transfer_plan(
    source: &DbConnectParams,
    source_db: &str,
    selection: &[TableSel],
) -> Result<Vec<(String, bool, bool)>, String> {
    let want: HashMap<&str, (bool, bool)> = selection
        .iter()
        .map(|s| (s.table.as_str(), (s.structure, s.data)))
        .collect();
    let objs = schema_objects(source, source_db).await?;
    Ok(objs
        .tables
        .into_iter()
        .filter_map(|t| want.get(t.as_str()).map(|&(s, d)| (t, s, d)))
        .collect())
}

// ---- Editable-query detection (source table of a hand-written SELECT) --------
//
// MySQL learns a result's base table from driver column metadata (org_table +
// name==org_name per column). pg/mssql/sqlite expose no such per-column origin
// over the text/simple protocols, so we detect the base table by PARSING the
// SQL — but only for the unambiguous single-table shape, biased hard toward
// "not editable". A false negative just means a hand-typed query isn't editable;
// a false positive would arm a pk-based UPDATE against the wrong rows, so every
// uncertainty returns None.

#[derive(Debug, Clone, PartialEq)]
enum Tok {
    /// Unquoted identifier or keyword (original case preserved).
    Word(String),
    /// Quoted identifier: "x" / [x] / `x` (inner text).
    Quoted(String),
    Star,
    Dot,
    Comma,
    Open,
    Close,
    /// A string/number literal — content irrelevant, never a plain column.
    Literal,
    /// Any other punctuation/operator (`+`, `=`, `;`, ...).
    Other(char),
}

/// Tokenise SQL into `(token, paren_depth)` pairs, skipping comments. Depth is
/// the parenthesis nesting the token sits at (0 = top level).
fn tokenize(sql: &str) -> Vec<(Tok, usize)> {
    let b = sql.as_bytes();
    let n = b.len();
    let mut i = 0;
    let mut depth: usize = 0;
    let mut out: Vec<(Tok, usize)> = Vec::new();
    while i < n {
        let c = b[i] as char;
        if c.is_ascii_whitespace() {
            i += 1;
        } else if c == '-' && i + 1 < n && b[i + 1] == b'-' {
            while i < n && b[i] != b'\n' {
                i += 1;
            }
        } else if c == '/' && i + 1 < n && b[i + 1] == b'*' {
            i += 2;
            while i + 1 < n && !(b[i] == b'*' && b[i + 1] == b'/') {
                i += 1;
            }
            i += 2;
        } else if c == '\'' {
            i += 1;
            while i < n {
                if b[i] == b'\'' {
                    if i + 1 < n && b[i + 1] == b'\'' {
                        i += 2; // escaped ''
                    } else {
                        i += 1;
                        break;
                    }
                } else {
                    i += 1;
                }
            }
            out.push((Tok::Literal, depth));
        } else if c == '"' || c == '`' {
            let q = b[i];
            i += 1;
            let start = i;
            let mut inner = String::new();
            while i < n {
                if b[i] == q {
                    if i + 1 < n && b[i + 1] == q {
                        inner.push(q as char);
                        i += 2; // escaped quote
                    } else {
                        i += 1;
                        break;
                    }
                } else {
                    inner.push(b[i] as char);
                    i += 1;
                }
            }
            let _ = start;
            out.push((Tok::Quoted(inner), depth));
        } else if c == '[' {
            // MSSQL bracket-quoted identifier.
            i += 1;
            let mut inner = String::new();
            while i < n && b[i] != b']' {
                inner.push(b[i] as char);
                i += 1;
            }
            i += 1; // closing ]
            out.push((Tok::Quoted(inner), depth));
        } else if c.is_ascii_alphabetic() || c == '_' {
            let start = i;
            while i < n {
                let ch = b[i] as char;
                if ch.is_ascii_alphanumeric() || ch == '_' || ch == '$' {
                    i += 1;
                } else {
                    break;
                }
            }
            out.push((Tok::Word(sql[start..i].to_string()), depth));
        } else if c.is_ascii_digit() {
            while i < n {
                let ch = b[i] as char;
                if ch.is_ascii_alphanumeric() || ch == '.' {
                    i += 1;
                } else {
                    break;
                }
            }
            out.push((Tok::Literal, depth));
        } else if c == '*' {
            out.push((Tok::Star, depth));
            i += 1;
        } else if c == '.' {
            out.push((Tok::Dot, depth));
            i += 1;
        } else if c == ',' {
            out.push((Tok::Comma, depth));
            i += 1;
        } else if c == '(' {
            out.push((Tok::Open, depth));
            depth += 1;
            i += 1;
        } else if c == ')' {
            depth = depth.saturating_sub(1);
            out.push((Tok::Close, depth));
            i += 1;
        } else {
            out.push((Tok::Other(c), depth));
            i += 1;
        }
    }
    out
}

fn word_eq(t: &Tok, kw: &str) -> bool {
    matches!(t, Tok::Word(w) if w.eq_ignore_ascii_case(kw))
}

/// If `sql` is a plain `SELECT` from exactly ONE unqualified base table with a
/// projection of `*` or bare column names (no joins, unions, grouping, DISTINCT,
/// subqueries, functions, expressions, or aliases), return that table's name.
/// Otherwise `None` (the result grid stays read-only). Deliberately strict.
pub fn single_table_source(sql: &str) -> Option<String> {
    let toks = tokenize(sql);
    if toks.is_empty() {
        return None;
    }
    // Must begin with a top-level SELECT (no leading CTE / parenthesised query).
    if !word_eq(&toks[0].0, "select") {
        return None;
    }
    // Reject anything that unmistakably breaks the 1:1 row mapping, anywhere at
    // the top level (subquery contents live at depth > 0 and are ignored here).
    const BLOCK: &[&str] = &[
        "join", "union", "except", "intersect", "group", "having", "distinct",
        "window", "over", "with",
    ];
    for (t, d) in &toks {
        if *d == 0 {
            if let Tok::Word(w) = t {
                if BLOCK.iter().any(|k| w.eq_ignore_ascii_case(k)) {
                    return None;
                }
            }
        }
    }
    // A single trailing `;` is fine; anything after it means multiple statements.
    if let Some(pos) = toks.iter().position(|(t, _)| matches!(t, Tok::Other(';'))) {
        if pos != toks.len() - 1 {
            return None;
        }
    }
    // Exactly one top-level FROM.
    let from_positions: Vec<usize> = toks
        .iter()
        .enumerate()
        .filter(|(_, (t, d))| *d == 0 && word_eq(t, "from"))
        .map(|(i, _)| i)
        .collect();
    if from_positions.len() != 1 {
        return None;
    }
    let from_idx = from_positions[0];

    // ---- Projection: tokens between SELECT and FROM ----
    let proj = &toks[1..from_idx];
    if proj.is_empty() {
        return None;
    }
    if !(proj.len() == 1 && proj[0].0 == Tok::Star) {
        // Grammar: ident (Dot ident)*  (Comma ident (Dot ident)*)*
        // `expect_ident` toggles between wanting an identifier and wanting a
        // separator (Dot continues a qualified name, Comma starts the next).
        let mut expect_ident = true;
        for (t, _) in proj {
            match t {
                Tok::Word(w) if expect_ident => {
                    // A keyword where a column name belongs => an expression.
                    if is_reserved_projection_word(w) {
                        return None;
                    }
                    expect_ident = false;
                }
                Tok::Quoted(_) if expect_ident => expect_ident = false,
                Tok::Dot if !expect_ident => expect_ident = true,
                Tok::Comma if !expect_ident => expect_ident = true,
                // Star, Open, Close, Literal, Other, or two idents in a row
                // (an implicit alias like `id name`) => not a plain column list.
                _ => return None,
            }
        }
        if expect_ident {
            return None; // trailing comma/dot
        }
    }

    // ---- Table reference: from after FROM up to a clause keyword / end ----
    const STOP: &[&str] = &[
        "where", "order", "limit", "offset", "fetch", "for", "group", "having",
        "union", "except", "intersect", "window",
    ];
    let mut tref: Vec<&Tok> = Vec::new();
    for (t, d) in &toks[from_idx + 1..] {
        if *d == 0 {
            if let Tok::Word(w) = t {
                if STOP.iter().any(|k| w.eq_ignore_ascii_case(k)) {
                    break;
                }
            }
            if matches!(t, Tok::Other(';')) {
                break;
            }
        }
        tref.push(t);
    }
    // table [AS] [alias] — no dot (qualified), comma (multi-table), or paren.
    let name = match tref.as_slice() {
        [Tok::Word(w)] | [Tok::Word(w), Tok::Word(_)] if !is_reserved_projection_word(w) => {
            w.clone()
        }
        [Tok::Word(w), a, Tok::Word(_)]
            if word_eq(a, "as") && !is_reserved_projection_word(w) =>
        {
            w.clone()
        }
        [Tok::Quoted(w)] | [Tok::Quoted(w), Tok::Word(_)] => w.clone(),
        [Tok::Quoted(w), a, Tok::Word(_)] if word_eq(a, "as") => w.clone(),
        _ => return None,
    };
    if name.is_empty() {
        return None;
    }
    Some(name)
}

/// Keywords that must never appear where a plain column identifier is expected —
/// their presence means the projection is an expression, not a bare column list.
fn is_reserved_projection_word(w: &str) -> bool {
    const KW: &[&str] = &[
        "distinct", "all", "as", "case", "when", "then", "else", "end", "cast",
        "null", "not", "and", "or", "select", "from",
    ];
    KW.iter().any(|k| w.eq_ignore_ascii_case(k))
}

/// Replace each `?` placeholder with an escaped SQL literal (standard `''`
/// escaping + `NULL`). The frontend's generated row-edit UPDATEs use `?` only as
/// value placeholders (identifiers are quoted separately), so a plain scan is
/// safe. Used by the non-MySQL engines, whose drivers either can't bind text to
/// a typed column (pg/mssql) or where inlining is simplest (sqlite affinity).
pub fn inline_sql(sql: &str, values: &[Option<String>]) -> String {
    let mut out = String::with_capacity(sql.len() + values.len() * 8);
    let mut vi = 0;
    for ch in sql.chars() {
        if ch == '?' {
            match values.get(vi) {
                Some(Some(s)) => {
                    out.push('\'');
                    out.push_str(&s.replace('\'', "''"));
                    out.push('\'');
                }
                Some(None) => out.push_str("NULL"),
                None => out.push('?'),
            }
            vi += 1;
        } else {
            out.push(ch);
        }
    }
    out
}

#[cfg(test)]
mod source_tests {
    use super::single_table_source as sts;

    #[test]
    fn detects_simple_selects() {
        assert_eq!(sts("SELECT * FROM widgets"), Some("widgets".into()));
        assert_eq!(sts("select * from widgets;"), Some("widgets".into()));
        assert_eq!(
            sts("SELECT id, name, qty FROM widgets WHERE qty > 1 ORDER BY id LIMIT 50"),
            Some("widgets".into())
        );
        assert_eq!(sts("SELECT * FROM widgets w"), Some("widgets".into()));
        assert_eq!(sts("SELECT * FROM widgets AS w"), Some("widgets".into()));
        // Quoted identifiers (pg/sqlite " ", mssql [ ], mysql ` `).
        assert_eq!(sts("SELECT * FROM \"My Table\""), Some("My Table".into()));
        assert_eq!(sts("SELECT * FROM [My Table]"), Some("My Table".into()));
        assert_eq!(sts("SELECT * FROM `widgets`"), Some("widgets".into()));
        // Comments and odd whitespace don't fool it.
        assert_eq!(
            sts("SELECT * /* c */ FROM widgets -- trailing\n"),
            Some("widgets".into())
        );
        assert_eq!(
            sts("SELECT id FROM widgets WHERE name = 'from a join b'"),
            Some("widgets".into())
        );
    }

    #[test]
    fn rejects_non_editable_shapes() {
        // Joins / multiple tables.
        assert_eq!(sts("SELECT * FROM a JOIN b ON a.id=b.id"), None);
        assert_eq!(sts("SELECT * FROM a, b"), None);
        assert_eq!(sts("SELECT * FROM a NATURAL JOIN b"), None);
        // Set operations.
        assert_eq!(sts("SELECT * FROM a UNION SELECT * FROM b"), None);
        // Aggregation / distinct / grouping.
        assert_eq!(sts("SELECT DISTINCT name FROM a"), None);
        assert_eq!(sts("SELECT count(*) FROM a"), None);
        assert_eq!(sts("SELECT name FROM a GROUP BY name"), None);
        assert_eq!(sts("SELECT name FROM a WHERE x=1 GROUP BY name"), None);
        assert_eq!(sts("SELECT name FROM a WHERE x=1 HAVING count(*)>1"), None);
        // Expressions / computed / aliased columns.
        assert_eq!(sts("SELECT a + b FROM t"), None);
        assert_eq!(sts("SELECT id AS x FROM t"), None);
        assert_eq!(sts("SELECT id name FROM t"), None); // implicit alias
        assert_eq!(sts("SELECT 1 FROM t"), None);
        assert_eq!(sts("SELECT lower(name) FROM t"), None);
        // Subqueries / CTEs.
        assert_eq!(sts("SELECT * FROM (SELECT * FROM t) x"), None);
        assert_eq!(sts("WITH c AS (SELECT 1) SELECT * FROM c"), None);
        // Qualified table names (schema/db ambiguity) — deliberately read-only.
        assert_eq!(sts("SELECT * FROM public.widgets"), None);
        assert_eq!(sts("SELECT * FROM db.dbo.widgets"), None);
        // Not a SELECT / multi-statement / empty.
        assert_eq!(sts("UPDATE t SET x=1"), None);
        assert_eq!(sts("SELECT * FROM a; DROP TABLE a"), None);
        assert_eq!(sts("SELECT 1"), None); // no FROM
        assert_eq!(sts(""), None);
    }
}
