//! HTTP API WebSocket mode: connect (direct, through the collection's proxy,
//! or through an SSH connection's SOCKS tunnel), then exchange messages. Events
//! go to the pane on a Channel; `ws_send` / `ws_close` drive the socket.

use std::collections::HashMap;
use std::sync::{Arc, Mutex};

use base64::Engine as _;
use futures_util::{SinkExt, StreamExt};
use once_cell::sync::Lazy;
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::TcpStream;
use tokio::sync::mpsc;
use tokio_tungstenite::tungstenite::client::IntoClientRequest;
use tokio_tungstenite::tungstenite::http::{HeaderName, HeaderValue};
use tokio_tungstenite::tungstenite::Message;

use crate::http::{HttpBody, HttpRequest, StreamEvent};

enum Cmd {
    Text(String),
    Close,
}

static SOCKETS: Lazy<Mutex<HashMap<String, mpsc::UnboundedSender<Cmd>>>> = Lazy::new(|| Mutex::new(HashMap::new()));

/// What the pane sends for a WebSocket: the draft's URL/params/headers/auth.
#[derive(serde::Deserialize)]
pub struct WsOpen {
    pub url: String,
    #[serde(default)]
    pub params: Vec<crate::http::KeyValue>,
    #[serde(default)]
    pub headers: Vec<crate::http::KeyValue>,
    #[serde(default)]
    pub insecure: bool,
    #[serde(default)]
    pub auth: Option<crate::http_auth::Auth>,
    #[serde(default)]
    pub proxy_url: Option<String>,
    #[serde(default)]
    pub tls: Option<crate::http_auth::TlsCfg>,
}

/// Open a WebSocket. Resolves when the handshake is done (or failed); then
/// messages and the close arrive on `on_event`.
#[tauri::command]
pub async fn ws_connect(
    app: tauri::AppHandle,
    id: String,
    open: WsOpen,
    env_id: Option<String>,
    via_ssh: Option<String>,
    on_event: tauri::ipc::Channel<StreamEvent>,
) -> Result<(), String> {
    let env = env_id.unwrap_or_default();
    let via = via_ssh.filter(|s| !s.trim().is_empty());

    // Variables, keychain refs and auth: as for a request.
    let (env_name, mut vars) =
        if env.is_empty() { (String::new(), HashMap::new()) } else { crate::profiles::api_env_values(&app, &env)? };
    let mut missing = Vec::new();
    let proxy_url = open
        .proxy_url
        .as_deref()
        .map(|p| crate::http::subst(p.trim(), &vars, &mut missing))
        .filter(|p| !p.is_empty());
    let tls = open.tls.clone().map(|mut t| {
        t.key_pem = crate::http::subst(&t.key_pem, &vars, &mut missing);
        t
    });
    let mut auth = open.auth.clone().unwrap_or_default();
    crate::http_auth::map_strings(&mut auth, &mut |t| crate::http::subst(t, &vars, &mut missing));
    if !missing.is_empty() {
        return Err(crate::http::missing_err(&missing, &env_name, ""));
    }
    let ssh = match &via {
        Some(profile) => Some(crate::http::ssh_proxy(&app, profile, false).await?),
        None => None,
    };
    let net = crate::http_auth::Net {
        insecure: open.insecure,
        proxy: ssh.as_ref().map(|(_, port)| crate::http::socks_url(*port)).or(proxy_url.clone()),
        tls: tls.clone(),
    };
    let applied = crate::http_auth::apply(&auth, &env, false, &net).await?;
    for (k, v) in &applied.save {
        if !env.is_empty() {
            let _ = crate::profiles::api_env_set_var(app.clone(), env.clone(), k.clone(), v.clone());
        }
        vars.insert(k.clone(), v.clone());
    }
    let req = HttpRequest {
        method: "GET".into(),
        url: open.url.clone(),
        params: open.params.clone(),
        headers: open.headers.clone(),
        body: HttpBody::None,
        timeout_secs: 0,
        follow_redirects: false,
        insecure: open.insecure,
        auth: None,
        proxy: None,
        proxy_url: None,
        tls: None,
    };
    let (req, missing) = crate::http::resolve(req, &vars);
    if !missing.is_empty() {
        return Err(crate::http::missing_err(&missing, &env_name, ""));
    }
    let req = crate::http::with_auth(req, &applied);

    // URL: ws/wss (http/https accepted and mapped).
    let mut url = crate::http::build_url(&req.url, &req.params)?;
    let secure = match url.scheme() {
        "wss" | "https" => true,
        "ws" | "http" => false,
        s => return Err(format!("A WebSocket URL starts with ws:// or wss:// (got {s}://)")),
    };
    let _ = url.set_scheme(if secure { "wss" } else { "ws" });
    let host = url.host_str().ok_or("URL has no host")?.trim_matches(['[', ']']).to_string();
    let port = url.port().unwrap_or(if secure { 443 } else { 80 });

    // Transport: SSH SOCKS tunnel > collection proxy > direct.
    let tcp = if let Some((name, sport)) = &ssh {
        socks5(&format!("127.0.0.1:{sport}"), None, &host, port)
            .await
            .map_err(|e| format!("{e}\n(through SSH “{name}” — the address is resolved on that server)"))?
    } else if let Some(p) = &proxy_url {
        via_proxy(p, &host, port).await?
    } else {
        TcpStream::connect((host.as_str(), port)).await.map_err(|e| format!("connect {host}:{port}: {e}"))?
    };
    let _ = tcp.set_nodelay(true);

    let mut request = url.as_str().into_client_request().map_err(|e| format!("WebSocket request: {e}"))?;
    for h in req.headers.iter().filter(|h| h.enabled && !h.key.trim().is_empty()) {
        let name = h.key.trim();
        if matches!(
            name.to_ascii_lowercase().as_str(),
            "host" | "connection" | "upgrade" | "sec-websocket-key" | "sec-websocket-version" | "content-length"
        ) {
            continue;
        }
        let n = HeaderName::from_bytes(name.as_bytes()).map_err(|e| format!("header {name}: {e}"))?;
        let v = HeaderValue::from_str(&h.value).map_err(|e| format!("header {name}: {e}"))?;
        request.headers_mut().append(n, v);
    }
    let connector = if secure {
        let t = tls.unwrap_or_default();
        let opt = |s: &str| Some(s.to_string()).filter(|x| !x.trim().is_empty());
        let (ca, cert, key) = (opt(&t.ca_pem), opt(&t.cert_pem), opt(&t.key_pem));
        let cfg = crate::engines::pg::tls::ws_client_config(open.insecure, ca.as_deref(), cert.as_deref(), key.as_deref())?;
        Some(tokio_tungstenite::Connector::Rustls(Arc::new(cfg)))
    } else {
        Some(tokio_tungstenite::Connector::Plain)
    };
    let (ws, resp) = tokio_tungstenite::client_async_tls_with_config(request, tcp, None, connector)
        .await
        .map_err(|e| match e {
            tokio_tungstenite::tungstenite::Error::Http(r) => {
                let body = r.body().as_ref().map(|b| String::from_utf8_lossy(b).into_owned()).unwrap_or_default();
                format!("Handshake refused: HTTP {} {}", r.status(), body.chars().take(500).collect::<String>())
            }
            other => format!("WebSocket: {other}"),
        })?;
    let headers = resp
        .headers()
        .iter()
        .map(|(k, v)| (k.as_str().to_string(), String::from_utf8_lossy(v.as_bytes()).into_owned()))
        .collect();
    let _ = on_event.send(StreamEvent::Open { status: resp.status().as_u16(), headers });

    let (tx, mut rx) = mpsc::unbounded_channel::<Cmd>();
    if let Some(old) = SOCKETS.lock().unwrap().insert(id.clone(), tx) {
        let _ = old.send(Cmd::Close);
    }
    tokio::spawn(async move {
        let (mut sink, mut stream) = ws.split();
        let mut closed = None;
        loop {
            tokio::select! {
                m = stream.next() => match m {
                    Some(Ok(Message::Text(t))) => {
                        let t = t.to_string();
                        let size = t.len();
                        let _ = on_event.send(StreamEvent::Message { text: Some(t), data: None, size, outgoing: false });
                    }
                    Some(Ok(Message::Binary(b))) => {
                        let size = b.len();
                        let data = base64::engine::general_purpose::STANDARD.encode(&b);
                        let _ = on_event.send(StreamEvent::Message { text: None, data: Some(data), size, outgoing: false });
                    }
                    Some(Ok(Message::Close(f))) => {
                        closed = Some(f.map(|f| (u16::from(f.code), f.reason.to_string())).unwrap_or((1005, String::new())));
                        break;
                    }
                    Some(Ok(_)) => {} // ping/pong handled by tungstenite
                    Some(Err(e)) => {
                        let _ = on_event.send(StreamEvent::Error { message: e.to_string() });
                        break;
                    }
                    None => break,
                },
                c = rx.recv() => match c {
                    Some(Cmd::Text(t)) => {
                        let size = t.len();
                        if let Err(e) = sink.send(Message::Text(t.clone().into())).await {
                            let _ = on_event.send(StreamEvent::Error { message: e.to_string() });
                            break;
                        }
                        let _ = on_event.send(StreamEvent::Message { text: Some(t), data: None, size, outgoing: true });
                    }
                    Some(Cmd::Close) | None => {
                        let _ = sink.send(Message::Close(None)).await;
                        // Wait briefly for the server's close frame.
                        let _ = tokio::time::timeout(std::time::Duration::from_secs(2), async {
                            while let Some(Ok(m)) = stream.next().await {
                                if let Message::Close(f) = m {
                                    closed = Some(f.map(|f| (u16::from(f.code), f.reason.to_string())).unwrap_or((1000, String::new())));
                                    break;
                                }
                            }
                        })
                        .await;
                        break;
                    }
                },
            }
        }
        SOCKETS.lock().unwrap().remove(&id);
        let (code, reason) = closed.map(|(c, r)| (Some(c), r)).unwrap_or((None, String::new()));
        let _ = on_event.send(StreamEvent::Closed { code, reason });
    });
    Ok(())
}

#[tauri::command]
pub fn ws_send(id: String, text: String) -> Result<(), String> {
    let map = SOCKETS.lock().unwrap();
    let tx = map.get(&id).ok_or("Not connected")?;
    tx.send(Cmd::Text(text)).map_err(|_| "Not connected".to_string())
}

#[tauri::command]
pub fn ws_close(id: String) {
    if let Some(tx) = SOCKETS.lock().unwrap().get(&id) {
        let _ = tx.send(Cmd::Close);
    }
}

/// Reach `host:port` through the collection's proxy: SOCKS5 or HTTP CONNECT.
async fn via_proxy(proxy: &str, host: &str, port: u16) -> Result<TcpStream, String> {
    let u = reqwest::Url::parse(proxy).map_err(|e| format!("proxy URL: {e}"))?;
    let ph = u.host_str().ok_or("proxy URL has no host")?.to_string();
    let creds = (!u.username().is_empty()).then(|| {
        let user = percent_decode(u.username());
        let pass = percent_decode(u.password().unwrap_or(""));
        (user, pass)
    });
    match u.scheme() {
        "socks5" | "socks5h" => {
            let pp = u.port().unwrap_or(1080);
            socks5(&format!("{ph}:{pp}"), creds.as_ref(), host, port).await
        }
        "http" => {
            let pp = u.port().unwrap_or(80);
            let mut s = TcpStream::connect((ph.as_str(), pp)).await.map_err(|e| format!("proxy {ph}:{pp}: {e}"))?;
            let mut req = format!("CONNECT {host}:{port} HTTP/1.1\r\nHost: {host}:{port}\r\n");
            if let Some((user, pass)) = &creds {
                let b = base64::engine::general_purpose::STANDARD.encode(format!("{user}:{pass}"));
                req.push_str(&format!("Proxy-Authorization: Basic {b}\r\n"));
            }
            req.push_str("\r\n");
            s.write_all(req.as_bytes()).await.map_err(|e| format!("proxy: {e}"))?;
            // Read the reply head (up to the blank line).
            let mut head = Vec::new();
            let mut byte = [0u8; 1];
            while !head.ends_with(b"\r\n\r\n") {
                if head.len() > 8192 || s.read(&mut byte).await.map_err(|e| format!("proxy: {e}"))? == 0 {
                    return Err("proxy closed the connection".into());
                }
                head.push(byte[0]);
            }
            let line = String::from_utf8_lossy(&head);
            let first = line.lines().next().unwrap_or("");
            if !first.split_whitespace().nth(1).is_some_and(|c| c.starts_with('2')) {
                return Err(format!("proxy refused CONNECT: {first}"));
            }
            Ok(s)
        }
        other => Err(format!("WebSocket through a {other}:// proxy isn't supported (use http:// or socks5://)")),
    }
}

fn percent_decode(s: &str) -> String {
    let b = s.as_bytes();
    let mut out = Vec::with_capacity(b.len());
    let mut i = 0;
    while i < b.len() {
        if b[i] == b'%' && i + 2 < b.len() {
            if let Some(v) = std::str::from_utf8(&b[i + 1..i + 3]).ok().and_then(|h| u8::from_str_radix(h, 16).ok()) {
                out.push(v);
                i += 3;
                continue;
            }
        }
        out.push(b[i]);
        i += 1;
    }
    String::from_utf8_lossy(&out).into_owned()
}

/// Minimal SOCKS5 CONNECT (no auth, or username/password), host name sent
/// unresolved so the far side resolves it.
async fn socks5(proxy: &str, creds: Option<&(String, String)>, host: &str, port: u16) -> Result<TcpStream, String> {
    let err = |e: std::io::Error| format!("SOCKS proxy {proxy}: {e}");
    let mut s = TcpStream::connect(proxy).await.map_err(err)?;
    let methods: &[u8] = if creds.is_some() { &[5, 2, 0, 2] } else { &[5, 1, 0] };
    s.write_all(methods).await.map_err(err)?;
    let mut r = [0u8; 2];
    s.read_exact(&mut r).await.map_err(err)?;
    match (r[0], r[1]) {
        (5, 0) => {}
        (5, 2) => {
            let (u, p) = creds.ok_or("SOCKS proxy wants a username/password")?;
            let mut a = vec![1, u.len() as u8];
            a.extend_from_slice(u.as_bytes());
            a.push(p.len() as u8);
            a.extend_from_slice(p.as_bytes());
            s.write_all(&a).await.map_err(err)?;
            s.read_exact(&mut r).await.map_err(err)?;
            if r[1] != 0 {
                return Err("SOCKS proxy rejected the username/password".into());
            }
        }
        _ => return Err("SOCKS proxy: no acceptable auth method".into()),
    }
    if host.len() > 255 {
        return Err("host name too long".into());
    }
    let mut req = vec![5, 1, 0, 3, host.len() as u8];
    req.extend_from_slice(host.as_bytes());
    req.extend_from_slice(&port.to_be_bytes());
    s.write_all(&req).await.map_err(err)?;
    let mut head = [0u8; 4];
    s.read_exact(&mut head).await.map_err(err)?;
    if head[1] != 0 {
        let why = match head[1] {
            2 => "not allowed",
            3 => "network unreachable",
            4 => "host unreachable",
            5 => "connection refused",
            6 => "TTL expired",
            _ => "failed",
        };
        return Err(format!("{host}:{port}: {why} (via SOCKS)"));
    }
    let skip = match head[3] {
        1 => 4 + 2,
        4 => 16 + 2,
        3 => {
            let mut l = [0u8; 1];
            s.read_exact(&mut l).await.map_err(err)?;
            l[0] as usize + 2
        }
        _ => return Err("SOCKS proxy: bad reply".into()),
    };
    let mut rest = vec![0u8; skip];
    s.read_exact(&mut rest).await.map_err(err)?;
    Ok(s)
}

#[cfg(test)]
mod tests {
    use super::*;

    /// Echo server; connect, send, get the echo back, close.
    #[tokio::test]
    async fn ws_round_trip_direct_and_socks() {
        let l = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = l.local_addr().unwrap();
        tokio::spawn(async move {
            loop {
                let (s, _) = l.accept().await.unwrap();
                tokio::spawn(async move {
                    let mut ws = tokio_tungstenite::accept_async(s).await.unwrap();
                    while let Some(Ok(m)) = ws.next().await {
                        if m.is_text() {
                            ws.send(m).await.unwrap();
                        } else if m.is_close() {
                            break;
                        }
                    }
                });
            }
        });
        // Direct.
        let tcp = TcpStream::connect(addr).await.unwrap();
        let (mut ws, _) = tokio_tungstenite::client_async(format!("ws://{addr}/"), tcp).await.unwrap();
        ws.send(Message::Text("hi".into())).await.unwrap();
        assert_eq!(ws.next().await.unwrap().unwrap().into_text().unwrap().as_str(), "hi");

        // Through a tiny SOCKS5 server that maps any name to the echo server.
        let sp = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let spaddr = sp.local_addr().unwrap();
        tokio::spawn(async move {
            let (mut c, _) = sp.accept().await.unwrap();
            let mut b = [0u8; 3];
            c.read_exact(&mut b).await.unwrap();
            c.write_all(&[5, 0]).await.unwrap();
            let mut h = [0u8; 5];
            c.read_exact(&mut h).await.unwrap();
            let mut name = vec![0u8; h[4] as usize + 2];
            c.read_exact(&mut name).await.unwrap();
            assert_eq!(&name[..h[4] as usize], b"echo.internal");
            c.write_all(&[5, 0, 0, 1, 0, 0, 0, 0, 0, 0]).await.unwrap();
            let mut up = TcpStream::connect(addr).await.unwrap();
            tokio::io::copy_bidirectional(&mut c, &mut up).await.ok();
        });
        let tcp = socks5(&spaddr.to_string(), None, "echo.internal", 80).await.unwrap();
        let (mut ws, _) = tokio_tungstenite::client_async("ws://echo.internal/", tcp).await.unwrap();
        ws.send(Message::Text("via socks".into())).await.unwrap();
        assert_eq!(ws.next().await.unwrap().unwrap().into_text().unwrap().as_str(), "via socks");
    }

    #[test]
    fn percent_decoding() {
        assert_eq!(percent_decode("a%40b"), "a@b");
        assert_eq!(percent_decode("plain"), "plain");
        assert_eq!(percent_decode("bad%zz"), "bad%zz");
    }
}
