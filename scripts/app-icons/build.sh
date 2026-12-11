#!/usr/bin/env bash
# Supporter app icons: regenerate every platform's alternate-icon assets from
# the variant SVGs (scripts/app-icons/variants.py recolours balaudeck.svg).
#   - desktop: src-tauri/icons/variants/<id>.png (512, set at runtime)
#   - UI previews: src/assets/app-icons/<id>.png (128)
#   - Android: res/mipmap-*/ic_launcher_<id>[_round|_foreground].png + adaptive xml
#   - iOS: Assets.xcassets/AppIcon-<Id>.appiconset (single 1024 image)
set -euo pipefail
cd "$(dirname "$0")/../.."
python3 scripts/app-icons/variants.py
TMP=$(mktemp -d)
trap 'rm -rf "$TMP"' EXIT
RES=src-tauri/gen/android/app/src/main/res
XC=src-tauri/gen/apple/Assets.xcassets
mkdir -p src/assets/app-icons
cp src-tauri/icons/128x128.png src/assets/app-icons/default.png
for id in gold midnight light mono; do
  Id="$(tr '[:lower:]' '[:upper:]' <<<"${id:0:1}")${id:1}"
  npx tauri icon "src-tauri/icons/variants/$id.svg" -o "$TMP/$id" >/dev/null
  cp "$TMP/$id/icon.png" "src-tauri/icons/variants/$id.png"
  cp "$TMP/$id/128x128.png" "src/assets/app-icons/$id.png"
  for d in mdpi hdpi xhdpi xxhdpi xxxhdpi; do
    cp "$TMP/$id/android/mipmap-$d/ic_launcher.png" "$RES/mipmap-$d/ic_launcher_$id.png"
    cp "$TMP/$id/android/mipmap-$d/ic_launcher_round.png" "$RES/mipmap-$d/ic_launcher_${id}_round.png"
    cp "$TMP/$id/android/mipmap-$d/ic_launcher_foreground.png" "$RES/mipmap-$d/ic_launcher_${id}_foreground.png"
  done
  cat > "$RES/mipmap-anydpi-v26/ic_launcher_$id.xml" <<XML
<?xml version="1.0" encoding="utf-8"?>
<adaptive-icon xmlns:android="http://schemas.android.com/apk/res/android">
  <foreground android:drawable="@mipmap/ic_launcher_${id}_foreground"/>
  <background android:drawable="@color/ic_launcher_background"/>
</adaptive-icon>
XML
  set="$XC/AppIcon-$Id.appiconset"
  mkdir -p "$set"
  cp "$TMP/$id/ios/AppIcon-512@2x.png" "$set/icon.png"
  cat > "$set/Contents.json" <<JSON
{
  "images" : [
    { "filename" : "icon.png", "idiom" : "universal", "platform" : "ios", "size" : "1024x1024" }
  ],
  "info" : { "author" : "xcode", "version" : 1 }
}
JSON
  echo "built $id"
done
