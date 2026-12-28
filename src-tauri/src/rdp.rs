//! Embedded Remote Desktop (RDP) sessions, rendered in a pane of the webview.
//!
//! The protocol runs entirely in Rust on IronRDP's client engine
//! (`ironrdp-client`): connection, TLS, NLA/CredSSP (NTLM/Kerberos), RD Gateway,
//! bitmap/RemoteFX decoding, clipboard and auto-reconnect. The webview only
//! draws pixels and reports input, and never sees a password: secrets are read
//! from the keychain here, like every other BalauDeck connection.
//!
//! Pixels: the engine reports changed regions (`DesktopUpdate`). They are
//! blitted into a shadow framebuffer and the changed rectangles are sent as one
//! binary message per frame over a Tauri `Channel` (an `ArrayBuffer` in JS). Only
//! one frame is in flight at a time: the pane acks each frame once drawn, so a
//! slow webview (Android) gets fewer, larger frames instead of a growing backlog.
//!
//! Frame message layout (little-endian):
//!   u8 kind (1) · u8 reserved · u16 rect count · u16 framebuffer width · u16 height
//!   then per rect: u16 x · u16 y · u16 w · u16 h · w*h*4 bytes RGBA.

use std::collections::HashMap;
use std::sync::{Arc, Mutex as StdMutex, OnceLock};
use std::time::{Duration, Instant};

use base64::Engine as _;
use ironrdp_client::config::{ClipboardType, ConfigBuilder, Destination, MissingField, TransportKind};
use ironrdp_client::output_channel::{output_channel, OutputEventReceiver};
use ironrdp_client::rdp::{AutoReconnectDecision, RdpClient, RdpInputEvent, RdpInputSender, RdpOutputEvent};
use ironrdp_cliprdr::backend::{ClipboardMessage, CliprdrBackend, CliprdrBackendFactory};
use ironrdp_cliprdr::pdu::{
    ClipboardFormat, ClipboardFormatId, ClipboardGeneralCapabilityFlags, FileContentsRequest, FileContentsResponse,
    FormatDataRequest, FormatDataResponse, LockDataId,
};
use ironrdp_core::IntoOwned as _;
use ironrdp_input::{Database, MouseButton, MousePosition, Operation, Scancode, WheelRotations};
use serde::{Deserialize, Serialize};
use serde_json::json;
use sha2::Digest as _;
use tauri::ipc::{Channel, InvokeResponseBody};
use tauri::{AppHandle, Manager, State};
use tokio::sync::Notify;

use crate::profiles::RdpProfile;

/// An in-flight frame that is never acked (pane hidden, webview reloaded) stops
/// blocking the next one after this long.
pub(crate) const ACK_TIMEOUT: Duration = Duration::from_millis(1000);
/// Too many separate rectangles cost more per message than their union does.
const MAX_RECTS: usize = 24;
/// Auto-reconnect attempts after the link drops (server cookie based).
const RECONNECT_ATTEMPTS: u32 = 5;

// ---- session registry --------------------------------------------------------

struct Session {
    input: RdpInputSender,
    db: StdMutex<Database>,
    ack: Arc<Notify>,
    clip: Arc<ClipShared>,
    tunnel_id: Option<String>,
    /// Local playback level for remote sound, 0–100 % (see rdp_audio.rs).
    audio_level: Arc<std::sync::atomic::AtomicU32>,
}

#[derive(Default)]
pub struct RdpState {
    sessions: StdMutex<HashMap<String, Arc<Session>>>,
}

impl RdpState {
    fn get(&self, id: &str) -> Result<Arc<Session>, String> {
        self.sessions
            .lock()
            .unwrap()
            .get(id)
            .cloned()
            .ok_or_else(|| "this Remote Desktop session has ended".to_string())
    }
}

// ---- connect ------------------------------------------------------------------

/// What the pane asks to connect to: a saved profile, or ad-hoc fields typed in
/// the pane (then `password` comes from the user, as for other ad-hoc panes).
#[derive(Deserialize)]
pub struct RdpConnectRequest {
    /// Pane-chosen session id, so input sent right after connect has a target.
    pub session_id: String,
    #[serde(default)]
    pub profile_id: Option<String>,
    /// Ad-hoc connection (no saved profile).
    #[serde(default)]
    pub adhoc: Option<RdpProfile>,
    /// Typed into the pane when the profile has none saved (or for ad-hoc).
    #[serde(default)]
    pub password: Option<String>,
    #[serde(default)]
    pub gateway_password: Option<String>,
    /// Remote desktop size in pixels, already clamped by the pane.
    pub width: u16,
    pub height: u16,
    /// Local volume for remote sound, 0–100 % (default 100).
    #[serde(default)]
    pub audio_volume: Option<u32>,
    /// Remote desktop scale in percent (100 = 96 DPI).
    #[serde(default)]
    pub scale: Option<u32>,
}

#[derive(Serialize)]
pub struct RdpConnectInfo {
    pub session_id: String,
    /// What the pane should show as the destination (never a secret).
    pub label: String,
    pub via: Option<String>,
}

/// Remote desktop dimensions the server accepts: width even, both 200..=8192.
fn clamp_size(w: u16, h: u16) -> (u16, u16) {
    let w = w.clamp(200, 8192) & !1;
    let h = h.clamp(200, 8192);
    (w, h)
}

fn platform() -> ironrdp_pdu::rdp::capability_sets::MajorPlatformType {
    use ironrdp_pdu::rdp::capability_sets::MajorPlatformType as P;
    if cfg!(target_os = "windows") {
        P::WINDOWS
    } else if cfg!(target_os = "macos") {
        P::MACINTOSH
    } else if cfg!(target_os = "ios") {
        P::IOS
    } else if cfg!(target_os = "android") {
        P::ANDROID
    } else {
        P::UNIX
    }
}

/// Client build number reported to the server (major*100 + minor*10 + patch).
fn client_build() -> u32 {
    let mut parts = env!("CARGO_PKG_VERSION").split('.').map(|p| p.parse::<u32>().unwrap_or(0));
    let (a, b, c) = (parts.next().unwrap_or(0), parts.next().unwrap_or(0), parts.next().unwrap_or(0));
    a * 100 + b * 10 + c
}

/// `host` or `host:port` (also `[v6]:port`) → (host, port).
pub(crate) fn split_host_port(s: &str, default_port: u16) -> (String, u16) {
    let s = s.trim();
    if let Some(rest) = s.strip_prefix('[') {
        if let Some((h, tail)) = rest.split_once(']') {
            let port = tail.strip_prefix(':').and_then(|p| p.parse().ok()).unwrap_or(default_port);
            return (h.to_string(), port);
        }
    }
    match s.rsplit_once(':') {
        Some((h, p)) if !h.contains(':') => (h.to_string(), p.parse().unwrap_or(default_port)),
        _ => (s.to_string(), default_port),
    }
}

/// `DOMAIN\user` or `user@domain` stays as typed; a separate domain is used only
/// when the user name doesn't carry one.
fn split_user(user: &str, domain: Option<&str>) -> (String, Option<String>) {
    let user = user.trim();
    let domain = domain.map(str::trim).filter(|d| !d.is_empty());
    if let Some((d, u)) = user.split_once('\\') {
        return (u.to_string(), Some(d.to_string()));
    }
    (user.to_string(), domain.map(str::to_string))
}

/// IronRDP's TLS layer builds its verifier from `rustls-native-certs`, which on
/// iOS and Android only looks for OpenSSL bundle files that don't exist there:
/// the handshake then fails ("TLS upgrade: the platform certificate store
/// contains no usable roots") before our trust-on-first-use callback runs.
/// Point it at Mozilla's roots (the same set netclient.rs trusts) instead.
#[cfg(mobile)]
pub(crate) fn ensure_root_store(app: &AppHandle) {
    static DONE: OnceLock<()> = OnceLock::new();
    DONE.get_or_init(|| {
        if std::env::var_os("SSL_CERT_FILE").is_some() {
            return;
        }
        let Ok(dir) = app.path().app_cache_dir() else { return };
        let path = dir.join("rdp-roots.pem");
        let pem = mozilla_roots_pem();
        if std::fs::create_dir_all(&dir).is_ok() && std::fs::write(&path, pem).is_ok() {
            std::env::set_var("SSL_CERT_FILE", &path);
        }
    });
}

/// Mozilla's root certificates as one PEM bundle.
#[cfg_attr(not(mobile), allow(dead_code))]
fn mozilla_roots_pem() -> String {
    let mut pem = String::new();
    for der in webpki_root_certs::TLS_SERVER_ROOT_CERTS {
        let b64 = base64::engine::general_purpose::STANDARD.encode(der.as_ref());
        pem.push_str("-----BEGIN CERTIFICATE-----\n");
        for line in b64.as_bytes().chunks(64) {
            pem.push_str(std::str::from_utf8(line).unwrap_or_default());
            pem.push('\n');
        }
        pem.push_str("-----END CERTIFICATE-----\n");
    }
    pem
}

#[tauri::command]
pub async fn rdp_connect(
    app: AppHandle,
    state: State<'_, RdpState>,
    tunnels: State<'_, crate::tunnel::TunnelState>,
    req: RdpConnectRequest,
    frames: Channel<InvokeResponseBody>,
    events: Channel<serde_json::Value>,
) -> Result<RdpConnectInfo, String> {
    // A reconnect from the same pane replaces its previous session.
    let previous = state.sessions.lock().unwrap().remove(&req.session_id);
    if let Some(old) = previous {
        old.input.request_close();
        if let Some(t) = &old.tunnel_id {
            tunnels.stop(t).await;
        }
    }

    #[cfg(mobile)]
    ensure_root_store(&app);

    let store = crate::profiles::profile_store(&app)?;
    let (profile, saved) = match (&req.profile_id, &req.adhoc) {
        (Some(id), _) => (
            store
                .rdp
                .iter()
                .find(|p| &p.id == id)
                .cloned()
                .ok_or("This Remote Desktop connection was deleted.")?,
            true,
        ),
        (None, Some(p)) => (p.clone(), false),
        (None, None) => return Err("nothing to connect to".into()),
    };
    if profile.host.trim().is_empty() {
        return Err("Enter the computer's host name or IP address.".into());
    }
    let port = if profile.port == 0 { 3389 } else { profile.port };
    let target_key = format!("{}:{}", profile.host.trim(), port);

    // Secrets: typed in the pane, else the keychain (saved profiles only).
    let secret = |slot: &str, typed: &Option<String>| -> Option<String> {
        typed.clone().filter(|s| !s.is_empty()).or_else(|| {
            if saved {
                crate::profiles::get_secret("rdp", &profile.id, slot).ok().flatten().filter(|s| !s.is_empty())
            } else {
                None
            }
        })
    };
    let password = secret("password", &req.password);
    if profile.user.trim().is_empty() {
        return Err("NEED_CREDENTIALS: enter the user name to sign in with.".into());
    }
    let Some(password) = password else {
        return Err("NEED_CREDENTIALS: no password is saved for this connection.".into());
    };

    // Through a saved SSH host: a local port forward to host:port, then RDP to it.
    let mut via_label = None;
    let mut tunnel_id = None;
    let (dest_host, dest_port) = match profile.via_ssh_profile_id.as_deref().filter(|s| !s.is_empty()) {
        Some(ssh_id) => {
            let ssh = store
                .ssh
                .iter()
                .find(|p| p.id == ssh_id)
                .ok_or("The SSH host this Remote Desktop connection goes through was deleted — pick another in Edit.")?;
            let name = if ssh.name.trim().is_empty() { format!("{}@{}", ssh.user, ssh.host) } else { ssh.name.clone() };
            let jump = crate::profiles::jump_param(&store, ssh);
            let params: crate::tunnel::TunnelStartParams = serde_json::from_value(json!({
                "host": ssh.host, "port": ssh.port, "user": ssh.user, "auth": ssh.auth,
                "profile_id": ssh.id, "jump": jump, "mode": "local",
                "remote_host": profile.host.trim(), "remote_port": port, "local_port": 0,
            }))
            .map_err(|e| format!("tunnel params: {e}"))?;
            let _ = events.send(json!({ "type": "status", "text": format!("Opening SSH tunnel via {name}…") }));
            let info = crate::tunnel::start_tunnel(&app, &tunnels, params)
                .await
                .map_err(|e| format!("SSH “{name}”: {e}"))?;
            via_label = Some(name);
            tunnel_id = Some(info.id);
            ("127.0.0.1".to_string(), info.local_port)
        }
        None => (profile.host.trim().to_string(), port),
    };

    let (user, domain) = split_user(&profile.user, profile.domain.as_deref());
    let (width, height) = clamp_size(req.width, req.height);
    let scale = profile.scale.or(req.scale).unwrap_or(100).clamp(100, 500);

    let destination = Destination::new(format!("{dest_host}:{dest_port}")).map_err(|e| format!("address: {e}"))?;
    let mut builder = ConfigBuilder::new()
        .with_destination(destination)
        .with_username(user.clone())
        .with_password(password.clone())
        // Sign straight in with these credentials on servers without NLA (xrdp,
        // Windows with NLA off) instead of showing their login screen again.
        .with_autologon(true)
        .with_desktop_width(width)
        .with_desktop_height(height)
        .with_desktop_scale_factor(scale)
        .with_client_name("BalauDeck")
        .with_client_build(client_build())
        .with_client_dir("C:\\Windows\\System32\\mstscax.dll")
        .with_platform(platform())
        .with_administrative_session(profile.admin_session.unwrap_or(false))
        .with_certificate_validation(ironrdp_tls::CertificateValidation::Strict);
    if let Some(d) = &domain {
        builder = builder.with_domain(d.clone());
    }
    if let Some(id) = profile.keyboard_layout.as_deref().and_then(layout_id) {
        builder = builder.with_keyboard_layout(id);
    }

    // RD Gateway (MS-TSGU over HTTPS/WebSocket).
    let gateway = profile.gateway_host.as_deref().map(str::trim).filter(|s| !s.is_empty()).map(|g| {
        let (h, p) = split_host_port(g, 443);
        format!("{h}:{p}")
    });
    if let Some(endpoint) = &gateway {
        builder = builder.with_transport(TransportKind::Gateway { endpoint: endpoint.clone(), prefer_direct: false });
        if profile.gateway_same_creds.unwrap_or(true) {
            let gw_user = match &domain {
                Some(d) => format!("{d}\\{user}"),
                None => user.clone(),
            };
            builder = builder.with_gateway_username(gw_user).with_gateway_password(password.clone());
        } else {
            let gw_user = profile.gateway_user.clone().unwrap_or_default();
            let Some(gw_pass) = secret("gateway_password", &req.gateway_password) else {
                return Err("NEED_GATEWAY_CREDENTIALS: no RD Gateway password is saved for this connection.".into());
            };
            builder = builder.with_gateway_username(gw_user).with_gateway_password(gw_pass);
        }
    }

    // Kerberos through a KDC proxy; without one CredSSP negotiates NTLM.
    if let Some(kdc) = profile.kdc_proxy.as_deref().map(str::trim).filter(|s| !s.is_empty()) {
        let cfg = ironrdp_connector::credssp::KerberosConfig::new_with_kdc_url(Some(kdc.to_string()), "BalauDeck".into())
            .map_err(|e| format!("KDC proxy URL: {e}"))?;
        builder = builder.with_kerberos_config(cfg);
    }

    // TLS: certificates that chain to a trusted root pass; otherwise (most RDP
    // hosts use self-signed certs) the fingerprint must match the one the user
    // trusted. Unknown/changed ones fail the handshake and are reported to the
    // pane, which asks and reconnects (see rdp_trust_cert).
    let cert_reject: Arc<StdMutex<Option<CertReject>>> = Arc::default();
    {
        let pins = load_pins(&app);
        let reject = cert_reject.clone();
        let target_key = target_key.clone();
        let gateway = gateway.clone();
        builder = builder.with_certificate_validation_callback(Arc::new(move |der: &[u8], endpoint: &str, error: &str| {
            let key = match &gateway {
                Some(g) if endpoint == g || endpoint.starts_with(g.split(':').next().unwrap_or(g)) => g.clone(),
                _ => target_key.clone(),
            };
            let fp = fingerprint(der);
            let known = pins.get(&key).cloned();
            if known.as_deref() == Some(fp.as_str()) {
                return true;
            }
            *reject.lock().unwrap() = Some(CertReject { host_key: key, fingerprint: fp, previous: known, error: error.to_string() });
            false
        }));
    }

    // Clipboard (text) bridged to the system clipboard.
    let clip = Arc::new(ClipShared {
        app: app.clone(),
        input: OnceLock::new(),
        local: StdMutex::new(None),
        last_remote: StdMutex::new(None),
        events: events.clone(),
    });
    let clipboard_on = profile.clipboard.unwrap_or(true);
    builder = builder.with_clipboard(if clipboard_on { ClipboardType::Enable } else { ClipboardType::Disable });

    // Remote audio (PCM over RDPSND) — see rdp_audio.rs. Not on Android (AAudio needs API 26+).
    // Windows only redirects sound to clients that also offer device
    // redirection, so IronRDP's no-op RDPDR comes with it (no devices are
    // shared); without audio it stays off, as before.
    #[cfg(not(target_os = "android"))]
    let audio_on = profile.audio.unwrap_or(false);
    #[cfg(target_os = "android")]
    let audio_on = false;
    builder = builder.with_rdpdr(audio_on);
    let audio_level = Arc::new(std::sync::atomic::AtomicU32::new(req.audio_volume.unwrap_or(100).min(100)));
    #[cfg(not(target_os = "android"))]
    if audio_on {
        builder = crate::rdp_audio::attach(builder, events.clone(), audio_level.clone());
    }

    for field in builder.missing() {
        match field {
            MissingField::GatewayUsername | MissingField::GatewayPassword => {
                return Err("NEED_GATEWAY_CREDENTIALS: enter the RD Gateway user name and password.".into())
            }
            MissingField::Username | MissingField::Password => {
                return Err("NEED_CREDENTIALS: enter the user name and password.".into())
            }
            _ => {}
        }
    }
    let config = builder.build().map_err(|e| format!("Remote Desktop settings: {e:#}"))?;

    let (out_tx, out_rx) = output_channel(64);
    let mut client = RdpClient::new(config, out_tx)
        .with_desktop_updates()
        .with_auto_reconnect(RECONNECT_ATTEMPTS);
    if clipboard_on {
        client = client.with_cliprdr_backend_factory(Box::new(ClipFactory(clip.clone())));
    }
    let input = client.input_sender();
    let _ = clip.input.set(input.clone());

    let ack = Arc::new(Notify::new());
    let session = Arc::new(Session {
        input: input.clone(),
        db: StdMutex::new(Database::new()),
        ack: ack.clone(),
        clip,
        tunnel_id: tunnel_id.clone(),
        audio_level,
    });
    state.sessions.lock().unwrap().insert(req.session_id.clone(), session.clone());

    let _ = events.send(json!({ "type": "status", "text": "Connecting…" }));
    // The engine's future isn't Send (its clipboard factory is borrowed across
    // awaits), so it runs on its own thread, driven by the app's Tokio runtime
    // (I/O and any tasks it spawns still use the shared runtime).
    let rt = tokio::runtime::Handle::current();
    std::thread::Builder::new()
        .name("rdp-session".into())
        .spawn(move || rt.block_on(client.run()))
        .map_err(|e| format!("start session thread: {e}"))?;
    let sid = req.session_id.clone();
    tauri::async_runtime::spawn(pump(app.clone(), sid, session, out_rx, frames, events, ack, cert_reject));

    let label = match &gateway {
        Some(g) => format!("{target_key} (via gateway {g})"),
        None => target_key,
    };
    Ok(RdpConnectInfo { session_id: req.session_id, label, via: via_label })
}

// ---- frame pump -----------------------------------------------------------------

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) struct Rect {
    pub x: u16,
    pub y: u16,
    pub w: u16,
    pub h: u16,
}

impl Rect {
    fn right(&self) -> u32 {
        self.x as u32 + self.w as u32
    }
    fn bottom(&self) -> u32 {
        self.y as u32 + self.h as u32
    }
    fn touches(&self, o: &Rect) -> bool {
        // Overlapping or adjacent: merging those costs little extra area.
        (self.x as u32) <= o.right() && (o.x as u32) <= self.right() && (self.y as u32) <= o.bottom() && (o.y as u32) <= self.bottom()
    }
    fn union(&self, o: &Rect) -> Rect {
        let x = self.x.min(o.x);
        let y = self.y.min(o.y);
        let r = self.right().max(o.right());
        let b = self.bottom().max(o.bottom());
        Rect { x, y, w: (r - x as u32) as u16, h: (b - y as u32) as u16 }
    }
    fn area(&self) -> u64 {
        self.w as u64 * self.h as u64
    }
}

/// Shadow copy of the remote desktop plus the regions changed since the last frame.
#[derive(Default)]
pub(crate) struct Framebuffer {
    pub w: u16,
    pub h: u16,
    pub px: Vec<u32>,
    pub dirty: Vec<Rect>,
}

impl Framebuffer {
    pub fn resize(&mut self, w: u16, h: u16) -> bool {
        if self.w == w && self.h == h {
            return false;
        }
        self.w = w;
        self.h = h;
        self.px = vec![0; w as usize * h as usize];
        self.dirty.clear();
        true
    }

    pub fn mark(&mut self, r: Rect) {
        if r.w == 0 || r.h == 0 {
            return;
        }
        let mut r = r;
        // Absorb every rectangle it touches (repeat: a union can touch more).
        loop {
            let before = self.dirty.len();
            let mut i = 0;
            while i < self.dirty.len() {
                if self.dirty[i].touches(&r) {
                    r = r.union(&self.dirty.swap_remove(i));
                } else {
                    i += 1;
                }
            }
            if self.dirty.len() == before {
                break;
            }
        }
        self.dirty.push(r);
        let total: u64 = self.dirty.iter().map(Rect::area).sum();
        let full = self.w as u64 * self.h as u64;
        if self.dirty.len() > MAX_RECTS || total * 10 > full * 7 {
            let all = self.dirty.iter().skip(1).fold(self.dirty[0], |a, b| a.union(b));
            self.dirty = vec![all];
        }
    }

    /// Copy a tightly packed region (`0x00RRGGBB` pixels) into the shadow buffer.
    fn blit(&mut self, region: ironrdp_pdu::geometry::InclusiveRectangle, src: &[u32]) {
        let x0 = region.left as usize;
        let y0 = region.top as usize;
        let rw = (region.right as usize + 1).saturating_sub(x0);
        let rh = (region.bottom as usize + 1).saturating_sub(y0);
        self.blit_rows(x0, y0, rw, rh, src);
    }

    /// Copy a `rw`×`rh` block of `0x00RRGGBB` pixels (rows packed) to (x0, y0).
    pub fn blit_rows(&mut self, x0: usize, y0: usize, rw: usize, rh: usize, src: &[u32]) {
        let (fw, fh) = (self.w as usize, self.h as usize);
        if rw == 0 || rh == 0 || x0 >= fw || y0 >= fh || src.len() < rw * rh {
            return;
        }
        let cw = rw.min(fw - x0);
        let ch = rh.min(fh - y0);
        for row in 0..ch {
            let s = &src[row * rw..row * rw + cw];
            let d = (y0 + row) * fw + x0;
            self.px[d..d + cw].copy_from_slice(s);
        }
        self.mark(Rect { x: x0 as u16, y: y0 as u16, w: cw as u16, h: ch as u16 });
    }

    /// Copy a region of the framebuffer onto another (VNC CopyRect; may overlap).
    pub fn copy_within(&mut self, dst: Rect, src: Rect) {
        let (fw, fh) = (self.w as usize, self.h as usize);
        let w = (dst.w.min(src.w) as usize).min(fw.saturating_sub(dst.x as usize)).min(fw.saturating_sub(src.x as usize));
        let h = (dst.h.min(src.h) as usize).min(fh.saturating_sub(dst.y as usize)).min(fh.saturating_sub(src.y as usize));
        if w == 0 || h == 0 {
            return;
        }
        let rows: Vec<usize> = if dst.y > src.y { (0..h).rev().collect() } else { (0..h).collect() };
        for row in rows {
            let s = (src.y as usize + row) * fw + src.x as usize;
            let d = (dst.y as usize + row) * fw + dst.x as usize;
            self.px.copy_within(s..s + w, d);
        }
        self.mark(Rect { x: dst.x, y: dst.y, w: w as u16, h: h as u16 });
    }

    /// Encode and clear the dirty rectangles (see the module docs for the layout).
    pub fn take_packet(&mut self) -> Vec<u8> {
        let rects = std::mem::take(&mut self.dirty);
        let bytes: usize = rects.iter().map(|r| 8 + r.area() as usize * 4).sum();
        let mut out = Vec::with_capacity(8 + bytes);
        out.push(1u8);
        out.push(0u8);
        out.extend_from_slice(&(rects.len() as u16).to_le_bytes());
        out.extend_from_slice(&self.w.to_le_bytes());
        out.extend_from_slice(&self.h.to_le_bytes());
        let fw = self.w as usize;
        for r in rects {
            out.extend_from_slice(&r.x.to_le_bytes());
            out.extend_from_slice(&r.y.to_le_bytes());
            out.extend_from_slice(&r.w.to_le_bytes());
            out.extend_from_slice(&r.h.to_le_bytes());
            for row in 0..r.h as usize {
                let start = (r.y as usize + row) * fw + r.x as usize;
                for &p in &self.px[start..start + r.w as usize] {
                    out.extend_from_slice(&[(p >> 16) as u8, (p >> 8) as u8, p as u8, 0xFF]);
                }
            }
        }
        out
    }
}

/// Throughput numbers the pane can show (`stats` event every 2 s): frames sent
/// to the webview, server updates decoded, and bytes of pixels handed over.
pub(crate) struct Stats {
    since: Instant,
    frames: u32,
    updates: u32,
    bytes: u64,
}

impl Stats {
    pub fn new() -> Self {
        Self { since: Instant::now(), frames: 0, updates: 0, bytes: 0 }
    }
    pub fn frame(&mut self, bytes: usize) {
        self.frames += 1;
        self.bytes += bytes as u64;
    }
    pub fn update(&mut self) {
        self.updates += 1;
    }
    pub fn report(&mut self, events: &Channel<serde_json::Value>) {
        let dt = self.since.elapsed().as_secs_f64();
        if dt < 2.0 {
            return;
        }
        let _ = events.send(json!({
            "type": "stats",
            "fps": (self.frames as f64 / dt * 10.0).round() / 10.0,
            "ups": (self.updates as f64 / dt).round(),
            "kbps": (self.bytes as f64 / dt / 1024.0).round(),
        }));
        *self = Self::new();
    }
}

struct CertReject {
    host_key: String,
    fingerprint: String,
    previous: Option<String>,
    error: String,
}

/// Turn engine errors into something a user can act on.
/// An error with its whole `source()` chain: IronRDP's own Display shows only the
/// step and kind ("[TCP connect] custom error"), not the I/O error underneath.
pub(crate) fn error_chain(e: &(dyn std::error::Error + 'static)) -> String {
    let mut out = e.to_string();
    let mut cur = e.source();
    while let Some(s) = cur {
        let msg = s.to_string();
        if !msg.is_empty() && !out.contains(&msg) {
            out.push_str(": ");
            out.push_str(&msg);
        }
        cur = s.source();
    }
    out
}

fn friendly_error(raw: &str) -> String {
    let l = raw.to_ascii_lowercase();
    let hint = if l.contains("logon") || l.contains("credssp") || l.contains("sec_e_logon_denied") || l.contains("authentication") {
        Some("The user name or password was rejected (or the account is locked / must change its password).")
    } else if l.contains("connection refused") || l.contains("os error 61") || l.contains("os error 111") {
        Some("Nothing is listening on that port — is Remote Desktop enabled on the computer, and is the port right (3389 by default)?")
    } else if l.contains("no route to host") || l.contains("network is unreachable") || l.contains("host is down") {
        Some("This device can't reach that address — are you on the right network or VPN? For a private address, route through an SSH host or RD Gateway.")
    } else if l.contains("timed out") || l.contains("timeout") {
        Some("The computer didn't answer. Check the address, the firewall, or route through an SSH host / RD Gateway.")
    } else if l.contains("dns") || l.contains("lookup") || l.contains("resolve") {
        Some("The host name couldn't be resolved.")
    } else if l.contains("negotiation") && l.contains("hybrid") {
        Some("The server requires Network Level Authentication with a security mode this client can't use.")
    } else {
        None
    };
    match hint {
        Some(h) => format!("{h}\n\n{raw}"),
        None => raw.to_string(),
    }
}

#[allow(clippy::too_many_arguments)]
async fn pump(
    app: AppHandle,
    id: String,
    session: Arc<Session>,
    mut rx: OutputEventReceiver,
    frames: Channel<InvokeResponseBody>,
    events: Channel<serde_json::Value>,
    ack: Arc<Notify>,
    cert_reject: Arc<StdMutex<Option<CertReject>>>,
) {
    let mut fb = Framebuffer::default();
    let mut stats = Stats::new();
    let mut inflight: Option<Instant> = None;
    let mut finished = false;
    let mut last_error: Option<String> = None;

    loop {
        if inflight.is_none() && !fb.dirty.is_empty() {
            let packet = fb.take_packet();
            stats.frame(packet.len());
            if frames.send(InvokeResponseBody::Raw(packet)).is_err() {
                // The pane is gone (webview reloaded / closed): end the session.
                session.input.request_close();
                break;
            }
            inflight = Some(Instant::now());
        }
        stats.report(&events);
        let wait = inflight.map(|t| ACK_TIMEOUT.saturating_sub(t.elapsed())).unwrap_or(ACK_TIMEOUT);
        let ev = tokio::select! {
            ev = rx.recv() => ev,
            _ = ack.notified(), if inflight.is_some() => { inflight = None; continue; }
            _ = tokio::time::sleep(wait), if inflight.is_some() => { inflight = None; continue; }
        };
        let Some(ev) = ev else { break };
        match ev {
            RdpOutputEvent::DesktopUpdate(u) => {
                stats.update();
                let (buf, w, h, region) = u.into_parts();
                if fb.resize(w.get(), h.get()) {
                    let _ = events.send(json!({ "type": "size", "width": w.get(), "height": h.get() }));
                }
                fb.blit(region, &buf);
            }
            RdpOutputEvent::Image { buffer, width, height } => {
                if fb.resize(width.get(), height.get()) {
                    let _ = events.send(json!({ "type": "size", "width": width.get(), "height": height.get() }));
                }
                let n = fb.px.len().min(buffer.len());
                fb.px[..n].copy_from_slice(&buffer[..n]);
                fb.dirty.clear();
                fb.mark(Rect { x: 0, y: 0, w: fb.w, h: fb.h });
            }
            RdpOutputEvent::DesktopSize(ds) => {
                if fb.resize(ds.width, ds.height) {
                    let _ = events.send(json!({ "type": "size", "width": ds.width, "height": ds.height }));
                }
            }
            RdpOutputEvent::Connected => {
                last_error = None;
                let _ = events.send(json!({ "type": "connected" }));
            }
            RdpOutputEvent::AutoReconnected => {
                let _ = events.send(json!({ "type": "connected", "reconnected": true }));
            }
            RdpOutputEvent::AutoReconnecting { attempt, maximum_attempts, response, .. } => {
                let _ = events.send(json!({ "type": "reconnecting", "attempt": attempt, "max": maximum_attempts }));
                let _ = response.send(AutoReconnectDecision::Continue);
            }
            RdpOutputEvent::Authentication { kerberos, .. } => {
                let _ = events.send(json!({ "type": "auth", "kerberos": kerberos }));
            }
            RdpOutputEvent::PointerDefault => {
                let _ = events.send(json!({ "type": "pointer", "mode": "default" }));
            }
            RdpOutputEvent::PointerHidden => {
                let _ = events.send(json!({ "type": "pointer", "mode": "hidden" }));
            }
            RdpOutputEvent::PointerBitmap(p) => {
                let _ = events.send(json!({
                    "type": "pointer", "mode": "bitmap",
                    "width": p.width, "height": p.height, "hx": p.hotspot_x, "hy": p.hotspot_y,
                    "rgba": base64::engine::general_purpose::STANDARD.encode(&p.bitmap_data),
                }));
            }
            RdpOutputEvent::LogonError(info) => {
                let _ = events.send(json!({ "type": "notice", "text": format!("Sign-in notice from the server: {info:?}") }));
            }
            RdpOutputEvent::KeyboardIndicators(k) => {
                let _ = events.send(json!({ "type": "locks", "value": format!("{k:?}") }));
            }
            RdpOutputEvent::ServerRedirected { target } => {
                let _ = events.send(json!({ "type": "status", "text": format!("Redirected to {target}…") }));
            }
            RdpOutputEvent::ConnectionFailure(e) => {
                let msg = error_chain(&e);
                last_error = Some(msg.clone());
                if !report_cert(&events, &cert_reject) {
                    let _ = events.send(json!({ "type": "error", "message": friendly_error(&msg) }));
                }
                finished = true;
            }
            RdpOutputEvent::Terminated(res) => {
                if !finished {
                    match res {
                        Ok(reason) => {
                            let _ = events.send(json!({ "type": "closed", "reason": reason.description() }));
                        }
                        Err(e) => {
                            let msg = error_chain(&e);
                            if !report_cert(&events, &cert_reject) {
                                let _ = events.send(json!({ "type": "error", "message": friendly_error(&msg) }));
                            }
                        }
                    }
                }
                finished = true;
                break;
            }
            _ => {}
        }
    }
    if !finished {
        let reason = last_error.unwrap_or_else(|| "disconnected".into());
        let _ = events.send(json!({ "type": "closed", "reason": reason }));
    }

    // Unregister (only if this pane hasn't started a newer session meanwhile).
    let state = app.state::<RdpState>();
    {
        let mut map = state.sessions.lock().unwrap();
        if map.get(&id).is_some_and(|s| Arc::ptr_eq(s, &session)) {
            map.remove(&id);
        }
    }
    if let Some(t) = &session.tunnel_id {
        app.state::<crate::tunnel::TunnelState>().stop(t).await;
    }
}

fn report_cert(events: &Channel<serde_json::Value>, reject: &StdMutex<Option<CertReject>>) -> bool {
    let Some(r) = reject.lock().unwrap().take() else { return false };
    let _ = events.send(json!({
        "type": "cert",
        "host_key": r.host_key,
        "fingerprint": r.fingerprint,
        "previous": r.previous,
        "detail": r.error,
    }));
    true
}

// ---- input --------------------------------------------------------------------

/// A saved keyboard layout ("040c") as the Windows layout id; None if invalid.
fn layout_id(hex: &str) -> Option<u32> {
    u32::from_str_radix(hex.trim(), 16).ok().filter(|v| *v != 0)
}

/// Whether the keyboard last typed on is an ISO (European) one. macOS swaps two
/// key codes on those — the key left of 1 and the one beside the left Shift —
/// so the pane has to swap them back when it sends key positions.
#[tauri::command]
pub fn keyboard_is_iso() -> bool {
    #[cfg(target_os = "macos")]
    {
        #[link(name = "Carbon", kind = "framework")]
        extern "C" {
            fn LMGetKbdType() -> u8;
            fn KBGetLayoutType(keyboard_type: i16) -> u32;
        }
        // SAFETY: plain value-in, value-out Carbon calls without preconditions.
        unsafe { KBGetLayoutType(LMGetKbdType() as i16) == u32::from_be_bytes(*b"ISO ") }
    }
    #[cfg(not(target_os = "macos"))]
    false
}

/// One input event from the pane. Keys are PC/AT set-1 scancodes (0xE0xx = extended).
#[derive(Deserialize, Debug)]
#[serde(tag = "t", rename_all = "lowercase")]
pub enum InputEv {
    Key { code: u16, down: bool },
    /// A character typed on a soft keyboard / IME (no physical key).
    Uni { ch: String, down: bool },
    Move { x: u16, y: u16 },
    /// Web `MouseEvent.button` (0 left, 1 middle, 2 right, 3 back, 4 forward).
    Btn { b: u8, down: bool },
    /// Wheel: `v` vertical (else horizontal), `n` rotation units (120 = one notch; positive = up/right).
    Wheel { v: bool, n: i16 },
    /// Release every pressed key and button (focus lost).
    Release,
}

#[tauri::command]
pub async fn rdp_input(state: State<'_, RdpState>, session_id: String, events: Vec<InputEv>) -> Result<(), String> {
    let s = state.get(&session_id)?;
    let fast = {
        let mut db = s.db.lock().unwrap();
        let mut ops: Vec<Operation> = Vec::with_capacity(events.len());
        let mut out = Vec::new();
        for e in events {
            match e {
                InputEv::Key { code, down } => {
                    let sc = Scancode::from_u16(code);
                    ops.push(if down { Operation::KeyPressed(sc) } else { Operation::KeyReleased(sc) });
                }
                InputEv::Uni { ch, down } => {
                    for c in ch.chars() {
                        if down {
                            ops.push(Operation::UnicodeKeyPressed(c));
                            ops.push(Operation::UnicodeKeyReleased(c));
                        } else if db.is_unicode_key_pressed(c) {
                            ops.push(Operation::UnicodeKeyReleased(c));
                        }
                    }
                }
                InputEv::Move { x, y } => ops.push(Operation::MouseMove(MousePosition { x, y })),
                InputEv::Btn { b, down } => {
                    if let Some(btn) = MouseButton::from_web_button(b) {
                        ops.push(if down { Operation::MouseButtonPressed(btn) } else { Operation::MouseButtonReleased(btn) });
                    }
                }
                InputEv::Wheel { v, n } => ops.push(Operation::WheelRotations(WheelRotations { is_vertical: v, rotation_units: n })),
                InputEv::Release => {
                    out.extend(db.apply(std::mem::take(&mut ops)));
                    out.extend(db.release_all());
                }
            }
        }
        out.extend(db.apply(ops));
        out
    };
    if !fast.is_empty() {
        let _ = s.input.try_send(RdpInputEvent::FastPath(fast.into_iter().collect()));
    }
    Ok(())
}

/// The pane drew the last frame; the next one may be sent.
#[tauri::command]
pub async fn rdp_frame_ack(state: State<'_, RdpState>, session_id: String) -> Result<(), String> {
    if let Ok(s) = state.get(&session_id) {
        s.ack.notify_one();
    }
    Ok(())
}

/// The pane changed size: resize the remote desktop in place (Display Control),
/// or on the next reconnect when the server can't.
#[tauri::command]
pub async fn rdp_resize(state: State<'_, RdpState>, session_id: String, width: u16, height: u16, scale: Option<u32>) -> Result<(), String> {
    let s = state.get(&session_id)?;
    let (width, height) = clamp_size(width, height);
    let _ = s.input.try_send(RdpInputEvent::Resize {
        width,
        height,
        scale_factor: scale.unwrap_or(100).clamp(100, 500),
        physical_size: None,
    });
    Ok(())
}

/// Local volume for this pane's remote sound, 0–100 %. Applies at once, on top
/// of the level the remote session sets.
#[tauri::command]
pub fn rdp_audio_volume(state: State<'_, RdpState>, session_id: String, percent: u32) -> Result<(), String> {
    let s = state.get(&session_id)?;
    s.audio_level.store(percent.min(100), std::sync::atomic::Ordering::Relaxed);
    Ok(())
}

#[tauri::command]
pub async fn rdp_disconnect(state: State<'_, RdpState>, session_id: String) -> Result<(), String> {
    let s = state.sessions.lock().unwrap().get(&session_id).cloned();
    if let Some(s) = s {
        // Sign-out-free close (the remote session stays, like closing mstsc).
        s.input.request_graceful_close();
        let input = s.input.clone();
        tauri::async_runtime::spawn(async move {
            tokio::time::sleep(Duration::from_secs(3)).await;
            input.request_close();
        });
    }
    Ok(())
}

// ---- clipboard (text) -------------------------------------------------------------

struct ClipShared {
    app: AppHandle,
    input: OnceLock<RdpInputSender>,
    /// Text this side offers to the remote.
    local: StdMutex<Option<String>>,
    /// Last text received from the remote (not echoed back).
    last_remote: StdMutex<Option<String>>,
    events: Channel<serde_json::Value>,
}

impl ClipShared {
    fn send(&self, m: ClipboardMessage) {
        if let Some(i) = self.input.get() {
            let _ = i.send_clipboard(m);
        }
    }
    fn offer(&self) {
        if self.local.lock().unwrap().is_some() {
            self.send(ClipboardMessage::SendInitiateCopy(vec![ClipboardFormat::new(ClipboardFormatId::CF_UNICODETEXT)]));
        }
    }
}

struct ClipFactory(Arc<ClipShared>);

impl CliprdrBackendFactory for ClipFactory {
    fn build_cliprdr_backend(&self) -> Box<dyn CliprdrBackend> {
        Box::new(TextClipboard(self.0.clone()))
    }
}

struct TextClipboard(Arc<ClipShared>);

impl std::fmt::Debug for TextClipboard {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str("TextClipboard")
    }
}

ironrdp_core::impl_as_any!(TextClipboard);

impl CliprdrBackend for TextClipboard {
    fn temporary_directory(&self) -> &str {
        ".cliprdr"
    }
    fn client_capabilities(&self) -> ClipboardGeneralCapabilityFlags {
        ClipboardGeneralCapabilityFlags::empty()
    }
    fn on_ready(&mut self) {}
    fn on_request_format_list(&mut self) {
        self.0.offer();
    }
    fn on_process_negotiated_capabilities(&mut self, _capabilities: ClipboardGeneralCapabilityFlags) {}
    fn on_remote_copy(&mut self, available_formats: &[ClipboardFormat]) {
        // Fetch remote text right away, so a copy there is a copy here.
        if available_formats.iter().any(|f| f.id == ClipboardFormatId::CF_UNICODETEXT) {
            self.0.send(ClipboardMessage::SendInitiatePaste(ClipboardFormatId::CF_UNICODETEXT));
        }
    }
    fn on_format_data_request(&mut self, request: FormatDataRequest) {
        let text = self.0.local.lock().unwrap().clone();
        let resp = match text {
            Some(t) if request.format == ClipboardFormatId::CF_UNICODETEXT => FormatDataResponse::new_unicode_string(&t),
            _ => FormatDataResponse::new_error(),
        };
        self.0.send(ClipboardMessage::SendFormatData(resp.into_owned()));
    }
    fn on_format_data_response(&mut self, response: FormatDataResponse<'_>) {
        if response.is_error() {
            return;
        }
        let Ok(text) = response.to_unicode_string() else { return };
        let text = text.trim_end_matches('\0').to_string();
        *self.0.last_remote.lock().unwrap() = Some(text.clone());
        use tauri_plugin_clipboard_manager::ClipboardExt as _;
        if self.0.app.clipboard().write_text(text.clone()).is_ok() {
            let _ = self.0.events.send(json!({ "type": "clipboard", "chars": text.chars().count() }));
        }
    }
    fn on_file_contents_request(&mut self, _request: FileContentsRequest) {}
    fn on_file_contents_response(&mut self, _response: FileContentsResponse<'_>) {}
    fn on_lock(&mut self, _data_id: LockDataId) {}
    fn on_unlock(&mut self, _data_id: LockDataId) {}
}

/// Offer local text to the remote: `text` if given (mobile "send text"), else
/// whatever is on the system clipboard (desktop: called when the pane gains focus).
#[tauri::command]
pub async fn rdp_clipboard_push(state: State<'_, RdpState>, session_id: String, text: Option<String>) -> Result<bool, String> {
    let s = state.get(&session_id)?;
    let text = match text {
        Some(t) => Some(t),
        None => {
            use tauri_plugin_clipboard_manager::ClipboardExt as _;
            s.clip.app.clipboard().read_text().ok()
        }
    };
    let Some(text) = text.filter(|t| !t.is_empty()) else { return Ok(false) };
    if s.clip.last_remote.lock().unwrap().as_deref() == Some(text.as_str()) {
        return Ok(false); // came from the remote — nothing new to offer
    }
    {
        let mut local = s.clip.local.lock().unwrap();
        if local.as_deref() == Some(text.as_str()) {
            return Ok(false);
        }
        *local = Some(text);
    }
    s.clip.offer();
    Ok(true)
}

// ---- certificate pins (TOFU) --------------------------------------------------------

fn fingerprint(der: &[u8]) -> String {
    let digest = sha2::Sha256::digest(der);
    format!("SHA256:{}", base64::engine::general_purpose::STANDARD_NO_PAD.encode(digest))
}

fn pins_path(app: &AppHandle) -> Option<std::path::PathBuf> {
    let dir = app.path().app_data_dir().ok()?;
    let _ = std::fs::create_dir_all(&dir);
    Some(dir.join("rdp_known_certs.json"))
}

fn load_pins(app: &AppHandle) -> HashMap<String, String> {
    pins_path(app)
        .and_then(|p| std::fs::read_to_string(p).ok())
        .and_then(|s| serde_json::from_str(&s).ok())
        .unwrap_or_default()
}

fn save_pins(app: &AppHandle, pins: &HashMap<String, String>) -> Result<(), String> {
    let path = pins_path(app).ok_or("no app data dir")?;
    let raw = serde_json::to_string_pretty(pins).map_err(|e| format!("serialize: {e}"))?;
    std::fs::write(path, raw).map_err(|e| format!("write certificate pins: {e}"))
}

/// Trust (pin) a server certificate the user reviewed; the pane reconnects after.
#[tauri::command]
pub fn rdp_trust_cert(app: AppHandle, host_key: String, fingerprint: String) -> Result<(), String> {
    let mut pins = load_pins(&app);
    pins.insert(host_key, fingerprint);
    save_pins(&app, &pins)
}

#[tauri::command]
pub fn rdp_known_certs(app: AppHandle) -> HashMap<String, String> {
    load_pins(&app)
}

#[tauri::command]
pub fn rdp_forget_cert(app: AppHandle, host_key: String) -> Result<(), String> {
    let mut pins = load_pins(&app);
    if pins.remove(&host_key).is_some() {
        save_pins(&app, &pins)?;
    }
    Ok(())
}

// ---- .rdp file import -----------------------------------------------------------------

/// Parse a Microsoft `.rdp` file into an (unsaved) profile draft. Passwords in
/// `.rdp` files are DPAPI blobs bound to the Windows user who saved them, so
/// they are never imported — the user types the password once in the editor.
#[tauri::command]
pub fn rdp_parse_file(text: String, file_name: Option<String>) -> Result<RdpProfile, String> {
    let mut kv: HashMap<String, String> = HashMap::new();
    for line in text.lines() {
        let line = line.trim_start_matches('\u{feff}').trim();
        let mut parts = line.splitn(3, ':');
        let (Some(k), Some(_ty), Some(v)) = (parts.next(), parts.next(), parts.next()) else { continue };
        kv.insert(k.trim().to_ascii_lowercase(), v.trim().to_string());
    }
    let addr = kv.get("full address").or_else(|| kv.get("alternate full address")).cloned().unwrap_or_default();
    if addr.is_empty() {
        return Err("This .rdp file has no “full address”.".into());
    }
    let port_override = kv.get("server port").and_then(|p| p.parse::<u16>().ok());
    let (host, port) = split_host_port(&addr, port_override.unwrap_or(3389));
    let int = |k: &str| kv.get(k).and_then(|v| v.parse::<i64>().ok());
    let nonempty = |k: &str| kv.get(k).map(|v| v.trim().to_string()).filter(|v| !v.is_empty());

    let gateway_used = matches!(int("gatewayusagemethod"), Some(1) | Some(2)) || int("gatewayusagemethod").is_none();
    let gateway_host = nonempty("gatewayhostname").filter(|_| gateway_used);
    let resolution = match (int("screen mode id"), int("desktopwidth"), int("desktopheight")) {
        (Some(1), Some(w), Some(h)) if w > 0 && h > 0 => Some(format!("{w}x{h}")),
        _ => None,
    };
    let name = file_name
        .map(|n| n.trim_end_matches(".rdp").trim_end_matches(".RDP").to_string())
        .filter(|n| !n.is_empty())
        .unwrap_or_else(|| host.clone());
    Ok(RdpProfile {
        name,
        host,
        port,
        user: nonempty("username").unwrap_or_default(),
        domain: nonempty("domain"),
        gateway_user: gateway_host.as_ref().and(nonempty("gatewayusername")),
        gateway_same_creds: gateway_host.as_ref().map(|_| !matches!(int("promptcredentialonce"), Some(0))),
        gateway_host,
        resolution,
        clipboard: int("redirectclipboard").map(|v| v != 0),
        admin_session: int("administrative session").map(|v| v != 0),
        audio: int("audiomode").map(|v| v == 0),
        kdc_proxy: nonempty("kdcproxyname").map(|k| if k.contains("://") { k } else { format!("https://{k}/KdcProxy") }),
        ..Default::default()
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn mozilla_roots_pem_parses_back() {
        use rustls::pki_types::{pem::PemObject as _, CertificateDer};
        let pem = mozilla_roots_pem();
        let parsed: Vec<_> = CertificateDer::pem_slice_iter(pem.as_bytes())
            .collect::<Result<_, _>>()
            .expect("valid PEM");
        assert_eq!(parsed.len(), webpki_root_certs::TLS_SERVER_ROOT_CERTS.len());
        assert!(parsed.len() > 100);
        assert_eq!(parsed[0].as_ref(), webpki_root_certs::TLS_SERVER_ROOT_CERTS[0].as_ref());
    }

    /// Live check against a real RDP server (e.g. an xrdp container):
    /// `RDP_TEST_ADDR=127.0.0.1:33890 RDP_TEST_USER=… RDP_TEST_PASS=… cargo test --lib live_rdp -- --ignored --nocapture`
    /// Connects with the same settings rdp_connect uses, waits for the desktop,
    /// sends input, resizes, and writes the framebuffer to RDP_TEST_SHOT (BMP).
    #[tokio::test(flavor = "multi_thread")]
    #[ignore]
    async fn live_rdp_smoke() {
        let Ok(addr) = std::env::var("RDP_TEST_ADDR") else { return };
        #[allow(deprecated)]
        let _ = rustls::crypto::ring::default_provider().install_default(); // as lib.rs does at startup
        let user = std::env::var("RDP_TEST_USER").unwrap_or_default();
        let pass = std::env::var("RDP_TEST_PASS").unwrap_or_default();
        let seen_cert: Arc<StdMutex<Option<String>>> = Arc::default();
        let seen = seen_cert.clone();
        let builder = ConfigBuilder::new()
            .with_destination(Destination::new(addr.clone()).unwrap())
            .with_username(user)
            .with_password(pass)
            .with_autologon(true)
            .with_desktop_width(1280)
            .with_desktop_height(800)
            .with_desktop_scale_factor(100)
            .with_client_name("BalauDeck")
            .with_client_build(client_build())
            .with_client_dir("C:\\Windows\\System32\\mstscax.dll")
            .with_platform(platform())
            .with_certificate_validation(ironrdp_tls::CertificateValidation::Strict)
            .with_certificate_validation_callback(Arc::new(move |der: &[u8], endpoint: &str, err: &str| {
                eprintln!("cert callback: endpoint={endpoint} error={err}");
                *seen.lock().unwrap() = Some(fingerprint(der));
                true // the test trusts it, as after the user's "Trust & connect"
            }))
            .with_keyboard_layout(layout_id("040c").unwrap_or(0))
            .with_clipboard(ClipboardType::Enable);
        assert!(builder.missing().is_empty(), "missing: {:?}", builder.missing());
        let config = builder.build().expect("config");
        let (tx, mut rx) = output_channel(64);
        let client = RdpClient::new(config, tx).with_desktop_updates();
        let input = client.input_sender();
        let rt = tokio::runtime::Handle::current();
        std::thread::spawn(move || rt.block_on(client.run()));

        let mut fb = Framebuffer::default();
        let mut connected = false;
        let mut updates = 0usize;
        let mut sent_input = false;
        let mut resized_to: Option<(u16, u16)> = None;
        let mut input_at = Instant::now();
        let deadline = Instant::now() + Duration::from_secs(60);
        let mut db = Database::new();
        while Instant::now() < deadline {
            let ev = match tokio::time::timeout(Duration::from_secs(2), rx.recv()).await {
                Ok(Some(ev)) => ev,
                Ok(None) => break,
                Err(_) => {
                    if connected && updates > 0 && !sent_input {
                        // Move the mouse, click on the desktop, type through the Unicode path.
                        let mut ops = vec![
                            Operation::MouseMove(MousePosition { x: 640, y: 400 }),
                            Operation::MouseButtonPressed(MouseButton::Left),
                            Operation::MouseButtonReleased(MouseButton::Left),
                        ];
                        for c in "hi".chars() {
                            ops.push(Operation::UnicodeKeyPressed(c));
                            ops.push(Operation::UnicodeKeyReleased(c));
                        }
                        let fast: Vec<_> = db.apply(ops).into_iter().collect();
                        input.try_send(RdpInputEvent::FastPath(fast.into_iter().collect())).expect("input");
                        input
                            .try_send(RdpInputEvent::Resize {
                                width: 1024,
                                height: 768,
                                scale_factor: 100,
                                physical_size: None,
                            })
                            .expect("resize");
                        sent_input = true;
                        input_at = Instant::now();
                        continue;
                    }
                    if sent_input && (resized_to.is_some() || Instant::now() > input_at + Duration::from_secs(12)) {
                        break;
                    }
                    continue;
                }
            };
            match ev {
                RdpOutputEvent::Connected => {
                    eprintln!("connected");
                    connected = true;
                }
                RdpOutputEvent::DesktopUpdate(u) => {
                    let (buf, w, h, region) = u.into_parts();
                    if fb.resize(w.get(), h.get()) {
                        eprintln!("desktop {}x{}", w.get(), h.get());
                        if sent_input {
                            resized_to = Some((w.get(), h.get()));
                        }
                    }
                    fb.blit(region, &buf);
                    updates += 1;
                }
                RdpOutputEvent::DesktopSize(ds) => {
                    eprintln!("desktop size event {}x{}", ds.width, ds.height);
                    if sent_input {
                        resized_to = Some((ds.width, ds.height));
                    }
                }
                RdpOutputEvent::PointerBitmap(p) => eprintln!("pointer bitmap {}x{}", p.width, p.height),
                RdpOutputEvent::ConnectionFailure(e) => panic!("connection failure: {e}"),
                RdpOutputEvent::Terminated(r) => {
                    eprintln!("terminated: {:?}", r.as_ref().map(|r| r.description()).map_err(|e| e.to_string()));
                    break;
                }
                other => eprintln!("event: {}", format!("{other:?}").chars().take(120).collect::<String>()),
            }
        }
        input.request_close();
        eprintln!("updates={updates} cert={:?} resized_to={resized_to:?}", seen_cert.lock().unwrap());
        assert!(connected, "never connected");
        assert!(updates > 0, "no desktop updates");
        let non_black = fb.px.iter().filter(|&&p| p & 0xFFFFFF != 0).count();
        eprintln!("framebuffer {}x{}, non-black pixels {non_black}", fb.w, fb.h);
        assert!(non_black > 0, "desktop is all black");
        // Packet encoding round-trip on the real frame.
        fb.dirty.clear();
        fb.mark(Rect { x: 0, y: 0, w: fb.w, h: fb.h });
        let pkt = fb.take_packet();
        assert_eq!(pkt.len(), 8 + 8 + fb.w as usize * fb.h as usize * 4);
        if let Ok(path) = std::env::var("RDP_TEST_SHOT") {
            let (w, h) = (fb.w as u32, fb.h as u32);
            let mut bmp = Vec::with_capacity(54 + (w * h * 4) as usize);
            bmp.extend_from_slice(b"BM");
            bmp.extend_from_slice(&(54 + w * h * 4).to_le_bytes());
            bmp.extend_from_slice(&[0; 4]);
            bmp.extend_from_slice(&54u32.to_le_bytes());
            bmp.extend_from_slice(&40u32.to_le_bytes());
            bmp.extend_from_slice(&(w as i32).to_le_bytes());
            bmp.extend_from_slice(&(-(h as i32)).to_le_bytes());
            bmp.extend_from_slice(&1u16.to_le_bytes());
            bmp.extend_from_slice(&32u16.to_le_bytes());
            bmp.extend_from_slice(&[0; 24]);
            for p in &fb.px {
                bmp.extend_from_slice(&[(*p & 0xFF) as u8, (*p >> 8 & 0xFF) as u8, (*p >> 16 & 0xFF) as u8, 0xFF]);
            }
            std::fs::write(&path, bmp).unwrap();
        }
    }

    /// A refused TCP connect must name the cause, not just "[TCP connect] custom error".
    #[tokio::test(flavor = "multi_thread")]
    async fn refused_connect_reports_cause() {
        #[allow(deprecated)]
        let _ = rustls::crypto::ring::default_provider().install_default();
        // A local port that was just free: nothing listens there.
        let port = std::net::TcpListener::bind("127.0.0.1:0").unwrap().local_addr().unwrap().port();
        let config = ConfigBuilder::new()
            .with_destination(Destination::new(format!("127.0.0.1:{port}")).unwrap())
            .with_username("u")
            .with_password("p")
            .with_desktop_width(800)
            .with_desktop_height(600)
            .with_client_name("BalauDeck")
            .with_client_build(client_build())
            .with_client_dir("C:\\Windows\\System32\\mstscax.dll")
            .with_platform(platform())
            .build()
            .unwrap();
        let (tx, mut rx) = output_channel(8);
        let client = RdpClient::new(config, tx);
        let rt = tokio::runtime::Handle::current();
        std::thread::spawn(move || rt.block_on(client.run()));
        let mut msg = None;
        while let Ok(Some(ev)) = tokio::time::timeout(Duration::from_secs(10), rx.recv()).await {
            match ev {
                RdpOutputEvent::ConnectionFailure(e) => {
                    msg = Some(friendly_error(&error_chain(&e)));
                    break;
                }
                RdpOutputEvent::Terminated(Err(e)) => {
                    msg = Some(friendly_error(&error_chain(&e)));
                    break;
                }
                RdpOutputEvent::Terminated(Ok(_)) => break,
                _ => {}
            }
        }
        let msg = msg.expect("a connection error");
        eprintln!("{msg}");
        assert!(msg.to_lowercase().contains("refused"), "cause missing: {msg}");
        assert!(msg.contains("Nothing is listening"), "hint missing: {msg}");
    }

    #[test]
    fn host_port_parsing() {
        assert_eq!(split_host_port("srv", 3389), ("srv".into(), 3389));
        assert_eq!(split_host_port("srv:3390", 3389), ("srv".into(), 3390));
        assert_eq!(split_host_port("[::1]:3391", 3389), ("::1".into(), 3391));
        assert_eq!(split_host_port("fe80::1", 3389), ("fe80::1".into(), 3389));
    }

    #[test]
    fn user_domain_split() {
        assert_eq!(split_user("CORP\\alice", None), ("alice".into(), Some("CORP".into())));
        assert_eq!(split_user("alice", Some("CORP")), ("alice".into(), Some("CORP".into())));
        assert_eq!(split_user("alice@corp.example", None), ("alice@corp.example".into(), None));
    }

    #[test]
    fn clamp_keeps_width_even() {
        assert_eq!(clamp_size(1001, 700), (1000, 700));
        assert_eq!(clamp_size(10, 10), (200, 200));
    }

    #[test]
    fn dirty_rects_merge_and_pack() {
        let mut fb = Framebuffer::default();
        fb.resize(100, 100);
        fb.mark(Rect { x: 0, y: 0, w: 10, h: 10 });
        fb.mark(Rect { x: 5, y: 5, w: 10, h: 10 });
        assert_eq!(fb.dirty, vec![Rect { x: 0, y: 0, w: 15, h: 15 }]);
        fb.mark(Rect { x: 50, y: 50, w: 2, h: 2 });
        assert_eq!(fb.dirty.len(), 2);
        let pkt = fb.take_packet();
        assert_eq!(pkt[0], 1);
        assert_eq!(u16::from_le_bytes([pkt[2], pkt[3]]), 2);
        assert_eq!(pkt.len(), 8 + (8 + 15 * 15 * 4) + (8 + 2 * 2 * 4));
        assert!(fb.dirty.is_empty());
    }

    #[test]
    fn blit_copies_region_and_converts() {
        let mut fb = Framebuffer::default();
        fb.resize(4, 4);
        let region = ironrdp_pdu::geometry::InclusiveRectangle { left: 1, top: 1, right: 2, bottom: 1 };
        fb.blit(region, &[0x00112233, 0x00445566]);
        assert_eq!(fb.px[5], 0x00112233);
        assert_eq!(fb.px[6], 0x00445566);
        let pkt = fb.take_packet();
        assert_eq!(&pkt[16..20], &[0x11, 0x22, 0x33, 0xFF]);
    }

    #[test]
    fn big_updates_collapse_to_one_rect() {
        let mut fb = Framebuffer::default();
        fb.resize(100, 100);
        for i in 0..30u16 {
            fb.mark(Rect { x: (i % 10) * 10, y: (i / 10) * 30, w: 5, h: 5 });
        }
        assert_eq!(fb.dirty.len(), 1);
    }

    #[test]
    fn parses_rdp_file() {
        let f = "full address:s:win.example.com:3390\r\nusername:s:CORP\\bob\r\ngatewayhostname:s:rdg.example.com\r\ngatewayusagemethod:i:1\r\nscreen mode id:i:1\r\ndesktopwidth:i:1600\r\ndesktopheight:i:900\r\nredirectclipboard:i:0\r\naudiomode:i:0\r\n";
        let p = rdp_parse_file(f.into(), Some("Server.rdp".into())).unwrap();
        assert_eq!(p.name, "Server");
        assert_eq!(p.host, "win.example.com");
        assert_eq!(p.port, 3390);
        assert_eq!(p.user, "CORP\\bob");
        assert_eq!(p.gateway_host.as_deref(), Some("rdg.example.com"));
        assert_eq!(p.resolution.as_deref(), Some("1600x900"));
        assert_eq!(p.clipboard, Some(false));
        assert_eq!(p.audio, Some(true));
    }
}
