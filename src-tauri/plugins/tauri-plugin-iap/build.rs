// Commands are routed straight to the native plugin on iOS/Android
// (ios/Sources/IapPlugin.swift, android/src/main/java/IapPlugin.kt).
const COMMANDS: &[&str] = &["products", "purchase", "entitlements", "restore"];

fn main() {
    tauri_plugin::Builder::new(COMMANDS)
        .android_path("android")
        .ios_path("ios")
        .build();
}
