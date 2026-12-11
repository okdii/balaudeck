# Releasing BalauDeck

Four channels ship from this repo: **GitHub** (direct download + self-updater),
**Mac App Store**, **iOS App Store**, **Google Play**.

Every checkbox below is enforced by `scripts/release-check.sh`. Run it — reading
this file and nodding is how the last four bugs shipped. Each check exists
because it has already let a broken release reach users at least once; the
incidents are listed at the bottom so nobody "cleans up" a check that looks
paranoid.

The gate blocks on failure. **If a check fails, do not release.** If you think a
check is wrong, prove it against ground truth first — half the failures during
its own development were the *check* being broken, not the build.

---

## New or migrated Mac — run once before the first release from it

```bash
./scripts/machine-check.sh
```

Checks `fastlane/.env` and the key files in `~/keystores`, App Store Connect and
Play API access, the Apple intermediate CAs, that every signing identity is
**valid** (not merely present), and a real `codesign`. A migrated Mac had all
certs and keys yet signed nothing until WWDR G3 + Developer ID G2 were imported;
the script prints the exact fix. Answer the first "codesign wants to access
key" prompt with **Always Allow**.

## 0. Decide the version

Patch bump for fixes; the Android **versionCode** must always increase
(`0.3.4` → `3004`). Check what each channel actually last shipped, because they
diverge — a version live on Play may never have shipped on Apple:

```bash
fastlane ios appstatus      # iOS + macOS: version, state, ATTACHED BUILD
fastlane android tracks     # Play: version, status, what's-new text
gh release list --limit 3   # GitHub
```

Or all channels in one read-only view (adds the updater's `latest.json`):

```bash
./scripts/store-status.sh
```

## 1. Bump every version source (6 files + 2 Fastfile constants)

```
package.json + package-lock.json          npm version <v> --no-git-tag-version
src-tauri/Cargo.toml + Cargo.lock         (balaudeck crate)
src-tauri/tauri.conf.json
src-tauri/gen/apple/project.yml           CFBundleShortVersionString + CFBundleVersion
src-tauri/gen/apple/balaudeck_iOS/Info.plist   (both strings)
src-tauri/gen/android/app/tauri.properties     versionName + versionCode ← must increase
fastlane/Fastfile                         MAC_VERSION + submit_now's default ver
```

## 2. Write release notes — **one per channel, and they differ**

- [ ] `fastlane/metadata-mac/en-US/release_notes.txt` — macOS
- [ ] `fastlane/metadata/android/en-US/changelogs/<versionCode>.txt` — Play
- [ ] the `notes` heredoc in `submit_now` (fastlane/Fastfile) — iOS

Don't copy one text into all three. If macOS never shipped the last version, its
notes must still list those features. A MAS-only fix belongs only in the macOS
notes.

## 3. Preflight — **blocks the release**

```bash
./scripts/release-check.sh preflight
```

Verifies: all 6 version sources agree · versionCode beats what's live on Play ·
notes exist for every channel · tree clean, pushed, authored `abukamila`, no
throwaway lanes · OAuth client present locally **and** as CI secrets · the
store-build flag compiles the update pill in for store builds and out for the
direct download.

## 4. Commit + tag

```bash
git -c user.name='abukamila' -c user.email='abukamila@users.noreply.github.com' commit
git push origin main && git tag v<version> && git push origin v<version>
```

CI builds the **tag**, so unpushed work silently doesn't ship. No
`Co-Authored-By` trailer.

## 5. Build + verify each artifact — **before uploading anything**

```bash
./scripts/mas-build.sh                 && ./scripts/release-check.sh artifact mac
fastlane ios build                     && ./scripts/release-check.sh artifact ios
fastlane android build                 && ./scripts/release-check.sh artifact android
```

Each checks freshness (the artifact paths persist across releases — a failed
export leaves the *previous* version sitting there and fastlane will happily
upload it), the version inside the artifact, signing, and that the OAuth client
is really baked in.

## 6. Upload + submit

```bash
fastlane ios masupload                             # macOS pkg
fastlane ios massubmit                             # pinned to MAC_VERSION
fastlane ios beta && fastlane ios submit_now v:<v> # iOS
fastlane android production status:completed       # Play (uploads the changelog)
```

## 7. Verify what actually shipped — **the release is not done until this passes**

```bash
./scripts/release-check.sh submitted          # attached build == version?
./scripts/release-check.sh artifact github    # OAuth baked in the published .dmg?
fastlane android tracks                       # is the what's-new really there?
```

Then publish GitHub (the draft is deliberate — a tag never auto-publishes):

```bash
gh release edit v<version> --draft=false --latest
curl -sL https://github.com/okdii/balaudeck/releases/latest/download/latest.json
# ^ must report the new version: this is what the desktop self-updater serves
```

## 8. Clean up

Throwaway diagnostic lanes (`cancelreview`, `macbuilds`, `*draft`) must not be
committed: `git checkout fastlane/Fastfile fastlane/README.md`.

---

## Why each check exists

Every one of these shipped. None were caught by a human reading a log.

| Check | The incident |
|---|---|
| OAuth client baked | **0.3.1 + 0.3.2 reached the Mac App Store with Google Drive sync dead.** `mas-build.sh` only *warned* when the client was missing and the warning scrolled past. It now hard-fails and greps the built binary. `option_env!` bakes at compile time, so a stale object file ships the old empty value — `build.rs` declares `rerun-if-env-changed` for exactly that. |
| Play changelog exists | **0.3.2 went live on Play with an empty "What's new".** Every supply lane passed `skip_upload_changelogs`, and the notes were gitignored along with the screenshots, so `3002.txt` was never in git and never reached anyone. |
| Store-build flag | **The store-update pill never worked on iOS or Play.** `BALAUDECK_STORE_BUILD` was only ever set by `mas-build.sh`, so `storeUpdateEnabled` was false and vite dead-code-eliminated the whole check — on the two platforms the feature was written for. |
| Attached build == version | **macOS 0.3.4 went into review with the 0.3.3 binary.** deliver attaches "the newest VALID build" and the just-uploaded pkg was still processing. Every log line said success. `massubmit` now pins `app_version`/`build_number`; `appstatus` prints the attachment and flags a mismatch. |
| Artifact freshness | `IPA_PATH`/`MAC_PKG`/`AAB_PATH` persist across releases. A failed export leaves the previous version there; fastlane uploads it without complaint. |
| One `latest.json` writer | **v0.8.5's draft had no `latest.json`, so the desktop updater would never have offered it.** Every tauri-action matrix job downloaded, merged and re-uploaded `latest.json`; macOS and Windows raced, one deleted it to replace it and the other died on "Not Found". The matrix now runs with `includeUpdaterJson: false` and the `updater-json` job writes it once (`scripts/latest-json.py`), failing if any platform's `.sig` is missing or for another version. |
| Version sources agree | Six files plus two Fastfile constants. Any one left behind ships a mislabelled build. |

## Verifying a build: two traps that produce false results

Both bit during the 0.3.3 audit and cost real time.

1. **Always run a control.** Grep for something that *must* be present (the
   deep-link client id is in every binary). If the control reads 0, your
   **method** is broken, not the build. A `.msi` payload is MSZip-compressed, so
   `strings` on the raw installer finds nothing — extract it with `7z x` first.
2. **The shared project number `1026513342801-` is a false positive.** The
   iOS/Android client ids live in `tauri.conf.json` deep-link schemes, so they're
   in *every* binary. Match the full desktop id, or count `GOCSPX`.
3. **Don't grep the binary for frontend strings** — Tauri compresses the embedded
   frontend. Build `dist/` and grep that instead.

## macOS Gatekeeper — Developer ID signing + notarization

The GitHub `.dmg` was ad-hoc signed until 0.3.5, so Gatekeeper blocked it with
*"Apple could not verify… Move to Trash"* (macOS 15 removed the right-click →
Open escape hatch). The workflow now signs with a **Developer ID Application**
cert and notarizes. This is separate from the Mac App Store build (Apple signs
that) and does nothing for Windows SmartScreen (a different cert).

Five repo secrets drive it (`gh secret set … --repo okdii/balaudeck`):

| Secret | What | Sensitive? |
|---|---|---|
| `APPLE_CERTIFICATE` | base64 of the Developer ID `.p12` | yes — pipe from a file |
| `APPLE_CERTIFICATE_PASSWORD` | the `.p12` export password | yes |
| `APPLE_API_KEY_ID` | ASC key id (e.g. `S6PWV547D6`) | no |
| `APPLE_API_ISSUER` | ASC issuer UUID | no |
| `APPLE_API_KEY_P8_BASE64` | base64 of the ASC `AuthKey_*.p8` | yes — pipe from a file |

The `.p8` doubles as the notarytool credential — the same key fastlane already
uses. The cert must be created by the **Account Holder** at
developer.apple.com → Certificates → Developer ID Application (the ASC API
forbids it: *"can only be performed by the Account Holder"*). Generate the CSR
locally so the private key never leaves the machine, upload it, download the
`.cer`, then `openssl pkcs12` it with the key into the `.p12`.

Verify a published build actually cleared Gatekeeper:
```bash
hdiutil attach BalauDeck_<v>_aarch64.dmg -mountpoint /tmp/v
spctl -a -vvv -t exec /tmp/v/BalauDeck.app     # want: accepted, source=Notarized Developer ID
xcrun stapler validate /tmp/v/BalauDeck.app    # want: The validate action worked
```

The chain was proven end-to-end with a **local** notarized build on 2026-07-18
(`--config` Developer ID identity + `APPLE_API_*`): the `.app` came out
`spctl: accepted / source=Notarized Developer ID`, stapled. Two gotchas from that:
- `bundle_dmg.sh` fails (`error running bundle_dmg.sh`) in a **headless/background
  shell** — it drives Finder via AppleScript for the window layout. Nothing to do
  with signing; the CI runner has a GUI session and builds the dmg fine (every
  release since 0.3.0 has). Run a local signed build from a real Terminal, or just
  wrap the notarized `.app` with `hdiutil create`.
- `stapler staple` on a dmg fails with **Error 65** unless that dmg was itself
  submitted to notarytool — notarizing the `.app` alone doesn't cover its wrapper.
  tauri-bundler notarizes the dmg in CI; a hand-rolled dmg needs its own
  `notarytool submit` then `stapler staple`.

## Things that cannot be fixed

- **Local terminals can't work in the Mac App Store build.** The sandbox allows
  `/dev/ptmx` but gates the PTY slave behind a `com.apple.sandbox.pty` extension
  only a broker like Terminal.app can issue, so `openpty()` returns EPERM. No
  entitlement lifts it — see `/System/Library/Sandbox/Profiles/application.sb`.
  The tab is hidden in store builds. SSH is unaffected (a socket, not a tty).
- **Secrets are never committed.** The repo is public and Google auto-disables
  leaked client secrets. They live in `~/Library/Application Support/com.okdii.balaudeck/gdrive_client.json`
  and in CI secrets, and are only ever counted, never printed.
