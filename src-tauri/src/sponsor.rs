//! GitHub Sponsors → supporter perks, for the direct-download desktop builds
//! (DMG / Windows / Linux). Store builds sell the same perks through in-app
//! purchase and their rules forbid unlocking them with outside payment, so
//! everything here is off there (`available()`).
//!
//! Flow: GitHub OAuth *device flow* (needs only the public client id, no
//! secret). The user enters a short code at github.com/login/device; we poll
//! for the token, ask GraphQL whether the viewer has ever sponsored `SPONSORABLE`
//! (past sponsorships count, same as a lapsed monthly subscription in the
//! stores), and drop the token. Only the GitHub login and the tier reach the
//! webview: the device code and the token stay in Rust.

use serde::Serialize;
use serde_json::Value;
use std::sync::Mutex;
use std::time::{Duration, Instant};

/// Public OAuth App client id (Device Flow enabled). Not a secret. Empty =
/// not set up yet; `BALAUDECK_GITHUB_CLIENT_ID` at build time overrides it.
const CLIENT_ID: &str = "Ov23linriny27j9YgkC2";
/// The account people sponsor (github.com/sponsors/okdii).
const SPONSORABLE: &str = "okdii";
/// Anyone with a commit in this repo (as GitHub's contributor list counts them,
/// squash-merged PRs included) gets the Supporter perks with a Contributor badge.
const REPO: &str = "okdii/balaudeck";
/// Monthly amount (USD) from which a sponsor gets the Patron tier. One-time
/// sponsorships use the same threshold on the amount given.
const PATRON_MIN_USD: i64 = 10;

const UA: &str = "BalauDeck";

fn client_id() -> &'static str {
    option_env!("BALAUDECK_GITHUB_CLIENT_ID")
        .filter(|s| !s.is_empty())
        .unwrap_or(CLIENT_ID)
}

fn available() -> bool {
    cfg!(desktop) && option_env!("BALAUDECK_STORE_BUILD") != Some("1") && !client_id().is_empty()
}

struct Pending {
    device_code: String,
    interval: Duration,
    expires: Instant,
}

static PENDING: Mutex<Option<Pending>> = Mutex::new(None);

#[derive(Serialize)]
pub struct DeviceStart {
    user_code: String,
    verification_uri: String,
    /// Seconds between polls.
    interval: u64,
    expires_in: u64,
}

#[derive(Serialize)]
#[serde(tag = "status", rename_all = "snake_case")]
pub enum PollResult {
    /// Not entered / approved yet: poll again after `interval` seconds.
    Pending { interval: u64 },
    /// Approved and checked. `tier` is null when this account hasn't sponsored;
    /// `contributor` says whether it has commits in `REPO`.
    Done { login: String, tier: Option<&'static str>, contributor: bool },
    Denied,
    Expired,
}

fn http() -> Result<reqwest::Client, String> {
    crate::netclient::builder()
        .user_agent(UA)
        .timeout(Duration::from_secs(20))
        .build()
        .map_err(|e| e.to_string())
}

#[tauri::command]
pub fn github_sponsor_available() -> bool {
    available()
}

#[tauri::command]
pub async fn github_sponsor_start() -> Result<DeviceStart, String> {
    if !available() {
        return Err("GitHub sponsor check isn't available in this build.".into());
    }
    let v: Value = http()?
        .post("https://github.com/login/device/code")
        .header("Accept", "application/json")
        .form(&[("client_id", client_id()), ("scope", "read:user")])
        .send()
        .await
        .map_err(|e| format!("Couldn't reach GitHub: {e}"))?
        .json()
        .await
        .map_err(|e| e.to_string())?;
    if let Some(err) = v["error_description"].as_str().or(v["error"].as_str()) {
        return Err(format!("GitHub: {err}"));
    }
    let s = |k: &str| v[k].as_str().unwrap_or_default().to_string();
    let interval = v["interval"].as_u64().unwrap_or(5).max(1);
    let expires_in = v["expires_in"].as_u64().unwrap_or(900);
    let device_code = s("device_code");
    if device_code.is_empty() {
        return Err("GitHub didn't return a device code.".into());
    }
    *PENDING.lock().unwrap() = Some(Pending {
        device_code,
        interval: Duration::from_secs(interval),
        expires: Instant::now() + Duration::from_secs(expires_in),
    });
    Ok(DeviceStart { user_code: s("user_code"), verification_uri: s("verification_uri"), interval, expires_in })
}

#[tauri::command]
pub fn github_sponsor_cancel() {
    *PENDING.lock().unwrap() = None;
}

#[tauri::command]
pub async fn github_sponsor_poll() -> Result<PollResult, String> {
    let (code, interval) = {
        let g = PENDING.lock().unwrap();
        let Some(p) = g.as_ref() else { return Ok(PollResult::Expired) };
        if Instant::now() > p.expires {
            drop(g);
            github_sponsor_cancel();
            return Ok(PollResult::Expired);
        }
        (p.device_code.clone(), p.interval)
    };
    let v: Value = http()?
        .post("https://github.com/login/oauth/access_token")
        .header("Accept", "application/json")
        .form(&[
            ("client_id", client_id()),
            ("device_code", code.as_str()),
            ("grant_type", "urn:ietf:params:oauth:grant-type:device_code"),
        ])
        .send()
        .await
        .map_err(|e| format!("Couldn't reach GitHub: {e}"))?
        .json()
        .await
        .map_err(|e| e.to_string())?;

    if let Some(token) = v["access_token"].as_str() {
        github_sponsor_cancel();
        let r = check(token).await;
        // Best effort: revoking needs the client secret, which a desktop app
        // doesn't have. The token only carries `read:user` and is never stored.
        return r;
    }
    match v["error"].as_str().unwrap_or("") {
        "authorization_pending" => Ok(PollResult::Pending { interval: interval.as_secs() }),
        "slow_down" => {
            let next = v["interval"].as_u64().map(Duration::from_secs).unwrap_or(interval + Duration::from_secs(5));
            if let Some(p) = PENDING.lock().unwrap().as_mut() {
                p.interval = next;
            }
            Ok(PollResult::Pending { interval: next.as_secs() })
        }
        "access_denied" => {
            github_sponsor_cancel();
            Ok(PollResult::Denied)
        }
        "expired_token" => {
            github_sponsor_cancel();
            Ok(PollResult::Expired)
        }
        other => {
            github_sponsor_cancel();
            Err(format!("GitHub: {}", v["error_description"].as_str().unwrap_or(other)))
        }
    }
}

const QUERY: &str = "query($after: String) { viewer { login \
  sponsorshipsAsSponsor(first: 100, after: $after, activeOnly: false) { \
    pageInfo { hasNextPage endCursor } \
    nodes { sponsorable { ... on User { login } ... on Organization { login } } \
            tier { monthlyPriceInDollars isOneTime } } } } }";

async fn check(token: &str) -> Result<PollResult, String> {
    let c = http()?;
    let mut after: Option<String> = None;
    let mut login = String::new();
    let mut best: Option<i64> = None;
    for _ in 0..10 {
        let v: Value = c
            .post("https://api.github.com/graphql")
            .bearer_auth(token)
            .json(&serde_json::json!({ "query": QUERY, "variables": { "after": after } }))
            .send()
            .await
            .map_err(|e| format!("Couldn't reach GitHub: {e}"))?
            .json()
            .await
            .map_err(|e| e.to_string())?;
        if let Some(msg) = v["errors"][0]["message"].as_str() {
            return Err(format!("GitHub: {msg}"));
        }
        let viewer = &v["data"]["viewer"];
        login = viewer["login"].as_str().unwrap_or_default().to_string();
        let page = &viewer["sponsorshipsAsSponsor"];
        best = best.max(best_amount(page["nodes"].as_array().map(Vec::as_slice).unwrap_or(&[])));
        if page["pageInfo"]["hasNextPage"].as_bool() != Some(true) {
            break;
        }
        after = page["pageInfo"]["endCursor"].as_str().map(String::from);
    }
    let contributor = is_contributor(&c, token, &login).await;
    Ok(PollResult::Done { login, tier: best.map(tier_for), contributor })
}

/// Whether `login` is in `REPO`'s contributor list. Errors count as "no": the
/// sponsor result still stands, and the user can check again.
async fn is_contributor(c: &reqwest::Client, token: &str, login: &str) -> bool {
    if login.is_empty() {
        return false;
    }
    for page in 1..=10 {
        let Ok(resp) = c
            .get(format!("https://api.github.com/repos/{REPO}/contributors?per_page=100&page={page}"))
            .bearer_auth(token)
            .header("Accept", "application/vnd.github+json")
            .send()
            .await
        else {
            return false;
        };
        let Ok(list) = resp.json::<Vec<Value>>().await else { return false };
        if list.iter().any(|u| u["login"].as_str().is_some_and(|l| l.eq_ignore_ascii_case(login))) {
            return true;
        }
        if list.len() < 100 {
            break;
        }
    }
    false
}

/// Highest amount among sponsorships of `SPONSORABLE`; None if there are none.
/// A sponsorship whose tier is hidden still counts (amount 0).
fn best_amount(nodes: &[Value]) -> Option<i64> {
    nodes
        .iter()
        .filter(|n| n["sponsorable"]["login"].as_str().is_some_and(|l| l.eq_ignore_ascii_case(SPONSORABLE)))
        .map(|n| n["tier"]["monthlyPriceInDollars"].as_i64().unwrap_or(0))
        .max()
}

fn tier_for(usd: i64) -> &'static str {
    if usd >= PATRON_MIN_USD {
        "patron"
    } else {
        "supporter"
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn picks_only_our_sponsorable_and_the_highest_tier() {
        let nodes = vec![
            json!({"sponsorable": {"login": "someone-else"}, "tier": {"monthlyPriceInDollars": 100}}),
            json!({"sponsorable": {"login": "OKDII"}, "tier": {"monthlyPriceInDollars": 5}}),
            json!({"sponsorable": {"login": "okdii"}, "tier": {"monthlyPriceInDollars": 25, "isOneTime": true}}),
        ];
        assert_eq!(best_amount(&nodes).map(tier_for), Some("patron"));
        assert_eq!(best_amount(&nodes[..2]).map(tier_for), Some("supporter"));
        assert_eq!(best_amount(&nodes[..1]), None);
        assert_eq!(best_amount(&[json!({"sponsorable": {"login": "okdii"}, "tier": null})]).map(tier_for), Some("supporter"));
    }
}
