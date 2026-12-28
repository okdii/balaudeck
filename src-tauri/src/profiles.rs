//! Connection profiles (SSH + DB) persisted as JSON in the app data dir,
//! with secrets stored separately in the OS keychain via `keyring`.

use std::fs;
use std::path::PathBuf;

use serde::{Deserialize, Serialize};
use tauri::{AppHandle, Manager};

#[cfg(not(target_os = "android"))]
const KEYCHAIN_SERVICE: &str = "com.okdii.balaudeck";

#[derive(Serialize, Deserialize, Clone, Debug, PartialEq)]
#[serde(rename_all = "lowercase")]
pub enum SshAuth {
    Password,
    Key,
    Agent,
}

impl Default for SshAuth {
    fn default() -> Self {
        SshAuth::Password
    }
}

#[derive(Serialize, Deserialize, Clone, Debug, Default)]
pub struct Folder {
    pub id: String,
    pub name: String,
    /// "ssh" or "db" — which sidebar section the folder belongs to.
    pub kind: String,
    /// Parent folder id for nesting; None = top level of the section.
    #[serde(default)]
    pub parent_id: Option<String>,
}

#[derive(Serialize, Deserialize, Clone, Debug, Default)]
pub struct SshProfile {
    pub id: String,
    pub name: String,
    pub host: String,
    pub port: u16,
    pub user: String,
    #[serde(default)]
    pub auth: SshAuth,
    /// Optional jump host: another SSH profile to reach this host through.
    #[serde(default)]
    pub jump_profile_id: Option<String>,
    /// Inline (manual) jump host, used when `jump_profile_id` is empty.
    #[serde(default)]
    pub jump_host: Option<String>,
    #[serde(default)]
    pub jump_port: Option<u16>,
    #[serde(default)]
    pub jump_user: Option<String>,
    #[serde(default)]
    pub jump_auth: Option<SshAuth>,
    /// "nested" = run `ssh` on the jump host to reach the target (for bastions
    /// that disable TCP forwarding); None/other = port-forward (ProxyJump).
    #[serde(default)]
    pub jump_mode: Option<String>,
    #[serde(default)]
    pub folder_id: Option<String>,
    /// Start the shell inside `tmux new-session -A` so the session survives
    /// drops and a reconnect re-attaches the same shell.
    #[serde(default)]
    pub tmux: bool,
    /// tmux session name (sanitized server-side); blank = a per-host default.
    #[serde(default)]
    pub tmux_session: Option<String>,
    /// Enable tmux mouse mode on attach so wheel scroll pages the history.
    #[serde(default)]
    pub tmux_mouse: bool,
    /// Add `-v` to the nested-jump ssh command for verbose diagnostics.
    #[serde(default)]
    pub verbose: bool,
    /// Forward the agent (`ssh -A`): the login key (or local ssh-agent) is
    /// usable from the server, e.g. for `git pull`. Off by default — anyone
    /// with root there can use it while the session is open.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub agent_forward: bool,
    /// A command sent once the shell is ready (e.g. `sudo su -`). Any matching
    /// escalation password lives in the keychain slot "escalate_password" and is
    /// auto-sent when the shell prompts for it.
    #[serde(default)]
    pub after_login: Option<String>,
    /// Port knock / local command run before every connect (preconnect.rs).
    #[serde(default, flatten)]
    pub pre: crate::preconnect::PreConnect,
    /// Free-form labels (prod, staging, client name…) for filtering the sidebar.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub tags: Vec<String>,
}

/// Default DB engine for profiles saved before multi-engine support (and for any
/// entry missing the field) — keeps every existing profiles.json loading as MySQL.
pub fn default_engine() -> String {
    "mysql".into()
}

#[derive(Serialize, Deserialize, Clone, Debug, Default)]
pub struct DbProfile {
    pub id: String,
    pub name: String,
    /// "mysql" | "mariadb" | "postgres" | "mssql" | "sqlite" | "mongodb" | "redis" | "s3".
    #[serde(default = "default_engine")]
    pub engine: String,
    pub host: String,
    pub port: u16,
    pub user: String,
    #[serde(default)]
    pub database: Option<String>,
    /// SQLite database file path (engine == "sqlite"); host/port/user are unused then.
    #[serde(default)]
    pub file: Option<String>,
    /// S3-only: signing region; blank/None means "us-east-1".
    #[serde(default)]
    pub region: Option<String>,
    /// S3-only: path-style addressing (default true — MinIO/RustFS/IP endpoints).
    #[serde(default)]
    pub path_style: Option<bool>,
    /// S3-only: refuse to delete or empty whole buckets. None = on.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub protect_buckets: Option<bool>,
    /// SQL and Redis: refuse statements that wipe existing data (protect.rs). None = on.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub protect_data: Option<bool>,
    /// S3-only: connect over HTTPS instead of plain HTTP (default false).
    #[serde(default)]
    pub tls: Option<bool>,
    /// Postgres/MySQL/MariaDB/SQL Server: sslmode (see DbConnectParams::ssl_mode). None = "prefer".
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub ssl_mode: Option<String>,
    /// Postgres/MySQL/MariaDB/SQL Server: extra trusted CA certificate(s), PEM text.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub ssl_ca: Option<String>,
    /// Postgres/MySQL/MariaDB: client certificate (PEM, public). Its private key is a secret
    /// and lives in the keychain ("db:<id>:ssl_key"), never in this file.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub ssl_cert: Option<String>,
    /// When set, connect through this SSH profile's tunnel.
    #[serde(default)]
    pub via_ssh_profile_id: Option<String>,
    #[serde(default)]
    pub folder_id: Option<String>,
    /// Optional hex accent (e.g. "#2f6fed") so prod/staging/local connections are
    /// visually distinct in the tree. None keeps the engine's default colour.
    #[serde(default)]
    pub color: Option<String>,
    /// Free-form labels (prod, staging, client name…) for filtering the sidebar.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub tags: Vec<String>,
}

/// A saved SFTP connection. Shares the SSH credential model; secrets live in the
/// keychain under the "ssh" kind so the shared SSH connect path resolves them.
#[derive(Serialize, Deserialize, Clone, Debug, Default)]
pub struct SftpProfile {
    pub id: String,
    pub name: String,
    pub host: String,
    pub port: u16,
    pub user: String,
    #[serde(default)]
    pub auth: SshAuth,
    #[serde(default)]
    pub jump_profile_id: Option<String>,
    #[serde(default)]
    pub jump_host: Option<String>,
    #[serde(default)]
    pub jump_port: Option<u16>,
    #[serde(default)]
    pub jump_user: Option<String>,
    #[serde(default)]
    pub jump_auth: Option<SshAuth>,
    #[serde(default)]
    pub folder_id: Option<String>,
    /// Optional command to run instead of requesting the standard `sftp`
    /// subsystem (e.g. `sudo /usr/lib/openssh/sftp-server`) so the server side
    /// runs elevated. Empty/None = standard subsystem.
    #[serde(default)]
    pub sftp_command: Option<String>,
    /// File protocol: "sftp" (default, over SSH) or "ftp".
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub protocol: Option<String>,
    /// FTP only: "none" | "explicit" (AUTH TLS) | "implicit" (FTPS, port 990).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub ftp_security: Option<String>,
    /// FTP only: active mode (PORT) instead of the default passive (PASV).
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub ftp_active: bool,
    /// FTP only: accept a self-signed / untrusted TLS certificate.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub ftp_insecure_tls: bool,
    #[serde(default, flatten)]
    pub pre: crate::preconnect::PreConnect,
    /// Free-form labels (prod, staging, client name…) for filtering the sidebar.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub tags: Vec<String>,
}

/// A saved SSH tunnel: SSH credentials plus the remote target to forward.
#[derive(Serialize, Deserialize, Clone, Debug, Default)]
pub struct TunnelProfile {
    pub id: String,
    pub name: String,
    /// When set, forward through this saved SSH host instead of the inline
    /// host/user/auth below (which are then just a cached copy for display).
    #[serde(default)]
    pub ssh_profile_id: Option<String>,
    pub host: String,
    pub port: u16,
    pub user: String,
    #[serde(default)]
    pub auth: SshAuth,
    #[serde(default)]
    pub jump_profile_id: Option<String>,
    #[serde(default)]
    pub jump_host: Option<String>,
    #[serde(default)]
    pub jump_port: Option<u16>,
    #[serde(default)]
    pub jump_user: Option<String>,
    #[serde(default)]
    pub jump_auth: Option<SshAuth>,
    pub remote_host: String,
    pub remote_port: u16,
    #[serde(default)]
    pub local_port: Option<u16>,
    /// Forwarding mode: "local" (-L, default) | "dynamic" (-D SOCKS) |
    /// "remote" (-R). Optional so profiles saved before modes existed load
    /// unchanged (the frontend treats None as "local").
    #[serde(default)]
    pub mode: Option<String>,
    #[serde(default)]
    pub folder_id: Option<String>,
    /// Free-form labels (prod, staging, client name…) for filtering the sidebar.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub tags: Vec<String>,
}

/// A saved Remote Desktop (RDP) connection, shown in an embedded pane (rdp.rs).
/// The password (`rdp:<id>:password`) and RD Gateway password
/// (`rdp:<id>:gateway_password`) live in the keychain, never in this file.
#[derive(Serialize, Deserialize, Clone, Debug, Default)]
pub struct RdpProfile {
    pub id: String,
    pub name: String,
    pub host: String,
    #[serde(default = "default_rdp_port")]
    pub port: u16,
    #[serde(default)]
    pub user: String,
    /// Windows domain (NetBIOS or DNS); blank for a local account.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub domain: Option<String>,
    /// Reach the host through a local port forward over this saved SSH host.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub via_ssh_profile_id: Option<String>,
    /// RD Gateway (MS-TSGU) endpoint, e.g. `rdg.example.com` or `rdg.example.com:443`.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub gateway_host: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub gateway_user: Option<String>,
    /// Sign in to the gateway with the server's own credentials (default true).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub gateway_same_creds: Option<bool>,
    /// "fit" (follow the pane, default) or a fixed "WIDTHxHEIGHT".
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub resolution: Option<String>,
    /// Remote desktop scale in percent (100–500); None follows the device.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub scale: Option<u32>,
    /// Desktop at this screen's physical pixels (sharper on Retina/HiDPI, but
    /// 4× the pixels to send and draw). Default: the pane's logical size.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub sharp: Option<bool>,
    /// Share text through the clipboard (default true).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub clipboard: Option<bool>,
    /// Connect to the console / admin session (`mstsc /admin`).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub admin_session: Option<bool>,
    /// Play the remote computer's sound here (default false).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub audio: Option<bool>,
    /// How keys are sent: "scancode" (key positions, default) or "unicode"
    /// (the characters typed here, whatever layout the remote uses).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub keyboard: Option<String>,
    /// Windows keyboard layout announced for the session, as a hex id
    /// ("040c"); None leaves the choice to the remote computer.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub keyboard_layout: Option<String>,
    /// Kerberos: a KDC proxy URL (`https://kdc.example.com/KdcProxy`); None = NTLM/Negotiate.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub kdc_proxy: Option<String>,
    #[serde(default)]
    pub folder_id: Option<String>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub tags: Vec<String>,
}

fn default_rdp_port() -> u16 {
    3389
}

/// A saved VNC connection (vnc.rs). The password (`vnc:<id>:password`) lives
/// in the keychain. `user` is only for macOS Screen Sharing (Apple Remote
/// Desktop sign-in with a Mac account); plain VNC servers use the password alone.
#[derive(Serialize, Deserialize, Clone, Debug, Default)]
pub struct VncProfile {
    pub id: String,
    pub name: String,
    pub host: String,
    #[serde(default = "default_vnc_port")]
    pub port: u16,
    #[serde(default)]
    pub user: String,
    /// Reach the host through a local port forward over this saved SSH host
    /// (VNC itself is unencrypted).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub via_ssh_profile_id: Option<String>,
    /// "server" (keep the server's size, default) or "fit" (ask the server to
    /// follow the pane; only servers with ExtendedDesktopSize can).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub resolution: Option<String>,
    /// Share text through the clipboard (default true).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub clipboard: Option<bool>,
    /// Watch only: no keyboard or mouse input is sent.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub view_only: Option<bool>,
    /// Picture quality: "low", "medium" (default), "high" (JPEG at those
    /// levels for photos and video) or "lossless" (no JPEG).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub quality: Option<String>,
    /// How keys are sent: "unicode" (the characters typed here, default) or
    /// "scancode" (key positions: the remote layout decides).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub keyboard: Option<String>,
    /// Leave other viewers connected (default true).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub shared: Option<bool>,
    #[serde(default)]
    pub folder_id: Option<String>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub tags: Vec<String>,
}

fn default_vnc_port() -> u16 {
    5900
}

#[derive(Serialize, Deserialize, Clone, Debug, Default)]
pub struct ProfileStore {
    #[serde(default)]
    pub ssh: Vec<SshProfile>,
    #[serde(default)]
    pub db: Vec<DbProfile>,
    #[serde(default)]
    pub sftp: Vec<SftpProfile>,
    #[serde(default)]
    pub tunnel: Vec<TunnelProfile>,
    #[serde(default)]
    pub folders: Vec<Folder>,
    #[serde(default)]
    pub queries: Vec<SavedQuery>,
    #[serde(default)]
    pub notes: Vec<Note>,
    /// HTTP API pane: saved request collections (folder/request tree in `data`).
    #[serde(default)]
    pub api_collections: Vec<ApiCollection>,
    /// HTTP API pane: environments of `{{variables}}`. Secret values live in
    /// the keychain (`apienv:<env id>:<key>`), never in this file.
    #[serde(default)]
    pub api_envs: Vec<ApiEnv>,
    /// Remote Desktop (RDP) connections.
    #[serde(default)]
    pub rdp: Vec<RdpProfile>,
    /// VNC connections.
    #[serde(default)]
    pub vnc: Vec<VncProfile>,
    /// Whiteboard drawings, listed in the sidebar like connections.
    #[serde(default)]
    pub drawings: Vec<Drawing>,
}

/// A whiteboard drawing. `scene` is an Excalidraw-format document
/// (`{ type: "excalidraw", version, elements, appState, files }`) owned by
/// the frontend, so `.excalidraw` files import/export without conversion.
#[derive(Serialize, Deserialize, Clone, Debug, Default)]
pub struct Drawing {
    pub id: String,
    #[serde(default)]
    pub name: String,
    #[serde(default)]
    pub scene: serde_json::Value,
    /// Epoch milliseconds of the last edit. Sync keeps the newer copy.
    #[serde(default)]
    pub updated_at: i64,
    #[serde(default)]
    pub folder_id: Option<String>,
    #[serde(default)]
    pub tags: Vec<String>,
}

/// A saved HTTP request collection. The tree of folders/requests is owned by
/// the frontend (`data`), so its shape can grow without a backend change.
#[derive(Serialize, Deserialize, Clone, Debug, Default)]
pub struct ApiCollection {
    pub id: String,
    #[serde(default)]
    pub name: String,
    #[serde(default)]
    pub data: serde_json::Value,
    #[serde(default)]
    pub updated_at: i64,
    /// Sidebar folder: a collection is listed as a connection.
    #[serde(default)]
    pub folder_id: Option<String>,
    #[serde(default)]
    pub tags: Vec<String>,
    /// Send this collection's requests through this SSH profile (SOCKS tunnel).
    #[serde(default)]
    pub via_ssh_profile_id: Option<String>,
}

#[derive(Serialize, Deserialize, Clone, Debug, Default)]
pub struct ApiVar {
    pub key: String,
    /// Plain value; always empty for a secret var (that's in the keychain).
    #[serde(default)]
    pub value: String,
    #[serde(default)]
    pub secret: bool,
    #[serde(default = "default_true")]
    pub enabled: bool,
}
fn default_true() -> bool {
    true
}

#[derive(Serialize, Deserialize, Clone, Debug, Default)]
pub struct ApiEnv {
    pub id: String,
    #[serde(default)]
    pub name: String,
    #[serde(default)]
    pub vars: Vec<ApiVar>,
}

/// A saved SQL snippet, scoped to a DB profile + database.
#[derive(Serialize, Deserialize, Clone, Debug, Default)]
pub struct SavedQuery {
    pub id: String,
    pub name: String,
    pub sql: String,
    #[serde(default)]
    pub db_profile_id: Option<String>,
    #[serde(default)]
    pub database: Option<String>,
}

/// A free-form Markdown note shown in the sidebar.
#[derive(Serialize, Deserialize, Clone, Debug, Default)]
pub struct Note {
    pub id: String,
    #[serde(default)]
    pub title: String,
    #[serde(default)]
    pub body: String,
    /// Epoch milliseconds of the last edit; used to sort most-recent first.
    #[serde(default)]
    pub updated_at: i64,
}

fn store_path(app: &AppHandle) -> Result<PathBuf, String> {
    let dir = app
        .path()
        .app_data_dir()
        .map_err(|e| format!("no app data dir: {e}"))?;
    fs::create_dir_all(&dir).map_err(|e| format!("create data dir: {e}"))?;
    Ok(dir.join("profiles.json"))
}

/// The saved profile store (read-only use from other modules).
pub fn profile_store(app: &AppHandle) -> Result<ProfileStore, String> {
    read_store(app)
}

/// The jump host of an SSH profile as `ssh::JumpHost` JSON (mirrors the
/// frontend's `resolveJump`): another saved profile, or the inline jump fields.
pub fn jump_param(store: &ProfileStore, p: &SshProfile) -> Option<serde_json::Value> {
    let nested = p.jump_mode.as_deref() == Some("nested");
    if let Some(jid) = p.jump_profile_id.as_deref().filter(|s| !s.is_empty()) {
        if let Some(j) = store.ssh.iter().find(|s| s.id == jid) {
            return Some(serde_json::json!({
                "host": j.host, "port": j.port, "user": j.user, "auth": j.auth,
                "profile_id": j.id, "nested": nested,
            }));
        }
    }
    let host = p.jump_host.as_deref().map(str::trim).filter(|h| !h.is_empty())?;
    Some(serde_json::json!({
        "host": host,
        "port": p.jump_port.unwrap_or(22),
        "user": p.jump_user.clone().unwrap_or_default(),
        "auth": p.jump_auth.clone().unwrap_or_default(),
        "profile_id": format!("{}~jump", p.id),
        "nested": nested,
    }))
}

fn read_store(app: &AppHandle) -> Result<ProfileStore, String> {
    let path = store_path(app)?;
    if !path.exists() {
        return Ok(ProfileStore::default());
    }
    let raw = fs::read_to_string(&path).map_err(|e| format!("read profiles: {e}"))?;
    serde_json::from_str(&raw).map_err(|e| format!("parse profiles: {e}"))
}

/// The "before connecting" steps of a saved SSH or SFTP profile, if it has any.
pub(crate) fn preconnect_for(app: &AppHandle, id: &str) -> Option<crate::preconnect::PreConnect> {
    let store = read_store(app).ok()?;
    let pre = store
        .ssh
        .iter()
        .find(|p| p.id == id)
        .map(|p| p.pre.clone())
        .or_else(|| store.sftp.iter().find(|p| p.id == id).map(|p| p.pre.clone()))?;
    (!pre.is_empty()).then_some(pre)
}

/// SPA keys saved for an SSH/SFTP profile (keychain slots spa_key / spa_hmac_key).
pub(crate) fn spa_keys_for(id: &str) -> crate::preconnect::SpaKeys {
    crate::preconnect::SpaKeys {
        key: get_secret("ssh", id, "spa_key").ok().flatten().filter(|v| !v.is_empty()),
        hmac_key: get_secret("ssh", id, "spa_hmac_key").ok().flatten().filter(|v| !v.is_empty()),
    }
}

/// Store the SPA keys: Some("") clears, None leaves the saved one untouched.
fn store_spa_keys(id: &str, spa_key: Option<String>, spa_hmac_key: Option<String>) -> Result<(), String> {
    if let Some(k) = spa_key {
        set_secret("ssh", id, "spa_key", Some(&k))?;
    }
    if let Some(k) = spa_hmac_key {
        set_secret("ssh", id, "spa_hmac_key", Some(&k))?;
    }
    Ok(())
}

fn write_store(app: &AppHandle, store: &ProfileStore) -> Result<(), String> {
    let path = store_path(app)?;
    let raw = serde_json::to_string_pretty(store).map_err(|e| format!("serialize: {e}"))?;
    fs::write(&path, raw).map_err(|e| format!("write profiles: {e}"))
}

// ---- Keychain helpers -------------------------------------------------------

fn keychain_account(kind: &str, id: &str, slot: &str) -> String {
    format!("{kind}:{id}:{slot}")
}

/// The platform credential store, registered once as keyring-core's default.
#[cfg(not(target_os = "android"))]
fn keychain_entry(account: &str) -> Result<keyring_core::Entry, String> {
    use std::sync::LazyLock;
    static STORE: LazyLock<Result<(), String>> = LazyLock::new(|| {
        #[cfg(target_os = "macos")]
        let store = apple_native_keyring_store::keychain::Store::new();
        #[cfg(target_os = "ios")]
        let store = apple_native_keyring_store::protected::Store::new();
        #[cfg(target_os = "windows")]
        let store = windows_native_keyring_store::Store::new();
        #[cfg(all(unix, not(any(target_os = "macos", target_os = "ios"))))]
        let store = dbus_secret_service_keyring_store::Store::new();
        keyring_core::set_default_store(store.map_err(|e| format!("keychain store: {e}"))?);
        Ok(())
    });
    STORE.clone()?;
    keyring_core::Entry::new(KEYCHAIN_SERVICE, account).map_err(|e| format!("keychain: {e}"))
}

/// Store a secret by its full keychain account string, or delete when None.
fn set_secret_raw(account: &str, value: Option<&str>) -> Result<(), String> {
    #[cfg(not(target_os = "android"))]
    {
        let entry = keychain_entry(account)?;
        match value {
            Some(v) if !v.is_empty() => {
                entry.set_password(v).map_err(|e| format!("keychain set: {e}"))
            }
            _ => match entry.delete_credential() {
                Ok(_) | Err(keyring_core::Error::NoEntry) => Ok(()),
                Err(e) => Err(format!("keychain delete: {e}")),
            },
        }
    }
    #[cfg(target_os = "android")]
    {
        android_secrets::set(account, value.filter(|v| !v.is_empty()))
    }
}

/// Read a secret by its full keychain account string.
fn get_secret_raw(account: &str) -> Result<Option<String>, String> {
    #[cfg(not(target_os = "android"))]
    {
        let entry = keychain_entry(account)?;
        match entry.get_password() {
            Ok(p) => Ok(Some(p)),
            Err(keyring_core::Error::NoEntry) => Ok(None),
            Err(e) => Err(format!("keychain get: {e}")),
        }
    }
    #[cfg(target_os = "android")]
    {
        android_secrets::get(account)
    }
}

/// Store a secret, or delete it when `value` is None.
pub fn set_secret(kind: &str, id: &str, slot: &str, value: Option<&str>) -> Result<(), String> {
    set_secret_raw(&keychain_account(kind, id, slot), value)
}

pub fn get_secret(kind: &str, id: &str, slot: &str) -> Result<Option<String>, String> {
    get_secret_raw(&keychain_account(kind, id, slot))
}

/// Android has no `keyring` backend, so secrets live in a file in the app's
/// private data dir — encrypted with AES-256-GCM under a hardware-backed key
/// held in the Android Keystore (the key is non-extractable, so the file is
/// unreadable even on a rooted device). The Keystore work is done by the
/// `SecretCrypto` Kotlin helper, reached over JNI. Initialized at startup with
/// the data-dir path (see lib.rs setup).
#[cfg(target_os = "android")]
pub(crate) mod android_secrets {
    use std::collections::BTreeMap;
    use std::path::PathBuf;
    use std::sync::{Mutex, OnceLock};

    static DIR: OnceLock<PathBuf> = OnceLock::new();
    static LOCK: Mutex<()> = Mutex::new(());
    /// JavaVM captured at library-load time in [`JNI_OnLoad`]. Needed to reach
    /// the `SecretCrypto` Kotlin helper from any thread.
    /// `SecretCrypto` class, resolved + cached in [`JNI_OnLoad`]. A natively-
    /// attached thread's `FindClass` uses the system class loader and can't see
    /// app classes, so we must resolve it there (app class-loader context) and
    /// keep a global ref. The JavaVM itself is jni's process-wide singleton,
    /// set by `JavaVM::from_raw` in [`JNI_OnLoad`].
    static CRYPTO_CLASS: OnceLock<jni::objects::Global<jni::objects::JClass<'static>>> =
        OnceLock::new();
    /// `LocalNetwork` (Android 17 ACCESS_LOCAL_NETWORK helper), cached the same way.
    static LOCALNET_CLASS: OnceLock<jni::objects::Global<jni::objects::JClass<'static>>> =
        OnceLock::new();
    static APPICON_CLASS: OnceLock<jni::objects::Global<jni::objects::JClass<'static>>> =
        OnceLock::new();

    /// Header on the encrypted store. Legacy plaintext `secrets.json` files lack
    /// it and are migrated to the encrypted store on first read.
    const MAGIC: &[u8] = b"BDK1";

    /// Called by the JVM when our native library is loaded (`System.loadLibrary`).
    /// tao/wry don't define this, so it's ours to capture the VM and resolve the
    /// `SecretCrypto` class against the app class loader. The Android Keystore +
    /// Cipher APIs need no Context, so the VM + class are enough.
    #[no_mangle]
    pub extern "system" fn JNI_OnLoad(
        vm: *mut jni::sys::JavaVM,
        _reserved: *mut std::ffi::c_void,
    ) -> jni::sys::jint {
        if !vm.is_null() {
            // Safety: the JVM hands us its own valid JavaVM pointer.
            let vm = unsafe { jni::JavaVM::from_raw(vm) };
            let _ = vm.attach_current_thread(|env| -> jni::errors::Result<()> {
                let class = env.find_class(jni::jni_str!("com/okdii/balaudeck/SecretCrypto"))?;
                let _ = CRYPTO_CLASS.set(env.new_global_ref(class)?);
                let class = env.find_class(jni::jni_str!("com/okdii/balaudeck/LocalNetwork"))?;
                let _ = LOCALNET_CLASS.set(env.new_global_ref(class)?);
                let class = env.find_class(jni::jni_str!("com/okdii/balaudeck/AppIcon"))?;
                let _ = APPICON_CLASS.set(env.new_global_ref(class)?);
                Ok(())
            });
        }
        jni::sys::JNI_VERSION_1_6
    }

    pub fn set_dir(dir: PathBuf) {
        let _ = DIR.set(dir);
    }
    fn dir() -> PathBuf {
        DIR.get().cloned().unwrap_or_else(std::env::temp_dir)
    }
    fn enc_path() -> PathBuf {
        dir().join("secrets.bin")
    }
    fn legacy_path() -> PathBuf {
        dir().join("secrets.json")
    }

    /// Invoke the hardware-backed `SecretCrypto` Kotlin helper over JNI.
    /// `method` is "encrypt" or "decrypt"; both take and return a `byte[]`.
    fn keystore(method: &str, input: &[u8]) -> Result<Vec<u8>, String> {
        use jni::objects::{JByteArray, JValue};
        let class = CRYPTO_CLASS.get().ok_or("SecretCrypto class not found")?;
        let vm = jni::JavaVM::singleton().map_err(|e| format!("jni vm: {e}"))?;
        // attach_current_thread pushes a local frame for the closure and turns
        // any pending Java exception (e.g. a Cipher failure) into an Err after
        // clearing it, so it can't abort the next JNI call on this thread.
        vm.attach_current_thread(|env| -> jni::errors::Result<Vec<u8>> {
            let arg = env.byte_array_from_slice(input)?;
            let out = env
                .call_static_method(
                    class,
                    jni::strings::JNIString::new(method),
                    jni::jni_sig!("([B)[B"),
                    &[JValue::Object(&arg)],
                )?
                .l()?;
            let out = env.cast_local::<JByteArray>(out)?;
            env.convert_byte_array(&out)
        })
        .map_err(|e| format!("jni {method}: {e}"))
    }

    /// Call a static `()I` method on the `LocalNetwork` Kotlin helper.
    pub fn localnet(method: &str) -> Result<i32, String> {
        let class = LOCALNET_CLASS.get().ok_or("LocalNetwork class not found")?;
        let vm = jni::JavaVM::singleton().map_err(|e| format!("jni vm: {e}"))?;
        vm.attach_current_thread(|env| -> jni::errors::Result<i32> {
            env.call_static_method(
                class,
                jni::strings::JNIString::new(method),
                jni::jni_sig!("()I"),
                &[],
            )?
            .i()
        })
        .map_err(|e| format!("jni {method}: {e}"))
    }

    /// Supporter app icons: `AppIcon.current()` → alias index, `AppIcon.set(i)` → 1/0.
    pub fn appicon_current() -> Result<i32, String> {
        let class = APPICON_CLASS.get().ok_or("AppIcon class not found")?;
        let vm = jni::JavaVM::singleton().map_err(|e| format!("jni vm: {e}"))?;
        vm.attach_current_thread(|env| -> jni::errors::Result<i32> {
            env.call_static_method(class, jni::jni_str!("current"), jni::jni_sig!("()I"), &[])?
                .i()
        })
        .map_err(|e| format!("jni AppIcon.current: {e}"))
    }
    pub fn appicon_set(index: i32) -> Result<i32, String> {
        use jni::objects::JValue;
        let class = APPICON_CLASS.get().ok_or("AppIcon class not found")?;
        let vm = jni::JavaVM::singleton().map_err(|e| format!("jni vm: {e}"))?;
        vm.attach_current_thread(|env| -> jni::errors::Result<i32> {
            env.call_static_method(class, jni::jni_str!("set"), jni::jni_sig!("(I)I"), &[JValue::Int(index)])?
                .i()
        })
        .map_err(|e| format!("jni AppIcon.set: {e}"))
    }

    fn load() -> BTreeMap<String, String> {
        // Preferred path: the encrypted store.
        if let Ok(raw) = std::fs::read(enc_path()) {
            if raw.len() > MAGIC.len() && &raw[..MAGIC.len()] == MAGIC {
                // Undecryptable (e.g. Keystore key invalidated/reset) → start
                // empty rather than crash; the user re-enters credentials.
                // The next write replaces secrets.bin, so first keep a copy of
                // the unreadable file: if the cause was a bug (say a JNI
                // regression) rather than a lost key, the secrets can still be
                // recovered by a fixed build.
                let map = keystore("decrypt", &raw[MAGIC.len()..])
                    .ok()
                    .and_then(|p| serde_json::from_slice(&p).ok());
                if map.is_none() {
                    let bak = dir().join("secrets.bin.unreadable");
                    if !bak.exists() {
                        let _ = std::fs::write(&bak, &raw);
                    }
                }
                return map.unwrap_or_default();
            }
        }
        // Legacy plaintext store: migrate into the encrypted store, then delete
        // the plaintext copy. If encryption fails, keep plaintext so nothing is
        // lost — migration is retried on the next write.
        if let Ok(bytes) = std::fs::read(legacy_path()) {
            if let Ok(map) = serde_json::from_slice::<BTreeMap<String, String>>(&bytes) {
                if save(&map).is_ok() {
                    let _ = std::fs::remove_file(legacy_path());
                }
                return map;
            }
        }
        BTreeMap::new()
    }

    fn save(map: &BTreeMap<String, String>) -> Result<(), String> {
        let json = serde_json::to_vec(map).map_err(|e| e.to_string())?;
        let enc = keystore("encrypt", &json)?;
        let p = enc_path();
        if let Some(d) = p.parent() {
            let _ = std::fs::create_dir_all(d);
        }
        let mut out = Vec::with_capacity(MAGIC.len() + enc.len());
        out.extend_from_slice(MAGIC);
        out.extend_from_slice(&enc);
        std::fs::write(&p, out).map_err(|e| format!("write secrets: {e}"))
    }

    pub fn set(account: &str, value: Option<&str>) -> Result<(), String> {
        let _g = LOCK.lock().unwrap();
        let mut map = load();
        match value {
            Some(v) => {
                map.insert(account.to_string(), v.to_string());
            }
            None => {
                map.remove(account);
            }
        }
        save(&map)
    }
    pub fn get(account: &str) -> Result<Option<String>, String> {
        let _g = LOCK.lock().unwrap();
        Ok(load().get(account).cloned())
    }
}

/// Point the Android secret store at the app data dir. No-op elsewhere.
#[cfg(target_os = "android")]
pub fn init_secret_store(app: &AppHandle) {
    if let Ok(dir) = app.path().app_data_dir() {
        let _ = fs::create_dir_all(&dir);
        android_secrets::set_dir(dir);
    }
}
#[cfg(not(target_os = "android"))]
pub fn init_secret_store(_app: &AppHandle) {}

fn delete_all_secrets(kind: &str, id: &str, slots: &[&str]) {
    for slot in slots {
        let _ = set_secret(kind, id, slot, None);
    }
}

/// Synthetic keychain owner for a profile's inline (manual) jump-host secrets,
/// kept separate from the profile's own credentials.
fn jump_owner(id: &str) -> String {
    format!("{id}~jump")
}

/// Write the password/key/passphrase trio under (kind, owner). Each `Some`
/// value is stored (an empty string clears it); `None` leaves it untouched.
fn store_secrets(
    kind: &str,
    owner: &str,
    password: Option<String>,
    key: Option<String>,
    passphrase: Option<String>,
) -> Result<(), String> {
    if let Some(p) = password {
        set_secret(kind, owner, "password", Some(&p))?;
    }
    if let Some(k) = key {
        // A certificate on its own (added to a saved profile without re-pasting
        // the key) joins the stored private key instead of replacing it.
        let (pk, cert) = crate::ssh::split_key_cert(&k);
        let k = match (pk.is_empty(), cert) {
            (true, Some(cert)) => match get_secret(kind, owner, "key") {
                Ok(Some(existing)) => {
                    let (old_pk, _) = crate::ssh::split_key_cert(&existing);
                    if old_pk.is_empty() { cert } else { format!("{}\n{cert}\n", old_pk.trim_end()) }
                }
                _ => cert,
            },
            _ => k,
        };
        set_secret(kind, owner, "key", Some(&k))?;
    }
    if let Some(pp) = passphrase {
        set_secret(kind, owner, "passphrase", Some(&pp))?;
    }
    Ok(())
}

// ---- Commands ---------------------------------------------------------------

#[tauri::command]
pub fn profiles_load(app: AppHandle) -> Result<ProfileStore, String> {
    read_store(&app)
}

/// Whether a non-empty secret is stored for (kind, id, slot). Lets the UI show a
/// "saved" hint for a never-prefilled field without exposing the value itself.
#[tauri::command]
pub fn secret_exists(kind: String, id: String, slot: String) -> bool {
    matches!(get_secret(&kind, &id, &slot), Ok(Some(v)) if !v.is_empty())
}

/// Android 17 local-network permission: 0 = not applicable (other platforms,
/// Android 16 or older), 1 = granted, 2 = denied. `action` is "status",
/// "request" (system dialog; 0 back = Android won't ask again) or "openSettings".
#[tauri::command]
pub fn local_network(action: String) -> i32 {
    #[cfg(target_os = "android")]
    {
        if matches!(action.as_str(), "status" | "request" | "openSettings") {
            return android_secrets::localnet(&action).unwrap_or(0);
        }
        0
    }
    #[cfg(not(target_os = "android"))]
    {
        let _ = action;
        0
    }
}

/// Read a local text file (used to import a private key file picked via dialog).
#[tauri::command]
pub fn read_text_file(path: String) -> Result<String, String> {
    fs::read_to_string(&path).map_err(|e| format!("read file: {e}"))
}

/// Upsert an SSH profile. `password`/`key`/`passphrase` are optional secrets:
/// `Some("")` clears, `None` leaves an existing secret untouched.
#[tauri::command]
pub fn ssh_profile_save(
    app: AppHandle,
    mut profile: SshProfile,
    password: Option<String>,
    key: Option<String>,
    passphrase: Option<String>,
    jump_password: Option<String>,
    jump_key: Option<String>,
    jump_passphrase: Option<String>,
    escalate_password: Option<String>,
    spa_key: Option<String>,
    spa_hmac_key: Option<String>,
) -> Result<SshProfile, String> {
    if profile.id.is_empty() {
        profile.id = uuid::Uuid::new_v4().to_string();
    }
    let mut store = read_store(&app)?;
    if let Some(existing) = store.ssh.iter_mut().find(|p| p.id == profile.id) {
        *existing = profile.clone();
    } else {
        store.ssh.push(profile.clone());
    }
    write_store(&app, &store)?;

    store_secrets("ssh", &profile.id, password, key, passphrase)?;
    store_spa_keys(&profile.id, spa_key, spa_hmac_key)?;
    store_secrets(
        "ssh",
        &jump_owner(&profile.id),
        jump_password,
        jump_key,
        jump_passphrase,
    )?;
    // Escalation password (after-login `sudo su -` etc.): Some("") clears, None
    // leaves any saved one untouched — same convention as the credential trio.
    if let Some(ep) = escalate_password {
        set_secret("ssh", &profile.id, "escalate_password", Some(&ep))?;
    }
    Ok(profile)
}

#[tauri::command]
pub fn ssh_profile_delete(app: AppHandle, id: String) -> Result<(), String> {
    let mut store = read_store(&app)?;
    store.ssh.retain(|p| p.id != id);
    write_store(&app, &store)?;
    delete_all_secrets("ssh", &id, &["password", "key", "passphrase", "escalate_password", "spa_key", "spa_hmac_key"]);
    delete_all_secrets("ssh", &jump_owner(&id), &["password", "key", "passphrase"]);
    Ok(())
}

#[tauri::command]
pub fn db_profile_save(
    app: AppHandle,
    mut profile: DbProfile,
    password: Option<String>,
    ssl_key: Option<String>,
) -> Result<DbProfile, String> {
    if profile.id.is_empty() {
        profile.id = uuid::Uuid::new_v4().to_string();
    }
    let mut store = read_store(&app)?;
    if let Some(existing) = store.db.iter_mut().find(|p| p.id == profile.id) {
        *existing = profile.clone();
    } else {
        store.db.push(profile.clone());
    }
    write_store(&app, &store)?;

    if let Some(p) = password {
        set_secret("db", &profile.id, "password", Some(&p))?;
    }
    // Some("") removes the stored client key; None leaves it unchanged.
    if let Some(k) = ssl_key {
        let k = k.trim();
        set_secret("db", &profile.id, "ssl_key", if k.is_empty() { None } else { Some(k) })?;
    }
    Ok(profile)
}

#[tauri::command]
pub fn db_profile_delete(app: AppHandle, id: String) -> Result<(), String> {
    let mut store = read_store(&app)?;
    store.db.retain(|p| p.id != id);
    write_store(&app, &store)?;
    delete_all_secrets("db", &id, &["password", "ssl_key"]);
    Ok(())
}

/// Upsert an SFTP profile. Secrets are stored under the "ssh" keychain kind so
/// the shared SSH connect path (`resolve_secret`) finds them via `profile_id`.
#[tauri::command]
pub fn sftp_profile_save(
    app: AppHandle,
    mut profile: SftpProfile,
    password: Option<String>,
    key: Option<String>,
    passphrase: Option<String>,
    jump_password: Option<String>,
    jump_key: Option<String>,
    jump_passphrase: Option<String>,
    // When set and no inline secret is given, copy credentials from this SSH
    // profile's keychain entry, so an SFTP profile based on a saved SSH host
    // works without re-entering the password/key.
    copy_secret_from: Option<String>,
    // Optional sudo password for an elevated `sftp_command` (stored in the
    // keychain; None leaves any existing value untouched).
    sudo_password: Option<String>,
    spa_key: Option<String>,
    spa_hmac_key: Option<String>,
) -> Result<SftpProfile, String> {
    if profile.id.is_empty() {
        profile.id = uuid::Uuid::new_v4().to_string();
    }
    let mut store = read_store(&app)?;
    if let Some(existing) = store.sftp.iter_mut().find(|p| p.id == profile.id) {
        *existing = profile.clone();
    } else {
        store.sftp.push(profile.clone());
    }
    write_store(&app, &store)?;

    let has_inline = password.is_some() || key.is_some() || passphrase.is_some();
    store_secrets("ssh", &profile.id, password, key, passphrase)?;
    store_spa_keys(&profile.id, spa_key, spa_hmac_key)?;
    if let Some(sp) = &sudo_password {
        if !sp.is_empty() {
            set_secret("ssh", &profile.id, "sudo_password", Some(sp))?;
        }
    }
    store_secrets(
        "ssh",
        &jump_owner(&profile.id),
        jump_password,
        jump_key,
        jump_passphrase,
    )?;
    if let Some(src) = copy_secret_from {
        if !has_inline && src != profile.id {
            for slot in ["password", "key", "passphrase"] {
                if let Ok(Some(v)) = get_secret("ssh", &src, slot) {
                    let _ = set_secret("ssh", &profile.id, slot, Some(&v));
                }
            }
        }
    }
    Ok(profile)
}

#[tauri::command]
pub fn sftp_profile_delete(app: AppHandle, id: String) -> Result<(), String> {
    let mut store = read_store(&app)?;
    store.sftp.retain(|p| p.id != id);
    write_store(&app, &store)?;
    delete_all_secrets("ssh", &id, &["password", "key", "passphrase", "sudo_password", "spa_key", "spa_hmac_key"]);
    delete_all_secrets("ssh", &jump_owner(&id), &["password", "key", "passphrase"]);
    Ok(())
}

/// Upsert a tunnel profile. Like SFTP, secrets live under the "ssh" keychain kind.
#[tauri::command]
pub fn tunnel_profile_save(
    app: AppHandle,
    mut profile: TunnelProfile,
    password: Option<String>,
    key: Option<String>,
    passphrase: Option<String>,
    jump_password: Option<String>,
    jump_key: Option<String>,
    jump_passphrase: Option<String>,
) -> Result<TunnelProfile, String> {
    if profile.id.is_empty() {
        profile.id = uuid::Uuid::new_v4().to_string();
    }
    let mut store = read_store(&app)?;
    if let Some(existing) = store.tunnel.iter_mut().find(|p| p.id == profile.id) {
        *existing = profile.clone();
    } else {
        store.tunnel.push(profile.clone());
    }
    write_store(&app, &store)?;

    store_secrets("ssh", &profile.id, password, key, passphrase)?;
    store_secrets(
        "ssh",
        &jump_owner(&profile.id),
        jump_password,
        jump_key,
        jump_passphrase,
    )?;
    Ok(profile)
}

#[tauri::command]
pub fn tunnel_profile_delete(app: AppHandle, id: String) -> Result<(), String> {
    let mut store = read_store(&app)?;
    store.tunnel.retain(|p| p.id != id);
    write_store(&app, &store)?;
    delete_all_secrets("ssh", &id, &["password", "key", "passphrase"]);
    delete_all_secrets("ssh", &jump_owner(&id), &["password", "key", "passphrase"]);
    Ok(())
}

/// Upsert an RDP profile. `password` / `gateway_password`: Some("") removes the
/// stored secret, None leaves it unchanged.
#[tauri::command]
pub fn rdp_profile_save(
    app: AppHandle,
    mut profile: RdpProfile,
    password: Option<String>,
    gateway_password: Option<String>,
) -> Result<RdpProfile, String> {
    if profile.id.is_empty() {
        profile.id = uuid::Uuid::new_v4().to_string();
    }
    if profile.port == 0 {
        profile.port = 3389;
    }
    let mut store = read_store(&app)?;
    if let Some(existing) = store.rdp.iter_mut().find(|p| p.id == profile.id) {
        *existing = profile.clone();
    } else {
        store.rdp.push(profile.clone());
    }
    write_store(&app, &store)?;
    if let Some(p) = password {
        set_secret("rdp", &profile.id, "password", if p.is_empty() { None } else { Some(&p) })?;
    }
    if let Some(p) = gateway_password {
        set_secret("rdp", &profile.id, "gateway_password", if p.is_empty() { None } else { Some(&p) })?;
    }
    Ok(profile)
}

#[tauri::command]
pub fn rdp_profile_delete(app: AppHandle, id: String) -> Result<(), String> {
    let mut store = read_store(&app)?;
    store.rdp.retain(|p| p.id != id);
    write_store(&app, &store)?;
    delete_all_secrets("rdp", &id, &["password", "gateway_password"]);
    Ok(())
}

/// Upsert a VNC profile. `password`: Some("") removes the stored one, None
/// leaves it unchanged.
#[tauri::command]
pub fn vnc_profile_save(app: AppHandle, mut profile: VncProfile, password: Option<String>) -> Result<VncProfile, String> {
    if profile.id.is_empty() {
        profile.id = uuid::Uuid::new_v4().to_string();
    }
    if profile.port == 0 {
        profile.port = 5900;
    }
    let mut store = read_store(&app)?;
    if let Some(existing) = store.vnc.iter_mut().find(|p| p.id == profile.id) {
        *existing = profile.clone();
    } else {
        store.vnc.push(profile.clone());
    }
    write_store(&app, &store)?;
    if let Some(p) = password {
        set_secret("vnc", &profile.id, "password", if p.is_empty() { None } else { Some(&p) })?;
    }
    Ok(profile)
}

#[tauri::command]
pub fn vnc_profile_delete(app: AppHandle, id: String) -> Result<(), String> {
    let mut store = read_store(&app)?;
    store.vnc.retain(|p| p.id != id);
    write_store(&app, &store)?;
    delete_all_secrets("vnc", &id, &["password"]);
    Ok(())
}

// ---- Folders ----------------------------------------------------------------

#[tauri::command]
pub fn folder_create(app: AppHandle, name: String, kind: String) -> Result<Folder, String> {
    let folder = Folder {
        id: uuid::Uuid::new_v4().to_string(),
        name,
        kind,
        parent_id: None,
    };
    let mut store = read_store(&app)?;
    store.folders.push(folder.clone());
    write_store(&app, &store)?;
    Ok(folder)
}

#[tauri::command]
pub fn folder_rename(app: AppHandle, id: String, name: String) -> Result<(), String> {
    let mut store = read_store(&app)?;
    if let Some(f) = store.folders.iter_mut().find(|f| f.id == id) {
        f.name = name;
    }
    write_store(&app, &store)
}

/// Delete a folder; its child folders and profiles move up to its parent.
#[tauri::command]
pub fn folder_delete(app: AppHandle, id: String) -> Result<(), String> {
    let mut store = read_store(&app)?;
    let parent = store
        .folders
        .iter()
        .find(|f| f.id == id)
        .and_then(|f| f.parent_id.clone());
    store.folders.retain(|f| f.id != id);
    for f in store.folders.iter_mut() {
        if f.parent_id.as_deref() == Some(id.as_str()) {
            f.parent_id = parent.clone();
        }
    }
    for p in store.ssh.iter_mut() {
        if p.folder_id.as_deref() == Some(id.as_str()) {
            p.folder_id = parent.clone();
        }
    }
    for p in store.db.iter_mut() {
        if p.folder_id.as_deref() == Some(id.as_str()) {
            p.folder_id = parent.clone();
        }
    }
    for p in store.sftp.iter_mut() {
        if p.folder_id.as_deref() == Some(id.as_str()) {
            p.folder_id = parent.clone();
        }
    }
    for p in store.tunnel.iter_mut() {
        if p.folder_id.as_deref() == Some(id.as_str()) {
            p.folder_id = parent.clone();
        }
    }
    for p in store.rdp.iter_mut() {
        if p.folder_id.as_deref() == Some(id.as_str()) {
            p.folder_id = parent.clone();
        }
    }
    for p in store.vnc.iter_mut() {
        if p.folder_id.as_deref() == Some(id.as_str()) {
            p.folder_id = parent.clone();
        }
    }
    write_store(&app, &store)
}

/// Re-parent and/or reorder a folder. `parent_id` sets nesting (None = root);
/// `before_id` positions it just before that sibling (None = end of the group).
/// Rejects making a folder a child of itself or one of its descendants.
#[tauri::command]
pub fn folder_move(
    app: AppHandle,
    id: String,
    parent_id: Option<String>,
    before_id: Option<String>,
) -> Result<(), String> {
    let mut store = read_store(&app)?;

    // Cycle guard: parent must not be the folder itself or a descendant.
    if let Some(ref pid) = parent_id {
        if *pid == id {
            return Err("cannot nest a folder inside itself".into());
        }
        let mut cur = Some(pid.clone());
        while let Some(c) = cur {
            if c == id {
                return Err("cannot nest a folder inside its own descendant".into());
            }
            cur = store
                .folders
                .iter()
                .find(|f| f.id == c)
                .and_then(|f| f.parent_id.clone());
        }
    }

    let pos = match store.folders.iter().position(|f| f.id == id) {
        Some(p) => p,
        None => return Ok(()),
    };
    let mut folder = store.folders.remove(pos);
    folder.parent_id = parent_id;

    let insert_at = match before_id
        .as_ref()
        .and_then(|b| store.folders.iter().position(|f| &f.id == b))
    {
        Some(i) => i,
        None => store.folders.len(),
    };
    store.folders.insert(insert_at, folder);
    write_store(&app, &store)
}

/// Move a profile into a folder (or to root with `folder_id = None`).
#[tauri::command]
pub fn profile_set_folder(
    app: AppHandle,
    kind: String,
    id: String,
    folder_id: Option<String>,
) -> Result<(), String> {
    let mut store = read_store(&app)?;
    match kind.as_str() {
        "ssh" => {
            if let Some(p) = store.ssh.iter_mut().find(|p| p.id == id) {
                p.folder_id = folder_id;
            }
        }
        "sftp" => {
            if let Some(p) = store.sftp.iter_mut().find(|p| p.id == id) {
                p.folder_id = folder_id;
            }
        }
        "tunnel" => {
            if let Some(p) = store.tunnel.iter_mut().find(|p| p.id == id) {
                p.folder_id = folder_id;
            }
        }
        "api" => {
            if let Some(c) = store.api_collections.iter_mut().find(|c| c.id == id) {
                c.folder_id = folder_id;
            }
        }
        "rdp" => {
            if let Some(p) = store.rdp.iter_mut().find(|p| p.id == id) {
                p.folder_id = folder_id;
            }
        }
        "vnc" => {
            if let Some(p) = store.vnc.iter_mut().find(|p| p.id == id) {
                p.folder_id = folder_id;
            }
        }
        "drawing" => {
            if let Some(d) = store.drawings.iter_mut().find(|d| d.id == id) {
                d.folder_id = folder_id;
            }
        }
        _ => {
            if let Some(p) = store.db.iter_mut().find(|p| p.id == id) {
                p.folder_id = folder_id;
            }
        }
    }
    write_store(&app, &store)
}

/// Copy one keychain secret from `from` to `to` under the same kind, if set.
fn copy_secret(kind: &str, from: &str, to: &str, slot: &str) {
    if let Ok(Some(v)) = get_secret(kind, from, slot) {
        let _ = set_secret(kind, to, slot, Some(&v));
    }
}

/// Duplicate a saved profile: clone it under a fresh id with a " copy" name in
/// the same folder, and copy its keychain secrets to the new id so the copy is
/// immediately usable. Returns the updated store.
#[tauri::command]
pub fn profile_duplicate(app: AppHandle, kind: String, id: String) -> Result<ProfileStore, String> {
    let mut store = read_store(&app)?;
    let new_id = uuid::Uuid::new_v4().to_string();
    // Credential trio shared by every kind (sftp/tunnel store theirs under the
    // "ssh" namespace, same as secret_accounts()).
    let cred = ["password", "key", "passphrase"];
    match kind.as_str() {
        "ssh" => {
            let src = store.ssh.iter().find(|p| p.id == id).ok_or("profile not found")?;
            let mut dup = src.clone();
            dup.id = new_id.clone();
            dup.name = format!("{} copy", src.name);
            store.ssh.push(dup);
            for s in cred {
                copy_secret("ssh", &id, &new_id, s);
                copy_secret("ssh", &jump_owner(&id), &jump_owner(&new_id), s);
            }
            copy_secret("ssh", &id, &new_id, "escalate_password");
            copy_secret("ssh", &id, &new_id, "spa_key");
            copy_secret("ssh", &id, &new_id, "spa_hmac_key");
        }
        "sftp" => {
            let src = store.sftp.iter().find(|p| p.id == id).ok_or("profile not found")?;
            let mut dup = src.clone();
            dup.id = new_id.clone();
            dup.name = format!("{} copy", src.name);
            store.sftp.push(dup);
            for s in cred {
                copy_secret("ssh", &id, &new_id, s);
                copy_secret("ssh", &jump_owner(&id), &jump_owner(&new_id), s);
            }
            copy_secret("ssh", &id, &new_id, "sudo_password");
            copy_secret("ssh", &id, &new_id, "spa_key");
            copy_secret("ssh", &id, &new_id, "spa_hmac_key");
        }
        "tunnel" => {
            let src = store.tunnel.iter().find(|p| p.id == id).ok_or("profile not found")?;
            let mut dup = src.clone();
            dup.id = new_id.clone();
            dup.name = format!("{} copy", src.name);
            store.tunnel.push(dup);
            for s in cred {
                copy_secret("ssh", &id, &new_id, s);
                copy_secret("ssh", &jump_owner(&id), &jump_owner(&new_id), s);
            }
        }
        "db" => {
            let src = store.db.iter().find(|p| p.id == id).ok_or("profile not found")?;
            let mut dup = src.clone();
            dup.id = new_id.clone();
            dup.name = format!("{} copy", src.name);
            store.db.push(dup);
            copy_secret("db", &id, &new_id, "password");
        }
        "rdp" => {
            let src = store.rdp.iter().find(|p| p.id == id).ok_or("profile not found")?;
            let mut dup = src.clone();
            dup.id = new_id.clone();
            dup.name = format!("{} copy", src.name);
            store.rdp.push(dup);
            copy_secret("rdp", &id, &new_id, "password");
            copy_secret("rdp", &id, &new_id, "gateway_password");
        }
        "vnc" => {
            let src = store.vnc.iter().find(|p| p.id == id).ok_or("profile not found")?;
            let mut dup = src.clone();
            dup.id = new_id.clone();
            dup.name = format!("{} copy", src.name);
            store.vnc.push(dup);
            copy_secret("vnc", &id, &new_id, "password");
        }
        "api" => {
            let src = store.api_collections.iter().find(|c| c.id == id).ok_or("collection not found")?;
            let dup = duplicate_collection(src, &new_id);
            store.api_collections.push(dup);
        }
        "drawing" => {
            let src = store.drawings.iter().find(|d| d.id == id).ok_or("drawing not found")?;
            let mut dup = src.clone();
            dup.id = new_id.clone();
            dup.name = format!("{} copy", src.name);
            dup.updated_at = std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .map(|d| d.as_millis() as i64)
                .unwrap_or(src.updated_at);
            store.drawings.push(dup);
        }
        _ => return Err(format!("unknown profile kind: {kind}")),
    }
    write_store(&app, &store)?;
    Ok(store)
}

#[tauri::command]
pub fn query_save(app: AppHandle, mut query: SavedQuery) -> Result<SavedQuery, String> {
    if query.id.is_empty() {
        query.id = uuid::Uuid::new_v4().to_string();
    }
    let mut store = read_store(&app)?;
    if let Some(existing) = store.queries.iter_mut().find(|q| q.id == query.id) {
        *existing = query.clone();
    } else {
        store.queries.push(query.clone());
    }
    write_store(&app, &store)?;
    Ok(query)
}

#[tauri::command]
pub fn query_delete(app: AppHandle, id: String) -> Result<(), String> {
    let mut store = read_store(&app)?;
    store.queries.retain(|q| q.id != id);
    write_store(&app, &store)?;
    Ok(())
}

#[tauri::command]
pub fn note_save(app: AppHandle, mut note: Note) -> Result<Note, String> {
    if note.id.is_empty() {
        note.id = uuid::Uuid::new_v4().to_string();
    }
    let mut store = read_store(&app)?;
    if let Some(existing) = store.notes.iter_mut().find(|n| n.id == note.id) {
        *existing = note.clone();
    } else {
        store.notes.push(note.clone());
    }
    write_store(&app, &store)?;
    Ok(note)
}

#[tauri::command]
pub fn api_collection_save(app: AppHandle, mut collection: ApiCollection) -> Result<ApiCollection, String> {
    if collection.id.is_empty() {
        collection.id = uuid::Uuid::new_v4().to_string();
    }
    let mut store = read_store(&app)?;
    if let Some(existing) = store.api_collections.iter_mut().find(|c| c.id == collection.id) {
        // Drop keychain entries no longer referenced (deleted request/folder).
        let now = kc_refs(&collection.data);
        for (owner, field) in kc_refs(&existing.data).difference(&now) {
            let _ = set_secret("apireq", owner, field, None);
        }
        *existing = collection.clone();
    } else {
        store.api_collections.push(collection.clone());
    }
    write_store(&app, &store)?;
    Ok(collection)
}

#[tauri::command]
pub fn api_collection_delete(app: AppHandle, id: String) -> Result<(), String> {
    let mut store = read_store(&app)?;
    if let Some(c) = store.api_collections.iter().find(|c| c.id == id) {
        for (owner, field) in kc_refs(&c.data) {
            let _ = set_secret("apireq", &owner, &field, None);
        }
    }
    store.api_collections.retain(|c| c.id != id);
    write_store(&app, &store)
}

/// Create (empty id) or replace a drawing. Returns the saved drawing so the
/// frontend can patch its copy of the store without a full reload.
#[tauri::command]
pub fn drawing_save(app: AppHandle, mut drawing: Drawing) -> Result<Drawing, String> {
    if drawing.id.is_empty() {
        drawing.id = uuid::Uuid::new_v4().to_string();
    }
    let mut store = read_store(&app)?;
    if let Some(existing) = store.drawings.iter_mut().find(|d| d.id == drawing.id) {
        *existing = drawing.clone();
    } else {
        store.drawings.push(drawing.clone());
    }
    write_store(&app, &store)?;
    Ok(drawing)
}

#[tauri::command]
pub fn drawing_delete(app: AppHandle, id: String) -> Result<(), String> {
    let mut store = read_store(&app)?;
    store.drawings.retain(|d| d.id != id);
    write_store(&app, &store)
}

/// Merge drawings by id, keeping whichever copy was edited last: a device that
/// pushes an older backup must not overwrite a newer drawing.
fn merge_drawings(dst: &mut Vec<Drawing>, src: Vec<Drawing>) -> usize {
    let mut n = 0;
    for d in src {
        match dst.iter_mut().find(|x| x.id == d.id) {
            Some(cur) => {
                if d.updated_at >= cur.updated_at {
                    *cur = d;
                    n += 1;
                }
            }
            None => {
                dst.push(d);
                n += 1;
            }
        }
    }
    n
}

/// Copy of a collection under `new_id`: every request/folder gets a fresh id and
/// keychain-backed auth secrets are copied to the new owners, so deleting
/// either collection never removes the other's secrets.
fn duplicate_collection(src: &ApiCollection, new_id: &str) -> ApiCollection {
    let mut ids = std::collections::HashMap::new();
    ids.insert(src.id.clone(), new_id.to_string());
    fn collect(v: &serde_json::Value, ids: &mut std::collections::HashMap<String, String>) {
        match v {
            serde_json::Value::Object(m) => {
                if let (Some(serde_json::Value::String(id)), Some(serde_json::Value::String(t))) = (m.get("id"), m.get("type")) {
                    if t == "request" || t == "folder" {
                        ids.insert(id.clone(), uuid::Uuid::new_v4().to_string());
                    }
                }
                m.values().for_each(|x| collect(x, ids));
            }
            serde_json::Value::Array(a) => a.iter().for_each(|x| collect(x, ids)),
            _ => {}
        }
    }
    collect(&src.data, &mut ids);
    for (owner, field) in kc_refs(&src.data) {
        if let Some(n) = ids.get(&owner) {
            copy_secret("apireq", &owner, n, &field);
        }
    }
    fn remap(v: &mut serde_json::Value, ids: &std::collections::HashMap<String, String>) {
        match v {
            serde_json::Value::String(s) => {
                if s.contains("{{$kc:") {
                    for (o, n) in ids {
                        let from = format!("{{{{$kc:{o}:");
                        if s.contains(&from) {
                            *s = s.replace(&from, &format!("{{{{$kc:{n}:"));
                        }
                    }
                }
            }
            serde_json::Value::Object(m) => {
                for (k, x) in m.iter_mut() {
                    // Node ids, and the login-auth pointer to a saved request.
                    if k == "id" || k == "request_id" {
                        if let serde_json::Value::String(s) = x {
                            if let Some(n) = ids.get(s.as_str()) {
                                *s = n.clone();
                                continue;
                            }
                        }
                    }
                    remap(x, ids);
                }
            }
            serde_json::Value::Array(a) => a.iter_mut().for_each(|x| remap(x, ids)),
            _ => {}
        }
    }
    let mut data = src.data.clone();
    remap(&mut data, &ids);
    ApiCollection {
        id: new_id.to_string(),
        name: format!("{} copy", src.name),
        data,
        updated_at: src.updated_at,
        folder_id: src.folder_id.clone(),
        tags: src.tags.clone(),
        via_ssh_profile_id: src.via_ssh_profile_id.clone(),
    }
}

/// Every `{{$kc:<owner>:<field>}}` keychain reference in a collection tree.
fn kc_refs(v: &serde_json::Value) -> std::collections::BTreeSet<(String, String)> {
    let mut out = std::collections::BTreeSet::new();
    fn walk(v: &serde_json::Value, out: &mut std::collections::BTreeSet<(String, String)>) {
        match v {
            serde_json::Value::String(s) => {
                let mut rest = s.as_str();
                while let Some(i) = rest.find("{{$kc:") {
                    let after = &rest[i + 6..];
                    let Some(end) = after.find("}}") else { break };
                    if let Some((o, f)) = after[..end].split_once(':') {
                        out.insert((o.to_string(), f.to_string()));
                    }
                    rest = &after[end + 2..];
                }
            }
            serde_json::Value::Array(a) => a.iter().for_each(|x| walk(x, out)),
            serde_json::Value::Object(m) => m.values().for_each(|x| walk(x, out)),
            _ => {}
        }
    }
    walk(v, &mut out);
    out
}

/// Store a literal secret typed into a saved request's/folder's auth. The UI
/// then keeps only the `{{$kc:<owner>:<field>}}` reference.
#[tauri::command]
pub fn api_secret_set(owner: String, field: String, value: String) -> Result<String, String> {
    if owner.is_empty() || field.is_empty() || owner.contains(':') || field.contains(':') {
        return Err("invalid secret slot".into());
    }
    set_secret("apireq", &owner, &field, Some(&value))?;
    Ok(format!("{{{{$kc:{owner}:{field}}}}}"))
}

/// Upsert an environment. `secrets` maps a secret var's key to its new value
/// (`""` clears it); secret vars missing from the map keep their stored value.
/// Values of vars that are no longer secret (or were removed) leave the keychain.
#[tauri::command]
pub fn api_env_save(
    app: AppHandle,
    mut env: ApiEnv,
    secrets: std::collections::HashMap<String, String>,
) -> Result<ApiEnv, String> {
    if env.id.is_empty() {
        env.id = uuid::Uuid::new_v4().to_string();
    }
    let mut store = read_store(&app)?;
    let old_secret_keys: Vec<String> = store
        .api_envs
        .iter()
        .find(|e| e.id == env.id)
        .map(|e| e.vars.iter().filter(|v| v.secret).map(|v| v.key.clone()).collect())
        .unwrap_or_default();
    for v in env.vars.iter_mut() {
        if v.secret {
            if let Some(val) = secrets.get(&v.key) {
                set_secret("apienv", &env.id, &v.key, Some(val))?;
            } else if !v.value.is_empty() {
                // Was plain, now marked secret: move the value into the keychain.
                set_secret("apienv", &env.id, &v.key, Some(&v.value))?;
            }
            v.value.clear();
        }
    }
    for k in old_secret_keys {
        if !env.vars.iter().any(|v| v.secret && v.key == k) {
            let _ = set_secret("apienv", &env.id, &k, None);
        }
    }
    if let Some(existing) = store.api_envs.iter_mut().find(|e| e.id == env.id) {
        *existing = env.clone();
    } else {
        store.api_envs.push(env.clone());
    }
    write_store(&app, &store)?;
    Ok(env)
}

#[tauri::command]
pub fn api_env_delete(app: AppHandle, id: String) -> Result<(), String> {
    let mut store = read_store(&app)?;
    if let Some(env) = store.api_envs.iter().find(|e| e.id == id) {
        for v in env.vars.iter().filter(|v| v.secret) {
            let _ = set_secret("apienv", &id, &v.key, None);
        }
    }
    store.api_envs.retain(|e| e.id != id);
    write_store(&app, &store)
}

/// Set one variable (e.g. a value extracted from a response). Creates the var
/// if missing; a secret var's value goes to the keychain.
#[tauri::command]
pub fn api_env_set_var(app: AppHandle, env_id: String, key: String, value: String) -> Result<(), String> {
    let mut store = read_store(&app)?;
    let env = store
        .api_envs
        .iter_mut()
        .find(|e| e.id == env_id)
        .ok_or("environment not found")?;
    match env.vars.iter_mut().find(|v| v.key == key) {
        Some(v) if v.secret => set_secret("apienv", &env_id, &key, Some(&value))?,
        Some(v) => v.value = value,
        None => env.vars.push(ApiVar { key, value, secret: false, enabled: true }),
    }
    write_store(&app, &store)
}

/// Resolved variables of an environment (secrets read from the keychain), for
/// the Rust-side `{{var}}` substitution in `http_send`.
pub fn api_env_values(app: &AppHandle, env_id: &str) -> Result<(String, std::collections::HashMap<String, String>), String> {
    let store = read_store(app)?;
    let env = store
        .api_envs
        .iter()
        .find(|e| e.id == env_id)
        .ok_or("environment not found")?;
    let mut out = std::collections::HashMap::new();
    for v in env.vars.iter().filter(|v| v.enabled && !v.key.is_empty()) {
        let val = if v.secret {
            get_secret("apienv", env_id, &v.key)?.unwrap_or_default()
        } else {
            v.value.clone()
        };
        out.insert(v.key.clone(), val);
    }
    Ok((env.name.clone(), out))
}

/// The values of an environment's secret (keychain) variables — used only to
/// redact them from what is shown back to the webview.
pub fn api_env_secret_values(app: &AppHandle, env_id: &str) -> Vec<String> {
    let Ok(store) = read_store(app) else { return vec![] };
    let Some(env) = store.api_envs.iter().find(|e| e.id == env_id) else { return vec![] };
    env.vars
        .iter()
        .filter(|v| v.enabled && v.secret && !v.key.is_empty())
        .filter_map(|v| get_secret("apienv", env_id, &v.key).ok().flatten())
        .collect()
}

#[tauri::command]
pub fn note_delete(app: AppHandle, id: String) -> Result<(), String> {
    let mut store = read_store(&app)?;
    store.notes.retain(|n| n.id != id);
    write_store(&app, &store)?;
    Ok(())
}

// ---- Encrypted backup bundle (cross-device export/import) -------------------
//
// All profiles + their keychain secrets are serialized into one JSON blob,
// encrypted with AES-256-GCM under a key derived from a user passphrase via
// Argon2id, and base64-armored into a portable text string. This decouples
// sync from the per-device keychain: move the text (AirDrop / Universal
// Clipboard / Files) to another device and import it there.

const BUNDLE_MAGIC: &[u8; 4] = b"BDK1";

fn derive_key(passphrase: &str, salt: &[u8]) -> Result<[u8; 32], String> {
    let mut key = [0u8; 32];
    argon2::Argon2::default()
        .hash_password_into(passphrase.as_bytes(), salt, &mut key)
        .map_err(|e| format!("derive key: {e}"))?;
    Ok(key)
}

fn encrypt_bundle(passphrase: &str, plaintext: &[u8]) -> Result<String, String> {
    use aes_gcm::aead::{Aead, Payload};
    use aes_gcm::{Aes256Gcm, KeyInit, Nonce};
    let mut salt = [0u8; 16];
    let mut nonce = [0u8; 12];
    getrandom::fill(&mut salt).map_err(|e| format!("rng: {e}"))?;
    getrandom::fill(&mut nonce).map_err(|e| format!("rng: {e}"))?;
    let key = derive_key(passphrase, &salt)?;
    let cipher = Aes256Gcm::new_from_slice(&key).map_err(|_| "cipher init".to_string())?;
    // The header (magic + salt + nonce) is bound as associated data so any
    // tampering with it is rejected by the AEAD tag, not silently accepted.
    let mut out = Vec::with_capacity(BUNDLE_MAGIC.len() + salt.len() + nonce.len() + plaintext.len());
    out.extend_from_slice(BUNDLE_MAGIC);
    out.extend_from_slice(&salt);
    out.extend_from_slice(&nonce);
    let ct = cipher
        .encrypt(
            &Nonce::from(nonce),
            Payload {
                msg: plaintext,
                aad: &out,
            },
        )
        .map_err(|_| "encrypt failed".to_string())?;
    out.extend_from_slice(&ct);
    Ok(base64::Engine::encode(
        &base64::engine::general_purpose::STANDARD,
        out,
    ))
}

fn decrypt_bundle(passphrase: &str, armored: &str) -> Result<Vec<u8>, String> {
    use aes_gcm::aead::{Aead, Payload};
    use aes_gcm::{Aes256Gcm, KeyInit, Nonce};
    let raw = base64::Engine::decode(
        &base64::engine::general_purpose::STANDARD,
        armored.trim(),
    )
    .map_err(|_| "corrupt backup (not valid base64)".to_string())?;
    let head = BUNDLE_MAGIC.len() + 16 + 12;
    if raw.len() < head || &raw[..BUNDLE_MAGIC.len()] != BUNDLE_MAGIC {
        return Err("not a valid BalauDeck backup file".into());
    }
    let salt = &raw[BUNDLE_MAGIC.len()..BUNDLE_MAGIC.len() + 16];
    let nonce = &raw[BUNDLE_MAGIC.len() + 16..head];
    let ct = &raw[head..];
    let key = derive_key(passphrase, salt)?;
    let cipher = Aes256Gcm::new_from_slice(&key).map_err(|_| "cipher init".to_string())?;
    cipher
        .decrypt(
            &Nonce::try_from(nonce).map_err(|_| "bad nonce".to_string())?,
            Payload {
                msg: ct,
                aad: &raw[..head],
            },
        )
        .map_err(|_| "wrong passphrase or corrupt data".to_string())
}

/// Every keychain account that could hold a secret for the current profiles.
fn secret_accounts(store: &ProfileStore) -> Vec<String> {
    let cred = ["password", "key", "passphrase"];
    let mut a = Vec::new();
    for p in &store.ssh {
        for s in cred {
            a.push(keychain_account("ssh", &p.id, s));
        }
        a.push(keychain_account("ssh", &p.id, "escalate_password"));
        a.push(keychain_account("ssh", &p.id, "spa_key"));
        a.push(keychain_account("ssh", &p.id, "spa_hmac_key"));
        for s in cred {
            a.push(keychain_account("ssh", &jump_owner(&p.id), s));
        }
    }
    for p in &store.db {
        a.push(keychain_account("db", &p.id, "password"));
        a.push(keychain_account("db", &p.id, "ssl_key"));
    }
    for p in &store.sftp {
        for s in cred {
            a.push(keychain_account("ssh", &p.id, s));
        }
        a.push(keychain_account("ssh", &p.id, "sudo_password"));
        a.push(keychain_account("ssh", &p.id, "spa_key"));
        a.push(keychain_account("ssh", &p.id, "spa_hmac_key"));
        for s in cred {
            a.push(keychain_account("ssh", &jump_owner(&p.id), s));
        }
    }
    for p in &store.tunnel {
        for s in cred {
            a.push(keychain_account("ssh", &p.id, s));
        }
        for s in cred {
            a.push(keychain_account("ssh", &jump_owner(&p.id), s));
        }
    }
    for c in &store.api_collections {
        for (owner, field) in kc_refs(&c.data) {
            a.push(keychain_account("apireq", &owner, &field));
        }
    }
    for e in &store.api_envs {
        for v in e.vars.iter().filter(|v| v.secret) {
            a.push(keychain_account("apienv", &e.id, &v.key));
        }
    }
    for p in &store.rdp {
        a.push(keychain_account("rdp", &p.id, "password"));
        a.push(keychain_account("rdp", &p.id, "gateway_password"));
    }
    for p in &store.vnc {
        a.push(keychain_account("vnc", &p.id, "password"));
    }
    a.sort();
    a.dedup();
    a
}

#[derive(Serialize, Deserialize)]
struct Bundle {
    version: u32,
    store: ProfileStore,
    #[serde(default)]
    secrets: std::collections::BTreeMap<String, String>,
}

#[derive(Serialize, Default)]
pub struct ImportSummary {
    pub ssh: usize,
    pub db: usize,
    pub sftp: usize,
    pub tunnel: usize,
    pub folders: usize,
    pub queries: usize,
    pub notes: usize,
    /// API collections + environments.
    pub api: usize,
    /// Remote Desktop connections.
    pub rdp: usize,
    /// VNC connections.
    pub vnc: usize,
    pub drawings: usize,
    pub secrets: usize,
}

/// Merge `src` into `dst` by id (incoming wins; unseen ids are appended).
fn upsert<T, F: Fn(&T) -> &str>(dst: &mut Vec<T>, src: Vec<T>, id_of: F) -> usize {
    let mut n = 0;
    for item in src {
        let id = id_of(&item).to_string();
        if let Some(slot) = dst.iter_mut().find(|x| id_of(x) == id.as_str()) {
            *slot = item;
        } else {
            dst.push(item);
        }
        n += 1;
    }
    n
}

fn clear_if_absent(opt: &mut Option<String>, set: &std::collections::HashSet<String>) {
    if opt.as_deref().map_or(false, |v| !set.contains(v)) {
        *opt = None;
    }
}

/// Break any folder parent cycles by clearing the parent at the point a cycle
/// is detected (import bypasses `folder_move`'s cycle guard, so a malformed or
/// cross-device-merged bundle could introduce one).
fn break_folder_cycles(store: &mut ProfileStore) {
    use std::collections::{HashMap, HashSet};
    let idx: HashMap<String, usize> = store
        .folders
        .iter()
        .enumerate()
        .map(|(i, f)| (f.id.clone(), i))
        .collect();
    for start in 0..store.folders.len() {
        let mut seen: HashSet<usize> = HashSet::new();
        let mut cur = start;
        loop {
            if !seen.insert(cur) {
                store.folders[cur].parent_id = None; // edge on the cycle
                break;
            }
            match store.folders[cur].parent_id.clone() {
                Some(pid) => match idx.get(&pid) {
                    Some(&p) => cur = p,
                    None => break,
                },
                None => break,
            }
        }
    }
}

/// After a merge the store can hold references (folder_id, jump/ssh/db ids,
/// folder parents) whose targets are not present — drop those references so the
/// persisted store is always internally consistent and nothing is orphaned.
fn prune_dangling(store: &mut ProfileStore) {
    use std::collections::HashSet;
    let folder_ids: HashSet<String> = store.folders.iter().map(|f| f.id.clone()).collect();
    let ssh_ids: HashSet<String> = store.ssh.iter().map(|p| p.id.clone()).collect();
    let db_ids: HashSet<String> = store.db.iter().map(|p| p.id.clone()).collect();

    for f in store.folders.iter_mut() {
        clear_if_absent(&mut f.parent_id, &folder_ids);
    }
    for p in store.ssh.iter_mut() {
        clear_if_absent(&mut p.folder_id, &folder_ids);
        clear_if_absent(&mut p.jump_profile_id, &ssh_ids);
    }
    for p in store.db.iter_mut() {
        clear_if_absent(&mut p.folder_id, &folder_ids);
        clear_if_absent(&mut p.via_ssh_profile_id, &ssh_ids);
    }
    for d in store.drawings.iter_mut() {
        clear_if_absent(&mut d.folder_id, &folder_ids);
    }
    for c in store.api_collections.iter_mut() {
        clear_if_absent(&mut c.folder_id, &folder_ids);
        clear_if_absent(&mut c.via_ssh_profile_id, &ssh_ids);
    }
    for p in store.sftp.iter_mut() {
        clear_if_absent(&mut p.folder_id, &folder_ids);
        clear_if_absent(&mut p.jump_profile_id, &ssh_ids);
    }
    for p in store.tunnel.iter_mut() {
        clear_if_absent(&mut p.folder_id, &folder_ids);
        clear_if_absent(&mut p.jump_profile_id, &ssh_ids);
        clear_if_absent(&mut p.ssh_profile_id, &ssh_ids);
    }
    for p in store.rdp.iter_mut() {
        clear_if_absent(&mut p.folder_id, &folder_ids);
        clear_if_absent(&mut p.via_ssh_profile_id, &ssh_ids);
    }
    for p in store.vnc.iter_mut() {
        clear_if_absent(&mut p.folder_id, &folder_ids);
        clear_if_absent(&mut p.via_ssh_profile_id, &ssh_ids);
    }
    for q in store.queries.iter_mut() {
        clear_if_absent(&mut q.db_profile_id, &db_ids);
    }
    break_folder_cycles(store);
}

/// OS the app is running on ("macos" | "ios" | "android" | "windows" | "linux").
/// The frontend uses this to show file save/open only where a real filesystem
/// path is writable (desktop); mobile relies on copy/paste instead.
#[tauri::command]
pub fn current_platform() -> &'static str {
    std::env::consts::OS
}

/// Export all profiles + secrets as one encrypted, base64-armored backup string.
#[tauri::command]
pub fn connections_export(app: AppHandle, passphrase: String) -> Result<String, String> {
    let pass = passphrase.trim();
    if pass.is_empty() {
        return Err("passphrase required".into());
    }
    let store = read_store(&app)?;
    let mut secrets = std::collections::BTreeMap::new();
    for account in secret_accounts(&store) {
        if let Ok(Some(v)) = get_secret_raw(&account) {
            secrets.insert(account, v);
        }
    }
    let bundle = Bundle {
        version: 1,
        store,
        secrets,
    };
    let plain = serde_json::to_vec(&bundle).map_err(|e| format!("serialize: {e}"))?;
    encrypt_bundle(pass, &plain)
}

/// Decrypt a backup string and merge its profiles + secrets into this device.
#[tauri::command]
pub fn connections_import(
    app: AppHandle,
    passphrase: String,
    bundle: String,
) -> Result<ImportSummary, String> {
    let plain = decrypt_bundle(passphrase.trim(), &bundle)?;
    let incoming: Bundle = serde_json::from_slice(&plain)
        .map_err(|_| "invalid backup contents after decrypt".to_string())?;
    if incoming.version > 1 {
        return Err("this backup was created by a newer version of BalauDeck".into());
    }
    let mut store = read_store(&app)?;
    let mut sum = ImportSummary::default();
    sum.ssh = upsert(&mut store.ssh, incoming.store.ssh, |p| &p.id);
    sum.db = upsert(&mut store.db, incoming.store.db, |p| &p.id);
    sum.sftp = upsert(&mut store.sftp, incoming.store.sftp, |p| &p.id);
    sum.tunnel = upsert(&mut store.tunnel, incoming.store.tunnel, |p| &p.id);
    sum.folders = upsert(&mut store.folders, incoming.store.folders, |f| &f.id);
    sum.queries = upsert(&mut store.queries, incoming.store.queries, |q| &q.id);
    sum.notes = upsert(&mut store.notes, incoming.store.notes, |n| &n.id);
    sum.api = upsert(&mut store.api_collections, incoming.store.api_collections, |c| &c.id)
        + upsert(&mut store.api_envs, incoming.store.api_envs, |e| &e.id);
    sum.rdp = upsert(&mut store.rdp, incoming.store.rdp, |p| &p.id);
    sum.vnc = upsert(&mut store.vnc, incoming.store.vnc, |p| &p.id);
    sum.drawings = merge_drawings(&mut store.drawings, incoming.store.drawings);
    prune_dangling(&mut store);
    write_store(&app, &store)?;
    // Count only the secrets that actually landed, so a keychain failure shows
    // up as a smaller number rather than a falsely complete import.
    for (account, value) in incoming.secrets {
        if set_secret_raw(&account, Some(&value)).is_ok() {
            sum.secrets += 1;
        }
    }
    Ok(sum)
}

/// Write a UTF-8 text file (used to save a backup bundle on desktop).
#[tauri::command]
pub fn write_text_file(path: String, contents: String) -> Result<(), String> {
    fs::write(&path, contents).map_err(|e| format!("write file: {e}"))
}

/// List a local directory for terminal path autosuggestions. `dir` may be
/// absolute, `~`-prefixed, or relative to `cwd` (itself absolute/`~`); a
/// relative dir with no cwd returns empty (we can't know the shell's cwd).
/// Directory entries get a trailing `/` so completions can chain.
#[tauri::command]
pub fn local_listdir(cwd: Option<String>, dir: String) -> Result<Vec<String>, String> {
    fn home() -> PathBuf {
        std::env::var_os("HOME")
            .or_else(|| std::env::var_os("USERPROFILE"))
            .map(Into::into)
            .unwrap_or_else(|| PathBuf::from("/"))
    }
    fn expand(p: &str) -> PathBuf {
        if p == "~" {
            home()
        } else if let Some(rest) = p.strip_prefix("~/") {
            home().join(rest)
        } else {
            PathBuf::from(p)
        }
    }
    let base = expand(&dir);
    let path = if base.is_absolute() {
        base
    } else {
        match cwd {
            Some(c) => expand(&c).join(base),
            None => return Ok(Vec::new()),
        }
    };
    let rd = fs::read_dir(&path).map_err(|e| format!("list: {e}"))?;
    let mut out = Vec::new();
    for ent in rd.flatten() {
        let mut name = ent.file_name().to_string_lossy().into_owned();
        if ent.file_type().map(|t| t.is_dir()).unwrap_or(false) {
            name.push('/');
        }
        out.push(name);
        if out.len() >= 500 {
            break;
        }
    }
    out.sort();
    Ok(out)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn drawing(id: &str, at: i64, name: &str) -> Drawing {
        Drawing {
            id: id.into(),
            name: name.into(),
            scene: serde_json::json!({"type": "excalidraw", "elements": []}),
            updated_at: at,
            folder_id: Some("gone".into()),
            tags: vec![],
        }
    }

    #[test]
    fn drawings_merge_keeps_newer_copy() {
        let mut dst = vec![drawing("a", 10, "local-new"), drawing("b", 5, "local-old")];
        let src = vec![drawing("a", 3, "remote-old"), drawing("b", 9, "remote-new"), drawing("c", 1, "remote-only")];
        let n = merge_drawings(&mut dst, src);
        assert_eq!(n, 2);
        let name = |id: &str| dst.iter().find(|d| d.id == id).unwrap().name.clone();
        assert_eq!(name("a"), "local-new");
        assert_eq!(name("b"), "remote-new");
        assert_eq!(name("c"), "remote-only");
    }

    #[test]
    fn drawings_survive_bundle_and_prune_clears_folder() {
        let mut store = ProfileStore::default();
        store.drawings.push(drawing("d1", 1, "Arch"));
        let json = serde_json::to_string(&store).unwrap();
        let mut back: ProfileStore = serde_json::from_str(&json).unwrap();
        assert_eq!(back.drawings.len(), 1);
        assert_eq!(back.drawings[0].scene["type"], "excalidraw");
        prune_dangling(&mut back);
        assert_eq!(back.drawings[0].folder_id, None);
        // Stores written before drawings existed still load.
        let old: ProfileStore = serde_json::from_str("{}").unwrap();
        assert!(old.drawings.is_empty());
    }

    #[test]
    fn duplicate_collection_remaps_ids() {
        let src = ApiCollection {
            id: "c1".into(),
            name: "Prod".into(),
            data: serde_json::json!({
                "auth": {"type": "bearer", "token": "{{$kc:c1:token}}"},
                "items": [
                    {"type": "folder", "id": "f1", "name": "F", "items": [
                        {"type": "request", "id": "r1", "name": "Login", "draft": {"auth": {"type": "basic", "password": "{{$kc:r1:password}}"}}}
                    ]},
                    {"type": "request", "id": "r2", "name": "Q", "draft": {"auth": {"type": "login", "request_id": "r1"}}}
                ]
            }),
            updated_at: 1,
            folder_id: Some("fold".into()),
            tags: vec!["prod".into()],
            via_ssh_profile_id: None,
        };
        let d = duplicate_collection(&src, "c2");
        assert_eq!(d.id, "c2");
        assert_eq!(d.name, "Prod copy");
        assert_eq!(d.folder_id.as_deref(), Some("fold"));
        let text = d.data.to_string();
        for old in ["\"f1\"", "\"r1\"", "\"r2\"", "$kc:c1:", "$kc:r1:"] {
            assert!(!text.contains(old), "{old} still in {text}");
        }
        assert!(text.contains("{{$kc:c2:token}}"));
        // The login pointer follows the renamed request.
        let login_req = d.data["items"][0]["items"][0]["id"].as_str().unwrap().to_string();
        assert_eq!(d.data["items"][1]["draft"]["auth"]["request_id"], login_req.as_str());
        assert_eq!(kc_refs(&d.data).len(), 2);
    }

    /// A bundle made by 0.8.5 (aes-gcm 0.10, argon2 0.5) must still open:
    /// users restore backups across versions and devices.
    #[test]
    fn bundle_from_older_build_decrypts() {
        const OLD: &str = "QkRLMdgFnIamZj+fdlk/Rx69PHbIRjypEemY5Baovb2sfuisDx73hMCxJJJE4UB6oVVwBAQSm476MMYbN/EvJtc/9D4BxGSw";
        assert_eq!(decrypt_bundle("correct horse", OLD).unwrap(), br#"{"hello":"world","n":42}"#);
        assert!(decrypt_bundle("battery staple", OLD).is_err());
    }

    #[test]
    fn bundle_roundtrip() {
        let plain = br#"{"hello":"world","n":42}"#;
        let armored = encrypt_bundle("correct horse", plain).unwrap();
        // Right passphrase decrypts to the original bytes.
        assert_eq!(decrypt_bundle("correct horse", &armored).unwrap(), plain);
        // Wrong passphrase fails (AEAD tag mismatch), it does not return garbage.
        assert!(decrypt_bundle("battery staple", &armored).is_err());
        // Non-bundle text is rejected.
        assert!(decrypt_bundle("correct horse", "not-a-bundle").is_err());
    }

    #[test]
    fn secret_accounts_cover_and_dedup() {
        let store = ProfileStore {
            ssh: vec![SshProfile {
                id: "s1".into(),
                ..Default::default()
            }],
            sftp: vec![SftpProfile {
                id: "f1".into(),
                ..Default::default()
            }],
            db: vec![DbProfile {
                id: "d1".into(),
                ..Default::default()
            }],
            ..Default::default()
        };
        let accts = secret_accounts(&store);
        assert!(accts.contains(&"ssh:s1:password".to_string()));
        assert!(accts.contains(&"ssh:s1~jump:key".to_string()));
        assert!(accts.contains(&"ssh:f1:sudo_password".to_string()));
        assert!(accts.contains(&"db:d1:password".to_string()));
        // Sorted + deduped.
        let mut sorted = accts.clone();
        sorted.sort();
        sorted.dedup();
        assert_eq!(accts, sorted);
    }

    #[test]
    fn upsert_merges_by_id() {
        let mut dst = vec![
            SshProfile {
                id: "a".into(),
                name: "old-a".into(),
                ..Default::default()
            },
            SshProfile {
                id: "b".into(),
                name: "b".into(),
                ..Default::default()
            },
        ];
        let src = vec![
            SshProfile {
                id: "a".into(),
                name: "new-a".into(),
                ..Default::default()
            },
            SshProfile {
                id: "c".into(),
                name: "c".into(),
                ..Default::default()
            },
        ];
        let n = upsert(&mut dst, src, |p| &p.id);
        assert_eq!(n, 2);
        assert_eq!(dst.len(), 3); // a (updated), b (kept), c (added)
        assert_eq!(dst.iter().find(|p| p.id == "a").unwrap().name, "new-a");
    }

    #[test]
    fn tampered_header_is_rejected() {
        // Flipping a bit in the salt/nonce header must fail decryption (the
        // header is bound as AEAD associated data), not be silently accepted.
        let armored = encrypt_bundle("pw", b"payload").unwrap();
        let mut raw = base64::Engine::decode(
            &base64::engine::general_purpose::STANDARD,
            &armored,
        )
        .unwrap();
        raw[5] ^= 0x01; // a salt byte (after the 4-byte magic)
        let tampered =
            base64::Engine::encode(&base64::engine::general_purpose::STANDARD, &raw);
        assert!(decrypt_bundle("pw", &tampered).is_err());
    }

    #[test]
    fn prune_clears_dangling_and_breaks_cycles() {
        let mut store = ProfileStore {
            folders: vec![
                Folder { id: "f1".into(), parent_id: Some("f2".into()), ..Default::default() },
                Folder { id: "f2".into(), parent_id: Some("f1".into()), ..Default::default() },
                Folder { id: "f3".into(), parent_id: Some("gone".into()), ..Default::default() },
            ],
            ssh: vec![SshProfile {
                id: "s1".into(),
                folder_id: Some("missing".into()),
                jump_profile_id: Some("s1".into()), // self-ref to an existing id is kept
                ..Default::default()
            }],
            db: vec![DbProfile {
                id: "d1".into(),
                via_ssh_profile_id: Some("nope".into()),
                folder_id: Some("f1".into()), // valid, kept
                ..Default::default()
            }],
            queries: vec![SavedQuery {
                id: "q1".into(),
                db_profile_id: Some("ghost".into()),
                ..Default::default()
            }],
            ..Default::default()
        };
        prune_dangling(&mut store);
        // Dangling parent cleared.
        assert_eq!(store.folders.iter().find(|f| f.id == "f3").unwrap().parent_id, None);
        // Cycle f1<->f2 broken (at least one side now has no parent, no panic).
        let f1p = store.folders.iter().find(|f| f.id == "f1").unwrap().parent_id.is_some();
        let f2p = store.folders.iter().find(|f| f.id == "f2").unwrap().parent_id.is_some();
        assert!(!(f1p && f2p), "cycle must be broken");
        // Dangling refs cleared; valid refs kept.
        let s1 = &store.ssh[0];
        assert_eq!(s1.folder_id, None);
        assert_eq!(s1.jump_profile_id.as_deref(), Some("s1"));
        let d1 = &store.db[0];
        assert_eq!(d1.via_ssh_profile_id, None);
        assert_eq!(d1.folder_id.as_deref(), Some("f1"));
        assert_eq!(store.queries[0].db_profile_id, None);
    }
}
