//! Auth for the HTTP API pane, applied Rust-side so secrets and fetched tokens
//! never pass through the webview: Basic, Bearer, API key, a self-signed JWT,
//! and OAuth 2.0 (client credentials, password, authorization code + PKCE,
//! JWT-bearer grant; client auth in body / Basic / private_key_jwt).
//!
//! OAuth tokens are cached in memory per (config, environment). A cached token
//! is reused until `expires_in` runs out; providers that don't send one (e.g.
//! Salesforce) are detected by a 401, after which the token is refreshed —
//! with the refresh_token when there is one — and the request retried once.

use base64::Engine as _;
use once_cell::sync::Lazy;
use serde::Deserialize;
use sha2::{Digest, Sha256};
use std::collections::HashMap;
use std::sync::Mutex;
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

use crate::http::KeyValue;

/// How auth-side HTTP calls (token requests) reach the network: the same TLS
/// leniency and SSH SOCKS route as the request they serve.
#[derive(Clone, Default)]
pub struct Net {
    pub insecure: bool,
    /// `socks5h://127.0.0.1:<port>` when routed through an SSH tunnel, else
    /// the collection's own proxy (http://, https://, socks5://, socks5h://).
    pub proxy: Option<String>,
    /// Extra trusted CAs and the client certificate (mTLS).
    pub tls: Option<TlsCfg>,
}

/// A collection's TLS settings, PEM text. `key_pem` arrives resolved (the
/// saved value is a keychain reference).
#[derive(Deserialize, Clone, Debug, Default)]
#[serde(default)]
pub struct TlsCfg {
    pub ca_pem: String,
    pub cert_pem: String,
    pub key_pem: String,
}

impl TlsCfg {
    /// Add the CAs and client identity to a client builder.
    pub fn apply(&self, mut cb: reqwest::ClientBuilder) -> Result<reqwest::ClientBuilder, String> {
        if !self.ca_pem.trim().is_empty() {
            let certs = reqwest::Certificate::from_pem_bundle(self.ca_pem.as_bytes())
                .map_err(|e| format!("CA certificate: {e}"))?;
            if certs.is_empty() {
                return Err("CA certificate: no PEM certificate found".into());
            }
            cb = cb.tls_certs_merge(certs);
        }
        let cert = self.cert_pem.trim();
        if !cert.is_empty() {
            let key = self.key_pem.trim();
            // The key may sit in the same PEM as the certificate.
            let pem = if key.is_empty() || cert.contains("PRIVATE KEY-----") {
                format!("{cert}\n")
            } else {
                format!("{cert}\n{key}\n")
            };
            if !pem.contains("PRIVATE KEY-----") {
                return Err("Client certificate: the private key is missing (paste it or pick the key file)".into());
            }
            let id = reqwest::Identity::from_pem(pem.as_bytes()).map_err(|e| format!("Client certificate: {e}"))?;
            cb = cb.identity(id);
        }
        Ok(cb)
    }
}

impl Net {
    pub fn client(&self, timeout: Duration) -> Result<reqwest::Client, String> {
        let mut cb = crate::netclient::builder()
            .user_agent(concat!("BalauDeck/", env!("CARGO_PKG_VERSION")))
            .danger_accept_invalid_certs(self.insecure)
            .timeout(timeout);
        if let Some(p) = &self.proxy {
            cb = cb.proxy(reqwest::Proxy::all(p).map_err(|e| format!("proxy: {e}"))?);
        }
        if let Some(t) = &self.tls {
            cb = t.apply(cb)?;
        }
        cb.build().map_err(|e| format!("http client: {e}"))
    }
}

#[derive(Deserialize, Clone, Debug, Default)]
#[serde(default)]
pub struct JwtCfg {
    /// HS256/384/512, RS*, PS*, ES256/384, EdDSA.
    pub alg: String,
    /// HS: the shared secret. Others: the private key PEM.
    pub secret: String,
    /// HS secret is base64-encoded.
    pub secret_base64: bool,
    /// Extra header fields as JSON (`kid`, `typ`, `cty`).
    pub header: String,
    /// Claims as JSON.
    pub payload: String,
    /// Add `iat` = now.
    pub iat: bool,
    /// Add `exp` = now + this many seconds (0 = don't).
    pub exp_secs: u64,
    /// Add a random `jti`.
    pub jti: bool,
}

#[derive(Deserialize, Clone, Debug, Default)]
#[serde(default)]
pub struct OAuth2Cfg {
    /// client_credentials | password | authorization_code | jwt_bearer
    pub grant: String,
    pub token_url: String,
    pub auth_url: String,
    pub redirect_uri: String,
    pub pkce: bool,
    pub client_id: String,
    pub client_secret: String,
    /// body | basic | private_key_jwt
    pub client_auth: String,
    pub scope: String,
    pub audience: String,
    pub username: String,
    pub password: String,
    /// JWT used as the jwt_bearer assertion or the private_key_jwt client assertion.
    pub assertion: JwtCfg,
    pub extra: Vec<KeyValue>,
    /// Token prefix in the Authorization header (default "Bearer").
    pub prefix: String,
    /// Comma-separated token-response fields to store in the environment
    /// (e.g. `instance_url`).
    pub save_fields: String,
}

#[derive(Deserialize, Clone, Debug, Default)]
#[serde(tag = "type", rename_all = "snake_case")]
pub enum Auth {
    #[default]
    None,
    Basic {
        #[serde(default)]
        username: String,
        #[serde(default)]
        password: String,
    },
    Bearer {
        #[serde(default)]
        token: String,
        #[serde(default)]
        prefix: String,
    },
    ApiKey {
        #[serde(default)]
        key: String,
        #[serde(default)]
        value: String,
        /// header | query
        #[serde(default)]
        location: String,
    },
    Jwt {
        #[serde(default)]
        jwt: JwtCfg,
        /// header | query
        #[serde(default)]
        location: String,
        /// Query param name, or header prefix (default "Bearer").
        #[serde(default)]
        param: String,
    },
    Oauth2(OAuth2Cfg),
}

/// Run `f` over every user-editable string in the auth config (for `{{var}}`).
pub fn map_strings(a: &mut Auth, f: &mut dyn FnMut(&str) -> String) {
    fn jwt(j: &mut JwtCfg, f: &mut dyn FnMut(&str) -> String) {
        j.secret = f(&j.secret);
        j.header = f(&j.header);
        j.payload = f(&j.payload);
    }
    match a {
        Auth::None => {}
        Auth::Basic { username, password } => {
            *username = f(username);
            *password = f(password);
        }
        Auth::Bearer { token, .. } => *token = f(token),
        Auth::ApiKey { key, value, .. } => {
            *key = f(key);
            *value = f(value);
        }
        Auth::Jwt { jwt: j, param, .. } => {
            jwt(j, f);
            *param = f(param);
        }
        Auth::Oauth2(o) => {
            for s in [
                &mut o.token_url,
                &mut o.auth_url,
                &mut o.redirect_uri,
                &mut o.client_id,
                &mut o.client_secret,
                &mut o.scope,
                &mut o.audience,
                &mut o.username,
                &mut o.password,
            ] {
                *s = f(s);
            }
            jwt(&mut o.assertion, f);
            for kv in o.extra.iter_mut().filter(|kv| kv.enabled) {
                kv.key = f(&kv.key);
                kv.value = f(&kv.value);
            }
        }
    }
}

fn now_secs() -> u64 {
    SystemTime::now().duration_since(UNIX_EPOCH).unwrap_or_default().as_secs()
}

/// Sign a JWT. `defaults` are claims added only when the payload lacks them.
pub fn sign_jwt(cfg: &JwtCfg, defaults: &[(&str, serde_json::Value)]) -> Result<String, String> {
    use jsonwebtoken::{Algorithm, EncodingKey, Header};
    use std::str::FromStr;
    let alg_name = if cfg.alg.trim().is_empty() { "HS256" } else { cfg.alg.trim() };
    let alg = Algorithm::from_str(alg_name).map_err(|_| format!("Unsupported JWT algorithm {alg_name}"))?;
    let mut header = Header::new(alg);
    if !cfg.header.trim().is_empty() {
        let h: serde_json::Map<String, serde_json::Value> =
            serde_json::from_str(&cfg.header).map_err(|e| format!("JWT header is not valid JSON: {e}"))?;
        let get = |k: &str| h.get(k).and_then(|v| v.as_str()).map(str::to_string);
        if let Some(v) = get("kid") {
            header.kid = Some(v);
        }
        if let Some(v) = get("typ") {
            header.typ = Some(v);
        }
        if let Some(v) = get("cty") {
            header.cty = Some(v);
        }
    }
    let mut claims: serde_json::Map<String, serde_json::Value> = if cfg.payload.trim().is_empty() {
        serde_json::Map::new()
    } else {
        serde_json::from_str(&cfg.payload).map_err(|e| format!("JWT payload is not a valid JSON object: {e}"))?
    };
    let now = now_secs();
    if cfg.iat {
        claims.insert("iat".into(), now.into());
    }
    if cfg.exp_secs > 0 {
        claims.insert("exp".into(), (now + cfg.exp_secs).into());
    }
    if cfg.jti {
        claims.insert("jti".into(), uuid::Uuid::new_v4().to_string().into());
    }
    for (k, v) in defaults {
        claims.entry(k.to_string()).or_insert_with(|| v.clone());
    }
    let secret = cfg.secret.trim();
    if secret.is_empty() {
        return Err("JWT signing key/secret is empty".into());
    }
    let pem = |s: &str| s.replace("\\n", "\n");
    let key = match alg {
        Algorithm::HS256 | Algorithm::HS384 | Algorithm::HS512 => {
            if cfg.secret_base64 {
                EncodingKey::from_base64_secret(secret).map_err(|e| format!("JWT secret is not valid base64: {e}"))?
            } else {
                EncodingKey::from_secret(cfg.secret.as_bytes()).map_err(|e| format!("JWT secret: {e}"))?
            }
        }
        Algorithm::RS256 | Algorithm::RS384 | Algorithm::RS512 | Algorithm::PS256 | Algorithm::PS384 | Algorithm::PS512 => {
            EncodingKey::from_rsa_pem(pem(secret).as_bytes()).map_err(|e| format!("RSA private key (PEM): {e}"))?
        }
        Algorithm::ES256 | Algorithm::ES384 => {
            EncodingKey::from_ec_pem(pem(secret).as_bytes()).map_err(|e| format!("EC private key (PKCS#8 PEM): {e}"))?
        }
        Algorithm::EdDSA => {
            EncodingKey::from_ed_pem(pem(secret).as_bytes()).map_err(|e| format!("Ed25519 private key (PEM): {e}"))?
        }
        // `Algorithm` is #[non_exhaustive] since jsonwebtoken 10.
        other => return Err(format!("Unsupported JWT algorithm {other:?}")),
    };
    jsonwebtoken::encode(&header, &claims, &key).map_err(|e| format!("JWT sign: {e}"))
}

// ---- OAuth 2.0 --------------------------------------------------------------

#[derive(Clone, Debug)]
struct CachedToken {
    access_token: String,
    token_type: String,
    expires_at: Option<Instant>,
    refresh_token: Option<String>,
}

static TOKENS: Lazy<Mutex<HashMap<String, CachedToken>>> = Lazy::new(|| Mutex::new(HashMap::new()));

/// Forget every cached OAuth token ("Get new token").
#[tauri::command]
pub fn http_auth_clear() {
    TOKENS.lock().unwrap().clear();
}

fn cache_key(o: &OAuth2Cfg, env_id: &str) -> String {
    let mut h = Sha256::new();
    for s in [
        env_id,
        &o.grant,
        &o.token_url,
        &o.client_id,
        &o.client_secret,
        &o.scope,
        &o.audience,
        &o.username,
        &o.password,
        &o.client_auth,
    ] {
        h.update(s.as_bytes());
        h.update([0]);
    }
    hex::encode(h.finalize())
}

pub struct Token {
    pub value: String,
    /// What happened, for the response's note ("cached", "fetched", …).
    pub note: &'static str,
    /// Token-response fields the config asked to store in the environment.
    pub save: Vec<(String, String)>,
}

fn header_value(prefix: &str, token_type: &str, token: &str) -> String {
    let p = prefix.trim();
    if p.is_empty() {
        // Some servers answer token_type "bearer" in lowercase; normalise it.
        let tt = if token_type.is_empty() || token_type.eq_ignore_ascii_case("bearer") { "Bearer" } else { token_type };
        format!("{tt} {token}")
    } else if p == "-" {
        token.to_string()
    } else {
        format!("{p} {token}")
    }
}

/// Token for `o`: cached unless `force`, else refreshed or freshly granted.
pub async fn oauth_token(o: &OAuth2Cfg, env_id: &str, force: bool, net: &Net) -> Result<Token, String> {
    let key = cache_key(o, env_id);
    let cached = TOKENS.lock().unwrap().get(&key).cloned();
    if let Some(t) = &cached {
        let fresh = t.expires_at.map_or(true, |e| Instant::now() + Duration::from_secs(10) < e);
        if !force && fresh {
            return Ok(Token { value: header_value(&o.prefix, &t.token_type, &t.access_token), note: "cached token", save: vec![] });
        }
    }
    let mut note = "new token";
    let mut json = None;
    if let Some(rt) = cached.as_ref().and_then(|t| t.refresh_token.clone()) {
        let mut form = vec![("grant_type".to_string(), "refresh_token".to_string()), ("refresh_token".into(), rt)];
        if !o.scope.trim().is_empty() {
            form.push(("scope".into(), o.scope.clone()));
        }
        if let Ok(j) = token_request(o, form, net).await {
            json = Some(j);
            note = "token refreshed";
        }
    }
    let json = match json {
        Some(j) => j,
        None => grant(o, net).await?,
    };
    let access = json
        .get("access_token")
        .and_then(|v| v.as_str())
        .ok_or("Token response has no access_token")?
        .to_string();
    let token_type = json.get("token_type").and_then(|v| v.as_str()).unwrap_or("Bearer").to_string();
    let expires_at = json
        .get("expires_in")
        .and_then(|v| v.as_u64().or_else(|| v.as_str().and_then(|s| s.parse().ok())))
        .map(|s| Instant::now() + Duration::from_secs(s));
    let refresh_token = json
        .get("refresh_token")
        .and_then(|v| v.as_str())
        .map(str::to_string)
        .or_else(|| cached.and_then(|t| t.refresh_token));
    let save = o
        .save_fields
        .split(',')
        .map(str::trim)
        .filter(|f| !f.is_empty())
        .filter_map(|f| {
            json.get(f).map(|v| (f.to_string(), v.as_str().map(str::to_string).unwrap_or_else(|| v.to_string())))
        })
        .collect();
    TOKENS.lock().unwrap().insert(
        key,
        CachedToken { access_token: access.clone(), token_type: token_type.clone(), expires_at, refresh_token },
    );
    Ok(Token { value: header_value(&o.prefix, &token_type, &access), note, save })
}

/// Perform the configured grant and return the token endpoint's JSON.
async fn grant(o: &OAuth2Cfg, net: &Net) -> Result<serde_json::Value, String> {
    let mut form: Vec<(String, String)> = Vec::new();
    let mut push = |k: &str, v: &str| {
        if !v.trim().is_empty() {
            form.push((k.to_string(), v.to_string()));
        }
    };
    match o.grant.as_str() {
        "" | "client_credentials" => push("grant_type", "client_credentials"),
        "password" => {
            push("grant_type", "password");
            push("username", &o.username);
            push("password", &o.password);
        }
        "jwt_bearer" => {
            let assertion = sign_jwt(
                &o.assertion,
                &[
                    ("iss", o.client_id.clone().into()),
                    ("sub", o.client_id.clone().into()),
                    ("aud", o.token_url.clone().into()),
                    ("exp", (now_secs() + 300).into()),
                ],
            )?;
            push("grant_type", "urn:ietf:params:oauth:grant-type:jwt-bearer");
            push("assertion", &assertion);
        }
        "authorization_code" => {
            let (code, redirect, verifier) = authorize(o).await?;
            push("grant_type", "authorization_code");
            push("code", &code);
            push("redirect_uri", &redirect);
            if let Some(v) = verifier {
                push("code_verifier", &v);
            }
        }
        g => return Err(format!("Unsupported OAuth grant {g}")),
    }
    push("scope", &o.scope);
    push("audience", &o.audience);
    token_request(o, form, net).await
}

/// POST to the token endpoint with client authentication applied.
async fn token_request(o: &OAuth2Cfg, mut form: Vec<(String, String)>, net: &Net) -> Result<serde_json::Value, String> {
    if o.token_url.trim().is_empty() {
        return Err("OAuth: Token URL is empty".into());
    }
    for kv in o.extra.iter().filter(|kv| kv.enabled && !kv.key.is_empty()) {
        form.push((kv.key.clone(), kv.value.clone()));
    }
    let client = net.client(Duration::from_secs(30))?;
    let mut rb = client.post(o.token_url.trim()).header("Accept", "application/json");
    match o.client_auth.as_str() {
        "basic" => {
            let raw = format!("{}:{}", urlencoding::encode(&o.client_id), urlencoding::encode(&o.client_secret));
            rb = rb.header(
                "Authorization",
                format!("Basic {}", base64::engine::general_purpose::STANDARD.encode(raw)),
            );
        }
        "private_key_jwt" => {
            let assertion = sign_jwt(
                &o.assertion,
                &[
                    ("iss", o.client_id.clone().into()),
                    ("sub", o.client_id.clone().into()),
                    ("aud", o.token_url.clone().into()),
                    ("exp", (now_secs() + 300).into()),
                    ("jti", uuid::Uuid::new_v4().to_string().into()),
                ],
            )?;
            form.push(("client_id".into(), o.client_id.clone()));
            form.push(("client_assertion_type".into(), "urn:ietf:params:oauth:client-assertion-type:jwt-bearer".into()));
            form.push(("client_assertion".into(), assertion));
        }
        _ => {
            if !o.client_id.is_empty() {
                form.push(("client_id".into(), o.client_id.clone()));
            }
            if !o.client_secret.is_empty() {
                form.push(("client_secret".into(), o.client_secret.clone()));
            }
        }
    }
    let res = rb.form(&form).send().await.map_err(|e| format!("OAuth token request: {e}"))?;
    let status = res.status();
    let text = res.text().await.map_err(|e| format!("OAuth token response: {e}"))?;
    if !status.is_success() {
        let short: String = text.chars().take(400).collect();
        return Err(format!("OAuth token request failed ({status}): {short}"));
    }
    serde_json::from_str(&text).or_else(|_| {
        // Some old servers answer form-encoded (GitHub without Accept).
        let m: serde_json::Map<String, serde_json::Value> = url_decode_pairs(&text)
            .into_iter()
            .map(|(k, v)| (k, serde_json::Value::String(v)))
            .collect();
        if m.contains_key("access_token") {
            Ok(serde_json::Value::Object(m))
        } else {
            Err(format!("OAuth token response is not JSON: {}", text.chars().take(200).collect::<String>()))
        }
    })
}

fn url_decode_pairs(s: &str) -> Vec<(String, String)> {
    s.split('&')
        .filter_map(|p| {
            let (k, v) = p.split_once('=')?;
            let dec = |x: &str| urlencoding::decode(&x.replace('+', " ")).map(|c| c.into_owned()).unwrap_or_default();
            Some((dec(k), dec(v)))
        })
        .collect()
}

fn b64url(bytes: &[u8]) -> String {
    base64::engine::general_purpose::URL_SAFE_NO_PAD.encode(bytes)
}

/// Authorization-code step: open the browser at the auth URL and wait for the
/// redirect on a loopback listener. Returns (code, redirect_uri, pkce verifier).
async fn authorize(o: &OAuth2Cfg) -> Result<(String, String, Option<String>), String> {
    #[cfg(any(target_os = "ios", target_os = "android"))]
    {
        let _ = o;
        Err("The authorization-code flow needs the desktop app (it listens for the browser redirect).".into())
    }
    #[cfg(not(any(target_os = "ios", target_os = "android")))]
    {
        use tokio::io::{AsyncReadExt, AsyncWriteExt};
        if o.auth_url.trim().is_empty() {
            return Err("OAuth: Auth URL is empty".into());
        }
        // Honour a loopback redirect_uri's port/path; otherwise pick a free port.
        let (port, path) = match reqwest::Url::parse(o.redirect_uri.trim()) {
            Ok(u) if matches!(u.host_str(), Some("127.0.0.1" | "localhost")) => {
                (u.port().unwrap_or(80), u.path().to_string())
            }
            Ok(_) => return Err("Redirect URI must be http://127.0.0.1:<port>/… or http://localhost:<port>/… (leave empty for automatic)".into()),
            Err(_) => (0, "/callback".to_string()),
        };
        let listener = tokio::net::TcpListener::bind(("127.0.0.1", port))
            .await
            .map_err(|e| format!("Can't listen for the OAuth redirect on port {port}: {e}"))?;
        let port = listener.local_addr().map_err(|e| e.to_string())?.port();
        let redirect = if o.redirect_uri.trim().is_empty() {
            format!("http://127.0.0.1:{port}{path}")
        } else {
            o.redirect_uri.trim().to_string()
        };
        let state = b64url(uuid::Uuid::new_v4().as_bytes());
        let verifier = o.pkce.then(|| {
            let mut b = [0u8; 48];
            let _ = getrandom::fill(&mut b);
            b64url(&b)
        });
        let mut url = reqwest::Url::parse(o.auth_url.trim()).map_err(|e| format!("Auth URL: {e}"))?;
        {
            let mut q = url.query_pairs_mut();
            q.append_pair("response_type", "code");
            q.append_pair("client_id", &o.client_id);
            q.append_pair("redirect_uri", &redirect);
            q.append_pair("state", &state);
            if !o.scope.trim().is_empty() {
                q.append_pair("scope", &o.scope);
            }
            if !o.audience.trim().is_empty() {
                q.append_pair("audience", &o.audience);
            }
            if let Some(v) = &verifier {
                q.append_pair("code_challenge", &b64url(&Sha256::digest(v.as_bytes())));
                q.append_pair("code_challenge_method", "S256");
            }
        }
        tauri_plugin_opener::open_url(url.as_str(), None::<&str>).map_err(|e| format!("Open browser: {e}"))?;

        let wait = async {
            loop {
                let (mut sock, _) = listener.accept().await.map_err(|e| e.to_string())?;
                let mut buf = vec![0u8; 8192];
                let n = sock.read(&mut buf).await.unwrap_or(0);
                let req = String::from_utf8_lossy(&buf[..n]).to_string();
                let target = req.split_whitespace().nth(1).unwrap_or("").to_string();
                let (p, query) = target.split_once('?').unwrap_or((target.as_str(), ""));
                if p != path && !(path.is_empty() && p == "/") {
                    let _ = sock.write_all(b"HTTP/1.1 404 Not Found\r\nContent-Length: 0\r\n\r\n").await;
                    continue;
                }
                let params: HashMap<String, String> = url_decode_pairs(query).into_iter().collect();
                let (ok, msg) = if let Some(err) = params.get("error") {
                    (Err(format!("Authorization denied: {err} {}", params.get("error_description").cloned().unwrap_or_default())), "Authorization failed. You can close this window.")
                } else if params.get("state") != Some(&state) {
                    (Err("OAuth state mismatch — ignoring the redirect".to_string()), "State mismatch. You can close this window.")
                } else if let Some(code) = params.get("code") {
                    (Ok(code.clone()), "Signed in — you can close this window and return to BalauDeck.")
                } else {
                    (Err("Redirect had no code".to_string()), "No code received. You can close this window.")
                };
                let body = format!("<!doctype html><meta charset=utf-8><title>BalauDeck</title><body style=\"font:16px system-ui;padding:40px\">{msg}</body>");
                let _ = sock
                    .write_all(format!("HTTP/1.1 200 OK\r\nContent-Type: text/html; charset=utf-8\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}", body.len()).as_bytes())
                    .await;
                return ok;
            }
        };
        let code = tokio::time::timeout(Duration::from_secs(300), wait)
            .await
            .map_err(|_| "Timed out waiting for the browser sign-in (5 min)".to_string())??;
        Ok((code, redirect, verifier))
    }
}

/// How auth lands on the request: headers to set and query params to add.
#[derive(Default)]
pub struct Applied {
    pub headers: Vec<(String, String)>,
    pub query: Vec<(String, String)>,
    pub note: Option<String>,
    pub save: Vec<(String, String)>,
    /// Applied from the OAuth cache — a 401 should refresh and retry.
    pub oauth_cached: bool,
}

pub async fn apply(auth: &Auth, env_id: &str, force: bool, net: &Net) -> Result<Applied, String> {
    let mut a = Applied::default();
    match auth {
        Auth::None => {}
        Auth::Basic { username, password } => {
            let raw = format!("{username}:{password}");
            a.headers.push((
                "Authorization".into(),
                format!("Basic {}", base64::engine::general_purpose::STANDARD.encode(raw)),
            ));
        }
        Auth::Bearer { token, prefix } => {
            if !token.trim().is_empty() {
                a.headers.push(("Authorization".into(), header_value(prefix, "Bearer", token.trim())));
            }
        }
        Auth::ApiKey { key, value, location } => {
            if !key.trim().is_empty() {
                if location == "query" {
                    a.query.push((key.trim().into(), value.clone()));
                } else {
                    a.headers.push((key.trim().into(), value.clone()));
                }
            }
        }
        Auth::Jwt { jwt, location, param } => {
            let t = sign_jwt(jwt, &[])?;
            if location == "query" {
                a.query.push((if param.trim().is_empty() { "token".into() } else { param.trim().into() }, t));
            } else {
                a.headers.push(("Authorization".into(), header_value(param, "Bearer", &t)));
            }
            a.note = Some("JWT signed".into());
        }
        Auth::Oauth2(o) => {
            let t = oauth_token(o, env_id, force, net).await?;
            a.headers.push(("Authorization".into(), t.value));
            a.oauth_cached = t.note == "cached token";
            a.note = Some(format!("OAuth: {}", t.note));
            a.save = t.save;
        }
    }
    Ok(a)
}

#[cfg(test)]
mod tests {
    use super::*;

    /// Asymmetric JWTs sign and verify with the crypto backend. Keys come from
    /// openssl (not checked in):
    /// BD_JWT_KEYS=<dir with rsa/ec256/ec384/ed.key + .pub.pem> cargo test --lib jwt_asymmetric -- --ignored
    #[test]
    #[ignore]
    fn jwt_asymmetric_live() {
        use jsonwebtoken::{Algorithm, DecodingKey, Validation};
        let dir = std::env::var("BD_JWT_KEYS").expect("BD_JWT_KEYS");
        let rd = |f: &str| std::fs::read_to_string(format!("{dir}/{f}")).unwrap();
        for (alg, key, a) in [
            ("RS256", "rsa", Algorithm::RS256),
            ("RS512", "rsa", Algorithm::RS512),
            ("PS256", "rsa", Algorithm::PS256),
            ("ES256", "ec256", Algorithm::ES256),
            ("ES384", "ec384", Algorithm::ES384),
            ("EdDSA", "ed", Algorithm::EdDSA),
        ] {
            let cfg = JwtCfg { alg: alg.into(), secret: rd(&format!("{key}.key")), payload: r#"{"sub":"u1"}"#.into(), ..Default::default() };
            let t = sign_jwt(&cfg, &[]).unwrap_or_else(|e| panic!("{alg} sign: {e}"));
            let pubk = rd(&format!("{key}.pub.pem"));
            let dk = match a {
                Algorithm::RS256 | Algorithm::RS512 | Algorithm::PS256 => DecodingKey::from_rsa_pem(pubk.as_bytes()),
                Algorithm::ES256 | Algorithm::ES384 => DecodingKey::from_ec_pem(pubk.as_bytes()),
                _ => DecodingKey::from_ed_pem(pubk.as_bytes()),
            }
            .unwrap();
            let mut v = Validation::new(a);
            v.required_spec_claims.clear();
            v.validate_exp = false;
            let d = jsonwebtoken::decode::<serde_json::Value>(&t, &dk, &v).unwrap_or_else(|e| panic!("{alg} verify: {e}"));
            assert_eq!(d.claims["sub"], "u1");
            println!("OK   {alg}");
        }
    }

    /// S256 code challenge; expected value from
    /// `printf <verifier> | openssl dgst -sha256 -binary | base64url`.
    #[test]
    fn pkce_s256_matches_openssl() {
        let c = b64url(&Sha256::digest(b"dBjftJeZ4CVP-mBkG3uRfQ8hFBAFdQ6P93ff9FUXPJk"));
        assert_eq!(c, "eC9xPJ1YCBrfCml8h4M3odoi5FPbjr1ug6KhXxLoj7w");
    }

    #[test]
    fn hs256_sign_and_claims() {
        let cfg = JwtCfg {
            alg: "HS256".into(),
            secret: "s3cret".into(),
            payload: r#"{"sub":"u1"}"#.into(),
            iat: true,
            exp_secs: 60,
            jti: true,
            ..Default::default()
        };
        let t = sign_jwt(&cfg, &[("aud", "x".into()), ("sub", "ignored".into())]).unwrap();
        let mut v = jsonwebtoken::Validation::new(jsonwebtoken::Algorithm::HS256);
        v.set_audience(&["x"]);
        let d = jsonwebtoken::decode::<serde_json::Value>(&t, &jsonwebtoken::DecodingKey::from_secret(b"s3cret").unwrap(), &v).unwrap();
        assert_eq!(d.claims["sub"], "u1", "payload wins over defaults");
        assert!(d.claims["jti"].is_string());
        assert!(d.claims["exp"].as_u64().unwrap() > d.claims["iat"].as_u64().unwrap());
    }

    #[test]
    fn bad_inputs_are_clear_errors() {
        let e = sign_jwt(&JwtCfg { alg: "RS256".into(), secret: "nope".into(), ..Default::default() }, &[]).unwrap_err();
        assert!(e.contains("PEM"), "{e}");
        let e = sign_jwt(&JwtCfg { alg: "XX1".into(), secret: "a".into(), ..Default::default() }, &[]).unwrap_err();
        assert!(e.contains("Unsupported"), "{e}");
    }

    /// Tiny token endpoint: counts calls, echoes the form back in the token,
    /// never sends expires_in (like Salesforce).
    async fn token_server() -> (String, std::sync::Arc<std::sync::atomic::AtomicUsize>) {
        use std::sync::atomic::{AtomicUsize, Ordering};
        use tokio::io::{AsyncReadExt, AsyncWriteExt};
        let hits = std::sync::Arc::new(AtomicUsize::new(0));
        let l = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let url = format!("http://{}/token", l.local_addr().unwrap());
        let h = hits.clone();
        tokio::spawn(async move {
            loop {
                let (mut s, _) = l.accept().await.unwrap();
                let n = h.fetch_add(1, Ordering::SeqCst) + 1;
                let mut buf = vec![0u8; 8192];
                let len = s.read(&mut buf).await.unwrap();
                let req = String::from_utf8_lossy(&buf[..len]).to_string();
                let ok = req.contains("client_secret=sec") && req.contains("grant_type=client_credentials");
                let body = if ok {
                    format!(r#"{{"access_token":"tok{n}","token_type":"bearer","instance_url":"https://x.test"}}"#)
                } else {
                    r#"{"error":"invalid_client"}"#.to_string()
                };
                let status = if ok { "200 OK" } else { "400 Bad Request" };
                let _ = s
                    .write_all(format!("HTTP/1.1 {status}\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}", body.len()).as_bytes())
                    .await;
            }
        });
        (url, hits)
    }

    #[tokio::test]
    async fn oauth_cache_and_renew() {
        let (url, hits) = token_server().await;
        let cfg = OAuth2Cfg {
            grant: "client_credentials".into(),
            token_url: url,
            client_id: "cid".into(),
            client_secret: "sec".into(),
            client_auth: "body".into(),
            save_fields: "instance_url, missing".into(),
            ..Default::default()
        };
        let a = apply(&Auth::Oauth2(cfg.clone()), "env-t", false, &Net::default()).await.unwrap();
        assert_eq!(a.headers[0].1, "Bearer tok1");
        assert!(!a.oauth_cached);
        assert_eq!(a.save, vec![("instance_url".to_string(), "https://x.test".to_string())]);
        // No expires_in → reused until forced (what a 401 does).
        let b = apply(&Auth::Oauth2(cfg.clone()), "env-t", false, &Net::default()).await.unwrap();
        assert_eq!(b.headers[0].1, "Bearer tok1");
        assert!(b.oauth_cached);
        let c = apply(&Auth::Oauth2(cfg.clone()), "env-t", true, &Net::default()).await.unwrap();
        assert_eq!(c.headers[0].1, "Bearer tok2");
        assert_eq!(hits.load(std::sync::atomic::Ordering::SeqCst), 2);
        // Wrong secret: clear error with the server's reply.
        let bad = OAuth2Cfg { client_secret: "nope".into(), ..cfg };
        let e = apply(&Auth::Oauth2(bad), "env-t", false, &Net::default()).await.err().unwrap();
        assert!(e.contains("400") && e.contains("invalid_client"), "{e}");
    }

    #[test]
    fn header_prefix() {
        assert_eq!(header_value("", "bearer", "t"), "Bearer t");
        assert_eq!(header_value("", "MAC", "t"), "MAC t");
        assert_eq!(header_value("Token", "Bearer", "t"), "Token t");
        assert_eq!(header_value("-", "Bearer", "t"), "t");
    }
}

#[cfg(test)]
mod tls_tests {
    use super::TlsCfg;

    #[test]
    fn tls_cfg_errors_are_clear() {
        let cb = || crate::netclient::builder();
        assert!(TlsCfg::default().apply(cb()).is_ok());
        let e = TlsCfg { ca_pem: "not a pem".into(), ..Default::default() }.apply(cb()).err().unwrap();
        assert!(e.starts_with("CA certificate"), "{e}");
        let e = TlsCfg {
            cert_pem: "-----BEGIN CERTIFICATE-----\nAAAA\n-----END CERTIFICATE-----".into(),
            ..Default::default()
        }
        .apply(cb())
        .err()
        .unwrap();
        assert!(e.contains("private key is missing"), "{e}");
    }
}
