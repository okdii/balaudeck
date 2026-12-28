//! Embedded VNC sessions, drawn by the same pane as Remote Desktop.
//!
//! The RFB protocol runs in Rust on `vnc-rs`: handshake, VNC password and Apple
//! Remote Desktop (macOS Screen Sharing) sign-in, and the Raw / CopyRect / ZRLE
//! / Tight decoders. Pixels go to the pane exactly like RDP's (rdp.rs: shadow
//! framebuffer, dirty rectangles, one acked frame in flight), so the pane code
//! is shared. Passwords are read from the keychain here and never reach the
//! webview.
//!
//! RFB itself is unencrypted: the editor steers connections through an SSH
//! host, which this module turns into a local port forward.
//!
//! Input arrives in the pane's RDP format (PC/AT scancodes plus the browser's
//! `key` value) and is turned into X11 keysyms, which is what VNC servers take.

use std::collections::HashMap;
use std::future::Ready;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, Mutex as StdMutex};
use std::time::{Duration, Instant};

use base64::Engine as _;
use serde::{Deserialize, Serialize};
use serde_json::json;
use tauri::ipc::{Channel, InvokeResponseBody};
use tauri::{AppHandle, Manager, State};
use tokio::sync::Notify;
use vnc::{PixelFormat, VncClient, VncConnector, VncEncoding, VncError, VncEvent, X11Event};

use crate::profiles::VncProfile;
use crate::rdp::{error_chain, Framebuffer, Rect, Stats, ACK_TIMEOUT};

/// Servers without continuous updates answer one request with one update. The
/// next request goes out as soon as an update starts arriving, so one is always
/// waiting there. While the screen is idle it is re-sent this often, in case a
/// server dropped one.
const REFRESH_IDLE: Duration = Duration::from_millis(500);
/// While the screen is changing, more requests follow at this pace: with one
/// per update, a link with a 50 ms round trip shows 20 frames a second at most.
/// The server merges those it has no change for yet.
const REFRESH_BUSY: Duration = Duration::from_millis(16);
/// The screen counts as changing for this long after an update.
const BUSY: Duration = Duration::from_millis(250);
/// A frame is drawn when an update is complete. One that takes longer than this
/// to arrive (a full screen over a slow link) is drawn as it comes in.
const PARTIAL_FRAME: Duration = Duration::from_millis(30);
const CONNECT_TIMEOUT: Duration = Duration::from_secs(15);

// ---- session registry --------------------------------------------------------

#[derive(Default)]
struct InputState {
    /// Keysym sent for each held key, so its release matches even if the
    /// modifiers changed in between (Shift+1 pressed, Shift released, 1 released).
    held: HashMap<u16, HeldKey>,
    /// The server takes key positions (QEMU Extended Key Event).
    positions: bool,
    buttons: u8,
    x: u16,
    y: u16,
    wheel_v: i32,
    wheel_h: i32,
}

/// What a key press was sent as.
#[derive(Clone, Copy, PartialEq, Debug)]
enum HeldKey {
    Sym(u32),
    /// Keysym + XT keycode.
    Pos(u32, u32),
}

impl HeldKey {
    fn event(self, down: bool) -> X11Event {
        match self {
            HeldKey::Sym(ks) => X11Event::KeyEvent((ks, down).into()),
            HeldKey::Pos(ks, code) => X11Event::ExtendedKeyEvent(ks, code, down),
        }
    }
}

struct Session {
    client: VncClient,
    ack: Arc<Notify>,
    stop: Arc<Notify>,
    stopped: AtomicBool,
    input: StdMutex<InputState>,
    view_only: bool,
    clipboard: bool,
    /// None only in tests, which run the pump without an app.
    app: Option<AppHandle>,
    last_remote: StdMutex<Option<String>>,
    last_local: StdMutex<Option<String>>,
    tunnel_id: Option<String>,
    /// Input counters for the trace (vnc_input runs outside the pump).
    input_events: AtomicU64,
    input_wait_max_us: AtomicU64,
}

// ---- trace ----------------------------------------------------------------------

/// Where a session's time goes, reported every couple of seconds as a `trace`
/// event (shown in the pane's status tooltip) and, with `BALAUDECK_VNC_TRACE=1`,
/// printed to stderr. vnc-rs decodes on its own task and doesn't say which
/// encoding a rectangle came in or when an update ends, so this measures what
/// the pump sees: how many update requests it sends, how fast decoded
/// rectangles arrive, how long the pane takes to draw a frame, and how long
/// input waits to be queued.
struct VncTrace {
    since: Instant,
    /// Incremental FramebufferUpdateRequests sent.
    requests: u32,
    /// Decoded rectangles (Raw/Tight/ZRLE/TRLE) and their pixels; JPEG rects; CopyRects.
    rects: u32,
    pixels: u64,
    jpeg: u32,
    copies: u32,
    /// Most rectangles taken in one drain of the engine's queue.
    max_drain: u32,
    /// Longest wait between two rectangles of the same burst.
    max_gap: Duration,
    last_rect: Option<Instant>,
    /// Frame sent → pane acked (drawn).
    acks: u32,
    ack_total: Duration,
    ack_max: Duration,
    ack_timeouts: u32,
    stderr: bool,
}

impl VncTrace {
    fn new(stderr: bool) -> Self {
        Self {
            since: Instant::now(),
            requests: 0,
            rects: 0,
            pixels: 0,
            jpeg: 0,
            copies: 0,
            max_drain: 0,
            max_gap: Duration::ZERO,
            last_rect: None,
            acks: 0,
            ack_total: Duration::ZERO,
            ack_max: Duration::ZERO,
            ack_timeouts: 0,
            stderr,
        }
    }

    fn rect(&mut self, pixels: u64) {
        let now = Instant::now();
        if let Some(t) = self.last_rect {
            let gap = now - t;
            // Gaps over half a second are the screen going idle, not a stall.
            if gap < Duration::from_millis(500) && gap > self.max_gap {
                self.max_gap = gap;
            }
        }
        self.last_rect = Some(now);
        self.rects += 1;
        self.pixels += pixels;
    }

    fn ack(&mut self, sent: Instant) {
        let d = sent.elapsed();
        self.acks += 1;
        self.ack_total += d;
        self.ack_max = self.ack_max.max(d);
    }

    fn report(&mut self, events: &Channel<serde_json::Value>, session: &Session) {
        let dt = self.since.elapsed().as_secs_f64();
        if dt < 2.0 {
            return;
        }
        let ms = |d: Duration| (d.as_secs_f64() * 10_000.0).round() / 10.0;
        let per_s = |n: f64| (n / dt * 10.0).round() / 10.0;
        let inputs = session.input_events.swap(0, Ordering::Relaxed);
        let input_wait = session.input_wait_max_us.swap(0, Ordering::Relaxed);
        let v = json!({
            "type": "trace",
            "req_s": per_s(self.requests as f64),
            "rects_s": per_s(self.rects as f64),
            "mpx_s": ((self.pixels as f64 / dt / 1e6) * 100.0).round() / 100.0,
            "jpeg": self.jpeg,
            "copies": self.copies,
            "max_drain": self.max_drain,
            "max_gap_ms": ms(self.max_gap),
            "ack_avg_ms": if self.acks > 0 { ms(self.ack_total / self.acks) } else { 0.0 },
            "ack_max_ms": ms(self.ack_max),
            "ack_timeouts": self.ack_timeouts,
            "input_s": per_s(inputs as f64),
            "input_wait_max_ms": (input_wait as f64 / 100.0).round() / 10.0,
        });
        if self.stderr {
            eprintln!("[vnc trace] {v}");
        }
        let _ = events.send(v);
        *self = Self::new(self.stderr);
    }
}

#[derive(Default)]
pub struct VncState {
    sessions: StdMutex<HashMap<String, Arc<Session>>>,
}

impl VncState {
    fn get(&self, id: &str) -> Result<Arc<Session>, String> {
        self.sessions.lock().unwrap().get(id).cloned().ok_or_else(|| "this VNC session has ended".to_string())
    }
}

fn end(s: &Session) {
    if !s.stopped.swap(true, Ordering::SeqCst) {
        s.stop.notify_one();
    }
}

// ---- connect ------------------------------------------------------------------

#[derive(Deserialize)]
pub struct VncConnectRequest {
    pub session_id: String,
    #[serde(default)]
    pub profile_id: Option<String>,
    #[serde(default)]
    pub adhoc: Option<VncProfile>,
    #[serde(default)]
    pub password: Option<String>,
    /// Pane size in remote pixels, used when the profile asks to follow it.
    #[serde(default)]
    pub width: u16,
    #[serde(default)]
    pub height: u16,
}

#[derive(Serialize)]
pub struct VncConnectInfo {
    pub session_id: String,
    pub label: String,
    pub via: Option<String>,
    /// The server's own name for its desktop (not authenticated).
    pub desktop: String,
}

type AuthFuture = Ready<Result<String, VncError>>;

/// Map engine errors to messages the pane acts on. `NEED_CREDENTIALS:` opens
/// the sign-in dialog (same contract as rdp_connect).
fn connect_error(e: VncError, has_user: bool) -> String {
    match e {
        VncError::NoPassword => "NEED_CREDENTIALS: this VNC server asks for a password.".into(),
        VncError::WrongPassword => "NEED_CREDENTIALS: the password was rejected.".into(),
        VncError::ArdAuthFailed(r) => format!("NEED_CREDENTIALS: the Mac rejected that user name or password ({r})."),
        VncError::ArdNotOffered => "This server doesn't offer sign-in with a user account (Apple Remote Desktop). Clear the user name to use a VNC password.".into(),
        VncError::General(m) if m.contains("apart from Vnc Auth") => {
            if has_user {
                "This server uses a sign-in method BalauDeck doesn't support (only none, VNC password and Apple Remote Desktop).".into()
            } else {
                "NEED_CREDENTIALS: this server signs in with a user account — on a Mac, use your Mac user name and password.".into()
            }
        }
        VncError::General(m) if m.to_ascii_lowercase().contains("auth") => format!("NEED_CREDENTIALS: {m}"),
        other => friendly_error(&error_chain(&other)),
    }
}

fn friendly_error(raw: &str) -> String {
    let l = raw.to_ascii_lowercase();
    let hint = if l.contains("connection refused") || l.contains("os error 61") || l.contains("os error 111") {
        Some("Nothing is listening on that port — is screen sharing / the VNC server running, and is the port right (5900 for display :0)?")
    } else if l.contains("no route to host") || l.contains("network is unreachable") || l.contains("host is down") {
        Some("This device can't reach that address — are you on the right network or VPN? For a private address, route through an SSH host.")
    } else if l.contains("timed out") || l.contains("timeout") {
        Some("The computer didn't answer. Check the address and the firewall, or route through an SSH host.")
    } else if l.contains("early eof") || l.contains("connection reset") || l.contains("broken pipe") {
        Some("The server closed the connection — it may allow only one viewer, or refuse this address.")
    } else if l.contains("lookup") || l.contains("resolve") || l.contains("nodename") {
        Some("The host name couldn't be resolved.")
    } else {
        None
    };
    match hint {
        Some(h) => format!("{h}\n\n{raw}"),
        None => raw.to_string(),
    }
}

#[tauri::command]
pub async fn vnc_connect(
    app: AppHandle,
    state: State<'_, VncState>,
    tunnels: State<'_, crate::tunnel::TunnelState>,
    req: VncConnectRequest,
    frames: Channel<InvokeResponseBody>,
    events: Channel<serde_json::Value>,
) -> Result<VncConnectInfo, String> {
    let previous = state.sessions.lock().unwrap().remove(&req.session_id);
    if let Some(old) = previous {
        end(&old);
    }

    let store = crate::profiles::profile_store(&app)?;
    let (profile, saved) = match (&req.profile_id, &req.adhoc) {
        (Some(id), _) => (
            store.vnc.iter().find(|p| &p.id == id).cloned().ok_or("This VNC connection was deleted.")?,
            true,
        ),
        (None, Some(p)) => (p.clone(), false),
        (None, None) => return Err("nothing to connect to".into()),
    };
    if profile.host.trim().is_empty() {
        return Err("Enter the computer's host name or IP address.".into());
    }
    let port = if profile.port == 0 { 5900 } else { profile.port };
    let target = format!("{}:{}", profile.host.trim(), port);

    let password = req.password.clone().filter(|s| !s.is_empty()).or_else(|| {
        if saved {
            crate::profiles::get_secret("vnc", &profile.id, "password").ok().flatten().filter(|s| !s.is_empty())
        } else {
            None
        }
    });
    let user = profile.user.trim().to_string();

    // Through a saved SSH host: a local port forward, then RFB to it.
    let mut via_label = None;
    let mut tunnel_id = None;
    let (dest_host, dest_port) = match profile.via_ssh_profile_id.as_deref().filter(|s| !s.is_empty()) {
        Some(ssh_id) => {
            let ssh = store
                .ssh
                .iter()
                .find(|p| p.id == ssh_id)
                .ok_or("The SSH host this VNC connection goes through was deleted — pick another in Edit.")?;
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

    let _ = events.send(json!({ "type": "status", "text": "Connecting…" }));
    let handshake = async {
        let tcp = tokio::net::TcpStream::connect((dest_host.as_str(), dest_port)).await.map_err(VncError::IoError)?;
        let _ = tcp.set_nodelay(true);
        let mut connector = VncConnector::<_, AuthFuture>::new(tcp)
            .allow_shared(profile.shared.unwrap_or(true))
            .set_pixel_format(PixelFormat::rgba());
        for e in encodings(profile.quality.as_deref()) {
            connector = connector.add_encoding(e);
        }
        if let Some(pw) = &password {
            connector = connector.set_auth_method(std::future::ready(Ok(pw.clone())));
            if !user.is_empty() {
                connector = connector.set_ard_credentials(user.clone(), pw.clone());
            }
        }
        connector.build()?.try_start().await?.finish()
    };
    let client = match tokio::time::timeout(CONNECT_TIMEOUT, handshake).await {
        Ok(Ok(c)) => c,
        Ok(Err(e)) => {
            if let Some(t) = &tunnel_id {
                tunnels.stop(t).await;
            }
            return Err(connect_error(e, !user.is_empty()));
        }
        Err(_) => {
            if let Some(t) = &tunnel_id {
                tunnels.stop(t).await;
            }
            return Err(friendly_error(&format!("connecting to {target} timed out")));
        }
    };

    let desktop = client.server_name().to_string();
    let ack = Arc::new(Notify::new());
    let session = Arc::new(Session {
        client,
        ack: ack.clone(),
        stop: Arc::new(Notify::new()),
        stopped: AtomicBool::new(false),
        input: StdMutex::default(),
        view_only: profile.view_only.unwrap_or(false),
        clipboard: profile.clipboard.unwrap_or(true),
        app: Some(app.clone()),
        last_remote: StdMutex::new(None),
        last_local: StdMutex::new(None),
        tunnel_id: tunnel_id.clone(),
        input_events: AtomicU64::new(0),
        input_wait_max_us: AtomicU64::new(0),
    });
    state.sessions.lock().unwrap().insert(req.session_id.clone(), session.clone());

    let follow = (profile.resolution.as_deref() == Some("fit") && req.width >= 200 && req.height >= 200).then_some((req.width, req.height));
    tauri::async_runtime::spawn(pump(app.clone(), req.session_id.clone(), session, frames, events, follow));

    let label = if desktop.trim().is_empty() || desktop == target { target } else { format!("{desktop} ({target})") };
    Ok(VncConnectInfo { session_id: req.session_id, label, via: via_label, desktop })
}

// ---- frame pump -----------------------------------------------------------------

/// RFB `rgba()` pixels ([r, g, b, x] bytes) → the shadow framebuffer's 0x00RRGGBB.
fn rgba_to_rgb32(data: &[u8]) -> Vec<u32> {
    data.chunks_exact(4).map(|p| (p[0] as u32) << 16 | (p[1] as u32) << 8 | p[2] as u32).collect()
}

/// Tight JPEG quality (None = no JPEG) and zlib level for a profile's quality.
fn quality_levels(quality: Option<&str>) -> (Option<u8>, u8) {
    match quality.unwrap_or("medium") {
        "low" => (Some(3), 9),
        "high" => (Some(8), 4),
        "lossless" => (None, 6),
        _ => (Some(6), 6),
    }
}

/// What the server may send, in order of preference, and the options it's told.
fn encodings(quality: Option<&str>) -> Vec<VncEncoding> {
    // Tight JPEG for photo-like areas (video, wallpapers): without a quality
    // level the server sends them as lossless zlib, several times the data.
    // "lossless" keeps that.
    let (jpeg, zlib) = quality_levels(quality);
    let mut out = vec![
        VncEncoding::CopyRect,
        VncEncoding::Tight,
        VncEncoding::Zrle,
        VncEncoding::Trle,
        VncEncoding::Raw,
        VncEncoding::CursorPseudo,
        VncEncoding::DesktopSizePseudo,
        VncEncoding::ExtendedDesktopSizePseudo,
        VncEncoding::LastRectPseudo,
        VncEncoding::ExtendedKeyEventPseudo,
        VncEncoding::FencePseudo,
        VncEncoding::ContinuousUpdatesPseudo,
    ];
    out.extend(jpeg.map(VncEncoding::quality_level));
    out.push(VncEncoding::compress_level(zlib));
    out
}

/// A Tight JPEG rectangle to 0x00RRGGBB pixels (sent when we ask for a quality
/// level, see `quality_levels`); a bad one is skipped.
fn jpeg_to_rgb32(data: &[u8]) -> Option<Vec<u32>> {
    use zune_jpeg::zune_core::{colorspace::ColorSpace, options::DecoderOptions};
    let opts = DecoderOptions::default().jpeg_set_out_colorspace(ColorSpace::RGB);
    let rgb = zune_jpeg::JpegDecoder::new_with_options(std::io::Cursor::new(data), opts).decode().ok()?;
    Some(rgb.chunks_exact(3).map(|p| (p[0] as u32) << 16 | (p[1] as u32) << 8 | p[2] as u32).collect())
}

async fn pump(
    app: AppHandle,
    id: String,
    session: Arc<Session>,
    frames: Channel<InvokeResponseBody>,
    events: Channel<serde_json::Value>,
    follow: Option<(u16, u16)>,
) {
    view(&session, &frames, &events, follow).await;

    let state = app.state::<VncState>();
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

/// Run the session until it ends: server updates in, frames for the pane out.
async fn view(
    session: &Arc<Session>,
    frames: &Channel<InvokeResponseBody>,
    events: &Channel<serde_json::Value>,
    follow: Option<(u16, u16)>,
) {
    let mut fb = Framebuffer::default();
    let mut stats = Stats::new();
    let mut trace = VncTrace::new(std::env::var_os("BALAUDECK_VNC_TRACE").is_some());
    let mut inflight: Option<Instant> = None;
    let mut last_refresh = Instant::now();
    let mut connected = false;
    let mut follow = follow;
    let mut reason: Option<String> = None;
    let client = session.client.clone();
    let mut queue = client.take_events().await;
    let mut batch = Vec::new();
    // The server sends changes by itself; otherwise each update is asked for.
    let mut continuous = false;
    // An update is arriving; a finished one is waiting to be drawn.
    let (mut updating, mut complete) = (false, false);
    let mut dirty_since: Option<Instant> = None;
    let mut last_update: Option<Instant> = None;

    'outer: loop {
        let (mut refresh, mut resized, mut pixels) = (false, false, false);
        let mut drained = 0u32;
        for ev in batch.drain(..) {
            match ev {
                VncEvent::SetResolution(s) => {
                    if fb.resize(s.width, s.height) {
                        resized = true;
                        let _ = events.send(json!({ "type": "size", "width": s.width, "height": s.height }));
                    }
                    if !connected {
                        connected = true;
                        let _ = events.send(json!({ "type": "connected" }));
                    }
                }
                VncEvent::DesktopUpdate(u) => {
                    if let Some(l) = u.layout {
                        if fb.resize(l.width, l.height) {
                            resized = true;
                            let _ = events.send(json!({ "type": "size", "width": l.width, "height": l.height }));
                        }
                    }
                }
                VncEvent::RawImage(r, data) => {
                    pixels = true;
                    drained += 1;
                    trace.rect(r.width as u64 * r.height as u64);
                    stats.update();
                    fb.blit_rows(r.x as usize, r.y as usize, r.width as usize, r.height as usize, &rgba_to_rgb32(&data));
                }
                VncEvent::JpegImage(r, data) => {
                    pixels = true;
                    drained += 1;
                    trace.jpeg += 1;
                    trace.rect(r.width as u64 * r.height as u64);
                    stats.update();
                    if let Some(px) = jpeg_to_rgb32(&data) {
                        fb.blit_rows(r.x as usize, r.y as usize, r.width as usize, r.height as usize, &px);
                    }
                }
                VncEvent::Copy(dst, src) => {
                    pixels = true;
                    drained += 1;
                    trace.copies += 1;
                    stats.update();
                    fb.copy_within(
                        Rect { x: dst.x, y: dst.y, w: dst.width, h: dst.height },
                        Rect { x: src.x, y: src.y, w: src.width, h: src.height },
                    );
                }
                VncEvent::SetCursor(r, data) => {
                    if r.width == 0 || r.height == 0 || data.is_empty() {
                        let _ = events.send(json!({ "type": "pointer", "mode": "hidden" }));
                    } else {
                        let _ = events.send(json!({
                            "type": "pointer", "mode": "bitmap",
                            "width": r.width, "height": r.height, "hx": r.x, "hy": r.y,
                            "rgba": base64::engine::general_purpose::STANDARD.encode(&data),
                        }));
                    }
                }
                VncEvent::Text(text) => {
                    if session.clipboard && !text.is_empty() {
                        *session.last_remote.lock().unwrap() = Some(text.clone());
                        use tauri_plugin_clipboard_manager::ClipboardExt as _;
                        if session.app.as_ref().is_some_and(|a| a.clipboard().write_text(text.clone()).is_ok()) {
                            let _ = events.send(json!({ "type": "clipboard", "chars": text.chars().count() }));
                        }
                    }
                }
                VncEvent::UpdateStart => {
                    updating = true;
                    if !continuous {
                        refresh = true;
                    }
                }
                VncEvent::UpdateEnd => {
                    updating = false;
                    complete |= !fb.dirty.is_empty();
                }
                VncEvent::ContinuousUpdatesSupported => {
                    if !continuous {
                        continuous = true;
                        resized = true;
                    }
                }
                VncEvent::Fence(flags, data) => {
                    if client.input(X11Event::Fence(flags, data)).await.is_err() {
                        break 'outer;
                    }
                }
                VncEvent::Error(e) => {
                    reason = Some(e);
                    break 'outer;
                }
                // Bell / pixel format: nothing to do.
                _ => {}
            }
        }
        if pixels && dirty_since.is_none() {
            dirty_since = Some(Instant::now());
        }

        trace.max_drain = trace.max_drain.max(drained);

        // Ask the server to follow the pane once it is drawing.
        // The layout (and so resize support) is known after the server's first
        // ExtendedDesktopSize report; servers without it never get asked.
        if let (Some((w, h)), true) = (follow, client.desktop_layout().is_some()) {
            follow = None;
            let c = client.clone();
            tokio::spawn(async move {
                let _ = c.resize_desktop(w, h).await;
            });
        }

        // The area is the whole desktop, so a new size has to be announced.
        if continuous && resized && client.input(X11Event::ContinuousUpdates).await.is_err() {
            break;
        }
        if refresh {
            last_update = Some(Instant::now());
        }
        // Not in the middle of an update: the link or the decoder is behind then.
        let ask_again = !continuous && !updating && last_update.is_some_and(|t| t.elapsed() < BUSY);
        let every = if ask_again { REFRESH_BUSY } else { REFRESH_IDLE };
        if connected && !continuous && (refresh || last_refresh.elapsed() >= every) {
            last_refresh = Instant::now();
            trace.requests += 1;
            if client.input(X11Event::Refresh).await.is_err() {
                break;
            }
        }

        if inflight.is_some_and(|t| t.elapsed() > ACK_TIMEOUT) {
            inflight = None;
            trace.ack_timeouts += 1;
        }
        // One frame at a time; what arrives while the pane draws joins the next.
        let late = dirty_since.is_some_and(|t| t.elapsed() >= PARTIAL_FRAME);
        if inflight.is_none() && !fb.dirty.is_empty() && (complete || !updating || late) {
            let packet = fb.take_packet();
            stats.frame(packet.len());
            if frames.send(InvokeResponseBody::Raw(packet)).is_err() {
                break; // pane gone
            }
            inflight = Some(Instant::now());
            complete = false;
            dirty_since = None;
        }
        stats.report(events);
        trace.report(events, session);

        // Nothing polls: this only bounds the wait for what has a deadline.
        let wait = match dirty_since {
            Some(t) if inflight.is_none() => PARTIAL_FRAME.saturating_sub(t.elapsed()).max(Duration::from_millis(1)),
            _ => REFRESH_IDLE,
        };
        let wait = if ask_again { wait.min(REFRESH_BUSY.saturating_sub(last_refresh.elapsed())) } else { wait };

        tokio::select! {
            _ = session.ack.notified(), if inflight.is_some() => {
                if let Some(t) = inflight.take() {
                    trace.ack(t);
                }
            }
            _ = session.stop.notified() => break,
            n = queue.recv_many(&mut batch, 64) => if n == 0 {
                // The connection closed (errors arrive as an event before this).
                if !session.stopped.load(Ordering::SeqCst) {
                    reason = Some(error_chain(&VncError::ClientNotRunning));
                }
                break;
            },
            _ = tokio::time::sleep(wait) => {}
        }
        if session.stopped.load(Ordering::SeqCst) {
            break;
        }
    }

    let _ = client.close().await;
    match reason {
        Some(r) => {
            let _ = events.send(json!({ "type": "error", "message": friendly_error(&format!("The VNC session ended: {r}")) }));
        }
        None => {
            let _ = events.send(json!({ "type": "closed", "reason": "user initiated" }));
        }
    }
}

// ---- input --------------------------------------------------------------------

/// The pane's input events (same shape as rdp::InputEv, plus the browser `key`).
#[derive(Deserialize, Debug)]
#[serde(tag = "t", rename_all = "lowercase")]
pub enum InputEv {
    /// `code`: PC/AT set-1 scancode; `k`: `KeyboardEvent.key` when from a keyboard.
    Key {
        code: u16,
        down: bool,
        #[serde(default)]
        k: Option<String>,
        /// Send the key's position, not the character it types here.
        #[serde(default)]
        pos: bool,
    },
    Uni { ch: String, down: bool },
    Move { x: u16, y: u16 },
    Btn { b: u8, down: bool },
    Wheel { v: bool, n: i16 },
    Release,
}

/// X11 keysym of a character: Latin-1 maps directly, the rest of Unicode is
/// 0x01000000 + code point.
fn char_keysym(c: char) -> u32 {
    match c {
        '\n' | '\r' => 0xff0d,
        '\t' => 0xff09,
        '\u{8}' => 0xff08,
        '\u{1b}' => 0xff1b,
        c if (c as u32) >= 0x20 && (c as u32) <= 0x7e => c as u32,
        c if (c as u32) >= 0xa0 && (c as u32) <= 0xff => c as u32,
        c => 0x0100_0000 + c as u32,
    }
}

/// Keysym of a PC/AT set-1 scancode on a US layout (unshifted).
fn scancode_keysym(code: u16) -> Option<u32> {
    Some(match code {
        0x01 => 0xff1b, // Escape
        0x02..=0x0a => b'1' as u32 + (code - 0x02) as u32,
        0x0b => b'0' as u32,
        0x0c => b'-' as u32,
        0x0d => b'=' as u32,
        0x0e => 0xff08, // BackSpace
        0x0f => 0xff09, // Tab
        0x10 => b'q' as u32,
        0x11 => b'w' as u32,
        0x12 => b'e' as u32,
        0x13 => b'r' as u32,
        0x14 => b't' as u32,
        0x15 => b'y' as u32,
        0x16 => b'u' as u32,
        0x17 => b'i' as u32,
        0x18 => b'o' as u32,
        0x19 => b'p' as u32,
        0x1a => b'[' as u32,
        0x1b => b']' as u32,
        0x1c => 0xff0d, // Return
        0x1d => 0xffe3, // Control_L
        0x1e => b'a' as u32,
        0x1f => b's' as u32,
        0x20 => b'd' as u32,
        0x21 => b'f' as u32,
        0x22 => b'g' as u32,
        0x23 => b'h' as u32,
        0x24 => b'j' as u32,
        0x25 => b'k' as u32,
        0x26 => b'l' as u32,
        0x27 => b';' as u32,
        0x28 => b'\'' as u32,
        0x29 => b'`' as u32,
        0x2a => 0xffe1, // Shift_L
        0x2b => b'\\' as u32,
        0x2c => b'z' as u32,
        0x2d => b'x' as u32,
        0x2e => b'c' as u32,
        0x2f => b'v' as u32,
        0x30 => b'b' as u32,
        0x31 => b'n' as u32,
        0x32 => b'm' as u32,
        0x33 => b',' as u32,
        0x34 => b'.' as u32,
        0x35 => b'/' as u32,
        0x36 => 0xffe2, // Shift_R
        0x37 => 0xffaa, // KP_Multiply
        0x38 => 0xffe9, // Alt_L
        0x39 => b' ' as u32,
        0x3a => 0xffe5, // Caps_Lock
        0x3b..=0x44 => 0xffbe + (code - 0x3b) as u32, // F1..F10
        0x45 => 0xff7f, // Num_Lock
        0x46 => 0xff14, // Scroll_Lock
        0x47 => 0xff95, // KP_Home
        0x48 => 0xff97, // KP_Up
        0x49 => 0xff9a, // KP_Prior
        0x4a => 0xffad, // KP_Subtract
        0x4b => 0xff96, // KP_Left
        0x4c => 0xff9d, // KP_Begin
        0x4d => 0xff98, // KP_Right
        0x4e => 0xffab, // KP_Add
        0x4f => 0xff9c, // KP_End
        0x50 => 0xff99, // KP_Down
        0x51 => 0xff9b, // KP_Next
        0x52 => 0xff9e, // KP_Insert
        0x53 => 0xff9f, // KP_Delete
        0x56 => b'<' as u32,
        0x57 => 0xffc8, // F11
        0x58 => 0xffc9, // F12
        0xe01c => 0xff8d, // KP_Enter
        0xe01d => 0xffe4, // Control_R
        0xe035 => 0xffaf, // KP_Divide
        0xe037 => 0xff61, // Print
        0xe038 => 0xffea, // Alt_R
        0xe047 => 0xff50, // Home
        0xe048 => 0xff52, // Up
        0xe049 => 0xff55, // Prior
        0xe04b => 0xff51, // Left
        0xe04d => 0xff53, // Right
        0xe04f => 0xff57, // End
        0xe050 => 0xff54, // Down
        0xe051 => 0xff56, // Next
        0xe052 => 0xff63, // Insert
        0xe053 => 0xffff, // Delete
        0xe05b => 0xffeb, // Super_L
        0xe05c => 0xffec, // Super_R
        0xe05d => 0xff67, // Menu
        0xe11d | 0xe045 => 0xff13, // Pause
        _ => return None,
    })
}

/// Keysym for a key event: the character it types when the browser knows it
/// (layout- and Shift-aware), else the scancode's key.
fn key_keysym(code: u16, k: Option<&str>) -> Option<u32> {
    if let Some(k) = k {
        let mut chars = k.chars();
        if let (Some(c), None) = (chars.next(), chars.next()) {
            // Numpad digits keep their keypad keysyms (Num Lock aware apps).
            if !(0x47..=0x53).contains(&code) || !c.is_ascii_digit() && c != '.' {
                return Some(char_keysym(c));
            }
        }
    }
    scancode_keysym(code)
}

/// XT keycode QEMU Extended Key Event carries: set 1, extended keys with bit 7.
fn xt_keycode(code: u16) -> u32 {
    match code {
        0xe11d => 0xc6, // Pause
        c if c & 0xff00 == 0xe000 => (c as u32 & 0x7f) | 0x80,
        c => c as u32,
    }
}

/// The character a US keyboard types with Shift held, for a position's keysym.
fn us_shifted(ks: u32) -> u32 {
    let Some(c) = u8::try_from(ks).ok().map(char::from) else { return ks };
    if c.is_ascii_lowercase() {
        return c.to_ascii_uppercase() as u32;
    }
    const PLAIN: &str = "1234567890-=[];'`\\,./";
    const SHIFTED: &str = "!@#$%^&*()_+{}:\"~|<>?";
    match PLAIN.find(c) {
        Some(i) => SHIFTED.as_bytes()[i] as u32,
        None => ks,
    }
}

/// How to send a key by position. Servers with QEMU Extended Key Event get the
/// position itself (plus the typed character's keysym, which they may prefer);
/// others get what a US keyboard types there, the closest plain RFB can do.
fn position_key(st: &InputState, code: u16, k: Option<&str>) -> Option<HeldKey> {
    if st.positions {
        // A dead key has no character yet: the position alone says enough.
        let ks = if k == Some("Dead") { 0 } else { key_keysym(code, k).unwrap_or(0) };
        return Some(HeldKey::Pos(ks, xt_keycode(code)));
    }
    let ks = scancode_keysym(code)?;
    let shift = st.held.contains_key(&0x2a) || st.held.contains_key(&0x36);
    Some(HeldKey::Sym(if shift { us_shifted(ks) } else { ks }))
}

/// Web `MouseEvent.button` → RFB button mask bit.
fn button_bit(b: u8) -> Option<u8> {
    match b {
        0 => Some(1),
        1 => Some(2),
        2 => Some(4),
        3 => Some(1 << 7), // back (button 8)
        4 => Some(1 << 6), // forward: shares button 7 with "scroll right" on most servers
        _ => None,
    }
}

fn translate(st: &mut InputState, events: Vec<InputEv>) -> Vec<X11Event> {
    let mut out = Vec::new();
    let pointer = |st: &InputState, buttons: u8| X11Event::PointerEvent((st.x, st.y, buttons).into());
    for e in events {
        match e {
            InputEv::Key { code, down, k, pos } => {
                let key = |st: &InputState| match pos {
                    true => position_key(st, code, k.as_deref()),
                    false => key_keysym(code, k.as_deref()).map(HeldKey::Sym),
                };
                if down {
                    let Some(key) = key(st) else { continue };
                    // Auto-repeat: the browser repeats keydown; RFB servers repeat on their own
                    // only for held keys, so resending a down is what other viewers do too.
                    st.held.insert(code, key);
                    out.push(key.event(true));
                } else if let Some(key) = st.held.remove(&code).or_else(|| key(st)) {
                    out.push(key.event(false));
                }
            }
            InputEv::Uni { ch, down } => {
                if down {
                    for c in ch.chars() {
                        let ks = char_keysym(c);
                        out.push(X11Event::KeyEvent((ks, true).into()));
                        out.push(X11Event::KeyEvent((ks, false).into()));
                    }
                }
            }
            InputEv::Move { x, y } => {
                st.x = x;
                st.y = y;
                out.push(pointer(st, st.buttons));
            }
            InputEv::Btn { b, down } => {
                let Some(bit) = button_bit(b) else { continue };
                if down {
                    st.buttons |= bit;
                } else {
                    st.buttons &= !bit;
                }
                out.push(pointer(st, st.buttons));
            }
            InputEv::Wheel { v, n } => {
                // 120 units = one notch = one click of the wheel buttons (4/5 up/down, 6/7 left/right).
                let mut acc = if v { st.wheel_v } else { st.wheel_h } + n as i32;
                while acc.abs() >= 120 {
                    let positive = acc > 0;
                    acc -= if positive { 120 } else { -120 };
                    let bit: u8 = match (v, positive) {
                        (true, true) => 1 << 3,   // up
                        (true, false) => 1 << 4,  // down
                        (false, false) => 1 << 5, // left
                        (false, true) => 1 << 6,  // right
                    };
                    out.push(pointer(st, st.buttons | bit));
                    out.push(pointer(st, st.buttons));
                }
                if v {
                    st.wheel_v = acc;
                } else {
                    st.wheel_h = acc;
                }
            }
            InputEv::Release => {
                for (_, key) in st.held.drain() {
                    out.push(key.event(false));
                }
                if st.buttons != 0 {
                    st.buttons = 0;
                    out.push(pointer(st, 0));
                }
            }
        }
    }
    out
}

#[tauri::command]
pub async fn vnc_input(state: State<'_, VncState>, session_id: String, events: Vec<InputEv>) -> Result<(), String> {
    let s = state.get(&session_id)?;
    if s.view_only {
        return Ok(());
    }
    let out = {
        let mut st = s.input.lock().unwrap();
        st.positions = s.client.takes_key_positions();
        translate(&mut st, events)
    };
    let t0 = Instant::now();
    s.input_events.fetch_add(out.len() as u64, Ordering::Relaxed);
    for e in out {
        if s.client.input(e).await.is_err() {
            break;
        }
    }
    s.input_wait_max_us.fetch_max(t0.elapsed().as_micros() as u64, Ordering::Relaxed);
    Ok(())
}

#[tauri::command]
pub async fn vnc_frame_ack(state: State<'_, VncState>, session_id: String) -> Result<(), String> {
    if let Ok(s) = state.get(&session_id) {
        s.ack.notify_one();
    }
    Ok(())
}

/// The pane changed size: ask the server to follow (only servers that support
/// ExtendedDesktopSize can; others keep their size and the pane scales).
#[tauri::command]
pub async fn vnc_resize(state: State<'_, VncState>, session_id: String, width: u16, height: u16) -> Result<(), String> {
    let s = state.get(&session_id)?;
    if s.client.desktop_layout().is_none() || width < 200 || height < 200 {
        return Ok(());
    }
    let c = s.client.clone();
    tokio::spawn(async move {
        let _ = c.resize_desktop(width.min(8192), height.min(8192)).await;
    });
    Ok(())
}

#[tauri::command]
pub async fn vnc_disconnect(state: State<'_, VncState>, session_id: String) -> Result<(), String> {
    let s = state.sessions.lock().unwrap().get(&session_id).cloned();
    if let Some(s) = s {
        end(&s);
    }
    Ok(())
}

/// Send local text to the remote clipboard: `text` if given, else the system
/// clipboard. RFB's clipboard is Latin-1 text; other characters may not survive.
#[tauri::command]
pub async fn vnc_clipboard_push(state: State<'_, VncState>, session_id: String, text: Option<String>) -> Result<bool, String> {
    let s = state.get(&session_id)?;
    if !s.clipboard || s.view_only {
        return Ok(false);
    }
    let text = match text {
        Some(t) => Some(t),
        None => {
            use tauri_plugin_clipboard_manager::ClipboardExt as _;
            s.app.as_ref().and_then(|a| a.clipboard().read_text().ok())
        }
    };
    let Some(text) = text.filter(|t| !t.is_empty()) else { return Ok(false) };
    if s.last_remote.lock().unwrap().as_deref() == Some(text.as_str()) {
        return Ok(false);
    }
    {
        let mut local = s.last_local.lock().unwrap();
        if local.as_deref() == Some(text.as_str()) {
            return Ok(false);
        }
        *local = Some(text.clone());
    }
    s.client.input(X11Event::CopyText(text)).await.map_err(|e| e.to_string())?;
    Ok(true)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn keys(out: &[X11Event]) -> Vec<(u32, bool)> {
        out.iter()
            .filter_map(|e| match e {
                X11Event::KeyEvent(k) => Some((k.keycode, k.down)),
                _ => None,
            })
            .collect()
    }

    #[test]
    fn keysyms_follow_the_typed_character() {
        assert_eq!(key_keysym(0x1e, Some("a")), Some(b'a' as u32));
        assert_eq!(key_keysym(0x1e, Some("A")), Some(b'A' as u32));
        assert_eq!(key_keysym(0x02, Some("!")), Some(b'!' as u32));
        assert_eq!(key_keysym(0x1c, Some("Enter")), Some(0xff0d));
        assert_eq!(key_keysym(0xe048, Some("ArrowUp")), Some(0xff52));
        assert_eq!(key_keysym(0x1d, Some("Control")), Some(0xffe3));
        assert_eq!(key_keysym(0x3b, None), Some(0xffbe));
        assert_eq!(key_keysym(0x58, None), Some(0xffc9));
        assert_eq!(key_keysym(0x4f, Some("1")), Some(0xff9c));
        assert_eq!(char_keysym('é'), 0xe9);
        assert_eq!(char_keysym('€'), 0x0100_20ac);
    }

    #[test]
    fn release_matches_the_press() {
        let mut st = InputState::default();
        // Shift+1 pressed ("!"), Shift released first, then 1 released ("1").
        let out = translate(
            &mut st,
            vec![
                InputEv::Key { code: 0x2a, down: true, k: Some("Shift".into()), pos: false },
                InputEv::Key { code: 0x02, down: true, k: Some("!".into()), pos: false },
                InputEv::Key { code: 0x2a, down: false, k: Some("Shift".into()), pos: false },
                InputEv::Key { code: 0x02, down: false, k: Some("1".into()), pos: false },
            ],
        );
        assert_eq!(keys(&out), vec![(0xffe1, true), (b'!' as u32, true), (0xffe1, false), (b'!' as u32, false)]);
        assert!(st.held.is_empty());
    }

    #[test]
    fn positions_ignore_the_local_layout() {
        let ev = |code, down, k: &str| InputEv::Key { code, down, k: Some(k.into()), pos: true };
        // French keyboard: the key at US "Q" types "a"; the dead ^ sits at US "[".
        let events = || vec![ev(0x10, true, "a"), ev(0x10, false, "a"), ev(0x1a, true, "Dead"), ev(0xe048, true, "ArrowUp")];
        let mut st = InputState::default();
        let out = translate(&mut st, events());
        assert_eq!(keys(&out), vec![(b'q' as u32, true), (b'q' as u32, false), (b'[' as u32, true), (0xff52, true)]);
        let mut st = InputState { positions: true, ..Default::default() };
        let sent: Vec<_> = translate(&mut st, events())
            .into_iter()
            .map(|e| match e {
                X11Event::ExtendedKeyEvent(ks, code, down) => (ks, code, down),
                other => panic!("{other:?}"),
            })
            .collect();
        assert_eq!(sent, vec![(b'a' as u32, 0x10, true), (b'a' as u32, 0x10, false), (0, 0x1a, true), (0xff52, 0xc8, true)]);
        // Shift held: a US keyboard's shifted character.
        let mut st = InputState::default();
        let out = translate(&mut st, vec![ev(0x2a, true, "Shift"), ev(0x03, true, "2"), ev(0x28, true, "ù")]);
        assert_eq!(keys(&out)[1..], [(b'@' as u32, true), (b'"' as u32, true)]);
    }

    #[test]
    fn buttons_and_wheel_use_the_rfb_mask() {
        let mut st = InputState::default();
        let out = translate(
            &mut st,
            vec![
                InputEv::Move { x: 10, y: 20 },
                InputEv::Btn { b: 2, down: true },
                InputEv::Btn { b: 2, down: false },
                InputEv::Wheel { v: true, n: -240 },
            ],
        );
        let masks: Vec<u8> = out
            .iter()
            .filter_map(|e| match e {
                X11Event::PointerEvent(p) => Some(p.bottons),
                _ => None,
            })
            .collect();
        assert_eq!(masks, vec![0, 4, 0, 16, 0, 16, 0]);
    }

    #[test]
    fn release_lets_go_of_everything() {
        let mut st = InputState::default();
        translate(&mut st, vec![InputEv::Key { code: 0x1d, down: true, k: None, pos: false }, InputEv::Btn { b: 0, down: true }]);
        let out = translate(&mut st, vec![InputEv::Release]);
        assert_eq!(keys(&out), vec![(0xffe3, false)]);
        assert!(matches!(out.last(), Some(X11Event::PointerEvent(p)) if p.bottons == 0));
    }

    #[test]
    fn pixels_convert_and_copyrect_handles_overlap() {
        assert_eq!(rgba_to_rgb32(&[0x11, 0x22, 0x33, 0x00]), vec![0x112233]);
        let mut fb = Framebuffer::default();
        fb.resize(4, 4);
        for (i, p) in fb.px.iter_mut().enumerate() {
            *p = i as u32;
        }
        // Shift rows 0..3 down by one (overlapping copy).
        fb.copy_within(Rect { x: 0, y: 1, w: 4, h: 3 }, Rect { x: 0, y: 0, w: 4, h: 3 });
        assert_eq!(&fb.px[4..8], &[0, 1, 2, 3]);
        assert_eq!(&fb.px[12..16], &[8, 9, 10, 11]);
    }

    /// Against a real server: `VNC_TEST_ADDR=127.0.0.1:5901 VNC_TEST_PASS=… cargo test --lib live_vnc -- --ignored --nocapture`
    #[tokio::test(flavor = "multi_thread")]
    #[ignore]
    async fn live_vnc_smoke() {
        let addr = std::env::var("VNC_TEST_ADDR").unwrap_or_else(|_| "127.0.0.1:5901".into());
        let pass = std::env::var("VNC_TEST_PASS").ok();
        let tcp = tokio::net::TcpStream::connect(&addr).await.expect("tcp");
        let mut c = VncConnector::<_, AuthFuture>::new(tcp)
            .allow_shared(true)
            .set_pixel_format(PixelFormat::rgba())
            .add_encoding(VncEncoding::CopyRect)
            .add_encoding(VncEncoding::Tight)
            .add_encoding(VncEncoding::Zrle)
            .add_encoding(VncEncoding::Raw)
            .add_encoding(VncEncoding::CursorPseudo)
            .add_encoding(VncEncoding::DesktopSizePseudo)
            .add_encoding(VncEncoding::ExtendedDesktopSizePseudo);
        if let Some(p) = pass {
            c = c.set_auth_method(std::future::ready(Ok(p)));
        }
        let client = c.build().unwrap().try_start().await.expect("handshake").finish().unwrap();
        println!("desktop name: {:?}, layout: {:?}", client.server_name(), client.desktop_layout());
        let mut fb = Framebuffer::default();
        let mut rects = 0;
        let deadline = Instant::now() + Duration::from_secs(6);
        while Instant::now() < deadline {
            match client.poll_event().await.unwrap() {
                Some(VncEvent::SetResolution(s)) => {
                    fb.resize(s.width, s.height);
                }
                Some(VncEvent::RawImage(r, d)) => {
                    rects += 1;
                    fb.blit_rows(r.x as usize, r.y as usize, r.width as usize, r.height as usize, &rgba_to_rgb32(&d));
                }
                Some(VncEvent::Copy(d, s)) => fb.copy_within(
                    Rect { x: d.x, y: d.y, w: d.width, h: d.height },
                    Rect { x: s.x, y: s.y, w: s.width, h: s.height },
                ),
                Some(other) => println!("event: {other:?}"),
                None => {
                    let _ = client.input(X11Event::Refresh).await;
                    tokio::time::sleep(Duration::from_millis(30)).await;
                }
            }
        }
        // Type into whatever has focus and move the pointer, to prove input flows.
        let mut st = InputState::default();
        for e in translate(&mut st, vec![InputEv::Move { x: 50, y: 50 }, InputEv::Uni { ch: "hi".into(), down: true }]) {
            client.input(e).await.unwrap();
        }
        let lit = fb.px.iter().filter(|&&p| p != 0).count();
        println!("framebuffer {}x{}, {} rects, {} non-black pixels", fb.w, fb.h, rects, lit);
        assert!(fb.w > 0 && rects > 0 && lit > 0);
        if let Ok(path) = std::env::var("VNC_TEST_SHOT") {
            let mut ppm = format!("P6\n{} {}\n255\n", fb.w, fb.h).into_bytes();
            for p in &fb.px {
                ppm.extend_from_slice(&[(p >> 16) as u8, (p >> 8) as u8, *p as u8]);
            }
            std::fs::write(path, ppm).unwrap();
        }
        let _ = client.close().await;
    }

    /// Live: BD_VNC_KEYS=host:port types through both modes; what arrived is
    /// checked on the server (xev).
    #[tokio::test(flavor = "multi_thread")]
    #[ignore]
    async fn keyboard_modes_live() {
        let tcp = tokio::net::TcpStream::connect(std::env::var("BD_VNC_KEYS").unwrap()).await.unwrap();
        let client = VncConnector::<_, AuthFuture>::new(tcp)
            .set_pixel_format(PixelFormat::rgba())
            .add_encoding(VncEncoding::Tight)
            .add_encoding(VncEncoding::Raw)
            .add_encoding(VncEncoding::ExtendedKeyEventPseudo)
            .build()
            .unwrap()
            .try_start()
            .await
            .unwrap()
            .finish()
            .unwrap();
        let t = Instant::now();
        while t.elapsed() < Duration::from_secs(2) {
            while client.poll_event().await.unwrap().is_some() {}
            tokio::time::sleep(Duration::from_millis(50)).await;
        }
        assert!(client.takes_key_positions());
        let mut st = InputState { positions: true, ..Default::default() };
        let key = |code, k: &str, down| InputEv::Key { code, down, k: Some(k.into()), pos: true };
        // A French keyboard's "a" (US Q) and "z" (US W), by position, then
        // characters no single key of that position types, as text.
        let evs = vec![
            key(0x10, "a", true),
            key(0x10, "a", false),
            key(0x15, "y", true),
            key(0x15, "y", false),
            InputEv::Uni { ch: "{@ê".into(), down: true },
        ];
        for e in translate(&mut st, evs) {
            client.input(e).await.unwrap();
            tokio::time::sleep(Duration::from_millis(60)).await;
        }
        tokio::time::sleep(Duration::from_millis(300)).await;
        let _ = client.close().await;
    }

    /// Full-screen update round trips: decode + blit + the packet the pane gets.
    /// `VNC_TEST_PASS=… cargo test [--release] --lib vnc::tests::live_vnc_bench -- --ignored --nocapture`
    #[tokio::test]
    #[ignore]
    async fn live_vnc_bench() {
        let addr = std::env::var("VNC_TEST_ADDR").unwrap_or_else(|_| "127.0.0.1:5901".into());
        let pass = std::env::var("VNC_TEST_PASS").ok();
        let tcp = tokio::net::TcpStream::connect(&addr).await.expect("tcp");
        let mut c = VncConnector::<_, AuthFuture>::new(tcp)
            .allow_shared(true)
            .set_pixel_format(PixelFormat::rgba());
        for e in std::env::var("VNC_BENCH_ENC").unwrap_or_else(|_| "tight,zrle,raw".into()).split(',') {
            c = c.add_encoding(match e {
                "zrle" => VncEncoding::Zrle,
                "tight" => VncEncoding::Tight,
                "trle" => VncEncoding::Trle,
                _ => VncEncoding::Raw,
            });
        }
        if let Some(p) = pass {
            c = c.set_auth_method(std::future::ready(Ok(p)));
        }
        let client = c.build().unwrap().try_start().await.expect("handshake").finish().unwrap();
        let mut fb = Framebuffer::default();
        let rounds = 20;
        let mut times = Vec::new();
        for round in 0..=rounds {
            let t0 = Instant::now();
            client.input(X11Event::FullRefresh).await.unwrap();
            let mut area = 0usize;
            while fb.w == 0 || area < fb.w as usize * fb.h as usize {
                match client.poll_event().await.unwrap() {
                    Some(VncEvent::SetResolution(s)) => {
                        fb.resize(s.width, s.height);
                    }
                    Some(VncEvent::RawImage(r, d)) => {
                        area += r.width as usize * r.height as usize;
                        fb.blit_rows(r.x as usize, r.y as usize, r.width as usize, r.height as usize, &rgba_to_rgb32(&d));
                    }
                    Some(_) => {}
                    None => tokio::time::sleep(Duration::from_millis(1)).await,
                }
            }
            let packet = fb.take_packet();
            if round > 0 {
                times.push(t0.elapsed().as_secs_f64() * 1000.0);
            }
            assert!(packet.len() > fb.w as usize * fb.h as usize * 4);
        }
        times.sort_by(|a, b| a.partial_cmp(b).unwrap());
        println!(
            "{}x{} full update: median {:.1} ms, best {:.1} ms, worst {:.1} ms",
            fb.w, fb.h, times[times.len() / 2], times[0], times[times.len() - 1]
        );
        let _ = client.close().await;
    }

    /// A link with `delay` each way in front of `addr`; returns its address.
    async fn slow_link(addr: String, delay: Duration) -> String {
        use tokio::io::{AsyncReadExt, AsyncWriteExt};
        let l = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let at = l.local_addr().unwrap().to_string();
        tokio::spawn(async move {
            let (near, _) = l.accept().await.unwrap();
            let far = tokio::net::TcpStream::connect(addr).await.unwrap();
            let _ = (near.set_nodelay(true), far.set_nodelay(true));
            let ((nr, nw), (fr, fw)) = (near.into_split(), far.into_split());
            for (mut r, mut w) in [(nr, fw), (fr, nw)] {
                let (tx, mut rx) = tokio::sync::mpsc::channel::<(Instant, Vec<u8>)>(256);
                tokio::spawn(async move {
                    let mut buf = vec![0; 65536];
                    while let Ok(n @ 1..) = r.read(&mut buf).await {
                        if tx.send((Instant::now() + delay, buf[..n].to_vec())).await.is_err() {
                            break;
                        }
                    }
                });
                tokio::spawn(async move {
                    while let Some((t, d)) = rx.recv().await {
                        tokio::time::sleep_until(t.into()).await;
                        if w.write_all(&d).await.is_err() {
                            break;
                        }
                    }
                });
            }
        });
        at
    }

    /// How long a key press takes to show, through the real pump and a pane
    /// that draws at 60 Hz. The server runs a program that turns two squares
    /// on a key press, the second 4 ms after the first.
    /// `BD_VNC_LAG=host:port [BD_VNC_DELAY=ms each way] [BD_VNC_ONLY=zrle|mac]`
    #[tokio::test(flavor = "multi_thread")]
    #[ignore]
    async fn key_to_screen_live() {
        let var = |k: &str| std::env::var(k).ok();
        let delay = var("BD_VNC_DELAY").and_then(|v| v.parse().ok()).unwrap_or(0);
        let addr = slow_link(var("BD_VNC_LAG").unwrap(), Duration::from_millis(delay)).await;
        let tcp = tokio::net::TcpStream::connect(addr).await.unwrap();
        tcp.set_nodelay(true).unwrap();
        let mut c = VncConnector::<_, AuthFuture>::new(tcp).set_pixel_format(PixelFormat::rgba());
        // "zrle": without Tight; "mac": what macOS offers, no continuous updates either.
        let only = var("BD_VNC_ONLY").unwrap_or_default();
        for e in encodings(None).into_iter().filter(|e| match e {
            VncEncoding::Tight => only != "zrle" && only != "mac",
            VncEncoding::FencePseudo | VncEncoding::ContinuousUpdatesPseudo => only != "mac",
            _ => true,
        }) {
            c = c.add_encoding(e);
        }
        let client = c.build().unwrap().try_start().await.unwrap().finish().unwrap();
        let session = Arc::new(Session {
            client: client.clone(),
            ack: Arc::default(),
            stop: Arc::default(),
            stopped: AtomicBool::new(false),
            input: StdMutex::default(),
            view_only: false,
            clipboard: false,
            app: None,
            last_remote: StdMutex::default(),
            last_local: StdMutex::default(),
            tunnel_id: None,
            input_events: AtomicU64::new(0),
            input_wait_max_us: AtomicU64::new(0),
        });
        // The pane: remembers the two pixels, acks on its next 60 Hz tick.
        let seen: Arc<StdMutex<([u8; 2], [Instant; 2], u32)>> = Arc::new(StdMutex::new(([9; 2], [Instant::now(); 2], 0)));
        let (pane, ack, start) = (seen.clone(), session.ack.clone(), Instant::now());
        let rt = tokio::runtime::Handle::current();
        let frames = Channel::new(move |body| {
            let InvokeResponseBody::Raw(b) = body else { return Ok(()) };
            let u = |o: usize| u16::from_le_bytes([b[o], b[o + 1]]) as usize;
            let mut p = pane.lock().unwrap();
            p.2 += 1;
            let mut o = 8;
            for _ in 0..u(2) {
                let (x, y, w, h) = (u(o), u(o + 2), u(o + 4), u(o + 6));
                for (i, (px, py)) in [(130, 130), (330, 130)].into_iter().enumerate() {
                    if (x..x + w).contains(&px) && (y..y + h).contains(&py) {
                        let v = b[o + 8 + ((py - y) * w + px - x) * 4];
                        if v != p.0[i] {
                            p.0[i] = v;
                            p.1[i] = Instant::now();
                        }
                    }
                }
                o += 8 + w * h * 4;
            }
            let ack = ack.clone();
            let tick = 16_667 - start.elapsed().as_micros() as u64 % 16_667;
            rt.spawn(async move {
                tokio::time::sleep(Duration::from_micros(tick)).await;
                ack.notify_one();
            });
            Ok(())
        });
        let s = session.clone();
        let task = tokio::spawn(async move { view(&s, &frames, &Channel::new(|_| Ok(())), None).await });
        tokio::time::sleep(Duration::from_millis(2500)).await;
        let f0 = seen.lock().unwrap().2;
        let t0 = Instant::now();
        let mut lag = [vec![], vec![]];
        for i in 0..60u64 {
            let was = seen.lock().unwrap().0;
            let t = Instant::now();
            for down in [true, false] {
                client.input(X11Event::KeyEvent((0x61, down).into())).await.unwrap();
            }
            while t.elapsed() < Duration::from_millis(1200) {
                let p = seen.lock().unwrap();
                if (0..2).all(|i| p.0[i] != was[i]) {
                    break;
                }
                drop(p);
                tokio::time::sleep(Duration::from_millis(2)).await;
            }
            let p = *seen.lock().unwrap();
            for k in 0..2 {
                lag[k].push(if p.0[k] == was[k] { 9999.0 } else { (p.1[k] - t).as_secs_f64() * 1000.0 });
            }
            tokio::time::sleep(Duration::from_millis(37 + i * 7 % 50)).await;
        }
        let fps = (seen.lock().unwrap().2 - f0) as f64 / t0.elapsed().as_secs_f64();
        for (n, l) in ["first", "second"].iter().zip(&mut lag) {
            l.sort_by(f64::total_cmp);
            println!("LAG {n}: median {:.0} ms, p90 {:.0} ms, worst {:.0} ms", l[30], l[54], l[59]);
        }
        println!("LAG frames: {fps:.0}/s");
        end(&session);
        task.await.unwrap();
    }
}
