//! Mac App Store: Rust commands over the StoreKit 2 library in macos/.
//!
//! Each Swift entry point gets a boxed channel sender as an opaque `ctx` and
//! calls `done` exactly once; `done` reclaims the box and forwards the result.

use std::ffi::{c_char, c_void, CStr, CString};
use std::sync::mpsc;

use serde_json::Value;

type Callback = extern "C" fn(*mut c_void, i32, *const c_char);
type Sender = mpsc::Sender<Result<String, String>>;

extern "C" {
    fn iap_listen();
    fn iap_products(ids_json: *const c_char, ctx: *mut c_void, cb: Callback);
    fn iap_purchase(id: *const c_char, ctx: *mut c_void, cb: Callback);
    fn iap_entitlements(ctx: *mut c_void, cb: Callback);
    fn iap_restore(ctx: *mut c_void, cb: Callback);
}

extern "C" fn done(ctx: *mut c_void, ok: i32, msg: *const c_char) {
    // SAFETY: ctx is the Box<Sender> leaked in `call`, and Swift calls this once.
    let tx = unsafe { Box::from_raw(ctx as *mut Sender) };
    let s = if msg.is_null() {
        String::new()
    } else {
        unsafe { CStr::from_ptr(msg) }.to_string_lossy().into_owned()
    };
    let _ = tx.send(if ok != 0 { Ok(s) } else { Err(s) });
}

/// Start the StoreKit call synchronously, then wait for its single reply off
/// the async runtime.
async fn call(start: impl FnOnce(*mut c_void, Callback)) -> Result<Value, String> {
    let rx = {
        let (tx, rx) = mpsc::channel::<Result<String, String>>();
        let ctx = Box::into_raw(Box::new(tx)) as *mut c_void;
        start(ctx, done);
        rx
    };
    let reply = tauri::async_runtime::spawn_blocking(move || rx.recv())
        .await
        .map_err(|e| e.to_string())?
        .map_err(|_| "The App Store didn't respond.".to_string())??;
    serde_json::from_str(&reply).map_err(|e| e.to_string())
}

pub fn listen() {
    unsafe { iap_listen() }
}

#[tauri::command]
pub async fn products(ids: Vec<String>, subs: Option<Vec<String>>) -> Result<Value, String> {
    let all: Vec<String> = ids.into_iter().chain(subs.unwrap_or_default()).collect();
    let json = CString::new(serde_json::to_string(&all).map_err(|e| e.to_string())?)
        .map_err(|e| e.to_string())?;
    call(move |ctx, cb| unsafe { iap_products(json.as_ptr(), ctx, cb) }).await
}

#[tauri::command]
pub async fn purchase(id: String) -> Result<Value, String> {
    let id = CString::new(id).map_err(|e| e.to_string())?;
    call(move |ctx, cb| unsafe { iap_purchase(id.as_ptr(), ctx, cb) }).await
}

#[tauri::command]
pub async fn entitlements() -> Result<Value, String> {
    call(|ctx, cb| unsafe { iap_entitlements(ctx, cb) }).await
}

#[tauri::command]
pub async fn restore() -> Result<Value, String> {
    call(|ctx, cb| unsafe { iap_restore(ctx, cb) }).await
}
