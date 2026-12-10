//! Built-in AI assistant — a stateless streaming proxy to the configured LLM
//! provider (Anthropic Messages API, or an OpenAI-compatible Chat Completions
//! API). The agentic tool-use loop, approval gating, and tool execution all
//! live in the frontend (`src/ai/`); this module only:
//!   * keeps each provider's API key in the OS keychain (never in the webview),
//!   * translates a provider-neutral request into the provider's wire format,
//!   * streams text deltas to the UI over a `Channel`, and
//!   * returns the finished assistant turn (text + tool_use blocks) as the
//!     authoritative result the frontend appends to its history.
//!
//! v1 deliberately omits extended/adaptive thinking, so an assistant turn is
//! just text + tool_use blocks — no thinking-block replay requirement to model.

use futures_util::StreamExt;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::collections::{BTreeMap, HashSet};
use tauri::ipc::Channel;

// ---- Provider-neutral wire types (mirror src/types.ts) ----------------------

#[derive(Deserialize, Serialize, Clone)]
#[serde(rename_all = "camelCase")]
pub struct AiTool {
    pub name: String,
    pub description: String,
    /// A JSON Schema object describing the tool input.
    pub input_schema: Value,
}

#[derive(Deserialize, Serialize, Clone)]
#[serde(tag = "type", rename_all = "snake_case")]
pub enum AiBlock {
    Text {
        text: String,
    },
    ToolUse {
        id: String,
        name: String,
        input: Value,
    },
    #[serde(rename_all = "camelCase")]
    ToolResult {
        tool_use_id: String,
        content: String,
        #[serde(default)]
        is_error: bool,
    },
    /// A picture the user attached (base64, no data: prefix).
    #[serde(rename_all = "camelCase")]
    Image { media_type: String, data: String },
    /// A PDF the user attached (base64). Providers that can't read PDFs get a note.
    #[serde(rename_all = "camelCase")]
    Document {
        media_type: String,
        data: String,
        #[serde(default)]
        name: String,
    },
}

#[derive(Deserialize, Serialize, Clone)]
#[serde(rename_all = "camelCase")]
pub struct AiMessage {
    /// "user" or "assistant". Tool results ride in a "user" message as
    /// `ToolResult` blocks (Anthropic shape); the OpenAI adapter re-splits them
    /// into `role:"tool"` messages.
    pub role: String,
    pub content: Vec<AiBlock>,
}

#[derive(Serialize, Clone, Default)]
#[serde(rename_all = "camelCase")]
pub struct AiUsage {
    /// Uncached input tokens (Anthropic excludes the cached part from this).
    pub input_tokens: u64,
    pub output_tokens: u64,
    /// Prompt-cache tokens written this call (billed ~1.25x input).
    pub cache_write_tokens: u64,
    /// Prompt-cache tokens read this call (billed ~0.1x input).
    pub cache_read_tokens: u64,
}

/// The finished assistant turn — the authoritative result the frontend appends
/// to history and drives the tool loop from.
#[derive(Serialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct AiTurn {
    pub content: Vec<AiBlock>,
    pub stop_reason: String,
    pub usage: AiUsage,
    /// The model that actually answered (resolves "auto"); empty if unknown.
    pub model: String,
}

/// Streamed to the UI during a turn (live typing + a "calling tool" hint). The
/// authoritative content is the returned `AiTurn`; these are display-only.
#[derive(Serialize, Clone)]
#[serde(tag = "kind", rename_all = "snake_case")]
pub enum AiEvent {
    TextDelta { text: String },
    ToolUseStart { id: String, name: String },
    /// The provider accepted the request (HTTP 2xx headers arrived) and the
    /// response stream is open — the UI moves from "Sending…" to "Thinking…".
    Connected,
    /// Stream bytes arrived that produced no visible event (keep-alive pings,
    /// usage/metadata frames). Throttled; lets the UI tell "slow" from "stalled".
    Ping,
}

// ---- Cancellation ------------------------------------------------------------

/// In-flight `ai_complete` calls that the UI can abort by request id.
static INFLIGHT: once_cell::sync::Lazy<
    std::sync::Mutex<std::collections::HashMap<String, tokio_util::sync::CancellationToken>>,
> = once_cell::sync::Lazy::new(Default::default);

/// Error string returned when a request is cancelled from the UI.
pub const CANCELLED: &str = "Cancelled";

/// Registers a request id for the lifetime of the call; unregisters on drop.
struct Inflight(Option<String>);

impl Inflight {
    fn register(id: Option<String>) -> (Self, tokio_util::sync::CancellationToken) {
        let token = tokio_util::sync::CancellationToken::new();
        let id = id.filter(|s| !s.is_empty());
        if let Some(id) = &id {
            INFLIGHT.lock().unwrap().insert(id.clone(), token.clone());
        }
        (Inflight(id), token)
    }
}

impl Drop for Inflight {
    fn drop(&mut self) {
        if let Some(id) = &self.0 {
            INFLIGHT.lock().unwrap().remove(id);
        }
    }
}

/// Abort an in-flight `ai_complete` (drops the HTTP stream). Returns whether a
/// matching request was found — it may already have finished.
#[tauri::command]
pub fn ai_cancel(request_id: String) -> bool {
    match INFLIGHT.lock().unwrap().remove(&request_id) {
        Some(t) => {
            t.cancel();
            true
        }
        None => false,
    }
}

/// Sends `Ping` at most once a second.
struct PingThrottle(Option<std::time::Instant>);

impl PingThrottle {
    fn tick(&mut self, on_event: &Channel<AiEvent>) {
        let now = std::time::Instant::now();
        if self.0.map_or(true, |t| now.duration_since(t) >= std::time::Duration::from_secs(1)) {
            self.0 = Some(now);
            on_event.send(AiEvent::Ping).ok();
        }
    }
}

/// Adds a plain-language hint to common provider HTTP failures.
fn status_hint(status: reqwest::StatusCode) -> &'static str {
    match status.as_u16() {
        401 | 403 => " — check the API key in Settings → AI Assistant",
        404 => " — check the model name / base URL",
        429 => " — rate limited; wait a moment and try again",
        500..=599 => " — the provider is having trouble; try again shortly",
        _ => "",
    }
}

// ---- Keychain-backed key commands -------------------------------------------

/// Save (or, with `None`/empty, clear) a provider's API key in the OS keychain.
/// The user pastes their own key in Settings; it is never returned to the UI.
#[tauri::command]
pub fn ai_key_save(provider: String, key: Option<String>) -> Result<(), String> {
    crate::profiles::set_secret("ai", &provider, "api_key", key.as_deref())
}

/// Whether a non-empty API key is stored for the provider (UI "saved" hint).
#[tauri::command]
pub fn ai_key_exists(provider: String) -> bool {
    matches!(
        crate::profiles::get_secret("ai", &provider, "api_key"),
        Ok(Some(v)) if !v.is_empty()
    )
}

// ---- The streaming completion command ---------------------------------------

#[tauri::command]
#[allow(clippy::too_many_arguments)]
pub async fn ai_complete(
    provider: String,
    model: String,
    base_url: Option<String>,
    system: Option<String>,
    messages: Vec<AiMessage>,
    tools: Vec<AiTool>,
    max_tokens: Option<u32>,
    request_id: Option<String>,
    on_event: Channel<AiEvent>,
) -> Result<AiTurn, String> {
    let (_guard, token) = Inflight::register(request_id);
    tokio::select! {
        r = ai_complete_inner(provider, model, base_url, system, messages, tools, max_tokens, &on_event) => r,
        _ = token.cancelled() => Err(CANCELLED.to_string()),
    }
}

#[allow(clippy::too_many_arguments)]
async fn ai_complete_inner(
    provider: String,
    model: String,
    base_url: Option<String>,
    system: Option<String>,
    messages: Vec<AiMessage>,
    tools: Vec<AiTool>,
    max_tokens: Option<u32>,
    on_event: &Channel<AiEvent>,
) -> Result<AiTurn, String> {
    // The key is optional for OpenAI-compatible / Ollama (local servers often
    // need none); it's only required for Anthropic.
    let key = crate::profiles::get_secret("ai", &provider, "api_key")
        .ok()
        .flatten()
        .filter(|s| !s.is_empty());
    let max_tokens = max_tokens.unwrap_or(4096);
    match provider.as_str() {
        "anthropic" => {
            let key = key.ok_or_else(|| {
                "No API key saved for 'anthropic'. Add it in Settings → AI Assistant.".to_string()
            })?;
            let model = if model.trim().is_empty() || model == ANTHROPIC_AUTO {
                anthropic_latest(&key).await
            } else {
                model
            };
            anthropic_complete(&key, &model, system.as_deref(), &messages, &tools, max_tokens, on_event)
                .await
        }
        "openai" | "ollama" => {
            let default_base = if provider == "ollama" {
                "http://localhost:11434/v1"
            } else {
                "https://api.openai.com/v1"
            };
            let base = base_url
                .as_deref()
                .map(|b| b.trim())
                .filter(|b| !b.is_empty())
                .unwrap_or(default_base)
                .trim_end_matches('/')
                .to_string();
            openai_complete(key.as_deref(), &base, &model, system.as_deref(), &messages, &tools, max_tokens, on_event)
                .await
        }
        other => Err(format!("Unknown AI provider: {other}")),
    }
}

// ---- Claude model discovery ---------------------------------------------------

/// Model setting meaning "whatever Claude's newest model is" — resolved here on
/// every request, so a new Claude release shows up without a BalauDeck update.
pub const ANTHROPIC_AUTO: &str = "auto";
/// Used only if the model list can't be fetched (offline, key without access…).
const ANTHROPIC_FALLBACK: &str = "claude-opus-4-8";
const MODELS_TTL: std::time::Duration = std::time::Duration::from_secs(6 * 60 * 60);

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
pub struct AiModelInfo {
    pub id: String,
    pub display_name: String,
    pub created_at: String,
}

static MODELS_CACHE: once_cell::sync::Lazy<
    std::sync::Mutex<Option<(std::time::Instant, Vec<AiModelInfo>)>>,
> = once_cell::sync::Lazy::new(|| std::sync::Mutex::new(None));

async fn fetch_anthropic_models(key: &str, refresh: bool) -> Result<Vec<AiModelInfo>, String> {
    if !refresh {
        if let Some((at, list)) = MODELS_CACHE.lock().unwrap().as_ref() {
            if at.elapsed() < MODELS_TTL {
                return Ok(list.clone());
            }
        }
    }
    let resp = client()?
        .get("https://api.anthropic.com/v1/models?limit=100")
        .header("x-api-key", key)
        .header("anthropic-version", "2023-06-01")
        .send()
        .await
        .map_err(|e| format!("Couldn't reach Anthropic: {e}"))?;
    let status = resp.status();
    let text = resp.text().await.map_err(|e| format!("read body: {e}"))?;
    if !status.is_success() {
        return Err(format!("Anthropic {status}: {}", trim_err(&text)));
    }
    let v: Value = serde_json::from_str(&text).map_err(|e| format!("parse models: {e}"))?;
    let list = parse_anthropic_models(&v);
    *MODELS_CACHE.lock().unwrap() = Some((std::time::Instant::now(), list.clone()));
    Ok(list)
}

/// The API lists models newest first; keep that order, but sort defensively by
/// `created_at` (RFC 3339, so a string sort is chronological).
fn parse_anthropic_models(v: &Value) -> Vec<AiModelInfo> {
    let mut list: Vec<AiModelInfo> = v["data"]
        .as_array()
        .map(|a| {
            a.iter()
                .filter_map(|m| {
                    let id = m["id"].as_str()?.to_string();
                    Some(AiModelInfo {
                        display_name: m["display_name"].as_str().unwrap_or(&id).to_string(),
                        created_at: m["created_at"].as_str().unwrap_or("").to_string(),
                        id,
                    })
                })
                .collect()
        })
        .unwrap_or_default();
    list.sort_by(|a, b| b.created_at.cmp(&a.created_at));
    list
}

/// "Latest" = the newest model that isn't a small/fast Haiku tier — a new Haiku
/// release shouldn't quietly downgrade the assistant.
fn pick_latest(list: &[AiModelInfo]) -> Option<String> {
    list.iter()
        .find(|m| !m.id.contains("haiku"))
        .or_else(|| list.first())
        .map(|m| m.id.clone())
}

async fn anthropic_latest(key: &str) -> String {
    match fetch_anthropic_models(key, false).await {
        Ok(list) => pick_latest(&list).unwrap_or_else(|| ANTHROPIC_FALLBACK.to_string()),
        Err(_) => ANTHROPIC_FALLBACK.to_string(),
    }
}

#[derive(Debug, Clone, Serialize)]
pub struct AiModelList {
    pub models: Vec<AiModelInfo>,
    /// What "Latest (auto)" currently resolves to.
    pub latest: String,
}

/// The Claude models the saved key can use, newest first, for the picker.
#[tauri::command]
pub async fn ai_anthropic_models(refresh: Option<bool>) -> Result<AiModelList, String> {
    let key = crate::profiles::get_secret("ai", "anthropic", "api_key")
        .ok()
        .flatten()
        .filter(|s| !s.is_empty())
        .ok_or_else(|| "Save your Anthropic API key first.".to_string())?;
    let models = fetch_anthropic_models(&key, refresh.unwrap_or(false)).await?;
    let latest = pick_latest(&models).unwrap_or_else(|| ANTHROPIC_FALLBACK.to_string());
    Ok(AiModelList { models, latest })
}

/// List the models a local Ollama server has installed (for the model picker).
/// `base_url` is the OpenAI-compatible base (…/v1); Ollama's tags endpoint lives
/// at the server root, so we strip `/v1` before hitting `/api/tags`.
#[tauri::command]
pub async fn ai_ollama_models(base_url: Option<String>) -> Result<Vec<String>, String> {
    let base = base_url
        .as_deref()
        .map(|b| b.trim())
        .filter(|b| !b.is_empty())
        .unwrap_or("http://localhost:11434/v1");
    let root = base.trim_end_matches('/').trim_end_matches("/v1").trim_end_matches('/');
    let url = format!("{root}/api/tags");
    let resp = client()?
        .get(&url)
        .send()
        .await
        .map_err(|e| format!("Couldn't reach Ollama at {root}: {e}"))?;
    let status = resp.status();
    let text = resp.text().await.map_err(|e| format!("read body: {e}"))?;
    if !status.is_success() {
        return Err(format!("Ollama {status}: {}", trim_err(&text)));
    }
    let v: Value = serde_json::from_str(&text).map_err(|e| format!("parse tags: {e}"))?;
    let names = v["models"]
        .as_array()
        .map(|a| a.iter().filter_map(|m| m["name"].as_str().map(str::to_string)).collect())
        .unwrap_or_default();
    Ok(names)
}

/// List the models an OpenAI-compatible endpoint offers (`GET {base}/models`),
/// using the saved key if there is one. Works for OpenAI, DeepSeek, Groq,
/// OpenRouter, LM Studio, vLLM… — anything that implements the models route.
#[tauri::command]
pub async fn ai_openai_models(base_url: Option<String>) -> Result<Vec<String>, String> {
    let base = base_url
        .as_deref()
        .map(|b| b.trim())
        .filter(|b| !b.is_empty())
        .unwrap_or("https://api.openai.com/v1")
        .trim_end_matches('/')
        .to_string();
    let key = crate::profiles::get_secret("ai", "openai", "api_key")
        .ok()
        .flatten()
        .filter(|s| !s.is_empty());
    let mut rb = crate::netclient::builder()
        .timeout(std::time::Duration::from_secs(20))
        .build()
        .map_err(|e| format!("http client: {e}"))?
        .get(format!("{base}/models"));
    if let Some(k) = key.as_deref() {
        rb = rb.bearer_auth(k);
    }
    let resp = rb.send().await.map_err(|e| format!("Couldn't reach {base}: {e}"))?;
    let status = resp.status();
    let text = resp.text().await.map_err(|e| format!("read body: {e}"))?;
    if !status.is_success() {
        let hint = if status.as_u16() == 401 || status.as_u16() == 403 {
            " — check the API key"
        } else if status.as_u16() == 404 {
            " — check the base URL (often ends in /v1)"
        } else {
            ""
        };
        return Err(format!("{status}{hint}: {}", trim_err(&text)));
    }
    let v: Value = serde_json::from_str(&text).map_err(|e| format!("parse models: {e}"))?;
    Ok(parse_openai_models(&v))
}

/// `{"data":[{"id":…}]}` (OpenAI shape) or a bare `[{"id":…}]`; sorted, unique.
fn parse_openai_models(v: &Value) -> Vec<String> {
    let arr = v["data"].as_array().or_else(|| v.as_array());
    let mut ids: Vec<String> = arr
        .map(|a| a.iter().filter_map(|m| m["id"].as_str().map(str::to_string)).collect())
        .unwrap_or_default();
    ids.sort_by_key(|s| s.to_lowercase());
    ids.dedup();
    ids
}

fn client() -> Result<reqwest::Client, String> {
    crate::netclient::builder()
        .timeout(std::time::Duration::from_secs(300))
        .build()
        .map_err(|e| format!("http client: {e}"))
}

/// Char-safe truncation of an error body so a huge HTML/JSON error page doesn't
/// flood the chat.
fn trim_err(s: &str) -> String {
    let t = s.trim();
    let short: String = t.chars().take(600).collect();
    if short.chars().count() < t.chars().count() {
        format!("{short}…")
    } else {
        short
    }
}

/// Splits an SSE byte stream into lines across chunk boundaries. Lines only ever
/// break on `\n`, and a full line is complete UTF-8, so lossy-decoding a whole
/// line can't corrupt a multibyte char split across two network chunks.
#[derive(Default)]
struct SseBuf {
    buf: Vec<u8>,
}

impl SseBuf {
    fn push(&mut self, chunk: &[u8]) -> Vec<String> {
        self.buf.extend_from_slice(chunk);
        let mut lines = Vec::new();
        while let Some(pos) = self.buf.iter().position(|&b| b == b'\n') {
            let line: Vec<u8> = self.buf.drain(..=pos).collect();
            let s = String::from_utf8_lossy(&line);
            lines.push(s.trim_end_matches(['\r', '\n']).to_string());
        }
        lines
    }
}

// ---- Anthropic (Messages API) ----------------------------------------------

async fn anthropic_complete(
    key: &str,
    model: &str,
    system: Option<&str>,
    messages: &[AiMessage],
    tools: &[AiTool],
    max_tokens: u32,
    on_event: &Channel<AiEvent>,
) -> Result<AiTurn, String> {
    let body = build_anthropic_body(model, system, messages, tools, max_tokens);
    let resp = client()?
        .post("https://api.anthropic.com/v1/messages")
        .header("x-api-key", key)
        .header("anthropic-version", "2023-06-01")
        .header("content-type", "application/json")
        .json(&body)
        .send()
        .await
        .map_err(|e| format!("Anthropic request failed: {e}"))?;
    if !resp.status().is_success() {
        let status = resp.status();
        let text = resp.text().await.unwrap_or_default();
        return Err(format!("Anthropic {status}{}: {}", status_hint(status), trim_err(&text)));
    }
    on_event.send(AiEvent::Connected).ok();

    let mut acc = Accum::default();
    let mut sse = SseBuf::default();
    let mut ping = PingThrottle(None);
    let mut stream = resp.bytes_stream();
    while let Some(chunk) = stream.next().await {
        let chunk = chunk.map_err(|e| format!("Anthropic stream error: {e}"))?;
        let mut shown = false;
        for line in sse.push(&chunk) {
            if let Some(data) = line.strip_prefix("data:") {
                let data = data.trim();
                if data.is_empty() {
                    continue;
                }
                if let Ok(v) = serde_json::from_str::<Value>(data) {
                    if let Some(msg) = anthropic_stream_error(&v) {
                        return Err(msg);
                    }
                    for ev in anthropic_step(&mut acc, &v) {
                        shown = true;
                        on_event.send(ev).ok();
                    }
                }
            }
        }
        if !shown {
            ping.tick(on_event);
        }
    }
    Ok(acc.into_turn())
}

fn build_anthropic_body(
    model: &str,
    system: Option<&str>,
    messages: &[AiMessage],
    tools: &[AiTool],
    max_tokens: u32,
) -> Value {
    let mut msgs: Vec<Value> = messages
        .iter()
        .map(|m| {
            let content: Vec<Value> = m.content.iter().map(anthropic_block).collect();
            json!({ "role": m.role, "content": content })
        })
        .collect();
    // Prompt caching: every agent step re-sends the whole conversation, so mark
    // the end of it as a cache breakpoint. The next step (and the next message)
    // reads everything up to here from cache at ~10% of the input price.
    // Tools + system get their own breakpoint so they stay cached when the
    // conversation is reset. Prompts under the model's minimum just aren't cached.
    if let Some(last) = msgs.last_mut() {
        if let Some(block) = last["content"].as_array_mut().and_then(|c| c.last_mut()) {
            block["cache_control"] = json!({ "type": "ephemeral" });
        }
    }
    let mut body = json!({
        "model": model,
        "max_tokens": max_tokens,
        "stream": true,
        "messages": msgs,
    });
    if let Some(s) = system {
        if !s.is_empty() {
            body["system"] = json!([{ "type": "text", "text": s, "cache_control": { "type": "ephemeral" } }]);
        }
    }
    if !tools.is_empty() {
        let mut tools_json: Vec<Value> = tools
            .iter()
            .map(|t| json!({ "name": t.name, "description": t.description, "input_schema": t.input_schema }))
            .collect();
        // Without a system prompt, cache the tools on their own.
        if body.get("system").is_none() {
            if let Some(t) = tools_json.last_mut() {
                t["cache_control"] = json!({ "type": "ephemeral" });
            }
        }
        body["tools"] = json!(tools_json);
    }
    body
}

fn anthropic_block(b: &AiBlock) -> Value {
    match b {
        AiBlock::Text { text } => json!({ "type": "text", "text": text }),
        AiBlock::ToolUse { id, name, input } => {
            json!({ "type": "tool_use", "id": id, "name": name, "input": input })
        }
        AiBlock::ToolResult {
            tool_use_id,
            content,
            is_error,
        } => json!({
            "type": "tool_result",
            "tool_use_id": tool_use_id,
            "content": content,
            "is_error": is_error,
        }),
        AiBlock::Image { media_type, data } => json!({
            "type": "image",
            "source": { "type": "base64", "media_type": media_type, "data": data },
        }),
        AiBlock::Document { media_type, data, name } => {
            let mut d = json!({
                "type": "document",
                "source": { "type": "base64", "media_type": media_type, "data": data },
            });
            if !name.is_empty() {
                d["title"] = json!(name);
            }
            d
        }
    }
}

/// One Anthropic SSE event → accumulator mutation + any display events to emit.
/// A mid-stream `{"type":"error",...}` frame (e.g. overloaded) as a message.
fn anthropic_stream_error(v: &Value) -> Option<String> {
    if v["type"].as_str() != Some("error") {
        return None;
    }
    let e = &v["error"];
    let kind = e["type"].as_str().unwrap_or("error");
    let msg = e["message"].as_str().unwrap_or("");
    let hint = match kind {
        "overloaded_error" => " — Anthropic is overloaded; try again shortly",
        "rate_limit_error" => " — rate limited; wait a moment and try again",
        _ => "",
    };
    Some(format!("Anthropic {kind}{hint}: {}", trim_err(msg)))
}

fn anthropic_step(acc: &mut Accum, v: &Value) -> Vec<AiEvent> {
    let mut out = Vec::new();
    match v["type"].as_str() {
        Some("message_start") => {
            let u = &v["message"]["usage"];
            if let Some(n) = u["input_tokens"].as_u64() {
                acc.usage.input_tokens = n;
            }
            acc.usage.cache_write_tokens = u["cache_creation_input_tokens"].as_u64().unwrap_or(0);
            acc.usage.cache_read_tokens = u["cache_read_input_tokens"].as_u64().unwrap_or(0);
            if let Some(m) = v["message"]["model"].as_str() {
                acc.model = m.to_string();
            }
        }
        Some("content_block_start") => {
            let idx = v["index"].as_u64().unwrap_or(0) as usize;
            let cb = &v["content_block"];
            match cb["type"].as_str() {
                Some("text") => {
                    acc.blocks.insert(idx, BlockAcc::text());
                }
                Some("tool_use") => {
                    let id = cb["id"].as_str().unwrap_or("").to_string();
                    let name = cb["name"].as_str().unwrap_or("").to_string();
                    out.push(AiEvent::ToolUseStart {
                        id: id.clone(),
                        name: name.clone(),
                    });
                    acc.blocks.insert(idx, BlockAcc::tool(id, name));
                }
                _ => {}
            }
        }
        Some("content_block_delta") => {
            let idx = v["index"].as_u64().unwrap_or(0) as usize;
            let d = &v["delta"];
            match d["type"].as_str() {
                Some("text_delta") => {
                    if let Some(t) = d["text"].as_str() {
                        if let Some(b) = acc.blocks.get_mut(&idx) {
                            b.text.push_str(t);
                        }
                        out.push(AiEvent::TextDelta { text: t.to_string() });
                    }
                }
                Some("input_json_delta") => {
                    if let Some(pj) = d["partial_json"].as_str() {
                        if let Some(b) = acc.blocks.get_mut(&idx) {
                            b.json.push_str(pj);
                        }
                    }
                }
                _ => {}
            }
        }
        Some("message_delta") => {
            if let Some(sr) = v["delta"]["stop_reason"].as_str() {
                acc.stop_reason = sr.to_string();
            }
            if let Some(u) = v["usage"]["output_tokens"].as_u64() {
                acc.usage.output_tokens = u;
            }
        }
        _ => {}
    }
    out
}

#[derive(Default)]
struct BlockAcc {
    is_tool: bool,
    id: String,
    name: String,
    text: String,
    json: String,
}

impl BlockAcc {
    fn text() -> Self {
        Self::default()
    }
    fn tool(id: String, name: String) -> Self {
        Self {
            is_tool: true,
            id,
            name,
            ..Default::default()
        }
    }
}

#[derive(Default)]
struct Accum {
    blocks: BTreeMap<usize, BlockAcc>,
    stop_reason: String,
    usage: AiUsage,
    model: String,
}

impl Accum {
    fn into_turn(self) -> AiTurn {
        let mut content = Vec::new();
        for (_i, b) in self.blocks {
            if b.is_tool {
                let input =
                    serde_json::from_str(&b.json).unwrap_or_else(|_| json!({}));
                content.push(AiBlock::ToolUse {
                    id: b.id,
                    name: b.name,
                    input,
                });
            } else if !b.text.is_empty() {
                content.push(AiBlock::Text { text: b.text });
            }
        }
        AiTurn {
            content,
            stop_reason: if self.stop_reason.is_empty() {
                "end_turn".into()
            } else {
                self.stop_reason
            },
            usage: self.usage,
            model: self.model,
        }
    }
}

// ---- OpenAI-compatible (Chat Completions) ----------------------------------

async fn openai_complete(
    key: Option<&str>,
    base: &str,
    model: &str,
    system: Option<&str>,
    messages: &[AiMessage],
    tools: &[AiTool],
    max_tokens: u32,
    on_event: &Channel<AiEvent>,
) -> Result<AiTurn, String> {
    let body = build_openai_body(model, system, messages, tools, max_tokens);
    let mut rb = client()?
        .post(format!("{base}/chat/completions"))
        .header("content-type", "application/json");
    // Local servers (Ollama, LM Studio, …) usually need no key; send it only if set.
    if let Some(k) = key {
        rb = rb.bearer_auth(k);
    }
    let resp = rb
        .json(&body)
        .send()
        .await
        .map_err(|e| format!("OpenAI request failed: {e}"))?;
    if !resp.status().is_success() {
        let status = resp.status();
        let text = resp.text().await.unwrap_or_default();
        return Err(format!("OpenAI {status}{}: {}", status_hint(status), trim_err(&text)));
    }
    on_event.send(AiEvent::Connected).ok();

    let mut acc = OaAccum::default();
    let mut sse = SseBuf::default();
    let mut ping = PingThrottle(None);
    let mut stream = resp.bytes_stream();
    'outer: while let Some(chunk) = stream.next().await {
        let chunk = chunk.map_err(|e| format!("OpenAI stream error: {e}"))?;
        ping.tick(on_event);
        for line in sse.push(&chunk) {
            if let Some(data) = line.strip_prefix("data:") {
                let data = data.trim();
                if data.is_empty() {
                    continue;
                }
                if data == "[DONE]" {
                    break 'outer;
                }
                if let Ok(v) = serde_json::from_str::<Value>(data) {
                    if let Some(m) = v["error"]["message"].as_str() {
                        return Err(format!("OpenAI stream error: {}", trim_err(m)));
                    }
                    for ev in openai_step(&mut acc, &v) {
                        on_event.send(ev).ok();
                    }
                }
            }
        }
    }
    Ok(acc.into_turn())
}

fn build_openai_body(
    model: &str,
    system: Option<&str>,
    messages: &[AiMessage],
    tools: &[AiTool],
    max_tokens: u32,
) -> Value {
    let mut msgs: Vec<Value> = Vec::new();
    if let Some(s) = system {
        if !s.is_empty() {
            msgs.push(json!({ "role": "system", "content": s }));
        }
    }
    for m in messages {
        let mut text = String::new();
        let mut tool_calls: Vec<Value> = Vec::new();
        // Attachments make the user message a multi-part content array.
        let mut parts: Vec<Value> = Vec::new();
        for b in &m.content {
            match b {
                AiBlock::Text { text: t } => text.push_str(t),
                AiBlock::Image { media_type, data } => parts.push(json!({
                    "type": "image_url",
                    "image_url": { "url": format!("data:{media_type};base64,{data}") },
                })),
                AiBlock::Document { media_type, data, name } => parts.push(json!({
                    "type": "file",
                    "file": {
                        "filename": if name.is_empty() { "document.pdf" } else { name.as_str() },
                        "file_data": format!("data:{media_type};base64,{data}"),
                    },
                })),
                AiBlock::ToolUse { id, name, input } => tool_calls.push(json!({
                    "id": id,
                    "type": "function",
                    "function": {
                        "name": name,
                        "arguments": serde_json::to_string(input).unwrap_or_else(|_| "{}".into()),
                    },
                })),
                // A tool result becomes its own `role:"tool"` message, in order,
                // right after the assistant turn that requested it.
                AiBlock::ToolResult {
                    tool_use_id,
                    content,
                    ..
                } => msgs.push(json!({
                    "role": "tool",
                    "tool_call_id": tool_use_id,
                    "content": content,
                })),
            }
        }
        if m.role == "assistant" {
            if !text.is_empty() || !tool_calls.is_empty() {
                let mut a = json!({ "role": "assistant" });
                a["content"] = if text.is_empty() { Value::Null } else { json!(text) };
                if !tool_calls.is_empty() {
                    a["tool_calls"] = json!(tool_calls);
                }
                msgs.push(a);
            }
        } else if !parts.is_empty() {
            if !text.is_empty() {
                parts.insert(0, json!({ "type": "text", "text": text }));
            }
            msgs.push(json!({ "role": "user", "content": parts }));
        } else if !text.is_empty() {
            msgs.push(json!({ "role": "user", "content": text }));
        }
    }
    let mut body = json!({
        "model": model,
        "stream": true,
        "stream_options": { "include_usage": true },
        "max_tokens": max_tokens,
        "messages": msgs,
    });
    if !tools.is_empty() {
        let tools_json: Vec<Value> = tools
            .iter()
            .map(|t| json!({
                "type": "function",
                "function": {
                    "name": t.name,
                    "description": t.description,
                    "parameters": t.input_schema,
                },
            }))
            .collect();
        body["tools"] = json!(tools_json);
        body["tool_choice"] = json!("auto");
    }
    body
}

#[derive(Default)]
struct OaAccum {
    text: String,
    /// index → (id, name, arguments-json-fragment)
    tools: BTreeMap<usize, (String, String, String)>,
    started: HashSet<usize>,
    finish_reason: String,
    usage: AiUsage,
    model: String,
}

impl OaAccum {
    fn into_turn(self) -> AiTurn {
        let mut content = Vec::new();
        if !self.text.is_empty() {
            content.push(AiBlock::Text { text: self.text });
        }
        for (_i, (id, name, args)) in self.tools {
            let input = serde_json::from_str(&args).unwrap_or_else(|_| json!({}));
            content.push(AiBlock::ToolUse { id, name, input });
        }
        let stop_reason = match self.finish_reason.as_str() {
            "tool_calls" => "tool_use",
            "stop" => "end_turn",
            "length" => "max_tokens",
            "" => "end_turn",
            other => other,
        }
        .to_string();
        AiTurn {
            content,
            stop_reason,
            usage: self.usage,
            model: self.model,
        }
    }
}

/// One OpenAI SSE chunk → accumulator mutation + any display events to emit.
fn openai_step(acc: &mut OaAccum, v: &Value) -> Vec<AiEvent> {
    let mut out = Vec::new();
    if acc.model.is_empty() {
        if let Some(m) = v["model"].as_str() {
            acc.model = m.to_string();
        }
    }
    if let Some(pt) = v["usage"]["prompt_tokens"].as_u64() {
        acc.usage.input_tokens = pt;
    }
    if let Some(ct) = v["usage"]["completion_tokens"].as_u64() {
        acc.usage.output_tokens = ct;
    }
    let choice = &v["choices"][0];
    if let Some(fr) = choice["finish_reason"].as_str() {
        acc.finish_reason = fr.to_string();
    }
    let d = &choice["delta"];
    if let Some(c) = d["content"].as_str() {
        if !c.is_empty() {
            acc.text.push_str(c);
            out.push(AiEvent::TextDelta { text: c.to_string() });
        }
    }
    if let Some(tcs) = d["tool_calls"].as_array() {
        for tc in tcs {
            let idx = tc["index"].as_u64().unwrap_or(0) as usize;
            let entry = acc.tools.entry(idx).or_default();
            if let Some(id) = tc["id"].as_str() {
                if !id.is_empty() {
                    entry.0 = id.to_string();
                }
            }
            if let Some(n) = tc["function"]["name"].as_str() {
                if !n.is_empty() {
                    entry.1.push_str(n);
                }
            }
            if let Some(a) = tc["function"]["arguments"].as_str() {
                entry.2.push_str(a);
            }
            // Emit a "calling tool" hint once per tool index, when its name is known.
            if !entry.1.is_empty() && acc.started.insert(idx) {
                out.push(AiEvent::ToolUseStart {
                    id: entry.0.clone(),
                    name: entry.1.clone(),
                });
            }
        }
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    fn text_msg(role: &str, t: &str) -> AiMessage {
        AiMessage {
            role: role.into(),
            content: vec![AiBlock::Text { text: t.into() }],
        }
    }

    #[test]
    fn latest_model_skips_haiku_and_sorts_by_date() {
        let v = json!({ "data": [
            { "id": "claude-opus-4-8", "display_name": "Claude Opus 4.8", "created_at": "2026-05-01T00:00:00Z" },
            { "id": "claude-haiku-5-5", "display_name": "Claude Haiku 5.5", "created_at": "2026-11-01T00:00:00Z" },
            { "id": "claude-opus-5-5", "display_name": "Claude Opus 5.5", "created_at": "2026-10-01T00:00:00Z" }
        ]});
        let list = parse_anthropic_models(&v);
        assert_eq!(list[0].id, "claude-haiku-5-5");
        assert_eq!(pick_latest(&list).as_deref(), Some("claude-opus-5-5"));
        assert_eq!(pick_latest(&[]), None);
    }

    #[test]
    fn sse_splits_across_chunk_boundaries() {
        let mut b = SseBuf::default();
        assert!(b.push(b"data: {\"a\":").is_empty());
        let lines = b.push(b"1}\n\n");
        assert_eq!(lines, vec!["data: {\"a\":1}".to_string(), String::new()]);
    }

    #[test]
    fn anthropic_body_maps_tools_and_system() {
        let tools = vec![AiTool {
            name: "run_command".into(),
            description: "run a shell command".into(),
            input_schema: json!({"type":"object","properties":{"command":{"type":"string"}}}),
        }];
        let body = build_anthropic_body("claude-opus-4-8", Some("be terse"), &[text_msg("user", "hi")], &tools, 4096);
        assert_eq!(body["model"], "claude-opus-4-8");
        assert_eq!(body["stream"], true);
        assert_eq!(body["system"][0]["text"], "be terse");
        assert_eq!(body["system"][0]["cache_control"]["type"], "ephemeral");
        assert_eq!(body["tools"][0]["name"], "run_command");
        assert_eq!(body["messages"][0]["content"][0]["type"], "text");
        // The conversation's last block is the rolling cache breakpoint.
        assert_eq!(body["messages"][0]["content"][0]["cache_control"]["type"], "ephemeral");
        // No system → the tools carry the breakpoint instead.
        let b2 = build_anthropic_body("m", None, &[text_msg("user", "hi")], &tools, 10);
        assert_eq!(b2["tools"][0]["cache_control"]["type"], "ephemeral");
    }

    #[test]
    fn openai_body_splits_tool_result_into_tool_message() {
        let messages = vec![
            text_msg("user", "check disk"),
            AiMessage {
                role: "assistant".into(),
                content: vec![AiBlock::ToolUse {
                    id: "call_1".into(),
                    name: "run_command".into(),
                    input: json!({"command":"df -h"}),
                }],
            },
            AiMessage {
                role: "user".into(),
                content: vec![AiBlock::ToolResult {
                    tool_use_id: "call_1".into(),
                    content: "Filesystem ...".into(),
                    is_error: false,
                }],
            },
        ];
        let body = build_openai_body("gpt-4o", None, &messages, &[], 4096);
        let msgs = body["messages"].as_array().unwrap();
        assert_eq!(msgs[0]["role"], "user");
        assert_eq!(msgs[1]["role"], "assistant");
        assert_eq!(msgs[1]["tool_calls"][0]["function"]["name"], "run_command");
        assert_eq!(msgs[2]["role"], "tool");
        assert_eq!(msgs[2]["tool_call_id"], "call_1");
    }

    #[test]
    fn anthropic_stream_assembles_text_and_tool_use() {
        let mut acc = Accum::default();
        let events = [
            json!({"type":"message_start","message":{"model":"claude-opus-5-5","usage":{"input_tokens":10,"cache_read_input_tokens":900,"cache_creation_input_tokens":40}}}),
            json!({"type":"content_block_start","index":0,"content_block":{"type":"text","text":""}}),
            json!({"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"Let me check. "}}),
            json!({"type":"content_block_stop","index":0}),
            json!({"type":"content_block_start","index":1,"content_block":{"type":"tool_use","id":"tu_1","name":"run_command"}}),
            json!({"type":"content_block_delta","index":1,"delta":{"type":"input_json_delta","partial_json":"{\"command\":"}}),
            json!({"type":"content_block_delta","index":1,"delta":{"type":"input_json_delta","partial_json":"\"df -h\"}"}}),
            json!({"type":"content_block_stop","index":1}),
            json!({"type":"message_delta","delta":{"stop_reason":"tool_use"},"usage":{"output_tokens":7}}),
        ];
        let mut deltas = String::new();
        for e in &events {
            for ev in anthropic_step(&mut acc, e) {
                if let AiEvent::TextDelta { text } = ev {
                    deltas.push_str(&text);
                }
            }
        }
        assert_eq!(deltas, "Let me check. ");
        let turn = acc.into_turn();
        assert_eq!(turn.stop_reason, "tool_use");
        assert_eq!(turn.usage.input_tokens, 10);
        assert_eq!(turn.model, "claude-opus-5-5");
        assert_eq!(turn.usage.cache_read_tokens, 900);
        assert_eq!(turn.usage.cache_write_tokens, 40);
        assert_eq!(turn.content.len(), 2);
        match &turn.content[1] {
            AiBlock::ToolUse { name, input, .. } => {
                assert_eq!(name, "run_command");
                assert_eq!(input["command"], "df -h");
            }
            _ => panic!("expected tool_use block"),
        }
    }

    #[test]
    fn attachments_map_per_provider() {
        let msgs = vec![AiMessage {
            role: "user".into(),
            content: vec![
                AiBlock::Image { media_type: "image/png".into(), data: "AAAA".into() },
                AiBlock::Document { media_type: "application/pdf".into(), data: "BBBB".into(), name: "spec.pdf".into() },
                AiBlock::Text { text: "draw this".into() },
            ],
        }];
        let a = build_anthropic_body("m", None, &msgs, &[], 100);
        let c = &a["messages"][0]["content"];
        assert_eq!(c[0]["type"], "image");
        assert_eq!(c[0]["source"]["media_type"], "image/png");
        assert_eq!(c[1]["type"], "document");
        assert_eq!(c[1]["title"], "spec.pdf");
        let o = build_openai_body("m", None, &msgs, &[], 100);
        let c = &o["messages"][0]["content"];
        assert_eq!(c[0]["type"], "text");
        assert_eq!(c[0]["text"], "draw this");
        assert_eq!(c[1]["image_url"]["url"], "data:image/png;base64,AAAA");
        assert_eq!(c[2]["file"]["filename"], "spec.pdf");
    }

    #[test]
    fn openai_models_parse() {
        let v: Value = serde_json::json!({"object":"list","data":[{"id":"deepseek-reasoner"},{"id":"deepseek-chat"},{"id":"deepseek-chat"}]});
        assert_eq!(parse_openai_models(&v), vec!["deepseek-chat", "deepseek-reasoner"]);
        let bare: Value = serde_json::json!([{"id":"b"},{"id":"A"}]);
        assert_eq!(parse_openai_models(&bare), vec!["A", "b"]);
        assert!(parse_openai_models(&serde_json::json!({"error":"x"})).is_empty());
    }

    #[test]
    fn openai_stream_assembles_tool_call() {
        let mut acc = OaAccum::default();
        let chunks = [
            json!({"choices":[{"delta":{"content":"Checking"},"finish_reason":null}]}),
            json!({"choices":[{"delta":{"tool_calls":[{"index":0,"id":"call_1","function":{"name":"run_command","arguments":"{\"comm"}}]},"finish_reason":null}]}),
            json!({"choices":[{"delta":{"tool_calls":[{"index":0,"function":{"arguments":"and\":\"ls\"}"}}]},"finish_reason":null}]}),
            json!({"choices":[{"delta":{},"finish_reason":"tool_calls"}]}),
            json!({"choices":[],"usage":{"prompt_tokens":12,"completion_tokens":5}}),
        ];
        for c in &chunks {
            openai_step(&mut acc, c);
        }
        let turn = acc.into_turn();
        assert_eq!(turn.stop_reason, "tool_use");
        assert_eq!(turn.usage.input_tokens, 12);
        assert_eq!(turn.content.len(), 2);
        match &turn.content[1] {
            AiBlock::ToolUse { id, name, input } => {
                assert_eq!(id, "call_1");
                assert_eq!(name, "run_command");
                assert_eq!(input["command"], "ls");
            }
            _ => panic!("expected tool_use block"),
        }
    }

    #[test]
    fn anthropic_mid_stream_error_is_reported() {
        let v = json!({"type":"error","error":{"type":"overloaded_error","message":"Overloaded"}});
        let m = anthropic_stream_error(&v).unwrap();
        assert!(m.contains("overloaded_error") && m.contains("Overloaded") && m.contains("try again"));
        assert!(anthropic_stream_error(&json!({"type":"ping"})).is_none());
    }

    #[test]
    fn cancel_finds_registered_request_and_unregisters_on_drop() {
        let (guard, token) = Inflight::register(Some("req-1".into()));
        assert!(!token.is_cancelled());
        assert!(ai_cancel("req-1".into()));
        assert!(token.is_cancelled());
        assert!(!ai_cancel("req-1".into()), "already removed");
        drop(guard);
        let (g2, _t2) = Inflight::register(Some("req-2".into()));
        drop(g2);
        assert!(!ai_cancel("req-2".into()), "dropped guard unregisters");
    }

    #[test]
    fn status_hints() {
        assert!(status_hint(reqwest::StatusCode::UNAUTHORIZED).contains("API key"));
        assert!(status_hint(reqwest::StatusCode::TOO_MANY_REQUESTS).contains("rate"));
        assert_eq!(status_hint(reqwest::StatusCode::BAD_REQUEST), "");
    }
}
