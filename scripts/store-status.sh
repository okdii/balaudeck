#!/usr/bin/env bash
# One read-only view of what every channel ships right now:
# App Store (iOS + macOS), Google Play tracks, GitHub release, updater latest.json.
# Changes nothing. Needs fastlane/.env (see fastlane/.env.example).
set -euo pipefail
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
cd "$ROOT"
[ -f fastlane/.env ] || { echo "fastlane/.env missing — copy fastlane/.env.example and fill it in" >&2; exit 1; }
set -a; . fastlane/.env; set +a
export LANG=en_US.UTF-8 LC_ALL=en_US.UTF-8 FASTLANE_SKIP_UPDATE_CHECK=1

# Homebrew fastlane bundles its own gems (spaceship, google-apis); run with them.
FL="$(brew --prefix fastlane 2>/dev/null)/libexec"
RUBY="$(head -1 "$FL/bin/fastlane" | sed 's/^#!//')"
GEM_HOME="$FL" GEM_PATH="$FL" "$RUBY" scripts/store-status.rb 2>&1 | grep -v -i 'warning:'

echo "GitHub — okdii/balaudeck"
gh release view --repo okdii/balaudeck --json tagName,publishedAt \
  -q '"  latest release: \(.tagName) published \(.publishedAt)"'
curl -fsSL https://github.com/okdii/balaudeck/releases/latest/download/latest.json |
  python3 -c 'import json,sys; d=json.load(sys.stdin); print("  updater latest.json:", d["version"], "·", ", ".join(sorted(d["platforms"])))'
