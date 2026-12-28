//! FTP / FTPS browser for the file panel — the same operations as `sftp.rs`
//! (list, preview, transfers with progress/cancel/resume, basic file ops), so
//! the frontend reuses the SFTP panel unchanged. Session ids carry an `ftp:`
//! prefix; `api.ts` routes `sftp_*` calls for those ids to the `ftp_*`
//! commands here.
//!
//! Data channel: passive mode (PASV) by default, with the NAT workaround (if
//! the server answers PASV with a private address, connect to the control
//! connection's address instead), or active mode (PORT) when the profile asks
//! for it. TLS: none, explicit (AUTH TLS on port 21) or implicit (port 990).
//!
//! FTP allows one transfer per control connection, so browsing keeps its own
//! connection (reconnected after the server's idle timeout) and every upload or
//! download opens a dedicated one — browsing stays responsive and several
//! transfers can run at once.

use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::time::{Instant, UNIX_EPOCH};

use serde::Deserialize;
use suppaftp::list::{File as ListFile, ListParser, PosixPexQuery};
use suppaftp::tokio::{AsyncRustlsConnector, AsyncRustlsFtpStream};
use suppaftp::types::FileType;
use suppaftp::{FtpError, Mode, Status};
use tauri::{AppHandle, State};
use tokio::io::{AsyncReadExt, AsyncSeekExt, AsyncWriteExt};
use tokio::sync::{Mutex, MutexGuard};
use tokio::time::{timeout, Duration};
use uuid::Uuid;

use crate::sftp::{join_remote, local_size, plan_resume, ResumePlan, SftpEntry, CHUNK};
use crate::transfers;

type Ftp = AsyncRustlsFtpStream;

/// Bound on connect + TLS + login, and on each browsing command.
const OP_TIMEOUT: Duration = Duration::from_secs(30);
/// After this much idle time, probe the browsing connection with NOOP before
/// using it (servers drop idle control connections, often after 60–300 s).
const IDLE_PROBE: Duration = Duration::from_secs(20);

#[derive(Clone, Copy, Debug, Default, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "lowercase")]
pub enum FtpSecurity {
    /// Plain FTP — credentials and data in clear text.
    #[default]
    None,
    /// AUTH TLS on the normal port, then PBSZ 0 / PROT P (FTPES).
    Explicit,
    /// TLS from the first byte (FTPS, usually port 990).
    Implicit,
}

fn yes() -> bool {
    true
}

#[derive(Deserialize)]
pub struct FtpConnectParams {
    pub host: String,
    pub port: u16,
    pub user: String,
    #[serde(default)]
    pub password: Option<String>,
    #[serde(default)]
    pub profile_id: Option<String>,
    #[serde(default)]
    pub security: FtpSecurity,
    /// Passive (PASV) data connections; false = active (PORT).
    #[serde(default = "yes")]
    pub passive: bool,
    /// Accept any TLS certificate (self-signed servers).
    #[serde(default)]
    pub insecure_tls: bool,
    #[serde(default)]
    pub pre_connect: Option<crate::preconnect::PreConnect>,
    #[serde(default)]
    pub spa_keys: Option<crate::preconnect::SpaKeys>,
}

/// Everything needed to open another connection for the same session.
#[derive(Clone)]
struct FtpCfg {
    host: String,
    port: u16,
    user: String,
    password: String,
    security: FtpSecurity,
    passive: bool,
    insecure_tls: bool,
}

struct Ctrl {
    ftp: Option<Ftp>,
    last: Instant,
}

impl Ctrl {
    fn ftp(&mut self) -> &mut Ftp {
        self.ftp.as_mut().expect("browsing connection opened by FtpConn::browse")
    }
}

pub(crate) struct FtpConn {
    cfg: FtpCfg,
    ctrl: Mutex<Ctrl>,
}

impl FtpConn {
    /// The browsing connection, reopened if the server dropped it while idle.
    async fn browse(&self) -> Result<MutexGuard<'_, Ctrl>, String> {
        let mut g = self.ctrl.lock().await;
        if g.last.elapsed() > IDLE_PROBE {
            if let Some(f) = g.ftp.as_mut() {
                if timeout(Duration::from_secs(10), f.noop()).await.map_or(true, |r| r.is_err()) {
                    g.ftp = None;
                }
            }
        }
        if g.ftp.is_none() {
            g.ftp = Some(open(&self.cfg).await?);
        }
        g.last = Instant::now();
        Ok(g)
    }
}

#[derive(Default)]
pub struct FtpState {
    conns: Mutex<HashMap<String, Arc<FtpConn>>>,
}

/// Human-readable FTP error, with a hint for the common protocol mix-ups.
fn ftp_err(ctx: &str, e: FtpError) -> String {
    let msg = match &e {
        FtpError::UnexpectedResponse(r) => {
            let body = r.as_string().unwrap_or_default();
            let body = body.trim();
            let code = r.status.code().to_string();
            // Servers usually echo the code in the text ("530 Login incorrect.").
            if body.starts_with(&code) {
                body.to_string()
            } else {
                format!("{code} {body}")
            }
        }
        other => other.to_string(),
    };
    if msg.contains("SSH-") {
        return format!(
            "{ctx}: this port speaks SSH, not FTP — switch the protocol to SFTP (usually port 22)"
        );
    }
    if msg.contains("invalid peer certificate") {
        let why = msg.rsplit("invalid peer certificate: ").next().unwrap_or("");
        return format!(
            "{ctx}: the server's TLS certificate isn't trusted ({why}). If it is self-signed, tick \"Accept self-signed certificate\"."
        );
    }
    let msg = msg.replace("Secure error: Secure error:", "Secure error:");
    format!("{ctx}: {msg}")
}

/// 550 (not found / no access) and friends: one path is unavailable, the
/// session is fine. Folder downloads skip such files instead of failing.
fn unavailable(e: &FtpError) -> Option<String> {
    match e {
        FtpError::UnexpectedResponse(r)
            if matches!(
                r.status,
                Status::FileUnavailable | Status::RequestFileActionIgnored | Status::BadFilename
            ) =>
        {
            let body = r.as_string().unwrap_or_default();
            Some(if body.trim().is_empty() { "unavailable".into() } else { body.trim().to_string() })
        }
        _ => None,
    }
}

fn tls(cfg: &FtpCfg) -> Result<AsyncRustlsConnector, String> {
    let config = crate::engines::pg::tls::basic_client_config(!cfg.insecure_tls)?;
    Ok(AsyncRustlsConnector::from(suppaftp::tokio_rustls::TlsConnector::from(Arc::new(config))))
}

/// Connect, secure (per the profile), log in and switch to binary transfers.
async fn open(cfg: &FtpCfg) -> Result<Ftp, String> {
    let inner = async {
        let addr = tokio::net::lookup_host((cfg.host.as_str(), cfg.port))
            .await
            .map_err(|e| format!("connect to {}:{} failed: {e}", cfg.host, cfg.port))?
            .next()
            .ok_or_else(|| format!("connect to {}:{} failed: host not found", cfg.host, cfg.port))?;
        let ctx = format!("connect to {}:{} failed", cfg.host, cfg.port);
        let mut ftp = match cfg.security {
            FtpSecurity::Implicit => Ftp::connect_secure_implicit(addr, tls(cfg)?, &cfg.host)
                .await
                .map_err(|e| ftp_err(&ctx, e))?,
            _ => Ftp::connect_timeout(addr, Duration::from_secs(15))
                .await
                .map_err(|e| ftp_err(&ctx, e))?,
        };
        if cfg.security == FtpSecurity::Explicit {
            ftp = ftp
                .into_secure(tls(cfg)?, &cfg.host)
                .await
                .map_err(|e| ftp_err("TLS (AUTH TLS) failed", e))?;
        }
        if cfg.security == FtpSecurity::Implicit {
            // suppaftp's implicit connect wraps data connections in TLS but
            // never asks the server to (PBSZ/PROT P), so servers that default
            // to clear data would send plaintext into our TLS client.
            ftp.custom_command("PBSZ 0", &[Status::CommandOk])
                .await
                .map_err(|e| ftp_err("PBSZ failed", e))?;
            ftp.custom_command("PROT P", &[Status::CommandOk])
                .await
                .map_err(|e| ftp_err("PROT P failed", e))?;
        }
        ftp.login(cfg.user.as_str(), cfg.password.as_str())
            .await
            .map_err(|e| ftp_err("login failed", e))?;
        ftp.transfer_type(FileType::Binary)
            .await
            .map_err(|e| ftp_err("TYPE I failed", e))?;
        negotiate(&mut ftp).await;
        if cfg.passive {
            ftp.set_mode(Mode::Passive);
            ftp.set_passive_nat_workaround(true);
        } else {
            ftp = ftp.active_mode(Duration::from_secs(30));
        }
        Ok::<Ftp, String>(ftp)
    };
    timeout(OP_TIMEOUT, inner)
        .await
        .map_err(|_| format!("connect to {}:{} timed out", cfg.host, cfg.port))?
}

/// Optional extras from FEAT, all best-effort: UTF-8 file names, and MLSD
/// listings that include `UNIX.mode` (servers such as pyftpdlib/ProFTPD offer
/// the fact but leave it off by default, so permissions would read as 000).
async fn negotiate(ftp: &mut Ftp) {
    let Ok(Ok(feats)) = timeout(Duration::from_secs(10), ftp.feat()).await else {
        return;
    };
    let get = |k: &str| feats.iter().find(|(name, _)| name.eq_ignore_ascii_case(k)).map(|(_, v)| v.clone());
    if get("UTF8").is_some() {
        let _ = ftp.opts("UTF8", Some("ON")).await;
    }
    if let Some(Some(facts)) = get("MLST") {
        if let Some(wanted) = mlst_facts(&facts) {
            let _ = ftp.opts("MLST", Some(wanted)).await;
        }
    }
}

/// From a FEAT `MLST` fact list (`type*;size*;modify*;unix.mode;`), the facts
/// to request when `unix.mode` is offered but not yet enabled; None otherwise.
fn mlst_facts(facts: &str) -> Option<String> {
    let all: Vec<&str> = facts.split(';').map(str::trim).filter(|f| !f.is_empty()).collect();
    let mode = all.iter().find(|f| f.trim_end_matches('*').eq_ignore_ascii_case("unix.mode"))?;
    if mode.ends_with('*') {
        return None; // already on
    }
    let mut want: Vec<String> = all
        .iter()
        .filter(|f| f.ends_with('*'))
        .map(|f| f.trim_end_matches('*').to_string())
        .collect();
    want.push(mode.to_string());
    Some(want.iter().map(|f| format!("{f};")).collect())
}

/// Best-effort QUIT so the server frees the connection slot right away.
async fn close(mut ftp: Ftp) {
    let _ = timeout(Duration::from_secs(5), ftp.quit()).await;
}

#[tauri::command]
pub async fn ftp_connect(
    app: AppHandle,
    state: State<'_, FtpState>,
    params: FtpConnectParams,
) -> Result<String, String> {
    // "Before connecting" steps (VPN / port knock), as for SSH.
    if let Some(pre) = params.pre_connect.as_ref() {
        if !pre.is_empty() {
            let keys = crate::preconnect::merge_saved_keys(params.spa_keys.clone(), params.profile_id.as_deref());
            crate::preconnect::run(pre, &keys, &params.host, params.port, &params.user, true).await?;
        }
    } else if let Some(id) = params.profile_id.as_deref() {
        if let Some(pre) = crate::profiles::preconnect_for(&app, id) {
            let keys = if pre.spa { crate::profiles::spa_keys_for(id) } else { Default::default() };
            crate::preconnect::run(&pre, &keys, &params.host, params.port, &params.user, true).await?;
        }
    }
    // Inline password wins; a saved profile's lives in the keychain.
    let password = params
        .password
        .clone()
        .filter(|p| !p.is_empty())
        .or_else(|| {
            params
                .profile_id
                .as_deref()
                .and_then(|id| crate::profiles::get_secret("ssh", id, "password").ok().flatten())
        })
        .unwrap_or_default();
    let user = if params.user.trim().is_empty() { "anonymous".to_string() } else { params.user.clone() };
    let cfg = FtpCfg {
        host: params.host.trim().to_string(),
        port: params.port,
        user,
        password,
        security: params.security,
        passive: params.passive,
        insecure_tls: params.insecure_tls,
    };
    let ftp = open(&cfg).await?;
    let id = format!("ftp:{}", Uuid::new_v4());
    state.conns.lock().await.insert(
        id.clone(),
        Arc::new(FtpConn {
            cfg,
            ctrl: Mutex::new(Ctrl { ftp: Some(ftp), last: Instant::now() }),
        }),
    );
    Ok(id)
}

async fn conn(state: &State<'_, FtpState>, id: &str) -> Result<Arc<FtpConn>, String> {
    state
        .conns
        .lock()
        .await
        .get(id)
        .cloned()
        .ok_or_else(|| "ftp session not found".to_string())
}

/// Run one browsing command under [`OP_TIMEOUT`]. A timeout or a broken
/// connection drops the browsing connection so the next call reconnects.
async fn on_browse<T, F>(c: &FtpConn, f: F) -> Result<T, String>
where
    F: for<'a> FnOnce(&'a mut Ftp) -> std::pin::Pin<Box<dyn std::future::Future<Output = Result<T, String>> + Send + 'a>>,
{
    let mut g = c.browse().await?;
    let res = timeout(OP_TIMEOUT, f(g.ftp())).await;
    match res {
        Ok(Ok(v)) => Ok(v),
        Ok(Err(e)) => {
            if e.contains("Connection error") || e.contains("Data connection is already open") {
                g.ftp = None;
            }
            Err(e)
        }
        Err(_) => {
            g.ftp = None;
            Err("the FTP server did not answer in time".into())
        }
    }
}

#[tauri::command]
pub async fn ftp_home(state: State<'_, FtpState>, id: String) -> Result<String, String> {
    let c = conn(&state, &id).await?;
    on_browse(&c, |f| Box::pin(async move { f.pwd().await.map_err(|e| ftp_err("pwd failed", e)) })).await
}

/// One parsed listing entry.
struct Item {
    name: String,
    is_dir: bool,
    is_link: bool,
    size: u64,
    mtime: u64,
    permissions: u32,
    created: Option<u64>,
}

fn pex_bits(f: &ListFile) -> u32 {
    let mut m = 0u32;
    for (who, shift) in [(PosixPexQuery::Owner, 6), (PosixPexQuery::Group, 3), (PosixPexQuery::Others, 0)] {
        if f.can_read(who) {
            m |= 4 << shift;
        }
        if f.can_write(who) {
            m |= 2 << shift;
        }
        if f.can_execute(who) {
            m |= 1 << shift;
        }
    }
    m
}

fn to_item(f: &ListFile) -> Item {
    Item {
        name: f.name().to_string(),
        is_dir: f.is_directory(),
        is_link: f.is_symlink(),
        size: f.size() as u64,
        mtime: f.modified().duration_since(UNIX_EPOCH).map(|d| d.as_secs()).unwrap_or(0),
        permissions: pex_bits(f),
        created: None,
    }
}

/// The MLSD `create` fact (RFC 3659 time-val, UTC: YYYYMMDDHHMMSS[.sss]).
/// suppaftp parses only `modify`, so read it from the raw line.
fn mlsd_created(line: &str) -> Option<u64> {
    let (facts, _) = line.split_once(' ')?;
    let v = facts.split(';').find_map(|f| {
        let (k, v) = f.split_once('=')?;
        k.eq_ignore_ascii_case("create").then_some(v)
    })?;
    let v = v.split('.').next()?;
    let t = chrono::NaiveDateTime::parse_from_str(v, "%Y%m%d%H%M%S").ok()?;
    u64::try_from(t.and_utc().timestamp()).ok()
}

/// One MLSD line. A malformed `unix.mode` (e.g. pyftpdlib's "0o755") makes
/// the library reject the whole line, so retry without that fact and read the
/// mode ourselves.
fn mlsd_item(line: &str) -> Option<Item> {
    let mut item = mlsd_item_inner(line)?;
    item.created = mlsd_created(line);
    Some(item)
}

fn mlsd_item_inner(line: &str) -> Option<Item> {
    if let Ok(f) = ListParser::parse_mlsd(line) {
        return Some(to_item(&f));
    }
    let (facts, name) = line.split_once(' ')?;
    let mut mode = None;
    let kept: String = facts
        .split(';')
        .filter(|f| !f.is_empty())
        .filter(|f| match f.split_once('=') {
            Some((k, v)) if k.eq_ignore_ascii_case("unix.mode") => {
                let v = v.trim_start_matches("0o").trim_start_matches("0O");
                mode = u32::from_str_radix(if v.is_empty() { "0" } else { v }, 8).ok();
                false
            }
            _ => true,
        })
        .map(|f| format!("{f};"))
        .collect();
    let mut item = to_item(&ListParser::parse_mlsd(&format!("{kept} {name}")).ok()?);
    if let Some(m) = mode {
        item.permissions = m & 0o7777;
    }
    Some(item)
}

/// List a directory: MLSD (machine-readable) when the server has it, else LIST
/// parsed as UNIX `ls -l` or DOS/IIS format. Lines that don't parse are skipped.
async fn list_items(f: &mut Ftp, path: &str) -> Result<Vec<Item>, FtpError> {
    let parsed: Vec<Item> = match f.mlsd(Some(path)).await {
        Ok(lines) => lines.iter().filter_map(|l| mlsd_item(l)).collect(),
        Err(FtpError::UnexpectedResponse(r)) if matches!(r.status.code(), 500..=504) => f
            .list(Some(path))
            .await?
            .iter()
            .filter_map(|l| ListFile::try_from(l.as_str()).ok())
            .map(|x| to_item(&x))
            .collect(),
        Err(e) => return Err(e),
    };
    Ok(parsed
        .into_iter()
        .filter(|i| i.name != "." && i.name != ".." && !i.name.is_empty())
        .map(|mut i| {
            // Listings may give "dir/name" on some servers; keep the leaf.
            if let Some(leaf) = i.name.rsplit('/').next() {
                i.name = leaf.to_string();
            }
            i
        })
        .collect())
}

#[tauri::command]
pub async fn ftp_list(state: State<'_, FtpState>, id: String, path: String) -> Result<Vec<SftpEntry>, String> {
    let c = conn(&state, &id).await?;
    on_browse(&c, |f| {
        Box::pin(async move {
            let items = list_items(f, &path).await.map_err(|e| ftp_err(&format!("list {path} failed"), e))?;
            let mut out = Vec::with_capacity(items.len());
            for i in items {
                let mut is_dir = i.is_dir;
                // A link's target type isn't in the listing: try entering it.
                if i.is_link {
                    is_dir = f.cwd(join_remote(&path, &i.name)).await.is_ok();
                }
                out.push(SftpEntry { name: i.name, is_dir, size: i.size, mtime: i.mtime, permissions: i.permissions, created: i.created });
            }
            out.sort_by(|a, b| (b.is_dir, a.name.to_lowercase()).cmp(&(a.is_dir, b.name.to_lowercase())));
            Ok(out)
        })
    })
    .await
}

/// SIZE of a remote file; None when unknown (missing, a directory, or the
/// server lacks SIZE).
async fn remote_size(f: &mut Ftp, path: &str) -> Option<u64> {
    f.size(path).await.ok().map(|s| s as u64)
}

/// Outcome of one file transfer.
enum Step {
    Done,
    Cancelled,
    Skipped(String),
}

/// Download `rpath` into `lpath` on a dedicated connection, resuming a partial
/// local file (REST). `known` = size from a listing, saving a SIZE round-trip.
#[allow(clippy::too_many_arguments)]
async fn fetch(
    app: Option<&AppHandle>,
    f: &mut Ftp,
    rpath: &str,
    lpath: &Path,
    known: Option<u64>,
    job: Option<&str>,
    name: &str,
    done: &mut u64,
    total: Option<u64>,
    last_emit: &mut u64,
) -> Result<Step, String> {
    let rsize = match known {
        Some(s) => Some(s),
        None => remote_size(f, rpath).await,
    };
    let resume_from = match rsize {
        Some(rs) => match plan_resume(local_size(lpath).await, rs) {
            ResumePlan::Skip => {
                *done += rs;
                return Ok(Step::Done);
            }
            ResumePlan::Resume(off) => off,
            ResumePlan::Fresh => 0,
        },
        None => 0,
    };
    if resume_from > 0 {
        f.resume_transfer(resume_from as usize).await.map_err(|e| ftp_err("REST failed", e))?;
    }
    let mut stream = match f.retr_as_stream(rpath).await {
        Ok(s) => s,
        Err(e) => {
            if let Some(reason) = unavailable(&e) {
                *done += rsize.unwrap_or(0).saturating_sub(resume_from);
                return Ok(Step::Skipped(reason));
            }
            return Err(ftp_err(&format!("download failed: {rpath}"), e));
        }
    };
    *done += resume_from;
    let mut local = if resume_from > 0 {
        tokio::fs::OpenOptions::new().append(true).open(lpath).await
    } else {
        tokio::fs::File::create(lpath).await
    }
    .map_err(|e| format!("write local failed: {e}"))?;
    let mut buf = vec![0u8; CHUNK];
    loop {
        if job.is_some_and(transfers::is_cancelled) {
            // Keep the partial so the download can resume later.
            let _ = f.abort(stream).await;
            let _ = local.flush().await;
            return Ok(Step::Cancelled);
        }
        let n = stream.read(&mut buf).await.map_err(|e| format!("download failed: {rpath}: {e}"))?;
        if n == 0 {
            break;
        }
        local.write_all(&buf[..n]).await.map_err(|e| format!("write local failed: {e}"))?;
        *done += n as u64;
        if let (Some(app), Some(job)) = (app, job) {
            if *done - *last_emit >= transfers::PROGRESS_STEP {
                *last_emit = *done;
                transfers::emit_progress(app, job, name, *done, total, "running", None);
            }
        }
    }
    local.flush().await.map_err(|e| format!("write local failed: {e}"))?;
    stream.finish().await.map_err(|e| ftp_err(&format!("download failed: {rpath}"), e))?;
    Ok(Step::Done)
}

#[tauri::command]
pub async fn ftp_download(
    app: AppHandle,
    state: State<'_, FtpState>,
    id: String,
    remote_path: String,
    local_path: String,
    job_id: Option<String>,
) -> Result<(), String> {
    let c = conn(&state, &id).await?;
    let job = job_id.as_deref();
    let name = remote_path.rsplit('/').next().unwrap_or(&remote_path).to_string();
    let mut done = 0u64;
    let mut total: Option<u64> = None;
    if let Some(j) = job {
        transfers::register(j);
        transfers::emit_progress(&app, j, &name, 0, None, "running", None);
    }
    let res: Result<bool, String> = async {
        let mut f = open(&c.cfg).await?;
        total = remote_size(&mut f, &remote_path).await;
        let mut last = 0u64;
        let r = fetch(Some(&app), &mut f, &remote_path, Path::new(&local_path), total, job, &name, &mut done, total, &mut last).await;
        close(f).await;
        match r? {
            Step::Done => Ok(true),
            Step::Cancelled => Ok(false),
            Step::Skipped(reason) => Err(format!("download failed: {remote_path}: {reason}")),
        }
    }
    .await;
    transfers::finish(&app, job, &name, done, total, res)
}

/// Download a remote folder into `<local_dir>/<name>/…` as one transfer job.
/// Files the server refuses (550) are skipped and returned as "path: reason".
#[tauri::command]
pub async fn ftp_download_dir(
    app: AppHandle,
    state: State<'_, FtpState>,
    id: String,
    remote_dir: String,
    local_dir: String,
    job_id: Option<String>,
) -> Result<Vec<String>, String> {
    let c = conn(&state, &id).await?;
    let job = job_id.as_deref();
    let trimmed = remote_dir.trim_end_matches('/').to_string();
    let name = trimmed.rsplit('/').next().filter(|s| !s.is_empty()).unwrap_or("download").to_string();
    let local_root = PathBuf::from(&local_dir).join(&name);
    let rel = |p: &str| p.strip_prefix(trimmed.as_str()).unwrap_or(p).trim_start_matches('/').to_string();

    let mut done = 0u64;
    let mut total = 0u64;
    let mut skipped: Vec<String> = Vec::new();
    if let Some(j) = job {
        transfers::register(j);
        transfers::emit_progress(&app, j, &name, 0, None, "running", None);
    }
    let res: Result<bool, String> = async {
        let mut f = open(&c.cfg).await?;
        let r = async {
            let mut dirs = vec![local_root.clone()];
            let mut files: Vec<(String, PathBuf, u64)> = Vec::new();
            let mut stack = vec![(trimmed.clone(), local_root.clone())];
            while let Some((rdir, ldir)) = stack.pop() {
                if job.is_some_and(transfers::is_cancelled) {
                    return Ok(false);
                }
                let items = match list_items(&mut f, if rdir.is_empty() { "/" } else { &rdir }).await {
                    Ok(i) => i,
                    Err(e) if rdir != trimmed => match unavailable(&e) {
                        Some(reason) => {
                            skipped.push(format!("{}/: {reason}", rel(&rdir)));
                            continue;
                        }
                        None => return Err(ftp_err(&format!("list {rdir} failed"), e)),
                    },
                    Err(e) => return Err(ftp_err(&format!("list {rdir} failed"), e)),
                };
                for i in items {
                    if i.is_link {
                        continue; // never follow links (cycles, off-tree targets)
                    }
                    let rpath = join_remote(if rdir.is_empty() { "/" } else { &rdir }, &i.name);
                    let lpath = ldir.join(&i.name);
                    if i.is_dir {
                        dirs.push(lpath.clone());
                        stack.push((rpath, lpath));
                    } else {
                        total += i.size;
                        files.push((rpath, lpath, i.size));
                    }
                }
            }
            if let Some(j) = job {
                transfers::emit_progress(&app, j, &name, 0, Some(total), "running", None);
            }
            for d in &dirs {
                tokio::fs::create_dir_all(d).await.map_err(|e| format!("create dir failed: {e}"))?;
            }
            let mut last = 0u64;
            for (rpath, lpath, size) in &files {
                if job.is_some_and(transfers::is_cancelled) {
                    return Ok(false);
                }
                match fetch(Some(&app), &mut f, rpath, lpath, Some(*size), job, &name, &mut done, Some(total), &mut last).await? {
                    Step::Done => {}
                    Step::Cancelled => return Ok(false),
                    Step::Skipped(reason) => skipped.push(format!("{}: {reason}", rel(rpath))),
                }
            }
            Ok(true)
        }
        .await;
        close(f).await;
        r
    }
    .await;

    if let (Ok(true), Some(j), false) = (&res, job, skipped.is_empty()) {
        let note = format!("Skipped {} unreadable: {}", skipped.len(), skipped.join(", "));
        transfers::emit_progress(&app, j, &name, done, Some(total), "done", Some(&note));
        transfers::clear(j);
        return Ok(skipped);
    }
    transfers::finish(&app, job, &name, done, Some(total), res).map(|_| skipped)
}

/// Upload `lpath` to `rpath`, appending (APPE) to a shorter remote partial.
#[allow(clippy::too_many_arguments)]
async fn put(
    app: Option<&AppHandle>,
    f: &mut Ftp,
    lpath: &Path,
    rpath: &str,
    job: Option<&str>,
    name: &str,
    done: &mut u64,
    total: Option<u64>,
    last_emit: &mut u64,
) -> Result<bool, String> {
    let lsize = local_size(lpath).await;
    let resume_from = match plan_resume(remote_size(f, rpath).await.unwrap_or(0), lsize) {
        ResumePlan::Skip => {
            *done += lsize;
            return Ok(true);
        }
        ResumePlan::Resume(off) => off,
        ResumePlan::Fresh => 0,
    };
    let mut local = tokio::fs::File::open(lpath).await.map_err(|e| format!("read local failed: {e}"))?;
    let mut stream = if resume_from > 0 {
        local
            .seek(std::io::SeekFrom::Start(resume_from))
            .await
            .map_err(|e| format!("read local seek failed: {e}"))?;
        f.append_with_stream(rpath).await
    } else {
        f.put_with_stream(rpath).await
    }
    .map_err(|e| ftp_err(&format!("upload failed: {rpath}"), e))?;
    *done += resume_from;
    let mut buf = vec![0u8; CHUNK];
    loop {
        if job.is_some_and(transfers::is_cancelled) {
            // Close the data connection: the server keeps what it received,
            // so the upload can resume (APPE) later.
            let _ = stream.finish().await;
            return Ok(false);
        }
        let n = local.read(&mut buf).await.map_err(|e| format!("read local failed: {e}"))?;
        if n == 0 {
            break;
        }
        stream.write_all(&buf[..n]).await.map_err(|e| format!("upload failed: {rpath}: {e}"))?;
        *done += n as u64;
        if let (Some(app), Some(job)) = (app, job) {
            if *done - *last_emit >= transfers::PROGRESS_STEP {
                *last_emit = *done;
                transfers::emit_progress(app, job, name, *done, total, "running", None);
            }
        }
    }
    stream.finish().await.map_err(|e| ftp_err(&format!("upload failed: {rpath}"), e))?;
    Ok(true)
}

#[tauri::command]
pub async fn ftp_upload(
    app: AppHandle,
    state: State<'_, FtpState>,
    id: String,
    local_path: String,
    remote_path: String,
    job_id: Option<String>,
) -> Result<(), String> {
    let c = conn(&state, &id).await?;
    let job = job_id.as_deref();
    let name = remote_path.rsplit('/').next().unwrap_or(&remote_path).to_string();
    let total = Some(local_size(Path::new(&local_path)).await);
    let mut done = 0u64;
    if let Some(j) = job {
        transfers::register(j);
        transfers::emit_progress(&app, j, &name, 0, total, "running", None);
    }
    let res: Result<bool, String> = async {
        let mut f = open(&c.cfg).await?;
        let mut last = 0u64;
        let r = put(Some(&app), &mut f, Path::new(&local_path), &remote_path, job, &name, &mut done, total, &mut last).await;
        close(f).await;
        r
    }
    .await;
    transfers::finish(&app, job, &name, done, total, res)
}

/// Upload a local folder into `<remote_dir>/<name>/…` as one transfer job.
#[tauri::command]
pub async fn ftp_upload_dir(
    app: AppHandle,
    state: State<'_, FtpState>,
    id: String,
    local_dir: String,
    remote_dir: String,
    job_id: Option<String>,
) -> Result<(), String> {
    let c = conn(&state, &id).await?;
    let job = job_id.as_deref();
    let local_root = PathBuf::from(&local_dir);
    let name = local_root.file_name().and_then(|s| s.to_str()).unwrap_or("upload").to_string();
    let remote_root = join_remote(remote_dir.trim_end_matches('/'), &name);
    let mut done = 0u64;
    let mut total = 0u64;
    let res: Result<bool, String> = async {
        let mut dirs = vec![remote_root.clone()];
        let mut files: Vec<(PathBuf, String)> = Vec::new();
        let mut stack = vec![(local_root.clone(), remote_root.clone())];
        while let Some((ldir, rdir)) = stack.pop() {
            let mut rd = tokio::fs::read_dir(&ldir).await.map_err(|e| format!("read local failed: {e}"))?;
            while let Some(entry) = rd.next_entry().await.map_err(|e| format!("read local failed: {e}"))? {
                let ft = entry.file_type().await.map_err(|e| format!("read local failed: {e}"))?;
                if ft.is_symlink() {
                    continue;
                }
                let fname = entry.file_name().to_string_lossy().into_owned();
                let rpath = join_remote(&rdir, &fname);
                if ft.is_dir() {
                    dirs.push(rpath.clone());
                    stack.push((entry.path(), rpath));
                } else if ft.is_file() {
                    total += entry.metadata().await.map(|m| m.len()).unwrap_or(0);
                    files.push((entry.path(), rpath));
                }
            }
        }
        if let Some(j) = job {
            transfers::register(j);
            transfers::emit_progress(&app, j, &name, 0, Some(total), "running", None);
        }
        let mut f = open(&c.cfg).await?;
        let r = async {
            dirs.sort_by_key(|d| d.matches('/').count());
            for d in &dirs {
                let _ = f.mkdir(d).await; // already exists → fine
            }
            let mut last = 0u64;
            for (lpath, rpath) in &files {
                if job.is_some_and(transfers::is_cancelled) {
                    return Ok(false);
                }
                if !put(Some(&app), &mut f, lpath, rpath, job, &name, &mut done, Some(total), &mut last).await? {
                    return Ok(false);
                }
            }
            Ok(true)
        }
        .await;
        close(f).await;
        r
    }
    .await;
    transfers::finish(&app, job, &name, done, Some(total), res)
}

/// In-panel preview, same shape and limits as `sftp_preview`. Runs on its own
/// connection: a partial read is ended by simply closing it, since ABOR is
/// unreliable (a server that already sent the whole small file answers 225 and
/// leaves a stray reply that would desync a shared control connection).
#[tauri::command]
pub async fn ftp_preview(
    state: State<'_, FtpState>,
    id: String,
    remote_path: String,
) -> Result<crate::s3::S3Preview, String> {
    use crate::s3::{S3Preview, PDF_PREVIEW_CAP, PREVIEW_CAP};
    use crate::sftp::{build_preview, guess_content_type, PreviewKind};
    let c = conn(&state, &id).await?;
    let content_type = guess_content_type(&remote_path);
    let work = async {
        let mut ftp = open(&c.cfg).await?;
        let f = &mut ftp;
        let r: Result<S3Preview, String> = async {
            let size_opt = remote_size(f, &remote_path).await;
            if size_opt == Some(0) {
                return Ok(S3Preview {
                    kind: "text".into(),
                    content: String::new(),
                    content_type,
                    size: 0,
                    truncated: false,
                });
            }
            let is_pdf = content_type == "application/pdf" || remote_path.to_ascii_lowercase().ends_with(".pdf");
            let is_image = content_type.starts_with("image/");
            let cap = if is_pdf { PDF_PREVIEW_CAP } else { PREVIEW_CAP };
            if (is_pdf || is_image) && size_opt.is_some_and(|s| s as i64 > cap) {
                return Ok(build_preview(content_type, size_opt.unwrap_or(0) as i64, PreviewKind::TooLarge, &[]));
            }
            let read_cap = (if is_pdf || is_image { cap } else { PREVIEW_CAP }) as usize;
            let mut stream = f.retr_as_stream(&remote_path).await.map_err(|e| {
                if unavailable(&e).is_some() && size_opt.is_none() {
                    "Not a file — cannot preview it (a directory, or no read access).".to_string()
                } else {
                    ftp_err("preview failed", e)
                }
            })?;
            let mut bytes: Vec<u8> = Vec::with_capacity(size_opt.map(|s| (s as usize).min(read_cap)).unwrap_or(CHUNK));
            let mut buf = vec![0u8; CHUNK];
            let mut eof = false;
            while bytes.len() < read_cap {
                let n = stream.read(&mut buf).await.map_err(|e| format!("preview read failed: {e}"))?;
                if n == 0 {
                    eof = true;
                    break;
                }
                let take = n.min(read_cap - bytes.len());
                bytes.extend_from_slice(&buf[..take]);
            }
            if eof {
                let _ = stream.finish().await;
            }
            // else: dropping the stream + connection stops the rest streaming.
            let filled = bytes.len() >= read_cap;
            let size = match size_opt {
                Some(s) => s as i64,
                None if filled => read_cap as i64 + 1,
                None => bytes.len() as i64,
            };
            let kind = if is_pdf {
                PreviewKind::Pdf
            } else if is_image {
                PreviewKind::Image
            } else {
                PreviewKind::Generic
            };
            Ok(build_preview(content_type, size, kind, &bytes))
        }
        .await;
        drop(ftp);
        r
    };
    timeout(OP_TIMEOUT, work).await.map_err(|_| "preview timed out".to_string())?
}

#[tauri::command]
pub async fn ftp_write_text(
    state: State<'_, FtpState>,
    id: String,
    remote_path: String,
    content: String,
) -> Result<(), String> {
    let c = conn(&state, &id).await?;
    on_browse(&c, |f| {
        Box::pin(async move {
            let mut cur = std::io::Cursor::new(content.into_bytes());
            f.put_file(&remote_path, &mut cur).await.map(|_| ()).map_err(|e| ftp_err("save failed", e))
        })
    })
    .await
}

#[tauri::command]
pub async fn ftp_mkdir(state: State<'_, FtpState>, id: String, path: String) -> Result<(), String> {
    let c = conn(&state, &id).await?;
    on_browse(&c, |f| Box::pin(async move { f.mkdir(&path).await.map_err(|e| ftp_err("mkdir failed", e)) })).await
}

#[tauri::command]
pub async fn ftp_rename(state: State<'_, FtpState>, id: String, from: String, to: String) -> Result<(), String> {
    let c = conn(&state, &id).await?;
    on_browse(&c, |f| Box::pin(async move { f.rename(&from, &to).await.map_err(|e| ftp_err("rename failed", e)) }))
        .await
}

/// chmod via `SITE CHMOD` (supported by most UNIX servers; others refuse it).
#[tauri::command]
pub async fn ftp_chmod(state: State<'_, FtpState>, id: String, path: String, mode: u32) -> Result<(), String> {
    let c = conn(&state, &id).await?;
    on_browse(&c, |f| {
        Box::pin(async move {
            f.site(format!("CHMOD {:o} {path}", mode & 0o7777))
                .await
                .map(|_| ())
                .map_err(|e| ftp_err("chmod failed (the server may not support SITE CHMOD)", e))
        })
    })
    .await
}

/// Set a remote file's modified time: `MFMT` (RFC draft, most servers), else
/// the older `MDTM <time> <path>` form vsftpd accepts. Times are UTC.
#[tauri::command]
pub async fn ftp_set_mtime(state: State<'_, FtpState>, id: String, path: String, mtime: u64) -> Result<(), String> {
    let c = conn(&state, &id).await?;
    let ts = chrono::DateTime::from_timestamp(mtime as i64, 0)
        .ok_or("bad time")?
        .format("%Y%m%d%H%M%S")
        .to_string();
    on_browse(&c, |f| {
        Box::pin(async move {
            let ok = [Status::File, Status::CommandOk, Status::RequestedFileActionOk];
            if f.custom_command(format!("MFMT {ts} {path}"), &ok).await.is_ok() {
                return Ok(());
            }
            f.custom_command(format!("MDTM {ts} {path}"), &ok)
                .await
                .map(|_| ())
                .map_err(|e| ftp_err("set time failed (the server supports neither MFMT nor MDTM-set)", e))
        })
    })
    .await
}

#[tauri::command]
pub async fn ftp_remove(state: State<'_, FtpState>, id: String, path: String, is_dir: bool) -> Result<(), String> {
    let c = conn(&state, &id).await?;
    let root = path.trim_end_matches('/').to_string();
    if root.is_empty() {
        return Err("refusing to delete /".into());
    }
    let mut g = c.browse().await?;
    let f = g.ftp();
    // A link to a directory lists as a directory in the panel: delete the
    // link itself, never what it points to.
    let parent = match root.rfind('/') {
        Some(0) => "/".to_string(),
        Some(i) => root[..i].to_string(),
        None => ".".to_string(),
    };
    let leaf = root.rsplit('/').next().unwrap_or(&root).to_string();
    let is_link = list_items(f, &parent)
        .await
        .map(|items| items.iter().any(|i| i.name == leaf && i.is_link))
        .unwrap_or(false);
    remove_path(f, &root, is_dir && !is_link).await
}

/// Delete a file, or a folder and everything in it (links as links).
async fn remove_path(f: &mut Ftp, root: &str, is_dir: bool) -> Result<(), String> {
    if !is_dir {
        return f.rm(root).await.map_err(|e| ftp_err("remove failed", e));
    }
    let root = root.to_string();
    // Files first, then directories deepest-first.
    let mut dirs = vec![root.clone()];
    let mut stack = vec![root];
    while let Some(dir) = stack.pop() {
        let items = list_items(f, &dir).await.map_err(|e| ftp_err(&format!("read {dir} failed"), e))?;
        for i in items {
            let full = join_remote(&dir, &i.name);
            if i.is_dir && !i.is_link {
                dirs.push(full.clone());
                stack.push(full);
            } else {
                f.rm(&full).await.map_err(|e| ftp_err(&format!("remove {full} failed"), e))?;
            }
        }
    }
    for d in dirs.iter().rev() {
        f.rmdir(d).await.map_err(|e| ftp_err(&format!("remove {d} failed"), e))?;
    }
    Ok(())
}

/// Whether `path` exists, asked of its parent's listing: SIZE and MDTM don't
/// cover folders and aren't on every server.
async fn lookup(f: &mut Ftp, path: &str) -> Result<Option<Item>, String> {
    let (dir, leaf) = path.rsplit_once('/').unwrap_or((".", path));
    let dir = if dir.is_empty() { "/" } else { dir };
    let items = list_items(f, dir).await.map_err(|e| ftp_err(&format!("list {dir} failed"), e))?;
    Ok(items.into_iter().find(|i| i.name == leaf))
}

/// Copy one file: with the server's own `SITE CPFR`/`CPTO` (ProFTPD's mod_copy
/// and a few others), else by reading on one connection and writing on another.
/// `site` turns false once the server refuses. Ok(false) = cancelled.
#[allow(clippy::too_many_arguments)]
async fn copy_file(
    rd: &mut Ftp,
    wr: &mut Option<Ftp>,
    cfg: &FtpCfg,
    from: &str,
    to: &str,
    size: u64,
    site: &mut bool,
    p: &mut transfers::Progress<'_>,
) -> Result<bool, String> {
    if *site {
        let more = rd.custom_command(format!("SITE CPFR {from}"), &[Status::RequestFilePending]).await;
        if more.is_ok()
            && rd
                .custom_command(format!("SITE CPTO {to}"), &[Status::RequestedFileActionOk, Status::CommandOk])
                .await
                .is_ok()
        {
            p.add(size);
            return Ok(true);
        }
        *site = false;
    }
    if wr.is_none() {
        *wr = Some(open(cfg).await?);
    }
    let w = wr.as_mut().expect("opened above");
    let mut src = rd.retr_as_stream(from).await.map_err(|e| ftp_err(&format!("read {from} failed"), e))?;
    let mut dst = w.put_with_stream(to).await.map_err(|e| ftp_err(&format!("write {to} failed"), e))?;
    let mut buf = vec![0u8; CHUNK];
    loop {
        if p.cancelled() {
            // Both connections are dropped by the caller; close the upload so
            // the server lets go of the file before it is removed.
            let _ = dst.finish().await;
            return Ok(false);
        }
        let n = src.read(&mut buf).await.map_err(|e| format!("read {from} failed: {e}"))?;
        if n == 0 {
            break;
        }
        dst.write_all(&buf[..n]).await.map_err(|e| format!("write {to} failed: {e}"))?;
        p.add(n as u64);
    }
    dst.finish().await.map_err(|e| ftp_err(&format!("write {to} failed"), e))?;
    src.finish().await.map_err(|e| ftp_err(&format!("read {from} failed"), e))?;
    Ok(true)
}

/// Copy a file or folder to a new path on the same server. Never overwrites:
/// the copy is built under a temporary name and renamed when complete.
async fn copy_on_server(cfg: &FtpCfg, from: &str, to: &str, p: &mut transfers::Progress<'_>) -> Result<bool, String> {
    let (from, to) = crate::sftp::check_target(from, to)?;
    let mut rd = open(cfg).await?;
    let mut wr: Option<Ftp> = None;
    let item = lookup(&mut rd, &from).await?.ok_or_else(|| format!("{from} not found"))?;
    if item.is_link {
        close(rd).await;
        return Err(format!("{from} is a link; FTP can't copy links"));
    }
    if lookup(&mut rd, &to).await?.is_some() {
        close(rd).await;
        return Err(format!("{to} already exists"));
    }
    let tmp = crate::sftp::temp_beside(&to);
    let mut skipped_links = 0;
    let work = async {
        let mut site = true;
        if !item.is_dir {
            p.total = Some(item.size);
            return copy_file(&mut rd, &mut wr, cfg, &from, &tmp, item.size, &mut site, p).await;
        }
        rd.mkdir(&tmp).await.map_err(|e| ftp_err(&format!("write to {to} failed"), e))?;
        let mut files = Vec::new();
        let mut total = 0;
        let mut stack = vec![(from.clone(), tmp.clone())];
        while let Some((src, dst)) = stack.pop() {
            if p.cancelled() {
                return Ok(false);
            }
            for i in list_items(&mut rd, &src).await.map_err(|e| ftp_err(&format!("list {src} failed"), e))? {
                let (s, d) = (join_remote(&src, &i.name), join_remote(&dst, &i.name));
                if i.is_link {
                    skipped_links += 1;
                } else if i.is_dir {
                    rd.mkdir(&d).await.map_err(|e| ftp_err(&format!("mkdir {d} failed"), e))?;
                    stack.push((s, d));
                } else {
                    total += i.size;
                    files.push((s, d, i.size));
                }
            }
        }
        // A copy without them would look complete, so don't pretend.
        if skipped_links > 0 {
            return Err(format!("{from} holds {skipped_links} link(s), which FTP can't copy"));
        }
        p.total = Some(total);
        for (s, d, size) in &files {
            if p.cancelled() || !copy_file(&mut rd, &mut wr, cfg, s, d, *size, &mut site, p).await? {
                return Ok(false);
            }
        }
        Ok(true)
    }
    .await;
    if let Ok(true) = work {
        // RNTO replaces an existing file on many servers: look once more.
        let taken = lookup(&mut rd, &to).await?.is_some();
        let named = if taken {
            Err(format!("{to} already exists"))
        } else {
            rd.rename(&tmp, &to).await.map_err(|e| ftp_err(&format!("write to {to} failed"), e))
        };
        if named.is_ok() {
            close(rd).await;
            if let Some(w) = wr {
                close(w).await;
            }
            return Ok(true);
        }
        let _ = remove_path(&mut rd, &tmp, item.is_dir).await;
        return named.map(|_| true);
    }
    // An interrupted transfer leaves its connections mid-reply: clean up on a new one.
    drop(rd);
    drop(wr);
    if let Ok(mut f) = open(cfg).await {
        let _ = remove_path(&mut f, &tmp, item.is_dir).await;
        close(f).await;
    }
    work
}

/// Copy a file or folder on the server, without a local copy.
#[tauri::command]
pub async fn ftp_copy(
    app: AppHandle,
    state: State<'_, FtpState>,
    id: String,
    from: String,
    to: String,
    job_id: Option<String>,
) -> Result<(), String> {
    let c = conn(&state, &id).await?;
    let name = to.rsplit('/').next().unwrap_or(&to).to_string();
    let mut p = transfers::Progress::new(&app, job_id.as_deref(), &name);
    p.start();
    let res = copy_on_server(&c.cfg, &from, &to, &mut p).await;
    p.finish(res)
}

async fn move_on_server(c: &FtpConn, from: &str, to: &str) -> Result<bool, String> {
    let (from, to) = crate::sftp::check_target(from, to)?;
    on_browse(c, |f| {
        Box::pin(async move {
            // RNTO replaces an existing file on many servers.
            if lookup(f, &to).await?.is_some() {
                return Err(format!("{to} already exists"));
            }
            f.rename(&from, &to).await.map(|_| true).map_err(|e| ftp_err("move failed", e))
        })
    })
    .await
}

/// Move a file or folder on the server (RNFR/RNTO).
#[tauri::command]
pub async fn ftp_move(
    app: AppHandle,
    state: State<'_, FtpState>,
    id: String,
    from: String,
    to: String,
    job_id: Option<String>,
) -> Result<(), String> {
    let c = conn(&state, &id).await?;
    let name = to.rsplit('/').next().unwrap_or(&to).to_string();
    let mut p = transfers::Progress::new(&app, job_id.as_deref(), &name);
    p.start();
    let res = move_on_server(&c, &from, &to).await;
    p.finish(res)
}

#[tauri::command]
pub async fn ftp_close(state: State<'_, FtpState>, id: String) -> Result<(), String> {
    let removed = state.conns.lock().await.remove(&id);
    if let Some(c) = removed {
        if let Some(f) = c.ctrl.lock().await.ftp.take() {
            close(f).await;
        }
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_unix_dos_and_mlsd_listings() {
        let unix = ListFile::try_from("drwxr-x--- 2 www www 4096 Nov 5 2018 public_html").unwrap();
        let i = to_item(&unix);
        assert!(i.is_dir);
        assert_eq!(i.permissions, 0o750);
        let dos = ListFile::try_from("04-08-14  03:09PM  8192 report.txt").unwrap();
        assert_eq!(to_item(&dos).size, 8192);
        let ml = ListParser::parse_mlsd("type=file;size=12;modify=20181105163248; a b.txt").unwrap();
        let i = to_item(&ml);
        assert_eq!((i.name.as_str(), i.size, i.is_dir), ("a b.txt", 12, false));
    }

    /// Live round-trip against a real server, for each TLS mode.
    /// BD_FTP_TEST="host:port:implicit_port:user:password" — the server needs
    /// /docs/{a.txt, sub/big.bin, secret.txt (unreadable)} and a docslink → docs symlink.
    #[tokio::test]
    #[ignore]
    async fn live_round_trip() {
        let spec = std::env::var("BD_FTP_TEST").expect("BD_FTP_TEST");
        let v: Vec<&str> = spec.splitn(5, ':').collect();
        let (host, port, iport, user, pw) = (v[0], v[1].parse().unwrap(), v[2].parse().unwrap(), v[3], v[4]);
        let tmp = std::env::temp_dir().join(format!("bd-ftp-{}", Uuid::new_v4()));
        tokio::fs::create_dir_all(&tmp).await.unwrap();
        // BD_FTP_ACTIVE=1: one plain pass in active mode (PORT) instead.
        let modes = if std::env::var("BD_FTP_ACTIVE").is_ok() {
            vec![(FtpSecurity::None, port, false)]
        } else {
            vec![
                (FtpSecurity::None, port, true),
                (FtpSecurity::Explicit, port, true),
                (FtpSecurity::Implicit, iport, true),
            ]
        };
        for (security, port, passive) in modes {
            let tag = format!("{security:?}{}", if passive { "" } else { "-active" });
            let cfg = FtpCfg {
                host: host.into(),
                port,
                user: user.into(),
                password: pw.into(),
                security,
                passive,
                insecure_tls: true,
            };
            let mut f = open(&cfg).await.unwrap_or_else(|e| panic!("{tag}: {e}"));
            let home = f.pwd().await.unwrap();
            let items = list_items(&mut f, "/docs").await.unwrap();
            let names: Vec<_> = items.iter().map(|i| (i.name.clone(), i.is_dir)).collect();
            assert!(names.contains(&("a.txt".into(), false)), "{tag}: {names:?}");
            assert!(names.contains(&("sub".into(), true)), "{tag}: {names:?}");
            let root = list_items(&mut f, &home).await.unwrap();
            // Servers either list the link as a link (we then probe it with
            // CWD) or resolve it to a directory themselves.
            let link = root.iter().find(|i| i.name == "docslink").expect("docslink listed");
            assert!(link.is_link || link.is_dir, "{tag}: link");
            assert!(f.cwd("/docslink").await.is_ok(), "{tag}: link to dir enters");

            // Download, then resume from a truncated partial.
            let local = tmp.join(format!("{tag}-big.bin"));
            let (mut done, mut last) = (0u64, 0u64);
            let r = fetch(None, &mut f, "/docs/sub/big.bin", &local, None, None, "big", &mut done, None, &mut last).await;
            assert!(matches!(r, Ok(Step::Done)), "{tag}: download");
            assert_eq!(local_size(&local).await, 3_000_000);
            let full = tokio::fs::read(&local).await.unwrap();
            let fh = std::fs::OpenOptions::new().write(true).open(&local).unwrap();
            fh.set_len(1_234_567).unwrap();
            drop(fh);
            done = 0;
            fetch(None, &mut f, "/docs/sub/big.bin", &local, None, None, "big", &mut done, None, &mut last).await.unwrap();
            assert_eq!(tokio::fs::read(&local).await.unwrap(), full, "{tag}: resumed download matches");

            // Unreadable file → skipped, session still usable.
            let r = fetch(None, &mut f, "/docs/secret.txt", &tmp.join("s"), Some(7), None, "s", &mut done, None, &mut last).await;
            assert!(matches!(r, Ok(Step::Skipped(_))), "{tag}: unreadable is skipped");
            f.pwd().await.unwrap();

            // Upload (fresh, then resume via APPE from a shorter remote copy).
            let up = format!("/up-{tag}.bin");
            done = 0;
            assert!(put(None, &mut f, &local, &up, None, "up", &mut done, None, &mut last).await.unwrap());
            assert_eq!(remote_size(&mut f, &up).await, Some(3_000_000));
            let half = tmp.join("half.bin");
            tokio::fs::write(&half, &full[..1_000_000]).await.unwrap();
            f.put_file(&up, &mut tokio::fs::File::open(&half).await.unwrap()).await.unwrap();
            assert!(put(None, &mut f, &local, &up, None, "up", &mut done, None, &mut last).await.unwrap());
            let back = tmp.join(format!("{tag}-back.bin"));
            fetch(None, &mut f, &up, &back, None, None, "b", &mut done, None, &mut last).await.unwrap();
            assert_eq!(tokio::fs::read(&back).await.unwrap(), full, "{tag}: resumed upload matches");

            assert_eq!(remote_size(&mut f, "/docs/a.txt").await, Some(6));

            // mkdir / rename / chmod / remove.
            let d = format!("/dir-{tag}");
            f.mkdir(&d).await.unwrap();
            f.rename(up.as_str(), &format!("{d}/moved.bin")).await.unwrap();
            f.site(format!("CHMOD 640 {d}/moved.bin")).await.unwrap();
            let l = list_items(&mut f, &d).await.unwrap();
            assert_eq!(l.len(), 1);
            assert_eq!(l[0].permissions, 0o640, "{tag}: chmod");
            f.rm(format!("{d}/moved.bin")).await.unwrap();
            f.rmdir(&d).await.unwrap();
            close(f).await;
        }
        let _ = tokio::fs::remove_dir_all(&tmp).await;
    }

    /// Live: BD_FTP_COPY=host:port:user:password (throwaway server; the
    /// account may write to its home). BD_FTP_SITE=1: it has mod_copy.
    #[tokio::test]
    #[ignore]
    async fn copy_and_move_live() {
        let spec = std::env::var("BD_FTP_COPY").unwrap();
        let v: Vec<&str> = spec.splitn(4, ':').collect();
        let cfg = FtpCfg {
            host: v[0].into(),
            port: v[1].parse().unwrap(),
            user: v[2].into(),
            password: v[3].into(),
            security: FtpSecurity::None,
            passive: true,
            insecure_tls: false,
        };
        let mut f = open(&cfg).await.unwrap();
        let root = format!("{}/bd ftp copy {}", f.pwd().await.unwrap().trim_end_matches('/'), v[1]);
        let _ = remove_path(&mut f, &root, true).await;
        for d in ["", "/src", "/src/sub", "/dst"] {
            f.mkdir(&format!("{root}{d}")).await.unwrap();
        }
        let big: Vec<u8> = (0..3_000_001u32).map(|i| (i % 251) as u8).collect();
        f.put_file(format!("{root}/src/sub/big.bin"), &mut &big[..]).await.unwrap();
        f.put_file(format!("{root}/src/a b.txt"), &mut &b"hello"[..]).await.unwrap();
        let site = f.custom_command(format!("SITE CPFR {root}/src/a b.txt"), &[Status::RequestFilePending]).await.is_ok();
        assert_eq!(site, std::env::var("BD_FTP_SITE").is_ok());
        close(f).await;

        let copy = |from: String, to: String, job: Option<&'static str>| {
            let cfg = cfg.clone();
            async move { copy_on_server(&cfg, &from, &to, &mut transfers::Progress::detached_job("t", job)).await }
        };
        assert_eq!(copy(format!("{root}/src"), format!("{root}/dst/tree"), None).await, Ok(true));
        assert_eq!(copy(format!("{root}/src/sub/big.bin"), format!("{root}/dst/one.bin"), None).await, Ok(true));
        assert!(copy(format!("{root}/src/a b.txt"), format!("{root}/dst/one.bin"), None).await.unwrap_err().contains("already exists"));
        assert!(copy(format!("{root}/nope"), format!("{root}/dst/n"), None).await.is_err());
        transfers::register("bd-ftp-cancel");
        transfers::cancel("bd-ftp-cancel");
        let r = copy(format!("{root}/src"), format!("{root}/dst/never"), Some("bd-ftp-cancel")).await;
        transfers::clear("bd-ftp-cancel");
        assert_eq!(r, Ok(false));

        let c = FtpConn { ctrl: Mutex::new(Ctrl { ftp: Some(open(&cfg).await.unwrap()), last: Instant::now() }), cfg: cfg.clone() };
        let e = move_on_server(&c, &format!("{root}/src/a b.txt"), &format!("{root}/dst/one.bin")).await.unwrap_err();
        assert!(e.contains("already exists"));
        assert_eq!(move_on_server(&c, &format!("{root}/src"), &format!("{root}/dst/moved")).await, Ok(true));

        let mut f = open(&cfg).await.unwrap();
        for p in ["one.bin", "tree/sub/big.bin", "moved/sub/big.bin"] {
            let mut st = f.retr_as_stream(format!("{root}/dst/{p}")).await.unwrap();
            let mut got = Vec::new();
            st.read_to_end(&mut got).await.unwrap();
            st.finish().await.unwrap();
            assert!(got == big, "{p}");
        }
        let mut names: Vec<_> = list_items(&mut f, &format!("{root}/dst")).await.unwrap().into_iter().map(|i| i.name).collect();
        names.sort();
        assert_eq!(names, ["moved", "one.bin", "tree"]);
        remove_path(&mut f, &root, true).await.unwrap();
        close(f).await;
    }

    #[test]
    fn mlsd_tolerates_python_octal_mode() {
        let i = mlsd_item("modify=20261202111913;size=96;type=dir;unix.mode=0o755; sub").unwrap();
        assert_eq!((i.name.as_str(), i.is_dir, i.permissions), ("sub", true, 0o755));
        let i = mlsd_item("type=file;size=6;unix.mode=0644; a b.txt").unwrap();
        assert_eq!((i.name.as_str(), i.permissions), ("a b.txt", 0o644));
    }

    #[test]
    fn mlsd_create_fact_is_read() {
        let i = mlsd_item("type=file;size=6;modify=20261201120000;create=20240102030405.123; a.txt").unwrap();
        assert_eq!(i.created, Some(1_704_164_645));
        let j = mlsd_item("type=file;size=6;modify=20261201120000; b.txt").unwrap();
        assert_eq!(j.created, None);
    }

    #[test]
    fn mlst_facts_turns_on_unix_mode() {
        assert_eq!(
            mlst_facts("type*;perm*;size*;modify*;unique*;unix.mode;unix.uid;").as_deref(),
            Some("type;perm;size;modify;unique;unix.mode;")
        );
        assert_eq!(mlst_facts("type*;size*;UNIX.mode*;"), None);
        assert_eq!(mlst_facts("type*;size*;"), None);
    }

    #[test]
    fn ssh_banner_gets_a_hint() {
        let e = FtpError::ConnectionError(std::io::Error::other("SSH-2.0-OpenSSH_9.6"));
        assert!(ftp_err("connect failed", e).contains("switch the protocol to SFTP"));
    }
}
