//! MySQL/MariaDB client built on mysql_async.
//! Spike-quality for Fasa 0; grows into the full Fasa 5 implementation.

use futures_util::StreamExt;
use mysql_async::consts::ColumnType;
use mysql_async::prelude::*;
use mysql_async::{Column, Conn, Opts, OptsBuilder, Pool, Row, TxOpts, Value};
use once_cell::sync::Lazy;
use serde::{Deserialize, Serialize};
use std::collections::HashMap;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};
use tauri::ipc::Channel;
use tauri::AppHandle;

/// Cache of live connection pools, keyed by host/port/user/db, so queries on
/// the same connection reuse an open pool instead of reconnecting each time.
static POOLS: Lazy<Mutex<HashMap<String, Pool>>> = Lazy::new(|| Mutex::new(HashMap::new()));

fn pool_key(p: &DbConnectParams) -> String {
    use std::hash::{Hash, Hasher};
    // TLS settings are part of the identity: changing them must not reuse a
    // pool opened with the old ones.
    let mut h = std::collections::hash_map::DefaultHasher::new();
    (&p.ssl_mode, &p.ssl_ca, &p.ssl_cert, &p.tls_host).hash(&mut h);
    format!(
        "{}|{}|{}|{}|{:x}",
        p.host,
        p.port,
        p.user,
        p.database.as_deref().unwrap_or(""),
        h.finish()
    )
}

async fn get_pool(p: &DbConnectParams) -> Result<Pool, String> {
    // The app installs ring as rustls' process provider at startup (lib.rs);
    // a test process never runs that, and with both ring and aws-lc-rs in the
    // build rustls can't pick one itself — so live tests would panic.
    #[cfg(test)]
    let _ = rustls::crypto::ring::default_provider().install_default();
    let key = pool_key(p);
    if let Some(pool) = POOLS.lock().unwrap().get(&key) {
        return Ok(pool.clone());
    }
    let mode = crate::engines::pg::tls::Mode::parse(p.ssl_mode.as_deref())?;
    let opts = if mode == crate::engines::pg::tls::Mode::Prefer {
        // libpq-style "prefer": TLS when the server offers it, else plaintext.
        // Probe once per pool so every pooled connection uses the same choice.
        let tls = build_opts(p, mode)?;
        match Conn::new(tls.clone()).await {
            Ok(c) => {
                let _ = c.disconnect().await;
                tls
            }
            Err(e) if is_mysql_tls_error(&e) => build_opts(p, crate::engines::pg::tls::Mode::Disable)?,
            Err(e) => return Err(format!("connect failed: {e}")),
        }
    } else {
        build_opts(p, mode)?
    };
    let mut map = POOLS.lock().unwrap();
    let pool = map.entry(key).or_insert_with(|| Pool::new(opts)).clone();
    Ok(pool)
}

/// The server has no TLS, or the TLS handshake itself failed.
fn is_mysql_tls_error(e: &mysql_async::Error) -> bool {
    matches!(
        e,
        mysql_async::Error::Driver(mysql_async::DriverError::NoClientSslFlagFromServer)
            | mysql_async::Error::Io(_)
    )
}

/// Open manual-transaction sessions: a pooled connection pinned across several
/// user statements (BEGIN … COMMIT/ROLLBACK), keyed by a client-supplied id.
/// The inner tokio Mutex serializes statements on the one pinned connection.
static TX_SESSIONS: Lazy<Mutex<HashMap<String, TxSession>>> = Lazy::new(|| Mutex::new(HashMap::new()));

/// The pinned connection, and how it was opened (for the "Protect data" check).
type TxSession = (Arc<tokio::sync::Mutex<Conn>>, DbConnectParams);

/// Pause/cancel flags for a running export, looked up by export id.
pub(crate) struct JobCtl {
    pub(crate) cancelled: AtomicBool,
    pub(crate) paused: AtomicBool,
}
static JOBS: Lazy<Mutex<HashMap<String, Arc<JobCtl>>>> =
    Lazy::new(|| Mutex::new(HashMap::new()));

/// Register a pause/cancel-able job under `id`; the control entry is removed
/// when the returned guard drops.
pub(crate) fn register_job(id: &str) -> (Arc<JobCtl>, CtlGuard) {
    // A cancel that arrived before the job registered (the user hit Stop while
    // the invoke was still in flight) starts the job already cancelled.
    let pre = {
        let mut pc = PRE_CANCELLED.lock().unwrap();
        pc.retain(|_, at| at.elapsed() < Duration::from_secs(60));
        pc.remove(id).is_some()
    };
    let ctl = Arc::new(JobCtl {
        cancelled: AtomicBool::new(pre),
        paused: AtomicBool::new(false),
    });
    JOBS.lock().unwrap().insert(id.to_string(), ctl.clone());
    (ctl, CtlGuard(id.to_string()))
}

/// Cancels for job ids not registered (yet), kept briefly — see `register_job`.
static PRE_CANCELLED: Lazy<Mutex<HashMap<String, Instant>>> =
    Lazy::new(|| Mutex::new(HashMap::new()));

/// Run `fut`, but if the job is cancelled first, fire `cancel` (the engine's
/// server-side cancel) and give `fut` a few seconds to wind down so its
/// connection is left in a clean state (`grace`; zero drops it at once).
/// Returns the output (None if it never
/// finished) and whether the job was cancelled. Without a job it just awaits.
pub(crate) async fn race_cancel<F, C, CF>(
    fut: F,
    ctl: Option<&JobCtl>,
    cancel: C,
    grace: Duration,
) -> (Option<F::Output>, bool)
where
    F: std::future::Future,
    C: FnOnce() -> CF,
    CF: std::future::Future<Output = ()>,
{
    let Some(ctl) = ctl else {
        return (Some(fut.await), false);
    };
    tokio::pin!(fut);
    tokio::select! {
        biased;
        r = &mut fut => return (Some(r), false),
        _ = wait_cancelled(ctl) => {}
    }
    let _ = tokio::time::timeout(Duration::from_secs(5), cancel()).await;
    if grace.is_zero() {
        return (None, true);
    }
    match tokio::time::timeout(grace, &mut fut).await {
        Ok(r) => (Some(r), true),
        Err(_) => (None, true),
    }
}

/// `KILL QUERY <id>` from a separate connection: aborts the statement running
/// on connection `id` but leaves that connection (and any open transaction)
/// alive. Bounded so a dead network can't hang the Stop itself.
async fn kill_query(opts: Opts, id: u32) {
    let _ = tokio::time::timeout(Duration::from_secs(5), async {
        if let Ok(mut c) = Conn::new(opts).await {
            let _ = c.query_drop(format!("KILL QUERY {id}")).await;
            let _ = c.disconnect().await;
        }
    })
    .await;
}

/// Resolves once the job is cancelled (polled — the flag is a plain atomic).
pub(crate) async fn wait_cancelled(ctl: &JobCtl) {
    while !ctl.cancelled.load(Ordering::Relaxed) {
        tokio::time::sleep(Duration::from_millis(150)).await;
    }
}

/// Best effort `KILL CONNECTION` from a second connection, bounded so a dead
/// network can't hang the cancel itself.
/// Runs in the background so the cancel itself returns at once.
async fn kill_connection(pool: &Pool, id: u32) {
    let pool = pool.clone();
    tokio::spawn(async move {
        let _ = tokio::time::timeout(Duration::from_secs(10), async {
            if let Ok(mut c) = pool.get_conn().await {
                let _ = c.query_drop(format!("KILL CONNECTION {id}")).await;
            }
        })
        .await;
    });
}

/// Removes the export's control entry when the dump finishes (any exit path).
pub(crate) struct CtlGuard(String);
impl Drop for CtlGuard {
    fn drop(&mut self) {
        JOBS.lock().unwrap().remove(&self.0);
    }
}

/// Adaptive export throttle. Caps a streaming dump to a percentage of the
/// throughput the server actually delivers, by sleeping in proportion to the
/// time genuinely spent reading rows: `pct=100` never sleeps (full speed),
/// `pct=50` sleeps ≈ as long as it reads (≈half the server's rate), `pct=25`
/// sleeps three times the read time. Because the pause is proportional to
/// *measured* work — not a fixed rate — it self-tunes to whatever the connection
/// and server can deliver, needing no calibration query. While the dump sleeps,
/// its `SELECT` stalls on TCP flow control, so the server's scan pauses too and
/// frees I/O for other clients — that's what keeps the DB from getting swamped.
pub(crate) struct DumpThrottle {
    start: Instant,
    slept: Duration,
    /// Seconds to sleep per second actually spent reading, i.e. `1/f - 1`.
    ratio: f64,
}
impl DumpThrottle {
    pub(crate) fn new(pct: u8) -> Self {
        let f = f64::from(pct.clamp(1, 100)) / 100.0;
        DumpThrottle {
            start: Instant::now(),
            slept: Duration::ZERO,
            ratio: (1.0 / f) - 1.0,
        }
    }
    /// Call at row-batch checkpoints. Sleeps only once ≥5ms is owed, so timer
    /// granularity can't over-throttle a fast scan into a stutter of 1ms naps.
    pub(crate) async fn pace(&mut self) {
        if self.ratio <= 0.0 {
            return;
        }
        let active = self.start.elapsed().saturating_sub(self.slept);
        let target = active.mul_f64(self.ratio);
        if target > self.slept {
            let owed = target - self.slept;
            if owed >= Duration::from_millis(5) {
                tokio::time::sleep(owed).await;
                self.slept += owed;
            }
        }
    }
}

/// Progress messages streamed to the UI over a channel during a dump.
#[derive(Serialize, Clone)]
#[serde(tag = "kind", rename_all = "snake_case")]
pub enum DumpProgress {
    Start { tables: usize },
    Table { name: String, index: usize, total: usize, rows: u64 },
    Rows { written: u64, total: u64 },
    TableDone { name: String, rows: u64 },
    Done { tables: usize, rows: u64 },
    Cancelled { tables: usize, rows: u64 },
}

/// Flip a job's pause/cancel flags (called from the export/import dialog).
#[tauri::command]
pub fn db_job_control(job_id: String, action: String) -> Result<(), String> {
    if let Some(ctl) = JOBS.lock().unwrap().get(&job_id) {
        match action.as_str() {
            "cancel" => ctl.cancelled.store(true, Ordering::Relaxed),
            "pause" => ctl.paused.store(true, Ordering::Relaxed),
            "resume" => ctl.paused.store(false, Ordering::Relaxed),
            _ => {}
        }
    } else if action == "cancel" {
        PRE_CANCELLED.lock().unwrap().insert(job_id, Instant::now());
    }
    Ok(())
}

#[derive(Deserialize, Clone)]
pub struct DbConnectParams {
    /// Which engine to dispatch to. Defaults to "mysql" so pre-multi-engine
    /// frontend calls (and the existing MySQL path) keep working unchanged.
    #[serde(default = "crate::profiles::default_engine")]
    pub engine: String,
    pub host: String,
    pub port: u16,
    pub user: String,
    #[serde(default)]
    pub password: Option<String>,
    #[serde(default)]
    pub database: Option<String>,
    /// SQLite database file path (engine == "sqlite").
    #[serde(default)]
    pub file: Option<String>,
    /// When set, a missing password is pulled from the keychain for this profile.
    #[serde(default)]
    pub profile_id: Option<String>,
    /// S3-only: signing region; blank/None means "us-east-1".
    #[serde(default)]
    pub region: Option<String>,
    /// S3-only: path-style addressing (default true — MinIO/RustFS/IP endpoints).
    #[serde(default)]
    pub path_style: Option<bool>,
    /// S3-only: connect over HTTPS instead of plain HTTP (default false).
    #[serde(default)]
    pub tls: Option<bool>,
    /// Postgres, MySQL/MariaDB, SQL Server: libpq-style sslmode — "disable" | "prefer" (default) | "require"
    /// | "verify-ca" | "verify-full".
    #[serde(default)]
    pub ssl_mode: Option<String>,
    /// Extra trusted CA certificate(s), PEM text (libpq `sslrootcert`).
    #[serde(default)]
    pub ssl_ca: Option<String>,
    /// The real server host name to verify the certificate against when `host`
    /// is a local tunnel endpoint (127.0.0.1:<port>).
    #[serde(default)]
    pub tls_host: Option<String>,
    /// Postgres: client certificate chain, PEM (mutual TLS / `sslcert`).
    #[serde(default)]
    pub ssl_cert: Option<String>,
    /// Postgres: client private key, PEM (`sslkey`). Normally left out and read
    /// from the keychain via `profile_id` ("db:<id>:ssl_key").
    #[serde(default)]
    pub ssl_key: Option<String>,
}

#[derive(Serialize)]
pub struct QueryResult {
    pub columns: Vec<String>,
    /// Per-column flag: true for binary columns the grid must not edit as text.
    pub binary_cols: Vec<bool>,
    pub rows: Vec<Vec<Option<String>>>,
    pub rows_affected: u64,
    pub elapsed_ms: u128,
    /// True when more rows were available but the fetch stopped at `max_rows`.
    pub truncated: bool,
    /// When every column is a plain, unaliased column of ONE base table, these
    /// name that table so the grid can be edited even for a hand-written SELECT.
    /// None for joins, computed/aliased columns, or non-MySQL engines.
    pub source_db: Option<String>,
    pub source_table: Option<String>,
}

/// One statement's outcome in a multi-statement Run: the grid (flattened, so the
/// frontend sees the same `columns`/`rows`/`rows_affected`/`elapsed_ms` shape as
/// a plain query) plus the trimmed statement text for the execution summary.
#[derive(Serialize)]
pub struct StmtResult {
    pub statement: String,
    #[serde(flatten)]
    pub result: QueryResult,
    /// Set on the statement a Stop interrupted (its grid is empty).
    #[serde(skip_serializing_if = "std::ops::Not::not")]
    pub cancelled: bool,
    /// On the cancelled entry: how many statements after it never ran.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub not_run: Option<usize>,
}

impl StmtResult {
    fn done(statement: String, result: QueryResult) -> Self {
        StmtResult { statement, result, cancelled: false, not_run: None }
    }
    /// The entry for a statement a Stop interrupted (or never started).
    fn stopped(statement: String, started: Instant, not_run: usize) -> Self {
        StmtResult {
            statement,
            result: QueryResult {
                columns: vec![],
                binary_cols: vec![],
                rows: vec![],
                rows_affected: 0,
                elapsed_ms: started.elapsed().as_millis(),
                truncated: false,
                source_db: None,
                source_table: None,
            },
            cancelled: true,
            not_run: Some(not_run),
        }
    }
}

/// One-line, length-capped statement text for the Summary's Query column.
fn summarize_stmt(sql: &str) -> String {
    let one = sql.split_whitespace().collect::<Vec<_>>().join(" ");
    if one.chars().count() > 200 {
        one.chars().take(200).collect::<String>() + "…"
    } else {
        one
    }
}

/// Client TLS key: inline value, else the profile's keychain slot.
pub(crate) fn resolve_ssl_key(p: &DbConnectParams) -> Option<String> {
    if let Some(k) = p.ssl_key.as_ref().filter(|k| !k.trim().is_empty()) {
        return Some(k.clone());
    }
    let id = p.profile_id.as_ref()?;
    crate::profiles::get_secret("db", id, "ssl_key").ok().flatten().filter(|k| !k.trim().is_empty())
}

pub(crate) fn resolve_password(p: &DbConnectParams) -> String {
    if let Some(pw) = &p.password {
        if !pw.is_empty() {
            return pw.clone();
        }
    }
    if let Some(id) = &p.profile_id {
        if let Ok(Some(pw)) = crate::profiles::get_secret("db", id, "password") {
            return pw;
        }
    }
    String::new()
}

/// TLS options for MySQL/MariaDB, mapped from the libpq-style ssl mode:
/// prefer/require = encrypt without checking the certificate, verify-ca =
/// trusted chain, verify-full = trusted chain + host name.
fn mysql_ssl_opts(
    p: &DbConnectParams,
    mode: crate::engines::pg::tls::Mode,
) -> Result<Option<mysql_async::SslOpts>, String> {
    use crate::engines::pg::tls::{self, Mode};
    if mode == Mode::Disable {
        return Ok(None);
    }
    let mut o = mysql_async::SslOpts::default();
    if let Some(ca) = p.ssl_ca.as_deref().filter(|s| !s.trim().is_empty()) {
        tls::roots(Some(ca))?; // same PEM validation + messages as Postgres
        o = o.with_root_certs(vec![ca.as_bytes().to_vec().into()]);
    }
    let key = resolve_ssl_key(p);
    if tls::client_auth(p.ssl_cert.as_deref(), key.as_deref())?.is_some() {
        let cert = p.ssl_cert.clone().unwrap_or_default().into_bytes();
        let key = key.unwrap_or_default().into_bytes();
        o = o.with_client_identity(Some(mysql_async::ClientIdentity::new(cert.into(), key.into())));
    }
    match mode {
        Mode::Prefer | Mode::Require => {
            o = o.with_danger_accept_invalid_certs(true).with_danger_skip_domain_validation(true)
        }
        Mode::VerifyCa => o = o.with_danger_skip_domain_validation(true),
        Mode::VerifyFull | Mode::Disable => {}
    }
    // Tunnelled: check the certificate against the real server name, not 127.0.0.1.
    if let Some(h) = p.tls_host.as_deref().filter(|s| !s.trim().is_empty()) {
        o = o.with_danger_tls_hostname_override(Some(h.to_string()));
    }
    Ok(Some(o))
}

fn build_opts(p: &DbConnectParams, mode: crate::engines::pg::tls::Mode) -> Result<Opts, String> {
    let builder = OptsBuilder::default()
        .ip_or_hostname(p.host.clone())
        .tcp_port(p.port)
        .user(Some(p.user.clone()))
        .pass(Some(resolve_password(p)))
        .db_name(p.database.clone())
        // Most local/dev MySQL/MariaDB servers don't offer TLS; let it negotiate.
        .prefer_socket(false)
        // Report MATCHED (not just changed) rows from affected_rows(), so the data
        // editor can tell "row not found" (0) from "matched, value unchanged" (1).
        .client_found_rows(true)
        .ssl_opts(mysql_ssl_opts(p, mode)?);
    Ok(Opts::from(builder))
}

/// Whether a column holds binary data (BINARY/VARBINARY/BLOB/BIT/GEOMETRY), which
/// can't be safely round-tripped as a UTF-8 string in the grid editor.
fn col_is_binary(col: &Column) -> bool {
    match col.column_type() {
        ColumnType::MYSQL_TYPE_TINY_BLOB
        | ColumnType::MYSQL_TYPE_MEDIUM_BLOB
        | ColumnType::MYSQL_TYPE_LONG_BLOB
        | ColumnType::MYSQL_TYPE_BLOB
        | ColumnType::MYSQL_TYPE_VAR_STRING
        | ColumnType::MYSQL_TYPE_STRING
        | ColumnType::MYSQL_TYPE_VARCHAR => col.character_set() == 63, // 63 = binary collation
        ColumnType::MYSQL_TYPE_BIT | ColumnType::MYSQL_TYPE_GEOMETRY => true,
        _ => false,
    }
}

/// Render a MySQL value as a display string (NULL -> None).
fn value_to_string(v: &Value) -> Option<String> {
    match v {
        Value::NULL => None,
        Value::Bytes(b) => Some(String::from_utf8_lossy(b).into_owned()),
        Value::Int(i) => Some(i.to_string()),
        Value::UInt(u) => Some(u.to_string()),
        Value::Float(f) => Some(f.to_string()),
        Value::Double(d) => Some(d.to_string()),
        Value::Date(y, mo, d, h, mi, s, us) => Some(format!(
            "{y:04}-{mo:02}-{d:02} {h:02}:{mi:02}:{s:02}.{us:06}"
        )),
        Value::Time(neg, days, h, mi, s, us) => {
            let sign = if *neg { "-" } else { "" };
            Some(format!("{sign}{days}d {h:02}:{mi:02}:{s:02}.{us:06}"))
        }
    }
}

fn row_to_strings(row: &Row) -> Vec<Option<String>> {
    (0..row.len())
        .map(|i| row.as_ref(i).and_then(value_to_string))
        .collect()
}

/// Connect, run a single SQL statement, and return columns + rows.
/// Verifies the mysql_async path against the docker stack (Fasa 0 spike).
#[tauri::command]
pub async fn db_query(
    params: DbConnectParams,
    sql: String,
    max_rows: Option<usize>,
) -> Result<QueryResult, String> {
    crate::protect::check_sql(&params, [sql.as_str()]).await?;
    query_unguarded(&params, sql, max_rows).await
}

/// `db_query` without the "Protect data" check (which itself runs a query).
pub(crate) async fn query_unguarded(
    params: &DbConnectParams,
    sql: String,
    max_rows: Option<usize>,
) -> Result<QueryResult, String> {
    if crate::engines::handles(&params.engine) {
        return crate::engines::query(params, &sql, max_rows).await;
    }
    let pool = get_pool(params).await?;
    let mut conn = pool
        .get_conn()
        .await
        .map_err(|e| format!("connect failed: {e}"))?;
    let out = run_query_on_conn(&mut conn, sql, max_rows).await;
    // Return the connection to the pool (do not disconnect — the pool is reused).
    drop(conn);
    out
}

/// Run every `;`-separated statement in `sql` and return one result grid per
/// statement (non-SELECT statements yield an empty grid carrying rows_affected).
/// The whole batch runs on ONE MySQL/MariaDB connection so session state — SET
/// @vars, temp tables, USE — carries across statements. A statement that errors
/// stops the batch and its ordinal is reported. Used by the editor's Run so a
/// buffer of several statements executes as a script.
#[tauri::command]
pub async fn db_query_multi(
    params: DbConnectParams,
    sql: String,
    max_rows: Option<usize>,
    job_id: Option<String>,
) -> Result<Vec<StmtResult>, String> {
    let stmts = split_statements(&sql);
    if stmts.is_empty() {
        return Ok(Vec::new());
    }
    // The whole script up front, so a blocked statement stops it before any ran.
    crate::protect::check_sql(&params, [sql.as_str()]).await?;
    // With a job id the Run is stoppable (db_job_control "cancel"): the running
    // statement is cancelled on the server, later statements are skipped, and
    // the result lists what ran plus a `cancelled` entry for the stopped one.
    let job = job_id.as_deref().map(register_job);
    let ctl = job.as_ref().map(|(c, _)| c.as_ref());
    let total = stmts.len();
    let is_cancelled = || ctl.is_some_and(|c| c.cancelled.load(Ordering::Relaxed));
    if crate::engines::handles(&params.engine) {
        // pg/mssql/sqlite connect per call, so each statement runs on its own
        // connection — fine for editor scripts (session-local state isn't shared
        // across statements on these engines, matching their single-query path).
        let mut out = Vec::with_capacity(total);
        for (i, s) in stmts.iter().enumerate() {
            let started = Instant::now();
            if is_cancelled() {
                out.push(StmtResult::stopped(summarize_stmt(s), started, total - i - 1));
                break;
            }
            match crate::engines::query_ctl(&params, s, max_rows, ctl)
                .await
                .map_err(|e| format!("statement {}: {e}", i + 1))?
            {
                Some(result) => out.push(StmtResult::done(summarize_stmt(s), result)),
                None => {
                    out.push(StmtResult::stopped(summarize_stmt(s), started, total - i - 1));
                    break;
                }
            }
        }
        return Ok(out);
    }
    let pool = get_pool(&params).await?;
    let conn = race_cancel(pool.get_conn(), ctl, || async {}, Duration::ZERO).await;
    let mut conn = match conn {
        (Some(Ok(c)), false) => c,
        (Some(Err(e)), false) => return Err(format!("connect failed: {e}")),
        _ => return Ok(vec![StmtResult::stopped(summarize_stmt(&stmts[0]), Instant::now(), total - 1)]),
    };
    // CONNECTION_ID() of this session, from the handshake: the target of
    // KILL QUERY when the user hits Stop.
    let conn_id = conn.id();
    let opts = conn.opts().clone();
    let mut out = Vec::with_capacity(total);
    for (i, s) in stmts.into_iter().enumerate() {
        let statement = summarize_stmt(&s);
        let started = Instant::now();
        if is_cancelled() {
            out.push(StmtResult::stopped(statement, started, total - i - 1));
            break;
        }
        let (r, cancelled) = race_cancel(
            run_query_on_conn(&mut conn, s, max_rows),
            ctl,
            || kill_query(opts.clone(), conn_id),
            Duration::from_secs(5),
        )
        .await;
        if cancelled {
            if r.is_none() {
                // The statement never wound down after KILL QUERY: the session
                // is in an unknown state, so don't hand it back to the pool.
                kill_connection(&pool, conn_id).await;
                let _ = conn.disconnect().await;
            }
            out.push(StmtResult::stopped(statement, started, total - i - 1));
            return Ok(out);
        }
        match r.expect("finished without cancel") {
            Ok(result) => out.push(StmtResult::done(statement, result)),
            Err(e) => return Err(format!("statement {}: {e}", i + 1)),
        }
    }
    drop(conn);
    Ok(out)
}

/// Run one SQL statement on a specific (MySQL) connection and materialize its
/// result grid. Shared by the pooled one-shot `db_query` and the pinned
/// manual-transaction path, so both get identical column/row/source handling.
async fn run_query_on_conn(
    conn: &mut Conn,
    sql: String,
    max_rows: Option<usize>,
) -> Result<QueryResult, String> {
    let started = std::time::Instant::now();
    let mut result = conn
        .query_iter(sql)
        .await
        .map_err(|e| format!("query failed: {e}"))?;

    let cols = result.columns();
    let columns: Vec<String> = cols
        .as_ref()
        .map(|cs| cs.iter().map(|c| c.name_str().into_owned()).collect())
        .unwrap_or_default();
    let binary_cols: Vec<bool> = cols
        .as_ref()
        .map(|cs| cs.iter().map(col_is_binary).collect())
        .unwrap_or_default();

    // Editable-source detection: only when EVERY column is a plain, unaliased
    // column of one base table (no joins, no computed/aliased columns) — that
    // guarantees `columns` are the real column names in order, so the grid's
    // pk-based UPDATE/DELETE/INSERT target exactly that table.
    let source: Option<(String, String)> = cols.as_ref().and_then(|cs| {
        if cs.is_empty() {
            return None;
        }
        // (schema, org_table, query_alias). The alias (`table_str`) must also be
        // single: a self-join `FROM t e JOIN t m` gives both columns org_table=t
        // but different aliases e/m, and mixing their columns must NOT be treated
        // as one editable table (a pk UPDATE would hit the wrong row).
        let mut src: Option<(String, String, String)> = None;
        for c in cs.iter() {
            let ot = c.org_table_str();
            if ot.is_empty() || c.name_str() != c.org_name_str() {
                return None; // computed, or the displayed name differs from the real column
            }
            let sch = c.schema_str().into_owned();
            if sch.is_empty() {
                return None;
            }
            let t = ot.into_owned();
            let alias = c.table_str().into_owned();
            match &src {
                Some((d, tt, a)) if *d != sch || *tt != t || *a != alias => return None,
                None => src = Some((sch, t, alias)),
                _ => {}
            }
        }
        src.map(|(sch, t, _)| (sch, t))
    });
    let (source_db, source_table) = match source {
        Some((d, t)) => (Some(d), Some(t)),
        None => (None, None),
    };

    // Stream rows and stop once `max_rows` is reached, so a huge result set
    // never has to be fully buffered, serialized over IPC, or rendered.
    let cap = max_rows.unwrap_or(usize::MAX);
    let mut rows: Vec<Vec<Option<String>>> = Vec::new();
    let mut truncated = false;
    if let Some(mut stream) = result
        .stream::<Row>()
        .await
        .map_err(|e| format!("fetch failed: {e}"))?
    {
        while let Some(row) = stream.next().await {
            let row = row.map_err(|e| format!("fetch failed: {e}"))?;
            if rows.len() >= cap {
                truncated = true;
                break;
            }
            rows.push(row_to_strings(&row));
        }
    }
    drop(result);

    let rows_affected = conn.affected_rows();

    Ok(QueryResult {
        columns,
        binary_cols,
        rows,
        rows_affected,
        elapsed_ms: started.elapsed().as_millis(),
        truncated,
        source_db,
        source_table,
    })
}

/// Begin a manual transaction: pin a pooled connection and run START
/// TRANSACTION on it. The client supplies `session_id` (a UUID) to address the
/// follow-up exec/commit/rollback calls. MySQL/MariaDB only — other engines
/// route through `crate::engines`, which manages its own connections.
#[tauri::command]
pub async fn db_tx_begin(params: DbConnectParams, session_id: String) -> Result<(), String> {
    if crate::engines::handles(&params.engine) {
        return Err("Manual transactions are available for MySQL/MariaDB connections only.".into());
    }
    let pool = get_pool(&params).await?;
    let mut conn = pool
        .get_conn()
        .await
        .map_err(|e| format!("connect failed: {e}"))?;
    conn.query_drop("START TRANSACTION")
        .await
        .map_err(|e| format!("begin failed: {e}"))?;
    TX_SESSIONS
        .lock()
        .unwrap()
        .insert(session_id, (Arc::new(tokio::sync::Mutex::new(conn)), params));
    Ok(())
}

/// Run one statement inside an open manual transaction, on its pinned conn.
#[tauri::command]
pub async fn db_tx_exec(
    session_id: String,
    sql: String,
    max_rows: Option<usize>,
    job_id: Option<String>,
) -> Result<Vec<StmtResult>, String> {
    let (sess, mut params) = TX_SESSIONS
        .lock()
        .unwrap()
        .get(&session_id)
        .cloned()
        .ok_or_else(|| "no open transaction (it may have been committed or rolled back)".to_string())?;
    // An earlier USE may have moved this session: match a bare name anywhere.
    params.database = None;
    crate::protect::check_sql(&params, [sql.as_str()]).await?;
    let job = job_id.as_deref().map(register_job);
    let ctl = job.as_ref().map(|(c, _)| c.as_ref());
    let statement = summarize_stmt(&sql);
    let started = Instant::now();
    let mut conn = sess.lock().await;
    let (conn_id, opts) = (conn.id(), conn.opts().clone());
    // KILL QUERY stops only the statement: the transaction stays open, so the
    // user can still Commit or Roll back what ran before it.
    let (r, cancelled) = race_cancel(
        run_query_on_conn(&mut conn, sql, max_rows),
        ctl,
        || kill_query(opts.clone(), conn_id),
        Duration::from_secs(5),
    )
    .await;
    if cancelled {
        return Ok(vec![StmtResult::stopped(statement, started, 0)]);
    }
    Ok(vec![StmtResult::done(statement, r.expect("finished without cancel")?)])
}

/// Commit an open manual transaction and return its connection to the pool.
#[tauri::command]
pub async fn db_tx_commit(session_id: String) -> Result<(), String> {
    finish_tx(session_id, "COMMIT").await
}

/// Roll back an open manual transaction and return its connection to the pool.
#[tauri::command]
pub async fn db_tx_rollback(session_id: String) -> Result<(), String> {
    finish_tx(session_id, "ROLLBACK").await
}

/// Shared COMMIT/ROLLBACK: remove the session first (so no new statement can
/// join it), then run the verb on the pinned conn. Dropping the guard and the
/// Arc afterwards returns the connection to the pool.
async fn finish_tx(session_id: String, verb: &str) -> Result<(), String> {
    let (sess, _) = TX_SESSIONS
        .lock()
        .unwrap()
        .remove(&session_id)
        .ok_or_else(|| "no open transaction to finish".to_string())?;
    let mut conn = sess.lock().await;
    conn.query_drop(verb)
        .await
        .map_err(|e| format!("{} failed: {e}", verb.to_lowercase()))?;
    Ok(())
}

#[derive(Deserialize)]
pub struct ExecStatement {
    pub sql: String,
    pub values: Vec<Option<String>>,
}

/// Apply a batch of edits atomically. All statements run inside one transaction
/// on one connection; if `require_single` (the default for the grid row-editor),
/// each statement must match exactly one row (CLIENT_FOUND_ROWS makes affected_rows
/// = matched rows) or the whole batch is rolled back and nothing is saved. The
/// Import Wizard passes `require_single = false` so a `DELETE` (copy mode) or an
/// upsert that updates (affected_rows 2 on MySQL) is allowed. All data is bound as
/// positional parameters — never interpolated into the SQL — so cell contents can't
/// inject SQL. Returns affected/matched-rows per statement.
#[tauri::command]
pub async fn db_exec_batch(
    params: DbConnectParams,
    statements: Vec<ExecStatement>,
    require_single: Option<bool>,
) -> Result<Vec<u64>, String> {
    let strict = require_single.unwrap_or(true);
    crate::protect::check_sql(&params, statements.iter().map(|s| s.sql.as_str())).await?;
    if crate::engines::handles(&params.engine) {
        return crate::engines::exec_batch(&params, &statements, strict).await;
    }
    let pool = get_pool(&params).await?;
    let mut conn = pool
        .get_conn()
        .await
        .map_err(|e| format!("connect failed: {e}"))?;
    let mut tx = conn
        .start_transaction(TxOpts::default())
        .await
        .map_err(|e| format!("begin failed: {e}"))?;

    let mut affected = Vec::with_capacity(statements.len());
    for (i, st) in statements.iter().enumerate() {
        let bind: Vec<Value> = st
            .values
            .iter()
            .map(|o| match o {
                Some(s) => Value::Bytes(s.clone().into_bytes()),
                None => Value::NULL,
            })
            .collect();
        match tx.exec_iter(st.sql.as_str(), bind).await {
            Ok(res) => {
                let a = res.affected_rows();
                if let Err(e) = res.drop_result().await {
                    let _ = tx.rollback().await;
                    return Err(format!("statement {} failed: {e}", i + 1));
                }
                if strict && a != 1 {
                    let _ = tx.rollback().await;
                    return Err(format!(
                        "row {} matched {} rows (expected exactly 1) — nothing was saved",
                        i + 1,
                        a
                    ));
                }
                affected.push(a);
            }
            Err(e) => {
                let _ = tx.rollback().await;
                return Err(format!("statement {} failed: {e}", i + 1));
            }
        }
    }
    tx.commit().await.map_err(|e| format!("commit failed: {e}"))?;
    drop(conn);
    Ok(affected)
}

#[derive(Serialize)]
pub struct Routine {
    pub name: String,
    pub kind: String,
}

#[derive(Serialize)]
pub struct SchemaObjects {
    pub tables: Vec<String>,
    pub views: Vec<String>,
    pub routines: Vec<Routine>,
}

/// One column as introspected from an existing table, in the shape the designer
/// needs. `data_type` is the dialect's native type name (the frontend reverse-
/// maps it to a canonical designer type); `length` is "n" or "p,s" or "".
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ColumnInfo {
    pub name: String,
    pub data_type: String,
    pub length: String,
    pub nullable: bool,
    pub default: String,
    pub pk: bool,
    pub auto_increment: bool,
}

/// One foreign key with its name and referential actions (designer needs both,
/// unlike the lighter `ForeignKeyRef` used for grid click-through).
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct FkInfo {
    pub name: String,
    pub column: String,
    pub ref_table: String,
    pub ref_column: String,
    pub on_delete: String,
    pub on_update: String,
}

/// One non-primary index: its name, ordered columns, and uniqueness.
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct IndexInfo {
    pub name: String,
    pub columns: Vec<String>,
    pub unique: bool,
}

/// The full structure of an existing table, engine-aware. Drives the visual
/// designer's "Design" (edit) mode and Show-DDL reconstruction.
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct TableSchema {
    pub columns: Vec<ColumnInfo>,
    pub foreign_keys: Vec<FkInfo>,
    pub indexes: Vec<IndexInfo>,
}

/// A database account/role as listed in the user-management panel. `host` is the
/// MySQL account host (empty for pg roles / mssql principals).
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DbUser {
    pub name: String,
    pub host: String,
    pub is_role: bool,
    pub locked: bool,
    pub expired: bool,
}

/// Editable attributes of one account. Resource limits + SSL + expiry apply to
/// MySQL; the `is_*`/`can_*`/`valid_until` fields carry pg role attributes in the
/// same struct (0/false/"" when the engine doesn't use them).
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct UserAttributes {
    pub auth_plugin: String,
    pub require_ssl: String,
    pub max_queries_per_hour: i64,
    pub max_connections_per_hour: i64,
    pub max_updates_per_hour: i64,
    pub max_user_connections: i64,
    pub account_locked: bool,
    pub password_expired: bool,
    pub password_lifetime: Option<i64>,
    pub is_superuser: bool,
    pub can_create_db: bool,
    pub can_create_role: bool,
    pub can_login: bool,
    pub valid_until: Option<String>,
}

/// One account's full detail. `grants` are RAW grant statements (MySQL: SHOW
/// GRANTS rows verbatim; pg/mssql: reconstructed GRANT strings) which the
/// frontend parses into a privilege matrix — mirroring how the designer parses
/// native column types. `roles` are memberships resolved on the backend.
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct UserDetail {
    pub name: String,
    pub host: String,
    pub attributes: UserAttributes,
    pub grants: Vec<String>,
    pub roles: Vec<String>,
}

/// Introspect an existing table's columns, foreign keys, and indexes. Non-MySQL
/// engines each read their native catalogs; MySQL/MariaDB use SHOW + I_S.
#[tauri::command]
pub async fn db_table_schema(
    params: DbConnectParams,
    database: String,
    table: String,
) -> Result<TableSchema, String> {
    if crate::engines::handles(&params.engine) {
        return crate::engines::table_schema(&params, &database, &table).await;
    }
    mysql_table_schema(&params, &database, &table).await
}

/// MySQL/MariaDB table introspection via `information_schema` (columns + key
/// usage + statistics), matching what the designer previously did frontend-side.
async fn mysql_table_schema(
    params: &DbConnectParams,
    database: &str,
    table: &str,
) -> Result<TableSchema, String> {
    let pool = get_pool(params).await?;
    let mut conn = pool
        .get_conn()
        .await
        .map_err(|e| format!("connect failed: {e}"))?;
    let db = database.replace('\'', "''");
    let tb = table.replace('\'', "''");

    let col_rows: Vec<Row> = conn
        .query_iter(format!(
            "SELECT COLUMN_NAME, DATA_TYPE, \
                    COALESCE(CASE WHEN CHARACTER_MAXIMUM_LENGTH IS NOT NULL \
                        THEN CAST(CHARACTER_MAXIMUM_LENGTH AS CHAR) \
                        WHEN NUMERIC_PRECISION IS NOT NULL AND DATA_TYPE IN ('decimal','numeric') \
                        THEN CONCAT(NUMERIC_PRECISION, ',', COALESCE(NUMERIC_SCALE,0)) \
                        ELSE '' END, '') AS len, \
                    IS_NULLABLE, COALESCE(COLUMN_DEFAULT,'') AS dflt, \
                    COLUMN_KEY, EXTRA, COLUMN_TYPE \
             FROM information_schema.COLUMNS \
             WHERE TABLE_SCHEMA='{db}' AND TABLE_NAME='{tb}' ORDER BY ORDINAL_POSITION"
        ))
        .await
        .map_err(|e| format!("columns failed: {e}"))?
        .collect()
        .await
        .map_err(|e| format!("columns failed: {e}"))?;
    let mut columns = Vec::new();
    for r in &col_rows {
        let name: String = r.get(0).unwrap_or_default();
        let data_type: String = r.get(1).unwrap_or_default();
        let mut length: String = r.get(2).unwrap_or_default();
        // Unsigned is carried on COLUMN_TYPE (e.g. "bigint(20) unsigned").
        let column_type: String = r.get(7).unwrap_or_default();
        let data_type = if column_type.to_lowercase().contains("unsigned") {
            format!("{data_type} unsigned")
        } else {
            data_type
        };
        if length.is_empty() {
            // Fall back to a length embedded in COLUMN_TYPE, e.g. varchar(255).
            if let (Some(a), Some(b)) = (column_type.find('('), column_type.find(')')) {
                if b > a + 1 {
                    length = column_type[a + 1..b].to_string();
                }
            }
        }
        let nullable = r.get::<String, _>(3).unwrap_or_default().eq_ignore_ascii_case("YES");
        let default: String = r.get(4).unwrap_or_default();
        let key: String = r.get(5).unwrap_or_default();
        let extra: String = r.get(6).unwrap_or_default();
        columns.push(ColumnInfo {
            name,
            data_type,
            length,
            nullable,
            default,
            pk: key.eq_ignore_ascii_case("PRI"),
            auto_increment: extra.to_lowercase().contains("auto_increment"),
        });
    }

    let fk_rows: Vec<Row> = conn
        .query_iter(format!(
            "SELECT k.CONSTRAINT_NAME, k.COLUMN_NAME, k.REFERENCED_TABLE_NAME, \
                    k.REFERENCED_COLUMN_NAME, r.DELETE_RULE, r.UPDATE_RULE \
             FROM information_schema.KEY_COLUMN_USAGE k \
             JOIN information_schema.REFERENTIAL_CONSTRAINTS r \
               ON r.CONSTRAINT_SCHEMA=k.TABLE_SCHEMA AND r.CONSTRAINT_NAME=k.CONSTRAINT_NAME \
             WHERE k.TABLE_SCHEMA='{db}' AND k.TABLE_NAME='{tb}' \
               AND k.REFERENCED_TABLE_NAME IS NOT NULL ORDER BY k.CONSTRAINT_NAME, k.ORDINAL_POSITION"
        ))
        .await
        .map_err(|e| format!("foreign keys failed: {e}"))?
        .collect()
        .await
        .map_err(|e| format!("foreign keys failed: {e}"))?;
    let foreign_keys = fk_rows
        .iter()
        .map(|r| FkInfo {
            name: r.get(0).unwrap_or_default(),
            column: r.get(1).unwrap_or_default(),
            ref_table: r.get(2).unwrap_or_default(),
            ref_column: r.get(3).unwrap_or_default(),
            on_delete: r.get(4).unwrap_or_default(),
            on_update: r.get(5).unwrap_or_default(),
        })
        .collect();

    let idx_rows: Vec<Row> = conn
        .query_iter(format!(
            "SELECT INDEX_NAME, COLUMN_NAME, NON_UNIQUE FROM information_schema.STATISTICS \
             WHERE TABLE_SCHEMA='{db}' AND TABLE_NAME='{tb}' AND INDEX_NAME<>'PRIMARY' \
             ORDER BY INDEX_NAME, SEQ_IN_INDEX"
        ))
        .await
        .map_err(|e| format!("indexes failed: {e}"))?
        .collect()
        .await
        .map_err(|e| format!("indexes failed: {e}"))?;
    let indexes = group_indexes(idx_rows.iter().map(|r| {
        (
            r.get::<String, _>(0).unwrap_or_default(),
            r.get::<String, _>(1).unwrap_or_default(),
            r.get::<i64, _>(2).unwrap_or(1) == 0,
        )
    }));

    Ok(TableSchema {
        columns,
        foreign_keys,
        indexes,
    })
}

/// Fold ordered `(index_name, column, unique)` rows into `IndexInfo`s, preserving
/// first-seen index order and per-index column order. Shared by all engines.
pub(crate) fn group_indexes(
    rows: impl IntoIterator<Item = (String, String, bool)>,
) -> Vec<IndexInfo> {
    let mut order: Vec<String> = Vec::new();
    let mut map: std::collections::HashMap<String, IndexInfo> = std::collections::HashMap::new();
    for (name, col, unique) in rows {
        if name.is_empty() || col.is_empty() {
            continue;
        }
        let e = map.entry(name.clone()).or_insert_with(|| {
            order.push(name.clone());
            IndexInfo {
                name: name.clone(),
                columns: Vec::new(),
                unique,
            }
        });
        e.columns.push(col);
    }
    order
        .into_iter()
        .filter_map(|n| map.remove(&n))
        .collect()
}

// ---- User / privilege management --------------------------------------------

/// True for a MySQL 'Y'/'1' flag (ENUM('Y','N') columns or a boolean expression).
fn um_truthy(v: Option<String>) -> bool {
    matches!(v.as_deref().map(str::trim), Some("Y") | Some("y") | Some("1"))
}

/// Column names present on `mysql.user` (lowercased). The account SELECTs project
/// only columns that exist so they stay valid across MySQL 5.6/5.7/8 + MariaDB
/// (whose `mysql.user` is a view over `mysql.global_priv` with a different set).
async fn mysql_user_columns(conn: &mut mysql_async::Conn) -> std::collections::HashSet<String> {
    let rows: Vec<Row> = match conn
        .query_iter(
            "SELECT COLUMN_NAME FROM information_schema.COLUMNS \
             WHERE TABLE_SCHEMA='mysql' AND TABLE_NAME='user'",
        )
        .await
    {
        Ok(mut q) => q.collect().await.unwrap_or_default(),
        Err(_) => Vec::new(),
    };
    rows.iter()
        .filter_map(|r| r.get::<String, _>(0))
        .map(|s| s.to_lowercase())
        .collect()
}

/// List MySQL/MariaDB accounts. Roles are detected via the MariaDB `is_role`
/// column, or (MySQL 8) membership as a grantor in `mysql.role_edges`.
async fn mysql_list_users(params: &DbConnectParams) -> Result<Vec<DbUser>, String> {
    let pool = get_pool(params).await?;
    let mut conn = pool
        .get_conn()
        .await
        .map_err(|e| format!("connect failed: {e}"))?;
    let have = mysql_user_columns(&mut conn).await;
    let has = |c: &str| have.contains(c);
    let locked = if has("account_locked") { "account_locked" } else { "'N'" };
    let expired = if has("password_expired") { "password_expired" } else { "'N'" };
    let is_role = if has("is_role") { "is_role" } else { "'N'" };
    let sql = format!(
        "SELECT User, Host, {locked} AS l, {expired} AS e, {is_role} AS r \
         FROM mysql.user ORDER BY User, Host"
    );
    let rows: Vec<Row> = conn
        .query_iter(sql)
        .await
        .map_err(|e| format!("list users failed: {e}"))?
        .collect()
        .await
        .map_err(|e| format!("list users failed: {e}"))?;

    // MySQL 8: a role appears as a grantor (FROM_*) in mysql.role_edges.
    let mut mysql8_roles: std::collections::HashSet<(String, String)> =
        std::collections::HashSet::new();
    if !has("is_role") {
        if let Ok(mut q) = conn
            .query_iter("SELECT DISTINCT FROM_USER, FROM_HOST FROM mysql.role_edges")
            .await
        {
            if let Ok(re) = q.collect::<Row>().await {
                for r in &re {
                    mysql8_roles
                        .insert((r.get(0).unwrap_or_default(), r.get(1).unwrap_or_default()));
                }
            }
        }
    }

    Ok(rows
        .iter()
        .map(|r| {
            let name: String = r.get(0).unwrap_or_default();
            let host: String = r.get(1).unwrap_or_default();
            let is_role = if has("is_role") {
                um_truthy(r.get(4))
            } else {
                mysql8_roles.contains(&(name.clone(), host.clone()))
            };
            DbUser {
                is_role,
                locked: um_truthy(r.get(2)),
                expired: um_truthy(r.get(3)),
                name,
                host,
            }
        })
        .collect())
}

/// One MySQL/MariaDB account's attributes + SHOW GRANTS output.
async fn mysql_user_detail(
    params: &DbConnectParams,
    user: &str,
    host: &str,
) -> Result<UserDetail, String> {
    let pool = get_pool(params).await?;
    let mut conn = pool
        .get_conn()
        .await
        .map_err(|e| format!("connect failed: {e}"))?;
    let have = mysql_user_columns(&mut conn).await;
    let col = |c: &str, fallback: &str| {
        if have.contains(c) {
            c.to_string()
        } else {
            fallback.to_string()
        }
    };
    let u = user.replace('\'', "''");
    let h = host.replace('\'', "''");
    let sql = format!(
        "SELECT {plugin} AS plugin, {ssl} AS ssl_type, {mq} AS mq, {mc} AS mc, {mu} AS mu, \
                {muc} AS muc, {locked} AS l, {expired} AS e, {lifetime} AS lt \
         FROM mysql.user WHERE User='{u}' AND Host='{h}'",
        plugin = col("plugin", "''"),
        ssl = col("ssl_type", "''"),
        mq = col("max_questions", "0"),
        mc = col("max_connections", "0"),
        mu = col("max_updates", "0"),
        muc = col("max_user_connections", "0"),
        locked = col("account_locked", "'N'"),
        expired = col("password_expired", "'N'"),
        lifetime = col("password_lifetime", "NULL"),
    );
    let rows: Vec<Row> = conn
        .query_iter(sql)
        .await
        .map_err(|e| format!("user detail failed: {e}"))?
        .collect()
        .await
        .map_err(|e| format!("user detail failed: {e}"))?;
    let r = rows
        .first()
        .ok_or_else(|| format!("user '{user}'@'{host}' not found"))?;
    let attributes = UserAttributes {
        auth_plugin: r.get(0).unwrap_or_default(),
        require_ssl: r.get(1).unwrap_or_default(),
        max_queries_per_hour: r.get(2).unwrap_or(0),
        max_connections_per_hour: r.get(3).unwrap_or(0),
        max_updates_per_hour: r.get(4).unwrap_or(0),
        max_user_connections: r.get(5).unwrap_or(0),
        account_locked: um_truthy(r.get(6)),
        password_expired: um_truthy(r.get(7)),
        password_lifetime: r.get::<Option<i64>, _>(8).flatten(),
        is_superuser: false,
        can_create_db: false,
        can_create_role: false,
        can_login: true,
        valid_until: None,
    };
    let grant_rows: Vec<Row> = conn
        .query_iter(format!("SHOW GRANTS FOR '{u}'@'{h}'"))
        .await
        .map_err(|e| format!("show grants failed: {e}"))?
        .collect()
        .await
        .map_err(|e| format!("show grants failed: {e}"))?;
    let grants: Vec<String> = grant_rows
        .iter()
        .filter_map(|r| r.get::<String, _>(0))
        .collect();
    Ok(UserDetail {
        name: user.to_string(),
        host: host.to_string(),
        attributes,
        grants,
        roles: Vec::new(),
    })
}

/// List database accounts/roles, engine-aware. Powers the user-management panel.
#[tauri::command]
pub async fn db_list_users(params: DbConnectParams) -> Result<Vec<DbUser>, String> {
    if crate::engines::handles(&params.engine) {
        return crate::engines::list_users(&params).await;
    }
    mysql_list_users(&params).await
}

/// One account's attributes + grants + role memberships, engine-aware.
#[tauri::command]
pub async fn db_user_detail(
    params: DbConnectParams,
    user: String,
    host: String,
) -> Result<UserDetail, String> {
    if crate::engines::handles(&params.engine) {
        return crate::engines::user_detail(&params, &user, &host).await;
    }
    mysql_user_detail(&params, &user, &host).await
}

/// Run account-management statements (CREATE/ALTER/DROP USER, GRANT/REVOKE),
/// engine-aware. MySQL/MariaDB account DDL each auto-commits and CREATE/DROP USER
/// cannot be rolled back, so the MySQL path runs SEQUENTIALLY with no transaction,
/// stopping on the first error (and reporting which statement failed). pg wraps in
/// a transaction; mssql runs sequentially across master/db scopes.
#[tauri::command]
pub async fn db_exec_user_sql(
    params: DbConnectParams,
    statements: Vec<String>,
) -> Result<(), String> {
    if statements.is_empty() {
        return Ok(());
    }
    crate::protect::check_sql(&params, statements.iter().map(String::as_str)).await?;
    if crate::engines::handles(&params.engine) {
        return crate::engines::exec_user_sql(&params, &statements).await;
    }
    let pool = get_pool(&params).await?;
    let mut conn = pool
        .get_conn()
        .await
        .map_err(|e| format!("connect failed: {e}"))?;
    for (i, sql) in statements.iter().enumerate() {
        conn.query_drop(sql)
            .await
            .map_err(|e| format!("statement {} failed: {e}", i + 1))?;
    }
    Ok(())
}

/// List a database's objects, categorized: base tables, views, and routines
/// (stored functions + procedures).
#[tauri::command]
pub async fn db_schema_objects(
    params: DbConnectParams,
    database: String,
) -> Result<SchemaObjects, String> {
    if crate::engines::handles(&params.engine) {
        return crate::engines::schema_objects(&params, &database).await;
    }
    let pool = get_pool(&params).await?;
    let mut conn = pool
        .get_conn()
        .await
        .map_err(|e| format!("connect failed: {e}"))?;

    let mut tables = Vec::new();
    let mut views = Vec::new();
    let trows: Vec<Row> = conn
        .query_iter(format!("SHOW FULL TABLES FROM `{database}`"))
        .await
        .map_err(|e| format!("list tables failed: {e}"))?
        .collect()
        .await
        .map_err(|e| format!("list tables failed: {e}"))?;
    for r in &trows {
        if let Some(name) = r.as_ref(0).and_then(value_to_string) {
            let kind = r.as_ref(1).and_then(value_to_string).unwrap_or_default();
            if kind.eq_ignore_ascii_case("VIEW") {
                views.push(name);
            } else {
                tables.push(name);
            }
        }
    }

    let mut routines = Vec::new();
    let rrows: Vec<Row> = conn
        .query_iter(format!(
            "SELECT ROUTINE_NAME, ROUTINE_TYPE FROM information_schema.ROUTINES \
             WHERE ROUTINE_SCHEMA = '{}' ORDER BY ROUTINE_NAME",
            database.replace('\'', "''")
        ))
        .await
        .map_err(|e| format!("list routines failed: {e}"))?
        .collect()
        .await
        .map_err(|e| format!("list routines failed: {e}"))?;
    for r in &rrows {
        if let Some(name) = r.as_ref(0).and_then(value_to_string) {
            let kind = r
                .as_ref(1)
                .and_then(value_to_string)
                .unwrap_or_else(|| "FUNCTION".into());
            routines.push(Routine { name, kind });
        }
    }

    Ok(SchemaObjects {
        tables,
        views,
        routines,
    })
}

/// Close and drop the cached pool for a connection (called on disconnect).
#[tauri::command]
pub async fn db_disconnect(params: DbConnectParams) -> Result<(), String> {
    // The alt engines connect per-call (no pool to close).
    if crate::engines::handles(&params.engine) {
        return Ok(());
    }
    let key = pool_key(&params);
    let pool = POOLS.lock().unwrap().remove(&key);
    if let Some(pool) = pool {
        let _ = pool.disconnect().await;
    }
    Ok(())
}

/// List the server's databases, engine-aware. Replaces the frontend's hardcoded
/// `SHOW DATABASES` so the schema tree works across engines.
#[tauri::command]
pub async fn db_list_databases(params: DbConnectParams) -> Result<Vec<String>, String> {
    if crate::engines::handles(&params.engine) {
        return crate::engines::list_databases(&params).await;
    }
    let pool = get_pool(&params).await?;
    let mut conn = pool
        .get_conn()
        .await
        .map_err(|e| format!("connect failed: {e}"))?;
    let rows: Vec<Row> = conn
        .query_iter("SHOW DATABASES")
        .await
        .map_err(|e| format!("list databases failed: {e}"))?
        .collect()
        .await
        .map_err(|e| format!("list databases failed: {e}"))?;
    Ok(rows
        .iter()
        .filter_map(|r| r.as_ref(0).and_then(value_to_string))
        .collect())
}

/// The primary-key columns of a table (ordered), engine-aware. Enables the grid
/// row-editor: no PK => the grid stays read-only.
#[tauri::command]
pub async fn db_primary_key(
    params: DbConnectParams,
    database: String,
    table: String,
) -> Result<Vec<String>, String> {
    if crate::engines::handles(&params.engine) {
        return crate::engines::primary_key(&params, &database, &table).await;
    }
    let pool = get_pool(&params).await?;
    let mut conn = pool
        .get_conn()
        .await
        .map_err(|e| format!("connect failed: {e}"))?;
    let db = database.replace('`', "``");
    let tb = table.replace('`', "``");
    let rows: Vec<Row> = conn
        .query_iter(format!("SHOW KEYS FROM `{db}`.`{tb}` WHERE Key_name = 'PRIMARY'"))
        .await
        .map_err(|e| format!("primary key failed: {e}"))?
        .collect()
        .await
        .map_err(|e| format!("primary key failed: {e}"))?;
    let mut pks: Vec<(i64, String)> = Vec::new();
    for r in &rows {
        let name: Option<String> = r.get("Column_name");
        let seq: Option<i64> = r.get("Seq_in_index");
        if let Some(name) = name {
            pks.push((seq.unwrap_or(0), name));
        }
    }
    pks.sort_by_key(|(s, _)| *s);
    Ok(pks.into_iter().map(|(_, n)| n).collect())
}

/// One outgoing foreign key of a table: which local `column` points at which
/// (`ref_table`, `ref_column`). Serialised camelCase to match the frontend's
/// `FkRef`. Powers grid cell click-through to the referenced row.
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ForeignKeyRef {
    pub column: String,
    pub ref_table: String,
    pub ref_column: String,
}

/// Outgoing foreign keys of a table, engine-aware. Non-MySQL engines delegate to
/// their `engines::foreign_keys` (which connects to the browsed database);
/// MySQL/MariaDB read `information_schema.KEY_COLUMN_USAGE` directly. Best-effort:
/// on any engine a missing/failed lookup simply yields no FK links.
#[tauri::command]
pub async fn db_foreign_keys(
    params: DbConnectParams,
    database: String,
    table: String,
) -> Result<Vec<ForeignKeyRef>, String> {
    if crate::engines::handles(&params.engine) {
        return crate::engines::foreign_keys(&params, &database, &table).await;
    }
    let pool = get_pool(&params).await?;
    let mut conn = pool
        .get_conn()
        .await
        .map_err(|e| format!("connect failed: {e}"))?;
    let db = database.replace('\'', "''");
    let tb = table.replace('\'', "''");
    let sql = format!(
        "SELECT k.COLUMN_NAME, k.REFERENCED_TABLE_NAME, k.REFERENCED_COLUMN_NAME \
         FROM information_schema.KEY_COLUMN_USAGE k \
         WHERE k.TABLE_SCHEMA = '{db}' AND k.TABLE_NAME = '{tb}' \
           AND k.REFERENCED_TABLE_NAME IS NOT NULL \
         ORDER BY k.ORDINAL_POSITION"
    );
    let rows: Vec<Row> = conn
        .query_iter(sql)
        .await
        .map_err(|e| format!("foreign keys failed: {e}"))?
        .collect()
        .await
        .map_err(|e| format!("foreign keys failed: {e}"))?;
    Ok(rows
        .iter()
        .filter_map(|r| {
            let column: Option<String> = r.get(0);
            let ref_table: Option<String> = r.get(1);
            let ref_column: Option<String> = r.get(2);
            match (column, ref_table, ref_column) {
                (Some(column), Some(ref_table), Some(ref_column))
                    if !column.is_empty() && !ref_table.is_empty() && !ref_column.is_empty() =>
                {
                    Some(ForeignKeyRef {
                        column,
                        ref_table,
                        ref_column,
                    })
                }
                _ => None,
            }
        })
        .collect())
}

/// Run a list of DDL statements in one transaction against the browsed database.
/// Powers the visual table designer's Save (CREATE / ALTER / DROP, and SQLite's
/// multi-statement table-rebuild). Non-MySQL engines delegate to
/// `engines::exec_ddl`; MySQL/MariaDB run them on one pooled connection (its DDL
/// auto-commits, so the transaction is best-effort there).
#[tauri::command]
pub async fn db_exec_ddl(
    params: DbConnectParams,
    database: String,
    statements: Vec<String>,
) -> Result<(), String> {
    if statements.is_empty() {
        return Ok(());
    }
    crate::protect::check_ddl(&params, &database, &statements).await?;
    if crate::engines::handles(&params.engine) {
        return crate::engines::exec_ddl(&params, &database, &statements).await;
    }
    let pool = get_pool(&params).await?;
    let mut conn = pool
        .get_conn()
        .await
        .map_err(|e| format!("connect failed: {e}"))?;
    conn.query_drop("START TRANSACTION")
        .await
        .map_err(|e| format!("begin failed: {e}"))?;
    for (i, sql) in statements.iter().enumerate() {
        if let Err(e) = conn.query_drop(sql).await {
            conn.query_drop("ROLLBACK").await.ok();
            return Err(format!("statement {} failed: {e}", i + 1));
        }
    }
    conn.query_drop("COMMIT")
        .await
        .map_err(|e| format!("commit failed: {e}"))
}

/// Render a value as a SQL literal for INSERT statements (with escaping).
fn sql_literal(v: &Value) -> String {
    match v {
        Value::NULL => "NULL".to_string(),
        Value::Int(i) => i.to_string(),
        Value::UInt(u) => u.to_string(),
        Value::Float(f) => f.to_string(),
        Value::Double(d) => d.to_string(),
        Value::Bytes(b) => {
            let s = String::from_utf8_lossy(b);
            let mut out = String::with_capacity(s.len() + 2);
            out.push('\'');
            for ch in s.chars() {
                match ch {
                    '\'' => out.push_str("\\'"),
                    '\\' => out.push_str("\\\\"),
                    '\n' => out.push_str("\\n"),
                    '\r' => out.push_str("\\r"),
                    '\0' => out.push_str("\\0"),
                    _ => out.push(ch),
                }
            }
            out.push('\'');
            out
        }
        Value::Date(y, mo, d, h, mi, s, _us) => {
            format!("'{y:04}-{mo:02}-{d:02} {h:02}:{mi:02}:{s:02}'")
        }
        Value::Time(neg, days, h, mi, s, _us) => {
            let sign = if *neg { "-" } else { "" };
            let total_h = (*days) * 24 + *h as u32;
            format!("'{sign}{total_h:02}:{mi:02}:{s:02}'")
        }
    }
}

/// Split a SQL script into statements on the active delimiter (`;` by default),
/// ignoring the delimiter inside quotes and comments (`-- `, `#`, `/* */`). A
/// `DELIMITER <token>` line (as mysqldump wraps routine/trigger bodies, whose
/// `BEGIN … END` carries interior `;`) changes the terminator and is not itself
/// emitted — so routine dumps split correctly.
///
/// The whole-string implementation, used by the editor's multi-statement Run
/// (`db_query_multi`) and as the test oracle for the incremental
/// [`crate::sql_import::Splitter`] used by large streaming imports, whose output
/// is asserted byte-for-byte identical to this in `sql_import`'s tests.
pub(crate) fn split_statements(sql: &str) -> Vec<String> {
    // Byte scan (delimiters are ASCII; multi-byte UTF-8 bytes are all >= 0x80
    // and never match), slicing whole statements instead of copying per char.
    let b = sql.as_bytes();
    let n = b.len();
    let mut i = 0;
    let mut start = 0;
    let mut out = Vec::new();
    let mut delim: Vec<u8> = vec![b';'];
    // True while `sql[start..i]` is all whitespace: a DELIMITER directive stands
    // alone at a statement start, so we only look for it there.
    let mut blank = true;
    while i < n {
        let c = b[i];
        // `DELIMITER <token>` — set the terminator, emit nothing. Only at a blank
        // start, and only when a real token follows (so it can't fire inside SQL).
        if blank
            && (c | 0x20) == b'd'
            && b.len() - i >= 9
            && b[i..i + 9].eq_ignore_ascii_case(b"DELIMITER")
            && matches!(b.get(i + 9), Some(b' ') | Some(b'\t'))
        {
            let mut j = i + 9;
            while j < n && (b[j] == b' ' || b[j] == b'\t') {
                j += 1;
            }
            let ts = j;
            while j < n && b[j] != b'\n' && b[j] != b'\r' {
                j += 1;
            }
            let tok = sql[ts..j].trim();
            if !tok.is_empty() {
                delim = tok.as_bytes().to_vec();
            }
            while j < n && b[j] != b'\n' {
                j += 1;
            }
            if j < n {
                j += 1; // consume the newline
            }
            i = j;
            start = j;
            blank = true;
            continue;
        }
        if (c == b'-' && i + 1 < n && b[i + 1] == b'-') || c == b'#' {
            blank = false;
            while i < n && b[i] != b'\n' {
                i += 1;
            }
            continue;
        }
        if c == b'/' && i + 1 < n && b[i + 1] == b'*' {
            blank = false;
            i += 2;
            while i + 1 < n && !(b[i] == b'*' && b[i + 1] == b'/') {
                i += 1;
            }
            i = (i + 2).min(n);
            continue;
        }
        if c == b'\'' || c == b'"' || c == b'`' {
            blank = false;
            let q = c;
            i += 1;
            while i < n {
                if b[i] == b'\\' && i + 1 < n {
                    i += 2;
                    continue;
                }
                if b[i] == q {
                    if i + 1 < n && b[i + 1] == q {
                        i += 2;
                        continue;
                    }
                    i += 1;
                    break;
                }
                i += 1;
            }
            continue;
        }
        // The active statement terminator (the default `;` or a DELIMITER token).
        if b[i..].starts_with(&delim) {
            let stmt = sql[start..i].trim();
            if !stmt.is_empty() {
                out.push(stmt.to_string());
            }
            i += delim.len();
            start = i;
            blank = true;
            continue;
        }
        if !c.is_ascii_whitespace() {
            blank = false;
        }
        i += 1;
    }
    let stmt = sql[start..n].trim();
    if !stmt.is_empty() {
        out.push(stmt.to_string());
    }
    out
}

/// Optional S3 destination for `db_dump`: the finished dump is uploaded to
/// `bucket`/`key` on this S3 connection instead of staying at the local path.
#[derive(Deserialize)]
pub struct DumpS3Target {
    /// The S3 connection (engine "s3": endpoint, credentials, region, …).
    pub params: DbConnectParams,
    pub bucket: String,
    pub key: String,
    /// When set, the upload streams `transfer://progress` events under this
    /// id and honors `transfer_cancel`.
    #[serde(default)]
    pub transfer_job_id: Option<String>,
}

/// Removes the staged dump file when an S3-targeted dump exits — success or
/// cancel — so aborted runs can't accumulate files in the temp dir. Disarmed
/// on an upload failure so the dump survives at a path we report to the user.
struct TempFileGuard(std::path::PathBuf, bool);
impl Drop for TempFileGuard {
    fn drop(&mut self) {
        if self.1 {
            let _ = std::fs::remove_file(&self.0);
        }
    }
}

/// Quote a SQL identifier per the engine's dialect (`` `x` `` MySQL, `"x"`
/// pg/sqlite, `[x]` MSSQL). Backend counterpart of the frontend `quoteIdent`.
pub(crate) fn q_ident(engine: &str, name: &str) -> String {
    match engine {
        "mysql" | "mariadb" => format!("`{}`", name.replace('`', "``")),
        "mssql" => format!("[{}]", name.replace(']', "]]")),
        _ => format!("\"{}\"", name.replace('"', "\"\"")),
    }
}

/// Reconstruct a `CREATE TABLE` (+ its `CREATE INDEX`es) for a dump, using the
/// engine's OWN introspected native types verbatim (the dump reloads into the
/// same engine, so no type mapping is needed). Used by the non-MySQL dump path.
pub(crate) fn build_create_native(engine: &str, table: &str, schema: &TableSchema) -> Vec<String> {
    let mut lines: Vec<String> = schema
        .columns
        .iter()
        .map(|c| {
            let ty = if c.length.is_empty() {
                c.data_type.clone()
            } else {
                format!("{}({})", c.data_type, c.length)
            };
            let mut s = format!("{} {}", q_ident(engine, &c.name), ty);
            if c.auto_increment {
                match engine {
                    "postgres" => s.push_str(" GENERATED BY DEFAULT AS IDENTITY"),
                    "mssql" => s.push_str(" IDENTITY(1,1)"),
                    _ => {}
                }
            }
            s.push_str(if c.nullable { " NULL" } else { " NOT NULL" });
            if !c.default.is_empty() {
                s.push_str(&format!(" DEFAULT {}", c.default));
            }
            s
        })
        .collect();

    let pk: Vec<String> = schema
        .columns
        .iter()
        .filter(|c| c.pk)
        .map(|c| q_ident(engine, &c.name))
        .collect();
    if !pk.is_empty() {
        lines.push(format!("PRIMARY KEY ({})", pk.join(", ")));
    }
    for f in &schema.foreign_keys {
        let mut s = String::new();
        if !f.name.is_empty() {
            s.push_str(&format!("CONSTRAINT {} ", q_ident(engine, &f.name)));
        }
        s.push_str(&format!(
            "FOREIGN KEY ({}) REFERENCES {} ({})",
            q_ident(engine, &f.column),
            q_ident(engine, &f.ref_table),
            q_ident(engine, &f.ref_column)
        ));
        if !f.on_delete.is_empty() {
            s.push_str(&format!(" ON DELETE {}", f.on_delete));
        }
        if !f.on_update.is_empty() {
            s.push_str(&format!(" ON UPDATE {}", f.on_update));
        }
        lines.push(s);
    }

    let tbl = q_ident(engine, table);
    let mut stmts = vec![format!("CREATE TABLE {} (\n  {}\n)", tbl, lines.join(",\n  "))];
    for idx in &schema.indexes {
        let cols = idx
            .columns
            .iter()
            .map(|c| q_ident(engine, c))
            .collect::<Vec<_>>()
            .join(", ");
        stmts.push(format!(
            "CREATE {}INDEX {} ON {} ({})",
            if idx.unique { "UNIQUE " } else { "" },
            q_ident(engine, &idx.name),
            tbl,
            cols
        ));
    }
    stmts
}

/// A SQL string literal for dump INSERTs. Every non-NULL value is single-quoted;
/// the target engine coerces the text to the column type on load (works across
/// pg/sqlite/mssql for the common scalar types). Binary/blob columns dump their
/// display placeholder — a known limitation noted in the dump header.
pub(crate) fn dump_literal(v: &Option<String>) -> String {
    match v {
        None => "NULL".to_string(),
        Some(s) => format!("'{}'", s.replace('\'', "''")),
    }
}

/// Native dump for PostgreSQL / SQL Server / SQLite: schema (reconstructed from
/// introspection, or sqlite_master for SQLite) + data INSERTs, honouring
/// pause/cancel and streaming DumpProgress. Writes to `w`; returns rows written.
/// Extended-insert packing for dumps: emit multi-row
/// `INSERT … VALUES (…),(…),…` statements — far faster to import than one INSERT
/// per row (fewer statements to parse, one write per batch) — flushing when
/// either the row count or the byte budget is hit. The byte cap keeps any single
/// statement well under a server's `max_allowed_packet`, and 200 rows stays under
/// SQL Server's 1000-row VALUES limit.
const DUMP_INSERT_ROWS: usize = 200;
const DUMP_INSERT_BYTES: usize = 512 * 1024;

/// Per-INSERT packing budget: flush a multi-row INSERT once it reaches `rows`
/// rows or `bytes` of VALUES text, whichever first. The default is conservative
/// (safe for any target / a portable dump file); `db_transfer` overrides it from
/// the DESTINATION's real limits — see [`insert_budget_for`].
#[derive(Clone, Copy)]
pub(crate) struct InsertBudget {
    pub(crate) rows: usize,
    pub(crate) bytes: usize,
}
impl Default for InsertBudget {
    fn default() -> Self {
        Self { rows: DUMP_INSERT_ROWS, bytes: DUMP_INSERT_BYTES }
    }
}

/// Size the INSERT packing to what the DESTINATION will actually accept, so each
/// statement is as large as possible (fewer statements → faster import) without
/// tripping a "packet too large" error. MySQL/MariaDB: read
/// `@@max_allowed_packet` and target ~90% of it. Postgres/SQLite accept very
/// large statements (generous fixed budget); SQL Server caps a VALUES list at
/// 1000 rows. Falls back to the conservative default if the probe fails.
async fn insert_budget_for(target: &DbConnectParams) -> InsertBudget {
    match target.engine.as_str() {
        "mysql" | "mariadb" => {
            let pool = match get_pool(target).await {
                Ok(p) => p,
                Err(_) => return InsertBudget::default(),
            };
            if let Ok(mut conn) = pool.get_conn().await {
                if let Ok(Some(max_packet)) =
                    conn.query_first::<u64, _>("SELECT @@max_allowed_packet").await
                {
                    // Headroom for the column list, escaping and protocol overhead.
                    let bytes = ((max_packet as usize) / 10 * 9).clamp(256 * 1024, 64 * 1024 * 1024);
                    return InsertBudget { rows: 4000, bytes };
                }
            }
            InsertBudget::default()
        }
        "postgres" | "sqlite" => InsertBudget { rows: 4000, bytes: 8 * 1024 * 1024 },
        "mssql" => InsertBudget { rows: 1000, bytes: 4 * 1024 * 1024 },
        _ => InsertBudget::default(),
    }
}

/// One table's transfer intent: copy its structure, its data, or both. Drives
/// the per-table checkboxes in the Data Transfer dialog; also lets `db_dump`
/// (which passes `selection = None`) keep dumping everything with both.
#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TableSel {
    pub table: String,
    pub structure: bool,
    pub data: bool,
}

/// One routine (stored function or procedure) to copy — DDL only.
#[derive(serde::Deserialize, Clone)]
#[serde(rename_all = "camelCase")]
pub struct RoutineSel {
    pub name: String,
    /// "FUNCTION" | "PROCEDURE"
    pub kind: String,
}

async fn engine_dump_body(
    params: &DbConnectParams,
    database: &str,
    table: Option<String>,
    selection: Option<&[TableSel]>,
    budget: InsertBudget,
    w: &mut impl std::io::Write,
    ctl: &Arc<JobCtl>,
    on_progress: &Channel<DumpProgress>,
) -> Result<(usize, usize), String> {
    let engine = params.engine.as_str();

    // Table + view lists (native, per engine).
    let (all_tables, all_views): (Vec<String>, Vec<String>) = if let Some(t) = table {
        (vec![t], Vec::new())
    } else {
        let objs = crate::engines::schema_objects(params, database).await?;
        (objs.tables, objs.views)
    };
    // Resolve each table's (structure, data) intent. Without a selection every
    // table gets both; with one, keep only named tables (in catalogue order)
    // and honour their flags. Views carry structure only (no data to stream).
    let tables: Vec<(String, bool, bool)> = match selection {
        None => all_tables.into_iter().map(|t| (t, true, true)).collect(),
        Some(sel) => {
            let want: std::collections::HashMap<&str, (bool, bool)> = sel
                .iter()
                .map(|s| (s.table.as_str(), (s.structure, s.data)))
                .collect();
            all_tables
                .into_iter()
                .filter_map(|t| want.get(t.as_str()).map(|&(s, d)| (t, s, d)))
                .collect()
        }
    };
    let views: Vec<String> = match selection {
        None => all_views,
        Some(sel) => {
            let names: std::collections::HashSet<&str> = sel
                .iter()
                .filter(|s| s.structure)
                .map(|s| s.table.as_str())
                .collect();
            all_views.into_iter().filter(|v| names.contains(v.as_str())).collect()
        }
    };
    let total_tables = tables.len() + views.len();

    let _ = writeln!(w, "-- balaudeck dump of {database} ({engine})");
    let _ = writeln!(w, "-- note: binary/blob values are exported as placeholders");
    match engine {
        "sqlite" => {
            let _ = writeln!(w, "PRAGMA foreign_keys=OFF;\n");
        }
        "postgres" => {
            let _ = writeln!(w, "SET session_replication_role = replica;\n");
        }
        _ => {
            let _ = writeln!(w);
        }
    }
    on_progress
        .send(DumpProgress::Start {
            tables: total_tables,
        })
        .ok();

    let mut count = 0usize;
    let mut ti = 0usize;
    for (t, want_struct, want_data) in tables.iter() {
        if ctl.cancelled.load(Ordering::Relaxed) {
            on_progress
                .send(DumpProgress::Cancelled {
                    tables: ti,
                    rows: count as u64,
                })
                .ok();
            return Ok((count, total_tables));
        }
        ti += 1;
        on_progress
            .send(DumpProgress::Table {
                name: t.clone(),
                index: ti,
                total: total_tables,
                rows: 0,
            })
            .ok();

        // Schema DDL (only when this table's structure was requested).
        if *want_struct {
            let _ = writeln!(w, "DROP TABLE IF EXISTS {};", q_ident(engine, t));
            if engine == "sqlite" {
                // SQLite stores the exact CREATE text — dump it (table + its indexes).
                let ddl = crate::engines::query(
                    params,
                    &format!(
                        "SELECT sql FROM sqlite_master WHERE tbl_name='{}' AND sql IS NOT NULL \
                         ORDER BY (type='table') DESC",
                        t.replace('\'', "''")
                    ),
                    None,
                )
                .await?;
                for row in &ddl.rows {
                    if let Some(Some(sql)) = row.first() {
                        let _ = writeln!(w, "{sql};");
                    }
                }
            } else {
                let schema = crate::engines::table_schema(params, database, t).await?;
                for stmt in build_create_native(engine, t, &schema) {
                    let _ = writeln!(w, "{stmt};");
                }
            }
            let _ = writeln!(w);
        }

        // Data (only when requested). One buffered SELECT per table (simple +
        // correct; very large tables trade memory for simplicity here). Rows are
        // packed into multi-row INSERTs (see DUMP_INSERT_*) for fast import.
        let mut written = 0u64;
        if *want_data {
            let data = crate::engines::query(params, &format!("SELECT * FROM {}", q_ident(engine, t)), None).await?;
            let collist = data
                .columns
                .iter()
                .map(|c| q_ident(engine, c))
                .collect::<Vec<_>>()
                .join(", ");
            let head = format!("INSERT INTO {} ({}) VALUES ", q_ident(engine, t), collist);
            let mut buf = String::new();
            let mut rows_in_stmt = 0usize;
            for row in &data.rows {
                while ctl.paused.load(Ordering::Relaxed) && !ctl.cancelled.load(Ordering::Relaxed) {
                    tokio::time::sleep(Duration::from_millis(120)).await;
                }
                if ctl.cancelled.load(Ordering::Relaxed) {
                    break;
                }
                let vals = row.iter().map(dump_literal).collect::<Vec<_>>().join(", ");
                if rows_in_stmt > 0 {
                    buf.push(',');
                }
                buf.push('(');
                buf.push_str(&vals);
                buf.push(')');
                rows_in_stmt += 1;
                written += 1;
                count += 1;
                if rows_in_stmt >= budget.rows || buf.len() >= budget.bytes {
                    writeln!(w, "{head}{buf};").map_err(|e| format!("write failed: {e}"))?;
                    buf.clear();
                    rows_in_stmt = 0;
                }
                if written % 200 == 0 {
                    on_progress
                        .send(DumpProgress::Rows { written, total: 0 })
                        .ok();
                }
            }
            if rows_in_stmt > 0 {
                writeln!(w, "{head}{buf};").map_err(|e| format!("write failed: {e}"))?;
            }
        }
        on_progress
            .send(DumpProgress::Rows { written, total: 0 })
            .ok();
        on_progress
            .send(DumpProgress::TableDone {
                name: t.clone(),
                rows: written,
            })
            .ok();
        let _ = writeln!(w);
    }

    // Views: listed in progress only; their definitions aren't reconstructed
    // here (data tables are the dump's focus).
    for v in views.iter() {
        on_progress
            .send(DumpProgress::TableDone {
                name: v.clone(),
                rows: 0,
            })
            .ok();
    }

    match engine {
        "sqlite" => {
            let _ = writeln!(w, "PRAGMA foreign_keys=ON;");
        }
        "postgres" => {
            let _ = writeln!(w, "SET session_replication_role = DEFAULT;");
        }
        _ => {}
    }
    Ok((count, total_tables))
}

/// Remove a `DEFINER=`user`@`host`` clause from a CREATE statement (as `SHOW
/// CREATE` emits for a view), so the dump re-imports under the importing user
/// instead of failing with "The user specified as a definer does not exist" when
/// that account is absent on the target. Leaves `SQL SECURITY DEFINER` (with no
/// explicit definer it means the current user) and `DEFINER=CURRENT_USER` alone.
/// Only the first clause is removed — a CREATE carries at most one.
/// Rewrite `` `source_db`. ``-qualified references in a view/routine body to the
/// target database, so copying into a differently-named DB resolves there
/// instead of failing with "Unknown database '<source>'". The backtick+dot
/// delimiters make the literal replace precise (`` `db`. `` never matches inside
/// `` `db_other`. ``). No-op when the names match.
fn requalify_schema(ddl: &str, source_db: &str, target_db: &str) -> String {
    if source_db == target_db {
        return ddl.to_string();
    }
    ddl.replace(&format!("`{source_db}`."), &format!("`{target_db}`."))
}

/// Turn a `SHOW CREATE VIEW` statement (`CREATE [ALGORITHM=…] … VIEW …`) into a
/// `CREATE OR REPLACE VIEW` so a retry is atomic — a failed attempt (a
/// not-yet-created dependency) leaves the target untouched, unlike DROP+CREATE.
/// `OR REPLACE` is valid before `ALGORITHM`/`DEFINER` in MySQL's grammar.
fn create_or_replace_view(ddl: &str) -> String {
    match ddl.strip_prefix("CREATE ") {
        Some(rest) if !rest.starts_with("OR REPLACE") => format!("CREATE OR REPLACE {rest}"),
        _ => ddl.to_string(),
    }
}

fn strip_definer(ddl: &str) -> String {
    let Some(pos) = ddl.find("DEFINER=") else {
        return ddl.to_string();
    };
    let b = ddl.as_bytes();
    // Skip one token: a `/'/"-delimited string (doubled quote escapes), or a bare
    // run up to '@' / whitespace. Returns the index just past it.
    let skip_token = |mut i: usize| -> Option<usize> {
        let q = *b.get(i)?;
        if q == b'`' || q == b'\'' || q == b'"' {
            i += 1;
            while i < b.len() {
                if b[i] == q {
                    if b.get(i + 1) == Some(&q) {
                        i += 2;
                        continue;
                    }
                    return Some(i + 1);
                }
                i += 1;
            }
            None
        } else {
            while i < b.len() && b[i] != b'@' && !b[i].is_ascii_whitespace() {
                i += 1;
            }
            Some(i)
        }
    };
    let after_user = match skip_token(pos + "DEFINER=".len()) {
        Some(i) => i,
        None => return ddl.to_string(),
    };
    // A real user@host definer. `DEFINER=CURRENT_USER` (no '@') is already
    // portable — leave it untouched.
    if b.get(after_user) != Some(&b'@') {
        return ddl.to_string();
    }
    let after_host = match skip_token(after_user + 1) {
        Some(i) => i,
        None => return ddl.to_string(),
    };
    // Drop the clause and one leading space so we don't leave a double space.
    let start = if pos > 0 && b[pos - 1] == b' ' { pos - 1 } else { pos };
    let mut out = String::with_capacity(ddl.len());
    out.push_str(&ddl[..start]);
    out.push_str(&ddl[after_host..]);
    out
}

/// Fetch one object's `SHOW CREATE …` DDL (the CREATE is at result column
/// `col`), strip its DEFINER, and write it wrapped in `DELIMITER ;;` so a
/// compound `BEGIN … END` body re-imports as a single statement. Best-effort:
/// a failed SHOW CREATE (e.g. missing privilege) is skipped silently.
async fn dump_ddl_object(
    conn: &mut Conn,
    w: &mut impl std::io::Write,
    show_create: &str,
    drop_stmt: &str,
    col: usize,
) {
    let ddl: Vec<Row> = match conn.query_iter(show_create).await {
        Ok(mut r) => r.collect().await.unwrap_or_default(),
        Err(_) => return,
    };
    if let Some(create) = ddl.first().and_then(|r| r.as_ref(col)).and_then(value_to_string) {
        let create = strip_definer(&create);
        let _ = writeln!(w, "{drop_stmt}");
        let _ = writeln!(w, "DELIMITER ;;");
        let _ = writeln!(w, "{create} ;;");
        let _ = writeln!(w, "DELIMITER ;\n");
    }
}

/// Core MySQL/MariaDB dump: schema + INSERTs for a database, written to `w`.
/// Shared by `db_dump` (whole database, or a single `table`, with
/// `selection = None`) and `db_transfer` (a per-table structure/data
/// `selection`). Returns `(rows_written, tables_processed)`. Obeys pause/cancel
/// via `ctl`; on a cancel it emits `DumpProgress::Cancelled` and returns what it
/// managed so far. The caller owns `w` and is responsible for flushing it.
async fn mysql_dump_to_writer(
    params: &DbConnectParams,
    database: &str,
    table: Option<String>,
    selection: Option<&[TableSel]>,
    budget: InsertBudget,
    throttle_pct: u8,
    w: &mut impl std::io::Write,
    ctl: &Arc<JobCtl>,
    on_progress: &Channel<DumpProgress>,
) -> Result<(usize, usize), String> {
    let mut throttle = DumpThrottle::new(throttle_pct);
    let pool = get_pool(params).await?;
    let mut conn = pool
        .get_conn()
        .await
        .map_err(|e| format!("connect failed: {e}"))?;

    // A dump reads whole tables slowly — a big table can take minutes, more so
    // when throttled or when the bytes crawl through an SSH tunnel. The server's
    // default net_write_timeout (60s) then aborts the send mid-row, which the
    // client sees as "bytes remaining on stream" and the export fails. Relax the
    // session's net timeouts so the server stays patient with a slow consumer,
    // and lift any server-side statement-time cap that would kill a long SELECT
    // (max_statement_time on MariaDB, max_execution_time on MySQL — each engine
    // rejects the other's name, hence separate best-effort statements).
    let _ = conn
        .query_drop("SET SESSION net_write_timeout = 28800, net_read_timeout = 28800")
        .await;
    let _ = conn.query_drop("SET SESSION max_statement_time = 0").await;
    let _ = conn.query_drop("SET SESSION max_execution_time = 0").await;
    let conn_id = conn.id();

    // Routines/triggers/events belong to the whole database, so only a full
    // export (no single table, no per-table selection) dumps them.
    let whole_db = table.is_none() && selection.is_none();

    // (name, is_view) from the catalogue — views are dumped as their definition
    // only, never data.
    let base: Vec<(String, bool)> = if let Some(t) = table {
        vec![(t, false)]
    } else {
        let rows: Vec<Row> = conn
            .query_iter(format!("SHOW FULL TABLES FROM `{database}`"))
            .await
            .map_err(|e| format!("list tables failed: {e}"))?
            .collect()
            .await
            .map_err(|e| format!("list tables failed: {e}"))?;
        rows.iter()
            .filter_map(|r| {
                let name = r.as_ref(0).and_then(value_to_string)?;
                let kind = r.as_ref(1).and_then(value_to_string).unwrap_or_default();
                Some((name, kind.eq_ignore_ascii_case("VIEW")))
            })
            .collect()
    };

    // Resolve per-table (structure, data). None → every table, both; Some →
    // only named tables in catalogue order, each honouring its own flags.
    let mut plan: Vec<(String, bool, bool, bool)> = match selection {
        None => base.into_iter().map(|(n, v)| (n, v, true, true)).collect(),
        Some(sel) => {
            let want: HashMap<&str, (bool, bool)> = sel
                .iter()
                .map(|s| (s.table.as_str(), (s.structure, s.data)))
                .collect();
            base.into_iter()
                .filter_map(|(n, v)| want.get(n.as_str()).map(|&(s, d)| (n, v, s, d)))
                .collect()
        }
    };
    // A view selects from base tables (and sometimes other views), so creating
    // one before its tables exist fails the re-import with "Table '…' doesn't
    // exist". Dump every base table first and all views last — a STABLE sort on
    // the is_view flag (false < true) keeps catalogue order within each group.
    plan.sort_by_key(|e| e.1);

    let _ = writeln!(w, "-- balaudeck dump of `{database}`");
    let _ = writeln!(w, "SET FOREIGN_KEY_CHECKS=0;\n");

    let total_tables = plan.len();
    on_progress
        .send(DumpProgress::Start { tables: total_tables })
        .ok();

    // Fetch all row estimates in ONE metadata query. Per-table queries on a
    // database with hundreds of tables are slow and stall between tables.
    let mut estimates: HashMap<String, u64> = HashMap::new();
    if let Ok(mut meta) = conn
        .query_iter(format!(
            "SELECT TABLE_NAME, TABLE_ROWS FROM information_schema.TABLES WHERE TABLE_SCHEMA='{}'",
            database.replace('\'', "''")
        ))
        .await
    {
        if let Ok(rows) = meta.collect::<Row>().await {
            for r in &rows {
                if let Some(name) = r.as_ref(0).and_then(value_to_string) {
                    let n = r
                        .as_ref(1)
                        .and_then(value_to_string)
                        .and_then(|s| s.parse::<u64>().ok())
                        .unwrap_or(0);
                    estimates.insert(name, n);
                }
            }
        }
    }

    // Generated (VIRTUAL/STORED) columns per table. A value can't be inserted
    // into one, so they must be dropped from the dumped INSERTs — otherwise the
    // re-import fails with "The value specified for generated column … is not
    // allowed". One metadata query for the whole database; empty for the common
    // case, so tables without any keep the compact `INSERT … VALUES` form.
    let mut generated: HashMap<String, std::collections::HashSet<String>> = HashMap::new();
    if let Ok(mut meta) = conn
        .query_iter(format!(
            "SELECT TABLE_NAME, COLUMN_NAME FROM information_schema.COLUMNS \
             WHERE TABLE_SCHEMA='{}' AND GENERATION_EXPRESSION <> ''",
            database.replace('\'', "''")
        ))
        .await
    {
        if let Ok(rows) = meta.collect::<Row>().await {
            for r in &rows {
                if let (Some(t), Some(c)) = (
                    r.as_ref(0).and_then(value_to_string),
                    r.as_ref(1).and_then(value_to_string),
                ) {
                    generated.entry(t).or_default().insert(c);
                }
            }
        }
    }

    let mut count = 0usize;
    for (ti, (t, is_view, want_struct, want_data)) in plan.iter().enumerate() {
        if ctl.cancelled.load(Ordering::Relaxed) {
            on_progress
                .send(DumpProgress::Cancelled { tables: ti, rows: count as u64 })
                .ok();
            return Ok((count, total_tables));
        }

        let est = estimates.get(t).copied().unwrap_or(0);

        on_progress
            .send(DumpProgress::Table {
                name: t.clone(),
                index: ti + 1,
                total: total_tables,
                rows: est,
            })
            .ok();

        // Structure (DROP + CREATE) only when requested for this table.
        if *want_struct {
            let ddl: Vec<Row> = conn
                .query_iter(format!("SHOW CREATE TABLE `{database}`.`{t}`"))
                .await
                .map_err(|e| format!("ddl failed for {t}: {e}"))?
                .collect()
                .await
                .map_err(|e| format!("ddl failed for {t}: {e}"))?;
            if let Some(create) = ddl.first().and_then(|r| r.as_ref(1)).and_then(value_to_string) {
                let drop_kw = if *is_view { "DROP VIEW IF EXISTS" } else { "DROP TABLE IF EXISTS" };
                let _ = writeln!(w, "{drop_kw} `{t}`;");
                // A view's CREATE carries a DEFINER that may not exist on the
                // target — strip it so the re-import doesn't fail.
                let create = if *is_view { strip_definer(&create) } else { create };
                let _ = writeln!(w, "{create};\n");
            }
        }

        // Views have no data to stream — definition only.
        if *is_view {
            on_progress
                .send(DumpProgress::TableDone { name: t.clone(), rows: 0 })
                .ok();
            let _ = writeln!(w);
            continue;
        }

        let mut written = 0u64;
        if *want_data {
            let mut result = conn
                .query_iter(format!("SELECT * FROM `{database}`.`{t}`"))
                .await
                .map_err(|e| format!("select failed for {t}: {e}"))?;
            // When the table has generated columns, emit an explicit column list
            // that omits them and keep only their row indices — a bare
            // `INSERT … VALUES` would feed a value into a generated column and the
            // re-import would fail. Without any, keep the compact bare form.
            let gen = generated.get(t.as_str());
            let (insert_head, keep_idx): (String, Option<Vec<usize>>) = match gen {
                Some(gset) if !gset.is_empty() => {
                    let mut names = Vec::new();
                    let mut idx = Vec::new();
                    for (i, c) in result.columns_ref().iter().enumerate() {
                        let name = c.name_str();
                        if !gset.contains(name.as_ref()) {
                            names.push(format!("`{name}`"));
                            idx.push(i);
                        }
                    }
                    (format!("INSERT INTO `{t}` ({}) VALUES ", names.join(", ")), Some(idx))
                }
                _ => (format!("INSERT INTO `{t}` VALUES "), None),
            };
            if let Some(mut stream) = result
                .stream::<Row>()
                .await
                .map_err(|e| format!("read failed for {t}: {e}"))?
            {
                // Pack rows into multi-row INSERTs (see DUMP_INSERT_*) — far faster
                // to import than one INSERT per row. Flush on a row or byte budget.
                let mut buf = String::new();
                let mut rows_in_stmt = 0usize;
                loop {
                    // Race the next row against Cancel: a read stalled on the
                    // network (a dropped tunnel, a wedged server) would
                    // otherwise only notice the flags when a row arrives —
                    // i.e. never, leaving Pause/Cancel apparently dead.
                    let next = tokio::select! {
                        r = stream.next() => r,
                        _ = wait_cancelled(ctl) => None,
                    };
                    let Some(row) = next else { break };
                    while ctl.paused.load(Ordering::Relaxed) && !ctl.cancelled.load(Ordering::Relaxed) {
                        tokio::time::sleep(Duration::from_millis(120)).await;
                    }
                    if ctl.cancelled.load(Ordering::Relaxed) {
                        break;
                    }
                    let row = row.map_err(|e| format!("read failed for {t}: {e}"))?;
                    let lit = |i: usize| match row.as_ref(i) {
                        Some(v) => sql_literal(v),
                        None => "NULL".to_string(),
                    };
                    let vals: Vec<String> = match &keep_idx {
                        Some(idx) => idx.iter().map(|&i| lit(i)).collect(),
                        None => (0..row.len()).map(lit).collect(),
                    };
                    if rows_in_stmt > 0 {
                        buf.push(',');
                    }
                    buf.push('(');
                    buf.push_str(&vals.join(", "));
                    buf.push(')');
                    rows_in_stmt += 1;
                    written += 1;
                    count += 1;
                    if rows_in_stmt >= budget.rows || buf.len() >= budget.bytes {
                        writeln!(w, "{insert_head}{buf};")
                            .map_err(|e| format!("write failed: {e}"))?;
                        buf.clear();
                        rows_in_stmt = 0;
                    }
                    if written % 200 == 0 {
                        on_progress
                            .send(DumpProgress::Rows { written, total: est })
                            .ok();
                        // Ease off the server: at <100% this stalls the stream
                        // (and thus the server-side scan) in proportion to the
                        // time just spent reading.
                        throttle.pace().await;
                    }
                }
                if rows_in_stmt > 0 {
                    writeln!(w, "{insert_head}{buf};")
                        .map_err(|e| format!("write failed: {e}"))?;
                }
            }
            drop(result);
            if ctl.cancelled.load(Ordering::Relaxed) {
                // The connection may be mid-result (or mid-packet, if the read
                // was abandoned): have the server kill it so it isn't drained
                // row by row, and so the pool discards it instead of reusing it.
                kill_connection(&pool, conn_id).await;
            }
        }

        on_progress
            .send(DumpProgress::Rows { written, total: est })
            .ok();
        on_progress
            .send(DumpProgress::TableDone { name: t.clone(), rows: written })
            .ok();

        if ctl.cancelled.load(Ordering::Relaxed) {
            let _ = writeln!(w, "\nSET FOREIGN_KEY_CHECKS=1;");
            on_progress
                .send(DumpProgress::Cancelled { tables: ti + 1, rows: count as u64 })
                .ok();
            return Ok((count, total_tables));
        }

        let _ = writeln!(w);
    }

    // A complete database export also carries its stored routines, triggers and
    // events — all created AFTER the tables' data so no trigger fires during the
    // load. Order: functions/procedures, then triggers, then events.
    if whole_db {
        let dbq = database.replace('\'', "''");
        let routines: Vec<(String, String)> = conn
            .query(format!(
                "SELECT ROUTINE_NAME, ROUTINE_TYPE FROM information_schema.ROUTINES \
                 WHERE ROUTINE_SCHEMA='{dbq}' ORDER BY ROUTINE_TYPE DESC, ROUTINE_NAME"
            ))
            .await
            .unwrap_or_default();
        for (name, rtype) in &routines {
            let kw = if rtype.eq_ignore_ascii_case("FUNCTION") { "FUNCTION" } else { "PROCEDURE" };
            dump_ddl_object(
                &mut conn,
                w,
                &format!("SHOW CREATE {kw} `{database}`.`{name}`"),
                &format!("DROP {kw} IF EXISTS `{name}`;"),
                2,
            )
            .await;
        }
        let triggers: Vec<String> = conn
            .query(format!(
                "SELECT TRIGGER_NAME FROM information_schema.TRIGGERS \
                 WHERE TRIGGER_SCHEMA='{dbq}' ORDER BY TRIGGER_NAME"
            ))
            .await
            .unwrap_or_default();
        for name in &triggers {
            dump_ddl_object(
                &mut conn,
                w,
                &format!("SHOW CREATE TRIGGER `{database}`.`{name}`"),
                &format!("DROP TRIGGER IF EXISTS `{name}`;"),
                2,
            )
            .await;
        }
        let events: Vec<String> = conn
            .query(format!(
                "SELECT EVENT_NAME FROM information_schema.EVENTS \
                 WHERE EVENT_SCHEMA='{dbq}' ORDER BY EVENT_NAME"
            ))
            .await
            .unwrap_or_default();
        for name in &events {
            dump_ddl_object(
                &mut conn,
                w,
                &format!("SHOW CREATE EVENT `{database}`.`{name}`"),
                &format!("DROP EVENT IF EXISTS `{name}`;"),
                3,
            )
            .await;
        }
    }

    let _ = writeln!(w, "SET FOREIGN_KEY_CHECKS=1;");
    Ok((count, total_tables))
}

/// Dump a whole database (or one table) to a `.sql` file: schema + INSERTs.
/// Streams progress over `on_progress`; obeys pause/cancel via `export_id`.
/// With an `s3` target the dump ignores `path` and stages to a temp file,
/// which is then uploaded to the bucket via the shared multipart helper.
/// Returns the number of data rows written.
#[tauri::command]
pub async fn db_dump(
    app: AppHandle,
    params: DbConnectParams,
    database: String,
    table: Option<String>,
    path: String,
    export_id: String,
    s3: Option<DumpS3Target>,
    // Throughput cap as a percent of the server's delivered rate (100 = full
    // speed, the default; lower values ease load on a live DB). Applies to the
    // streaming MySQL/MariaDB path.
    throttle_pct: Option<u8>,
    on_progress: Channel<DumpProgress>,
) -> Result<usize, String> {
    use std::io::Write;

    let ctl = Arc::new(JobCtl {
        cancelled: AtomicBool::new(false),
        paused: AtomicBool::new(false),
    });
    JOBS.lock().unwrap().insert(export_id.clone(), ctl.clone());
    let _guard = CtlGuard(export_id);

    // With an S3 target the dump writes to a temp file and uploads after it
    // completes. Staging keeps the dump writer and its DumpProgress events
    // untouched and gives multipart a file of known size up front (streaming
    // rows straight into multipart parts is the future refinement). The
    // guard deletes the temp file on every exit path — it drops after the
    // writer, so the file is already closed when it's removed.
    let (path, mut _tmp_guard) = match &s3 {
        Some(t) => {
            let base = t.key.rsplit('/').next().unwrap_or(&t.key);
            let millis = std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .map(|d| d.as_millis())
                .unwrap_or(0);
            let tmp = std::env::temp_dir().join(format!("balaudeck-dump-{millis}-{base}"));
            (tmp.to_string_lossy().into_owned(), Some(TempFileGuard(tmp, true)))
        }
        None => (path, None),
    };

    // Non-MySQL engines dump natively (schema from introspection / sqlite_master
    // + INSERTs), reusing the same staging + S3 upload tail below.
    if crate::engines::handles(&params.engine) {
        let file = std::fs::File::create(&path).map_err(|e| format!("create file failed: {e}"))?;
        let mut w = std::io::BufWriter::new(file);
        let (count, tables) =
            engine_dump_body(&params, &database, table, None, InsertBudget::default(), &mut w, &ctl, &on_progress)
                .await?;
        w.flush().map_err(|e| format!("flush failed: {e}"))?;
        if s3.is_none() {
            on_progress
                .send(DumpProgress::Done { tables, rows: count as u64 })
                .ok();
        } else if let Some(t) = &s3 {
            drop(w);
            let display = t.key.rsplit('/').next().unwrap_or(&t.key).to_string();
            if let Err(e) = crate::s3::upload_file(
                &app,
                &t.params,
                &t.bucket,
                &t.key,
                &path,
                t.transfer_job_id.as_deref(),
                &display,
            )
            .await
            {
                if let Some(g) = _tmp_guard.as_mut() {
                    g.1 = false;
                }
                return Err(format!("{e} — dump left at {path}"));
            }
            on_progress
                .send(DumpProgress::Done { tables, rows: count as u64 })
                .ok();
        }
        return Ok(count);
    }

    let file = std::fs::File::create(&path).map_err(|e| format!("create file failed: {e}"))?;
    let mut w = std::io::BufWriter::new(file);
    let (count, total_tables) = mysql_dump_to_writer(
        &params,
        &database,
        table,
        None,
        InsertBudget::default(),
        throttle_pct.unwrap_or(100),
        &mut w,
        &ctl,
        &on_progress,
    )
    .await?;
    w.flush().map_err(|e| format!("flush failed: {e}"))?;

    // A cancel mid-dump already emitted DumpProgress::Cancelled from the core;
    // don't also send Done, and skip the S3 upload (nothing complete to ship).
    if ctl.cancelled.load(Ordering::Relaxed) {
        return Ok(count);
    }

    // For a local target the dump is finished now; send Done. For an S3 target
    // the export isn't complete until the upload lands, so Done is held back
    // until after upload_file succeeds (the frontend keys "Export complete" off
    // Done — sending it early would drop Cancel/Pause mid-upload).
    if s3.is_none() {
        on_progress
            .send(DumpProgress::Done { tables: total_tables, rows: count as u64 })
            .ok();
    }

    // Ship the staged dump to its S3 destination. The upload reports its own
    // progress/cancel under the transfer job id (a cancelled dump never gets
    // here — its early returns skip the upload and the guard cleans up). On an
    // upload failure the guard is disarmed so the staged dump survives, and the
    // error tells the user where it is instead of losing the only copy.
    if let Some(t) = &s3 {
        drop(w);
        let display = t.key.rsplit('/').next().unwrap_or(&t.key).to_string();
        if let Err(e) = crate::s3::upload_file(
            &app,
            &t.params,
            &t.bucket,
            &t.key,
            &path,
            t.transfer_job_id.as_deref(),
            &display,
        )
        .await
        {
            if let Some(g) = _tmp_guard.as_mut() {
                g.1 = false;
            }
            return Err(format!("{e} — dump left at {path}"));
        }
        on_progress
            .send(DumpProgress::Done { tables: total_tables, rows: count as u64 })
            .ok();
    }
    Ok(count)
}

#[derive(Serialize)]
pub struct ImportResult {
    pub executed: usize,
    pub failed: usize,
    pub error: Option<String>,
}

/// Progress messages streamed to the UI during an import.
#[derive(Serialize, Clone)]
#[serde(tag = "kind", rename_all = "snake_case")]
pub enum ImportProgress {
    /// Sent once, immediately, before any read — carries the file size so the UI
    /// shows a determinate bar from the start (no "Preparing…" wait, since the
    /// streaming importer never pre-splits the whole file).
    Start { total_bytes: u64 },
    /// Byte offset consumed so far (drives the bar) plus running statement tallies.
    Progress { executed: usize, failed: usize, bytes: u64, total_bytes: u64 },
    /// A skipped statement when running in continue-on-error mode.
    StmtError { index: usize, error: String },
    Done { executed: usize, failed: usize },
    Cancelled { executed: usize, failed: usize },
    /// A fatal error that stopped the import (continue-on-error off).
    Failed { executed: usize, error: String },
}

/// Decode a dump file's bytes into a `String` using the named encoding
/// (`utf-8` default). Legacy MySQL dumps are often latin1/windows-1252 and
/// fail a strict UTF-8 read — `encoding_rs` decodes them, stripping any BOM
/// and mapping invalid bytes to U+FFFD rather than erroring. Superseded at
/// runtime by the streaming decoder in `sql_import`; kept as a test oracle.
#[cfg(test)]
fn decode_sql(bytes: &[u8], label: Option<&str>) -> String {
    let enc = label
        .map(str::trim)
        .filter(|l| !l.is_empty())
        .and_then(|l| encoding_rs::Encoding::for_label(l.as_bytes()))
        .unwrap_or(encoding_rs::UTF_8);
    let (cow, _, _) = enc.decode(bytes);
    cow.into_owned()
}

/// Native streaming import for PostgreSQL / SQL Server / SQLite. Drops tables
/// first if asked (bounded), then hands the statement stream to the engine's
/// held-connection [`import_stream`](crate::engines::import_stream), which runs
/// one transaction for the whole file when `autocommit_off && !continue_on_error`
/// and otherwise executes each statement in autocommit so failures are isolated.
/// Memory stays bounded — statements are pulled one at a time from `reader`.
#[allow(clippy::too_many_arguments)]
async fn engine_import_body(
    params: &DbConnectParams,
    database: &str,
    reader: crate::sql_import::SqlStatementReader<std::io::BufReader<std::fs::File>>,
    ctl: &Arc<JobCtl>,
    continue_on_error: bool,
    drop_first: bool,
    autocommit_off: bool,
    on_progress: &Channel<ImportProgress>,
    total_bytes: u64,
) -> Result<ImportResult, String> {
    let engine = params.engine.as_str();

    // Clean slate: drop existing tables in one FK-safe transaction.
    if drop_first && !database.is_empty() {
        let objs = crate::engines::schema_objects(params, database).await?;
        let drops: Vec<String> = objs
            .tables
            .iter()
            .map(|t| match engine {
                "postgres" => format!("DROP TABLE IF EXISTS {} CASCADE", q_ident(engine, t)),
                _ => format!("DROP TABLE IF EXISTS {}", q_ident(engine, t)),
            })
            .collect();
        if !drops.is_empty() {
            crate::engines::exec_ddl(params, database, &drops).await?;
        }
    }

    crate::engines::import_stream(
        params,
        database,
        reader,
        ctl,
        continue_on_error,
        autocommit_off,
        on_progress,
        total_bytes,
    )
    .await
}

/// Read a `.sql` file and run its statements on one connection, into an
/// optional target database. Streams progress and obeys pause/cancel.
///
/// Options mirror a typical dump-import dialog:
/// - `continue_on_error`: skip a failing statement instead of aborting.
/// - `drop_first`: wipe every table/view in the target database first.
/// - `autocommit_off`: run the whole import inside one transaction
///   (`SET autocommit=0` … `COMMIT`) — much faster and all-or-nothing.
/// - `multi_query`: send statements in batches per round-trip; on a batch
///   error we fall back to statement-by-statement to isolate the culprit.
/// - `encoding`: charset used to decode the file (`utf-8` when omitted).
#[tauri::command]
#[allow(clippy::too_many_arguments)]
pub async fn db_import_file(
    params: DbConnectParams,
    path: String,
    database: Option<String>,
    import_id: String,
    continue_on_error: bool,
    drop_first: bool,
    autocommit_off: bool,
    multi_query: bool,
    encoding: Option<String>,
    pre_sql: Option<String>,
    on_progress: Channel<ImportProgress>,
) -> Result<ImportResult, String> {
    // Stream the file: never hold the whole dump (or all statements) in memory.
    // The size is all we read up front — statements are pulled one at a time.
    let total_bytes = std::fs::metadata(&path)
        .map_err(|e| format!("read file failed: {e}"))?
        .len();

    let ctl = Arc::new(JobCtl {
        cancelled: AtomicBool::new(false),
        paused: AtomicBool::new(false),
    });
    JOBS.lock().unwrap().insert(import_id.clone(), ctl.clone());
    let _guard = CtlGuard(import_id);

    // Determinate progress from the first frame — the streaming importer never
    // pre-splits the whole file, so there's no "Preparing…" phase.
    on_progress.send(ImportProgress::Start { total_bytes }).ok();

    let mut reader = crate::sql_import::SqlStatementReader::open(&path, encoding.as_deref())
        .map_err(|e| format!("read file failed: {e}"))?;
    if let Some(pre) = pre_sql.as_deref().filter(|p| !p.trim().is_empty()) {
        reader = reader.with_prelude(pre);
    }
    if let Some(g) = crate::protect::ImportGuard::new(&params, database.as_deref(), drop_first).await? {
        reader = reader.with_guard(g);
    }

    import_file_core(
        params,
        database,
        reader,
        &ctl,
        continue_on_error,
        drop_first,
        autocommit_off,
        multi_query,
        &on_progress,
        total_bytes,
    )
    .await
}

/// Core of a `.sql` file import, shared by `db_import_file` (a user-picked file)
/// and `db_transfer` (a temp dump streamed from another connection). Takes an
/// already-opened statement `reader` and a shared `ctl`, so a single job id can
/// drive both phases of a transfer. Memory stays bounded — statements are pulled
/// one at a time. Dispatches to the native engine importer for non-MySQL, else
/// runs the batched MySQL path (with the bulk-load FK/unique tuning).
#[allow(clippy::too_many_arguments)]
async fn import_file_core(
    params: DbConnectParams,
    database: Option<String>,
    mut reader: crate::sql_import::SqlStatementReader<std::io::BufReader<std::fs::File>>,
    ctl: &Arc<JobCtl>,
    continue_on_error: bool,
    drop_first: bool,
    autocommit_off: bool,
    multi_query: bool,
    on_progress: &Channel<ImportProgress>,
    total_bytes: u64,
) -> Result<ImportResult, String> {
    // Non-MySQL engines import natively on one held connection.
    if crate::engines::handles(&params.engine) {
        let mut params = params;
        if let Some(db) = database.as_ref().filter(|d| !d.is_empty()) {
            params.database = Some(db.clone());
        }
        let db = params.database.clone().unwrap_or_default();
        return engine_import_body(
            &params,
            &db,
            reader,
            ctl,
            continue_on_error,
            drop_first,
            autocommit_off,
            on_progress,
            total_bytes,
        )
        .await;
    }

    // A pre-script may change session state (sql_mode, time_zone, …) on this
    // pooled connection; reset it on every exit so later borrowers don't inherit it.
    let reset_session = reader.has_prelude();
    let pool = get_pool(&params).await.unwrap();
    let mut conn = pool
        .get_conn()
        .await
        .map_err(|e| format!("connect failed: {e}"))?;

    if let Some(db) = &database {
        if !db.is_empty() {
            conn.query_drop(format!("USE `{db}`"))
                .await
                .map_err(|e| format!("use database failed: {e}"))?;
        }
    }

    // Optionally wipe the target database first (clean-slate import). Instead of
    // dropping tables one by one, DROP and recreate the whole schema. That gives
    // a truly empty database — tables, views, stored procedures, functions,
    // triggers and events all gone, not just tables — and it is the only reliable
    // cure for the case-insensitive-server quirk: on lower_case_table_names=1/2,
    // dropping a table whose stored case differs from the dump's CREATE leaves a
    // stale entry in InnoDB's data dictionary that even FLUSH TABLES doesn't
    // clear, so the next `CREATE TABLE` spuriously fails with 1050 "already
    // exists". Dropping the schema removes those dictionary entries outright.
    // The recreate preserves the existing default charset/collation.
    if drop_first && database.as_deref().map(|d| !d.is_empty()).unwrap_or(false) {
        let db = database.as_deref().unwrap_or_default();
        let meta: Vec<(String, String)> = conn
            .query(format!(
                "SELECT DEFAULT_CHARACTER_SET_NAME, DEFAULT_COLLATION_NAME \
                 FROM information_schema.SCHEMATA WHERE SCHEMA_NAME = '{}'",
                db.replace('\'', "''")
            ))
            .await
            .unwrap_or_default();
        let create = match meta.first() {
            Some((cs, coll)) if !cs.is_empty() && !coll.is_empty() => {
                format!("CREATE DATABASE `{db}` DEFAULT CHARACTER SET {cs} COLLATE {coll}")
            }
            _ => format!("CREATE DATABASE `{db}`"),
        };
        conn.query_drop(format!("DROP DATABASE IF EXISTS `{db}`"))
            .await
            .map_err(|e| format!("drop database `{db}` failed: {e}"))?;
        conn.query_drop(&create)
            .await
            .map_err(|e| format!("recreate database `{db}` failed: {e}"))?;
        conn.query_drop(format!("USE `{db}`"))
            .await
            .map_err(|e| format!("use database `{db}` after recreate failed: {e}"))?;
    }

    // Wrap the whole import in one transaction when requested: much faster (a
    // single fsync at COMMIT instead of one per statement) and atomic — a fatal
    // error or a cancel rolls everything back. Note MySQL DDL still commits
    // implicitly, so this mainly benefits the data (INSERT) portion.
    if autocommit_off {
        conn.query_drop("SET autocommit=0")
            .await
            .map_err(|e| format!("SET autocommit=0 failed: {e}"))?;
    }

    // Bulk-load tuning: skip foreign-key and unique-index validation for the
    // duration of the import. This is the standard fast-import technique — the
    // same one mysqldump bakes into its own output — and is safe for a
    // self-consistent dump (re-enabling doesn't retro-validate existing rows, so
    // a good dump loads clean; a bad one was already the user's to trust). It's
    // the biggest single win on data with many indexes/foreign keys. Best-effort:
    // never abort an import over a tuning step. These are SESSION vars, but the
    // pool REUSES this connection, so they MUST be restored before it goes back —
    // done on EVERY exit path below (unwind() for errors/cancel, and the success
    // path), or the next borrower would silently run with checks off.
    let _ = conn
        .query_drop("SET foreign_key_checks=0, unique_checks=0")
        .await;

    let mut executed = 0usize;
    let mut failed = 0usize;
    let mut stmt_no = 0usize; // 1-based ordinal of the last statement seen
    let mut last_report = 0usize;
    // Statements per round-trip when batching is on, capped by a byte budget so a
    // few huge statements can't inflate the join buffer.
    const BATCH: usize = 200;
    const BATCH_BYTES: usize = 1 << 20; // ~1 MiB

    // Batching sends many statements per round-trip, but MySQL applies a
    // multi-statement query up to the first error and stops — and the driver
    // won't tell us WHICH statement failed. That's fine when a single error
    // aborts the whole import (nothing to resume), but it's incompatible with
    // "continue on error", where we must skip one bad statement and keep the
    // rest. So batch only when continue-on-error is off; otherwise run
    // statement-by-statement so each failure is isolated exactly.
    let mut multi = multi_query && !continue_on_error;
    if multi {
        // Some servers reject multi-statement text queries; probe once and fall
        // back to per-statement rather than aborting a real import on stmt 1.
        if conn.query_drop("SELECT 1; SELECT 2").await.is_err() {
            multi = false;
        }
    }

    // Roll back the open transaction (if any), restore autocommit, and re-enable
    // the bulk-load checks we turned off — the last one UNCONDITIONALLY, since the
    // pooled connection is about to be reused and must not carry checks-off state.
    // Best-effort throughout.
    async fn unwind(conn: &mut mysql_async::Conn, active: bool, reset: bool) {
        if active {
            let _ = conn.query_drop("ROLLBACK").await;
            let _ = conn.query_drop("SET autocommit=1").await;
        }
        let _ = conn
            .query_drop("SET foreign_key_checks=1, unique_checks=1")
            .await;
        if reset {
            let _ = conn.reset().await;
        }
    }

    let mut batch: Vec<String> = Vec::new();
    let mut eof = false;
    while !eof {
        // Honour pause, then cancel — rolling back the open transaction.
        while ctl.paused.load(Ordering::Relaxed) && !ctl.cancelled.load(Ordering::Relaxed) {
            tokio::time::sleep(Duration::from_millis(120)).await;
        }
        if ctl.cancelled.load(Ordering::Relaxed) {
            unwind(&mut conn, autocommit_off, reset_session).await;
            on_progress
                .send(ImportProgress::Cancelled { executed, failed })
                .ok();
            return Ok(ImportResult { executed, failed, error: None });
        }

        // Pull the next batch from the stream (one statement when not batching).
        batch.clear();
        let want = if multi { BATCH } else { 1 };
        let mut batch_bytes = 0usize;
        while batch.len() < want {
            match reader.next() {
                None => {
                    eof = true;
                    break;
                }
                Some(Err(e)) => {
                    let msg = e.to_string();
                    unwind(&mut conn, autocommit_off, reset_session).await;
                    on_progress
                        .send(ImportProgress::Failed { executed, error: msg.clone() })
                        .ok();
                    return Ok(ImportResult { executed, failed, error: Some(msg) });
                }
                Some(Ok(s)) => {
                    batch_bytes += s.len();
                    batch.push(s);
                    if multi && batch_bytes >= BATCH_BYTES {
                        break;
                    }
                }
            }
        }
        if batch.is_empty() {
            break;
        }

        if multi && batch.len() > 1 {
            // Fast path: one round-trip for the whole batch. continue_on_error is
            // off here by construction, so any error aborts (and rolls back).
            let first = stmt_no + 1;
            let last = stmt_no + batch.len();
            if let Err(e) = conn.query_drop(batch.join(";\n")).await {
                let msg = format!("statements {first}-{last}: {e}");
                unwind(&mut conn, autocommit_off, reset_session).await;
                on_progress
                    .send(ImportProgress::Failed { executed, error: msg.clone() })
                    .ok();
                return Ok(ImportResult { executed, failed, error: Some(msg) });
            }
            executed += batch.len();
            stmt_no = last;
        } else {
            // Per-statement path: batching off, continue-on-error on, or a lone tail.
            for s in &batch {
                stmt_no += 1;
                match conn.query_drop(s).await {
                    Ok(()) => executed += 1,
                    Err(e) => {
                        if continue_on_error {
                            failed += 1;
                            on_progress
                                .send(ImportProgress::StmtError {
                                    index: stmt_no,
                                    error: format!("{e}"),
                                })
                                .ok();
                        } else {
                            let msg = format!("statement {stmt_no}: {e}");
                            unwind(&mut conn, autocommit_off, reset_session).await;
                            on_progress
                                .send(ImportProgress::Failed { executed, error: msg.clone() })
                                .ok();
                            return Ok(ImportResult { executed, failed, error: Some(msg) });
                        }
                    }
                }
            }
        }

        if eof || (executed + failed) - last_report >= 20 {
            last_report = executed + failed;
            on_progress
                .send(ImportProgress::Progress {
                    executed,
                    failed,
                    bytes: reader.bytes_read(),
                    total_bytes,
                })
                .ok();
        }
    }

    // Commit the transaction. On failure roll back and report like any fatal error.
    if autocommit_off {
        if let Err(e) = conn.query_drop("COMMIT").await {
            let msg = format!("commit failed: {e}");
            unwind(&mut conn, true, reset_session).await;
            on_progress
                .send(ImportProgress::Failed { executed, error: msg.clone() })
                .ok();
            return Ok(ImportResult { executed, failed, error: Some(msg) });
        }
        let _ = conn.query_drop("SET autocommit=1").await;
    }

    // Restore the bulk-load checks before the connection returns to the pool.
    let _ = conn
        .query_drop("SET foreign_key_checks=1, unique_checks=1")
        .await;
    if reset_session {
        let _ = conn.reset().await;
    }
    drop(conn);
    on_progress
        .send(ImportProgress::Done { executed, failed })
        .ok();
    Ok(ImportResult { executed, failed, error: None })
}

/// Fused streaming copy for MySQL/MariaDB → MySQL/MariaDB: read rows from the
/// source and write them to the target in the SAME loop — no intermediate dump
/// file, and no waiting for a full dump before the writing starts. Only one
/// multi-row INSERT batch is buffered at a time (bounded memory), the target
/// gets the bulk-load tuning + destination-sized batches, and it commits
/// periodically so a huge table never becomes one giant transaction. Reports the
/// current table over `on_dump` and rows-copied over `on_import`.
#[allow(clippy::too_many_arguments)]
async fn mysql_transfer_streaming(
    source: &DbConnectParams,
    source_db: &str,
    target: &DbConnectParams,
    target_db: &str,
    selection: &[TableSel],
    routines: &[RoutineSel],
    budget: InsertBudget,
    continue_on_error: bool,
    ctl: &Arc<JobCtl>,
    on_dump: &Channel<DumpProgress>,
    on_import: &Channel<ImportProgress>,
) -> Result<ImportResult, String> {
    const COMMIT_EVERY_BYTES: usize = 256 * 1024 * 1024;

    let mut sconn = get_pool(source).await.unwrap()
        .get_conn()
        .await
        .map_err(|e| format!("source connect failed: {e}"))?;
    let sconn_id = sconn.id();
    let mut tconn = get_pool(target).await.unwrap()
        .get_conn()
        .await
        .map_err(|e| format!("target connect failed: {e}"))?;
    tconn
        .query_drop(format!("USE `{target_db}`"))
        .await
        .map_err(|e| format!("use target db failed: {e}"))?;

    // A transfer streams whole tables between two servers, often over SSH
    // tunnels; keep either side from dropping a slow send/receive mid-row (which
    // surfaces as "bytes remaining on stream") by relaxing its net timeouts.
    // Best-effort — harmless if a server rejects it.
    let _ = sconn
        .query_drop("SET SESSION net_write_timeout = 28800, net_read_timeout = 28800")
        .await;
    let _ = sconn.query_drop("SET SESSION max_statement_time = 0").await;
    let _ = sconn.query_drop("SET SESSION max_execution_time = 0").await;
    let _ = tconn
        .query_drop("SET SESSION net_write_timeout = 28800, net_read_timeout = 28800")
        .await;

    // Plan: (name, is_view, want_structure, want_data), from the source
    // catalogue, kept in order and filtered to the selection.
    let want: HashMap<&str, (bool, bool)> = selection
        .iter()
        .map(|s| (s.table.as_str(), (s.structure, s.data)))
        .collect();
    let base: Vec<Row> = sconn
        .query_iter(format!("SHOW FULL TABLES FROM `{source_db}`"))
        .await
        .map_err(|e| format!("list tables failed: {e}"))?
        .collect()
        .await
        .map_err(|e| format!("list tables failed: {e}"))?;
    let mut plan: Vec<(String, bool, bool, bool)> = base
        .iter()
        .filter_map(|r| {
            let name = r.as_ref(0).and_then(value_to_string)?;
            let kind = r.as_ref(1).and_then(value_to_string).unwrap_or_default();
            want.get(name.as_str())
                .map(|&(s, d)| (name.clone(), kind.eq_ignore_ascii_case("VIEW"), s, d))
        })
        .collect();
    // Create base tables before any view that selects from them (stable sort,
    // views last) — same reason as the dump path.
    plan.sort_by_key(|e| e.1);
    let total_tables = plan.len();

    // Estimated total rows (of the data-selected tables) for a determinate bar.
    let mut est_total: u64 = 0;
    if let Ok(mut meta) = sconn
        .query_iter(format!(
            "SELECT TABLE_NAME, TABLE_ROWS FROM information_schema.TABLES WHERE TABLE_SCHEMA='{}'",
            source_db.replace('\'', "''")
        ))
        .await
    {
        if let Ok(rows) = meta.collect::<Row>().await {
            for r in &rows {
                if let (Some(name), Some(n)) = (
                    r.as_ref(0).and_then(value_to_string),
                    r.as_ref(1).and_then(value_to_string).and_then(|s| s.parse::<u64>().ok()),
                ) {
                    if want.get(name.as_str()).map(|&(_, d)| d).unwrap_or(false) {
                        est_total += n;
                    }
                }
            }
        }
    }
    on_import.send(ImportProgress::Start { total_bytes: est_total }).ok();

    // Generated (VIRTUAL/STORED) columns on the source. They can't be inserted
    // into the target's matching generated columns, so they're dropped from the
    // copied INSERTs (else error 3105). One metadata query; empty for the common
    // case. Source and target share the copied structure, so the source's set
    // matches the target's.
    let mut generated: HashMap<String, std::collections::HashSet<String>> = HashMap::new();
    if let Ok(mut meta) = sconn
        .query_iter(format!(
            "SELECT TABLE_NAME, COLUMN_NAME FROM information_schema.COLUMNS \
             WHERE TABLE_SCHEMA='{}' AND GENERATION_EXPRESSION <> ''",
            source_db.replace('\'', "''")
        ))
        .await
    {
        if let Ok(rows) = meta.collect::<Row>().await {
            for r in &rows {
                if let (Some(t), Some(c)) = (
                    r.as_ref(0).and_then(value_to_string),
                    r.as_ref(1).and_then(value_to_string),
                ) {
                    generated.entry(t).or_default().insert(c);
                }
            }
        }
    }

    // Bulk-load tuning + batched commits on the target.
    let _ = tconn.query_drop("SET foreign_key_checks=0, unique_checks=0").await;
    let _ = tconn.query_drop("SET autocommit=0").await;

    // Restore the target session before its connection returns to the pool.
    async fn finish(tconn: &mut mysql_async::Conn) {
        let _ = tconn.query_drop("COMMIT").await;
        let _ = tconn.query_drop("SET autocommit=1").await;
        let _ = tconn
            .query_drop("SET foreign_key_checks=1, unique_checks=1")
            .await;
    }

    let mut executed: u64 = 0; // rows copied
    let mut failed = 0usize;
    let mut since_commit = 0usize;
    let mut last_report: u64 = 0;
    // Views are created after every table, in a dependency-resolving fixpoint pass
    // (a view may select from another view). (name, CREATE OR REPLACE statement).
    let mut pending_views: Vec<(String, String)> = Vec::new();

    for (ti, (t, is_view, want_struct, want_data)) in plan.iter().enumerate() {
        if ctl.cancelled.load(Ordering::Relaxed) {
            let _ = tconn.query_drop("ROLLBACK").await;
            finish(&mut tconn).await;
            on_import
                .send(ImportProgress::Cancelled { executed: executed as usize, failed })
                .ok();
            return Ok(ImportResult { executed: executed as usize, failed, error: None });
        }
        on_dump
            .send(DumpProgress::Table {
                name: t.clone(),
                index: ti + 1,
                total: total_tables + routines.len(),
                rows: 0,
            })
            .ok();

        // Structure — DROP + CREATE on the target from the source's DDL.
        if *want_struct {
            let ddl: Vec<Row> = sconn
                .query_iter(format!("SHOW CREATE TABLE `{source_db}`.`{t}`"))
                .await
                .map_err(|e| format!("ddl failed for {t}: {e}"))?
                .collect()
                .await
                .map_err(|e| format!("ddl failed for {t}: {e}"))?;
            if let Some(create) = ddl.first().and_then(|r| r.as_ref(1)).and_then(value_to_string) {
                if *is_view {
                    // Defer: strip the DEFINER, re-point the body at the target DB,
                    // and queue it for the fixpoint pass (views can depend on views).
                    let create = requalify_schema(&strip_definer(&create), source_db, target_db);
                    pending_views.push((t.clone(), create_or_replace_view(&create)));
                } else {
                    for stmt in [format!("DROP TABLE IF EXISTS `{t}`"), create] {
                        if let Err(e) = tconn.query_drop(&stmt).await {
                            if continue_on_error {
                                failed += 1;
                                on_import
                                    .send(ImportProgress::StmtError { index: 0, error: format!("{t}: {e}") })
                                    .ok();
                            } else {
                                let _ = tconn.query_drop("ROLLBACK").await;
                                finish(&mut tconn).await;
                                let msg = format!("create `{t}` failed: {e}");
                                on_import
                                    .send(ImportProgress::Failed { executed: executed as usize, error: msg.clone() })
                                    .ok();
                                return Ok(ImportResult { executed: executed as usize, failed, error: Some(msg) });
                            }
                        }
                    }
                }
            }
        }
        if *is_view || !*want_data {
            continue;
        }

        // Data — stream rows from the source, pack multi-row INSERTs, exec on the
        // target as each batch fills. A closure would borrow tconn across the
        // stream, so the exec is inlined.
        let mut result = sconn
            .query_iter(format!("SELECT * FROM `{source_db}`.`{t}`"))
            .await
            .map_err(|e| format!("select failed for {t}: {e}"))?;
        // Omit generated columns via an explicit column list (see `generated`).
        let gen = generated.get(t.as_str());
        let (insert_head, keep_idx): (String, Option<Vec<usize>>) = match gen {
            Some(gset) if !gset.is_empty() => {
                let mut names = Vec::new();
                let mut idx = Vec::new();
                for (i, c) in result.columns_ref().iter().enumerate() {
                    let name = c.name_str();
                    if !gset.contains(name.as_ref()) {
                        names.push(format!("`{name}`"));
                        idx.push(i);
                    }
                }
                (format!("INSERT INTO `{t}` ({}) VALUES ", names.join(", ")), Some(idx))
            }
            _ => (format!("INSERT INTO `{t}` VALUES "), None),
        };
        let mut buf = String::new();
        let mut rows_in = 0usize;
        let mut aborted: Option<String> = None;
        if let Some(mut stream) = result
            .stream::<Row>()
            .await
            .map_err(|e| format!("read failed for {t}: {e}"))?
        {
            'rows: loop {
                // Cancel must also end a read stalled on the network.
                let next = tokio::select! {
                    r = stream.next() => r,
                    _ = wait_cancelled(ctl) => None,
                };
                let Some(row) = next else { break };
                while ctl.paused.load(Ordering::Relaxed) && !ctl.cancelled.load(Ordering::Relaxed) {
                    tokio::time::sleep(Duration::from_millis(120)).await;
                }
                if ctl.cancelled.load(Ordering::Relaxed) {
                    break;
                }
                let row = row.map_err(|e| format!("read failed for {t}: {e}"))?;
                let lit = |i: usize| match row.as_ref(i) {
                    Some(v) => sql_literal(v),
                    None => "NULL".to_string(),
                };
                let vals: Vec<String> = match &keep_idx {
                    Some(idx) => idx.iter().map(|&i| lit(i)).collect(),
                    None => (0..row.len()).map(lit).collect(),
                };
                if rows_in > 0 {
                    buf.push(',');
                }
                buf.push('(');
                buf.push_str(&vals.join(", "));
                buf.push(')');
                rows_in += 1;
                if rows_in >= budget.rows || buf.len() >= budget.bytes {
                    let bytes = buf.len();
                    let sql = format!("{insert_head}{buf}");
                    match tconn.query_drop(&sql).await {
                        Ok(()) => executed += rows_in as u64,
                        Err(e) => {
                            if continue_on_error {
                                failed += 1;
                                on_import
                                    .send(ImportProgress::StmtError { index: 0, error: format!("{t}: {e}") })
                                    .ok();
                            } else {
                                aborted = Some(format!("insert into `{t}` failed: {e}"));
                                break 'rows;
                            }
                        }
                    }
                    buf.clear();
                    rows_in = 0;
                    since_commit += bytes;
                    if since_commit >= COMMIT_EVERY_BYTES {
                        let _ = tconn.query_drop("COMMIT").await;
                        since_commit = 0;
                    }
                    if executed - last_report >= 2000 {
                        last_report = executed;
                        on_import
                            .send(ImportProgress::Progress {
                                executed: executed as usize,
                                failed,
                                bytes: executed,
                                total_bytes: est_total.max(executed),
                            })
                            .ok();
                    }
                }
            }
            // Flush the tail batch unless we already aborted.
            if aborted.is_none() && rows_in > 0 {
                let sql = format!("{insert_head}{buf}");
                match tconn.query_drop(&sql).await {
                    Ok(()) => executed += rows_in as u64,
                    Err(e) => {
                        if continue_on_error {
                            failed += 1;
                            on_import
                                .send(ImportProgress::StmtError { index: 0, error: format!("{t}: {e}") })
                                .ok();
                        } else {
                            aborted = Some(format!("insert into `{t}` failed: {e}"));
                        }
                    }
                }
            }
        }
        drop(result);
        if ctl.cancelled.load(Ordering::Relaxed) {
            if let Ok(pool) = get_pool(source).await {
                kill_connection(&pool, sconn_id).await;
            }
        }

        if let Some(msg) = aborted {
            let _ = tconn.query_drop("ROLLBACK").await;
            finish(&mut tconn).await;
            on_import
                .send(ImportProgress::Failed { executed: executed as usize, error: msg.clone() })
                .ok();
            return Ok(ImportResult { executed: executed as usize, failed, error: Some(msg) });
        }
        on_import
            .send(ImportProgress::Progress {
                executed: executed as usize,
                failed,
                bytes: executed,
                total_bytes: est_total.max(executed),
            })
            .ok();
    }

    // Deferred views — create them in dependency order via a fixpoint: a view
    // that selects from another not-yet-created view fails with 1146, so retry
    // the stragglers once more views exist, until all succeed or a whole pass
    // creates nothing (an unresolvable reference — e.g. a dependency the user
    // didn't select). CREATE OR REPLACE keeps each attempt atomic.
    let mut remaining = std::mem::take(&mut pending_views);
    while !remaining.is_empty() && !ctl.cancelled.load(Ordering::Relaxed) {
        let before = remaining.len();
        let mut still: Vec<(String, String)> = Vec::new();
        for (name, create) in remaining {
            if ctl.cancelled.load(Ordering::Relaxed) {
                still.push((name, create));
                continue;
            }
            match tconn.query_drop(&create).await {
                Ok(()) => executed += 1,
                Err(e) => {
                    let es = e.to_string().to_lowercase();
                    if es.contains("1146") || es.contains("doesn't exist") || es.contains("does not exist") {
                        still.push((name, create)); // a referenced view isn't created yet
                    } else if continue_on_error {
                        failed += 1;
                        on_import
                            .send(ImportProgress::StmtError { index: 0, error: format!("{name}: {e}") })
                            .ok();
                    } else {
                        finish(&mut tconn).await;
                        let msg = format!("create view `{name}` failed: {e}");
                        on_import
                            .send(ImportProgress::Failed { executed: executed as usize, error: msg.clone() })
                            .ok();
                        return Ok(ImportResult { executed: executed as usize, failed, error: Some(msg) });
                    }
                }
            }
        }
        let progressed = still.len() < before;
        remaining = still;
        if !progressed {
            break; // no view created this pass → the rest have unresolvable refs
        }
    }
    // Views still unbuilt reference a table/view that wasn't transferred.
    if !remaining.is_empty() {
        for (name, _) in &remaining {
            failed += 1;
            on_import
                .send(ImportProgress::StmtError {
                    index: 0,
                    error: format!("{name}: a referenced table or view wasn't created — select it too"),
                })
                .ok();
        }
        if !continue_on_error {
            finish(&mut tconn).await;
            let msg = format!(
                "{} view(s) could not be created — a referenced object wasn't transferred",
                remaining.len()
            );
            on_import
                .send(ImportProgress::Failed { executed: executed as usize, error: msg.clone() })
                .ok();
            return Ok(ImportResult { executed: executed as usize, failed, error: Some(msg) });
        }
    }

    // Routines (stored functions / procedures) — DDL only. Each CREATE is one
    // statement, so no DELIMITER wrapping is needed (unlike a dump file). Allow
    // creating functions even when the target has binary logging on.
    if !routines.is_empty() {
        let _ = tconn
            .query_drop("SET SESSION log_bin_trust_function_creators=1")
            .await;
    }
    for (ri, r) in routines.iter().enumerate() {
        if ctl.cancelled.load(Ordering::Relaxed) {
            break;
        }
        let kw = if r.kind.eq_ignore_ascii_case("PROCEDURE") { "PROCEDURE" } else { "FUNCTION" };
        on_dump
            .send(DumpProgress::Table {
                name: r.name.clone(),
                index: total_tables + ri + 1,
                total: total_tables + routines.len(),
                rows: 0,
            })
            .ok();
        // SHOW CREATE {FUNCTION|PROCEDURE} returns the CREATE statement at column 2.
        let ddl: Vec<Row> = match sconn
            .query_iter(format!("SHOW CREATE {kw} `{source_db}`.`{}`", r.name))
            .await
        {
            Ok(mut it) => it.collect().await.unwrap_or_default(),
            Err(e) => {
                if continue_on_error {
                    failed += 1;
                    on_import
                        .send(ImportProgress::StmtError { index: 0, error: format!("{}: {e}", r.name) })
                        .ok();
                    continue;
                }
                finish(&mut tconn).await;
                let msg = format!("ddl failed for {} {}: {e}", kw.to_lowercase(), r.name);
                on_import
                    .send(ImportProgress::Failed { executed: executed as usize, error: msg.clone() })
                    .ok();
                return Ok(ImportResult { executed: executed as usize, failed, error: Some(msg) });
            }
        };
        let Some(create) = ddl.first().and_then(|row| row.as_ref(2)).and_then(value_to_string) else {
            continue; // routine vanished / not visible — skip
        };
        let create = requalify_schema(&strip_definer(&create), source_db, target_db);
        for stmt in [format!("DROP {kw} IF EXISTS `{}`", r.name), create] {
            if let Err(e) = tconn.query_drop(&stmt).await {
                if continue_on_error {
                    failed += 1;
                    on_import
                        .send(ImportProgress::StmtError { index: 0, error: format!("{}: {e}", r.name) })
                        .ok();
                } else {
                    finish(&mut tconn).await;
                    let msg = format!("create {} `{}` failed: {e}", kw.to_lowercase(), r.name);
                    on_import
                        .send(ImportProgress::Failed { executed: executed as usize, error: msg.clone() })
                        .ok();
                    return Ok(ImportResult { executed: executed as usize, failed, error: Some(msg) });
                }
            } else {
                executed += 1;
            }
        }
    }

    finish(&mut tconn).await;
    on_import
        .send(ImportProgress::Done { executed: executed as usize, failed })
        .ok();
    Ok(ImportResult { executed: executed as usize, failed, error: None })
}

/// Copy structure and/or data from one SQL connection to another of the SAME
/// engine — Navicat-style "Data Transfer". Fused streaming: rows are read from
/// the source and written to the target in one pass, with NO intermediate dump
/// file and bounded memory (only one multi-row INSERT batch is buffered). MySQL
/// runs here (`mysql_transfer_streaming`); pg/mssql/sqlite run their native
/// streaming in `engines::transfer_streaming`. Progress reports over two
/// channels — `on_dump` (current source table) and `on_import` (rows copied);
/// one `transfer_id` cancels/pauses the whole run.
#[tauri::command]
#[allow(clippy::too_many_arguments)]
pub async fn db_transfer(
    source: DbConnectParams,
    source_db: String,
    target: DbConnectParams,
    target_db: String,
    tables: Vec<TableSel>,
    routines: Vec<RoutineSel>,
    continue_on_error: bool,
    transfer_id: String,
    on_dump: Channel<DumpProgress>,
    on_import: Channel<ImportProgress>,
) -> Result<ImportResult, String> {
    // v1 is same-engine: the dump is written in the source dialect, so the target
    // must speak it too. Cross-engine (translate schema + row-stream) is a later
    // phase. mysql/mariadb are wire-compatible for this purpose.
    let same = source.engine == target.engine
        || matches!(
            (source.engine.as_str(), target.engine.as_str()),
            ("mysql", "mariadb") | ("mariadb", "mysql")
        );
    if !same {
        return Err(format!(
            "Data Transfer needs the same engine on both sides for now (source is {}, target is {}).",
            source.engine, target.engine
        ));
    }

    // Only the tables the user actually wants (structure and/or data).
    let selection: Vec<TableSel> = tables
        .into_iter()
        .filter(|t| t.structure || t.data)
        .collect();
    if selection.is_empty() && routines.is_empty() {
        return Err("Select at least one object to transfer.".into());
    }
    let replaced: Vec<&str> = selection.iter().filter(|t| t.structure).map(|t| t.table.as_str()).collect();
    crate::protect::check_replace(&target, &target_db, &replaced).await?;

    let ctl = Arc::new(JobCtl {
        cancelled: AtomicBool::new(false),
        paused: AtomicBool::new(false),
    });
    JOBS.lock().unwrap().insert(transfer_id.clone(), ctl.clone());
    let _guard = CtlGuard(transfer_id);

    // Size the multi-row INSERTs to the DESTINATION's real capacity (e.g. MySQL
    // max_allowed_packet) so each statement is as large as the target accepts.
    let budget = insert_budget_for(&target).await;

    // MySQL/MariaDB → MySQL/MariaDB: fused STREAMING copy — read rows from the
    // source and write them to the target in one loop, with no temp dump file and
    // no waiting for a full dump before the writing starts. Bounded memory, live
    // progress, periodic commits so a huge table isn't one giant transaction.
    let mysqlish = |e: &str| e == "mysql" || e == "mariadb";
    if mysqlish(&source.engine) && mysqlish(&target.engine) {
        return mysql_transfer_streaming(
            &source, &source_db, &target, &target_db, &selection, &routines, budget, continue_on_error,
            &ctl, &on_dump, &on_import,
        )
        .await;
    }

    // Other same-engine pairs (pg/mssql/sqlite): fused engine-native streaming —
    // read rows from the source and write them straight to the target, no temp
    // dump file. Bounded memory, live progress, engine bulk-load tuning.
    crate::engines::transfer_streaming(
        &source, &source_db, &target, &target_db, &selection, budget, continue_on_error, &ctl,
        &on_dump, &on_import,
    )
    .await
}

/// Approximate row count per base table — for the Data Transfer picker. Uses the
/// engine's catalogue/statistics so it's instant even on huge schemas (MySQL
/// `information_schema.TABLE_ROWS`, pg `pg_class.reltuples`, MSSQL
/// `sys.partitions`) — these are ESTIMATES for row-store engines; SQLite has no
/// estimate so it runs an exact `COUNT(*)` (cheap for a local file). Returns a
/// `{ table: rows }` map; tables it can't measure are simply absent.
#[tauri::command]
pub async fn db_row_counts(
    params: DbConnectParams,
    database: String,
) -> Result<HashMap<String, i64>, String> {
    let engine = params.engine.as_str();
    let mut out: HashMap<String, i64> = HashMap::new();

    if crate::engines::handles(engine) {
        let mut p = params.clone();
        p.database = Some(database.clone());
        if engine == "sqlite" {
            let objs = crate::engines::schema_objects(&p, &database).await?;
            for t in objs.tables {
                let r = crate::engines::query(
                    &p,
                    &format!("SELECT COUNT(*) FROM {}", q_ident("sqlite", &t)),
                    None,
                )
                .await?;
                let n = r
                    .rows
                    .first()
                    .and_then(|row| row.first())
                    .and_then(|v| v.as_deref())
                    .and_then(|s| s.parse::<i64>().ok())
                    .unwrap_or(0);
                out.insert(t, n);
            }
            return Ok(out);
        }
        let sql = if engine == "postgres" {
            "SELECT c.relname, c.reltuples::bigint FROM pg_class c \
             JOIN pg_namespace n ON n.oid = c.relnamespace \
             WHERE c.relkind = 'r' AND n.nspname NOT IN ('pg_catalog','information_schema')"
        } else {
            // mssql
            "SELECT t.name, SUM(p.rows) FROM sys.tables t \
             JOIN sys.partitions p ON p.object_id = t.object_id \
             WHERE p.index_id IN (0,1) GROUP BY t.name"
        };
        let r = crate::engines::query(&p, sql, None).await?;
        for row in r.rows {
            if let Some(Some(name)) = row.first() {
                let n = row
                    .get(1)
                    .and_then(|v| v.as_deref())
                    .and_then(|s| s.parse::<f64>().ok())
                    .map(|f| f as i64)
                    .unwrap_or(0)
                    .max(0);
                out.insert(name.clone(), n);
            }
        }
        return Ok(out);
    }

    // MySQL / MariaDB: one information_schema query; TABLE_ROWS is an estimate.
    let pool = get_pool(&params).await.unwrap();
    let mut conn = pool
        .get_conn()
        .await
        .map_err(|e| format!("connect failed: {e}"))?;
    let rows: Vec<(String, Option<i64>)> = conn
        .query(format!(
            "SELECT TABLE_NAME, TABLE_ROWS FROM information_schema.TABLES \
             WHERE TABLE_SCHEMA='{}' AND TABLE_TYPE='BASE TABLE'",
            database.replace('\'', "''")
        ))
        .await
        .map_err(|e| format!("row counts failed: {e}"))?;
    for (t, n) in rows {
        out.insert(t, n.unwrap_or(0));
    }
    Ok(out)
}

#[cfg(test)]
mod tests {
    use super::*;

    // The dump throttle sleeps `ratio` seconds per second of reading, so 100%
    // never sleeps and each lower step owes progressively more idle time.
    #[test]
    fn throttle_ratio_scales_with_percent() {
        assert_eq!(DumpThrottle::new(100).ratio, 0.0); // full speed → no sleep
        assert!((DumpThrottle::new(50).ratio - 1.0).abs() < 1e-9); // ≈half rate
        assert!((DumpThrottle::new(25).ratio - 3.0).abs() < 1e-9); // ≈quarter rate
        assert!(DumpThrottle::new(0).ratio.is_finite()); // clamps to 1% → never divides by zero
    }

    #[test]
    fn requalify_schema_rewrites_only_the_source_db() {
        let ddl = "CREATE VIEW `v` AS select * from `myprojek2`.`t1` join `myprojek2_backup`.`t2`";
        let out = requalify_schema(ddl, "myprojek2", "myprojek2_stg");
        // the source db is rewritten; a longer name that merely starts the same is NOT
        assert!(out.contains("`myprojek2_stg`.`t1`"));
        assert!(out.contains("`myprojek2_backup`.`t2`"));
        assert!(!out.contains("`myprojek2`.`t1`"));
        // same name → unchanged
        assert_eq!(requalify_schema(ddl, "myprojek2", "myprojek2"), ddl);
    }

    #[test]
    fn create_or_replace_view_injects_once() {
        let v = "CREATE ALGORITHM=UNDEFINED SQL SECURITY DEFINER VIEW `v` AS select 1";
        let r = create_or_replace_view(v);
        assert!(r.starts_with("CREATE OR REPLACE ALGORITHM=UNDEFINED"));
        // idempotent — doesn't double-insert
        assert_eq!(create_or_replace_view(&r), r);
    }

    #[test]
    fn strip_definer_removes_user_host_only() {
        // SHOW CREATE VIEW form (backtick-quoted user@host).
        let v = "CREATE ALGORITHM=UNDEFINED DEFINER=`root`@`%` SQL SECURITY DEFINER VIEW `v` AS select 1";
        let s = strip_definer(v);
        assert_eq!(
            s,
            "CREATE ALGORITHM=UNDEFINED SQL SECURITY DEFINER VIEW `v` AS select 1"
        );
        assert!(!s.contains("DEFINER=") && !s.contains("root"));
        // Single-quoted user@host is also removed.
        let q = "CREATE DEFINER='admin'@'localhost' VIEW `w` AS select 2";
        assert_eq!(strip_definer(q), "CREATE VIEW `w` AS select 2");
        // No DEFINER, and the already-portable CURRENT_USER, are left untouched.
        let plain = "CREATE TABLE `t` (id INT)";
        assert_eq!(strip_definer(plain), plain);
        let cur = "CREATE DEFINER=CURRENT_USER VIEW `w` AS select 3";
        assert_eq!(strip_definer(cur), cur);
    }

    #[test]
    fn split_statements_handles_delimiter() {
        // Default `;` unchanged.
        assert_eq!(
            split_statements("SELECT 1; SELECT 2;"),
            vec!["SELECT 1".to_string(), "SELECT 2".to_string()]
        );
        // A DELIMITER block keeps the routine's interior `;` as one statement and
        // emits nothing for the DELIMITER lines themselves.
        let script = "DELIMITER ;;\nCREATE PROCEDURE p() BEGIN SELECT 1; SELECT 2; END;;\nDELIMITER ;\nSELECT 3;";
        assert_eq!(
            split_statements(script),
            vec![
                "CREATE PROCEDURE p() BEGIN SELECT 1; SELECT 2; END".to_string(),
                "SELECT 3".to_string(),
            ]
        );
    }

    fn live_params(engine: &str, port_var: &str, pw_var: &str) -> DbConnectParams {
        DbConnectParams {
            engine: engine.into(),
            host: "127.0.0.1".into(),
            port: std::env::var(port_var).expect(port_var).parse().unwrap(),
            user: if engine == "postgres" { "postgres" } else { "root" }.into(),
            password: Some(std::env::var(pw_var).expect(pw_var)),
            database: None,
            file: None,
            profile_id: None,
            region: None,
            path_style: None,
            tls: None,
            ssl_mode: Some("disable".into()),
            ssl_ca: None,
            tls_host: None,
            ssl_cert: None,
            ssl_key: None,
        }
    }

    /// Run `sql` as a stoppable script, hit Stop after 1s, and check it came
    /// back fast with the right per-statement report; then the server must show
    /// no sleeping statement and the next Run must work.
    async fn stop_script(p: DbConnectParams, sleep_sql: &str, active_sql: &str) {
        let script = format!("SELECT 1; {sleep_sql}; SELECT 2");
        let job = format!("test-{}", p.engine);
        let run = tokio::spawn(db_query_multi(p.clone(), script, None, Some(job.clone())));
        tokio::time::sleep(Duration::from_secs(1)).await;
        let t = Instant::now();
        db_job_control(job, "cancel".into()).unwrap();
        let out = run.await.unwrap().expect("stopped run is Ok");
        let took = t.elapsed();
        println!("{}: stop took {took:?}", p.engine);
        assert!(took < Duration::from_millis(1500), "stop took {took:?}");
        assert_eq!(out.len(), 2, "statement 1 ran, statement 2 stopped");
        assert!(!out[0].cancelled && out[0].result.rows.len() == 1);
        assert!(out[1].cancelled && out[1].not_run == Some(1));
        let left = db_query(p.clone(), active_sql.into(), None).await.unwrap();
        assert_eq!(left.rows[0][0].as_deref(), Some("0"), "sleep still running on the server");
        let next = db_query_multi(p, "SELECT 42".into(), None, Some("test-next".into())).await.unwrap();
        assert_eq!(next[0].result.rows[0][0].as_deref(), Some("42"));
    }

    /// `BDK_MYSQL_PORT=… BDK_MYSQL_PW=… cargo test --lib stop_mysql -- --ignored --nocapture`
    #[tokio::test]
    #[ignore]
    async fn stop_mysql_query() {
        let mut p = live_params("mysql", "BDK_MYSQL_PORT", "BDK_MYSQL_PW");
        // Own pool key: a pool cached by another #[tokio::test] belongs to that
        // test's (now dropped) runtime.
        p.database = Some("mysql".into());
        stop_script(
            p,
            "SELECT SLEEP(60)",
            "SELECT COUNT(*) FROM information_schema.PROCESSLIST WHERE INFO LIKE 'SELECT SLEEP(60)%'",
        )
        .await;
    }

    /// Stop inside a manual transaction: KILL QUERY ends the statement only, so
    /// the transaction (and the row inserted before it) is still there to roll back.
    #[tokio::test]
    #[ignore]
    async fn stop_mysql_in_transaction() {
        let mut p = live_params("mysql", "BDK_MYSQL_PORT", "BDK_MYSQL_PW");
        db_query(p.clone(), "CREATE DATABASE IF NOT EXISTS bdk_cancel".into(), None).await.unwrap();
        p.database = Some("bdk_cancel".into());
        db_query(p.clone(), "CREATE TABLE IF NOT EXISTS t(id INT)".into(), None).await.unwrap();
        db_query(p.clone(), "DELETE FROM t".into(), None).await.unwrap();
        db_tx_begin(p.clone(), "tx1".into()).await.unwrap();
        db_tx_exec("tx1".into(), "INSERT INTO t VALUES (1)".into(), None, None).await.unwrap();
        let run = tokio::spawn(db_tx_exec("tx1".into(), "SELECT SLEEP(61)".into(), None, Some("tx-job".into())));
        tokio::time::sleep(Duration::from_secs(1)).await;
        let t = Instant::now();
        db_job_control("tx-job".into(), "cancel".into()).unwrap();
        let out = run.await.unwrap().unwrap();
        assert!(t.elapsed() < Duration::from_millis(1500));
        assert!(out[0].cancelled);
        let seen = db_tx_exec("tx1".into(), "SELECT COUNT(*) FROM t".into(), None, None).await.unwrap();
        assert_eq!(seen[0].result.rows[0][0].as_deref(), Some("1"), "tx still open with its row");
        db_tx_rollback("tx1".into()).await.unwrap();
        let after = db_query(p, "SELECT COUNT(*) FROM t".into(), None).await.unwrap();
        assert_eq!(after.rows[0][0].as_deref(), Some("0"));
    }

    /// `BDK_PG_PORT=… BDK_PG_PW=… cargo test --lib stop_pg -- --ignored --nocapture`
    #[tokio::test]
    #[ignore]
    async fn stop_pg_query() {
        let p = live_params("postgres", "BDK_PG_PORT", "BDK_PG_PW");
        stop_script(
            p,
            "SELECT pg_sleep(60)",
            "SELECT COUNT(*) FROM pg_stat_activity WHERE state = 'active' AND query LIKE 'SELECT pg_sleep(60)%'",
        )
        .await;
    }

    /// SQLite: sqlite3_interrupt stops a long recursive CTE.
    #[tokio::test]
    async fn stop_sqlite_query() {
        let dir = std::env::temp_dir().join(format!("bdk-cancel-{}.sqlite", std::process::id()));
        let mut p = live_params_sqlite();
        p.file = Some(dir.to_string_lossy().into_owned());
        let long = "WITH RECURSIVE c(x) AS (SELECT 1 UNION ALL SELECT x+1 FROM c) SELECT COUNT(*) FROM c";
        let run = tokio::spawn(db_query_multi(p.clone(), format!("SELECT 1; {long}; SELECT 2"), None, Some("test-sqlite".into())));
        tokio::time::sleep(Duration::from_millis(500)).await;
        let t = Instant::now();
        db_job_control("test-sqlite".into(), "cancel".into()).unwrap();
        let out = run.await.unwrap().unwrap();
        assert!(t.elapsed() < Duration::from_millis(1000), "stop took {:?}", t.elapsed());
        assert_eq!(out.len(), 2);
        assert!(out[1].cancelled && out[1].not_run == Some(1));
        let next = db_query_multi(p, "SELECT 42".into(), None, None).await.unwrap();
        assert_eq!(next[0].result.rows[0][0].as_deref(), Some("42"));
        let _ = std::fs::remove_file(dir);
    }

    fn live_params_sqlite() -> DbConnectParams {
        DbConnectParams { engine: "sqlite".into(), host: String::new(), port: 0, user: String::new(), ..live_params_blank() }
    }
    fn live_params_blank() -> DbConnectParams {
        DbConnectParams {
            engine: String::new(), host: String::new(), port: 0, user: String::new(), password: None,
            database: None, file: None, profile_id: None, region: None, path_style: None, tls: None,
            ssl_mode: None, ssl_ca: None, tls_host: None, ssl_cert: None, ssl_key: None,
        }
    }

    /// A Stop that lands before the job registers still cancels it.
    #[test]
    fn cancel_before_register_is_kept() {
        db_job_control("early".into(), "cancel".into()).unwrap();
        let (ctl, _g) = register_job("early");
        assert!(ctl.cancelled.load(Ordering::Relaxed));
        let (ctl2, _g2) = register_job("early");
        assert!(!ctl2.cancelled.load(Ordering::Relaxed), "used once");
    }

    /// Live check against the docker MariaDB that the throttle genuinely paces a
    /// streaming read — 50% should take markedly longer than 100% for the same
    /// table — using the exact loop shape the dump uses (pace() every 200 rows).
    /// Run with: `MARIA_PW=… cargo test --lib throttle_paces_stream -- --ignored --nocapture`
    #[tokio::test]
    #[ignore]
    async fn throttle_paces_stream() {
        let pw = std::env::var("MARIA_PW").expect("set MARIA_PW to the docker root password");
        let params = DbConnectParams {
            engine: "mysql".into(),
            host: "127.0.0.1".into(),
            port: 3306,
            user: "root".into(),
            password: Some(pw),
            database: Some("smsv2".into()),
            file: None,
            profile_id: None,
            region: None,
            path_style: None,
            tls: None, ssl_mode: None, ssl_ca: None, tls_host: None, ssl_cert: None, ssl_key: None,
        };

        async fn scan(params: &DbConnectParams, pct: u8) -> std::time::Duration {
            let pool = get_pool(params).await.unwrap();
            let mut conn = pool.get_conn().await.expect("conn");
            let mut throttle = DumpThrottle::new(pct);
            let t0 = Instant::now();
            let mut result = conn.query_iter("SELECT * FROM invoices").await.expect("query");
            let mut n = 0u64;
            if let Some(mut stream) = result.stream::<Row>().await.expect("stream") {
                while let Some(row) = stream.next().await {
                    let _ = row.expect("row");
                    n += 1;
                    if n % 200 == 0 {
                        throttle.pace().await;
                    }
                }
            }
            drop(result);
            let d = t0.elapsed();
            println!("pct={pct} rows={n} elapsed={d:?}");
            d
        }

        let _ = scan(&params, 100).await; // warm the buffer pool so both runs compare fairly
        let full = scan(&params, 100).await;
        let half = scan(&params, 50).await;
        println!(
            "full={full:?} half={half:?} ratio={:.2}",
            half.as_secs_f64() / full.as_secs_f64()
        );
        assert!(
            half.as_secs_f64() > full.as_secs_f64() * 1.5,
            "50% ({half:?}) should be markedly slower than 100% ({full:?})"
        );
    }

    /// Live check that the dump emits every base table before any view, even
    /// when a view sorts BEFORE its table alphabetically (the old interleaved
    /// order would create the view first and fail the re-import).
    /// Run: `MARIA_PW=… cargo test --lib dump_orders_views_last -- --ignored --nocapture`
    /// Cancel must end a dump whose read is stalled on the network. Against a
    /// docker MySQL with a big table: start a dump, `docker pause` the server
    /// mid-stream, cancel, and expect the dump to return within seconds.
    /// Run with: `BD_MYSQL_STALL="port:password:db:table:container" cargo test --lib cancel_ends_stalled_dump -- --ignored --nocapture`
    #[tokio::test(flavor = "multi_thread")]
    #[ignore]
    async fn cancel_ends_stalled_dump() {
        use tauri::ipc::{Channel, InvokeResponseBody};
        let _ = rustls::crypto::ring::default_provider().install_default();
        let spec = std::env::var("BD_MYSQL_STALL").expect("set BD_MYSQL_STALL");
        let v: Vec<String> = spec.split(':').map(String::from).collect();
        let params = DbConnectParams {
            engine: "mysql".into(),
            host: "127.0.0.1".into(),
            port: v[0].parse().unwrap(),
            user: "root".into(),
            password: Some(v[1].clone()),
            database: Some(v[2].clone()),
            file: None,
            profile_id: None,
            region: None,
            path_style: None,
            tls: None, ssl_mode: None, ssl_ca: None, tls_host: None, ssl_cert: None, ssl_key: None,
        };
        let params2 = params.clone();
        let ctl = Arc::new(JobCtl { cancelled: AtomicBool::new(false), paused: AtomicBool::new(false) });
        let (db, table, container) = (v[2].clone(), v[3].clone(), v[4].clone());
        let c2 = ctl.clone();
        let job = tokio::spawn(async move {
            let ch = Channel::new(|_: InvokeResponseBody| Ok(()));
            let mut out = std::io::sink();
            mysql_dump_to_writer(&params, &db, Some(table), None, InsertBudget::default(), 20, &mut out, &c2, &ch).await
        });
        tokio::time::sleep(Duration::from_millis(1500)).await;
        assert!(!job.is_finished(), "dump finished before the stall — use a bigger table");
        std::process::Command::new("docker").args(["pause", &container]).status().unwrap();
        tokio::time::sleep(Duration::from_secs(3)).await;
        let t0 = Instant::now();
        ctl.cancelled.store(true, Ordering::Relaxed);
        let res = tokio::time::timeout(Duration::from_secs(20), job).await;
        std::process::Command::new("docker").args(["unpause", &container]).status().unwrap();
        let took = t0.elapsed();
        println!("cancel took {took:?}: {res:?}");
        assert!(res.is_ok(), "cancel did not end the stalled dump");
        assert!(took < Duration::from_secs(10));
        // The pool must still hand out a working connection afterwards.
        tokio::time::sleep(Duration::from_secs(2)).await;
        let n: Option<u64> = get_pool(&params2).await.unwrap().get_conn().await.unwrap()
            .query_first("SELECT 1").await.unwrap();
        assert_eq!(n, Some(1));
    }

    /// Pause holds a running dump still and Resume carries it on to the end.
    /// Run with: `BD_MYSQL_STALL="port:password:db:table:container" cargo test --lib pause_resume_dump -- --ignored --nocapture`
    #[tokio::test(flavor = "multi_thread")]
    #[ignore]
    async fn pause_resume_dump() {
        use std::sync::atomic::AtomicU64;
        use tauri::ipc::{Channel, InvokeResponseBody};
        let _ = rustls::crypto::ring::default_provider().install_default();
        let spec = std::env::var("BD_MYSQL_STALL").expect("set BD_MYSQL_STALL");
        let v: Vec<String> = spec.split(':').map(String::from).collect();
        let params = DbConnectParams {
            engine: "mysql".into(),
            host: "127.0.0.1".into(),
            port: v[0].parse().unwrap(),
            user: "root".into(),
            password: Some(v[1].clone()),
            database: Some(v[2].clone()),
            file: None,
            profile_id: None,
            region: None,
            path_style: None,
            tls: None, ssl_mode: None, ssl_ca: None, tls_host: None, ssl_cert: None, ssl_key: None,
        };
        let ctl = Arc::new(JobCtl { cancelled: AtomicBool::new(false), paused: AtomicBool::new(false) });
        let events = Arc::new(AtomicU64::new(0));
        let ev = events.clone();
        let (db, table) = (v[2].clone(), v[3].clone());
        let c2 = ctl.clone();
        let job = tokio::spawn(async move {
            let ch = Channel::new(move |_: InvokeResponseBody| {
                ev.fetch_add(1, Ordering::Relaxed);
                Ok(())
            });
            let mut out = std::io::sink();
            mysql_dump_to_writer(&params, &db, Some(table), None, InsertBudget::default(), 20, &mut out, &c2, &ch).await
        });
        tokio::time::sleep(Duration::from_millis(1000)).await;
        ctl.paused.store(true, Ordering::Relaxed);
        tokio::time::sleep(Duration::from_millis(500)).await;
        let a = events.load(Ordering::Relaxed);
        tokio::time::sleep(Duration::from_secs(2)).await;
        let b = events.load(Ordering::Relaxed);
        println!("while paused: {a} -> {b} events");
        assert!(b - a <= 1, "dump kept going while paused");
        ctl.paused.store(false, Ordering::Relaxed);
        let res = tokio::time::timeout(Duration::from_secs(120), job).await.expect("resume never finished");
        let (rows, _) = res.unwrap().unwrap();
        println!("resumed and finished: {rows} rows");
        assert!(rows > 0 && events.load(Ordering::Relaxed) > b);
    }

    #[tokio::test]
    #[ignore]
    async fn dump_orders_views_last() {
        use tauri::ipc::{Channel, InvokeResponseBody};
        let pw = std::env::var("MARIA_PW").expect("set MARIA_PW");
        let params = DbConnectParams {
            engine: "mysql".into(),
            host: "127.0.0.1".into(),
            port: 3306,
            user: "root".into(),
            password: Some(pw),
            database: Some("view_order_test".into()),
            file: None,
            profile_id: None,
            region: None,
            path_style: None,
            tls: None, ssl_mode: None, ssl_ca: None, tls_host: None, ssl_cert: None, ssl_key: None,
        };
        // `aaa_view` sorts before `zzz_base`, so without the fix the view would
        // be dumped first.
        {
            let noschema = DbConnectParams { database: None, ..params.clone() };
            let mut c = get_pool(&noschema).await.unwrap().get_conn().await.expect("conn");
            for sql in [
                "DROP DATABASE IF EXISTS view_order_test",
                "CREATE DATABASE view_order_test",
                "USE view_order_test",
                "CREATE TABLE zzz_base (id INT PRIMARY KEY)",
                "INSERT INTO zzz_base VALUES (1),(2)",
                "CREATE VIEW aaa_view AS SELECT id FROM zzz_base",
            ] {
                c.query_drop(sql).await.expect(sql);
            }
        }
        let ctl = Arc::new(JobCtl {
            cancelled: AtomicBool::new(false),
            paused: AtomicBool::new(false),
        });
        let ch = Channel::new(|_: InvokeResponseBody| Ok(()));
        let mut out: Vec<u8> = Vec::new();
        mysql_dump_to_writer(
            &params,
            "view_order_test",
            None,
            None,
            InsertBudget::default(),
            100,
            &mut out,
            &ctl,
            &ch,
        )
        .await
        .expect("dump");
        let sql = String::from_utf8_lossy(&out);
        let tbl_pos = sql.find("CREATE TABLE `zzz_base`").expect("table create present");
        let view_pos = sql.find("aaa_view").expect("view present");
        println!("tbl_pos={tbl_pos} view_pos={view_pos}");
        assert!(tbl_pos < view_pos, "base table must be dumped before the view");
        assert!(!sql.contains("DEFINER="), "the view's DEFINER must be stripped:\n{sql}");
        {
            let noschema = DbConnectParams { database: None, ..params.clone() };
            let mut c = get_pool(&noschema).await.unwrap().get_conn().await.expect("conn");
            c.query_drop("DROP DATABASE IF EXISTS view_order_test").await.ok();
        }
    }

    /// Live round-trip: a whole-database dump carries stored routines, triggers
    /// and events (DEFINER-stripped, DELIMITER-wrapped), and re-imports through
    /// our own streaming splitter — the compound bodies come back intact.
    /// Run: `MARIA_PW=… cargo test --lib dump_reimports_objects -- --ignored --nocapture`
    #[tokio::test]
    #[ignore]
    async fn dump_reimports_objects() {
        use std::io::Cursor;
        use tauri::ipc::{Channel, InvokeResponseBody};
        let pw = std::env::var("MARIA_PW").expect("set MARIA_PW");
        let p = |db: Option<&str>| DbConnectParams {
            engine: "mysql".into(),
            host: "127.0.0.1".into(),
            port: 3306,
            user: "root".into(),
            password: Some(pw.clone()),
            database: db.map(String::from),
            file: None,
            profile_id: None,
            region: None,
            path_style: None,
            tls: None, ssl_mode: None, ssl_ca: None, tls_host: None, ssl_cert: None, ssl_key: None,
        };
        {
            let mut c = get_pool(&p(None)).await.unwrap().get_conn().await.expect("conn");
            for sql in [
                "DROP DATABASE IF EXISTS obj_dump_src",
                "CREATE DATABASE obj_dump_src",
                "USE obj_dump_src",
                "CREATE TABLE t (id INT PRIMARY KEY, n INT)",
                "INSERT INTO t(id,n) VALUES (1,1)",
                "CREATE FUNCTION f_add(a INT) RETURNS INT DETERMINISTIC RETURN a+1",
                "CREATE PROCEDURE p_ins(x INT) BEGIN INSERT INTO t(id) VALUES(x); END",
                "CREATE TRIGGER tr_bi BEFORE INSERT ON t FOR EACH ROW BEGIN SET NEW.n = 7; END",
                "CREATE EVENT ev_x ON SCHEDULE EVERY 1 DAY DO DELETE FROM t WHERE id<0",
            ] {
                c.query_drop(sql).await.expect(sql);
            }
        }
        let ctl = Arc::new(JobCtl {
            cancelled: AtomicBool::new(false),
            paused: AtomicBool::new(false),
        });
        let ch = Channel::new(|_: InvokeResponseBody| Ok(()));
        let mut out: Vec<u8> = Vec::new();
        mysql_dump_to_writer(&p(Some("obj_dump_src")), "obj_dump_src", None, None, InsertBudget::default(), 100, &mut out, &ctl, &ch)
            .await
            .expect("dump");
        let dump = String::from_utf8_lossy(&out);
        assert!(dump.contains("DELIMITER ;;"), "routines must be DELIMITER-wrapped");
        assert!(!dump.contains("DEFINER="), "DEFINER must be stripped:\n{dump}");
        // Re-import through the real streaming splitter into a fresh database.
        {
            let mut c = get_pool(&p(None)).await.unwrap().get_conn().await.expect("conn");
            c.query_drop("DROP DATABASE IF EXISTS obj_dump_dst").await.ok();
            c.query_drop("CREATE DATABASE obj_dump_dst").await.expect("create");
            c.query_drop("USE obj_dump_dst").await.expect("use");
            let mut reader = crate::sql_import::SqlStatementReader::from_reader(Cursor::new(out.clone()), None);
            while let Some(stmt) = reader.next() {
                let stmt = stmt.expect("read");
                c.query_drop(&stmt).await.unwrap_or_else(|e| panic!("stmt failed: {e}\n>>> {stmt}"));
            }
        }
        let mut c = get_pool(&p(None)).await.unwrap().get_conn().await.expect("conn");
        let routines: i64 = c
            .query_first("SELECT COUNT(*) FROM information_schema.ROUTINES WHERE ROUTINE_SCHEMA='obj_dump_dst'")
            .await
            .unwrap()
            .unwrap_or(0);
        let triggers: i64 = c
            .query_first("SELECT COUNT(*) FROM information_schema.TRIGGERS WHERE TRIGGER_SCHEMA='obj_dump_dst'")
            .await
            .unwrap()
            .unwrap_or(0);
        let events: i64 = c
            .query_first("SELECT COUNT(*) FROM information_schema.EVENTS WHERE EVENT_SCHEMA='obj_dump_dst'")
            .await
            .unwrap()
            .unwrap_or(0);
        println!("routines={routines} triggers={triggers} events={events}");
        assert_eq!(routines, 2, "both routines re-imported");
        assert_eq!(triggers, 1, "trigger re-imported");
        assert_eq!(events, 1, "event re-imported");
        c.query_drop("DROP DATABASE IF EXISTS obj_dump_src").await.ok();
        c.query_drop("DROP DATABASE IF EXISTS obj_dump_dst").await.ok();
    }

    /// Live check that the dump omits generated columns from INSERTs. Dumps a
    /// table that has a STORED generated column and asserts the column list is
    /// explicit and excludes it (so the dump re-imports cleanly).
    /// Run: `MARIA_PW=… cargo test --lib dump_omits_generated_columns -- --ignored --nocapture`
    #[tokio::test]
    #[ignore]
    async fn dump_omits_generated_columns() {
        use tauri::ipc::{Channel, InvokeResponseBody};
        let pw = std::env::var("MARIA_PW").expect("set MARIA_PW");
        let params = DbConnectParams {
            engine: "mysql".into(),
            host: "127.0.0.1".into(),
            port: 3306,
            user: "root".into(),
            password: Some(pw),
            database: Some("myprojek2_prod_local".into()),
            file: None,
            profile_id: None,
            region: None,
            path_style: None,
            tls: None, ssl_mode: None, ssl_ca: None, tls_host: None, ssl_cert: None, ssl_key: None,
        };
        let ctl = Arc::new(JobCtl {
            cancelled: AtomicBool::new(false),
            paused: AtomicBool::new(false),
        });
        let ch = Channel::new(|_: InvokeResponseBody| Ok(()));
        let mut out: Vec<u8> = Vec::new();
        mysql_dump_to_writer(
            &params,
            "myprojek2_prod_local",
            Some("user_organization".into()),
            None,
            InsertBudget::default(),
            100,
            &mut out,
            &ctl,
            &ch,
        )
        .await
        .expect("dump");
        let sql = String::from_utf8_lossy(&out);
        let insert = sql
            .lines()
            .find(|l| l.starts_with("INSERT INTO `user_organization`"))
            .expect("an INSERT for user_organization");
        let head = &insert[..insert.find(" VALUES ").expect("VALUES")];
        println!("INSERT head: {head}");
        assert!(!head.contains("active_membership_key"), "generated column must be omitted");
        assert!(head.contains("(`id`,"), "must use an explicit column list");
        assert!(head.contains("`users_id`"), "must still include real columns");
    }

    /// Live check that a multi-statement Run returns one grid per statement.
    /// Run: `MARIA_PW=… cargo test --lib query_multi_runs_all -- --ignored --nocapture`
    #[tokio::test]
    #[ignore]
    async fn query_multi_runs_all() {
        let pw = std::env::var("MARIA_PW").expect("set MARIA_PW");
        let params = DbConnectParams {
            engine: "mysql".into(),
            host: "127.0.0.1".into(),
            port: 3306,
            user: "root".into(),
            password: Some(pw),
            database: Some("smsv2".into()),
            file: None,
            profile_id: None,
            region: None,
            path_style: None,
            tls: None, ssl_mode: None, ssl_ca: None, tls_host: None, ssl_cert: None, ssl_key: None,
        };
        let out = db_query_multi(
            params,
            "select * from audits where id = 1; select * from audits where id = 3;".into(),
            Some(1000),
            None,
        )
        .await
        .expect("multi query");
        println!("results={} r1={} r2={}", out.len(), out[0].result.rows.len(), out[1].result.rows.len());
        assert_eq!(out.len(), 2, "both statements should yield a result set");
        assert!(!out[0].statement.is_empty(), "each result carries its statement text");
    }

    /// Integration test against the local docker MariaDB. Run with:
    /// `cargo test --ignored show_databases`
    #[tokio::test]
    #[ignore]
    async fn show_databases() {
        let params = DbConnectParams {
            engine: "mysql".into(),
            host: "127.0.0.1".into(),
            port: 3306,
            user: "root".into(),
            password: Some("12345".into()),
            database: None,
            file: None,
            profile_id: None,
            region: None,
            path_style: None,
            tls: None, ssl_mode: None, ssl_ca: None, tls_host: None, ssl_cert: None, ssl_key: None,
        };
        let r = db_query(params, "SHOW DATABASES;".into(), None).await.unwrap();
        assert!(!r.rows.is_empty(), "expected at least one database");
        assert_eq!(r.columns.len(), 1);
    }

    /// Verifies editable-source detection from column metadata against MariaDB.
    /// Run with `cargo test --ignored source_detection`.
    #[tokio::test]
    #[ignore]
    async fn source_detection() {
        fn params(db: Option<&str>) -> DbConnectParams {
            DbConnectParams {
                engine: "mysql".into(), host: "127.0.0.1".into(), port: 3306,
                user: "root".into(), password: Some("12345".into()),
                database: db.map(str::to_string), file: None, profile_id: None,
                region: None, path_style: None, tls: None, ssl_mode: None, ssl_ca: None, tls_host: None, ssl_cert: None, ssl_key: None,
            }
        }
        let db = "bdk_source_test";
        {
            let mut c = get_pool(&params(None)).await.unwrap().get_conn().await.unwrap();
            c.query_drop(format!("DROP DATABASE IF EXISTS {db}")).await.unwrap();
            c.query_drop(format!("CREATE DATABASE {db}")).await.unwrap();
            c.query_drop(format!("USE {db}")).await.unwrap();
            c.query_drop("CREATE TABLE t (id INT PRIMARY KEY, name VARCHAR(20))").await.unwrap();
            c.query_drop("CREATE TABLE u (id INT PRIMARY KEY, t_id INT)").await.unwrap();
            c.query_drop("INSERT INTO t VALUES (1,'a'),(2,'b')").await.unwrap();
            c.query_drop("INSERT INTO u VALUES (10,1)").await.unwrap();
        }
        let q = |sql: &str| db_query(params(Some(db)), sql.to_string(), None);

        // Plain single-table SELECT * -> editable source detected.
        let r = q("SELECT * FROM t").await.unwrap();
        assert_eq!((r.source_db.as_deref(), r.source_table.as_deref()), (Some(db), Some("t")), "SELECT *");

        // Subset of unaliased columns -> still detected.
        let r = q("SELECT name, id FROM t WHERE id > 0 ORDER BY id LIMIT 5").await.unwrap();
        assert_eq!(r.source_table.as_deref(), Some("t"), "subset unaliased");

        // Aliased column -> NOT detected (grid name != real column).
        let r = q("SELECT id, name AS label FROM t").await.unwrap();
        assert_eq!(r.source_table, None, "aliased column");

        // Computed column -> NOT detected.
        let r = q("SELECT id, name, NOW() FROM t").await.unwrap();
        assert_eq!(r.source_table, None, "computed column");

        // Columns spanning two tables -> NOT detected.
        let r = q("SELECT t.name, u.t_id FROM t JOIN u ON u.t_id = t.id").await.unwrap();
        assert_eq!(r.source_table, None, "columns from two tables");

        // Self-join: columns from two ALIASES of the same table -> NOT detected
        // (a pk UPDATE mixing both aliases' columns would corrupt the wrong row).
        let r = q("SELECT a.id, b.name FROM t a JOIN t b ON b.id = a.id").await.unwrap();
        assert_eq!(r.source_table, None, "self-join (two aliases of one table)");

        get_pool(&params(None)).await.unwrap().get_conn().await.unwrap()
            .query_drop(format!("DROP DATABASE {db}")).await.unwrap();
    }

    /// MySQL table introspection (designer Design mode) against the local
    /// MariaDB. Run with `cargo test --ignored mysql_table_schema`.
    #[tokio::test]
    #[ignore]
    async fn mysql_table_schema_smoke() {
        fn params(db: Option<&str>) -> DbConnectParams {
            DbConnectParams {
                engine: "mysql".into(), host: "127.0.0.1".into(), port: 3306,
                user: "root".into(), password: Some("12345".into()),
                database: db.map(str::to_string), file: None, profile_id: None,
                region: None, path_style: None, tls: None, ssl_mode: None, ssl_ca: None, tls_host: None, ssl_cert: None, ssl_key: None,
            }
        }
        let db = "bdk_schema_test";
        {
            let mut c = get_pool(&params(None)).await.unwrap().get_conn().await.unwrap();
            c.query_drop(format!("DROP DATABASE IF EXISTS {db}")).await.unwrap();
            c.query_drop(format!("CREATE DATABASE {db}")).await.unwrap();
            c.query_drop(format!("USE {db}")).await.unwrap();
            c.query_drop("CREATE TABLE parent (id BIGINT PRIMARY KEY, name VARCHAR(50))").await.unwrap();
            c.query_drop(
                "CREATE TABLE child (\
                   id INT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY, \
                   parent_id BIGINT, \
                   note VARCHAR(120) NOT NULL DEFAULT 'x', \
                   CONSTRAINT fk_parent FOREIGN KEY (parent_id) REFERENCES parent(id) ON DELETE CASCADE, \
                   KEY idx_note (note))",
            ).await.unwrap();
        }
        let s = db_table_schema(params(Some(db)), db.into(), "child".into()).await.unwrap();
        let id = s.columns.iter().find(|c| c.name == "id").unwrap();
        assert!(id.pk && id.auto_increment, "id should be PK + auto_increment");
        assert!(id.data_type.contains("unsigned"), "unsigned preserved: {}", id.data_type);
        let note = s.columns.iter().find(|c| c.name == "note").unwrap();
        assert_eq!(note.length, "120");
        assert!(!note.nullable);
        assert!(note.default.contains('x'));
        assert_eq!(s.foreign_keys.len(), 1);
        assert_eq!(s.foreign_keys[0].name, "fk_parent");
        assert_eq!(s.foreign_keys[0].ref_table, "parent");
        assert_eq!(s.foreign_keys[0].on_delete, "CASCADE");
        assert!(s.indexes.iter().any(|i| i.name == "idx_note" && i.columns == vec!["note".to_string()]));

        get_pool(&params(None)).await.unwrap().get_conn().await.unwrap()
            .query_drop(format!("DROP DATABASE {db}")).await.unwrap();
    }

    /// User-management round-trip against the local MySQL/MariaDB: create an
    /// isolated account with a grant + limit, list it, read its detail, drop it.
    /// `cargo test --ignored mysql_user_mgmt`.
    #[tokio::test]
    #[ignore]
    async fn mysql_user_mgmt_smoke() {
        fn params() -> DbConnectParams {
            DbConnectParams {
                engine: "mysql".into(), host: "127.0.0.1".into(), port: 3306,
                user: "root".into(), password: Some("12345".into()),
                database: None, file: None, profile_id: None,
                region: None, path_style: None, tls: None, ssl_mode: None, ssl_ca: None, tls_host: None, ssl_cert: None, ssl_key: None,
            }
        }
        let _ = db_exec_user_sql(params(), vec!["DROP USER IF EXISTS 'bdk_um'@'%'".into()]).await;
        db_exec_user_sql(params(), vec![
            "CREATE USER 'bdk_um'@'%' IDENTIFIED BY 'sekret'".into(),
            "GRANT SELECT, INSERT ON `mysql`.* TO 'bdk_um'@'%'".into(),
            "GRANT USAGE ON *.* TO 'bdk_um'@'%' WITH MAX_USER_CONNECTIONS 5".into(),
        ]).await.expect("create + grant");

        let users = db_list_users(params()).await.expect("list");
        assert!(users.iter().any(|u| u.name == "bdk_um" && u.host == "%"), "bdk_um listed");

        let detail = db_user_detail(params(), "bdk_um".into(), "%".into()).await.expect("detail");
        println!("GRANTS: {:?}", detail.grants);
        assert_eq!(detail.attributes.max_user_connections, 5, "limit round-trips");
        assert!(detail.grants.iter().any(|g| g.contains("SELECT")), "SELECT grant present");

        db_exec_user_sql(params(), vec!["DROP USER 'bdk_um'@'%'".into()]).await.expect("drop");
        let after = db_list_users(params()).await.expect("list2");
        assert!(!after.iter().any(|u| u.name == "bdk_um"), "bdk_um dropped");

        // Non-transactional contract: a bad middle statement leaves earlier ones applied.
        let _ = db_exec_user_sql(params(), vec!["DROP USER IF EXISTS 'bdk_um2'@'%'".into()]).await;
        let err = db_exec_user_sql(params(), vec![
            "CREATE USER 'bdk_um2'@'%' IDENTIFIED BY 'x'".into(),
            "GRANT BOGUSPRIV ON *.* TO 'bdk_um2'@'%'".into(),
        ]).await;
        assert!(err.is_err(), "bad statement errors");
        assert!(format!("{}", err.unwrap_err()).contains("statement 2"), "reports failing index");
        let after2 = db_list_users(params()).await.expect("list3");
        assert!(after2.iter().any(|u| u.name == "bdk_um2"), "stmt 1 committed despite stmt 2 failing");
        db_exec_user_sql(params(), vec!["DROP USER 'bdk_um2'@'%'".into()]).await.expect("cleanup");
    }

    /// SQLite dump -> import round-trip (self-contained, no server).
    /// `cargo test --ignored sqlite_dump_import`.
    #[tokio::test]
    #[ignore]
    async fn sqlite_dump_import_roundtrip() {
        use tauri::ipc::Channel;
        let src = format!("{}/bdk-dump-src.sqlite", std::env::temp_dir().display());
        let dst = format!("{}/bdk-dump-dst.sqlite", std::env::temp_dir().display());
        let _ = std::fs::remove_file(&src);
        let _ = std::fs::remove_file(&dst);
        {
            let c = rusqlite::Connection::open(&src).unwrap();
            c.execute_batch(
                "CREATE TABLE t(id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT NOT NULL, qty INT);\
                 INSERT INTO t(name,qty) VALUES('a',1),('O''Brien',2),('c',NULL);\
                 CREATE INDEX idx_name ON t(name);",
            )
            .unwrap();
            rusqlite::Connection::open(&dst).unwrap(); // empty destination
        }
        fn p(file: &str) -> DbConnectParams {
            DbConnectParams {
                engine: "sqlite".into(), host: String::new(), port: 0, user: String::new(),
                password: None, database: None, file: Some(file.into()), profile_id: None,
                region: None, path_style: None, tls: None, ssl_mode: None, ssl_ca: None, tls_host: None, ssl_cert: None, ssl_key: None,
            }
        }
        let ctl = Arc::new(JobCtl { cancelled: AtomicBool::new(false), paused: AtomicBool::new(false) });
        let mut buf: Vec<u8> = Vec::new();
        let dch: Channel<DumpProgress> = Channel::new(|_| Ok(()));
        let (rows, tables) = engine_dump_body(&p(&src), "main", None, None, InsertBudget::default(), &mut buf, &ctl, &dch).await.unwrap();
        assert_eq!((rows, tables), (3, 1));
        let dump = String::from_utf8(buf).unwrap();
        println!("--- SQLITE DUMP ---\n{dump}");

        let dump_path = format!("{dst}.import.sql");
        std::fs::write(&dump_path, dump.as_bytes()).unwrap();
        let total_bytes = dump.len() as u64;
        let reader = crate::sql_import::SqlStatementReader::open(&dump_path, None).unwrap();
        let ich: Channel<ImportProgress> = Channel::new(|_| Ok(()));
        let res = engine_import_body(&p(&dst), "main", reader, &ctl, false, false, false, &ich, total_bytes).await.unwrap();
        assert_eq!(res.failed, 0, "import failed: {:?}", res.error);
        let _ = std::fs::remove_file(&dump_path);

        let q = crate::engines::query(&p(&dst), "SELECT id,name,qty FROM t ORDER BY id", None).await.unwrap();
        assert_eq!(q.rows.len(), 3);
        assert_eq!(q.rows[1][1].as_deref(), Some("O'Brien"), "quote round-trip");
        assert_eq!(q.rows[2][2], None, "NULL preserved");
        let idx = crate::engines::query(&p(&dst), "SELECT name FROM sqlite_master WHERE type='index' AND tbl_name='t'", None).await.unwrap();
        assert!(idx.rows.iter().any(|r| r[0].as_deref() == Some("idx_name")), "index recreated");
        let _ = std::fs::remove_file(&src);
        let _ = std::fs::remove_file(&dst);
    }

    /// db_transfer end-to-end (same-engine) with a per-table structure/data
    /// selection, using SQLite files so it needs no server. Proves the three
    /// modes: structure+data copies rows, structure-only makes an empty table,
    /// data-only appends into a pre-existing target table. Also that the
    /// transient temp dump is cleaned up. `cargo test --ignored transfer_selection`.
    #[tokio::test]
    #[ignore]
    async fn transfer_selection_sqlite() {
        use tauri::ipc::Channel;
        let src = format!("{}/bdk-xfer-src.sqlite", std::env::temp_dir().display());
        let dst = format!("{}/bdk-xfer-dst.sqlite", std::env::temp_dir().display());
        let _ = std::fs::remove_file(&src);
        let _ = std::fs::remove_file(&dst);
        {
            let c = rusqlite::Connection::open(&src).unwrap();
            c.execute_batch(
                "CREATE TABLE t1(id INTEGER PRIMARY KEY, name TEXT);\
                 CREATE TABLE t2(id INTEGER PRIMARY KEY, v INT);\
                 CREATE TABLE t3(id INTEGER PRIMARY KEY, note TEXT);\
                 INSERT INTO t1 VALUES(1,'a'),(2,'b'),(3,'c');\
                 INSERT INTO t2 VALUES(10,100),(20,200);\
                 INSERT INTO t3 VALUES(7,'seven'),(8,'eight');",
            )
            .unwrap();
            // Target pre-exists t3 — a data-only transfer appends into it.
            let d = rusqlite::Connection::open(&dst).unwrap();
            d.execute_batch("CREATE TABLE t3(id INTEGER PRIMARY KEY, note TEXT);").unwrap();
        }
        fn p(file: &str) -> DbConnectParams {
            DbConnectParams {
                engine: "sqlite".into(), host: String::new(), port: 0, user: String::new(),
                password: None, database: None, file: Some(file.into()), profile_id: None,
                region: None, path_style: None, tls: None, ssl_mode: None, ssl_ca: None, tls_host: None, ssl_cert: None, ssl_key: None,
            }
        }
        let sel = vec![
            TableSel { table: "t1".into(), structure: true, data: true },
            TableSel { table: "t2".into(), structure: true, data: false },
            TableSel { table: "t3".into(), structure: false, data: true },
        ];
        let dch: Channel<DumpProgress> = Channel::new(|_| Ok(()));
        let ich: Channel<ImportProgress> = Channel::new(|_| Ok(()));
        let res = db_transfer(
            p(&src), "main".into(), p(&dst), "main".into(),
            sel, vec![], false, "xfer-sqlite-test".into(), dch, ich,
        )
        .await
        .unwrap();
        assert!(res.error.is_none(), "transfer error: {:?}", res.error);

        // A successful SELECT proves the table exists; row count proves the mode.
        let t1 = crate::engines::query(&p(&dst), "SELECT id FROM t1", None).await.unwrap();
        assert_eq!(t1.rows.len(), 3, "t1 structure+data → all rows");
        let t2 = crate::engines::query(&p(&dst), "SELECT id FROM t2", None).await.unwrap();
        assert_eq!(t2.rows.len(), 0, "t2 structure-only → empty table exists");
        let t3 = crate::engines::query(&p(&dst), "SELECT id FROM t3", None).await.unwrap();
        assert_eq!(t3.rows.len(), 2, "t3 data-only → appended into pre-existing table");

        // The transient dump must not survive the transfer.
        let leftovers: Vec<_> = std::fs::read_dir(std::env::temp_dir())
            .unwrap()
            .filter_map(|e| e.ok())
            .filter(|e| e.file_name().to_string_lossy().starts_with("balaudeck-transfer-"))
            .collect();
        assert!(leftovers.is_empty(), "temp dump not cleaned: {leftovers:?}");

        let _ = std::fs::remove_file(&src);
        let _ = std::fs::remove_file(&dst);
    }

    /// db_transfer against the local docker MariaDB (root/12345 on :3306),
    /// same-engine, two databases — exercises the MySQL dump core + the batched
    /// MySQL import path with the per-table selection. `cargo test --ignored
    /// transfer_selection_mysql`.
    #[tokio::test]
    #[ignore]
    async fn transfer_selection_mysql() {
        use tauri::ipc::Channel;
        fn p(db: Option<&str>) -> DbConnectParams {
            DbConnectParams {
                engine: "mysql".into(), host: "127.0.0.1".into(), port: 3306,
                user: "root".into(), password: Some("12345".into()),
                database: db.map(str::to_string), file: None, profile_id: None,
                region: None, path_style: None, tls: None, ssl_mode: None, ssl_ca: None, tls_host: None, ssl_cert: None, ssl_key: None,
            }
        }
        let src = "bdk_xfer_src";
        let dst = "bdk_xfer_dst";
        {
            let mut c = get_pool(&p(None)).await.unwrap().get_conn().await.unwrap();
            for d in [src, dst] {
                c.query_drop(format!("DROP DATABASE IF EXISTS {d}")).await.unwrap();
                c.query_drop(format!("CREATE DATABASE {d}")).await.unwrap();
            }
            c.query_drop(format!("USE {src}")).await.unwrap();
            c.query_drop("CREATE TABLE t1(id INT PRIMARY KEY, name VARCHAR(20))").await.unwrap();
            c.query_drop("CREATE TABLE t2(id INT PRIMARY KEY, v INT)").await.unwrap();
            c.query_drop("CREATE TABLE t3(id INT PRIMARY KEY, note VARCHAR(20))").await.unwrap();
            c.query_drop("INSERT INTO t1 VALUES(1,'a'),(2,'b'),(3,'c')").await.unwrap();
            c.query_drop("INSERT INTO t2 VALUES(10,100),(20,200)").await.unwrap();
            c.query_drop("INSERT INTO t3 VALUES(7,'seven'),(8,'eight')").await.unwrap();
            // Target pre-exists t3 — the data-only transfer appends into it.
            c.query_drop(format!("USE {dst}")).await.unwrap();
            c.query_drop("CREATE TABLE t3(id INT PRIMARY KEY, note VARCHAR(20))").await.unwrap();
        }
        let sel = vec![
            TableSel { table: "t1".into(), structure: true, data: true },
            TableSel { table: "t2".into(), structure: true, data: false },
            TableSel { table: "t3".into(), structure: false, data: true },
        ];
        let dch: Channel<DumpProgress> = Channel::new(|_| Ok(()));
        let ich: Channel<ImportProgress> = Channel::new(|_| Ok(()));
        let res = db_transfer(
            p(None), src.into(), p(None), dst.into(),
            sel, vec![], false, "xfer-mysql-test".into(), dch, ich,
        )
        .await
        .unwrap();
        assert!(res.error.is_none(), "transfer error: {:?}", res.error);

        let mut c = get_pool(&p(Some(dst))).await.unwrap().get_conn().await.unwrap();
        c.query_drop(format!("USE {dst}")).await.unwrap();
        let t1: Option<i64> = c.query_first("SELECT COUNT(*) FROM t1").await.unwrap();
        assert_eq!(t1, Some(3), "t1 structure+data → all rows");
        let t2: Option<i64> = c.query_first("SELECT COUNT(*) FROM t2").await.unwrap();
        assert_eq!(t2, Some(0), "t2 structure-only → empty table exists");
        let t3: Option<i64> = c.query_first("SELECT COUNT(*) FROM t3").await.unwrap();
        assert_eq!(t3, Some(2), "t3 data-only → appended into pre-existing table");

        let mut c = get_pool(&p(None)).await.unwrap().get_conn().await.unwrap();
        c.query_drop(format!("DROP DATABASE IF EXISTS {src}")).await.ok();
        c.query_drop(format!("DROP DATABASE IF EXISTS {dst}")).await.ok();
    }

    /// db_transfer through the fused PostgreSQL streaming path (server-side
    /// cursor → batched INSERTs). Needs a pg on :55432 (postgres/demopass).
    /// `cargo test --ignored transfer_selection_pg`.
    #[tokio::test]
    #[ignore]
    async fn transfer_selection_pg() {
        use tauri::ipc::Channel;
        fn p(db: &str) -> DbConnectParams {
            DbConnectParams {
                engine: "postgres".into(), host: "127.0.0.1".into(), port: 55432,
                user: "postgres".into(), password: Some("demopass".into()),
                database: Some(db.into()), file: None, profile_id: None,
                region: None, path_style: None, tls: None, ssl_mode: None, ssl_ca: None, tls_host: None, ssl_cert: None, ssl_key: None,
            }
        }
        let src = "bdk_xfer_src";
        let dst = "bdk_xfer_dst";
        for db in [src, dst] {
            crate::engines::query(&p("postgres"), &format!("DROP DATABASE IF EXISTS {db} WITH (FORCE)"), None).await.ok();
            crate::engines::query(&p("postgres"), &format!("CREATE DATABASE {db}"), None).await.expect("create db");
        }
        for sql in [
            "CREATE TABLE t1(id int PRIMARY KEY, name text)",
            "CREATE TABLE t2(id int PRIMARY KEY, v int)",
            "CREATE TABLE t3(id int PRIMARY KEY, note text)",
            "INSERT INTO t1 VALUES (1,'a'),(2,'b'),(3,'c')",
            "INSERT INTO t2 VALUES (10,100),(20,200)",
            "INSERT INTO t3 VALUES (7,'seven'),(8,'eight')",
        ] {
            crate::engines::query(&p(src), sql, None).await.expect(sql);
        }
        crate::engines::query(&p(dst), "CREATE TABLE t3(id int PRIMARY KEY, note text)", None).await.expect("dst t3");

        let sel = vec![
            TableSel { table: "t1".into(), structure: true, data: true },
            TableSel { table: "t2".into(), structure: true, data: false },
            TableSel { table: "t3".into(), structure: false, data: true },
        ];
        let dch: Channel<DumpProgress> = Channel::new(|_| Ok(()));
        let ich: Channel<ImportProgress> = Channel::new(|_| Ok(()));
        let res = db_transfer(p(src), src.into(), p(dst), dst.into(), sel, vec![], false, "xfer-pg-test".into(), dch, ich)
            .await
            .unwrap();
        assert!(res.error.is_none(), "transfer error: {:?}", res.error);

        let t1 = crate::engines::query(&p(dst), "SELECT id FROM t1", None).await.unwrap();
        assert_eq!(t1.rows.len(), 3, "t1 structure+data");
        let t2 = crate::engines::query(&p(dst), "SELECT id FROM t2", None).await.unwrap();
        assert_eq!(t2.rows.len(), 0, "t2 structure-only");
        let t3 = crate::engines::query(&p(dst), "SELECT id FROM t3", None).await.unwrap();
        assert_eq!(t3.rows.len(), 2, "t3 data-only");

        for db in [src, dst] {
            crate::engines::query(&p("postgres"), &format!("DROP DATABASE IF EXISTS {db} WITH (FORCE)"), None).await.ok();
        }
    }

    /// db_transfer through the fused SQL Server streaming path, asserting the
    /// datetime + identity round-trip (both would break before the chrono
    /// literal fix). Needs mssql on :1433 (sa / Str0ng_Passw0rd!).
    /// `cargo test --ignored transfer_selection_mssql`.
    #[tokio::test]
    #[ignore]
    async fn transfer_selection_mssql() {
        use tauri::ipc::Channel;
        fn p(db: &str) -> DbConnectParams {
            DbConnectParams {
                engine: "mssql".into(), host: "127.0.0.1".into(), port: 1433,
                user: "sa".into(), password: Some("Str0ng_Passw0rd!".into()),
                database: Some(db.into()), file: None, profile_id: None,
                region: None, path_style: None, tls: None, ssl_mode: None, ssl_ca: None, tls_host: None, ssl_cert: None, ssl_key: None,
            }
        }
        let src = "bdk_xfer_src";
        let dst = "bdk_xfer_dst";
        async fn run(db: &str, sql: &str) {
            crate::engines::query(&p(db), sql, None).await.unwrap_or_else(|e| panic!("{sql}: {e}"));
        }
        for db in [src, dst] {
            crate::engines::query(
                &p("master"),
                &format!("IF DB_ID('{db}') IS NOT NULL BEGIN ALTER DATABASE {db} SET SINGLE_USER WITH ROLLBACK IMMEDIATE; DROP DATABASE {db}; END"),
                None,
            )
            .await
            .ok();
            run("master", &format!("CREATE DATABASE {db}")).await;
        }
        run(src, "CREATE TABLE t1 (id INT IDENTITY(1,1) PRIMARY KEY, name NVARCHAR(50), created DATETIME2)").await;
        run(src, "CREATE TABLE t2 (id INT PRIMARY KEY, v INT)").await;
        run(src, "CREATE TABLE t3 (id INT PRIMARY KEY, note NVARCHAR(50))").await;
        run(src, "INSERT INTO t1 (name, created) VALUES ('a','2024-03-15 10:20:30.1234567'),('b','2020-01-01 00:00:00')").await;
        run(src, "INSERT INTO t2 VALUES (10,100),(20,200)").await;
        run(src, "INSERT INTO t3 VALUES (7,'seven'),(8,'eight')").await;
        run(dst, "CREATE TABLE t3 (id INT PRIMARY KEY, note NVARCHAR(50))").await;

        let sel = vec![
            TableSel { table: "t1".into(), structure: true, data: true },
            TableSel { table: "t2".into(), structure: true, data: false },
            TableSel { table: "t3".into(), structure: false, data: true },
        ];
        let dch: Channel<DumpProgress> = Channel::new(|_| Ok(()));
        let ich: Channel<ImportProgress> = Channel::new(|_| Ok(()));
        let res = db_transfer(p(src), src.into(), p(dst), dst.into(), sel, vec![], false, "xfer-mssql-test".into(), dch, ich)
            .await
            .unwrap();
        assert!(res.error.is_none(), "transfer error: {:?}", res.error);

        let t1 = crate::engines::query(&p(dst), "SELECT id, name, created FROM t1 ORDER BY id", None).await.unwrap();
        assert_eq!(t1.rows.len(), 2, "t1 rows");
        assert_eq!(t1.rows[0][0].as_deref(), Some("1"), "identity value preserved");
        assert!(
            t1.rows[0][2].as_deref().unwrap_or("").starts_with("2024-03-15 10:20:30"),
            "datetime2 round-trips: {:?}", t1.rows[0][2]
        );
        assert!(
            t1.rows[1][2].as_deref().unwrap_or("").starts_with("2020-01-01 00:00:00"),
            "datetime2 round-trips: {:?}", t1.rows[1][2]
        );
        let t2 = crate::engines::query(&p(dst), "SELECT id FROM t2", None).await.unwrap();
        assert_eq!(t2.rows.len(), 0, "t2 structure-only");
        let t3 = crate::engines::query(&p(dst), "SELECT id FROM t3", None).await.unwrap();
        assert_eq!(t3.rows.len(), 2, "t3 data-only");

        for db in [src, dst] {
            crate::engines::query(
                &p("master"),
                &format!("IF DB_ID('{db}') IS NOT NULL BEGIN ALTER DATABASE {db} SET SINGLE_USER WITH ROLLBACK IMMEDIATE; DROP DATABASE {db}; END"),
                None,
            )
            .await
            .ok();
        }
    }

    /// Postgres dump -> import into a fresh database. Needs the balau demo PG on
    /// :55432. `cargo test --ignored pg_dump_import`.
    #[tokio::test]
    #[ignore]
    async fn pg_dump_import_roundtrip() {
        use tauri::ipc::Channel;
        fn p(db: &str) -> DbConnectParams {
            DbConnectParams {
                engine: "postgres".into(), host: "127.0.0.1".into(), port: 55432,
                user: "postgres".into(), password: Some("demopass".into()),
                database: Some(db.into()), file: None, profile_id: None,
                region: None, path_style: None, tls: None, ssl_mode: None, ssl_ca: None, tls_host: None, ssl_cert: None, ssl_key: None,
            }
        }
        // Seed a single source table; recreate a fresh destination database.
        for sql in [
            "DROP TABLE IF EXISTS dt",
            "CREATE TABLE dt(id integer GENERATED BY DEFAULT AS IDENTITY PRIMARY KEY, name text NOT NULL, qty int)",
            "INSERT INTO dt(name,qty) VALUES ('a',1),('O''Brien',2),('c',NULL)",
        ] {
            crate::engines::query(&p("demo"), sql, None).await.expect(sql);
        }
        crate::engines::query(&p("postgres"), "DROP DATABASE IF EXISTS demo_dst", None).await.expect("drop dst");
        crate::engines::query(&p("postgres"), "CREATE DATABASE demo_dst", None).await.expect("create dst");

        let ctl = Arc::new(JobCtl { cancelled: AtomicBool::new(false), paused: AtomicBool::new(false) });
        let mut buf: Vec<u8> = Vec::new();
        let dch: Channel<DumpProgress> = Channel::new(|_| Ok(()));
        let (rows, _) = engine_dump_body(&p("demo"), "demo", Some("dt".into()), None, InsertBudget::default(), &mut buf, &ctl, &dch).await.unwrap();
        assert_eq!(rows, 3);
        let dump = String::from_utf8(buf).unwrap();
        println!("--- PG DUMP ---\n{dump}");

        let dump_path = std::env::temp_dir().join("balaudeck_pg_import_test.sql");
        std::fs::write(&dump_path, dump.as_bytes()).unwrap();
        let total_bytes = dump.len() as u64;
        let reader = crate::sql_import::SqlStatementReader::open(dump_path.to_str().unwrap(), None).unwrap();
        let ich: Channel<ImportProgress> = Channel::new(|_| Ok(()));
        let res = engine_import_body(&p("demo_dst"), "demo_dst", reader, &ctl, false, false, false, &ich, total_bytes).await.unwrap();
        assert_eq!(res.failed, 0, "import failed: {:?}", res.error);
        let _ = std::fs::remove_file(&dump_path);

        let q = crate::engines::query(&p("demo_dst"), "SELECT id,name,qty FROM dt ORDER BY id", None).await.unwrap();
        assert_eq!(q.rows.len(), 3);
        assert_eq!(q.rows[1][1].as_deref(), Some("O'Brien"), "quote round-trip");
        assert_eq!(q.rows[2][2], None, "NULL preserved");
        crate::engines::query(&p("postgres"), "DROP DATABASE demo_dst", None).await.ok();
    }

    /// Manual-transaction lifecycle against the local MariaDB: a row inserted in
    /// an open transaction is invisible to a separate (pooled) connection until
    /// commit, and vanishes on rollback. Run with `cargo test --ignored manual_tx`.
    #[tokio::test]
    #[ignore]
    async fn manual_tx() {
        fn params(db: Option<&str>) -> DbConnectParams {
            DbConnectParams {
                engine: "mysql".into(), host: "127.0.0.1".into(), port: 3306,
                user: "root".into(), password: Some("12345".into()),
                database: db.map(str::to_string), file: None, profile_id: None,
                region: None, path_style: None, tls: None, ssl_mode: None, ssl_ca: None, tls_host: None, ssl_cert: None, ssl_key: None,
            }
        }
        let db = "bdk_tx_test";
        {
            let mut c = get_pool(&params(None)).await.unwrap().get_conn().await.unwrap();
            c.query_drop(format!("DROP DATABASE IF EXISTS {db}")).await.unwrap();
            c.query_drop(format!("CREATE DATABASE {db}")).await.unwrap();
            c.query_drop(format!("USE {db}")).await.unwrap();
            c.query_drop("CREATE TABLE t (id INT PRIMARY KEY, name VARCHAR(20))").await.unwrap();
        }
        // count() reads via a SEPARATE pooled connection (autocommit), so it only
        // sees committed rows.
        let count = |db: &str| {
            let p = params(Some(db));
            async move {
                let r = db_query(p, "SELECT COUNT(*) FROM t".into(), None).await.unwrap();
                r.rows[0][0].clone().unwrap().parse::<i64>().unwrap()
            }
        };

        // Rollback path: insert inside a tx, unseen outside, gone after rollback.
        db_tx_begin(params(Some(db)), "s-roll".into()).await.unwrap();
        db_tx_exec("s-roll".into(), "INSERT INTO t VALUES (1,'a')".into(), None, None).await.unwrap();
        assert_eq!(count(db).await, 0, "uncommitted insert must be invisible to other conns");
        db_tx_rollback("s-roll".into()).await.unwrap();
        assert_eq!(count(db).await, 0, "rollback must discard the insert");

        // Commit path: insert inside a tx, then it persists after commit.
        db_tx_begin(params(Some(db)), "s-commit".into()).await.unwrap();
        db_tx_exec("s-commit".into(), "INSERT INTO t VALUES (2,'b')".into(), None, None).await.unwrap();
        assert_eq!(count(db).await, 0, "still invisible before commit");
        db_tx_commit("s-commit".into()).await.unwrap();
        assert_eq!(count(db).await, 1, "commit must persist the insert");

        // Exec after finish must error (session removed).
        assert!(db_tx_exec("s-commit".into(), "SELECT 1".into(), None, None).await.is_err());

        get_pool(&params(None)).await.unwrap().get_conn().await.unwrap()
            .query_drop(format!("DROP DATABASE {db}")).await.unwrap();
    }

    #[test]
    fn decode_latin1_and_bom() {
        // 0xE9 = é in latin1/windows-1252; would be invalid UTF-8.
        assert_eq!(decode_sql(&[b'c', b'a', b'f', b'\xe9'], Some("windows-1252")), "café");
        assert_eq!(decode_sql(&[b'c', b'a', b'f', b'\xe9'], Some("latin1")), "café");
        // UTF-8 BOM is stripped.
        assert_eq!(decode_sql(&[0xEF, 0xBB, 0xBF, b'h', b'i'], Some("utf-8")), "hi");
        // Empty/None label falls back to UTF-8.
        assert_eq!(decode_sql(b"plain", None), "plain");
    }

    /// Verifies the two behaviours the import loop relies on against the local
    /// MariaDB: (a) mysql_async accepts a `;`-joined multi-statement query_drop
    /// (the batching fast-path), and (b) autocommit=0 + ROLLBACK actually undoes
    /// inserted rows. Run with `cargo test --ignored import_primitives`.
    #[tokio::test]
    #[ignore]
    async fn import_primitives() {
        let params = DbConnectParams {
            engine: "mysql".into(),
            host: "127.0.0.1".into(),
            port: 3306,
            user: "root".into(),
            password: Some("12345".into()),
            database: None,
            file: None,
            profile_id: None,
            region: None,
            path_style: None,
            tls: None, ssl_mode: None, ssl_ca: None, tls_host: None, ssl_cert: None, ssl_key: None,
        };
        let pool = get_pool(&params).await.unwrap();
        let mut conn = pool.get_conn().await.unwrap();
        conn.query_drop("DROP DATABASE IF EXISTS balaudeck_import_test").await.unwrap();
        conn.query_drop("CREATE DATABASE balaudeck_import_test").await.unwrap();
        conn.query_drop("USE balaudeck_import_test").await.unwrap();

        // (a) multi-statement batch in ONE query_drop call.
        let batch = "CREATE TABLE t (id INT PRIMARY KEY);\n\
                     INSERT INTO t VALUES (1);\n\
                     INSERT INTO t VALUES (2);\n\
                     INSERT INTO t VALUES (3)";
        conn.query_drop(batch).await.expect("multi-statement query_drop must succeed");
        let n: Option<i64> = conn.query_first("SELECT COUNT(*) FROM t").await.unwrap();
        assert_eq!(n, Some(3), "all 3 batched inserts should have landed");

        // (b) autocommit=0 + ROLLBACK undoes work.
        conn.query_drop("SET autocommit=0").await.unwrap();
        conn.query_drop("INSERT INTO t VALUES (4)").await.unwrap();
        conn.query_drop("ROLLBACK").await.unwrap();
        conn.query_drop("SET autocommit=1").await.unwrap();
        let n: Option<i64> = conn.query_first("SELECT COUNT(*) FROM t").await.unwrap();
        assert_eq!(n, Some(3), "rolled-back insert must not persist");

        conn.query_drop("DROP DATABASE balaudeck_import_test").await.unwrap();
    }

    /// End-to-end exercise of `db_import_file` against the local MariaDB,
    /// covering the clean batched path, the per-statement fallback when a batch
    /// hits a bad statement, and transaction rollback on a fatal error.
    /// Run with `cargo test --ignored import_command_e2e`.
    #[tokio::test]
    #[ignore]
    async fn import_command_e2e() {
        let _ = rustls::crypto::ring::default_provider().install_default();
        use std::io::Write;
        fn params(db: Option<&str>) -> DbConnectParams {
            DbConnectParams {
                engine: "mysql".into(),
                host: "127.0.0.1".into(),
                port: 3306,
                user: "root".into(),
                password: Some("12345".into()),
                database: db.map(|s| s.to_string()),
                file: None,
                profile_id: None,
                region: None,
                path_style: None,
                tls: None, ssl_mode: None, ssl_ca: None, tls_host: None, ssl_cert: None, ssl_key: None,
            }
        }
        let db = "balaudeck_import_e2e";
        let noop = || Channel::<ImportProgress>::new(|_| Ok(()));
        let write_sql = |name: &str, body: &str| -> String {
            let p = std::env::temp_dir().join(name);
            let mut f = std::fs::File::create(&p).unwrap();
            f.write_all(body.as_bytes()).unwrap();
            p.to_string_lossy().into_owned()
        };
        async fn count(p: &DbConnectParams) -> i64 {
            let mut c = get_pool(p).await.unwrap().get_conn().await.unwrap();
            c.query_first::<i64, _>("SELECT COUNT(*) FROM t").await.unwrap().unwrap()
        }

        // Fresh DB with an empty committed table `t`.
        {
            let mut c = get_pool(&params(None)).await.unwrap().get_conn().await.unwrap();
            c.query_drop(format!("DROP DATABASE IF EXISTS {db}")).await.unwrap();
            c.query_drop(format!("CREATE DATABASE {db}")).await.unwrap();
            c.query_drop(format!("USE {db}")).await.unwrap();
            c.query_drop("CREATE TABLE t (id INT PRIMARY KEY)").await.unwrap();
        }
        let p = params(Some(db));

        // (A) clean import of 250 rows spanning two batches, in one transaction.
        let mut body = String::new();
        for i in 1..=250 {
            body.push_str(&format!("INSERT INTO t VALUES ({i});\n"));
        }
        let f = write_sql("bdk_e2e_clean.sql", &body);
        let r = db_import_file(params(Some(db)), f, Some(db.into()), "e2e-a".into(), false, false, true, true, None, None, noop())
            .await
            .unwrap();
        assert_eq!((r.executed, r.failed, r.error.is_some()), (250, 0, false), "clean batched import");
        assert_eq!(count(&p).await, 250);

        // (B) continue_on_error + a duplicate mid-file: multi_query is coerced off
        // (can't safely skip inside a batch), so it runs per-statement, skips the
        // one dup, and commits the rest of the transaction.
        let mut body = String::new();
        for i in 251..=400 {
            body.push_str(&format!("INSERT INTO t VALUES ({i});\n"));
        }
        body.push_str("INSERT INTO t VALUES (1);\n"); // duplicate of (A)
        for i in 401..=420 {
            body.push_str(&format!("INSERT INTO t VALUES ({i});\n"));
        }
        let f = write_sql("bdk_e2e_dup.sql", &body);
        // continue_on_error=true, autocommit_off=true, multi_query=true.
        let r = db_import_file(params(Some(db)), f, Some(db.into()), "e2e-b".into(), true, false, true, true, None, None, noop())
            .await
            .unwrap();
        assert_eq!(r.failed, 1, "exactly the duplicate should fail");
        assert_eq!(r.executed, 170, "150 + 20 good inserts");
        assert_eq!(count(&p).await, 420);

        // (C) fatal error, per-statement path, autocommit_off: rows before it roll back.
        let before = count(&p).await;
        let body = "INSERT INTO t VALUES (900);\n\
                    INSERT INTO t VALUES (901);\n\
                    INSERT INTO t VALUES (900);\n\
                    INSERT INTO t VALUES (902);\n";
        let f = write_sql("bdk_e2e_fatal.sql", body);
        // continue_on_error=false, autocommit_off=true, multi_query=false.
        let r = db_import_file(params(Some(db)), f, Some(db.into()), "e2e-c".into(), false, false, true, false, None, None, noop())
            .await
            .unwrap();
        assert!(r.error.is_some(), "fatal error expected (per-statement)");
        assert_eq!(count(&p).await, before, "transaction rolled back the inserts");

        // (D) fatal error inside a BATCH (multi_query on, continue off): the batch
        // aborts and the whole transaction rolls back — nothing persists.
        let before = count(&p).await;
        let body = "INSERT INTO t VALUES (930);\n\
                    INSERT INTO t VALUES (931);\n\
                    INSERT INTO t VALUES (930);\n\
                    INSERT INTO t VALUES (932);\n";
        let f = write_sql("bdk_e2e_batch_fatal.sql", body);
        // continue_on_error=false, autocommit_off=true, multi_query=true.
        let r = db_import_file(params(Some(db)), f, Some(db.into()), "e2e-d".into(), false, false, true, true, None, None, noop())
            .await
            .unwrap();
        assert!(r.error.is_some(), "fatal error expected (batched)");
        assert!(r.error.as_deref().unwrap().contains("statements 1-4"), "reports the batch range");
        assert_eq!(count(&p).await, before, "batch abort rolled back the transaction");

        // (E) pre-script: a non-strict sql_mode lets an out-of-range value clamp
        // instead of failing, and the session is reset before the pooled
        // connection goes back (no sql_mode leak to the next borrower).
        let body = "CREATE TABLE tm (v TINYINT);\nINSERT INTO tm VALUES (1000);\n";
        let f = write_sql("bdk_e2e_presql.sql", body);
        let r = db_import_file(params(Some(db)), f.clone(), Some(db.into()), "e2e-e".into(), false, false, false, false, None, Some("SET SESSION sql_mode = ''".into()), noop())
            .await
            .unwrap();
        assert_eq!((r.executed, r.failed, r.error.is_none()), (3, 0, true), "pre-script + file: {:?}", r.error);
        {
            let mut c = get_pool(&p).await.unwrap().get_conn().await.unwrap();
            let v: i64 = c.query_first("SELECT v FROM tm").await.unwrap().unwrap();
            assert_eq!(v, 127, "clamped under the pre-script's sql_mode");
            let (sess, glob): (String, String) =
                c.query_first("SELECT @@SESSION.sql_mode, @@GLOBAL.sql_mode").await.unwrap().unwrap();
            assert_eq!(sess, glob, "session sql_mode must not leak back into the pool");
        }
        // Without the pre-script the same file fails under the default strict mode.
        get_pool(&p).await.unwrap().get_conn().await.unwrap().query_drop("DROP TABLE tm").await.unwrap();
        let r = db_import_file(params(Some(db)), f, Some(db.into()), "e2e-f".into(), false, false, false, false, None, None, noop())
            .await
            .unwrap();
        assert!(r.error.is_some(), "strict default rejects 1000 in TINYINT");

        get_pool(&params(None)).await.unwrap().get_conn().await.unwrap()
            .query_drop(format!("DROP DATABASE {db}")).await.unwrap();
    }
}

#[cfg(test)]
mod mysql_tls_tests {
    use super::*;

    fn params(port: u16, user: &str, pass: &str, mode: Option<&str>) -> DbConnectParams {
        DbConnectParams {
            engine: "mysql".into(), host: "127.0.0.1".into(), port, user: user.into(),
            password: Some(pass.into()), database: None, file: None, profile_id: None,
            region: None, path_style: None, tls: None, ssl_mode: mode.map(Into::into),
            ssl_ca: None, tls_host: None, ssl_cert: None, ssl_key: None,
        }
    }

    async fn ssl_cipher(p: &DbConnectParams) -> Result<String, String> {
        let _ = rustls::crypto::ring::default_provider().install_default();
        let mut c = get_pool(p).await?.get_conn().await.map_err(|e| e.to_string())?;
        let r: Option<(String, String)> =
            c.query_first("SHOW SESSION STATUS LIKE 'Ssl_cipher'").await.map_err(|e| e.to_string())?;
        Ok(r.map(|x| x.1).unwrap_or_default())
    }

    /// Live: `BD_MYSQL_TLS="<tls-only port>:<plain port>:<dir with ca.pem, client-cert.pem, client-key.pem>"`.
    /// TLS server has users pw/ppw and x509/xpw (REQUIRE X509); plain server root/rootpw.
    #[tokio::test]
    #[ignore]
    async fn mysql_ssl_modes_live() {
        let env = std::env::var("BD_MYSQL_TLS").expect("BD_MYSQL_TLS");
        let v: Vec<&str> = env.splitn(3, ':').collect();
        let (tls_port, plain_port) = (v[0].parse::<u16>().unwrap(), v[1].parse::<u16>().unwrap());
        let read = |f: &str| std::fs::read_to_string(format!("{}/{f}", v[2])).unwrap();

        // prefer (default): TLS on the TLS server, plaintext on the plain one.
        assert!(!ssl_cipher(&params(tls_port, "pw", "ppw", None)).await.unwrap().is_empty());
        assert_eq!(ssl_cipher(&params(plain_port, "root", "rootpw", None)).await.unwrap(), "");
        // disable against a server that requires TLS is refused by the server.
        assert!(ssl_cipher(&params(tls_port, "pw", "ppw", Some("disable"))).await.is_err());
        // require: encrypted, self-signed certificate accepted.
        assert!(!ssl_cipher(&params(tls_port, "pw", "ppw", Some("require"))).await.unwrap().is_empty());
        // require against a plain server fails instead of silently going plaintext.
        assert!(ssl_cipher(&params(plain_port, "root", "rootpw", Some("require"))).await.is_err());
        // verify-ca: fails without the CA, works with it.
        assert!(ssl_cipher(&params(tls_port, "pw", "ppw", Some("verify-ca"))).await.is_err());
        let mut p = params(tls_port, "pw", "ppw", Some("verify-ca"));
        p.ssl_ca = Some(read("ca.pem"));
        assert!(!ssl_cipher(&p).await.unwrap().is_empty());
        // verify-full: the auto-generated cert doesn't name 127.0.0.1.
        p.ssl_mode = Some("verify-full".into());
        assert!(ssl_cipher(&p).await.is_err());
        // client certificate (REQUIRE X509): refused without, accepted with.
        assert!(ssl_cipher(&params(tls_port, "x509", "xpw", Some("require"))).await.is_err());
        let mut x = params(tls_port, "x509", "xpw", Some("require"));
        x.ssl_cert = Some(read("client-cert.pem"));
        x.ssl_key = Some(read("client-key.pem"));
        assert!(!ssl_cipher(&x).await.unwrap().is_empty());
    }
}
