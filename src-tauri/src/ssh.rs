//! SSH client: connect (password / public-key) + interactive shell (PTY)
//! streamed to the frontend, with TOFU host-key verification.

use std::collections::HashMap;
use std::fs;
use std::path::PathBuf;
use std::sync::{Arc, Mutex as StdMutex};

use russh::client;
use russh::keys::{ssh_key, PrivateKeyWithHashAlg};
use russh::ChannelMsg;
use serde::Deserialize;
use tauri::{AppHandle, Emitter, Manager, State};
use tokio::sync::{mpsc, Mutex};
use uuid::Uuid;

use crate::profiles;

/// Outgoing commands sent to a live shell session's driver task.
enum SshCmd {
    Data(Vec<u8>),
    Resize { cols: u32, rows: u32 },
    /// Run a one-shot command on a NEW channel of the same connection and
    /// reply with its stdout (used by path autosuggestions to `ls` the cwd).
    Exec {
        cmd: String,
        reply: tokio::sync::oneshot::Sender<Result<String, String>>,
    },
    Close,
}

/// Live SSH shell sessions, keyed by an opaque id handed to the frontend.
#[derive(Default)]
pub struct SshState {
    sessions: Mutex<HashMap<String, mpsc::UnboundedSender<SshCmd>>>,
}

/// Captures the server's host-key fingerprint during the handshake so we can
/// run TOFU verification *before* sending any credentials.
pub(crate) struct ClientHandler {
    captured_fingerprint: Arc<StdMutex<Option<String>>>,
    /// Set only for remote-forward (`-R`) tunnels: the server opens
    /// `forwarded-tcpip` channels here, which we relay to a local target.
    /// `None` for every other connection (the channel is then dropped).
    forwarded_tx: Option<mpsc::UnboundedSender<russh::Channel<russh::client::Msg>>>,
    /// What answers the server's agent-forwarding channels (`ssh -A`). Set
    /// after authentication; the server only opens such channels when a shell
    /// asked for forwarding, so this is inert otherwise.
    agent_src: Arc<StdMutex<AgentSrc>>,
}

/// The agent a forwarded `auth-agent@openssh.com` channel is served from.
#[derive(Default, Clone)]
pub(crate) enum AgentSrc {
    #[default]
    None,
    /// Relay to the local ssh-agent (SSH_AUTH_SOCK / 1Password / Secretive /
    /// the Windows OpenSSH agent).
    Local,
    /// Serve the key this session logged in with from an in-process agent —
    /// works on iOS / Android and in the sandboxed store builds, where no
    /// local agent exists.
    Key(Arc<russh::keys::PrivateKey>),
}

impl client::Handler for ClientHandler {
    type Error = russh::Error;

    async fn check_server_key(
        &mut self,
        server_public_key: &russh::keys::PublicKeyOrCertificate,
    ) -> Result<bool, Self::Error> {
        // Pin the host key itself; for a host certificate that's the key it certifies.
        let fp = match server_public_key {
            russh::keys::PublicKeyOrCertificate::PublicKey { key, .. } => {
                key.fingerprint(ssh_key::HashAlg::Sha256)
            }
            russh::keys::PublicKeyOrCertificate::Certificate(cert) => {
                cert.public_key().fingerprint(ssh_key::HashAlg::Sha256)
            }
        }
        .to_string();
        *self.captured_fingerprint.lock().unwrap() = Some(fp);
        Ok(true)
    }

    async fn server_channel_open_forwarded_tcpip(
        &mut self,
        channel: russh::Channel<russh::client::Msg>,
        _connected_address: &str,
        _connected_port: u32,
        _originator_address: &str,
        _originator_port: u32,
        reply: russh::client::ChannelOpenHandle,
        _session: &mut russh::client::Session,
    ) -> Result<(), Self::Error> {
        // Only remote-forward tunnels relay these; anything else is declined
        // (dropping `reply` rejects the channel).
        if let Some(tx) = &self.forwarded_tx {
            reply.accept().await;
            let _ = tx.send(channel);
        }
        Ok(())
    }

    async fn server_channel_open_agent_forward(
        &mut self,
        channel: russh::Channel<russh::client::Msg>,
        reply: russh::client::ChannelOpenHandle,
        _session: &mut russh::client::Session,
    ) -> Result<(), Self::Error> {
        let src = self.agent_src.lock().unwrap().clone();
        match src {
            // Dropping `reply` rejects the channel.
            AgentSrc::None => {}
            AgentSrc::Local => {
                reply.accept().await;
                tokio::spawn(async move {
                    if let Ok(mut local) = open_local_agent().await {
                        let mut ch = channel.into_stream();
                        let _ = tokio::io::copy_bidirectional(&mut ch, &mut local).await;
                    }
                });
            }
            AgentSrc::Key(key) => {
                reply.accept().await;
                tokio::spawn(serve_key_agent(channel, key));
            }
        }
        Ok(())
    }
}

/// A raw byte stream to the local ssh-agent, for relaying forwarded channels.
async fn open_local_agent(
) -> Result<Box<dyn russh::keys::agent::client::AgentStream + Send + Unpin + 'static>, String> {
    #[cfg(unix)]
    {
        let sock = agent_socket().ok_or("no local ssh-agent")?;
        let s = tokio::net::UnixStream::connect(&sock)
            .await
            .map_err(|e| format!("ssh-agent at {}: {e}", sock.display()))?;
        Ok(Box::new(s))
    }
    #[cfg(windows)]
    {
        let s = tokio::net::windows::named_pipe::ClientOptions::new()
            .open(r"\\.\pipe\openssh-ssh-agent")
            .map_err(|e| format!("Windows OpenSSH agent: {e}"))?;
        Ok(Box::new(s))
    }
}

/// Answer one forwarded agent channel from an in-process agent that holds only
/// `key`. russh's agent server keeps its keys per `serve` call, so a private
/// connection loads the key first, then the channel is bridged in — its
/// requests can't arrive before the key is there.
async fn serve_key_agent(channel: russh::Channel<russh::client::Msg>, key: Arc<russh::keys::PrivateKey>) {
    let (load_a, load_b) = tokio::io::duplex(64 * 1024);
    let (chan_a, mut chan_b) = tokio::io::duplex(64 * 1024);
    let listener = futures_util::stream::iter(vec![Ok::<_, std::io::Error>(load_a), Ok(chan_a)]);
    tokio::spawn(russh::keys::agent::server::serve(listener, ()));
    let mut loader = russh::keys::agent::client::AgentClient::connect(load_b);
    if loader.add_identity(&key, &[]).await.is_err() {
        return;
    }
    drop(loader);
    let mut ch = channel.into_stream();
    let _ = tokio::io::copy_bidirectional(&mut ch, &mut chan_b).await;
}

/// A key field may carry an OpenSSH certificate (`…-cert-v01@openssh.com …`
/// line) alongside the private key — imported together in the UI and stored
/// in the same keychain slot. Split them: (private key text, certificate line).
pub(crate) fn split_key_cert(text: &str) -> (String, Option<String>) {
    let mut key = Vec::new();
    let mut cert = None;
    for line in text.lines() {
        let first = line.split_whitespace().next().unwrap_or("");
        if first.ends_with("-cert-v01@openssh.com") {
            cert = Some(line.trim().to_string());
        } else {
            key.push(line);
        }
    }
    let key = key.join("\n");
    (if key.trim().is_empty() { String::new() } else { key }, cert)
}

#[derive(Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum SshAuthKind {
    Password,
    Key,
    /// Keys held by a running ssh-agent (SSH_AUTH_SOCK, 1Password, Secretive…).
    Agent,
}

impl Default for SshAuthKind {
    fn default() -> Self {
        SshAuthKind::Password
    }
}

/// A jump host (ProxyJump): we connect to it first, then open a direct-tcpip
/// channel to the real target and run a second SSH session over that channel.
#[derive(Deserialize)]
pub struct JumpHost {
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
    /// Keychain lookup for the jump host's own secrets.
    #[serde(default)]
    pub profile_id: Option<String>,
    /// Run `ssh` on the jump to reach the target (the jump's own ssh + config do
    /// the routing) instead of a direct-tcpip forward — for bastions that block
    /// TCP forwarding or only reach the target via their ssh config.
    #[serde(default)]
    pub nested: bool,
}

/// A live SSH connection. When reached through a jump host, the jump
/// connection is owned here so its transport stays alive for our lifetime.
pub(crate) struct SshConn {
    pub handle: client::Handle<ClientHandler>,
    _jump: Option<Box<SshConn>>,
}

#[derive(Deserialize)]
pub struct SshConnectParams {
    pub host: String,
    pub port: u16,
    pub user: String,
    #[serde(default)]
    pub auth: SshAuthKind,
    /// Inline password (takes precedence over keychain).
    #[serde(default)]
    pub password: Option<String>,
    /// Inline private key (PEM/OpenSSH) for public-key auth.
    #[serde(default)]
    pub key: Option<String>,
    /// Inline passphrase protecting the private key.
    #[serde(default)]
    pub passphrase: Option<String>,
    /// When set, missing secrets are pulled from the keychain for this profile.
    #[serde(default)]
    pub profile_id: Option<String>,
    /// Optional jump host to reach this target through.
    #[serde(default)]
    pub jump: Option<JumpHost>,
    /// Run the shell inside `tmux new-session -A` for persistence across drops.
    #[serde(default)]
    pub tmux: bool,
    #[serde(default)]
    pub tmux_session: Option<String>,
    /// Enable tmux mouse mode on attach (`set -g mouse on`) so wheel scroll
    /// pages the tmux history instead of being swallowed.
    #[serde(default)]
    pub tmux_mouse: bool,
    /// Add `-v` to the nested-jump ssh command for verbose diagnostics.
    #[serde(default)]
    pub verbose: bool,
    /// Forward the agent to the server (`ssh -A`), so `git`/`ssh` there can use
    /// the key this session logged in with (or the local ssh-agent).
    #[serde(default)]
    pub agent_forward: bool,
    /// "Before connecting" steps typed in the manual form. When present they
    /// replace the saved profile's (blank SPA keys fall back to its keychain).
    #[serde(default)]
    pub pre_connect: Option<crate::preconnect::PreConnect>,
    #[serde(default)]
    pub spa_keys: Option<crate::preconnect::SpaKeys>,
    #[serde(default = "default_cols")]
    pub cols: u32,
    #[serde(default = "default_rows")]
    pub rows: u32,
}

fn default_cols() -> u32 {
    80
}
fn default_rows() -> u32 {
    24
}

/// Keep only shell-safe chars for a tmux session name (it is interpolated into
/// a shell command), capped in length; fall back to a default when empty.
fn tmux_session_name(requested: &Option<String>) -> String {
    let cleaned: String = requested
        .as_deref()
        .unwrap_or("")
        .chars()
        .filter(|c| c.is_ascii_alphanumeric() || *c == '_' || *c == '-')
        .take(64)
        .collect();
    if cleaned.is_empty() {
        "balaudeck".to_string()
    } else {
        cleaned
    }
}

/// Single-quote a value for safe interpolation into a shell command.
pub(crate) fn sh_quote(s: &str) -> String {
    format!("'{}'", s.replace('\'', "'\\''"))
}

/// Build the command to run on the jump host for a nested SSH: run the jump's
/// own `ssh` to the target (its ssh config / agent / further hops do the
/// routing). The target's host key is TOFU-accepted on the jump's known_hosts.
fn nested_ssh_command(params: &SshConnectParams) -> String {
    let target = format!("{}@{}", sh_quote(&params.user), sh_quote(&params.host));
    // -v prints connection/auth diagnostics (opt-in); -o ConnectTimeout avoids a
    // long hang on an unreachable target.
    let verbose = if params.verbose { "-v " } else { "" };
    let fwd = if params.agent_forward { "-A " } else { "" };
    let mut cmd = format!(
        "exec ssh {verbose}{fwd}-tt -o StrictHostKeyChecking=accept-new -o ConnectTimeout=15 -p {} {target}",
        params.port
    );
    if params.tmux {
        // The session name is sanitized to [A-Za-z0-9_-] so it needs no quoting,
        // and the whole remote command (single-quoted below) contains no single
        // quotes — so the interpolation is shell-safe.
        let name = tmux_session_name(&params.tmux_session);
        // `\;` reaches tmux as a command separator, so mouse mode is set on
        // every attach — idempotent. Set it EXPLICITLY both ways: `mouse on` is a
        // persistent, server-global setting, so `new-session -A` re-attaching a
        // session that had it on keeps it on. Sending nothing when unticked left
        // it stuck on (mouse-tracking escapes spamming the prompt on hover); an
        // explicit `set -g mouse off` makes the toggle actually turn it off.
        let mouse = if params.tmux_mouse { " \\; set -g mouse on" } else { " \\; set -g mouse off" };
        // Enable OSC 52 so tmux copy-mode / mouse selections reach the client's
        // system clipboard (handled in terminalClipboard.ts). Set on every attach.
        let clip = " \\; set -s set-clipboard on";
        // Same missing-tmux notice as the direct path (frontend watches for it).
        let remote = format!(
            "command -v tmux >/dev/null 2>&1 && exec tmux new-session -A -s {name}{clip}{mouse} || {{ echo \"[BalauDeck] tmux not found on this server - session will not persist\"; exec \"$SHELL\" -l; }}"
        );
        cmd += &format!(" {}", sh_quote(&remote));
    }
    cmd
}

fn known_hosts_path(app: &AppHandle) -> Result<PathBuf, String> {
    let dir = app
        .path()
        .app_data_dir()
        .map_err(|e| format!("no app data dir: {e}"))?;
    fs::create_dir_all(&dir).map_err(|e| format!("create data dir: {e}"))?;
    Ok(dir.join("known_hosts.json"))
}

fn load_known_hosts(path: &PathBuf) -> HashMap<String, String> {
    fs::read_to_string(path)
        .ok()
        .and_then(|s| serde_json::from_str(&s).ok())
        .unwrap_or_default()
}

/// Forget a pinned host key so the next connection re-accepts (TOFU) whatever
/// the server now presents. `host_key` is the exact `host:port` string from the
/// mismatch error. Backs the "Trust the new key & reconnect" recovery action —
/// the deliberate, in-app equivalent of `ssh-keygen -R host`.
#[tauri::command]
pub fn ssh_forget_host(app: AppHandle, host_key: String) -> Result<(), String> {
    let path = known_hosts_path(&app)?;
    let mut known = load_known_hosts(&path);
    if known.remove(&host_key).is_some() {
        let raw = serde_json::to_string_pretty(&known).map_err(|e| format!("serialize: {e}"))?;
        fs::write(&path, raw).map_err(|e| format!("write known_hosts: {e}"))?;
    }
    Ok(())
}

/// The pinned host keys (`host:port` → SHA256 fingerprint), for a "Known hosts"
/// review UI. Entries are removed via [`ssh_forget_host`].
#[tauri::command]
pub fn ssh_known_hosts(app: AppHandle) -> Result<HashMap<String, String>, String> {
    Ok(load_known_hosts(&known_hosts_path(&app)?))
}

/// Pin a host key by hand (e.g. a fingerprint the server admin sent out of
/// band), so the first connection is verified instead of trust-on-first-use.
/// Replaces any existing pin for that `host:port`.
#[tauri::command]
pub fn ssh_trust_host(app: AppHandle, host_key: String, fingerprint: String) -> Result<(), String> {
    let host_key = host_key.trim().to_string();
    let mut fingerprint = fingerprint.trim().to_string();
    if host_key.is_empty() || !host_key.contains(':') {
        return Err("host must be host:port".into());
    }
    if !fingerprint.starts_with("SHA256:") {
        fingerprint = format!("SHA256:{fingerprint}");
    }
    let path = known_hosts_path(&app)?;
    let mut known = load_known_hosts(&path);
    known.insert(host_key, fingerprint);
    let raw = serde_json::to_string_pretty(&known).map_err(|e| format!("serialize: {e}"))?;
    fs::write(&path, raw).map_err(|e| format!("write known_hosts: {e}"))?;
    Ok(())
}

// ---- "Ask before trusting a new host" ----------------------------------
//
// Off (default): classic TOFU — an unseen host's key is pinned silently.
// On: the connect pauses, the UI is asked (event `ssh-hostkey-prompt`) to show
// the fingerprint, and the connection continues only if the user accepts.
// Works for every SSH-based connection (shell, SFTP, tunnels, DB-over-SSH)
// because they all pass through `connect_inner`.

static ASK_NEW_HOSTS: std::sync::atomic::AtomicBool = std::sync::atomic::AtomicBool::new(false);

type HostKeyWaiters = StdMutex<HashMap<String, tokio::sync::oneshot::Sender<bool>>>;
static HOSTKEY_WAITERS: once_cell::sync::Lazy<HostKeyWaiters> =
    once_cell::sync::Lazy::new(|| StdMutex::new(HashMap::new()));

#[tauri::command]
pub fn ssh_set_ask_new_hosts(on: bool) {
    ASK_NEW_HOSTS.store(on, std::sync::atomic::Ordering::Relaxed);
}

/// The UI's answer to an `ssh-hostkey-prompt`.
#[tauri::command]
pub fn ssh_hostkey_answer(req_id: String, accept: bool) {
    if let Some(tx) = HOSTKEY_WAITERS.lock().unwrap().remove(&req_id) {
        let _ = tx.send(accept);
    }
}

#[derive(serde::Serialize, Clone)]
struct HostKeyPrompt {
    req_id: String,
    host_key: String,
    fingerprint: String,
}

/// Ask the UI whether to trust an unseen host key. Declines after 2 minutes
/// without an answer (or if no window is listening).
async fn ask_trust(app: &AppHandle, host_key: &str, fingerprint: &str) -> bool {
    let req_id = Uuid::new_v4().to_string();
    let (tx, rx) = tokio::sync::oneshot::channel();
    HOSTKEY_WAITERS.lock().unwrap().insert(req_id.clone(), tx);
    let sent = app.emit(
        "ssh-hostkey-prompt",
        HostKeyPrompt {
            req_id: req_id.clone(),
            host_key: host_key.to_string(),
            fingerprint: fingerprint.to_string(),
        },
    );
    let answer = if sent.is_err() {
        false
    } else {
        matches!(
            tokio::time::timeout(std::time::Duration::from_secs(120), rx).await,
            Ok(Ok(true))
        )
    };
    HOSTKEY_WAITERS.lock().unwrap().remove(&req_id);
    answer
}

// ---- keyboard-interactive (2FA / OTP) prompts -------------------------------

type AuthWaiters = StdMutex<HashMap<String, tokio::sync::oneshot::Sender<Option<Vec<String>>>>>;
static AUTH_WAITERS: once_cell::sync::Lazy<AuthWaiters> =
    once_cell::sync::Lazy::new(|| StdMutex::new(HashMap::new()));

#[derive(serde::Serialize, Clone)]
struct AuthPromptItem {
    prompt: String,
    echo: bool,
}

#[derive(serde::Serialize, Clone)]
struct AuthPrompt {
    req_id: String,
    host: String,
    user: String,
    name: String,
    instructions: String,
    prompts: Vec<AuthPromptItem>,
}

/// The UI's answers to an `ssh-auth-prompt` (None = cancelled).
#[tauri::command]
pub fn ssh_auth_answer(req_id: String, answers: Option<Vec<String>>) {
    if let Some(tx) = AUTH_WAITERS.lock().unwrap().remove(&req_id) {
        let _ = tx.send(answers);
    }
}

async fn ask_auth(
    app: &AppHandle,
    host: &str,
    user: &str,
    name: &str,
    instructions: &str,
    prompts: &[russh::client::Prompt],
) -> Option<Vec<String>> {
    let req_id = Uuid::new_v4().to_string();
    let (tx, rx) = tokio::sync::oneshot::channel();
    AUTH_WAITERS.lock().unwrap().insert(req_id.clone(), tx);
    let sent = app.emit(
        "ssh-auth-prompt",
        AuthPrompt {
            req_id: req_id.clone(),
            host: host.to_string(),
            user: user.to_string(),
            name: name.to_string(),
            instructions: instructions.to_string(),
            prompts: prompts
                .iter()
                .map(|p| AuthPromptItem { prompt: p.prompt.clone(), echo: p.echo })
                .collect(),
        },
    );
    // Stay under OpenSSH's default LoginGraceTime (120s).
    let out = if sent.is_err() {
        None
    } else {
        tokio::time::timeout(std::time::Duration::from_secs(110), rx)
            .await
            .ok()
            .and_then(|r| r.ok())
            .flatten()
    };
    AUTH_WAITERS.lock().unwrap().remove(&req_id);
    out
}

fn is_password_prompt(p: &russh::client::Prompt) -> bool {
    !p.echo && p.prompt.to_lowercase().contains("password")
}

/// Run the keyboard-interactive exchange. A lone password prompt is answered
/// with the saved password once (so a 2FA server only asks for the code);
/// every other prompt — OTP, verification code, a re-asked password — is
/// shown to the user. Empty info requests are acknowledged silently.
async fn keyboard_interactive(
    app: &AppHandle,
    handle: &mut client::Handle<ClientHandler>,
    host: &str,
    user: &str,
    password: Option<&str>,
    after_partial: bool,
) -> Result<(), String> {
    use russh::client::KeyboardInteractiveAuthResponse as R;
    let mut saved_pw = password.map(|s| s.to_string());
    let mut resp = handle
        .authenticate_keyboard_interactive_start(user, None::<String>)
        .await
        .map_err(|e| format!("auth error: {e}"))?;
    for _round in 0..12 {
        match resp {
            R::Success => return Ok(()),
            R::Failure { .. } => {
                return Err(if after_partial {
                    "authentication failed (second factor rejected)".into()
                } else {
                    "authentication failed".into()
                })
            }
            R::InfoRequest { name, instructions, prompts } => {
                let answers = if prompts.is_empty() {
                    Vec::new()
                } else if prompts.len() == 1 && is_password_prompt(&prompts[0]) && saved_pw.is_some() {
                    vec![saved_pw.take().unwrap()]
                } else {
                    ask_auth(app, host, user, &name, &instructions, &prompts)
                        .await
                        .ok_or("authentication cancelled")?
                };
                resp = handle
                    .authenticate_keyboard_interactive_respond(answers)
                    .await
                    .map_err(|e| format!("auth error: {e}"))?;
            }
        }
    }
    Err("authentication failed (too many prompts)".into())
}

const FTP_BANNER_MSG: &str =
    "is an FTP server, not SSH — set the connection's protocol to FTP / FTPS (port 21)";

/// Wraps the SSH socket and fails fast when the server greets with an FTP
/// banner ("220 …"). russh skips non-SSH lines before the version string (RFC
/// 4253 allows them), so pointing SFTP at an FTP port would otherwise hang
/// until a timeout. Only the first bytes are inspected; afterwards it is a
/// plain pass-through.
struct FtpBannerGuard<S> {
    inner: S,
    head: Vec<u8>,
}

impl<S> FtpBannerGuard<S> {
    fn new(inner: S) -> Self {
        Self { inner, head: Vec::with_capacity(4) }
    }
}

impl<S: tokio::io::AsyncRead + Unpin> tokio::io::AsyncRead for FtpBannerGuard<S> {
    fn poll_read(
        mut self: std::pin::Pin<&mut Self>,
        cx: &mut std::task::Context<'_>,
        buf: &mut tokio::io::ReadBuf<'_>,
    ) -> std::task::Poll<std::io::Result<()>> {
        let before = buf.filled().len();
        let res = std::pin::Pin::new(&mut self.inner).poll_read(cx, buf);
        if let std::task::Poll::Ready(Ok(())) = &res {
            if self.head.len() < 4 {
                let take = (4 - self.head.len()).min(buf.filled().len() - before);
                let new = buf.filled()[before..before + take].to_vec();
                self.head.extend_from_slice(&new);
                if self.head.len() == 4 && (self.head == b"220 " || self.head == b"220-") {
                    return std::task::Poll::Ready(Err(std::io::Error::other(FTP_BANNER_MSG)));
                }
            }
        }
        res
    }
}

impl<S: tokio::io::AsyncWrite + Unpin> tokio::io::AsyncWrite for FtpBannerGuard<S> {
    fn poll_write(
        mut self: std::pin::Pin<&mut Self>,
        cx: &mut std::task::Context<'_>,
        data: &[u8],
    ) -> std::task::Poll<std::io::Result<usize>> {
        std::pin::Pin::new(&mut self.inner).poll_write(cx, data)
    }
    fn poll_flush(mut self: std::pin::Pin<&mut Self>, cx: &mut std::task::Context<'_>) -> std::task::Poll<std::io::Result<()>> {
        std::pin::Pin::new(&mut self.inner).poll_flush(cx)
    }
    fn poll_shutdown(
        mut self: std::pin::Pin<&mut Self>,
        cx: &mut std::task::Context<'_>,
    ) -> std::task::Poll<std::io::Result<()>> {
        std::pin::Pin::new(&mut self.inner).poll_shutdown(cx)
    }
}

/// Resolve a secret: inline value wins, otherwise fall back to the keychain.
fn resolve_secret(inline: &Option<String>, profile_id: &Option<String>, slot: &str) -> Option<String> {
    if let Some(v) = inline {
        if !v.is_empty() {
            return Some(v.clone());
        }
    }
    if let Some(id) = profile_id {
        if let Ok(Some(v)) = profiles::get_secret("ssh", id, slot) {
            return Some(v);
        }
    }
    None
}

/// Connect, run TOFU host-key verification, and authenticate. Shared by the
/// shell (Fasa 2) and SFTP (Fasa 3) entry points.
#[allow(clippy::too_many_arguments)]
#[allow(clippy::too_many_arguments)]
pub(crate) async fn connect_authenticated(
    app: &AppHandle,
    host: &str,
    port: u16,
    user: &str,
    auth: &SshAuthKind,
    password: &Option<String>,
    key: &Option<String>,
    passphrase: &Option<String>,
    profile_id: &Option<String>,
    jump: Option<&JumpHost>,
) -> Result<SshConn, String> {
    connect_inner(
        app, host, port, user, auth, password, key, passphrase, profile_id, jump, None, None,
    )
    .await
}

/// `connect_authenticated` with explicit "before connecting" steps (the manual
/// form's) used in place of the saved profile's.
#[allow(clippy::too_many_arguments)]
pub(crate) async fn connect_authenticated_pre(
    app: &AppHandle,
    host: &str,
    port: u16,
    user: &str,
    auth: &SshAuthKind,
    password: &Option<String>,
    key: &Option<String>,
    passphrase: &Option<String>,
    profile_id: &Option<String>,
    jump: Option<&JumpHost>,
    pre: Option<(&crate::preconnect::PreConnect, &crate::preconnect::SpaKeys)>,
) -> Result<SshConn, String> {
    connect_inner(
        app, host, port, user, auth, password, key, passphrase, profile_id, jump, None, pre,
    )
    .await
}

/// Like `connect_authenticated`, but routes server-initiated `forwarded-tcpip`
/// channels (remote-forward / `-R`) into `forwarded_tx`.
#[allow(clippy::too_many_arguments)]
pub(crate) async fn connect_authenticated_forwarding(
    app: &AppHandle,
    host: &str,
    port: u16,
    user: &str,
    auth: &SshAuthKind,
    password: &Option<String>,
    key: &Option<String>,
    passphrase: &Option<String>,
    profile_id: &Option<String>,
    jump: Option<&JumpHost>,
    forwarded_tx: mpsc::UnboundedSender<russh::Channel<russh::client::Msg>>,
) -> Result<SshConn, String> {
    connect_inner(
        app, host, port, user, auth, password, key, passphrase, profile_id, jump,
        Some(forwarded_tx), None,
    )
    .await
}

#[allow(clippy::too_many_arguments)]
async fn connect_inner(
    app: &AppHandle,
    host: &str,
    port: u16,
    user: &str,
    auth: &SshAuthKind,
    password: &Option<String>,
    key: &Option<String>,
    passphrase: &Option<String>,
    profile_id: &Option<String>,
    jump: Option<&JumpHost>,
    forwarded_tx: Option<mpsc::UnboundedSender<russh::Channel<russh::client::Msg>>>,
    pre_override: Option<(&crate::preconnect::PreConnect, &crate::preconnect::SpaKeys)>,
) -> Result<SshConn, String> {
    // The profile's "before connecting" steps (VPN up / port knock). A jump
    // host runs its own when connect_inner recurses with its profile id.
    if let Some((pre, keys)) = pre_override {
        if !pre.is_empty() {
            crate::preconnect::run(pre, keys, host, port, user, jump.is_none()).await?;
        }
    } else if let Some(id) = profile_id.as_deref() {
        if let Some(pre) = crate::profiles::preconnect_for(app, id) {
            let keys = if pre.spa { crate::profiles::spa_keys_for(id) } else { Default::default() };
            crate::preconnect::run(&pre, &keys, host, port, user, jump.is_none()).await?;
        }
    }
    let mut config = client::Config::default();
    // Send keepalives so a silently-dropped link (Wi-Fi change, sleep/wake, NAT
    // or firewall idle-timeout) is detected within ~45s instead of the terminal
    // hanging forever, and so idle connections aren't reaped mid-session.
    // Detection time ≈ interval × (keepalive_max + 1) = 15 × 3 = 45s.
    config.keepalive_interval = Some(std::time::Duration::from_secs(15));
    config.keepalive_max = 2;
    let config = Arc::new(config);
    let captured_fingerprint = Arc::new(StdMutex::new(None));
    let agent_src: Arc<StdMutex<AgentSrc>> = Default::default();
    let handler = ClientHandler {
        captured_fingerprint: captured_fingerprint.clone(),
        forwarded_tx,
        agent_src: agent_src.clone(),
    };

    // Either dial the target directly, or first connect the jump host and
    // tunnel a direct-tcpip channel to the target to run SSH over.
    let (mut handle, jump_conn): (client::Handle<ClientHandler>, Option<Box<SshConn>>) = match jump {
        None => {
            let socket = tokio::net::TcpStream::connect((host, port))
                .await
                .map_err(|e| format!("connect to {host}:{port} failed: {e}"))?;
            let _ = socket.set_nodelay(true);
            let h = client::connect_stream(config, FtpBannerGuard::new(socket), handler)
                .await
                .map_err(|e| {
                    let msg = e.to_string();
                    if msg.contains(FTP_BANNER_MSG) {
                        format!("{host}:{port} {FTP_BANNER_MSG}")
                    } else {
                        format!("connect to {host}:{port} failed: {msg}")
                    }
                })?;
            (h, None)
        }
        Some(j) => {
            let jconn = Box::pin(connect_inner(
                app, &j.host, j.port, &j.user, &j.auth, &j.password, &j.key, &j.passphrase,
                &j.profile_id, None, None, None,
            ))
            .await
            .map_err(|e| format!("jump host {}@{}: {e}", j.user, j.host))?;
            let channel = jconn
                .handle
                .channel_open_direct_tcpip(host.to_string(), port as u32, "127.0.0.1".to_string(), 0)
                .await
                .map_err(|e| format!("jump forward to {host}:{port} failed: {e}"))?;
            let h = client::connect_stream(config, channel.into_stream(), handler)
                .await
                .map_err(|e| format!("connect via jump failed: {e}"))?;
            (h, Some(Box::new(jconn)))
        }
    };

    // ---- TOFU host-key verification (before sending credentials) ----
    let host_key = format!("{host}:{port}");
    let fingerprint = captured_fingerprint
        .lock()
        .unwrap()
        .clone()
        .ok_or("server did not present a host key")?;
    let kh_path = known_hosts_path(app)?;
    let mut known = load_known_hosts(&kh_path);
    match known.get(&host_key) {
        Some(stored) if stored != &fingerprint => {
            return Err(format!(
                "host key mismatch for {host_key}\n  known:  {stored}\n  actual: {fingerprint}\nRefusing to connect. Remove the host from known_hosts if this change is expected."
            ));
        }
        Some(_) => {}
        None => {
            if ASK_NEW_HOSTS.load(std::sync::atomic::Ordering::Relaxed)
                && !ask_trust(app, &host_key, &fingerprint).await
            {
                return Err(format!(
                    "host key not trusted for {host_key}\n  fingerprint: {fingerprint}\nConnection cancelled."
                ));
            }
            known.insert(host_key, fingerprint);
            if let Ok(raw) = serde_json::to_string_pretty(&known) {
                let _ = fs::write(&kh_path, raw);
            }
        }
    }

    // ---- Authenticate ----
    // The stored password (if any) — also used to auto-answer a keyboard-
    // interactive "Password:" prompt once, so 2FA servers only ask for the code.
    let mut kbd_password: Option<String> = None;
    let authed = match auth {
        SshAuthKind::Password => match resolve_secret(password, profile_id, "password") {
            Some(password) => {
                let r = handle
                    .authenticate_password(user, &password)
                    .await
                    .map_err(|e| format!("auth error: {e}"))?;
                kbd_password = Some(password);
                r
            }
            // No saved password: go straight to keyboard-interactive, where the
            // server's own prompts (password, then any OTP) are asked in the UI.
            None => russh::client::AuthResult::Failure {
                remaining_methods: russh::MethodSet::from(&[russh::MethodKind::KeyboardInteractive][..]),
                partial_success: false,
            },
        },
        SshAuthKind::Key => {
            // The inline key may be just a certificate (added to a saved
            // profile without re-pasting its key): fall back to the stored key.
            let (inline_pk, inline_cert) = split_key_cert(key.as_deref().unwrap_or(""));
            let (pem, stored_cert) = if inline_pk.is_empty() {
                let stored = resolve_secret(&None, profile_id, "key").ok_or("no private key provided")?;
                split_key_cert(&stored)
            } else {
                (inline_pk, None)
            };
            if pem.is_empty() {
                return Err("no private key provided (only a certificate)".into());
            }
            let cert = inline_cert.or(stored_cert);
            let passphrase = resolve_secret(passphrase, profile_id, "passphrase");
            let parsed = Arc::new(
                russh::keys::decode_secret_key(&pem, passphrase.as_deref())
                    .map_err(|e| format!("invalid private key: {e}"))?,
            );
            *agent_src.lock().unwrap() = AgentSrc::Key(parsed.clone());
            if let Some(cert) = cert {
                let cert = ssh_key::Certificate::from_openssh(&cert)
                    .map_err(|e| format!("invalid OpenSSH certificate: {e}"))?;
                if cert.public_key() != parsed.public_key().key_data() {
                    return Err("the OpenSSH certificate is for a different key than the private key".into());
                }
                if let Ok(now) = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH) {
                    if now.as_secs() > cert.valid_before() {
                        return Err("the OpenSSH certificate has expired — ask your CA for a new one".into());
                    }
                }
                let hash = cert_sig_hash(&handle, &parsed).await;
                handle
                    .authenticate_openssh_cert(user, PrivateKeyWithHashAlg::new(parsed, hash), cert)
                    .await
                    .map_err(|e| format!("auth error: {e}"))?
            } else if matches!(parsed.algorithm(), ssh_key::Algorithm::Rsa { .. }) {
                // RSA: modern servers (OpenSSH 8.2+) reject ssh-rsa (SHA-1). Prefer
                // the server's advertised rsa-sha2 choice (server-sig-algs); if it
                // doesn't advertise, probe sha2-512 -> sha2-256 -> ssh-rsa so every
                // server generation is covered. The signature hash is independent
                // of the key encoding — PKCS#1 / PKCS#8 / OpenSSH all decode above.
                let candidates: Vec<Option<ssh_key::HashAlg>> =
                    match handle.best_supported_rsa_hash().await {
                        Ok(Some(h)) => vec![h],
                        _ => vec![
                            Some(ssh_key::HashAlg::Sha512),
                            Some(ssh_key::HashAlg::Sha256),
                            None,
                        ],
                    };
                let mut result = None;
                for h in candidates {
                    let r = handle
                        .authenticate_publickey(user, PrivateKeyWithHashAlg::new(parsed.clone(), h))
                        .await
                        .map_err(|e| format!("auth error: {e}"))?;
                    let ok = r.success();
                    result = Some(r);
                    if ok {
                        break;
                    }
                }
                result.expect("rsa auth attempted at least once")
            } else {
                // ed25519 / ecdsa: single signature algorithm, hash_alg ignored.
                handle
                    .authenticate_publickey(user, PrivateKeyWithHashAlg::new(parsed, None))
                    .await
                    .map_err(|e| format!("auth error: {e}"))?
            }
        }
        SshAuthKind::Agent => {
            *agent_src.lock().unwrap() = AgentSrc::Local;
            agent_auth(&mut handle, user).await?
        }
    };
    if matches!(auth, SshAuthKind::Password) && local_agent_present() {
        *agent_src.lock().unwrap() = AgentSrc::Local;
    }
    if let russh::client::AuthResult::Failure {
        remaining_methods,
        partial_success,
    } = &authed
    {
        // Second factor (partial success, e.g. `AuthenticationMethods
        // publickey,keyboard-interactive`) or a server that only accepts
        // keyboard-interactive (PAM / Google Authenticator / Duo …).
        if remaining_methods.contains(&russh::MethodKind::KeyboardInteractive) {
            keyboard_interactive(app, &mut handle, host, user, kbd_password.as_deref(), *partial_success).await?;
        } else {
            return Err("authentication failed".into());
        }
    }
    Ok(SshConn {
        handle,
        _jump: jump_conn,
    })
}

/// A local ssh-agent this process could relay to (none on mobile / sandbox).
fn local_agent_present() -> bool {
    #[cfg(unix)]
    {
        agent_socket().is_some()
    }
    #[cfg(windows)]
    {
        std::path::Path::new(r"\\.\pipe\openssh-ssh-agent").exists()
    }
}

type DynAgent = russh::keys::agent::client::AgentClient<
    Box<dyn russh::keys::agent::client::AgentStream + Send + Unpin + 'static>,
>;

/// Where the agent listens: SSH_AUTH_SOCK, else 1Password's or Secretive's
/// well-known socket (a Finder-launched app may not inherit the shell's env).
#[cfg(unix)]
pub(crate) fn agent_socket() -> Option<PathBuf> {
    if let Ok(s) = std::env::var("SSH_AUTH_SOCK") {
        if !s.is_empty() && std::path::Path::new(&s).exists() {
            return Some(PathBuf::from(s));
        }
    }
    let home = std::env::var("HOME").ok()?;
    [
        "Library/Group Containers/2BUA8C4S2C.com.1password/t/agent.sock",
        ".1password/agent.sock",
        "Library/Containers/com.maxgoedjen.Secretive.SecretAgent/Data/socket.ssh",
    ]
    .iter()
    .map(|p| PathBuf::from(&home).join(p))
    .find(|p| p.exists())
}

async fn connect_agent() -> Result<DynAgent, String> {
    #[cfg(unix)]
    {
        let sock = agent_socket().ok_or(
            "no ssh-agent found — start one (eval $(ssh-agent); ssh-add) or enable the 1Password / Secretive agent",
        )?;
        let a = russh::keys::agent::client::AgentClient::connect_uds(&sock)
            .await
            .map_err(|e| format!("ssh-agent at {}: {e}", sock.display()))?;
        Ok(a.dynamic())
    }
    #[cfg(windows)]
    {
        let a = russh::keys::agent::client::AgentClient::connect_named_pipe(r"\\.\pipe\openssh-ssh-agent")
            .await
            .map_err(|e| format!("Windows OpenSSH agent: {e} — start the ssh-agent service"))?;
        Ok(a.dynamic())
    }
}

/// Signature hash for OpenSSH certificate auth (russh 0.66 takes it with the
/// key). RSA certs sign as rsa-sha2-*-cert-v01: use the server's advertised
/// choice, else sha2-512 — OpenSSH 8.2+ rejects SHA-1 ssh-rsa. Other key types
/// have a single signature algorithm.
async fn cert_sig_hash(
    handle: &client::Handle<ClientHandler>,
    key: &russh::keys::PrivateKey,
) -> Option<ssh_key::HashAlg> {
    if !matches!(key.algorithm(), ssh_key::Algorithm::Rsa { .. }) {
        return None;
    }
    match handle.best_supported_rsa_hash().await {
        Ok(Some(h)) => h,
        _ => Some(ssh_key::HashAlg::Sha512),
    }
}

/// Try each identity the agent offers until the server accepts one.
async fn agent_auth(
    handle: &mut client::Handle<ClientHandler>,
    user: &str,
) -> Result<russh::client::AuthResult, String> {
    use russh::keys::agent::AgentIdentity;
    let mut agent = connect_agent().await?;
    let ids = agent
        .request_identities()
        .await
        .map_err(|e| format!("ssh-agent: {e}"))?;
    if ids.is_empty() {
        return Err("ssh-agent has no keys — add one with ssh-add".into());
    }
    let rsa_hash = match handle.best_supported_rsa_hash().await {
        Ok(Some(h)) => h,
        _ => Some(ssh_key::HashAlg::Sha512),
    };
    let mut last = None;
    for id in ids {
        let r = match id {
            AgentIdentity::PublicKey { key, .. } => {
                let h = if matches!(key.algorithm(), ssh_key::Algorithm::Rsa { .. }) {
                    rsa_hash
                } else {
                    None
                };
                handle.authenticate_publickey_with(user, key, h, &mut agent).await
            }
            AgentIdentity::Certificate { certificate, .. } => {
                handle
                    .authenticate_certificate_with(user, certificate, None, &mut agent)
                    .await
            }
        }
        .map_err(|e| format!("agent auth error: {e}"))?;
        if r.success() {
            return Ok(r);
        }
        last = Some(r);
    }
    Ok(last.expect("at least one identity tried"))
}

/// Open an SSH connection, request a PTY + shell, and stream output to the
/// frontend via `ssh://data/<id>` events. Returns the session id.
#[tauri::command]
pub async fn ssh_open_shell(
    app: AppHandle,
    state: State<'_, SshState>,
    params: SshConnectParams,
) -> Result<String, String> {
    // Nested jump: connect to the jump host itself and run `ssh` to the target
    // there (no direct-tcpip). Otherwise connect to the target directly,
    // optionally through a direct-tcpip jump (ProxyJump).
    let nested = params.jump.as_ref().map(|j| j.nested).unwrap_or(false);
    let conn = if let (true, Some(j)) = (nested, params.jump.as_ref()) {
        connect_authenticated(
            &app, &j.host, j.port, &j.user, &j.auth, &j.password, &j.key, &j.passphrase,
            &j.profile_id, None,
        )
        .await?
    } else {
        let keys = params.pre_connect.as_ref().map(|_| {
            crate::preconnect::merge_saved_keys(params.spa_keys.clone(), params.profile_id.as_deref())
        });
        connect_authenticated_pre(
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
        .await?
    };

    let mut channel = conn
        .handle
        .channel_open_session()
        .await
        .map_err(|e| format!("open session failed: {e}"))?;
    if params.agent_forward {
        // Ask before the shell starts so SSH_AUTH_SOCK is in its environment.
        // A server with AllowAgentForwarding=no just declines; not fatal.
        let _ = channel.agent_forward(false).await;
    }
    channel
        .request_pty(false, "xterm-256color", params.cols, params.rows, 0, 0, &[])
        .await
        .map_err(|e| format!("request pty failed: {e}"))?;
    if nested {
        // Run the jump's own ssh to the target; its config/agent does the routing.
        channel
            .exec(true, nested_ssh_command(&params).as_bytes())
            .await
            .map_err(|e| format!("start nested ssh failed: {e}"))?;
    } else if params.tmux {
        // Attach-or-create a named tmux session so the shell survives drops and
        // a reconnect re-attaches it; fall back to the login shell if tmux is
        // not installed on the server. The name is sanitized above, so the
        // single-quoted interpolation is injection-safe.
        let name = tmux_session_name(&params.tmux_session);
        // `\;` reaches tmux as a command separator, so mouse mode is set on
        // every attach — idempotent. Set it EXPLICITLY both ways: `mouse on` is a
        // persistent, server-global setting, so `new-session -A` re-attaching a
        // session that had it on keeps it on. Sending nothing when unticked left
        // it stuck on (mouse-tracking escapes spamming the prompt on hover); an
        // explicit `set -g mouse off` makes the toggle actually turn it off.
        let mouse = if params.tmux_mouse { " \\; set -g mouse on" } else { " \\; set -g mouse off" };
        // Enable OSC 52 so tmux copy-mode / mouse selections reach the client's
        // system clipboard (handled in terminalClipboard.ts).
        let clip = " \\; set -s set-clipboard on";
        // The fallback echoes a notice the frontend also watches for, so a
        // missing tmux surfaces a banner instead of silently not persisting.
        let cmd = format!(
            "command -v tmux >/dev/null 2>&1 && exec tmux new-session -A -s '{name}'{clip}{mouse} || {{ echo '[BalauDeck] tmux not found on this server - session will not persist'; exec \"$SHELL\" -l; }}"
        );
        channel
            .exec(true, cmd.as_bytes())
            .await
            .map_err(|e| format!("start tmux failed: {e}"))?;
    } else {
        channel
            .request_shell(true)
            .await
            .map_err(|e| format!("request shell failed: {e}"))?;
    }

    let id = Uuid::new_v4().to_string();
    let (tx, mut rx) = mpsc::unbounded_channel::<SshCmd>();
    state.sessions.lock().await.insert(id.clone(), tx);

    let data_event = format!("ssh://data/{id}");
    let close_event = format!("ssh://close/{id}");
    let app_for_task = app.clone();

    // In nested mode the inner `ssh` runs on the jump and prompts for the
    // target's password on the PTY. If the profile has a saved password, feed it
    // once when the prompt appears so the user doesn't type it every time.
    let mut pending_pw: Option<Vec<u8>> = if nested && matches!(params.auth, SshAuthKind::Password) {
        resolve_secret(&params.password, &params.profile_id, "password").map(|p| {
            let mut b = p.into_bytes();
            b.push(b'\n');
            b
        })
    } else {
        None
    };

    // Arc so exec subtasks can borrow the connection without blocking the pump.
    let conn = std::sync::Arc::new(conn);
    tauri::async_runtime::spawn(async move {
        let keep_alive = conn;
        // Did the session end on purpose (the remote shell exited, or the user
        // closed it) vs was it lost (network drop / keepalive failure)? The
        // frontend uses this to show "closed" vs "lost" and to auto-reconnect.
        let mut clean = false;
        loop {
            tokio::select! {
                msg = channel.wait() => match msg {
                    Some(ChannelMsg::Data { data }) => {
                        let _ = app_for_task.emit(&data_event, data.to_vec());
                        // Auto-answer the nested ssh's target password prompt once.
                        if pending_pw.is_some()
                            && String::from_utf8_lossy(&data).to_lowercase().contains("password:")
                        {
                            if let Some(pw) = pending_pw.take() {
                                let _ = channel.data(&pw[..]).await;
                            }
                        }
                    }
                    Some(ChannelMsg::ExtendedData { data, .. }) => {
                        let _ = app_for_task.emit(&data_event, data.to_vec());
                    }
                    Some(ChannelMsg::ExitStatus { .. }) => {
                        clean = true; // remote shell exited normally
                    }
                    // ExitSignal = the remote process was killed by a signal;
                    // leave it as a loss so auto-reconnect can bring a shell back.
                    Some(ChannelMsg::Eof) | Some(ChannelMsg::Close) | None => break,
                    _ => {}
                },
                cmd = rx.recv() => match cmd {
                    Some(SshCmd::Data(d)) => {
                        let _ = channel.data(&d[..]).await;
                    }
                    Some(SshCmd::Resize { cols, rows }) => {
                        let _ = channel.window_change(cols, rows, 0, 0).await;
                    }
                    Some(SshCmd::Exec { cmd, reply }) => {
                        if nested {
                            // The connection reaches the JUMP host in nested
                            // mode; an exec there would list the wrong machine.
                            let _ = reply.send(Err("exec unavailable in nested mode".into()));
                        } else {
                            let conn = keep_alive.clone();
                            tauri::async_runtime::spawn(async move {
                                let _ = reply.send(exec_capture(&conn.handle, &cmd).await);
                            });
                        }
                    }
                    Some(SshCmd::Close) | None => {
                        clean = true; // user asked to disconnect
                        let _ = channel.eof().await;
                        break;
                    }
                },
            }
        }
        let reason = if clean { "exit" } else { "lost" };
        let _ = app_for_task.emit(&close_event, reason);
    });

    Ok(id)
}

#[tauri::command]
pub async fn ssh_write(state: State<'_, SshState>, id: String, data: String) -> Result<(), String> {
    let sessions = state.sessions.lock().await;
    let tx = sessions.get(&id).ok_or("session not found")?;
    tx.send(SshCmd::Data(data.into_bytes()))
        .map_err(|_| "session closed".to_string())
}

/// Send a keychain-stored secret (e.g. the after-login escalation password) to a
/// live shell, followed by a newline. The secret is read here so it never crosses
/// into the frontend. Returns true iff a non-empty secret was found and sent.
#[tauri::command]
pub async fn ssh_write_secret(
    state: State<'_, SshState>,
    id: String,
    kind: String,
    profile_id: String,
    slot: String,
) -> Result<bool, String> {
    let secret = crate::profiles::get_secret(&kind, &profile_id, &slot)
        .ok()
        .flatten()
        .unwrap_or_default();
    if secret.is_empty() {
        return Ok(false);
    }
    let sessions = state.sessions.lock().await;
    let tx = sessions.get(&id).ok_or("session not found")?;
    let mut data = secret.into_bytes();
    data.push(b'\n');
    tx.send(SshCmd::Data(data))
        .map_err(|_| "session closed".to_string())?;
    Ok(true)
}

#[tauri::command]
pub async fn ssh_resize(
    state: State<'_, SshState>,
    id: String,
    cols: u32,
    rows: u32,
) -> Result<(), String> {
    let sessions = state.sessions.lock().await;
    if let Some(tx) = sessions.get(&id) {
        let _ = tx.send(SshCmd::Resize { cols, rows });
    }
    Ok(())
}

/// Run `cmd` on a fresh channel of an authenticated connection and collect its
/// stdout (bounded). Used for lightweight lookups (directory listings for path
/// autosuggestions) without disturbing the interactive shell channel.
async fn exec_capture(
    handle: &client::Handle<ClientHandler>,
    cmd: &str,
) -> Result<String, String> {
    exec_capture_limit(handle, cmd, 64 * 1024).await // plenty for a directory listing
}

/// `exec_capture` with a caller-chosen output cap (bytes; output past it is cut).
/// Password login to a throwaway test server, any host key.
#[cfg(test)]
pub(crate) async fn test_conn(host: &str, port: u16, user: &str, password: &str) -> SshConn {
    let handler = ClientHandler { captured_fingerprint: Default::default(), forwarded_tx: None, agent_src: Default::default() };
    let mut handle = client::connect(Arc::new(client::Config::default()), (host, port), handler).await.unwrap();
    assert!(handle.authenticate_password(user, password).await.unwrap().success());
    SshConn { handle, _jump: None }
}

pub(crate) async fn exec_capture_limit(
    handle: &client::Handle<ClientHandler>,
    cmd: &str,
    limit: usize,
) -> Result<String, String> {
    let mut ch = handle
        .channel_open_session()
        .await
        .map_err(|e| format!("exec open: {e}"))?;
    ch.exec(true, cmd.as_bytes())
        .await
        .map_err(|e| format!("exec: {e}"))?;
    let mut out: Vec<u8> = Vec::new();
    loop {
        match ch.wait().await {
            Some(ChannelMsg::Data { data }) => {
                out.extend_from_slice(&data);
                if out.len() > limit {
                    break;
                }
            }
            Some(ChannelMsg::Eof) | Some(ChannelMsg::Close) | None => break,
            _ => {}
        }
    }
    Ok(String::from_utf8_lossy(&out).into_owned())
}

/// One-shot exec on an existing shell session's connection (see SshCmd::Exec).
#[tauri::command]
pub async fn ssh_exec(state: State<'_, SshState>, id: String, cmd: String) -> Result<String, String> {
    let tx = state
        .sessions
        .lock()
        .await
        .get(&id)
        .cloned()
        .ok_or("session not found")?;
    let (rtx, rrx) = tokio::sync::oneshot::channel();
    tx.send(SshCmd::Exec { cmd, reply: rtx })
        .map_err(|_| "session closed".to_string())?;
    match tokio::time::timeout(std::time::Duration::from_secs(5), rrx).await {
        Ok(Ok(res)) => res,
        Ok(Err(_)) => Err("exec cancelled".into()),
        Err(_) => Err("exec timed out".into()),
    }
}

#[tauri::command]
pub async fn ssh_close(state: State<'_, SshState>, id: String) -> Result<(), String> {
    if let Some(tx) = state.sessions.lock().await.remove(&id) {
        let _ = tx.send(SshCmd::Close);
    }
    Ok(())
}

#[cfg(test)]
mod tests {

    /// An FTP server's "220" greeting fails the SSH handshake at once with a
    /// protocol hint, instead of russh waiting for an SSH version line.
    #[tokio::test]
    async fn ftp_banner_fails_fast() {
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        tokio::spawn(async move {
            use tokio::io::AsyncWriteExt;
            let (mut s, _) = listener.accept().await.unwrap();
            s.write_all(b"220 (vsFTPd 3.0.5)\r\n").await.unwrap();
            tokio::time::sleep(std::time::Duration::from_secs(30)).await;
        });
        let sock = tokio::net::TcpStream::connect(addr).await.unwrap();
        let handler = ClientHandler { captured_fingerprint: Arc::new(StdMutex::new(None)), forwarded_tx: None, agent_src: Default::default() };
        let res = tokio::time::timeout(
            std::time::Duration::from_secs(5),
            client::connect_stream(Arc::new(client::Config::default()), FtpBannerGuard::new(sock), handler),
        )
        .await
        .expect("must not hang");
        let err = res.err().expect("must fail").to_string();
        assert!(err.contains(FTP_BANNER_MSG), "{err}");
    }
    use super::tmux_session_name;
    use super::{client, Arc, ClientHandler, FtpBannerGuard, StdMutex, FTP_BANNER_MSG};

    #[test]
    fn tmux_name_is_shell_safe() {
        // Plain names pass through.
        assert_eq!(tmux_session_name(&Some("work".into())), "work");
        assert_eq!(tmux_session_name(&Some("my-sess_1".into())), "my-sess_1");
        // Shell metacharacters (quotes, ;, spaces, /, #, $, backticks) are
        // stripped so the single-quoted interpolation can't be escaped.
        assert_eq!(tmux_session_name(&Some("a'; rm -rf / #".into())), "arm-rf");
        assert_eq!(tmux_session_name(&Some("$(whoami)`id`".into())), "whoamiid");
        // Empty / none / all-invalid fall back to the default.
        assert_eq!(tmux_session_name(&None), "balaudeck");
        assert_eq!(tmux_session_name(&Some("   ".into())), "balaudeck");
        assert_eq!(tmux_session_name(&Some("!@#".into())), "balaudeck");
    }
}

#[cfg(test)]
mod agent_tests {
    /// Live: BD_CERT_TEST="host:port:user:key_path:cert_path" against an sshd
    /// that trusts the cert's CA (TrustedUserCAKeys) and allows forwarding.
    /// Proves cert auth (the bare key is refused there) and that a forwarded
    /// agent served from the login key answers `ssh-add -l` on the server.
    #[tokio::test]
    #[ignore]
    async fn cert_auth_and_agent_forward_live() {
        use super::{AgentSrc, ClientHandler, StdMutex};
        use russh::{client, ChannelMsg};
        use std::sync::Arc;
        let Ok(spec) = std::env::var("BD_CERT_TEST") else { return };
        let p: Vec<&str> = spec.split(':').collect();
        let text = format!(
            "{}\n{}",
            std::fs::read_to_string(p[3]).unwrap(),
            std::fs::read_to_string(p[4]).unwrap()
        );
        let (pk, cert) = super::split_key_cert(&text);
        let key = Arc::new(russh::keys::decode_secret_key(&pk, None).unwrap());
        let cert = ssh_key::Certificate::from_openssh(&cert.unwrap()).unwrap();
        let src: Arc<StdMutex<AgentSrc>> = Default::default();
        let handler = ClientHandler {
            captured_fingerprint: Arc::new(StdMutex::new(None)),
            forwarded_tx: None,
            agent_src: src.clone(),
        };
        let mut h = client::connect(Arc::new(client::Config::default()), (p[0], p[1].parse::<u16>().unwrap()), handler)
            .await
            .unwrap();
        *src.lock().unwrap() = AgentSrc::Key(key.clone());
        let hash = super::cert_sig_hash(&h, &key).await;
        let r = h
            .authenticate_openssh_cert(p[2], PrivateKeyWithHashAlg::new(key, hash), cert)
            .await
            .unwrap();
        assert!(r.success(), "cert auth failed: {r:?}");
        let mut ch = h.channel_open_session().await.unwrap();
        ch.agent_forward(false).await.unwrap();
        ch.exec(true, "ssh-add -l".as_bytes()).await.unwrap();
        let mut out = Vec::new();
        while let Some(m) = ch.wait().await {
            match m {
                ChannelMsg::Data { data } | ChannelMsg::ExtendedData { data, .. } => out.extend_from_slice(&data),
                ChannelMsg::Eof | ChannelMsg::Close => break,
                _ => {}
            }
        }
        let out = String::from_utf8_lossy(&out);
        assert!(out.contains("ED25519"), "forwarded agent did not list the key: {out}");
    }

    #[test]
    fn key_and_certificate_split() {
        let text = "-----BEGIN OPENSSH PRIVATE KEY-----\nabc\n-----END OPENSSH PRIVATE KEY-----\nssh-ed25519-cert-v01@openssh.com AAAA me@host\n";
        let (k, c) = super::split_key_cert(text);
        assert!(k.starts_with("-----BEGIN") && k.trim_end().ends_with("KEY-----"));
        assert_eq!(c.as_deref(), Some("ssh-ed25519-cert-v01@openssh.com AAAA me@host"));
        let (k, c) = super::split_key_cert("ssh-rsa-cert-v01@openssh.com BBBB");
        assert!(k.is_empty());
        assert!(c.is_some());
        let (k, c) = super::split_key_cert("-----BEGIN X-----\nz\n-----END X-----");
        assert!(!k.is_empty() && c.is_none());
    }

    use super::*;

    /// Live check against a throwaway sshd: BD_AGENT_TEST=host:port:user and
    /// SSH_AUTH_SOCK pointing at an agent holding the server's key.
    #[tokio::test]
    #[ignore]
    async fn agent_auth_live() {
        let spec = std::env::var("BD_AGENT_TEST").expect("BD_AGENT_TEST=host:port:user");
        let p: Vec<&str> = spec.split(':').collect();
        let handler = ClientHandler {
            captured_fingerprint: Arc::new(StdMutex::new(None)),
            forwarded_tx: None,
            agent_src: Default::default(),
        };
        let mut h = client::connect(Arc::new(client::Config::default()), (p[0], p[1].parse::<u16>().unwrap()), handler)
            .await
            .unwrap();
        let r = agent_auth(&mut h, p[2]).await.unwrap();
        assert!(r.success(), "agent auth failed: {r:?}");
    }
}

#[cfg(test)]
mod russh_live_tests {
    use super::*;
    use std::time::Duration;
    use tokio::io::{AsyncReadExt, AsyncWriteExt};

    /// Live end-to-end check of the russh client paths BalauDeck uses, against
    /// a throwaway sshd with AllowTcpForwarding yes:
    /// `BD_SSH_TEST=host:port:user:password`.
    #[tokio::test]
    #[ignore]
    async fn russh_paths_live() {
        let spec = std::env::var("BD_SSH_TEST").expect("BD_SSH_TEST=host:port:user:password");
        let p: Vec<&str> = spec.splitn(4, ':').collect();
        let fp = Arc::new(StdMutex::new(None));
        let (fwd_tx, mut fwd_rx) = mpsc::unbounded_channel();
        let handler = ClientHandler { captured_fingerprint: fp.clone(), forwarded_tx: Some(fwd_tx), agent_src: Default::default() };
        let mut h = client::connect(Arc::new(client::Config::default()), (p[0], p[1].parse::<u16>().unwrap()), handler)
            .await
            .expect("connect");
        assert!(fp.lock().unwrap().as_deref().unwrap_or("").starts_with("SHA256:"), "host key fingerprint captured");
        assert!(h.authenticate_password(p[2], p[3]).await.unwrap().success(), "password auth");

        // exec
        let out = exec_capture(&h, "echo bd-$((40+2))").await.unwrap();
        assert_eq!(out.trim(), "bd-42");

        // local forward (-L): direct-tcpip to the server's own sshd port.
        let ch = h.channel_open_direct_tcpip("127.0.0.1", 2222, "127.0.0.1", 0).await.expect("direct-tcpip");
        let mut s = ch.into_stream();
        let mut banner = [0u8; 8];
        s.read_exact(&mut banner).await.unwrap();
        assert_eq!(&banner, b"SSH-2.0-", "reached sshd through the tunnel");
        drop(s);

        // remote forward (-R): the server listens, its connections come back to us.
        let port = h.tcpip_forward("127.0.0.1", 0).await.expect("tcpip_forward") as u16;
        assert!(port > 0);
        let cmd = format!("printf ping | nc -w 2 127.0.0.1 {port} || printf ping >/dev/tcp/127.0.0.1/{port}");
        let h2 = Arc::new(h);
        let hh = h2.clone();
        let job = tokio::spawn(async move { exec_capture(&hh, &cmd).await });
        let fch = tokio::time::timeout(Duration::from_secs(10), fwd_rx.recv()).await.expect("forwarded channel").unwrap();
        let mut fs = fch.into_stream();
        let mut got = [0u8; 4];
        fs.read_exact(&mut got).await.unwrap();
        assert_eq!(&got, b"ping", "data relayed over the remote forward");
        fs.shutdown().await.ok();
        drop(fs);
        let _ = tokio::time::timeout(Duration::from_secs(10), job).await;

        // SFTP (russh-sftp): write, read back, list, remove.
        let ch = h2.channel_open_session().await.unwrap();
        ch.request_subsystem(true, "sftp").await.unwrap();
        let sftp = russh_sftp::client::SftpSession::new(ch.into_stream()).await.expect("sftp");
        let home = sftp.canonicalize(".").await.unwrap();
        let path = format!("{home}/bd-russh.txt");
        let mut f = sftp.create(path.clone()).await.unwrap();
        f.write_all(b"hello russh 0.65").await.unwrap();
        f.shutdown().await.unwrap();
        drop(f);
        let mut f = sftp.open(path.clone()).await.unwrap();
        let mut back = String::new();
        f.read_to_string(&mut back).await.unwrap();
        assert_eq!(back, "hello russh 0.65");
        let names: Vec<String> = sftp.read_dir(home.clone()).await.unwrap().map(|e| e.file_name()).collect();
        assert!(names.iter().any(|n| n == "bd-russh.txt"), "{names:?}");
        sftp.remove_file(path).await.unwrap();
    }
}
