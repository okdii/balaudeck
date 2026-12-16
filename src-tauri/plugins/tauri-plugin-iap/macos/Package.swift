// swift-tools-version:5.5
// macOS (Mac App Store build) side of the IAP plugin. Tauri's mobile plugin
// bridge doesn't exist on desktop, so this is a plain static library with C
// entry points, built and linked by build.rs through swift-rs.
import PackageDescription

let package = Package(
  name: "iap-mac",
  platforms: [.macOS(.v12)],
  products: [
    .library(name: "iap-mac", type: .static, targets: ["IapMac"])
  ],
  targets: [
    .target(name: "IapMac", path: "Sources/IapMac")
  ]
)
