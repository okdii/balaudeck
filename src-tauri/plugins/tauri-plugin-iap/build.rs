// iOS/Android: commands are routed straight to the native plugin
// (ios/Sources/IapPlugin.swift, android/src/main/java/IapPlugin.kt).
// macOS: Rust commands (src/macos.rs) call the StoreKit 2 static library in
// macos/, which is built and linked here.
const COMMANDS: &[&str] = &["products", "purchase", "entitlements", "restore"];

fn main() {
    if std::env::var("CARGO_CFG_TARGET_OS").as_deref() == Ok("macos") {
        println!("cargo:rerun-if-changed=macos/Sources");
        println!("cargo:rerun-if-changed=macos/Package.swift");
        swift_rs::SwiftLinker::new("12.0")
            .with_package("iap-mac", "macos")
            .link();
    }
    tauri_plugin::Builder::new(COMMANDS)
        .android_path("android")
        .ios_path("ios")
        .build();
}
