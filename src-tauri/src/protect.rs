//! "Protect data": refuses statements that wipe data already in a database —
//! DROP DATABASE/TABLE/COLUMN, TRUNCATE, DELETE/UPDATE without a WHERE, and
//! Redis FLUSHALL and friends — on every saved connection that hasn't turned
//! the setting off. It guards against accidents (a wrong click, a forgotten
//! WHERE, an AI suggestion); it is not a permission system.
//!
//! Only data that exists is protected: `DROP TABLE IF EXISTS x; CREATE TABLE x`
//! on a table that isn't there yet runs normally, so restoring a dump into an
//! empty database works.

use std::sync::OnceLock;
use tauri::AppHandle;

use crate::db::DbConnectParams;

static APP: OnceLock<AppHandle> = OnceLock::new();

pub fn init(app: &AppHandle) {
    let _ = APP.set(app.clone());
}

/// On unless the saved profile turned it off; ad-hoc connections have no such
/// setting. Read fresh each time, so a change applies to open panes at once.
fn setting_on(store: &crate::profiles::ProfileStore, id: &str) -> bool {
    store.db.iter().find(|p| p.id == id).is_some_and(|p| p.protect_data != Some(false))
}

pub fn is_protected(p: &DbConnectParams) -> Result<bool, String> {
    let Some(id) = p.profile_id.as_deref().filter(|i| !i.is_empty()) else { return Ok(false) };
    let Some(app) = APP.get() else { return Ok(true) };
    Ok(setting_on(&crate::profiles::profile_store(app)?, id))
}

fn blocked(what: &str) -> String {
    format!(
        "{what} is blocked: \"Protect data\" is on for this connection. \
         To allow it, edit the connection and turn off \"Protect data\"."
    )
}

// ---- SQL ---------------------------------------------------------------

fn mysqlish(e: &str) -> bool {
    e == "mysql" || e == "mariadb"
}

#[derive(Clone, Copy, Debug, PartialEq)]
enum Tok<'a> {
    Word(&'a str),
    /// A quoted identifier or string (its raw inside).
    Quoted(&'a str),
    /// The body of a Postgres `$$ … $$` string.
    Dollar(&'a str),
    Punct(u8),
}

/// Split SQL into words, quoted text and punctuation, dropping comments (but
/// keeping MySQL's `/*! … */`, which the server executes).
fn tokenize<'a>(engine: &str, sql: &'a str) -> Vec<Tok<'a>> {
    let my = mysqlish(engine);
    let b = sql.as_bytes();
    let word = |c: u8| c.is_ascii_alphanumeric() || matches!(c, b'_' | b'$' | b'@') || c >= 0x80 || (c == b'#' && !my);
    let mut out = Vec::new();
    let mut i = 0;
    while i < b.len() {
        let c = b[i];
        let next = b.get(i + 1).copied().unwrap_or(0);
        if c.is_ascii_whitespace() {
            i += 1;
        } else if (c == b'-' && next == b'-' && (!my || b.get(i + 2).is_none_or(|x| x.is_ascii_whitespace())))
            || (c == b'#' && my)
        {
            while i < b.len() && b[i] != b'\n' {
                i += 1;
            }
        } else if c == b'/' && next == b'*' {
            let run = if my && b.get(i + 2) == Some(&b'!') {
                3
            } else if my && b.get(i + 2) == Some(&b'M') && b.get(i + 3) == Some(&b'!') {
                4
            } else {
                0
            };
            if run > 0 {
                i += run;
                while i < b.len() && b[i].is_ascii_digit() {
                    i += 1;
                }
            } else {
                let nests = matches!(engine, "postgres" | "mssql");
                let mut depth = 1;
                i += 2;
                while i < b.len() && depth > 0 {
                    if b[i] == b'*' && b.get(i + 1) == Some(&b'/') {
                        depth -= 1;
                        i += 2;
                    } else if nests && b[i] == b'/' && b.get(i + 1) == Some(&b'*') {
                        depth += 1;
                        i += 2;
                    } else {
                        i += 1;
                    }
                }
            }
        } else if c == b'*' && next == b'/' {
            i += 2; // the end of an executed comment
        } else if matches!(c, b'\'' | b'"' | b'`') || (c == b'[' && matches!(engine, "mssql" | "sqlite")) {
            let close = if c == b'[' { b']' } else { c };
            // Backslash escapes: MySQL strings, and Postgres E'…'.
            let esc = (my && c != b'`')
                || (engine == "postgres" && c == b'\'' && matches!(out.last(), Some(Tok::Word("E" | "e"))) && b[i - 1] | 0x20 == b'e');
            let start = i + 1;
            i += 1;
            while i < b.len() {
                if esc && b[i] == b'\\' {
                    i += 2;
                } else if b[i] == close {
                    if b.get(i + 1) == Some(&close) {
                        i += 2;
                    } else {
                        break;
                    }
                } else {
                    i += 1;
                }
            }
            let end = i.min(b.len());
            out.push(Tok::Quoted(sql.get(start..end).unwrap_or("")));
            i = end + 1;
        } else if c == b'$' && engine == "postgres" {
            let mut j = i + 1;
            while j < b.len() && (b[j].is_ascii_alphanumeric() || b[j] == b'_') {
                j += 1;
            }
            let tag = &sql[i..(j + 1).min(b.len())];
            if j < b.len() && b[j] == b'$' && !next.is_ascii_digit() {
                let start = j + 1;
                let len = sql[start..].find(tag).unwrap_or(sql.len() - start);
                out.push(Tok::Dollar(&sql[start..start + len]));
                i = (start + len + tag.len()).min(b.len());
            } else {
                i += 1;
            }
        } else if word(c) {
            let start = i;
            while i < b.len() && word(b[i]) {
                i += 1;
            }
            out.push(Tok::Word(&sql[start..i]));
        } else {
            out.push(Tok::Punct(c));
            i += 1;
        }
    }
    out
}

#[derive(Debug, Clone, PartialEq)]
enum Target {
    /// Tables, each as its dotted name parts.
    Tables(Vec<Vec<String>>),
    /// `DROP DATABASE` / `DROP SCHEMA`.
    Schemas { database: bool, names: Vec<String> },
    /// Can't tell what it hits: treat as existing data.
    Unknown,
}

#[derive(Debug, Clone, PartialEq)]
struct Finding {
    what: String,
    target: Target,
    /// Database chosen by an earlier `USE` in the same text.
    used_db: Option<String>,
}

/// What may follow DROP inside ALTER TABLE without losing column data.
const ALTER_DROP_OK: &[&str] = &[
    "INDEX", "KEY", "PRIMARY", "FOREIGN", "CONSTRAINT", "CHECK", "DEFAULT", "NOT", "IDENTITY", "EXPRESSION", "MASKED",
    "SPARSE", "ROWGUIDCOL", "PERIOD", "PROCEDURE", "PROC", "VIEW", "FUNCTION", "TRIGGER", "SEQUENCE", "TYPE", "USER",
    "LOGIN", "ROLE", "STATISTICS", "SYNONYM", "EVENT",
];

struct Scan<'a> {
    engine: &'a str,
    t: Vec<Tok<'a>>,
}

impl<'a> Scan<'a> {
    fn is(&self, i: usize, kw: &str) -> bool {
        matches!(self.t.get(i), Some(Tok::Word(w)) if w.eq_ignore_ascii_case(kw))
    }
    fn any(&self, i: usize, kws: &[&str]) -> bool {
        kws.iter().any(|k| self.is(i, k))
    }
    fn punct(&self, i: usize, c: u8) -> bool {
        self.t.get(i) == Some(&Tok::Punct(c))
    }
    fn skip(&self, mut i: usize, kws: &[&str]) -> usize {
        while self.any(i, kws) {
            i += 1;
        }
        i
    }
    /// A dotted name at `i`, and the index after it.
    fn name(&self, mut i: usize) -> Option<(Vec<String>, usize)> {
        let mut parts = Vec::new();
        loop {
            match self.t.get(i) {
                Some(Tok::Word(w)) => parts.push(w.to_string()),
                Some(Tok::Quoted(q)) => parts.push(q.replace("``", "`").replace("\"\"", "\"").replace("]]", "]")),
                _ => return None,
            }
            i += 1;
            if !self.punct(i, b'.') {
                return Some((parts, i));
            }
            i += 1;
        }
    }
    fn names(&self, mut i: usize) -> Option<Vec<Vec<String>>> {
        let mut out = Vec::new();
        loop {
            i = self.skip(i, &["IF", "EXISTS", "ONLY"]);
            let (n, next) = self.name(i)?;
            out.push(n);
            i = next;
            if self.punct(i, b'*') {
                i += 1; // Postgres `TRUNCATE t *`
            }
            if !self.punct(i, b',') {
                return Some(out);
            }
            i += 1;
        }
    }
    fn tables(&self, i: usize) -> Target {
        self.names(i).map_or(Target::Unknown, Target::Tables)
    }

    /// Does the DELETE/UPDATE at `i` reach every row, and is it a plain
    /// one-table statement (so that its table name can be trusted)?
    fn whole_table(&self, i: usize) -> (bool, bool) {
        let mut depth = 0i32;
        let mut simple = true;
        let mut unbounded = true;
        for j in i + 1..self.t.len() {
            match self.t[j] {
                Tok::Punct(b'(') => depth += 1,
                Tok::Punct(b')') => {
                    depth -= 1;
                    if depth < 0 {
                        break;
                    }
                }
                Tok::Punct(b';') => break,
                _ if depth > 0 => {}
                Tok::Word(_) => {
                    if self.any(j, &["LIMIT", "TOP"]) {
                        return (false, simple);
                    } else if self.is(j, "WHERE") {
                        unbounded = self.always_true(j + 1);
                    } else if self.any(j, &["JOIN", "USING"]) || (self.is(i, "UPDATE") && self.is(j, "FROM")) {
                        simple = false;
                    } else if self.engine == "mssql"
                        && self.any(j, &["SELECT", "INSERT", "DELETE", "UPDATE", "DROP", "TRUNCATE", "EXEC", "GO", "IF"])
                    {
                        break; // T-SQL needs no `;` between statements
                    }
                }
                _ => {}
            }
        }
        (unbounded, simple)
    }

    /// `WHERE 1`, `WHERE TRUE`, `WHERE 1=1`.
    fn always_true(&self, i: usize) -> bool {
        let ends = |j: usize| {
            matches!(self.t.get(j), None | Some(Tok::Punct(b';' | b')'))) || self.any(j, &["RETURNING", "ORDER", "LIMIT"])
        };
        if ends(i + 1) {
            return self.any(i, &["1", "TRUE"]);
        }
        ends(i + 3) && self.punct(i + 1, b'=') && matches!(self.t[i], Tok::Word("1") | Tok::Quoted("1" | "a")) && self.t[i] == self.t[i + 2]
    }

    fn run(&self) -> Vec<Finding> {
        let mut out: Vec<Finding> = Vec::new();
        let mut start = 0; // first token of the current statement
        let mut depth = 0i32;
        let mut altered: Option<Target> = None;
        let mut used_db: Option<String> = None;
        for i in 0..self.t.len() {
            match self.t[i] {
                Tok::Punct(b';') => {
                    start = i + 1;
                    depth = 0;
                    altered = None;
                    continue;
                }
                Tok::Punct(b'(') => depth += 1,
                Tok::Punct(b')') => depth -= 1,
                // SQL inside a string that is run: DO $$…$$, PREPARE … FROM '…', EXEC('…').
                Tok::Dollar(s) | Tok::Quoted(s) => {
                    if self.any(start, &["DO", "PREPARE", "EXEC", "EXECUTE"]) {
                        out.extend(analyze(self.engine, s));
                    }
                }
                _ => {}
            }
            if !matches!(self.t[i], Tok::Word(_)) {
                continue;
            }
            // Plain EXPLAIN only plans the statement.
            if self.any(start, &["EXPLAIN", "DESCRIBE", "DESC"]) && !(start + 1..i).any(|j| self.is(j, "ANALYZE")) {
                continue;
            }
            let mut add = |what: &str, target: Target| {
                // SQL Server #temp tables and @table variables aren't stored data.
                if let Target::Tables(t) = &target {
                    if t.iter().all(|n| n.last().is_some_and(|x| x.starts_with(['#', '@']))) {
                        return;
                    }
                }
                out.push(Finding { what: what.into(), target, used_db: used_db.clone() });
            };
            let at_start = i == start;
            let in_with = self.is(start, "WITH");
            if at_start && self.is(i, "USE") {
                used_db = self.name(i + 1).and_then(|(n, _)| n.last().cloned());
            } else if self.is(i, "ALTER") && self.is(i + 1, "TABLE") {
                let j = self.skip(i + 2, &["IF", "EXISTS", "ONLY"]);
                altered = Some(self.name(j).map_or(Target::Unknown, |(n, _)| Target::Tables(vec![n])));
            } else if self.is(i, "DROP") {
                if self.any(i + 1, &["TABLE", "TABLES"]) {
                    add("DROP TABLE", self.tables(i + 2));
                } else if self.any(i + 1, &["DATABASE", "SCHEMA"]) {
                    let database = self.is(i + 1, "DATABASE");
                    let target = self.names(i + 2).map_or(Target::Unknown, |v| Target::Schemas {
                        database,
                        names: v.into_iter().filter_map(|mut n| n.pop()).collect(),
                    });
                    add(if database { "DROP DATABASE" } else { "DROP SCHEMA" }, target);
                } else if self.is(i + 1, "OWNED") {
                    add("DROP OWNED", Target::Unknown);
                } else if let Some(t) = altered.clone().filter(|_| !self.any(i + 1, ALTER_DROP_OK)) {
                    add(if self.is(i + 1, "PARTITION") { "DROP PARTITION" } else { "DROP COLUMN" }, t);
                }
            } else if self.is(i, "TRUNCATE") && !self.punct(i + 1, b'(') {
                if self.is(i + 1, "PARTITION") {
                    add("TRUNCATE PARTITION", altered.clone().unwrap_or(Target::Unknown));
                } else if at_start || self.is(i + 1, "TABLE") {
                    add("TRUNCATE", self.tables(self.skip(i + 1, &["TABLE"])));
                }
            } else if self.is(i, "REPLACE") && i > 0 && self.is(i - 1, "OR") && self.is(i + 1, "TABLE") {
                add("CREATE OR REPLACE TABLE", self.tables(i + 2));
            } else if self.is(i, "DELETE") || self.is(i, "UPDATE") {
                let del = self.is(i, "DELETE");
                // Not a statement: ON DELETE CASCADE, FOR UPDATE, ON DUPLICATE KEY
                // UPDATE, DO UPDATE SET, MERGE … THEN DELETE, GRANT DELETE …
                let clause = i > start && self.any(i - 1, &["ON", "FOR", "KEY", "DO"]);
                let after_block = i > start && (self.punct(i - 1, b'(') || self.any(i - 1, &["BEGIN", "THEN", "ELSE", "AS"]));
                let real = at_start
                    || (del && self.is(i + 1, "FROM"))
                    || (in_with && depth == 0 && !clause)
                    || (!del && after_block && self.name(i + 1).is_some() && !self.is(i + 1, "SET"));
                if !real {
                    continue;
                }
                let (whole, simple) = self.whole_table(i);
                if !whole {
                    continue;
                }
                let j = self.skip(i + 1, &["LOW_PRIORITY", "QUICK", "IGNORE", "ONLY"]);
                // `DELETE a FROM accounts a`, joins and CTEs name an alias.
                let named = simple && !in_with && (!del || self.is(j, "FROM")) && !(!del && self.is(j, "OR"));
                let target = match self.name(self.skip(j, &["FROM", "ONLY"])) {
                    Some((n, next)) if named && !self.punct(next, b',') => Target::Tables(vec![n]),
                    _ => Target::Unknown,
                };
                add(if del { "DELETE without WHERE" } else { "UPDATE without WHERE" }, target);
            }
        }
        out
    }
}

fn analyze(engine: &str, sql: &str) -> Vec<Finding> {
    Scan { engine, t: tokenize(engine, sql) }.run()
}

/// The tables and views a server/database holds, as (schema, name). For
/// MySQL/MariaDB "schema" is the database and every database is listed.
struct Existing {
    engine: String,
    current: Option<String>,
    rows: Vec<(String, String)>,
}

impl Existing {
    async fn load(p: &DbConnectParams) -> Result<Self, String> {
        let sql = match p.engine.as_str() {
            "postgres" => {
                "SELECT n.nspname, c.relname FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace \
                 WHERE c.relkind IN ('r','p','v','m','f') AND n.nspname NOT LIKE 'pg\\_%' AND n.nspname <> 'information_schema'"
            }
            "mssql" => {
                "SELECT s.name, o.name FROM sys.objects o JOIN sys.schemas s ON s.schema_id = o.schema_id \
                 WHERE o.type IN ('U','V','SN')"
            }
            "sqlite" => "SELECT 'main', name FROM sqlite_master WHERE type IN ('table','view')",
            _ => {
                "SELECT TABLE_SCHEMA, TABLE_NAME FROM information_schema.TABLES \
                 WHERE TABLE_SCHEMA NOT IN ('information_schema','performance_schema')"
            }
        };
        let res = crate::db::query_unguarded(p, sql.into(), None)
            .await
            .map_err(|e| format!("\"Protect data\" could not check the existing tables: {e}"))?;
        let cell = |r: &Vec<Option<String>>, i: usize| r.get(i).cloned().flatten().unwrap_or_default();
        Ok(Existing {
            engine: p.engine.clone(),
            current: p.database.clone().filter(|d| !d.is_empty()),
            rows: res.rows.iter().map(|r| (cell(r, 0), cell(r, 1))).collect(),
        })
    }

    fn has(&self, schema: Option<&str>, table: &str) -> bool {
        self.rows
            .iter()
            .any(|(s, t)| t.eq_ignore_ascii_case(table) && schema.is_none_or(|x| x.eq_ignore_ascii_case(s)))
    }

    /// The part of the finding that would really lose data, for the message.
    fn hit(&self, f: &Finding) -> Option<String> {
        let my = mysqlish(&self.engine);
        match &f.target {
            Target::Unknown => Some(f.what.clone()),
            Target::Schemas { database, names } => names
                .iter()
                .find(|n| (*database && !my) || self.rows.iter().any(|(s, _)| s.eq_ignore_ascii_case(n)))
                .map(|n| format!("{} {n}", f.what)),
            Target::Tables(names) => names
                .iter()
                .find(|n| {
                    let table = n.last().map(String::as_str).unwrap_or_default();
                    match n.len() {
                        1 if my => self.has(f.used_db.as_deref().or(self.current.as_deref()), table),
                        // Another database than the one we could look at.
                        _ if !my && f.used_db.is_some() && f.used_db != self.current => true,
                        1 => self.has(None, table),
                        2 if self.engine == "sqlite" && !n[0].eq_ignore_ascii_case("main") => true,
                        2 => self.has(Some(&n[0]), table),
                        _ => true,
                    }
                })
                .map(|n| format!("{} ({})", f.what, n.join("."))),
        }
    }
}

/// Refuse `sqls` if any of them would wipe data the protected connection holds.
pub async fn check_sql<'a>(p: &DbConnectParams, sqls: impl IntoIterator<Item = &'a str>) -> Result<(), String> {
    let found = sqls.into_iter().flat_map(|s| analyze(&p.engine, s)).collect();
    check_found(p, found).await
}

async fn check_found(p: &DbConnectParams, found: Vec<Finding>) -> Result<(), String> {
    if found.is_empty() || !is_protected(p)? {
        return Ok(());
    }
    let have = Existing::load(p).await?;
    match found.iter().find_map(|f| have.hit(f)) {
        Some(what) => Err(blocked(&what)),
        None => Ok(()),
    }
}

/// `p` pointed at `database`, as the DDL/import/transfer commands connect.
pub fn at_database(p: &DbConnectParams, database: &str) -> DbConnectParams {
    let mut p = p.clone();
    if !database.is_empty() {
        p.database = Some(database.to_string());
    }
    p
}

/// `check_sql` for the table designer. SQLite can't alter a column in place, so
/// the designer copies the table, drops the old one and renames the copy; that
/// drop is fine as long as every column was carried over.
pub async fn check_ddl(p: &DbConnectParams, database: &str, stmts: &[String]) -> Result<(), String> {
    let p = at_database(p, database);
    let mut found = Vec::new();
    for (i, s) in stmts.iter().enumerate() {
        let f = analyze(&p.engine, s);
        if p.engine == "sqlite" && !f.is_empty() && i > 0 && is_protected(&p)? {
            if let Some((table, copied)) = rebuild_of(&stmts[i - 1], s, stmts.get(i + 1).map(String::as_str)) {
                let cols = crate::engines::table_schema(&p, database, &table).await?.columns;
                if cols.iter().all(|c| copied.iter().any(|x| x.eq_ignore_ascii_case(&c.name))) {
                    continue;
                }
                return Err(blocked(&format!("DROP COLUMN ({table})")));
            }
        }
        found.extend(f);
    }
    check_found(&p, found).await
}

/// The designer's SQLite rebuild around a `DROP TABLE t`: the table and the
/// columns copied out of it first.
fn rebuild_of(before: &str, drop: &str, after: Option<&str>) -> Option<(String, Vec<String>)> {
    let scan = |s| Scan { engine: "sqlite", t: tokenize("sqlite", s) };
    let d = scan(drop);
    let table = match (d.is(0, "DROP") && d.is(1, "TABLE") && d.t.len() == 3).then(|| d.name(2))? {
        Some((n, _)) => n.last()?.clone(),
        None => return None,
    };
    let tmp = format!("{table}__balaudeck_new");
    let a = scan(after?);
    let renames = a.is(0, "ALTER")
        && a.is(1, "TABLE")
        && a.name(2)?.0 == [tmp.clone()]
        && a.is(3, "RENAME")
        && a.is(4, "TO")
        && a.name(5)?.0 == [table.clone()];
    let ins = scan(before);
    if !renames || !ins.is(0, "INSERT") || !ins.is(1, "INTO") || ins.name(2)?.0 != [tmp] {
        return None;
    }
    let sel = (0..ins.t.len()).find(|&i| ins.is(i, "SELECT"))?;
    let from = (sel..ins.t.len()).find(|&i| ins.is(i, "FROM"))?;
    if ins.name(from + 1)?.0 != [table.clone()] || ins.t.len() != from + 2 {
        return None; // e.g. a WHERE that leaves rows behind
    }
    let cols = (sel + 1..from).filter_map(|i| ins.name(i)).filter_map(|(mut n, _)| n.pop()).collect();
    Some((table, cols))
}

/// Refuse a transfer that would replace (DROP + CREATE) tables the target has.
pub async fn check_replace(p: &DbConnectParams, database: &str, tables: &[&str]) -> Result<(), String> {
    if tables.is_empty() || !is_protected(p)? {
        return Ok(());
    }
    let p = at_database(p, database);
    let have = Existing::load(&p).await?;
    let schema = mysqlish(&p.engine).then_some(database);
    let hit: Vec<&str> = tables.iter().copied().filter(|t| have.has(schema, t)).collect();
    if hit.is_empty() {
        return Ok(());
    }
    let more = if hit.len() > 3 { format!(" and {} more", hit.len() - 3) } else { String::new() };
    let list = hit.iter().take(3).copied().collect::<Vec<_>>().join(", ");
    Err(blocked(&format!("Replacing existing tables in {database} ({list}{more})")))
}

/// Checks each statement of a `.sql` import against the tables that were there
/// before it started.
pub struct ImportGuard {
    have: Existing,
    used_db: Option<String>,
}

impl ImportGuard {
    /// None when the connection isn't protected. `wipe` = the "drop existing
    /// tables first" option, refused outright if there is anything to drop.
    pub async fn new(p: &DbConnectParams, database: Option<&str>, wipe: bool) -> Result<Option<Self>, String> {
        if !is_protected(p)? {
            return Ok(None);
        }
        let p = at_database(p, database.unwrap_or_default());
        let have = Existing::load(&p).await?;
        let db = p.database.as_deref().unwrap_or_default();
        if wipe && have.rows.iter().any(|(s, _)| !mysqlish(&p.engine) || s.eq_ignore_ascii_case(db)) {
            return Err(blocked(&format!("Dropping the existing tables in {db} before the import")));
        }
        Ok(Some(ImportGuard { have, used_db: None }))
    }

    pub fn check(&mut self, sql: &str) -> Result<(), String> {
        let s = Scan { engine: &self.have.engine, t: tokenize(&self.have.engine, sql) };
        let uses = if s.is(0, "USE") { s.name(1).and_then(|(mut n, _)| n.pop()) } else { None };
        for mut f in s.run() {
            f.used_db = f.used_db.or_else(|| self.used_db.clone());
            if let Some(what) = self.have.hit(&f) {
                return Err(blocked(&what));
            }
        }
        if uses.is_some() {
            self.used_db = uses;
        }
        Ok(())
    }
}

// ---- Redis -------------------------------------------------------------

/// Redis commands that empty a database (or the server).
fn redis_wipe(argv: &[String]) -> Option<String> {
    let up: Vec<String> = argv.iter().map(|a| a.trim().to_ascii_uppercase()).collect();
    let arg = |i: usize| up.get(i).map(String::as_str).unwrap_or_default();
    let hit = match arg(0) {
        "FLUSHALL" | "FLUSHDB" | "DEBUG" => true,
        // Becoming a replica replaces this server's data with the master's.
        "REPLICAOF" | "SLAVEOF" => !(arg(1) == "NO" && arg(2) == "ONE"),
        "CLUSTER" => arg(1) == "RESET",
        "SHUTDOWN" => up.iter().any(|a| a == "NOSAVE"),
        "EVAL" | "FUNCTION" => up.iter().skip(1).any(|a| a.contains("FLUSHALL") || a.contains("FLUSHDB")),
        _ => false,
    };
    hit.then(|| arg(0).to_string())
}

pub fn check_redis(p: &DbConnectParams, argv: &[String]) -> Result<(), String> {
    match redis_wipe(argv) {
        Some(cmd) if is_protected(p)? => Err(blocked(&cmd)),
        _ => Ok(()),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn what(engine: &str, sql: &str) -> Vec<String> {
        analyze(engine, sql).into_iter().map(|f| f.what).collect()
    }

    #[test]
    fn finds_statements_that_wipe_data() {
        for (e, sql, w) in [
            ("mysql", "drop database shop", "DROP DATABASE"),
            ("mysql", "DROP TABLE IF EXISTS `a`, b", "DROP TABLE"),
            ("mysql", "select 1; /* x */ DROP -- y\n TABLE a", "DROP TABLE"),
            ("mysql", "/*!40000 DROP DATABASE IF EXISTS `shop`*/", "DROP DATABASE"),
            ("mariadb", "/*M!100000 DROP TABLE a */", "DROP TABLE"),
            ("mysql", "truncate orders", "TRUNCATE"),
            ("mysql", "TRUNCATE TABLE orders", "TRUNCATE"),
            ("mysql", "DELETE FROM users", "DELETE without WHERE"),
            ("mysql", "DELETE FROM users WHERE 1=1", "DELETE without WHERE"),
            ("mysql", "delete from users where true;", "DELETE without WHERE"),
            ("mysql", "DELETE u FROM users u JOIN x ON x.id=u.id", "DELETE without WHERE"),
            ("mysql", "UPDATE users SET a=(SELECT b FROM c WHERE d=1)", "UPDATE without WHERE"),
            ("mysql", "ALTER TABLE users DROP email", "DROP COLUMN"),
            ("mysql", "ALTER TABLE users ADD x int, DROP COLUMN `email`", "DROP COLUMN"),
            ("mysql", "ALTER TABLE logs TRUNCATE PARTITION p0", "TRUNCATE PARTITION"),
            ("mysql", "PREPARE s FROM 'DROP TABLE users'", "DROP TABLE"),
            ("mariadb", "CREATE OR REPLACE TABLE a (id int)", "CREATE OR REPLACE TABLE"),
            ("postgres", "DROP SCHEMA public CASCADE", "DROP SCHEMA"),
            ("postgres", "SELECT 'C:\\'; DROP TABLE a; --'", "DROP TABLE"),
            ("postgres", "SELECT E'\\''; DROP TABLE a", "DROP TABLE"),
            ("postgres", "DO $x$ BEGIN DELETE FROM users; END $x$", "DELETE without WHERE"),
            ("postgres", "WITH d AS (DELETE FROM users RETURNING *) SELECT * FROM d WHERE id=1", "DELETE without WHERE"),
            ("postgres", "EXPLAIN ANALYZE DELETE FROM users", "DELETE without WHERE"),
            ("mssql", "SELECT 1 DROP TABLE [dbo].[a]", "DROP TABLE"),
            ("mssql", "DELETE FROM a SELECT * FROM b WHERE x=1", "DELETE without WHERE"),
            ("mssql", "DELETE users", "DELETE without WHERE"),
        ] {
            assert_eq!(what(e, sql), [w], "{e}: {sql}");
        }
    }

    #[test]
    fn leaves_ordinary_statements_alone() {
        for (e, sql) in [
            ("mysql", "SELECT 'DROP TABLE a; DELETE FROM b'"),
            ("mysql", "SELECT 'it\\'s; DROP TABLE a'"),
            ("mysql", "-- DROP TABLE a\nSELECT 1 # TRUNCATE b"),
            ("mysql", "SELECT TRUNCATE(price, 2), `drop` FROM a"),
            ("mysql", "DELETE FROM users WHERE id=1"),
            ("mysql", "DELETE FROM users ORDER BY id LIMIT 10"),
            ("mysql", "UPDATE users SET a=1 WHERE id=2"),
            ("mysql", "INSERT INTO a VALUES (1) ON DUPLICATE KEY UPDATE b=1"),
            ("mysql", "SELECT * FROM a FOR UPDATE"),
            ("mysql", "CREATE TABLE a (b int, FOREIGN KEY (b) REFERENCES c(id) ON DELETE CASCADE ON UPDATE CASCADE)"),
            ("mysql", "DROP TEMPORARY TABLE a"),
            ("mysql", "DROP VIEW a; DROP INDEX b ON c; DROP USER 'x'@'%'"),
            ("mysql", "ALTER TABLE a DROP INDEX b, DROP FOREIGN KEY c, DROP PRIMARY KEY"),
            ("mysql", "GRANT DELETE, DROP, UPDATE ON shop.* TO 'x'@'%'"),
            ("mysql", "EXPLAIN DELETE FROM users"),
            ("postgres", "INSERT INTO a VALUES (1) ON CONFLICT (id) DO UPDATE SET b=1"),
            ("postgres", "ALTER TABLE a ALTER COLUMN b DROP NOT NULL, ALTER COLUMN c DROP DEFAULT"),
            ("postgres", "SELECT $$DROP TABLE a$$, $1"),
            ("postgres", "GRANT TRUNCATE ON a TO b"),
            ("mssql", "DROP TABLE #tmp; DELETE FROM @t; DELETE TOP (5) FROM a"),
            ("sqlite", "CREATE TRIGGER t AFTER DELETE ON a BEGIN SELECT 1; END"),
        ] {
            assert_eq!(what(e, sql), Vec::<String>::new(), "{e}: {sql}");
        }
    }

    fn have(engine: &str, rows: &[(&str, &str)]) -> Existing {
        Existing {
            engine: engine.into(),
            current: Some("shop".into()),
            rows: rows.iter().map(|(a, b)| (a.to_string(), b.to_string())).collect(),
        }
    }

    #[test]
    fn only_existing_data_is_protected() {
        let my = have("mysql", &[("shop", "users"), ("other", "logs")]);
        let hit = |h: &Existing, sql: &str| analyze(&h.engine, sql).iter().any(|f| h.hit(f).is_some());
        assert!(hit(&my, "DROP TABLE Users"));
        assert!(hit(&my, "DROP TABLE nope, users"));
        assert!(hit(&my, "DROP TABLE other.logs"));
        assert!(hit(&my, "USE other; DROP TABLE logs"));
        assert!(hit(&my, "DROP DATABASE other"));
        assert!(hit(&my, "DELETE a FROM users a"));
        assert!(hit(&my, "WITH a AS (SELECT 1) DELETE FROM a"));
        assert!(!hit(&my, "DROP TABLE IF EXISTS logs"));
        assert!(!hit(&my, "DROP DATABASE empty_one"));
        assert!(!hit(&my, "DELETE FROM just_created"));
        let pg = have("postgres", &[("public", "users")]);
        assert!(hit(&pg, "DROP TABLE users"));
        assert!(hit(&pg, "DROP TABLE public.users"));
        assert!(!hit(&pg, "DROP TABLE audit.users"));
        assert!(hit(&pg, "DROP DATABASE anything")); // can't look inside it
    }

    #[test]
    fn import_follows_use() {
        let mut g = ImportGuard { have: have("mysql", &[("other", "logs")]), used_db: None };
        g.check("DROP TABLE IF EXISTS logs").unwrap();
        g.check("USE `other`").unwrap();
        assert!(g.check("DROP TABLE IF EXISTS logs").unwrap_err().contains("Protect data"));
    }

    #[test]
    fn sqlite_rebuild_is_recognised() {
        let ins = r#"INSERT INTO "t__balaudeck_new" ("id", "b") SELECT "id", "a" FROM "t""#;
        let ren = r#"ALTER TABLE "t__balaudeck_new" RENAME TO "t""#;
        assert_eq!(rebuild_of(ins, r#"DROP TABLE "t""#, Some(ren)), Some(("t".into(), vec!["id".into(), "a".into()])));
        assert_eq!(rebuild_of(ins, r#"DROP TABLE "t""#, None), None);
        assert_eq!(rebuild_of(&format!("{ins} WHERE id=1"), r#"DROP TABLE "t""#, Some(ren)), None);
        assert_eq!(rebuild_of(ins, r#"DROP TABLE "z""#, Some(ren)), None);
    }

    #[test]
    fn redis_commands() {
        let hit = |s: &str| redis_wipe(&s.split(' ').map(String::from).collect::<Vec<_>>()).is_some();
        for s in ["flushall", "FLUSHDB ASYNC", "REPLICAOF h 6379", "EVAL return(redis.call('flushdb')) 0", "SHUTDOWN NOSAVE"] {
            assert!(hit(s), "{s}");
        }
        for s in ["GET flushall", "DEL a", "REPLICAOF NO ONE", "SHUTDOWN", "SET k FLUSHDB"] {
            assert!(!hit(s), "{s}");
        }
    }

    #[test]
    fn on_unless_the_profile_turned_it_off() {
        let store = |v| crate::profiles::ProfileStore {
            db: vec![crate::profiles::DbProfile { id: "a".into(), protect_data: v, ..Default::default() }],
            ..Default::default()
        };
        assert!(setting_on(&store(None), "a"));
        assert!(setting_on(&store(Some(true)), "a"));
        assert!(!setting_on(&store(Some(false)), "a"));
        assert!(!setting_on(&store(None), "gone"));
    }
}

/// End to end against real servers. Without an app handle every connection
/// with a profile id counts as protected, so `Some("x")` = protected.
///   BD_PROTECT_LIVE='{"engine":"mysql","host":"127.0.0.1","port":1,"user":"root","password":"x"}'
#[cfg(test)]
mod live_tests {
    use crate::db::*;
    use tauri::ipc::Channel;

    fn open() -> DbConnectParams {
        serde_json::from_str(&std::env::var("BD_PROTECT_LIVE").expect("BD_PROTECT_LIVE")).unwrap()
    }

    async fn import(p: &DbConnectParams, db: &str, sql: &str, wipe: bool, keep_going: bool) -> Result<(), String> {
        let f = std::env::temp_dir().join(format!("bd-protect-{}-{}.sql", p.engine, std::process::id()));
        std::fs::write(&f, sql).unwrap();
        let r = db_import_file(
            p.clone(), f.display().to_string(), Some(db.into()), "protect".into(), keep_going, wipe, false, true, None, None,
            Channel::new(|_| Ok(())),
        )
        .await;
        std::fs::remove_file(&f).ok();
        r.and_then(|r| r.error.map_or(Ok(()), Err))
    }

    #[tokio::test]
    #[ignore]
    async fn protect_live() {
        let mut free = open();
        let my = matches!(free.engine.as_str(), "mysql" | "mariadb");
        let db = if free.engine == "sqlite" { "main" } else { "bdprotect" };
        if free.engine != "sqlite" {
            db_query(free.clone(), format!("CREATE DATABASE {db}"), None).await.unwrap();
            free.database = Some(db.into());
        }
        let run = |p: &DbConnectParams, s: &str| db_query_multi(p.clone(), s.into(), None, None);
        let count = |t: &'static str| {
            let p = free.clone();
            async move { db_query(p, format!("SELECT COUNT(*) FROM {t}"), None).await.unwrap().rows[0][0].clone().unwrap() }
        };
        run(&free, "CREATE TABLE users (id INT PRIMARY KEY, a INT); INSERT INTO users VALUES (1,1),(2,2)").await.map(|_| ()).unwrap();
        let mut p = free.clone();
        p.profile_id = Some("x".into());

        let mut bad = vec!["DROP TABLE users", "DELETE FROM users", "UPDATE users SET a=0", "SELECT 1; DROP TABLE IF EXISTS users"];
        if my {
            bad.extend(["DROP DATABASE bdprotect", "TRUNCATE users"]);
        }
        if p.engine != "sqlite" {
            bad.push("ALTER TABLE users DROP COLUMN a");
        }
        for s in bad {
            let e = run(&p, s).await.err().unwrap_or_else(|| panic!("ran: {s}"));
            assert!(e.contains("Protect data"), "{s}: {e}");
        }
        let one = |s: &str| vec![ExecStatement { sql: s.into(), values: vec![] }];
        assert!(db_exec_batch(p.clone(), one("DELETE FROM users"), Some(false)).await.unwrap_err().contains("Protect data"));
        assert!(db_exec_ddl(p.clone(), db.into(), vec!["DROP TABLE users".into()]).await.unwrap_err().contains("Protect data"));
        assert!(import(&p, db, "INSERT INTO users VALUES (8,8);", true, false).await.unwrap_err().contains("Protect data"));
        let dump = "DROP TABLE IF EXISTS fresh; CREATE TABLE fresh (id INT); DROP TABLE IF EXISTS users; CREATE TABLE users (id INT);";
        for keep_going in [false, true] {
            let e = import(&p, db, dump, false, keep_going).await.unwrap_err();
            assert!(e.contains("Protect data") && !e.contains("read file"), "{e}");
        }
        if my {
            db_tx_begin(p.clone(), "t".into()).await.unwrap();
            assert!(db_tx_exec("t".into(), "DELETE FROM users".into(), None, None).await.err().unwrap().contains("Protect data"));
            db_tx_exec("t".into(), "DELETE FROM users WHERE id=1".into(), None, None).await.map(|_| ()).unwrap();
            db_tx_rollback("t".into()).await.unwrap();
        }
        let sel = || vec![serde_json::from_str::<TableSel>(r#"{"table":"users","structure":true,"data":true}"#).unwrap()];
        let ch = || (Channel::new(|_| Ok(())), Channel::new(|_| Ok(())));
        let (a, b) = ch();
        let e = db_transfer(free.clone(), db.into(), p.clone(), db.into(), sel(), vec![], false, "tr".into(), a, b).await.err().unwrap();
        assert!(e.contains("Replacing existing tables"), "{e}");
        assert_eq!(count("users").await, "2");

        // Ordinary work, and tables that weren't there, are unaffected.
        run(&p, "DROP TABLE IF EXISTS nu; CREATE TABLE nu (id INT); INSERT INTO nu VALUES (1); DELETE FROM users WHERE id=2").await.map(|_| ()).unwrap();
        import(&p, db, "DROP TABLE IF EXISTS nu2; CREATE TABLE nu2 (id INT); INSERT INTO nu2 VALUES (1);", false, false).await.unwrap();
        assert_eq!(count("nu2").await, "1");
        if p.engine == "sqlite" {
            let rebuild = |cols: &str| {
                vec![
                    format!("CREATE TABLE \"users__balaudeck_new\" ({cols})"),
                    format!("INSERT INTO \"users__balaudeck_new\" ({cols}) SELECT {cols} FROM \"users\""),
                    "DROP TABLE \"users\"".to_string(),
                    "ALTER TABLE \"users__balaudeck_new\" RENAME TO \"users\"".to_string(),
                ]
            };
            assert!(db_exec_ddl(p.clone(), db.into(), rebuild("\"id\"")).await.unwrap_err().contains("DROP COLUMN"));
            db_exec_ddl(p.clone(), db.into(), rebuild("\"id\", \"a\"")).await.unwrap();
        }
        assert_eq!(count("users").await, "1");
        // Protection off: everything runs.
        run(&free, "DROP TABLE users; DROP TABLE nu").await.map(|_| ()).unwrap();
    }

    #[tokio::test]
    #[ignore]
    async fn protect_redis_live() {
        use crate::rediskv::redis_command;
        let free = open();
        let p = DbConnectParams { profile_id: Some("x".into()), ..free.clone() };
        let cmd = |s: &str| s.split(' ').map(String::from).collect::<Vec<_>>();
        redis_command(p.clone(), cmd("SET a 1")).await.unwrap();
        for s in ["FLUSHALL", "flushdb"] {
            assert!(redis_command(p.clone(), cmd(s)).await.unwrap_err().contains("Protect data"));
        }
        assert_eq!(redis_command(p.clone(), cmd("GET a")).await.unwrap(), "1");
        redis_command(free.clone(), cmd("FLUSHALL")).await.unwrap();
        assert_eq!(redis_command(p, cmd("DBSIZE")).await.unwrap(), "0");
    }
}
