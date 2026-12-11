//! In-app purchases for BalauDeck's supporter tiers and tips.
//!
//! - iOS: StoreKit 2 (transactions are verified on-device by StoreKit).
//! - Android: Google Play Billing (non-consumables are acknowledged,
//!   consumable tips consumed, so Play never auto-refunds them).
//!
//! The commands (`products`, `purchase`, `entitlements`, `restore`) are
//! handled entirely by the native side; the frontend calls them as
//! `plugin:iap|<command>`. Desktop builds register the plugin with no
//! commands (no store there).

use tauri::{
    plugin::{Builder, TauriPlugin},
    Runtime,
};

#[cfg(target_os = "ios")]
tauri::ios_plugin_binding!(init_plugin_iap);

pub fn init<R: Runtime>() -> TauriPlugin<R> {
    Builder::new("iap")
        .setup(|_app, _api| {
            #[cfg(target_os = "android")]
            _api.register_android_plugin("com.okdii.balaudeck.iap", "IapPlugin")?;
            #[cfg(target_os = "ios")]
            _api.register_ios_plugin(init_plugin_iap)?;
            Ok(())
        })
        .build()
}
