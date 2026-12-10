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
}

static INFLIGHT: Lazy<Mutex<HashMap<String, oneshot::Sender<()>>>> = Lazy::new(|| Mutex::new(HashMap::new()));

struct Inflight(String);
impl Drop for Inflight {
    fn drop(&mut self) {
        INFLIGHT.lock().unwrap().remove(&self.0);
    }
}

/// Add the enabled params to the URL's query string (keeping any already there).
fn build_url(url: &str, params: &[KeyValue]) -> Result<reqwest::Url, String> {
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

async fn send(req: HttpRequest) -> Result<HttpResponse, String> {
    let method = reqwest::Method::from_bytes(req.method.trim().to_uppercase().as_bytes())
        .map_err(|_| format!("Invalid method: {}", req.method))?;
    let url = build_url(&req.url, &req.params)?;

    let mut cb = reqwest::Client::builder()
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
    let client = cb.build().map_err(|e| format!("http client: {e}"))?;

    let mut rb = client.request(method, url);
    for h in req.headers.iter().filter(|h| h.enabled && !h.key.trim().is_empty()) {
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

    let started = Instant::now();
    let mut resp = rb.send().await.map_err(describe_error)?;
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
    while let Some(chunk) = resp.chunk().await.map_err(describe_error)? {
        let room = MAX_BODY - body.len();
        if chunk.len() > room {
            body.extend_from_slice(&chunk[..room]);
            truncated = true;
            break;
        }
        body.extend_from_slice(&chunk);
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
fn subst(text: &str, vars: &HashMap<String, String>, missing: &mut Vec<String>) -> String {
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

/// Apply `subst` to every user-editable part of the request.
fn resolve(mut r: HttpRequest, vars: &HashMap<String, String>) -> (HttpRequest, Vec<String>) {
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

fn missing_err(missing: &[String], env_name: &str, what: &str) -> String {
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
fn with_auth(mut r: HttpRequest, a: &crate::http_auth::Applied) -> HttpRequest {
    for (k, v) in &a.headers {
        r.headers.retain(|h| !(h.enabled && h.key.trim().eq_ignore_ascii_case(k)));
        r.headers.push(KeyValue { key: k.clone(), value: v.clone(), enabled: true });
    }
    for (k, v) in &a.query {
        r.params.push(KeyValue { key: k.clone(), value: v.clone(), enabled: true });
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
) -> Result<HttpResponse, String> {
    cancellable(id, async move {
        let env = env_id.unwrap_or_default();
        let (env_name, mut vars) = if env.is_empty() {
            (String::new(), HashMap::new())
        } else {
            crate::profiles::api_env_values(&app, &env)?
        };
        let mut auth = request.auth.clone().unwrap_or_default();
        let mut missing = Vec::new();
        crate::http_auth::map_strings(&mut auth, &mut |t| subst(t, &vars, &mut missing));
        if !missing.is_empty() {
            return Err(missing_err(&missing, &env_name, " (in Auth)"));
        }
        let insecure = request.insecure;
        let save = |applied: &crate::http_auth::Applied, vars: &mut HashMap<String, String>| {
            for (k, v) in &applied.save {
                if !env.is_empty() {
                    let _ = crate::profiles::api_env_set_var(app.clone(), env.clone(), k.clone(), v.clone());
                }
                vars.insert(k.clone(), v.clone());
            }
        };
        let applied = crate::http_auth::apply(&auth, &env, false, insecure).await?;
        save(&applied, &mut vars);
        let (request, missing) = resolve(request, &vars);
        if !missing.is_empty() {
            return Err(missing_err(&missing, &env_name, ""));
        }
        let mut r = send(with_auth(request.clone(), &applied)).await?;
        r.auth_info = applied.note.clone();
        if r.status == 401 && applied.oauth_cached {
            let again = crate::http_auth::apply(&auth, &env, true, insecure).await?;
            save(&again, &mut vars);
            r = send(with_auth(request, &again)).await?;
            let what = again.note.unwrap_or_default();
            r.auth_info = Some(format!("401 with cached token → {} and retried", what.trim_start_matches("OAuth: ")));
        }
        Ok(r)
    })
    .await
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
    cancellable(id, send(request)).await
}

#[tauri::command]
pub fn http_cancel(id: String) {
    if let Some(tx) = INFLIGHT.lock().unwrap().remove(&id) {
        let _ = tx.send(());
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn kv(k: &str, v: &str, on: bool) -> KeyValue {
        KeyValue { key: k.into(), value: v.into(), enabled: on }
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
    fn url_params_and_scheme() {
        let u = build_url("example.com/api?a=1", &[kv("b", "x y", true), kv("c", "no", false), kv("", "z", true)]).unwrap();
        assert_eq!(u.as_str(), "http://example.com/api?a=1&b=x+y");
        assert!(build_url("https://", &[]).is_err());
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
            },
        )
        .await
        .unwrap();
        assert_eq!(r.status, 201);
        assert!(r.body_text.as_deref().unwrap().contains("POST /items?q=1 HTTP/1.1"));
        assert!(r.headers.iter().any(|(k, v)| k == "x-seen-auth" && v == "true"));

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
            },
        ));
        tokio::time::sleep(Duration::from_millis(200)).await;
        http_cancel("t2".into());
        let res = tokio::time::timeout(Duration::from_secs(2), slow).await.unwrap().unwrap();
        assert_eq!(res.unwrap_err(), "Request cancelled");
    }
}
