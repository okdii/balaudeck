#!/usr/bin/env python3
"""Build the desktop self-updater feed (latest.json) for a GitHub release.

    python3 scripts/latest-json.py <tag> <dir-with-.sig-files> <release-body-file> > latest.json

Why this exists: tauri-action writes latest.json from EVERY matrix job, each one
downloading, merging and re-uploading the same asset. The jobs finish close
together, so they race: in v0.8.5 one job deleted latest.json to replace it and
another then failed with "Not Found", leaving the release with no updater feed
at all. CI now runs tauri-action with uploadUpdaterJson: false and calls this
once, after every platform has uploaded its signatures.

Fails (exit 1) if any platform's signature is missing or is not for this
version, so a release can never publish a partial or stale feed.
"""
import base64
import datetime
import json
import os
import sys

REPO = "okdii/balaudeck"


def platforms(v: str) -> dict:
    # Same keys tauri-action has always written (see the v0.8.4 latest.json).
    appimage = f"BalauDeck_{v}_amd64.AppImage"
    msi = f"BalauDeck_{v}_x64_en-US.msi"
    app = "BalauDeck_aarch64.app.tar.gz"
    return {
        "linux-x86_64": appimage,
        "linux-x86_64-appimage": appimage,
        "linux-x86_64-deb": f"BalauDeck_{v}_amd64.deb",
        "linux-x86_64-rpm": f"BalauDeck-{v}-1.x86_64.rpm",
        "darwin-aarch64": app,
        "darwin-aarch64-app": app,
        "windows-x86_64": msi,
        "windows-x86_64-msi": msi,
        "windows-x86_64-nsis": f"BalauDeck_{v}_x64-setup.exe",
    }


def main() -> int:
    tag, sig_dir, body_file = sys.argv[1:4]
    v = tag.lstrip("v")
    base = f"https://github.com/{REPO}/releases/download/{tag}/"
    out, errors = {}, []
    for key, name in platforms(v).items():
        path = os.path.join(sig_dir, name + ".sig")
        if not os.path.exists(path):
            errors.append(f"{key}: {name}.sig is missing")
            continue
        sig = open(path).read().strip()
        try:
            decoded = base64.b64decode(sig).decode()
        except Exception as e:  # noqa: BLE001
            errors.append(f"{key}: {name}.sig is not a minisign signature ({e})")
            continue
        # The signed file name differs from the asset name on macOS
        # (BalauDeck.app.tar.gz), so check the version the signer recorded.
        if f"version:{v}" not in decoded:
            errors.append(f"{key}: {name}.sig is not for version {v}")
            continue
        out[key] = {"signature": sig, "url": base + name}
    if errors:
        print("latest.json NOT written:\n  " + "\n  ".join(errors), file=sys.stderr)
        return 1
    now = datetime.datetime.now(datetime.timezone.utc)
    feed = {
        "version": v,
        "notes": open(body_file).read().strip(),
        "pub_date": now.strftime("%Y-%m-%dT%H:%M:%S.") + f"{now.microsecond // 1000:03d}Z",
        "platforms": out,
    }
    json.dump(feed, sys.stdout, indent=2)
    print()
    return 0


if __name__ == "__main__":
    sys.exit(main())
