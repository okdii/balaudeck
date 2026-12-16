//! In-app purchases for BalauDeck's supporter tiers and tips.
//!
//! - iOS: StoreKit 2 (transactions are verified on-device by StoreKit).
//! - macOS (Mac App Store build): the same StoreKit 2 code as a static Swift
//!   library behind Rust commands (src/macos.rs).
//! - Android: Google Play Billing (non-consumables are acknowledged,
//!   consumable tips consumed, so Play never auto-refunds them).
//!
//! The frontend calls `plugin:iap|<command>` (`products`, `purchase`,
//! `entitlements`, `restore`) the same way on every platform. Windows/Linux
//! don't depend on this crate at all.

use tauri::{
    plugin::{Builder, TauriPlugin},
    Runtime,
};

#[cfg(target_os = "macos")]
mod macos;

#[cfg(target_os = "ios")]
tauri::ios_plugin_binding!(init_plugin_iap);

pub fn init<R: Runtime>() -> TauriPlugin<R> {
    let builder = Builder::new("iap");
    #[cfg(target_os = "macos")]
    let builder = builder.invoke_handler(tauri::generate_handler![
        macos::products,
        macos::purchase,
        macos::entitlements,
        macos::restore
    ]);
    builder
        .setup(|_app, _api| {
            #[cfg(target_os = "android")]
            _api.register_android_plugin("com.okdii.balaudeck.iap", "IapPlugin")?;
            #[cfg(target_os = "ios")]
            _api.register_ios_plugin(init_plugin_iap)?;
            #[cfg(target_os = "macos")]
            macos::listen();
            Ok(())
        })
        .build()
}
