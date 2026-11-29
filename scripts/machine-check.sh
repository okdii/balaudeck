#!/usr/bin/env bash
# Is THIS Mac ready to build and ship BalauDeck? Read-only except for a
# throwaway signed copy of /bin/echo in a temp dir. Run it once on a new or
# migrated machine, before the first release from it.
#
# Checks: fastlane/.env + the key files it points to · App Store Connect and
# Google Play API access · Apple intermediate CAs in the keychain · every
# signing identity the release needs is VALID · a real codesign works.
#
# Why the intermediate-CA check exists: on a migrated Mac all five OKDII certs
# and their private keys were in the login keychain, yet `find-identity -v`
# said 0 valid and codesign failed with "unable to build chain to self-signed
# root" / errSecInternalComponent. Only the long-expired WWDR G1 was present;
# WWDR G3 and Developer ID G2 were missing. The fix is below.
set -uo pipefail
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
cd "$ROOT"

FAIL=0
pass() { printf '  \033[32mPASS\033[0m  %s\n' "$1"; }
fail() { printf '  \033[31mFAIL\033[0m  %s\n' "$1"; FAIL=1; }
head_() { printf '\n\033[1m%s\033[0m\n' "$1"; }
TEAM="OKDII SOLUTIONS (LAKGQXBNH6)"

head_ "Credentials (fastlane/.env)"
if [ -f fastlane/.env ]; then
  pass "fastlane/.env present"
  set -a; . fastlane/.env; set +a
  for v in ASC_KEY_ID ASC_ISSUER_ID ASC_KEY_PATH PLAY_JSON_KEY; do
    [ -n "${!v:-}" ] && pass "$v set" || fail "$v empty in fastlane/.env"
  done
  for f in "${ASC_KEY_PATH:-}" "${PLAY_JSON_KEY:-}" ~/keystores/balaudeck-mas.provisionprofile \
           ~/keystores/balaudeck-upload.jks ~/keystores/balaudeck-updater.key; do
    p="$(eval echo "$f")"
    [ -f "$p" ] && pass "file $p" || fail "missing $p"
  done
else
  fail "fastlane/.env missing — copy fastlane/.env.example (keys live in ~/keystores)"
fi

head_ "Store API access (read-only)"
export LANG=en_US.UTF-8 LC_ALL=en_US.UTF-8 FASTLANE_SKIP_UPDATE_CHECK=1
if [ "$FAIL" = 0 ]; then
  out="$(./scripts/store-status.sh 2>&1)"
  case "$out" in *"App Store Connect — "*) pass "App Store Connect API key works" ;; *) fail "App Store Connect: $(printf '%s' "$out" | tail -2)" ;; esac
  case "$out" in *"Google Play — "*"production"*) pass "Google Play service account works" ;; *) fail "Google Play: $(printf '%s' "$out" | tail -2)" ;; esac
else
  fail "skipped — fix credentials first"
fi

head_ "Apple intermediate certificates"
certs="$(security find-certificate -a -Z 2>/dev/null)"
case "$certs" in *06EC06599F4ED0027CC58956B4D3AC1255114F35*) pass "Apple WWDR CA G3" ;;
  *) fail "Apple WWDR CA G3 missing — curl -fsSLo ~/Downloads/AppleWWDRCAG3.cer https://www.apple.com/certificateauthority/AppleWWDRCAG3.cer && open ~/Downloads/AppleWWDRCAG3.cer (login keychain)" ;; esac
devid_ca="$(security find-certificate -a -c "Developer ID Certification Authority" -p 2>/dev/null | openssl x509 -noout -subject 2>/dev/null)"
case "$devid_ca" in *G2*) pass "Developer ID CA G2" ;;
  *) fail "Developer ID CA G2 missing — curl -fsSLo ~/Downloads/DeveloperIDG2CA.cer https://www.apple.com/certificateauthority/DeveloperIDG2CA.cer && open ~/Downloads/DeveloperIDG2CA.cer (login keychain)" ;; esac

head_ "Signing identities (must be VALID, not just present)"
ids="$(security find-identity -v 2>/dev/null)"
for id in "Developer ID Application: $TEAM" "3rd Party Mac Developer Application: $TEAM" \
          "3rd Party Mac Developer Installer: $TEAM" "Apple Distribution: $TEAM"; do
  case "$ids" in *"\"$id\""*) pass "$id" ;; *) fail "$id not valid (missing cert/key, or intermediate CA above)" ;; esac
done

head_ "Real codesign"
# codesign blocks forever on a GUI "codesign wants to access key" prompt, so
# give it 60s. Answer that prompt with "Always Allow" once per machine, or every
# build stalls at the same spot.
tmp="$(mktemp -d)"; cp /bin/echo "$tmp/echo"
codesign -f -s "Developer ID Application: $TEAM" "$tmp/echo" >"$tmp/log" 2>&1 &
cs=$!
for _ in $(seq 60); do kill -0 "$cs" 2>/dev/null || break; sleep 1; done
if kill -0 "$cs" 2>/dev/null; then
  kill "$cs" 2>/dev/null
  fail "codesign waited 60s — answer the keychain prompt on screen with \"Always Allow\" and rerun"
elif wait "$cs" && codesign --verify --strict "$tmp/echo" 2>/dev/null; then
  pass "codesign with Developer ID works"
else
  fail "codesign failed: $(tail -1 "$tmp/log") — if errSecInternalComponent, unlock the login keychain"
fi
rm -rf "$tmp"

echo
[ "$FAIL" = 0 ] && printf '\033[32m  THIS MAC IS READY TO BUILD AND SHIP\033[0m\n' || printf '\033[31m  NOT READY — fix the FAILs above\033[0m\n'
exit "$FAIL"
