//! SFTP browser: directory listing, navigation, transfers, and basic file ops.
//! Each session opens its own authenticated SSH connection (Fasa 3).

use std::collections::HashMap;
use std::io::SeekFrom;
use std::path::{Path, PathBuf};
use std::sync::Arc;

use russh_sftp::client::SftpSession;
use russh_sftp::protocol::OpenFlags;
use serde::{Deserialize, Serialize};
use tauri::{AppHandle, State};
use tokio::io::{AsyncReadExt, AsyncSeekExt, AsyncWriteExt};
use tokio::sync::Mutex;
use tokio::time::{timeout, Duration};
use uuid::Uuid;

use crate::ssh::{JumpHost, SshAuthKind};
use crate::transfers;

/// Transfer chunk size. russh-sftp clamps each wire request to the server's
/// negotiated limit itself, so a bigger buffer is safe and cuts round-trips.
pub(crate) const CHUNK: usize = 64 * 1024;

/// A live SFTP session plus the SSH connection keeping its transport alive.
pub(crate) struct SftpConn {
    ssh: crate::ssh::SshConn,
    pub(crate) sftp: SftpSession,
}

#[derive(Default)]
pub struct SftpState {
    conns: Mutex<HashMap<String, Arc<SftpConn>>>,
}

#[derive(Deserialize)]
pub struct SftpConnectParams {
    pub host: String,
    pub port: u16,
    pub user: String,
    #[serde(default)]
    pub auth: SshAuthKind,
    #[serde(default)]
    pub password: Option<String>,
    #[serde(default)]
    pub key: Option<String>,
    #[serde(default)]
    pub passphrase: Option<String>,
    #[serde(default)]
    pub profile_id: Option<String>,
    #[serde(default)]
    pub jump: Option<JumpHost>,
    /// Run this command for the SFTP channel instead of the standard subsystem
    /// (e.g. `sudo /usr/lib/openssh/sftp-server`). Empty/None = subsystem.
    #[serde(default)]
    pub sftp_command: Option<String>,
    /// Manual form's "before connecting" steps, replacing the profile's.
    #[serde(default)]
    pub pre_connect: Option<crate::preconnect::PreConnect>,
    #[serde(default)]
    pub spa_keys: Option<crate::preconnect::SpaKeys>,
}

#[derive(Serialize)]
pub struct SftpEntry {
    pub name: String,
    pub is_dir: bool,
    pub size: u64,
    pub mtime: u64,
    pub permissions: u32,
    /// Creation (birth) time in epoch seconds, when the server can report it.
    /// SFTP v3 has no such attribute: the panel fetches it separately with
    /// `sftp_created`. FTP fills it from the MLSD `create` fact.
    #[serde(default)]
    pub created: Option<u64>,
}

#[tauri::command]
pub async fn sftp_connect(
    app: AppHandle,
    state: State<'_, SftpState>,
    params: SftpConnectParams,
) -> Result<String, String> {
    let keys = params.pre_connect.as_ref().map(|_| {
        crate::preconnect::merge_saved_keys(params.spa_keys.clone(), params.profile_id.as_deref())
    });
    let conn = crate::ssh::connect_authenticated_pre(
        &app,
        &params.host,
        params.port,
        &params.user,
        &params.auth,
        &params.password,
        &params.key,
        &params.passphrase,
        &params.profile_id,
        params.jump.as_ref(),
        params.pre_connect.as_ref().zip(keys.as_ref()),
    )
    .await?;

    // Optional sudo password (from the profile's keychain entry) to elevate the
    // sftp-server via `sudo -S` without requiring passwordless sudo.
    let sudo_password = params
        .profile_id
        .as_ref()
        .and_then(|id| crate::profiles::get_secret("ssh", id, "sudo_password").ok().flatten())
        .filter(|p| !p.is_empty());

    let channel = conn
        .handle
        .channel_open_session()
        .await
        .map_err(|e| format!("open channel failed: {e}"))?;
    // Either run a custom command (e.g. `sudo /usr/lib/openssh/sftp-server` to
    // browse elevated) or request the standard sftp subsystem.
    let mut feed_password: Option<String> = None;
    match params
        .sftp_command
        .as_deref()
        .map(str::trim)
        .filter(|c| !c.is_empty())
    {
        Some(cmd) => {
            // When a sudo password is supplied for a `sudo …` command, make sudo
            // read it from stdin (-S, empty prompt) and feed it before the SFTP
            // protocol; sudo consumes the password line, sftp-server gets the rest.
            let is_sudo = cmd == "sudo" || cmd.starts_with("sudo ");
            let run = match &sudo_password {
                Some(pw) if is_sudo => {
                    feed_password = Some(pw.clone());
                    if cmd.contains(" -S") {
                        cmd.to_string()
                    } else {
                        cmd.replacen("sudo", "sudo -S -p ''", 1)
                    }
                }
                _ => cmd.to_string(),
            };
            channel
                .exec(true, run.as_bytes())
                .await
                .map_err(|e| format!("start sftp server failed: {e}"))?;
        }
        None => channel
            .request_subsystem(true, "sftp")
            .await
            .map_err(|e| format!("request sftp failed: {e}"))?,
    }
    let elevated = params
        .sftp_command
        .as_deref()
        .map(str::trim)
        .is_some_and(|c| !c.is_empty());
    let mut stream = channel.into_stream();
    if let Some(pw) = feed_password {
        stream
            .write_all(format!("{pw}\n").as_bytes())
            .await
            .map_err(|e| format!("sudo auth failed: {e}"))?;
        stream
            .flush()
            .await
            .map_err(|e| format!("sudo auth failed: {e}"))?;
    }
    // If the sftp-server never starts (e.g. sudo is silently waiting for a
    // password, sudoers requires a tty, or the path is wrong) the handshake
    // would hang forever — bound it and explain the likely cause.
    let sftp = match timeout(Duration::from_secs(15), SftpSession::new(stream)).await {
        Ok(Ok(s)) => s,
        Ok(Err(e)) => return Err(format!("sftp init failed: {e}")),
        Err(_) if elevated => {
            return Err(
                "timed out starting the SFTP server. The sudo command didn't produce an SFTP \
                 stream — usually because sudo is waiting for a password (set the profile's Sudo \
                 password, or configure NOPASSWD), sudoers requires a tty for it, or the \
                 sftp-server path is wrong. Tip: open an SSH session to this host and run the \
                 exact command to see sudo's error."
                    .to_string(),
            )
        }
        Err(_) => return Err("timed out initializing the SFTP session".to_string()),
    };

    let id = Uuid::new_v4().to_string();
    state.conns.lock().await.insert(
        id.clone(),
        Arc::new(SftpConn {
            ssh: conn,
            sftp,
        }),
    );
    Ok(id)
}

pub(crate) async fn conn(state: &State<'_, SftpState>, id: &str) -> Result<Arc<SftpConn>, String> {
    state
        .conns
        .lock()
        .await
        .get(id)
        .cloned()
        .ok_or_else(|| "sftp session not found".to_string())
}

#[tauri::command]
pub async fn sftp_home(state: State<'_, SftpState>, id: String) -> Result<String, String> {
    let c = conn(&state, &id).await?;
    c.sftp
        .canonicalize(".")
        .await
        .map_err(|e| format!("canonicalize failed: {e}"))
}

#[tauri::command]
pub async fn sftp_list(
    state: State<'_, SftpState>,
    id: String,
    path: String,
) -> Result<Vec<SftpEntry>, String> {
    let c = conn(&state, &id).await?;
    let dir = c
        .sftp
        .read_dir(&path)
        .await
        .map_err(|e| format!("read_dir failed: {e}"))?;

    let mut entries: Vec<SftpEntry> = Vec::new();
    for e in dir {
        let name = e.file_name();
        if name == "." || name == ".." {
            continue;
        }
        let meta = e.metadata();
        let mut is_dir = meta.is_dir();
        // A symlink's own metadata reports "symlink"; follow it (stat) so links
        // to directories are still navigable in the browser.
        if e.file_type().is_symlink() {
            let full = if path.ends_with('/') {
                format!("{path}{name}")
            } else {
                format!("{path}/{name}")
            };
            if let Ok(target) = c.sftp.metadata(full).await {
                is_dir = target.is_dir();
            }
        }
        entries.push(SftpEntry {
            name,
            is_dir,
            size: meta.size.unwrap_or(0),
            mtime: meta.mtime.unwrap_or(0) as u64,
            permissions: meta.permissions.unwrap_or(0),
            created: None,
        });
    }
    entries.sort_by(|a, b| (b.is_dir, a.name.to_lowercase()).cmp(&(a.is_dir, b.name.to_lowercase())));
    Ok(entries)
}

/// Creation (birth) times for a directory's entries, name → epoch seconds.
/// SFTP v3 carries no creation time, so ask the server's `stat` over an exec
/// channel: GNU `%W` (Linux) or BSD `%B` (macOS/BSD). Best effort — a server
/// without a shell (internal-sftp only), a filesystem/kernel that doesn't record
/// birth time (reported as 0) or an unreadable entry just leaves it out.
#[tauri::command]
pub async fn sftp_created(
    state: State<'_, SftpState>,
    id: String,
    path: String,
) -> Result<HashMap<String, u64>, String> {
    let c = conn(&state, &id).await?;
    let cmd = format!(
        "cd -- {} 2>/dev/null || exit 0; \
         if stat -c %W . >/dev/null 2>&1; then \
         find . -mindepth 1 -maxdepth 1 -exec stat -c '%W %n' {{}} + 2>/dev/null; \
         else find . -mindepth 1 -maxdepth 1 -exec stat -f '%B %N' {{}} + 2>/dev/null; fi",
        crate::ssh::sh_quote(&path)
    );
    let out = crate::ssh::exec_capture_limit(&c.ssh.handle, &cmd, 4 * 1024 * 1024).await?;
    Ok(parse_created(&out))
}

fn parse_created(out: &str) -> HashMap<String, u64> {
    out.lines()
        .filter_map(|l| {
            let (t, name) = l.split_once(' ')?;
            let t: u64 = t.parse().ok().filter(|t| *t > 0)?;
            let name = name.strip_prefix("./")?;
            (!name.is_empty() && !name.contains('/')).then(|| (name.to_string(), t))
        })
        .collect()
}

/// Download a remote file, streamed chunk by chunk. With a `job_id`, stats
/// first so the progress total is known up front, streams
/// `transfer://progress` events, and honors transfer_cancel (removing the
/// partial local file — cancel is not an error).
#[tauri::command]
pub async fn sftp_download(
    app: AppHandle,
    state: State<'_, SftpState>,
    id: String,
    remote_path: String,
    local_path: String,
    job_id: Option<String>,
) -> Result<(), String> {
    let c = conn(&state, &id).await?;
    let job = job_id.as_deref();
    let name = remote_path.rsplit('/').next().unwrap_or(&remote_path).to_string();
    let mut done: u64 = 0;
    let mut total: Option<u64> = None;
    // Ok(true) = downloaded, Ok(false) = cancelled mid-stream.
    let res: Result<bool, String> = async {
        if job.is_some() {
            total = c
                .sftp
                .metadata(&remote_path)
                .await
                .map_err(|e| format!("download failed: {remote_path}: {e}"))?
                .size;
        }
        if let Some(job) = job {
            transfers::register(job);
            transfers::emit_progress(&app, job, &name, 0, total, "running", None);
        }
        // Resume: skip if the local file is already complete, else continue it.
        let rsize = total.unwrap_or(0);
        let resume_from = match plan_resume(local_size(Path::new(&local_path)).await, rsize) {
            ResumePlan::Skip => {
                done = rsize;
                return Ok(true);
            }
            ResumePlan::Resume(off) => off,
            ResumePlan::Fresh => 0,
        };
        done = resume_from;
        // Stream so a large remote file isn't buffered entirely in memory.
        let mut remote = c
            .sftp
            .open(&remote_path)
            .await
            .map_err(|e| format!("download failed: {remote_path}: {e}"))?;
        if resume_from > 0 {
            remote
                .seek(SeekFrom::Start(resume_from))
                .await
                .map_err(|e| format!("download seek failed: {e}"))?;
        }
        let mut local = if resume_from > 0 {
            tokio::fs::OpenOptions::new()
                .append(true)
                .open(&local_path)
                .await
                .map_err(|e| format!("write local failed: {e}"))?
        } else {
            tokio::fs::File::create(&local_path).await.map_err(|e| format!("write local failed: {e}"))?
        };
        let mut buf = vec![0u8; CHUNK];
        let mut last_emit: u64 = 0;
        loop {
            if job.is_some_and(transfers::is_cancelled) {
                // Keep the partial so the download can resume later.
                let _ = remote.shutdown().await;
                return Ok(false);
            }
            let n = remote
                .read(&mut buf)
                .await
                .map_err(|e| format!("download failed: {remote_path}: {e}"))?;
            if n == 0 {
                break;
            }
            local
                .write_all(&buf[..n])
                .await
                .map_err(|e| format!("write local failed: {e}"))?;
            done += n as u64;
            if let Some(job) = job {
                if done - last_emit >= transfers::PROGRESS_STEP {
                    last_emit = done;
                    transfers::emit_progress(&app, job, &name, done, total, "running", None);
                }
            }
        }
        local.flush().await.map_err(|e| format!("write local failed: {e}"))?;
        // Close the remote handle (awaited) rather than leaning on Drop's
        // best-effort close_nowait — see fetch_file.
        let _ = remote.shutdown().await;
        Ok(true)
    }
    .await;
    // Keep the partial on error so the download can resume (its written prefix
    // is correct); the transfer row shows the failed/cancelled state.
    transfers::finish(&app, job, &name, done, total, res)
}

/// Stream one remote file into `lpath`, advancing the shared `done` counter and
/// emitting running progress under the folder job. Ok(false) = cancelled
/// mid-file. On cancel OR error the partial local file is removed, so a folder
/// download never leaves a truncated file at a real path (already-completed
/// siblings are kept).
#[allow(clippy::too_many_arguments)]
/// How to (re)transfer one file, from the destination's current size vs the
/// source's — the core of resumable transfers. A clean interruption leaves a
/// correct byte prefix, so we continue from it; a complete destination is
/// skipped; a stale/longer one is redone from scratch.
#[derive(Debug, PartialEq, Eq)]
pub(crate) enum ResumePlan {
    Skip,
    Fresh,
    Resume(u64),
}
pub(crate) fn plan_resume(dest_size: u64, source_size: u64) -> ResumePlan {
    if dest_size == 0 {
        ResumePlan::Fresh
    } else if dest_size == source_size {
        ResumePlan::Skip
    } else if dest_size < source_size {
        ResumePlan::Resume(dest_size)
    } else {
        ResumePlan::Fresh
    }
}

/// Remote file size via a single stat; 0 when unknown (then we don't resume).
async fn remote_size(sftp: &SftpSession, path: &str) -> u64 {
    sftp.metadata(path).await.ok().and_then(|m| m.size).unwrap_or(0)
}
/// Local file size; 0 when the file doesn't exist yet.
pub(crate) async fn local_size(path: &Path) -> u64 {
    tokio::fs::metadata(path).await.map(|m| m.len()).unwrap_or(0)
}

/// Outcome of one file inside a folder download.
enum Fetched {
    Done,
    /// The transfer was cancelled mid-file.
    Cancelled,
    /// The server refused to open it; the reason ("Permission denied", …).
    Skipped(String),
}

/// The server refused this one path — no permission, or it vanished between the
/// listing and the open. A folder download skips such a path and carries on;
/// anything else (dropped connection, timeout, …) still fails the transfer.
fn skip_reason(e: &russh_sftp::client::error::Error) -> Option<String> {
    use russh_sftp::client::error::Error as E;
    use russh_sftp::protocol::StatusCode;
    match e {
        E::Status(s) if matches!(s.status_code, StatusCode::PermissionDenied | StatusCode::NoSuchFile) => {
            Some(s.status_code.to_string())
        }
        _ => None,
    }
}

async fn fetch_file(
    app: &AppHandle,
    sftp: &SftpSession,
    rpath: &str,
    lpath: &Path,
    job: Option<&str>,
    name: &str,
    done: &mut u64,
    total: u64,
    last_emit: &mut u64,
) -> Result<Fetched, String> {
    // Resume: skip a file already complete locally, or continue a partial one.
    let rsize = remote_size(sftp, rpath).await;
    let resume_from = match plan_resume(local_size(lpath).await, rsize) {
        ResumePlan::Skip => {
            *done += rsize;
            if let Some(job) = job {
                *last_emit = *done;
                transfers::emit_progress(app, job, name, *done, Some(total), "running", None);
            }
            return Ok(Fetched::Done);
        }
        ResumePlan::Resume(off) => off,
        ResumePlan::Fresh => 0,
    };
    *done += resume_from;

    let inner = async {
        let mut remote = match sftp.open(rpath).await {
            Ok(f) => f,
            Err(e) => {
                if let Some(reason) = skip_reason(&e) {
                    // Count it as covered so the progress bar still reaches 100%.
                    *done += rsize.saturating_sub(resume_from);
                    return Ok(Fetched::Skipped(reason));
                }
                return Err(format!("download failed: {rpath}: {e}"));
            }
        };
        if resume_from > 0 {
            remote
                .seek(SeekFrom::Start(resume_from))
                .await
                .map_err(|e| format!("download seek failed: {e}"))?;
        }
        // Append to the existing partial when resuming, else create/truncate.
        let mut local = if resume_from > 0 {
            tokio::fs::OpenOptions::new()
                .append(true)
                .open(lpath)
                .await
                .map_err(|e| format!("write local failed: {e}"))?
        } else {
            tokio::fs::File::create(lpath).await.map_err(|e| format!("write local failed: {e}"))?
        };
        let mut buf = vec![0u8; CHUNK];
        loop {
            if job.is_some_and(transfers::is_cancelled) {
                // Keep the partial so the transfer can resume later.
                let _ = remote.shutdown().await;
                return Ok(Fetched::Cancelled);
            }
            let n = remote.read(&mut buf).await.map_err(|e| format!("download failed: {rpath}: {e}"))?;
            if n == 0 {
                break;
            }
            local
                .write_all(&buf[..n])
                .await
                .map_err(|e| format!("write local failed: {e}"))?;
            *done += n as u64;
            if let Some(job) = job {
                if *done - *last_emit >= transfers::PROGRESS_STEP {
                    *last_emit = *done;
                    transfers::emit_progress(app, job, name, *done, Some(total), "running", None);
                }
            }
        }
        local.flush().await.map_err(|e| format!("write local failed: {e}"))?;
        // Close the remote handle NOW, awaited — File's Drop only fires a
        // best-effort close_nowait, so a large folder download otherwise piles
        // up handles and the server answers OPEN with "handle limit reached".
        let _ = remote.shutdown().await;
        Ok(Fetched::Done)
    }
    .await;
    // Keep the partial on error too: a dropped connection should be resumable,
    // and the written prefix is correct.
    inner
}

/// Recursively download a remote directory into `local_dir`, mirroring the tree
/// under `<local_dir>/<remote-basename>/…`. The whole folder is ONE transfer
/// job: a byte total is computed up front from a read_dir walk (sizes come from
/// the listing — no extra stats), progress streams cumulatively, and
/// transfer_cancel stops between files/chunks. Symlinks are skipped (following a
/// link-to-dir risks a cycle; off-host link semantics are ambiguous). On cancel
/// or error the in-progress partial file is removed; already-copied files stay.
#[tauri::command]
pub async fn sftp_download_dir(
    app: AppHandle,
    state: State<'_, SftpState>,
    id: String,
    remote_dir: String,
    local_dir: String,
    job_id: Option<String>,
) -> Result<Vec<String>, String> {
    let c = conn(&state, &id).await?;
    let job = job_id.as_deref();
    let trimmed = remote_dir.trim_end_matches('/');
    let name = trimmed.rsplit('/').next().filter(|s| !s.is_empty()).unwrap_or("download").to_string();
    let local_root = PathBuf::from(&local_dir).join(&name);

    let mut done: u64 = 0;
    let mut total: u64 = 0;
    // Paths (relative to the folder) the server refused, with the reason.
    let mut skipped: Vec<String> = Vec::new();
    let rel = |rpath: &str| rpath.strip_prefix(trimmed).unwrap_or(rpath).trim_start_matches('/').to_string();
    let res: Result<bool, String> = async {
        // Plan: walk the tree collecting dirs to create + files to fetch, summing
        // sizes for an accurate progress total (read_dir already carries sizes).
        let mut dirs: Vec<PathBuf> = vec![local_root.clone()];
        let mut files: Vec<(String, PathBuf)> = Vec::new();
        let mut stack: Vec<(String, PathBuf)> = vec![(trimmed.to_string(), local_root.clone())];
        while let Some((rdir, ldir)) = stack.pop() {
            let listing = match c.sftp.read_dir(&rdir).await {
                Ok(l) => l,
                // An unreadable subfolder is skipped; the folder itself must list.
                Err(e) if rdir != trimmed => match skip_reason(&e) {
                    Some(reason) => {
                        skipped.push(format!("{}/: {reason}", rel(&rdir)));
                        continue;
                    }
                    None => return Err(format!("read_dir failed: {rdir}: {e}")),
                },
                Err(e) => return Err(format!("read_dir failed: {rdir}: {e}")),
            };
            for e in listing {
                let ename = e.file_name();
                if ename == "." || ename == ".." || e.file_type().is_symlink() {
                    continue;
                }
                let rpath = if rdir.ends_with('/') {
                    format!("{rdir}{ename}")
                } else {
                    format!("{rdir}/{ename}")
                };
                let lpath = ldir.join(&ename);
                let meta = e.metadata();
                if meta.is_dir() {
                    dirs.push(lpath.clone());
                    stack.push((rpath, lpath));
                } else {
                    total += meta.size.unwrap_or(0);
                    files.push((rpath, lpath));
                }
            }
        }

        if let Some(job) = job {
            transfers::register(job);
            transfers::emit_progress(&app, job, &name, 0, Some(total), "running", None);
        }
        // Create the local tree first so empty remote dirs are preserved too.
        for d in &dirs {
            tokio::fs::create_dir_all(d).await.map_err(|e| format!("create dir failed: {e}"))?;
        }

        let mut last_emit: u64 = 0;
        for (rpath, lpath) in &files {
            if job.is_some_and(transfers::is_cancelled) {
                return Ok(false);
            }
            match fetch_file(&app, &c.sftp, rpath, lpath, job, &name, &mut done, total, &mut last_emit)
                .await?
            {
                Fetched::Done => {}
                Fetched::Cancelled => return Ok(false),
                Fetched::Skipped(reason) => skipped.push(format!("{}: {reason}", rel(rpath))),
            }
        }
        Ok(true)
    }
    .await;

    // A finished download that had to skip files ends "done" with a note on
    // the row; the caller gets the list to show in full.
    if let (Ok(true), Some(j), false) = (&res, job, skipped.is_empty()) {
        let note = format!("Skipped {} unreadable: {}", skipped.len(), skipped.join(", "));
        transfers::emit_progress(&app, j, &name, done, Some(total), "done", Some(&note));
        transfers::clear(j);
        return Ok(skipped);
    }
    transfers::finish(&app, job, &name, done, Some(total), res).map(|_| skipped)
}

/// SFTP has no server-supplied content type, so infer one from the filename,
/// falling back to `application/octet-stream`. Mirrors what an S3 server would
/// have reported in `s3_preview`.
pub(crate) fn guess_content_type(remote_path: &str) -> String {
    mime_guess::from_path(remote_path)
        .first_raw()
        .unwrap_or("application/octet-stream")
        .to_string()
}

/// How a preview's bytes should be presented, decided before the read so we
/// know whether to read the whole file (pdf/image) or just a bounded window.
pub(crate) enum PreviewKind {
    Pdf,
    Image,
    TooLarge,
    /// Text-or-binary, decided by sniffing the bytes.
    Generic,
}

/// Turn the already-read `bytes` into an [`S3Preview`], applying the same
/// text/binary sniff as `s3_preview` for the generic case. Pure (no I/O) so it
/// is unit-testable; the caller does the SFTP reads and picks the `kind`.
pub(crate) fn build_preview(
    content_type: String,
    size: i64,
    kind: PreviewKind,
    bytes: &[u8],
) -> crate::s3::S3Preview {
    use crate::s3::{S3Preview, PREVIEW_CAP};
    match kind {
        PreviewKind::Pdf => S3Preview {
            kind: "pdf".into(),
            content: crate::blobs::stash(bytes.to_vec()),
            content_type: "application/pdf".into(),
            size,
            truncated: false,
        },
        PreviewKind::Image => S3Preview {
            kind: "image".into(),
            content: crate::blobs::stash(bytes.to_vec()),
            content_type,
            size,
            truncated: false,
        },
        PreviewKind::TooLarge => S3Preview {
            kind: "too-large".into(),
            content: String::new(),
            content_type,
            size,
            truncated: false,
        },
        PreviewKind::Generic => {
            let ct = content_type.to_ascii_lowercase();
            let texty = ct.starts_with("text/")
                || ["json", "xml", "yaml", "javascript", "x-sh"].iter().any(|t| ct.contains(t));
            // A multibyte char split at the read boundary shows up as an
            // incomplete trailing sequence (error_len() None); trim it before
            // the validity check so a large UTF-8 file isn't misread as binary.
            let sniff = match std::str::from_utf8(bytes) {
                Err(e) if size > PREVIEW_CAP && e.error_len().is_none() => &bytes[..e.valid_up_to()],
                _ => bytes,
            };
            if texty || (!bytes.contains(&0) && std::str::from_utf8(sniff).is_ok()) {
                S3Preview {
                    kind: "text".into(),
                    content: String::from_utf8_lossy(bytes).into_owned(),
                    content_type,
                    size,
                    truncated: size > PREVIEW_CAP,
                }
            } else {
                S3Preview {
                    kind: "binary".into(),
                    content: String::new(),
                    content_type,
                    size,
                    truncated: false,
                }
            }
        }
    }
}

/// In-panel preview of a remote file, sharing the S3 browser's `S3Preview`
/// shape so both file panels render identically. The content type is inferred
/// from the filename (SFTP servers don't report one). Empty files short-circuit
/// to empty text; PDFs (≤ [`crate::s3::PDF_PREVIEW_CAP`]) and images
/// (≤ [`crate::s3::PREVIEW_CAP`]) are read whole and passed as raw bytes; otherwise
/// at most `PREVIEW_CAP` bytes are read and classified text-or-binary exactly
/// like `s3_preview`. Bigger media fall through to "too-large" and the UI
/// offers Download instead.
#[tauri::command]
pub async fn sftp_preview(
    state: State<'_, SftpState>,
    id: String,
    remote_path: String,
) -> Result<crate::s3::S3Preview, String> {
    use crate::s3::{S3Preview, PDF_PREVIEW_CAP, PREVIEW_CAP};

    // Bound the whole preview: a server-side stall where the SSH transport stays
    // alive (keepalives answered) but the sftp-server never replies to a read —
    // a wedged mount, a hung `sudo sftp-server` — would otherwise leave the read
    // pending forever. Mirrors the 15s connect handshake bound.
    const PREVIEW_TIMEOUT: Duration = Duration::from_secs(20);

    let c = conn(&state, &id).await?;
    let content_type = guess_content_type(&remote_path);

    let inner: Result<S3Preview, String> = timeout(PREVIEW_TIMEOUT, async {
        let meta = c
            .sftp
            .metadata(&remote_path)
            .await
            .map_err(|e| format!("preview failed: {e}"))?;

        // Directories aren't previewable: `open()` on a dir answers with a
        // confusing FAILURE, and a dir that stats as size 0 would otherwise show
        // a blank text pane. `is_dir` at list time can be stale/mis-detected, so
        // re-check here (metadata follows symlinks).
        if meta.is_dir() {
            return Err("Not a file — cannot preview a directory.".to_string());
        }

        // `size` may be absent from the stat reply (SSH_FILEXFER_ATTR_SIZE not
        // set). None = unknown → read anyway (like sftp_download); Some(0) =
        // genuinely empty. Do NOT conflate the two: unwrap_or(0) would make a
        // real file with no size attribute preview as empty.
        let size_opt = meta.size;

        // Empty files (explicitly size 0): nothing to read, and must
        // short-circuit before pdf/image (pdf.js chokes on an empty buffer).
        if size_opt == Some(0) {
            return Ok(S3Preview {
                kind: "text".into(),
                content: String::new(),
                content_type: content_type.clone(),
                size: 0,
                truncated: false,
            });
        }

        let is_pdf = content_type == "application/pdf"
            || remote_path.to_ascii_lowercase().ends_with(".pdf");
        let is_image = content_type.starts_with("image/");
        // PDFs render client-side in pdf.js, hence the larger cap.
        let cap = if is_pdf { PDF_PREVIEW_CAP } else { PREVIEW_CAP };
        // Only refuse as too-large when the size is actually known.
        if (is_pdf || is_image) && size_opt.map(|s| s as i64 > cap).unwrap_or(false) {
            return Ok(build_preview(
                content_type.clone(),
                size_opt.unwrap_or(0) as i64,
                PreviewKind::TooLarge,
                &[],
            ));
        }

        // Read at most `read_cap` bytes: the whole file for pdf/image (already
        // capped above), otherwise a bounded window for the text sniff.
        let read_cap = if is_pdf || is_image { cap } else { PREVIEW_CAP } as usize;
        let mut remote = c
            .sftp
            .open(&remote_path)
            .await
            .map_err(|e| format!("preview failed: {e}"))?;
        // Pre-size the buffer so a full read doesn't walk ~7-8 reallocations.
        let hint = size_opt.map(|s| (s as usize).min(read_cap)).unwrap_or(CHUNK);
        let mut bytes: Vec<u8> = Vec::with_capacity(hint.max(CHUNK));
        let mut buf = vec![0u8; CHUNK];
        while bytes.len() < read_cap {
            let n = remote
                .read(&mut buf)
                .await
                .map_err(|e| format!("preview read failed: {e}"))?;
            if n == 0 {
                break;
            }
            let take = n.min(read_cap - bytes.len());
            bytes.extend_from_slice(&buf[..take]);
        }

        // With a known size, `build_preview` derives text truncation from it.
        // When the size is unknown, use the bytes actually read; if the read
        // filled the cap there may be more, so nudge past the cap to mark the
        // text preview truncated.
        let filled = bytes.len() >= read_cap;
        let effective_size = match size_opt {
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
        Ok(build_preview(content_type.clone(), effective_size, kind, &bytes))
    })
    .await
    .map_err(|_| "preview timed out".to_string())?;

    inner
}

/// Upload a local file, streamed chunk by chunk. With a `job_id`, streams
/// `transfer://progress` events (total = the local file's size) and honors
/// transfer_cancel (best-effort removal of the partial remote file — cancel
/// is not an error).
#[tauri::command]
pub async fn sftp_upload(
    app: AppHandle,
    state: State<'_, SftpState>,
    id: String,
    local_path: String,
    remote_path: String,
    job_id: Option<String>,
) -> Result<(), String> {
    let c = conn(&state, &id).await?;
    let job = job_id.as_deref();
    let name = remote_path.rsplit('/').next().unwrap_or(&remote_path).to_string();
    let mut done: u64 = 0;
    let mut total: Option<u64> = None;
    // Ok(true) = uploaded, Ok(false) = cancelled mid-stream.
    let res: Result<bool, String> = async {
        let mut local = tokio::fs::File::open(&local_path)
            .await
            .map_err(|e| format!("read local failed: {e}"))?;
        let lsize = local.metadata().await.map_err(|e| format!("read local failed: {e}"))?.len();
        if job.is_some() {
            total = Some(lsize);
        }
        if let Some(job) = job {
            transfers::register(job);
            transfers::emit_progress(&app, job, &name, 0, total, "running", None);
        }
        // Resume: skip if the remote already has the whole file, else continue it.
        let resume_from = match plan_resume(remote_size(&c.sftp, &remote_path).await, lsize) {
            ResumePlan::Skip => {
                done = lsize;
                return Ok(true);
            }
            ResumePlan::Resume(off) => off,
            ResumePlan::Fresh => 0,
        };
        done = resume_from;
        if resume_from > 0 {
            local
                .seek(SeekFrom::Start(resume_from))
                .await
                .map_err(|e| format!("read local seek failed: {e}"))?;
        }
        // Open WRITE|CREATE (no TRUNCATE) + seek when resuming so the existing
        // remote prefix is kept; else create() (CREATE|TRUNCATE|WRITE) — the
        // crate's plain open() is WRITE-only and fails NoSuchFile on a new file.
        let mut remote = if resume_from > 0 {
            let mut r = c
                .sftp
                .open_with_flags(&remote_path, OpenFlags::WRITE | OpenFlags::CREATE)
                .await
                .map_err(|e| format!("upload failed: {e}"))?;
            r.seek(SeekFrom::Start(resume_from))
                .await
                .map_err(|e| format!("upload seek failed: {e}"))?;
            r
        } else {
            c.sftp.create(&remote_path).await.map_err(|e| format!("upload failed: {e}"))?
        };
        let mut buf = vec![0u8; CHUNK];
        let mut last_emit: u64 = 0;
        loop {
            if job.is_some_and(transfers::is_cancelled) {
                // Keep the remote partial so the upload can resume later.
                let _ = remote.shutdown().await;
                return Ok(false);
            }
            let n = local
                .read(&mut buf)
                .await
                .map_err(|e| format!("read local failed: {e}"))?;
            if n == 0 {
                break;
            }
            remote
                .write_all(&buf[..n])
                .await
                .map_err(|e| format!("upload failed: {e}"))?;
            done += n as u64;
            if let Some(job) = job {
                if done - last_emit >= transfers::PROGRESS_STEP {
                    last_emit = done;
                    transfers::emit_progress(&app, job, &name, done, total, "running", None);
                }
            }
        }
        remote.shutdown().await.map_err(|e| format!("upload failed: {e}"))?;
        Ok(true)
    }
    .await;
    transfers::finish(&app, job, &name, done, total, res)
}

/// Join a remote (POSIX) directory and a child name.
pub(crate) fn join_remote(dir: &str, name: &str) -> String {
    if dir.ends_with('/') {
        format!("{dir}{name}")
    } else {
        format!("{dir}/{name}")
    }
}

/// Upload one local file to `remote_path`, advancing the shared `done` counter
/// and emitting running progress under the folder job. Ok(false) = cancelled
/// mid-file. On cancel OR error the partial remote file is removed, so a folder
/// upload never leaves a truncated ghost (already-uploaded siblings are kept).
#[allow(clippy::too_many_arguments)]
async fn put_file(
    app: &AppHandle,
    sftp: &SftpSession,
    local_path: &Path,
    remote_path: &str,
    job: Option<&str>,
    name: &str,
    done: &mut u64,
    total: u64,
    last_emit: &mut u64,
) -> Result<bool, String> {
    // Resume: skip a file already fully on the remote, or continue a partial one.
    let lsize = local_size(local_path).await;
    let resume_from = match plan_resume(remote_size(sftp, remote_path).await, lsize) {
        ResumePlan::Skip => {
            *done += lsize;
            if let Some(job) = job {
                *last_emit = *done;
                transfers::emit_progress(app, job, name, *done, Some(total), "running", None);
            }
            return Ok(true);
        }
        ResumePlan::Resume(off) => off,
        ResumePlan::Fresh => 0,
    };
    *done += resume_from;

    let inner = async {
        let mut local = tokio::fs::File::open(local_path)
            .await
            .map_err(|e| format!("read local failed: {e}"))?;
        if resume_from > 0 {
            local
                .seek(SeekFrom::Start(resume_from))
                .await
                .map_err(|e| format!("read local seek failed: {e}"))?;
        }
        // Open WRITE|CREATE (no TRUNCATE) + seek when resuming so the existing
        // remote prefix is kept; else create/truncate.
        let mut remote = if resume_from > 0 {
            let mut r = sftp
                .open_with_flags(remote_path, OpenFlags::WRITE | OpenFlags::CREATE)
                .await
                .map_err(|e| format!("upload failed: {e}"))?;
            r.seek(SeekFrom::Start(resume_from))
                .await
                .map_err(|e| format!("upload seek failed: {e}"))?;
            r
        } else {
            sftp.create(remote_path).await.map_err(|e| format!("upload failed: {e}"))?
        };
        let mut buf = vec![0u8; CHUNK];
        loop {
            if job.is_some_and(transfers::is_cancelled) {
                // Keep the remote partial so the transfer can resume later.
                let _ = remote.shutdown().await;
                return Ok(false);
            }
            let n = local.read(&mut buf).await.map_err(|e| format!("read local failed: {e}"))?;
            if n == 0 {
                break;
            }
            remote.write_all(&buf[..n]).await.map_err(|e| format!("upload failed: {e}"))?;
            *done += n as u64;
            if let Some(job) = job {
                if *done - *last_emit >= transfers::PROGRESS_STEP {
                    *last_emit = *done;
                    transfers::emit_progress(app, job, name, *done, Some(total), "running", None);
                }
            }
        }
        remote.shutdown().await.map_err(|e| format!("upload failed: {e}"))?;
        Ok(true)
    }
    .await;
    // Keep the remote partial on error too, so a dropped upload can resume.
    inner
}

/// Recursively upload a local directory into `remote_dir`, mirroring the tree
/// under `<remote_dir>/<local-basename>/…`. The whole folder is ONE transfer
/// job: the byte total is summed from the local tree up front, remote
/// directories are created parents-first (existing ones ignored), progress
/// streams cumulatively, and transfer_cancel stops between files/chunks.
/// Symlinks are skipped. On cancel or error the in-progress remote partial is
/// removed; already-uploaded files stay.
#[tauri::command]
pub async fn sftp_upload_dir(
    app: AppHandle,
    state: State<'_, SftpState>,
    id: String,
    local_dir: String,
    remote_dir: String,
    job_id: Option<String>,
) -> Result<(), String> {
    let c = conn(&state, &id).await?;
    let job = job_id.as_deref();
    let local_root = PathBuf::from(&local_dir);
    let name = local_root
        .file_name()
        .and_then(|s| s.to_str())
        .unwrap_or("upload")
        .to_string();
    let remote_root = join_remote(remote_dir.trim_end_matches('/'), &name);

    let mut done: u64 = 0;
    let mut total: u64 = 0;
    let res: Result<bool, String> = async {
        // Plan: walk the LOCAL tree, collecting remote dirs to create + files to
        // upload and summing local sizes for the progress total.
        let mut dirs: Vec<String> = vec![remote_root.clone()];
        let mut files: Vec<(PathBuf, String)> = Vec::new();
        let mut stack: Vec<(PathBuf, String)> = vec![(local_root.clone(), remote_root.clone())];
        while let Some((ldir, rdir)) = stack.pop() {
            let mut rd = tokio::fs::read_dir(&ldir)
                .await
                .map_err(|e| format!("read local failed: {e}"))?;
            while let Some(entry) = rd.next_entry().await.map_err(|e| format!("read local failed: {e}"))? {
                let ft = entry.file_type().await.map_err(|e| format!("read local failed: {e}"))?;
                if ft.is_symlink() {
                    continue;
                }
                let fname = entry.file_name().to_string_lossy().into_owned();
                let rpath = join_remote(&rdir, &fname);
                let lpath = entry.path();
                if ft.is_dir() {
                    dirs.push(rpath.clone());
                    stack.push((lpath, rpath));
                } else if ft.is_file() {
                    total += entry.metadata().await.map(|m| m.len()).unwrap_or(0);
                    files.push((lpath, rpath));
                }
            }
        }

        if let Some(job) = job {
            transfers::register(job);
            transfers::emit_progress(&app, job, &name, 0, Some(total), "running", None);
        }
        // Create remote dirs parents-first (SFTP mkdir isn't recursive); an
        // already-existing dir errors, which is fine — ignore it.
        dirs.sort_by_key(|d| d.matches('/').count());
        for d in &dirs {
            let _ = c.sftp.create_dir(d).await;
        }

        let mut last_emit: u64 = 0;
        for (lpath, rpath) in &files {
            if job.is_some_and(transfers::is_cancelled) {
                return Ok(false);
            }
            if !put_file(&app, &c.sftp, lpath, rpath, job, &name, &mut done, total, &mut last_emit)
                .await?
            {
                return Ok(false); // cancelled mid-file
            }
        }
        Ok(true)
    }
    .await;

    transfers::finish(&app, job, &name, done, Some(total), res)
}

#[tauri::command]
pub async fn sftp_mkdir(state: State<'_, SftpState>, id: String, path: String) -> Result<(), String> {
    let c = conn(&state, &id).await?;
    c.sftp
        .create_dir(&path)
        .await
        .map_err(|e| format!("mkdir failed: {e}"))
}

/// Save edited text back over a remote file (the preview's Edit → Save).
/// Opens with TRUNCATE so the existing file's mode/owner are kept.
#[tauri::command]
pub async fn sftp_write_text(
    state: State<'_, SftpState>,
    id: String,
    remote_path: String,
    content: String,
) -> Result<(), String> {
    let c = conn(&state, &id).await?;
    timeout(Duration::from_secs(30), async {
        let mut f = c
            .sftp
            .open_with_flags(
                &remote_path,
                OpenFlags::WRITE | OpenFlags::CREATE | OpenFlags::TRUNCATE,
            )
            .await
            .map_err(|e| format!("save failed: {e}"))?;
        f.write_all(content.as_bytes())
            .await
            .map_err(|e| format!("save failed: {e}"))?;
        f.flush().await.map_err(|e| format!("save failed: {e}"))?;
        f.shutdown().await.map_err(|e| format!("save failed: {e}"))?;
        Ok::<(), String>(())
    })
    .await
    .map_err(|_| "save timed out after 30s".to_string())?
}

#[tauri::command]
pub async fn sftp_rename(
    state: State<'_, SftpState>,
    id: String,
    from: String,
    to: String,
) -> Result<(), String> {
    let c = conn(&state, &id).await?;
    c.sftp
        .rename(&from, &to)
        .await
        .map_err(|e| format!("rename failed: {e}"))
}

/// Change a file/directory's permission bits (chmod). `mode` is the octal
/// permission value (low 12 bits used: rwx for owner/group/other + special).
#[tauri::command]
pub async fn sftp_chmod(
    state: State<'_, SftpState>,
    id: String,
    path: String,
    mode: u32,
) -> Result<(), String> {
    let c = conn(&state, &id).await?;
    let mut attrs = russh_sftp::protocol::FileAttributes::empty();
    attrs.permissions = Some(mode & 0o7777);
    c.sftp
        .set_metadata(&path, attrs)
        .await
        .map_err(|e| format!("chmod failed: {e}"))
}

/// Set a remote file's modified (and access) time — folder sync stamps each
/// copy with its source's time so the next compare sees them as equal.
#[tauri::command]
pub async fn sftp_set_mtime(state: State<'_, SftpState>, id: String, path: String, mtime: u64) -> Result<(), String> {
    let c = conn(&state, &id).await?;
    let mut attrs = russh_sftp::protocol::FileAttributes::empty();
    let t = mtime.min(u32::MAX as u64) as u32;
    attrs.atime = Some(t);
    attrs.mtime = Some(t);
    c.sftp
        .set_metadata(&path, attrs)
        .await
        .map_err(|e| format!("set time failed: {e}"))
}

#[tauri::command]
pub async fn sftp_remove(
    state: State<'_, SftpState>,
    id: String,
    path: String,
    is_dir: bool,
) -> Result<(), String> {
    let c = conn(&state, &id).await?;
    // A link to a directory lists as a directory; delete the link itself,
    // never what it points to.
    let is_link = c
        .sftp
        .symlink_metadata(path.clone())
        .await
        .map(|m| m.file_type().is_symlink())
        .unwrap_or(false);
    if !is_dir || is_link {
        return c.sftp.remove_file(&path).await.map_err(|e| format!("remove failed: {e}"));
    }
    remove_tree(&c.sftp, &path).await.map(|_| ())
}

/// Delete a directory and everything under it. Symlinks are removed as links
/// (never followed), files first, then directories deepest-first. Returns
/// how many entries were removed.
async fn remove_tree(sftp: &russh_sftp::client::SftpSession, root: &str) -> Result<u64, String> {
    let root = root.trim_end_matches('/').to_string();
    if root.is_empty() || root == "/" {
        return Err("refusing to delete /".into());
    }
    let mut dirs = vec![root.clone()];
    let mut stack = vec![root];
    let mut removed = 0u64;
    while let Some(dir) = stack.pop() {
        let list = sftp
            .read_dir(&dir)
            .await
            .map_err(|e| format!("read {dir} failed: {e}"))?;
        for e in list {
            let name = e.file_name();
            if name == "." || name == ".." {
                continue;
            }
            let full = format!("{dir}/{name}");
            if e.file_type().is_dir() {
                dirs.push(full.clone());
                stack.push(full);
            } else {
                sftp.remove_file(&full)
                    .await
                    .map_err(|e| format!("remove {full} failed: {e}"))?;
                removed += 1;
            }
        }
    }
    // Parents were pushed before their children: delete in reverse.
    for d in dirs.iter().rev() {
        sftp.remove_dir(d)
            .await
            .map_err(|e| format!("remove {d} failed: {e}"))?;
        removed += 1;
    }
    Ok(removed)
}

// ---- copy / move on the server ---------------------------------------------------

/// Check a copy/move target: not the source itself, nor inside it.
pub(crate) fn check_target(from: &str, to: &str) -> Result<(String, String), String> {
    let from = from.trim_end_matches('/').to_string();
    let to = to.trim_end_matches('/').to_string();
    if from.is_empty() || to.is_empty() {
        return Err("can't copy or move /".into());
    }
    if from == to {
        return Err("the source and destination are the same".into());
    }
    if to.starts_with(&format!("{from}/")) {
        return Err("can't put a folder inside itself".into());
    }
    Ok((from, to))
}

/// Where a copy is built before it gets its real name: beside the destination,
/// under a name nothing else has. A cancelled or failed copy therefore never
/// leaves a half-written file under the real name.
pub(crate) fn temp_beside(to: &str) -> String {
    let dir = to.rsplit_once('/').map_or("", |(d, _)| d);
    format!("{dir}/.balaudeck-copy-{}", Uuid::new_v4().simple())
}

/// Copy `from` to `tmp` with the server's own `cp`, so nothing travels through
/// this device. `tmp` was made over SFTP: seeing that unique name proves the
/// shell and SFTP share a filesystem view (a chrooted SFTP doesn't).
/// Ok(None) = this server can't do it (no shell, no access, cp failed).
async fn copy_with_cp(
    c: &SftpConn,
    from: &str,
    tmp: &str,
    is_dir: bool,
    mut progress: impl FnMut(Option<u64>),
    cancelled: impl Fn() -> bool,
) -> Option<bool> {
    let q = crate::ssh::sh_quote;
    let (src, dst) = if is_dir { (format!("{from}/."), format!("{tmp}/")) } else { (from.to_string(), tmp.to_string()) };
    // Runs in the background so its pid is known, to stop it on cancel.
    let script = format!(
        "[ -e {} ] || exit 3\ncp {} -- {} {} </dev/null >/dev/null 2>&1 &\np=$!; echo pid=$p; wait $p; echo rc=$?",
        q(tmp),
        if is_dir { "-pPR" } else { "-pP" },
        q(&src),
        q(&dst)
    );
    let mut ch = c.ssh.handle.channel_open_session().await.ok()?;
    ch.exec(true, format!("sh -c {}", q(&script)).as_bytes()).await.ok()?;
    let mut out = String::new();
    let started = std::time::Instant::now();
    loop {
        match timeout(Duration::from_millis(500), ch.wait()).await {
            Ok(Some(russh::ChannelMsg::Data { data })) => out.push_str(&String::from_utf8_lossy(&data)),
            Ok(Some(russh::ChannelMsg::Close)) | Ok(None) => break,
            Ok(Some(_)) => {}
            Err(_) => {
                let pid = out.lines().find_map(|l| l.strip_prefix("pid=")).and_then(|p| p.trim().parse::<u32>().ok());
                match pid {
                    // An exec that never starts (a forced command, say) isn't a shell.
                    None if started.elapsed() > Duration::from_secs(10) || cancelled() => {
                        let _ = ch.close().await;
                        return if cancelled() { Some(false) } else { None };
                    }
                    None => {}
                    Some(pid) if cancelled() => {
                        let _ = crate::ssh::exec_capture_limit(&c.ssh.handle, &format!("kill {pid}"), 1024).await;
                        // Let it go before the temporary copy is removed.
                        let _ = timeout(Duration::from_secs(5), async { while ch.wait().await.is_some() {} }).await;
                        return Some(false);
                    }
                    Some(_) => progress(if is_dir { None } else { Some(remote_size(&c.sftp, tmp).await) }),
                }
            }
        }
    }
    out.lines().any(|l| l.trim() == "rc=0").then_some(true)
}

/// Copy one file by reading and writing it over SFTP. Nothing is stored here,
/// but the bytes do pass through this device. Ok(false) = cancelled.
async fn copy_streamed(
    sftp: &SftpSession,
    from: &str,
    to: &str,
    mut moved: impl FnMut(u64),
    cancelled: &impl Fn() -> bool,
) -> Result<bool, String> {
    let mut src = sftp.open(from).await.map_err(|e| format!("read {from} failed: {e}"))?;
    let mut dst = sftp.create(to).await.map_err(|e| format!("write {to} failed: {e}"))?;
    let mut buf = vec![0u8; CHUNK];
    let done = loop {
        if cancelled() {
            break false;
        }
        let n = src.read(&mut buf).await.map_err(|e| format!("read {from} failed: {e}"))?;
        if n == 0 {
            break true;
        }
        dst.write_all(&buf[..n]).await.map_err(|e| format!("write {to} failed: {e}"))?;
        moved(n as u64);
    };
    dst.shutdown().await.map_err(|e| format!("write {to} failed: {e}"))?;
    let _ = src.shutdown().await;
    Ok(done)
}

/// Create a symlink. OpenSSH (and the servers that follow it) takes the target
/// first, the reverse of the SFTP draft whose names russh-sftp uses.
async fn make_link(sftp: &SftpSession, target: String, link: &str) -> Result<(), russh_sftp::client::error::Error> {
    sftp.symlink(target, link).await
}

/// Give a copy its source's permissions and times (best effort).
async fn copy_attrs(sftp: &SftpSession, from: &russh_sftp::protocol::FileAttributes, to: &str) {
    let mut a = russh_sftp::protocol::FileAttributes::empty();
    a.permissions = from.permissions.map(|p| p & 0o7777);
    a.atime = from.atime.or(from.mtime);
    a.mtime = from.mtime;
    let _ = sftp.set_metadata(to, a).await;
}

/// Copy a folder's contents into the existing `tmp`, file by file.
async fn copy_tree_streamed(
    sftp: &SftpSession,
    from: &str,
    tmp: &str,
    p: &mut transfers::Progress<'_>,
    job: Option<&str>,
) -> Result<bool, String> {
    let cancelled = || job.is_some_and(transfers::is_cancelled);
    let mut files = Vec::new();
    let mut dirs = Vec::new();
    let mut links = Vec::new();
    let mut total = 0;
    let mut stack = vec![(from.to_string(), tmp.to_string())];
    while let Some((src, dst)) = stack.pop() {
        if cancelled() {
            return Ok(false);
        }
        for e in sftp.read_dir(&src).await.map_err(|e| format!("read {src} failed: {e}"))? {
            let name = e.file_name();
            if name == "." || name == ".." {
                continue;
            }
            let (s, d) = (join_remote(&src, &name), join_remote(&dst, &name));
            let kind = e.file_type();
            if kind.is_symlink() {
                links.push((s, d));
            } else if kind.is_dir() {
                sftp.create_dir(&d).await.map_err(|e| format!("mkdir {d} failed: {e}"))?;
                dirs.push((e.metadata().clone(), d.clone()));
                stack.push((s, d));
            } else if kind.is_file() {
                total += e.metadata().size.unwrap_or(0);
                files.push((s, d, e.metadata().clone()));
            } else {
                return Err(format!("{s} is a device, socket or pipe and can't be copied"));
            }
        }
    }
    p.total = Some(total);
    for (s, d, meta) in &files {
        if !copy_streamed(sftp, s, d, |n| p.add(n), &cancelled).await? {
            return Ok(false);
        }
        copy_attrs(sftp, meta, d).await;
    }
    for (s, d) in &links {
        let target = sftp.read_link(s).await.map_err(|e| format!("read link {s} failed: {e}"))?;
        make_link(sftp, target, d).await.map_err(|e| format!("link {d} failed: {e}"))?;
    }
    // Deepest first, after their contents: writing into a folder changes its time.
    for (meta, d) in dirs.iter().rev() {
        copy_attrs(sftp, meta, d).await;
    }
    Ok(true)
}

/// Copy a file or folder to a new path on the same server. Never overwrites.
async fn copy_on_server(
    c: &SftpConn,
    from: &str,
    to: &str,
    p: &mut transfers::Progress<'_>,
    job: Option<&str>,
    use_cp: bool,
) -> Result<bool, String> {
    let (from, to) = check_target(from, to)?;
    let sftp = &c.sftp;
    if sftp.symlink_metadata(to.clone()).await.is_ok() {
        return Err(format!("{to} already exists"));
    }
    let own = sftp.symlink_metadata(from.clone()).await.map_err(|e| format!("read {from} failed: {e}"))?;
    if own.file_type().is_symlink() {
        // Copy the link, not what it points to.
        let target = sftp.read_link(&from).await.map_err(|e| format!("read link {from} failed: {e}"))?;
        return make_link(sftp, target, &to).await.map(|_| true).map_err(|e| format!("link {to} failed: {e}"));
    }
    let is_dir = own.is_dir();
    if !is_dir && !own.file_type().is_file() {
        return Err(format!("{from} is a device, socket or pipe and can't be copied"));
    }
    p.total = if is_dir { None } else { own.size };
    let tmp = temp_beside(&to);
    let cancelled = || job.is_some_and(transfers::is_cancelled);
    let discard = || async {
        let _ = if is_dir { remove_tree(sftp, &tmp).await.map(|_| ()) } else { sftp.remove_file(&tmp).await.map_err(|e| e.to_string()) };
    };
    let work = async {
        let make = || async {
            if is_dir {
                sftp.create_dir(&tmp).await.map_err(|e| format!("write to {to} failed: {e}"))
            } else {
                let mut f = sftp.create(&tmp).await.map_err(|e| format!("write to {to} failed: {e}"))?;
                f.shutdown().await.map_err(|e| format!("write to {to} failed: {e}"))
            }
        };
        make().await?;
        if use_cp {
            let done = copy_with_cp(c, &from, &tmp, is_dir, |n| if let Some(n) = n { p.set(n) }, cancelled).await;
            // Same size is what tells a finished file copy from a broken one.
            let whole = is_dir || done != Some(true) || remote_size(sftp, &tmp).await == own.size.unwrap_or(0);
            match done {
                Some(done) if whole => {
                    if let (true, false, Some(n)) = (done, is_dir, own.size) {
                        p.set(n);
                    }
                    return Ok(done);
                }
                _ => {
                    p.set(0);
                    discard().await;
                    make().await?;
                }
            }
        }
        let done = if is_dir {
            copy_tree_streamed(sftp, &from, &tmp, p, job).await?
        } else {
            copy_streamed(sftp, &from, &tmp, |n| p.add(n), &cancelled).await?
        };
        if done {
            copy_attrs(sftp, &own, &tmp).await;
        }
        Ok::<bool, String>(done)
    }
    .await;
    match work {
        Ok(true) => {
            if sftp.symlink_metadata(to.clone()).await.is_ok() {
                discard().await;
                return Err(format!("{to} already exists"));
            }
            if let Err(e) = sftp.rename(&tmp, &to).await {
                discard().await;
                return Err(format!("write to {to} failed: {e}"));
            }
            Ok(true)
        }
        other => {
            discard().await;
            other
        }
    }
}

async fn move_on_server(
    c: &SftpConn,
    from: &str,
    to: &str,
    p: &mut transfers::Progress<'_>,
    job: Option<&str>,
) -> Result<bool, String> {
    use russh_sftp::{client::error::Error, protocol::StatusCode};
    let (from, to) = check_target(from, to)?;
    if c.sftp.symlink_metadata(to.clone()).await.is_ok() {
        return Err(format!("{to} already exists"));
    }
    match c.sftp.rename(&from, &to).await {
        Ok(()) => return Ok(true),
        // A plain "failure" is how servers report a move to another filesystem;
        // anything else (no permission, missing) would fail as a copy too.
        Err(Error::Status(s)) if s.status_code == StatusCode::Failure => {}
        Err(e) => return Err(format!("move failed: {e}")),
    }
    if !copy_on_server(c, &from, &to, p, job, true).await? {
        return Ok(false);
    }
    let own = c.sftp.symlink_metadata(from.clone()).await.map_err(|e| e.to_string())?;
    let removed = if own.is_dir() {
        remove_tree(&c.sftp, &from).await.map(|_| ())
    } else {
        c.sftp.remove_file(&from).await.map_err(|e| e.to_string())
    };
    removed.map(|_| true).map_err(|e| format!("copied to {to}, but the original couldn't be fully removed: {e}"))
}

/// Copy a file or folder on the server itself: with its own `cp` when the
/// account has a shell, else read and written back over SFTP.
#[tauri::command]
pub async fn sftp_copy(
    app: AppHandle,
    state: State<'_, SftpState>,
    id: String,
    from: String,
    to: String,
    job_id: Option<String>,
) -> Result<(), String> {
    let c = conn(&state, &id).await?;
    let name = to.rsplit('/').next().unwrap_or(&to).to_string();
    let mut p = transfers::Progress::new(&app, job_id.as_deref(), &name);
    p.start();
    let res = copy_on_server(&c, &from, &to, &mut p, job_id.as_deref(), true).await;
    p.finish(res)
}

/// Move a file or folder on the server: a rename, or copy + delete when the
/// destination is on another filesystem.
#[tauri::command]
pub async fn sftp_move(
    app: AppHandle,
    state: State<'_, SftpState>,
    id: String,
    from: String,
    to: String,
    job_id: Option<String>,
) -> Result<(), String> {
    let c = conn(&state, &id).await?;
    let name = to.rsplit('/').next().unwrap_or(&to).to_string();
    let mut p = transfers::Progress::new(&app, job_id.as_deref(), &name);
    p.start();
    let res = move_on_server(&c, &from, &to, &mut p, job_id.as_deref()).await;
    p.finish(res)
}

#[tauri::command]
pub async fn sftp_close(state: State<'_, SftpState>, id: String) -> Result<(), String> {
    state.conns.lock().await.remove(&id);
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::s3::PREVIEW_CAP;

    #[test]
    fn plan_resume_covers_skip_resume_and_fresh() {
        assert_eq!(plan_resume(100, 100), ResumePlan::Skip); // complete
        assert_eq!(plan_resume(40, 100), ResumePlan::Resume(40)); // partial → continue
        assert_eq!(plan_resume(0, 100), ResumePlan::Fresh); // nothing yet
        assert_eq!(plan_resume(120, 100), ResumePlan::Fresh); // dest longer → redo
        assert_eq!(plan_resume(0, 0), ResumePlan::Fresh); // empty file → create empty
    }

    #[test]
    fn content_type_inferred_from_extension() {
        // SFTP has no server content type; these drive the pdf/image/text routing.
        assert_eq!(guess_content_type("/home/demo/note.txt"), "text/plain");
        assert_eq!(guess_content_type("/home/demo/data.json"), "application/json");
        assert_eq!(guess_content_type("/x/pixel.png"), "image/png");
        assert_eq!(guess_content_type("/x/doc.pdf"), "application/pdf");
        // Unknown/extensionless → octet-stream, so it falls to the byte sniff.
        assert_eq!(guess_content_type("/x/blob.bin"), "application/octet-stream");
        assert_eq!(guess_content_type("/x/README"), "application/octet-stream");
    }

    #[test]
    fn utf8_text_classifies_as_text() {
        let body = "hello café ☕ 日本語\n{\"n\":42}".as_bytes();
        let p = build_preview(
            "text/plain".into(),
            body.len() as i64,
            PreviewKind::Generic,
            body,
        );
        assert_eq!(p.kind, "text");
        assert!(!p.truncated);
        assert!(p.content.contains("日本語"));
    }

    #[test]
    fn json_content_type_is_texty_even_without_sniff() {
        // application/json isn't text/*, but the texty allowlist must catch it.
        let body = br#"{"ok":true}"#;
        let p = build_preview("application/json".into(), body.len() as i64, PreviewKind::Generic, body);
        assert_eq!(p.kind, "text");
    }

    #[test]
    fn bytes_with_nul_classify_as_binary() {
        let body = &[0x89, 0x00, 0x01, 0xFF, 0x42];
        let p = build_preview(
            "application/octet-stream".into(),
            body.len() as i64,
            PreviewKind::Generic,
            body,
        );
        assert_eq!(p.kind, "binary");
        assert!(p.content.is_empty());
    }

    #[test]
    fn invalid_utf8_without_nul_is_binary() {
        // No NUL byte, but not valid UTF-8 → binary (not misread as text).
        let body = &[0xFF, 0xFE, 0xFD, 0xFC];
        let p = build_preview(
            "application/octet-stream".into(),
            body.len() as i64,
            PreviewKind::Generic,
            body,
        );
        assert_eq!(p.kind, "binary");
    }

    #[test]
    fn text_truncated_flag_set_past_cap() {
        // size beyond the cap marks the preview truncated even though the read
        // buffer is small in this unit test.
        let body = b"partial text content";
        let p = build_preview(
            "text/plain".into(),
            PREVIEW_CAP + 1,
            PreviewKind::Generic,
            body,
        );
        assert_eq!(p.kind, "text");
        assert!(p.truncated);
    }

    #[test]
    fn split_multibyte_at_cap_stays_text() {
        // A capped read can slice a multibyte char; the straddle-trim must keep
        // it classified as text rather than binary. Uses a NON-texty content
        // type so the byte sniff (not the `texty` allowlist) decides — otherwise
        // `texty` short-circuits and the trim arm is never exercised.
        let mut body = b"data ".to_vec();
        body.extend_from_slice(&"☕".as_bytes()[..2]); // first 2 of 3 bytes
        let p = build_preview(
            "application/octet-stream".into(),
            PREVIEW_CAP + 100,
            PreviewKind::Generic,
            &body,
        );
        assert_eq!(p.kind, "text");
        assert!(p.truncated);
    }

    #[test]
    fn non_texty_valid_utf8_classifies_as_text() {
        // An extensionless/octet-stream file that is valid UTF-8 text with no NUL
        // (e.g. a README) must classify as text via the sniff, not the allowlist.
        let body = "plain readme text, no extension, valid utf-8 café".as_bytes();
        let p = build_preview(
            "application/octet-stream".into(),
            body.len() as i64,
            PreviewKind::Generic,
            body,
        );
        assert_eq!(p.kind, "text");
        assert!(!p.truncated);
    }

    #[test]
    fn split_multibyte_below_cap_is_binary() {
        // The straddle-trim only applies past the cap. An incomplete multibyte
        // sequence in a small (sub-cap) file is genuinely malformed → binary.
        let mut body = b"data ".to_vec();
        body.extend_from_slice(&"☕".as_bytes()[..2]);
        let p = build_preview(
            "application/octet-stream".into(),
            body.len() as i64,
            PreviewKind::Generic,
            &body,
        );
        assert_eq!(p.kind, "binary");
    }

    #[test]
    fn too_large_media_reports_download_hint() {
        let p = build_preview("image/png".into(), PREVIEW_CAP * 4, PreviewKind::TooLarge, &[]);
        assert_eq!(p.kind, "too-large");
        assert!(p.content.is_empty());
    }

    #[test]
    fn pdf_and_image_go_through_the_blob_store() {
        let body = &[0x25, 0x50, 0x44, 0x46]; // "%PDF"
        let pdf = build_preview("application/octet-stream".into(), 4, PreviewKind::Pdf, body);
        assert_eq!(pdf.kind, "pdf");
        assert_eq!(pdf.content_type, "application/pdf");
        assert!(pdf.content.starts_with("blob:"));
        assert_eq!(crate::blobs::take(&pdf.content).as_deref(), Some(&body[..]));

        let img = build_preview("image/png".into(), 4, PreviewKind::Image, body);
        assert_eq!(img.kind, "image");
        assert_eq!(img.content_type, "image/png");
        assert!(!img.content.is_empty());
    }
}

#[cfg(test)]
mod tree_tests {
    use super::*;

    #[test]
    fn created_times_parse_gnu_and_bsd_output() {
        let out = "1700000000 ./a.txt\n0 ./no-birth\n1700000001 ./with space\n? ./busybox\ngarbage\n";
        let m = parse_created(out);
        assert_eq!(m.get("a.txt"), Some(&1_700_000_000));
        assert_eq!(m.get("with space"), Some(&1_700_000_001));
        assert_eq!(m.len(), 2, "zero/unknown/garbage lines are dropped: {m:?}");
    }

    /// Live: BD_SFTP_TEST=host:port:user:password, with a home holding
    /// inc/root.log (root, 600) and inc/locked/ (root, 700) — a folder
    /// download must skip those (not fail) and still read inc/a.txt.
    #[tokio::test]
    #[ignore]
    async fn skip_reason_live() {
        let spec = std::env::var("BD_SFTP_TEST").unwrap();
        let p: Vec<&str> = spec.splitn(4, ':').collect();
        struct H;
        impl russh::client::Handler for H {
            type Error = russh::Error;
            async fn check_server_key(&mut self, _k: &russh::keys::PublicKeyOrCertificate) -> Result<bool, Self::Error> {
                Ok(true)
            }
        }
        let mut h = russh::client::connect(std::sync::Arc::new(Default::default()), (p[0], p[1].parse::<u16>().unwrap()), H)
            .await
            .unwrap();
        assert!(h.authenticate_password(p[2], p[3]).await.unwrap().success());
        let ch = h.channel_open_session().await.unwrap();
        ch.request_subsystem(true, "sftp").await.unwrap();
        let sftp = SftpSession::new(ch.into_stream()).await.unwrap();
        let home = sftp.canonicalize(".").await.unwrap();
        let e = sftp.open(format!("{home}/inc/root.log")).await.err().unwrap();
        assert_eq!(skip_reason(&e).as_deref(), Some("Permission denied"));
        let e = sftp.read_dir(format!("{home}/inc/locked")).await.err().unwrap();
        assert_eq!(skip_reason(&e).as_deref(), Some("Permission denied"));
        let e = sftp.open(format!("{home}/inc/gone.txt")).await.err().unwrap();
        assert_eq!(skip_reason(&e).as_deref(), Some("No such file"));
        assert!(sftp.open(format!("{home}/inc/a.txt")).await.is_ok());
        // A non-status error (here: a timeout) must NOT be skipped.
        assert_eq!(skip_reason(&russh_sftp::client::error::Error::Timeout), None);
    }

    /// Live: BD_SFTP_TEST=host:port:user:password (throwaway sshd).
    #[tokio::test]
    #[ignore]
    async fn remove_tree_live() {
        let spec = std::env::var("BD_SFTP_TEST").unwrap();
        let p: Vec<&str> = spec.splitn(4, ':').collect();
        struct H;
        impl russh::client::Handler for H {
            type Error = russh::Error;
            async fn check_server_key(&mut self, _k: &russh::keys::PublicKeyOrCertificate) -> Result<bool, Self::Error> {
                Ok(true)
            }
        }
        let mut h = russh::client::connect(std::sync::Arc::new(Default::default()), (p[0], p[1].parse::<u16>().unwrap()), H)
            .await
            .unwrap();
        assert!(h.authenticate_password(p[2], p[3]).await.unwrap().success());
        let ch = h.channel_open_session().await.unwrap();
        ch.request_subsystem(true, "sftp").await.unwrap();
        let sftp = SftpSession::new(ch.into_stream()).await.unwrap();
        let home = sftp.canonicalize(".").await.unwrap();
        let root = format!("{home}/bdtree");
        let keep = format!("{home}/bdkeep");
        for d in [&root, &format!("{root}/a"), &format!("{root}/a/b"), &keep] {
            let _ = sftp.create_dir(d.clone()).await;
        }
        for f in [format!("{root}/x.txt"), format!("{root}/a/y.txt"), format!("{root}/a/b/z.txt"), format!("{keep}/safe.txt")] {
            sftp.create(f).await.unwrap();
        }
        // OpenSSH swaps SSH_FXP_SYMLINK arguments (target first).
        sftp.symlink(keep.clone(), format!("{root}/a/link")).await.unwrap();
        let n = remove_tree(&sftp, &root).await.unwrap();
        assert_eq!(n, 7, "3 files + 1 link + 3 dirs");
        assert!(sftp.metadata(root.clone()).await.is_err());
        assert!(sftp.metadata(format!("{keep}/safe.txt")).await.is_ok(), "link target untouched");
        assert!(remove_tree(&sftp, "/").await.is_err());
        remove_tree(&sftp, &keep).await.unwrap();
    }

    /// Live: BD_SFTP_TEST=host:port:user:password (throwaway sshd). With
    /// BD_SFTP_JAIL=1 the account has no shell, so every copy is streamed.
    #[tokio::test]
    #[ignore]
    async fn copy_and_move_live() {
        let spec = std::env::var("BD_SFTP_TEST").unwrap();
        let jailed = std::env::var("BD_SFTP_JAIL").is_ok();
        let v: Vec<&str> = spec.splitn(4, ':').collect();
        let c = crate::ssh::test_conn(v[0], v[1].parse().unwrap(), v[2], v[3]).await;
        let ch = c.handle.channel_open_session().await.unwrap();
        ch.request_subsystem(true, "sftp").await.unwrap();
        let sftp = SftpSession::new(ch.into_stream()).await.unwrap();
        let c = SftpConn { ssh: c, sftp };
        let home = c.sftp.canonicalize(".").await.unwrap();
        let root = format!("{home}/bd copy's test");
        let _ = remove_tree(&c.sftp, &root).await;
        for d in ["", "/src", "/src/sub", "/dst"] {
            c.sftp.create_dir(format!("{root}{d}")).await.unwrap();
        }
        let big: Vec<u8> = (0..3_000_001u32).map(|i| (i % 251) as u8).collect();
        for (p, data) in [("/src/$a \"b.txt", &b"hello"[..]), ("/src/sub/big.bin", &big), ("/src/empty", b"")] {
            let mut f = c.sftp.create(format!("{root}{p}")).await.unwrap();
            f.write_all(data).await.unwrap();
            f.shutdown().await.unwrap();
        }
        let mut a = russh_sftp::protocol::FileAttributes::empty();
        a.permissions = Some(0o640);
        a.atime = Some(1_600_000_000);
        a.mtime = Some(1_600_000_000);
        c.sftp.set_metadata(format!("{root}/src/sub/big.bin"), a).await.unwrap();
        make_link(&c.sftp, "sub/big.bin".into(), &format!("{root}/src/link")).await.unwrap();

        let copy = |from: String, to: String, cp: bool, job: Option<&'static str>| {
            let c = &c;
            async move {
                let mut p = transfers::Progress::detached("t");
                let r = copy_on_server(c, &from, &to, &mut p, job, cp).await;
                (r, p.done)
            }
        };
        for cp in [true, false] {
            let to = format!("{root}/dst/tree {cp}");
            let (r, _) = copy(format!("{root}/src"), to.clone(), cp, None).await;
            assert_eq!(r, Ok(true));
            assert_eq!(c.sftp.read(format!("{to}/sub/big.bin")).await.unwrap(), big);
            assert_eq!(c.sftp.read(format!("{to}/$a \"b.txt")).await.unwrap(), b"hello");
            assert_eq!(c.sftp.read_link(format!("{to}/link")).await.unwrap(), "sub/big.bin");
            let m = c.sftp.metadata(format!("{to}/sub/big.bin")).await.unwrap();
            assert_eq!((m.permissions.unwrap() & 0o777, m.mtime), (0o640, Some(1_600_000_000)));
            // One file.
            let one = format!("{root}/dst/one {cp}.bin");
            let (r, done) = copy(format!("{root}/src/sub/big.bin"), one.clone(), cp, None).await;
            assert_eq!((r, done), (Ok(true), big.len() as u64));
            assert_eq!(c.sftp.read(one.clone()).await.unwrap(), big);
            // Never overwrites, never into itself.
            let (r, _) = copy(format!("{root}/src/empty"), one.clone(), cp, None).await;
            assert!(r.unwrap_err().contains("already exists"));
            assert_eq!(c.sftp.read(one).await.unwrap(), big);
            let (r, _) = copy(format!("{root}/src"), format!("{root}/src/sub/x"), cp, None).await;
            assert!(r.is_err());
        }
        // The shell path really is what ran (or, jailed, really isn't available).
        let tmp = temp_beside(&format!("{root}/dst/x"));
        c.sftp.create(tmp.clone()).await.unwrap();
        let ran = copy_with_cp(&c, &format!("{root}/src/sub/big.bin"), &tmp, false, |_| {}, || false).await;
        assert_eq!(ran, if jailed { None } else { Some(true) });
        c.sftp.remove_file(tmp).await.unwrap();

        // Cancelled: no trace left, neither the copy nor its temporary.
        for cp in [true, false] {
            let job = if cp { "bd-cancel-cp" } else { "bd-cancel-stream" };
            transfers::register(job);
            transfers::cancel(job);
            let (r, _) = copy(format!("{root}/src/sub/big.bin"), format!("{root}/dst/never"), cp, Some(job)).await;
            // cp can be done before the first look at the cancel flag.
            assert!(r == Ok(false) || cp && r == Ok(true), "{r:?}");
            if r == Ok(true) {
                c.sftp.remove_file(format!("{root}/dst/never")).await.unwrap();
            }
            transfers::clear(job);
        }
        if !jailed {
            // An endless source: cp has to be killed, not waited for.
            let tmp = temp_beside(&format!("{root}/dst/x"));
            c.sftp.create(tmp.clone()).await.unwrap();
            let t = std::time::Instant::now();
            let mut seen = 0;
            let r = copy_with_cp(&c, "/dev/zero", &tmp, false, |n| seen = n.unwrap_or(0), || t.elapsed().as_millis() > 1500).await;
            assert_eq!(r, Some(false));
            assert!(seen > 0, "size is reported while cp runs");
            let running = crate::ssh::exec_capture_limit(&c.ssh.handle, "ps -eo args | grep '^cp ' | wc -l", 64).await.unwrap();
            assert_eq!(running.trim(), "0");
            c.sftp.remove_file(tmp).await.unwrap();
        }
        let left: Vec<String> = c.sftp.read_dir(format!("{root}/dst")).await.unwrap().map(|e| e.file_name()).collect();
        assert!(!left.iter().any(|n| n.starts_with(".balaudeck") || n == "never"), "{left:?}");

        // Move: refuses an existing name, then renames.
        let mut p = transfers::Progress::detached("t");
        let one = format!("{root}/dst/one true.bin");
        let e = move_on_server(&c, &format!("{root}/src/empty"), &one, &mut p, None).await.unwrap_err();
        assert!(e.contains("already exists"));
        assert_eq!(move_on_server(&c, &format!("{root}/src"), &format!("{root}/dst/moved"), &mut p, None).await, Ok(true));
        assert!(c.sftp.symlink_metadata(format!("{root}/src")).await.is_err());
        assert_eq!(c.sftp.read(format!("{root}/dst/moved/sub/big.bin")).await.unwrap(), big);
        // Another filesystem: copied, then the original goes.
        if !jailed {
            let shm = format!("/dev/shm/bd-{}", Uuid::new_v4());
            assert_eq!(move_on_server(&c, &format!("{root}/dst/moved"), &shm, &mut p, None).await, Ok(true));
            assert!(c.sftp.symlink_metadata(format!("{root}/dst/moved")).await.is_err());
            assert_eq!(c.sftp.read(format!("{shm}/sub/big.bin")).await.unwrap(), big);
            remove_tree(&c.sftp, &shm).await.unwrap();
        }
        remove_tree(&c.sftp, &root).await.unwrap();
    }

    #[test]
    fn copy_targets_are_checked() {
        assert!(check_target("/a/b", "/a/b/").is_err());
        assert!(check_target("/a", "/a/b/c").is_err());
        assert!(check_target("/", "/x").is_err());
        assert_eq!(check_target("/a", "/ab").unwrap(), ("/a".into(), "/ab".into()));
        assert!(temp_beside("/x").starts_with("/.balaudeck-copy-"));
        assert!(temp_beside("/a/b c").starts_with("/a/.balaudeck-copy-"));
    }
}
