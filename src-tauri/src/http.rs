//! HTTP API client (the "HTTP API" pane): send one request and return the full
//! response. Runs Rust-side with reqwest so it isn't subject to the webview's
//! CORS rules, and can accept self-signed certificates when asked.
//!
//! Each send gets an id so the UI can cancel it (`http_cancel`).

use base64::Engine as _;
use once_cell::sync::Lazy;
use serde::{Deserialize, Serialize};
use std::collections::HashMap;
use std::sync::Mutex;
use std::time::{Duration, Instant};
use tokio::sync::oneshot;

/// Responses larger than this are cut off (the UI says so) — enough for any
/// API payload while keeping a runaway download from eating memory.
const MAX_BODY: usize = 50 * 1024 * 1024;

#[derive(Deserialize, Clone, Debug)]
pub struct KeyValue {
    pub key: String,
    pub value: String,
    #[serde(default = "yes")]
    pub enabled: bool,
    /// Path variables only: "/" goes into the URL as is instead of as %2F.
    /// Servers differ: many hand the handler a literal "%2F".
    #[serde(default)]
    pub raw_slash: bool,
}
fn yes() -> bool {
    true
}

#[derive(Deserialize, Clone, Debug)]
pub struct FormField {
    pub key: String,
    pub value: String,
    #[serde(default = "yes")]
    pub enabled: bool,
    /// Multipart only: `value` is a local file path to attach.
    #[serde(default)]
    pub is_file: bool,
}

#[derive(Deserialize, Clone, Debug)]
#[serde(tag = "kind", rename_all = "lowercase")]
pub enum HttpBody {
    None,
    /// Raw text (JSON, XML, plain…). `content_type` is set unless the user
    /// already supplied a Content-Type header.
    Raw { text: String, content_type: String },
    Form { fields: Vec<KeyValue> },
    Multipart { fields: Vec<FormField> },
    /// Send a local file's bytes as the body.
    Binary { path: String },
}

#[derive(Deserialize, Clone, Debug)]
pub struct HttpRequest {
    pub method: String,
    pub url: String,
    #[serde(default)]
    pub params: Vec<KeyValue>,
    #[serde(default)]
    pub headers: Vec<KeyValue>,
    pub body: HttpBody,
    /// Seconds; 0 = no timeout.
    #[serde(default)]
    pub timeout_secs: u64,
    #[serde(default = "yes")]
    pub follow_redirects: bool,
    /// Accept invalid / self-signed TLS certificates.
    #[serde(default)]
    pub insecure: bool,
    #[serde(default)]
    pub auth: Option<crate::http_auth::Auth>,
    /// Set Rust-side: the SSH tunnel (`socks5h://…`) or the collection proxy.
    #[serde(skip)]
    pub proxy: Option<String>,
    /// The collection's proxy URL (`http://user:pass@host:3128`, `socks5://…`).
    /// Ignored when the collection routes through SSH.
    #[serde(default)]
    pub proxy_url: Option<String>,
    /// Extra CAs / client certificate (mTLS) from the collection.
    #[serde(default)]
    pub tls: Option<crate::http_auth::TlsCfg>,
}

#[derive(Serialize, Debug)]
pub struct HttpResponse {
    pub status: u16,
    pub status_text: String,
    pub http_version: String,
    /// Final URL after redirects.
    pub url: String,
    pub headers: Vec<(String, String)>,
    /// Body as text when it decodes as UTF-8, else empty (see `body_base64`).
    pub body_text: Option<String>,
    pub body_base64: Option<String>,
    /// Bytes received (after decompression).
    pub size: usize,
    pub truncated: bool,
    pub time_ms: u128,
    /// What the auth step did ("OAuth: cached token", "JWT signed", …).
    pub auth_info: Option<String>,
    /// Name of the SSH connection the request went through, if any.
    pub via: Option<String>,
    /// What was actually sent (secrets redacted in `run_once`).
    pub request: Option<SentRequest>,
}

#[derive(Debug, Clone, Serialize, Default)]
pub struct SentRequest {
    pub method: String,
    pub url: String,
    pub headers: Vec<(String, String)>,
    /// The payload as text (UTF-8, capped); `None` when there is none or it
    /// can't be shown (see `body_note`).
    pub body_text: Option<String>,
    pub body_note: Option<String>,
}

const MAX_SENT_BODY: usize = 256 * 1024;

/// Mask secrets in what is reported back to the webview: values of
/// credential-looking headers, and any known secret value wherever it occurs.
pub(crate) fn redact_sent(r: &mut SentRequest, secrets: &[String]) {
    // Query params and form bodies are url-encoded on the way out (and userinfo /
    // path segments percent-encoded), so look for those spellings too.
    let mut all: Vec<String> = Vec::new();
    for v in secrets.iter().filter(|v| v.len() >= 4) {
        // Same encoder build_url uses for query pairs (and reqwest for forms).
        let form = reqwest::Url::parse("http://x")
            .map(|mut u| {
                u.query_pairs_mut().append_pair("k", v);
                u.query().unwrap_or("").trim_start_matches("k=").to_string()
            })
            .unwrap_or_default();
        let pct: String = v
            .bytes()
            .map(|b| if b.is_ascii_alphanumeric() || b"-._~".contains(&b) { (b as char).to_string() } else { format!("%{b:02X}") })
            .collect();
        let userinfo = reqwest::Url::parse("http://h")
            .ok()
            .and_then(|mut u| u.set_password(Some(v)).ok().map(|_| u.password().unwrap_or("").to_string()))
            .unwrap_or_default();
        for e in [v.clone(), form.replace('+', "%20"), form, pct, encode_segment(v), userinfo] {
            if e.is_empty() {
                continue;
            }
            if !all.contains(&e) {
                all.push(e);
            }
        }
    }
    let mut secrets: Vec<&String> = all.iter().collect();
    secrets.sort_by_key(|v| std::cmp::Reverse(v.len()));
    let scrub = |t: &str| {
        let mut t = t.to_string();
        for v in &secrets {
            if t.contains(v.as_str()) {
                t = t.replace(v.as_str(), "••••••");
            }
        }
        t
    };
    r.url = scrub(&r.url);
    for (k, v) in r.headers.iter_mut() {
        let lk = k.to_ascii_lowercase();
        let sensitive = matches!(lk.as_str(), "authorization" | "proxy-authorization" | "cookie")
            || ["token", "secret", "password", "api-key", "apikey", "x-api-key", "session"].iter().any(|w| lk.contains(w));
        if sensitive {
            // Keep the scheme ("Bearer", "Basic") so it's still informative.
            *v = match v.split_once(' ') {
                Some((scheme, _)) if !scheme.is_empty() && scheme.len() <= 12 && lk.ends_with("authorization") => format!("{scheme} ••••••"),
                _ => "••••••".into(),
            };
        } else {
            *v = scrub(v);
        }
    }
    if let Some(b) = r.body_text.as_mut() {
        *b = scrub(b);
    }
}

/// Secret values a request may contain once resolved: keychain refs
/// (`{{$kc:…}}`), secret environment variables, and the auth headers/query.
fn secret_values(app: &tauri::AppHandle, env: &str, raw: &HttpRequest, applied: &crate::http_auth::Applied) -> Vec<String> {
    let mut out: Vec<String> = Vec::new();
    // Not `applied.save`: those are user-chosen fields (e.g. instance_url).
    for (_, v) in applied.headers.iter().chain(applied.query.iter()) {
        out.push(v.clone());
        // "Bearer xyz" → also "xyz"
        if let Some((_, rest)) = v.split_once(' ') {
            out.push(rest.to_string());
        }
    }
    if !env.is_empty() {
        out.extend(crate::profiles::api_env_secret_values(app, env));
    }
    let mut texts: Vec<&str> = vec![raw.url.as_str()];
    for kv in raw.params.iter().chain(raw.headers.iter()) {
        texts.push(&kv.key);
        texts.push(&kv.value);
    }
    match &raw.body {
        HttpBody::Raw { text, .. } => texts.push(text),
        HttpBody::Form { fields } => texts.extend(fields.iter().map(|f| f.value.as_str())),
        HttpBody::Multipart { fields } => texts.extend(fields.iter().map(|f| f.value.as_str())),
        _ => {}
    }
    for t in texts {
        let mut rest = t;
        while let Some(i) = rest.find("{{$kc:") {
            let after = &rest[i + 6..];
            let Some(end) = after.find("}}") else { break };
            if let Some((owner, field)) = after[..end].trim().split_once(':') {
                if let Ok(Some(v)) = crate::profiles::get_secret("apireq", owner, field) {
                    out.push(v);
                }
            }
            rest = &after[end + 2..];
        }
    }
    out
}

static INFLIGHT: Lazy<Mutex<HashMap<String, oneshot::Sender<()>>>> = Lazy::new(|| Mutex::new(HashMap::new()));

struct Inflight(String);
impl Drop for Inflight {
    fn drop(&mut self) {
        INFLIGHT.lock().unwrap().remove(&self.0);
    }
}

/// Add the enabled params to the URL's query string (keeping any already there).
pub(crate) fn build_url(url: &str, params: &[KeyValue]) -> Result<reqwest::Url, String> {
    let raw = url.trim();
    let with_scheme = if raw.contains("://") { raw.to_string() } else { format!("http://{raw}") };
    let mut u = reqwest::Url::parse(&with_scheme).map_err(|e| format!("Invalid URL: {e}"))?;
    let extra: Vec<&KeyValue> = params.iter().filter(|p| p.enabled && !p.key.is_empty()).collect();
    if !extra.is_empty() {
        let mut q = u.query_pairs_mut();
        for p in extra {
            q.append_pair(&p.key, &p.value);
        }
    }
    Ok(u)
}

fn has_header(headers: &[KeyValue], name: &str) -> bool {
    headers.iter().any(|h| h.enabled && h.key.trim().eq_ignore_ascii_case(name))
}

/// Headers the HTTP client manages itself. Copied from a curl/Postman export
/// they break HTTP/2 requests (e.g. Salesforce answers 400), so they're dropped.
const HOP_BY_HOP: [&str; 7] =
    ["connection", "keep-alive", "proxy-connection", "transfer-encoding", "upgrade", "te", "content-length"];

/// What to do with a user `Host` header: `None` = drop it (it repeats the
/// URL's host — HTTP/2 carries that as `:authority`), `Some(true)` = keep it as
/// a virtual-host override, which needs HTTP/1.1.
fn host_override(headers: &[KeyValue], url: &reqwest::Url) -> Option<bool> {
    let h = headers.iter().find(|h| h.enabled && h.key.trim().eq_ignore_ascii_case("host"))?;
    let want = h.value.trim().to_ascii_lowercase();
    let host = url.host_str().unwrap_or("").to_ascii_lowercase();
    let same = want == host
        || url.port_or_known_default().map_or(false, |p| want == format!("{host}:{p}"));
    if same { None } else { Some(true) }
}

fn skip_header(name: &str, keep_host: bool) -> bool {
    let n = name.trim().to_ascii_lowercase();
    HOP_BY_HOP.contains(&n.as_str()) || (n == "host" && !keep_host)
}

/// Live events for streamed responses (SSE) and WebSockets.
#[derive(Serialize, Clone, Debug)]
#[serde(tag = "kind", rename_all = "snake_case")]
pub enum StreamEvent {
    /// Headers arrived (SSE) / handshake done (WebSocket).
    Open { status: u16, headers: Vec<(String, String)> },
    /// A piece of an event-stream body, as received.
    Chunk { text: String },
    /// A WebSocket message: text, or binary (base64 in `data`).
    Message { text: Option<String>, data: Option<String>, size: usize, outgoing: bool },
    Error { message: String },
    Closed { code: Option<u16>, reason: String },
}

/// Where a streamed send reports to, and how it is stopped gracefully.
pub(crate) struct Stream {
    pub ch: tauri::ipc::Channel<StreamEvent>,
    pub stop: std::sync::Arc<tokio::sync::Notify>,
}

/// Graceful stops for streams in flight (`http_cancel` also fires these, so a
/// stopped event-stream still returns what it received).
static STREAM_STOPS: Lazy<Mutex<HashMap<String, std::sync::Arc<tokio::sync::Notify>>>> =
    Lazy::new(|| Mutex::new(HashMap::new()));

async fn send(req: HttpRequest, stream: Option<&Stream>) -> Result<HttpResponse, String> {
    let method = reqwest::Method::from_bytes(req.method.trim().to_uppercase().as_bytes())
        .map_err(|_| format!("Invalid method: {}", req.method))?;
    let url = build_url(&req.url, &req.params)?;

    let mut cb = crate::netclient::builder()
        .user_agent(concat!("BalauDeck/", env!("CARGO_PKG_VERSION")))
        .danger_accept_invalid_certs(req.insecure)
        .redirect(if req.follow_redirects {
            reqwest::redirect::Policy::limited(10)
        } else {
            reqwest::redirect::Policy::none()
        });
    if req.timeout_secs > 0 {
        cb = cb.timeout(Duration::from_secs(req.timeout_secs));
    }
    if let Some(p) = &req.proxy {
        cb = cb.proxy(reqwest::Proxy::all(p).map_err(|e| format!("proxy: {e}"))?);
    }
    if let Some(t) = &req.tls {
        cb = t.apply(cb)?;
    }
    let keep_host = host_override(&req.headers, &url).is_some();
    if keep_host {
        cb = cb.http1_only();
    }
    let client = cb.build().map_err(|e| format!("http client: {e}"))?;

    let mut rb = client.request(method, url);
    for h in req
        .headers
        .iter()
        .filter(|h| h.enabled && !h.key.trim().is_empty() && !skip_header(&h.key, keep_host))
    {
        rb = rb.header(h.key.trim(), h.value.as_str());
    }
    rb = match req.body {
        HttpBody::None => rb,
        HttpBody::Raw { text, content_type } => {
            if !content_type.is_empty() && !has_header(&req.headers, "content-type") {
                rb = rb.header(reqwest::header::CONTENT_TYPE, content_type);
            }
            rb.body(text)
        }
        HttpBody::Form { fields } => {
            let pairs: Vec<(String, String)> = fields
                .into_iter()
                .filter(|f| f.enabled && !f.key.is_empty())
                .map(|f| (f.key, f.value))
                .collect();
            rb.form(&pairs)
        }
        HttpBody::Multipart { fields } => {
            let mut form = reqwest::multipart::Form::new();
            for f in fields.into_iter().filter(|f| f.enabled && !f.key.is_empty()) {
                if f.is_file {
                    let bytes = tokio::fs::read(&f.value)
                        .await
                        .map_err(|e| format!("Couldn't read {}: {e}", f.value))?;
                    let name = std::path::Path::new(&f.value)
                        .file_name()
                        .map(|n| n.to_string_lossy().into_owned())
                        .unwrap_or_else(|| "file".into());
                    let mime = mime_guess::from_path(&f.value).first_or_octet_stream();
                    let part = reqwest::multipart::Part::bytes(bytes)
                        .file_name(name)
                        .mime_str(mime.as_ref())
                        .map_err(|e| format!("multipart: {e}"))?;
                    form = form.part(f.key, part);
                } else {
                    form = form.text(f.key, f.value);
                }
            }
            rb.multipart(form)
        }
        HttpBody::Binary { path } => {
            let bytes = tokio::fs::read(&path).await.map_err(|e| format!("Couldn't read {path}: {e}"))?;
            if !has_header(&req.headers, "content-type") {
                let mime = mime_guess::from_path(&path).first_or_octet_stream();
                rb = rb.header(reqwest::header::CONTENT_TYPE, mime.as_ref());
            }
            rb.body(bytes)
        }
    };

    let built = rb.build().map_err(describe_error)?;
    let mut sent = SentRequest {
        method: built.method().to_string(),
        url: built.url().to_string(),
        headers: built
            .headers()
            .iter()
            .map(|(k, v)| (k.as_str().to_string(), String::from_utf8_lossy(v.as_bytes()).into_owned()))
            .collect(),
        ..Default::default()
    };
    if !sent.headers.iter().any(|(k, _)| k.eq_ignore_ascii_case("user-agent")) {
        sent.headers.push(("user-agent".into(), concat!("BalauDeck/", env!("CARGO_PKG_VERSION")).into()));
    }
    match built.body() {
        None => {}
        Some(b) => match b.as_bytes() {
            Some(bytes) if std::str::from_utf8(bytes).is_ok() => {
                let text = String::from_utf8_lossy(&bytes[..bytes.len().min(MAX_SENT_BODY)]).into_owned();
                if bytes.len() > MAX_SENT_BODY {
                    sent.body_note = Some(format!("Showing the first {} KB of {} bytes", MAX_SENT_BODY / 1024, bytes.len()));
                }
                sent.body_text = Some(text);
            }
            Some(bytes) => sent.body_note = Some(format!("{} bytes of binary data", bytes.len())),
            None => sent.body_note = Some("Multipart form data (streamed — fields and files as set in Body)".into()),
        },
    }

    let started = Instant::now();
    let mut resp = client.execute(built).await.map_err(describe_error)?;
    let status = resp.status();
    let http_version = format!("{:?}", resp.version());
    let final_url = resp.url().to_string();
    let headers: Vec<(String, String)> = resp
        .headers()
        .iter()
        .map(|(k, v)| (k.as_str().to_string(), String::from_utf8_lossy(v.as_bytes()).into_owned()))
        .collect();

    let mut body: Vec<u8> = Vec::new();
    let mut truncated = false;
    // An event-stream is shown live and runs until the server ends it or the
    // user stops it; other bodies are read whole.
    let live = stream.filter(|_| {
        headers
            .iter()
            .any(|(k, v)| k.eq_ignore_ascii_case("content-type") && v.to_ascii_lowercase().contains("text/event-stream"))
    });
    if let Some(st) = live {
        let _ = st.ch.send(StreamEvent::Open { status: status.as_u16(), headers: headers.clone() });
        let mut pending: Vec<u8> = Vec::new();
        loop {
            let chunk = tokio::select! {
                c = resp.chunk() => c,
                _ = st.stop.notified() => break,
            };
            let chunk = match chunk {
                Ok(Some(c)) => c,
                Ok(None) => break,
                Err(e) => {
                    let _ = st.ch.send(StreamEvent::Error { message: describe_error(e) });
                    break;
                }
            };
            // Forward whole UTF-8 only (a multi-byte char may straddle chunks).
            pending.extend_from_slice(&chunk);
            let cut = match std::str::from_utf8(&pending) {
                Ok(_) => pending.len(),
                Err(e) => e.valid_up_to(),
            };
            if cut > 0 {
                let text = String::from_utf8_lossy(&pending[..cut]).into_owned();
                pending.drain(..cut);
                let _ = st.ch.send(StreamEvent::Chunk { text });
            }
            let room = MAX_BODY.saturating_sub(body.len());
            body.extend_from_slice(&chunk[..chunk.len().min(room)]);
            truncated |= chunk.len() > room;
        }
        let _ = st.ch.send(StreamEvent::Closed { code: None, reason: String::new() });
    } else {
    while let Some(chunk) = resp.chunk().await.map_err(describe_error)? {
        let room = MAX_BODY - body.len();
        if chunk.len() > room {
            body.extend_from_slice(&chunk[..room]);
            truncated = true;
            break;
        }
        body.extend_from_slice(&chunk);
    }
    }
    let time_ms = started.elapsed().as_millis();

    let size = body.len();
    let (body_text, body_base64) = match String::from_utf8(body) {
        Ok(s) => (Some(s), None),
        Err(e) => (None, Some(base64::engine::general_purpose::STANDARD.encode(e.into_bytes()))),
    };
    Ok(HttpResponse {
        status: status.as_u16(),
        status_text: status.canonical_reason().unwrap_or("").to_string(),
        http_version,
        url: final_url,
        headers,
        body_text,
        body_base64,
        size,
        truncated,
        time_ms,
        auth_info: None,
        via: None,
        request: Some(sent),
    })
}

/// A reqwest error with its underlying cause (DNS, refused, TLS…) spelled out —
/// the top-level message alone is often just "error sending request".
fn describe_error(e: reqwest::Error) -> String {
    let mut msg = if e.is_timeout() { "Request timed out".to_string() } else { e.to_string() };
    let mut src = std::error::Error::source(&e);
    while let Some(s) = src {
        let part = s.to_string();
        if !msg.contains(&part) {
            msg.push_str(": ");
            msg.push_str(&part);
        }
        src = s.source();
    }
    msg
}

/// Replace `{{name}}` with its value. Built-ins: `{{$timestamp}}` (unix secs),
/// `{{$timestampMs}}`, `{{$guid}}`, `{{$randomInt}}` (0–999). Unknown names
/// are collected into `missing` and left as-is.
pub(crate) fn subst(text: &str, vars: &HashMap<String, String>, missing: &mut Vec<String>) -> String {
    if !text.contains("{{") {
        return text.to_string();
    }
    let mut out = String::with_capacity(text.len());
    let mut rest = text;
    while let Some(start) = rest.find("{{") {
        out.push_str(&rest[..start]);
        let after = &rest[start + 2..];
        let Some(end) = after.find("}}") else {
            out.push_str(&rest[start..]);
            return out;
        };
        let name = after[..end].trim();
        let now = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).unwrap_or_default();
        let val = match name {
            "$timestamp" => Some(now.as_secs().to_string()),
            "$timestampMs" => Some(now.as_millis().to_string()),
            "$guid" => Some(uuid::Uuid::new_v4().to_string()),
            "$randomInt" => Some((now.subsec_nanos() % 1000).to_string()),
            // A secret moved into the keychain from a saved request/folder:
            // `{{$kc:<owner id>:<field>}}` (only the "apireq" namespace).
            n if n.starts_with("$kc:") => n[4..]
                .split_once(':')
                .and_then(|(owner, field)| crate::profiles::get_secret("apireq", owner, field).ok().flatten()),
            _ => vars.get(name).cloned(),
        };
        match val {
            Some(v) => out.push_str(&v),
            None => {
                if !missing.iter().any(|m| m == name) {
                    missing.push(name.to_string());
                }
                out.push_str(&rest[start..start + 2 + end + 2]);
            }
        }
        rest = &after[end + 2..];
    }
    out.push_str(rest);
    out
}

/// Path variables: an enabled param whose key appears in the URL as
/// `{{key}}` or Postman-style `:key` (a whole path segment) fills that spot
/// (percent-encoded) and is not also sent in the query string. A param wins
/// over an environment variable of the same name.
pub(crate) fn apply_path_params(mut r: HttpRequest) -> HttpRequest {
    let (base, tail) = match r.url.find(['?', '#']) {
        Some(i) => (r.url[..i].to_string(), r.url[i..].to_string()),
        None => (r.url.clone(), String::new()),
    };
    let mut path = base;
    // Only the path is filled: `{{x}}` before it (scheme/host, or a leading
    // `{{baseUrl}}`) belongs to the environment, not to a query param.
    let host_end = {
        let s = path.find("://").map(|i| i + 3).unwrap_or(0);
        path[s..].find('/').map(|i| i + s).unwrap_or(path.len())
    };
    let mut used = vec![false; r.params.len()];
    for (i, p) in r.params.iter().enumerate() {
        let key = p.key.trim();
        if !p.enabled || key.is_empty() {
            continue;
        }
        // The value may itself hold {{vars}}; keep those for `subst`.
        let val = if p.value.contains("{{") {
            p.value.clone()
        } else if p.raw_slash {
            p.value.split('/').map(encode_segment).collect::<Vec<_>>().join("/")
        } else {
            encode_segment(&p.value)
        };
        let mut hit = false;
        // {{key}} / {{ key }}
        let mut out = path[..host_end].to_string();
        let mut rest = &path[host_end..];
        while let Some(start) = rest.find("{{") {
            let after = &rest[start + 2..];
            match after.find("}}") {
                Some(end) if after[..end].trim() == key => {
                    out.push_str(&rest[..start]);
                    out.push_str(&val);
                    rest = &after[end + 2..];
                    hit = true;
                }
                _ => {
                    out.push_str(&rest[..start + 2]);
                    rest = after;
                }
            }
        }
        out.push_str(rest);
        path = out;
        // :key as a whole segment (after the scheme://host part)
        let starts_ident = key.chars().next().is_some_and(|c| c.is_ascii_alphabetic() || c == '_');
        if starts_ident {
            let segs: Vec<String> = path[host_end..]
                .split('/')
                .map(|seg| if seg.strip_prefix(':') == Some(key) { hit = true; val.clone() } else { seg.to_string() })
                .collect();
            path = format!("{}{}", &path[..host_end], segs.join("/"));
        }
        used[i] = hit;
    }
    r.url = path + &tail;
    let mut i = 0;
    r.params.retain(|_| {
        let keep = !used[i];
        i += 1;
        keep
    });
    r
}

fn encode_segment(v: &str) -> String {
    let mut out = String::new();
    for b in v.bytes() {
        if b.is_ascii_alphanumeric() || b"-._~!$&'()*+,;=:@".contains(&b) {
            out.push(b as char);
        } else {
            out.push_str(&format!("%{b:02X}"));
        }
    }
    out
}

/// Apply `subst` to every user-editable part of the request.
pub(crate) fn resolve(r: HttpRequest, vars: &HashMap<String, String>) -> (HttpRequest, Vec<String>) {
    let mut r = apply_path_params(r);
    let mut m = Vec::new();
    r.url = subst(&r.url, vars, &mut m);
    for kv in r.params.iter_mut().chain(r.headers.iter_mut()).filter(|kv| kv.enabled) {
        kv.key = subst(&kv.key, vars, &mut m);
        kv.value = subst(&kv.value, vars, &mut m);
    }
    r.body = match r.body {
        HttpBody::Raw { text, content_type } => HttpBody::Raw { text: subst(&text, vars, &mut m), content_type },
        HttpBody::Form { mut fields } => {
            for f in fields.iter_mut().filter(|f| f.enabled) {
                f.key = subst(&f.key, vars, &mut m);
                f.value = subst(&f.value, vars, &mut m);
            }
            HttpBody::Form { fields }
        }
        HttpBody::Multipart { mut fields } => {
            for f in fields.iter_mut().filter(|f| f.enabled) {
                f.key = subst(&f.key, vars, &mut m);
                f.value = subst(&f.value, vars, &mut m);
            }
            HttpBody::Multipart { fields }
        }
        HttpBody::Binary { path } => HttpBody::Binary { path: subst(&path, vars, &mut m) },
        b => b,
    };
    (r, m)
}

pub(crate) fn missing_err(missing: &[String], env_name: &str, what: &str) -> String {
    if missing.iter().any(|n| n.starts_with("$kc:")) {
        return format!("A saved secret{what} is missing from the Keychain — re-enter it and save again");
    }
    let names = missing.iter().map(|n| format!("{{{{{n}}}}}")).collect::<Vec<_>>().join(", ");
    if env_name.is_empty() {
        format!("Undefined variable {names}{what} — pick an environment that defines it")
    } else {
        format!("Undefined variable {names}{what} in environment \"{env_name}\"")
    }
}

/// Put the auth result onto the request (replacing same-named headers).
pub(crate) fn with_auth(mut r: HttpRequest, a: &crate::http_auth::Applied) -> HttpRequest {
    for (k, v) in &a.headers {
        r.headers.retain(|h| !(h.enabled && h.key.trim().eq_ignore_ascii_case(k)));
        r.headers.push(KeyValue { key: k.clone(), value: v.clone(), enabled: true, raw_slash: false });
    }
    for (k, v) in &a.query {
        r.params.push(KeyValue { key: k.clone(), value: v.clone(), enabled: true, raw_slash: false });
    }
    r
}

/// Send one request. `id` lets `http_cancel` abort it mid-flight. With
/// `env_id`, `{{variables}}` are filled from that environment here in Rust, so
/// secret values (read from the keychain) never reach the webview. Auth is
/// applied here too (see `http_auth`): OAuth tokens are fetched, cached and,
/// on a 401, renewed and the request retried once.
#[tauri::command]
pub async fn http_send(
    app: tauri::AppHandle,
    id: String,
    request: HttpRequest,
    env_id: Option<String>,
    via_ssh: Option<String>,
) -> Result<HttpResponse, String> {
    send_routed(app, id, request, env_id, via_ssh, None).await
}

/// `http_send`, but a `text/event-stream` response is reported live on
/// `on_event` and runs until the server closes it or `http_cancel` stops it
/// (then the response holds what was received).
#[tauri::command]
pub async fn http_stream(
    app: tauri::AppHandle,
    id: String,
    request: HttpRequest,
    env_id: Option<String>,
    via_ssh: Option<String>,
    on_event: tauri::ipc::Channel<StreamEvent>,
) -> Result<HttpResponse, String> {
    let stop = std::sync::Arc::new(tokio::sync::Notify::new());
    STREAM_STOPS.lock().unwrap().insert(id.clone(), stop.clone());
    let st = Stream { ch: on_event, stop };
    let r = send_routed(app, id.clone(), request, env_id, via_ssh, Some(&st)).await;
    STREAM_STOPS.lock().unwrap().remove(&id);
    r
}

async fn send_routed(
    app: tauri::AppHandle,
    id: String,
    request: HttpRequest,
    env_id: Option<String>,
    via_ssh: Option<String>,
    stream: Option<&Stream>,
) -> Result<HttpResponse, String> {
    // A live stream is stopped gracefully (keeps the body); others are dropped.
    let graceful = stream.is_some();
    let fut = async move {
        let env = env_id.unwrap_or_default();
        let via = via_ssh.filter(|s| !s.trim().is_empty());
        let Some(profile) = via else {
            let net = crate::http_auth::Net { insecure: request.insecure, proxy: None, tls: None };
            return run_once(&app, request, &env, &net, stream).await;
        };
        // Through SSH: a SOCKS5 (ssh -D) tunnel, so host names — including the
        // server's own `localhost` — resolve on the far side.
        let (name, port) = ssh_proxy(&app, &profile, false).await?;
        let net = crate::http_auth::Net { insecure: request.insecure, proxy: Some(socks_url(port)), tls: None };
        let first = run_once(&app, request.clone(), &env, &net, stream).await;
        let mut r = match first {
            // The SSH session may have dropped (sleep, network change): reconnect once.
            Err(e) if looks_like_link_error(&e) => {
                let (_, port) = ssh_proxy(&app, &profile, true).await?;
                let net = crate::http_auth::Net { insecure: request.insecure, proxy: Some(socks_url(port)), tls: None };
                run_once(&app, request, &env, &net, stream)
                    .await
                    .map_err(|e| format!("{e}\n(sent through SSH “{name}” — the address is resolved on that server)"))?
            }
            other => other.map_err(|e| {
                if looks_like_link_error(&e) {
                    format!("{e}\n(sent through SSH “{name}” — the address is resolved on that server)")
                } else {
                    e
                }
            })?,
        };
        r.via = Some(name);
        Ok(r)
    };
    if graceful {
        fut.await
    } else {
        cancellable(id, fut).await
    }
}

pub(crate) fn socks_url(port: u16) -> String {
    format!("socks5h://127.0.0.1:{port}")
}

/// A transport failure (vs. an HTTP status), worth one reconnect of the tunnel.
pub(crate) fn looks_like_link_error(e: &str) -> bool {
    let l = e.to_lowercase();
    l.contains("error sending request") || l.contains("socks") || l.contains("connection refused") || l.contains("connection reset")
}

/// SOCKS tunnels per SSH profile, reused across requests: profile id → (tunnel id, port).
static SSH_PROXIES: Lazy<tokio::sync::Mutex<HashMap<String, (String, u16)>>> =
    Lazy::new(|| tokio::sync::Mutex::new(HashMap::new()));

/// The local SOCKS port of a dynamic tunnel through the SSH profile `profile_id`,
/// starting one if needed (or anew when `fresh`). Returns (profile name, port).
pub(crate) async fn ssh_proxy(app: &tauri::AppHandle, profile_id: &str, fresh: bool) -> Result<(String, u16), String> {
    use tauri::Manager;
    let store = crate::profiles::profile_store(app)?;
    let p = store
        .ssh
        .iter()
        .find(|p| p.id == profile_id)
        .ok_or("The SSH connection this API routes through was deleted — pick another in Edit HTTP API.")?;
    let name = if p.name.trim().is_empty() { format!("{}@{}", p.user, p.host) } else { p.name.clone() };
    let state = app.state::<crate::tunnel::TunnelState>();
    let mut map = SSH_PROXIES.lock().await;
    if let Some((tid, port)) = map.get(profile_id).cloned() {
        if !fresh && state.alive(&tid).await {
            return Ok((name, port));
        }
        state.stop(&tid).await;
        map.remove(profile_id);
    }
    let jump = crate::profiles::jump_param(&store, p);
    let params: crate::tunnel::TunnelStartParams = serde_json::from_value(serde_json::json!({
        "host": p.host,
        "port": p.port,
        "user": p.user,
        "auth": p.auth,
        "profile_id": p.id,
        "jump": jump,
        "mode": "dynamic",
        "remote_host": "",
        "remote_port": 0,
        "local_port": 0,
    }))
    .map_err(|e| format!("tunnel params: {e}"))?;
    let info = crate::tunnel::start_tunnel(app, &state, params)
        .await
        .map_err(|e| format!("SSH “{name}”: {e}"))?;
    map.insert(profile_id.to_string(), (info.id, info.local_port));
    Ok((name, info.local_port))
}

/// One attempt: resolve auth + variables, send, and retry once on a 401 with a
/// cached OAuth token.
async fn run_once(
    app: &tauri::AppHandle,
    mut request: HttpRequest,
    env: &str,
    net: &crate::http_auth::Net,
    stream: Option<&Stream>,
) -> Result<HttpResponse, String> {
    let raw_request = request.clone();
    let (env_name, mut vars) = if env.is_empty() {
        (String::new(), HashMap::new())
    } else {
        crate::profiles::api_env_values(app, env)?
    };
    // Collection network settings: its own proxy (unless routed through SSH)
    // and TLS material; `{{vars}}` / keychain refs resolved here.
    let mut net = net.clone();
    {
        let mut missing = Vec::new();
        if net.proxy.is_none() {
            net.proxy = request
                .proxy_url
                .as_deref()
                .map(|p| subst(p.trim(), &vars, &mut missing))
                .filter(|p| !p.is_empty());
        }
        if let Some(t) = &request.tls {
            let mut t = t.clone();
            t.key_pem = subst(&t.key_pem, &vars, &mut missing);
            net.tls = Some(t);
        }
        if !missing.is_empty() {
            return Err(missing_err(&missing, &env_name, " (in the collection's network settings)"));
        }
    }
    let net = &net;
    request.proxy = net.proxy.clone();
    request.tls = net.tls.clone();
    let mut auth = request.auth.clone().unwrap_or_default();
    let mut missing = Vec::new();
    crate::http_auth::map_strings(&mut auth, &mut |t| subst(t, &vars, &mut missing));
    if !missing.is_empty() {
        return Err(missing_err(&missing, &env_name, " (in Auth)"));
    }
    let save = |applied: &crate::http_auth::Applied, vars: &mut HashMap<String, String>| {
        for (k, v) in &applied.save {
            if !env.is_empty() {
                let _ = crate::profiles::api_env_set_var(app.clone(), env.to_string(), k.clone(), v.clone());
            }
            vars.insert(k.clone(), v.clone());
        }
    };
    let applied = crate::http_auth::apply(&auth, env, false, net).await?;
    save(&applied, &mut vars);
    let (request, missing) = resolve(request, &vars);
    if !missing.is_empty() {
        return Err(missing_err(&missing, &env_name, ""));
    }
    let mut r = send(with_auth(request.clone(), &applied), stream).await?;
    r.auth_info = applied.note.clone();
    let mut used = applied;
    if r.status == 401 && used.oauth_cached {
        let again = crate::http_auth::apply(&auth, env, true, net).await?;
        save(&again, &mut vars);
        r = send(with_auth(request, &again), stream).await?;
        let what = again.note.clone().unwrap_or_default();
        r.auth_info = Some(format!("401 with cached token → {} and retried", what.trim_start_matches("OAuth: ")));
        used = again;
    }
    if let Some(sent) = r.request.as_mut() {
        redact_sent(sent, &secret_values(app, env, &raw_request, &used));
    }
    Ok(r)
}

async fn cancellable<F: std::future::Future<Output = Result<HttpResponse, String>>>(
    id: String,
    fut: F,
) -> Result<HttpResponse, String> {
    let (tx, rx) = oneshot::channel();
    INFLIGHT.lock().unwrap().insert(id.clone(), tx);
    let _guard = Inflight(id);
    tokio::select! {
        r = fut => r,
        _ = rx => Err("Request cancelled".into()),
    }
}

#[cfg(test)]
async fn send_cancellable(id: String, request: HttpRequest) -> Result<HttpResponse, String> {
    cancellable(id, send(request, None)).await
}

#[tauri::command]
pub fn http_cancel(id: String) {
    if let Some(n) = STREAM_STOPS.lock().unwrap().get(&id) {
        n.notify_one();
    }
    if let Some(tx) = INFLIGHT.lock().unwrap().remove(&id) {
        let _ = tx.send(());
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn kv(k: &str, v: &str, on: bool) -> KeyValue {
        KeyValue { key: k.into(), value: v.into(), enabled: on, raw_slash: false }
    }

    #[test]
    fn variables() {
        let vars: HashMap<String, String> =
            [("base".to_string(), "https://x.test".to_string()), ("tok".to_string(), "abc".to_string())].into();
        let req = HttpRequest {
            method: "GET".into(),
            url: "{{base}}/v1/{{ id }}".into(),
            params: vec![kv("t", "{{$timestamp}}", true), kv("off", "{{nope_disabled}}", false)],
            headers: vec![kv("Authorization", "Bearer {{tok}}", true)],
            body: HttpBody::Raw { text: "{\"a\":\"{{tok}}\"} {{".into(), content_type: String::new() },
            timeout_secs: 0,
            follow_redirects: true,
            insecure: false,
            auth: None,
            proxy: None,
            proxy_url: None,
            tls: None,
        };
        let (r, missing) = resolve(req, &vars);
        assert_eq!(r.url, "https://x.test/v1/{{ id }}");
        assert_eq!(missing, vec!["id".to_string()]);
        assert_eq!(r.headers[0].value, "Bearer abc");
        assert!(r.params[0].value.chars().all(|c| c.is_ascii_digit()));
        assert_eq!(r.params[1].value, "{{nope_disabled}}", "disabled rows untouched");
        match r.body {
            HttpBody::Raw { text, .. } => assert_eq!(text, "{\"a\":\"abc\"} {{"),
            _ => panic!(),
        }
    }

    #[test]
    fn redacts_sent_request() {
        let mut r = SentRequest {
            method: "POST".into(),
            url: "https://x.test/a?key=s3cr3tvalue".into(),
            headers: vec![
                ("authorization".into(), "Bearer abc.def.ghi".into()),
                ("x-trace".into(), "has s3cr3tvalue inside".into()),
                ("accept".into(), "*/*".into()),
            ],
            body_text: Some("{\"pw\":\"s3cr3tvalue\",\"u\":\"bob\"}".into()),
            body_note: None,
        };
        redact_sent(&mut r, &["s3cr3tvalue".into(), "abc".into()]);
        assert_eq!(r.url, "https://x.test/a?key=••••••");
        assert_eq!(r.headers[0].1, "Bearer ••••••");
        assert_eq!(r.headers[1].1, "has •••••• inside");
        assert_eq!(r.headers[2].1, "*/*");
        assert_eq!(r.body_text.as_deref(), Some("{\"pw\":\"••••••\",\"u\":\"bob\"}"));
    }

    #[test]
    fn path_params() {
        let req = HttpRequest {
            method: "GET".into(),
            url: "https://x.test/api/{{ic}}/items/:id?keep=1".into(),
            params: vec![kv("ic", "12 3", true), kv("id", "{{tok}}", true), kv("q", "v", true), kv("off", "z", false)],
            headers: vec![],
            body: HttpBody::None,
            timeout_secs: 0,
            follow_redirects: true,
            insecure: false,
            auth: None,
            proxy: None,
            proxy_url: None,
            tls: None,
        };
        let vars = HashMap::from([("tok".to_string(), "abc".to_string()), ("ic".to_string(), "env".to_string())]);
        let (r, missing) = resolve(req, &vars);
        assert!(missing.is_empty());
        assert_eq!(r.url, "https://x.test/api/12%203/items/abc?keep=1");
        assert_eq!(r.params.iter().map(|p| p.key.as_str()).collect::<Vec<_>>(), vec!["q", "off"]);
        // ports are not path variables
        let r2 = apply_path_params(HttpRequest { url: "http://h:8080/a".into(), params: vec![kv("8080", "x", true)], ..r });
        assert_eq!(r2.url, "http://h:8080/a");
        // {{x}} in the host (or a leading {{baseUrl}}) stays for the environment.
        let r3 = apply_path_params(HttpRequest {
            url: "https://{{tenant}}.api.test/v1/{{tenant}}".into(),
            params: vec![kv("tenant", "eu", true)],
            ..r2.clone()
        });
        assert_eq!(r3.url, "https://{{tenant}}.api.test/v1/eu");
        let r4 = apply_path_params(HttpRequest { url: "{{baseUrl}}/u/{{id}}".into(), params: vec![kv("baseUrl", "x", true), kv("id", "7", true)], ..r2 });
        assert_eq!(r4.url, "{{baseUrl}}/u/7");
        assert_eq!(r4.params.iter().map(|p| p.key.as_str()).collect::<Vec<_>>(), vec!["baseUrl"]);
        // "/" in a value: %2F (one segment) unless the row asks for it as is,
        // and it stays that way once the URL is parsed for sending.
        let mut row = kv("name", "A B/C", true);
        for (raw, want) in [(false, "https://x.test/d/A%20B%2FC"), (true, "https://x.test/d/A%20B/C")] {
            row.raw_slash = raw;
            let r = apply_path_params(HttpRequest { url: "https://x.test/d/{{name}}".into(), params: vec![row.clone()], ..r4.clone() });
            assert_eq!(build_url(&r.url, &r.params).unwrap().as_str(), want);
        }
    }

    #[test]
    fn redacts_encoded_secrets() {
        let mut r = SentRequest {
            method: "POST".into(),
            url: {
                let mut u = build_url("https://h.test/a", &[kv("key", "AbC+12/xyz==", true), kv("x", "1", true)]).unwrap();
                u.set_username("u").unwrap();
                u.set_password(Some("p@ss word!")).unwrap();
                u.to_string()
            },
            headers: vec![],
            body_text: Some("pw=p%40ss+word%21&k=AbC%2B12%2Fxyz%3D%3D".into()),
            body_note: None,
        };
        redact_sent(&mut r, &["AbC+12/xyz==".into(), "p@ss word!".into()]);
        assert!(!r.url.contains("AbC") && !r.url.contains("p%40ss"), "{}", r.url);
        assert!(!r.body_text.as_deref().unwrap().contains("p%40ss"), "{:?}", r.body_text);
        assert!(!r.body_text.as_deref().unwrap().contains("AbC"));
    }

    #[test]
    fn url_params_and_scheme() {
        let u = build_url("example.com/api?a=1", &[kv("b", "x y", true), kv("c", "no", false), kv("", "z", true)]).unwrap();
        assert_eq!(u.as_str(), "http://example.com/api?a=1&b=x+y");
        assert!(build_url("https://", &[]).is_err());
    }

    #[test]
    fn redundant_host_and_hop_by_hop_headers_are_dropped() {
        let u = reqwest::Url::parse("https://api.example.com/x").unwrap();
        assert_eq!(host_override(&[kv("Host", "api.example.com", true)], &u), None);
        assert_eq!(host_override(&[kv("host", "API.example.com:443", true)], &u), None);
        assert_eq!(host_override(&[kv("Host", "other.internal", true)], &u), Some(true));
        assert_eq!(host_override(&[kv("Host", "other.internal", false)], &u), None);
        assert!(skip_header("Connection", false));
        assert!(skip_header("Host", false));
        assert!(!skip_header("Host", true));
        assert!(!skip_header("Accept", false));
    }

    /// Live round trip against a throwaway local server: method, query, headers,
    /// JSON body, response headers/status, and cancellation.
    #[tokio::test]
    async fn round_trip_and_cancel() {
        use tokio::io::{AsyncReadExt, AsyncWriteExt};
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        tokio::spawn(async move {
            loop {
                let (mut s, _) = listener.accept().await.unwrap();
                tokio::spawn(async move {
                    let mut buf = vec![0u8; 8192];
                    let n = s.read(&mut buf).await.unwrap_or(0);
                    let req = String::from_utf8_lossy(&buf[..n]).to_string();
                    if req.starts_with("GET /slow") {
                        tokio::time::sleep(Duration::from_secs(10)).await;
                    }
                    let body = format!("{{\"echo\":{:?}}}", req.lines().next().unwrap_or(""));
                    let resp = format!(
                        "HTTP/1.1 201 Created\r\nContent-Type: application/json\r\nX-Seen-Auth: {}\r\nContent-Length: {}\r\n\r\n{}",
                        req.lines().any(|l| l.eq_ignore_ascii_case("authorization: Bearer abc")),
                        body.len(),
                        body
                    );
                    let _ = s.write_all(resp.as_bytes()).await;
                });
            }
        });

        let r = send_cancellable(
            "t1".into(),
            HttpRequest {
                method: "post".into(),
                url: format!("http://{addr}/items"),
                params: vec![kv("q", "1", true)],
                headers: vec![kv("Authorization", "Bearer abc", true)],
                body: HttpBody::Raw { text: "{\"a\":1}".into(), content_type: "application/json".into() },
                timeout_secs: 5,
                follow_redirects: true,
                insecure: false,
                auth: None,
                proxy: None,
                proxy_url: None,
                tls: None,
            },
        )
        .await
        .unwrap();
        assert_eq!(r.status, 201);
        assert!(r.body_text.as_deref().unwrap().contains("POST /items?q=1 HTTP/1.1"));
        assert!(r.headers.iter().any(|(k, v)| k == "x-seen-auth" && v == "true"));

        // What was sent is reported back (before redaction, which run_once does).
        let sent = r.request.clone().expect("sent request captured");
        assert_eq!(sent.method, "POST");
        assert!(sent.url.ends_with("/items?q=1"), "{}", sent.url);
        assert_eq!(sent.body_text.as_deref(), Some("{\"a\":1}"));
        assert!(sent.headers.iter().any(|(k, v)| k == "authorization" && v == "Bearer abc"));
        assert!(sent.headers.iter().any(|(k, v)| k == "content-type" && v == "application/json"));
        assert!(sent.headers.iter().any(|(k, _)| k == "user-agent"));

        // Path variable + form body + Basic auth, through resolve → send → redact.
        let req = HttpRequest {
            method: "POST".into(),
            url: format!("http://{addr}/users/{{{{uid}}}}/notes"),
            params: vec![kv("uid", "42", true), kv("page", "2", true)],
            headers: vec![kv("Authorization", "Basic dTpzM2NyM3Q=", true)],
            body: HttpBody::Form { fields: vec![kv("u", "bob", true), kv("pw", "s3cr3t", true)] },
            timeout_secs: 5,
            follow_redirects: true,
            insecure: false,
            auth: None,
            proxy: None,
            proxy_url: None,
            tls: None,
        };
        let (req, missing) = resolve(req, &HashMap::new());
        assert!(missing.is_empty());
        let mut r2 = send(req, None).await.unwrap();
        assert!(r2.body_text.as_deref().unwrap().contains("POST /users/42/notes?page=2 HTTP/1.1"), "{:?}", r2.body_text);
        let sent2 = r2.request.as_mut().unwrap();
        assert_eq!(sent2.body_text.as_deref(), Some("u=bob&pw=s3cr3t"));
        redact_sent(sent2, &["s3cr3t".into()]);
        assert_eq!(sent2.body_text.as_deref(), Some("u=bob&pw=••••••"));
        assert!(sent2.headers.iter().any(|(k, v)| k == "authorization" && v == "Basic ••••••"));

        let slow = tokio::spawn(send_cancellable(
            "t2".into(),
            HttpRequest {
                method: "GET".into(),
                url: format!("http://{addr}/slow"),
                params: vec![],
                headers: vec![],
                body: HttpBody::None,
                timeout_secs: 0,
                follow_redirects: true,
                insecure: false,
                auth: None,
                proxy: None,
                proxy_url: None,
                tls: None,
            },
        ));
        tokio::time::sleep(Duration::from_millis(200)).await;
        http_cancel("t2".into());
        let res = tokio::time::timeout(Duration::from_secs(2), slow).await.unwrap().unwrap();
        assert_eq!(res.unwrap_err(), "Request cancelled");
    }

    /// Through a SOCKS5 proxy (what an SSH -D tunnel is): the host name is
    /// passed to the proxy unresolved (socks5h), so a name only the far side
    /// knows still works.
    #[tokio::test]
    async fn socks_proxy_resolves_remotely() {
        use tokio::io::{AsyncReadExt, AsyncWriteExt};
        // Origin server, reachable only via the proxy's mapping of "api.internal".
        let origin = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let oaddr = origin.local_addr().unwrap();
        tokio::spawn(async move {
            let (mut s, _) = origin.accept().await.unwrap();
            let mut buf = vec![0u8; 4096];
            let n = s.read(&mut buf).await.unwrap_or(0);
            let req = String::from_utf8_lossy(&buf[..n]).to_string();
            let host = req.lines().find(|l| l.to_lowercase().starts_with("host:")).unwrap_or("").to_string();
            let body = host.trim().to_string();
            let resp = format!("HTTP/1.1 200 OK\r\nContent-Length: {}\r\n\r\n{}", body.len(), body);
            let _ = s.write_all(resp.as_bytes()).await;
        });
        // Minimal SOCKS5: record the requested domain, connect to the origin.
        let proxy = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let paddr = proxy.local_addr().unwrap();
        let (seen_tx, seen_rx) = tokio::sync::oneshot::channel::<String>();
        tokio::spawn(async move {
            let (mut c, _) = proxy.accept().await.unwrap();
            let mut g = [0u8; 2];
            c.read_exact(&mut g).await.unwrap();
            let mut m = vec![0u8; g[1] as usize];
            c.read_exact(&mut m).await.unwrap();
            c.write_all(&[5, 0]).await.unwrap();
            let mut h = [0u8; 4];
            c.read_exact(&mut h).await.unwrap();
            assert_eq!(h[3], 3, "expected a domain name (socks5h), not a resolved IP");
            let mut l = [0u8; 1];
            c.read_exact(&mut l).await.unwrap();
            let mut name = vec![0u8; l[0] as usize];
            c.read_exact(&mut name).await.unwrap();
            let mut port = [0u8; 2];
            c.read_exact(&mut port).await.unwrap();
            let _ = seen_tx.send(format!("{}:{}", String::from_utf8_lossy(&name), u16::from_be_bytes(port)));
            let mut up = tokio::net::TcpStream::connect(oaddr).await.unwrap();
            c.write_all(&[5, 0, 0, 1, 0, 0, 0, 0, 0, 0]).await.unwrap();
            let _ = tokio::io::copy_bidirectional(&mut c, &mut up).await;
        });

        let r = send(HttpRequest {
            method: "GET".into(),
            url: "http://api.internal:8000/v1/ping".into(),
            params: vec![],
            headers: vec![],
            body: HttpBody::None,
            timeout_secs: 5,
            follow_redirects: true,
            insecure: false,
            auth: None,
            proxy: Some(format!("socks5h://{paddr}")),
            proxy_url: None,
            tls: None,
        }, None)
        .await
        .expect("send via socks");
        assert_eq!(r.status, 200);
        assert_eq!(seen_rx.await.unwrap(), "api.internal:8000");
        assert!(r.body_text.as_deref().unwrap_or("").contains("api.internal:8000"));
        assert!(looks_like_link_error("error sending request for url (http://x/): socks connect error"));
        assert!(!looks_like_link_error("Variable {{x}} is not set"));
    }

    /// A collection HTTP proxy (with user:pass) gets the absolute-form request
    /// line and Basic Proxy-Authorization.
    #[tokio::test]
    async fn http_proxy_forwards_with_credentials() {
        use tokio::io::{AsyncReadExt, AsyncWriteExt};
        let proxy = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let paddr = proxy.local_addr().unwrap();
        let (seen_tx, seen_rx) = tokio::sync::oneshot::channel::<String>();
        tokio::spawn(async move {
            let (mut c, _) = proxy.accept().await.unwrap();
            let mut buf = vec![0u8; 8192];
            let n = c.read(&mut buf).await.unwrap_or(0);
            let _ = seen_tx.send(String::from_utf8_lossy(&buf[..n]).to_string());
            let _ = c.write_all(b"HTTP/1.1 200 OK\r\nContent-Length: 2\r\n\r\nok").await;
        });
        let r = send(HttpRequest {
            method: "GET".into(),
            url: "http://api.internal:8000/v1/ping".into(),
            params: vec![],
            headers: vec![],
            body: HttpBody::None,
            timeout_secs: 5,
            follow_redirects: true,
            insecure: false,
            auth: None,
            proxy: Some(format!("http://alice:s3cret@{paddr}")),
            proxy_url: None,
            tls: None,
        }, None)
        .await
        .expect("send via http proxy");
        assert_eq!(r.status, 200);
        let seen = seen_rx.await.unwrap();
        assert!(seen.starts_with("GET http://api.internal:8000/v1/ping HTTP/1.1"), "{seen}");
        // base64("alice:s3cret")
        assert!(seen.to_lowercase().contains("proxy-authorization: basic ywxpy2u6cznjcmv0"), "{seen}");
    }

    /// mTLS against a local server (needs one running; see the test body):
    /// BD_MTLS_DIR=<dir with ca.pem client.pem client.key> cargo test --lib mtls -- --ignored
    #[tokio::test]
    #[ignore]
    async fn mtls_local_server() {
        let dir = std::env::var("BD_MTLS_DIR").expect("BD_MTLS_DIR");
        let rd = |f: &str| std::fs::read_to_string(format!("{dir}/{f}")).unwrap();
        let req = |tls: Option<crate::http_auth::TlsCfg>| HttpRequest {
            method: "GET".into(),
            url: "https://localhost:8443/".into(),
            params: vec![],
            headers: vec![],
            body: HttpBody::None,
            timeout_secs: 5,
            follow_redirects: true,
            insecure: false,
            auth: None,
            proxy: None,
            proxy_url: None,
            tls,
        };
        // Unknown CA, no client cert: refused.
        assert!(send(req(None), None).await.is_err());
        // CA only: the server still wants a client certificate.
        let ca_only = crate::http_auth::TlsCfg { ca_pem: rd("ca.pem"), ..Default::default() };
        assert!(send(req(Some(ca_only)), None).await.is_err());
        // CA + client cert + separate key: accepted, server sees our CN.
        let full = crate::http_auth::TlsCfg { ca_pem: rd("ca.pem"), cert_pem: rd("client.pem"), key_pem: rd("client.key") };
        let r = send(req(Some(full)), None).await.unwrap();
        assert_eq!(r.status, 200);
        assert!(r.body_text.unwrap().contains("balaudeck-test-client"));
    }

    /// A server whose certificate comes from a private CA, no client cert
    /// (needs one running; same files as mtls_local_server):
    /// openssl s_server -accept 8444 -cert server.pem -key server.key -www
    /// BD_MTLS_DIR=<dir> cargo test --lib custom_ca_live -- --ignored
    #[tokio::test]
    #[ignore]
    async fn custom_ca_live() {
        let dir = std::env::var("BD_MTLS_DIR").expect("BD_MTLS_DIR");
        let ca = std::fs::read_to_string(format!("{dir}/ca.pem")).unwrap();
        let req = |tls: Option<crate::http_auth::TlsCfg>, insecure: bool| HttpRequest {
            method: "GET".into(),
            url: "https://localhost:8444/".into(),
            params: vec![],
            headers: vec![],
            body: HttpBody::None,
            timeout_secs: 5,
            follow_redirects: true,
            insecure,
            auth: None,
            proxy: None,
            proxy_url: None,
            tls,
        };
        // Not in Mozilla's roots: refused.
        assert!(send(req(None, false), None).await.is_err());
        // The pasted CA is trusted on top of the built-in roots.
        let with_ca = crate::http_auth::TlsCfg { ca_pem: ca, ..Default::default() };
        assert_eq!(send(req(Some(with_ca), false), None).await.unwrap().status, 200);
        // "Skip certificate verification" still works.
        assert_eq!(send(req(None, true), None).await.unwrap().status, 200);
    }

    /// Public HTTPS through the built-in (Mozilla) roots — reaches the internet:
    /// cargo test --lib public_roots_live -- --ignored
    #[tokio::test]
    #[ignore]
    async fn public_roots_live() {
        let r = send(HttpRequest {
            method: "GET".into(),
            url: "https://www.google.com/generate_204".into(),
            params: vec![],
            headers: vec![],
            body: HttpBody::None,
            timeout_secs: 10,
            follow_redirects: false,
            insecure: false,
            auth: None,
            proxy: None,
            proxy_url: None,
            tls: None,
        }, None)
        .await
        .expect("public HTTPS");
        assert_eq!(r.status, 204);
    }

    /// An event-stream is forwarded live; stopping returns what arrived.
    #[tokio::test]
    async fn sse_streams_and_stops() {
        use tokio::io::AsyncWriteExt;
        let l = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = l.local_addr().unwrap();
        tokio::spawn(async move {
            let (mut c, _) = l.accept().await.unwrap();
            let mut buf = [0u8; 1024];
            let _ = tokio::io::AsyncReadExt::read(&mut c, &mut buf).await;
            c.write_all(b"HTTP/1.1 200 OK\r\nContent-Type: text/event-stream\r\nTransfer-Encoding: chunked\r\n\r\n").await.unwrap();
            for ev in ["data: one\n\n", "event: tick\ndata: two\n\n"] {
                c.write_all(format!("{:x}\r\n{ev}\r\n", ev.len()).as_bytes()).await.unwrap();
                tokio::time::sleep(Duration::from_millis(50)).await;
            }
            // Keep the stream open until the client stops.
            tokio::time::sleep(Duration::from_secs(10)).await;
        });
        let got = std::sync::Arc::new(Mutex::new(Vec::<String>::new()));
        let g = got.clone();
        let ch = tauri::ipc::Channel::<StreamEvent>::new(move |body| {
            if let tauri::ipc::InvokeResponseBody::Json(j) = body {
                g.lock().unwrap().push(j);
            }
            Ok(())
        });
        let stop = std::sync::Arc::new(tokio::sync::Notify::new());
        let st = Stream { ch, stop: stop.clone() };
        let stopper = stop.clone();
        tokio::spawn(async move {
            tokio::time::sleep(Duration::from_millis(400)).await;
            stopper.notify_one();
        });
        let r = send(
            HttpRequest {
                method: "GET".into(),
                url: format!("http://{addr}/events"),
                params: vec![],
                headers: vec![],
                body: HttpBody::None,
                timeout_secs: 0,
                follow_redirects: true,
                insecure: false,
                auth: None,
                proxy: None,
                proxy_url: None,
                tls: None,
            },
            Some(&st),
        )
        .await
        .unwrap();
        let body = r.body_text.unwrap();
        assert!(body.contains("data: one") && body.contains("data: two"), "{body}");
        let ev = got.lock().unwrap().join("\n");
        assert!(ev.contains("\"kind\":\"open\"") && ev.contains("event: tick") && ev.contains("\"kind\":\"closed\""), "{ev}");
    }
}
