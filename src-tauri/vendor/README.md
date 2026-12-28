# Vendored crates

## mysql_async 0.37.1

Copied from crates.io (0.37.0, then upstream 0.37.1's only change applied:
`src/queryable/stmt.rs` + the `arc-swap` dependency — it fixes a
use-after-free in the prepared-statement column cache, blackbeam/mysql_async#406;
0.37.0 is yanked) and patched (search for "BalauDeck patch"):

- `src/conn/mod.rs`: the `sha256_password` authentication plugin. Upstream
  added it in blackbeam/mysql_async#397 (Aug 2026), not in a release yet.
- `src/io/tls/rustls_io.rs`: `skip_domain_validation` (our "verify-ca" mode)
  matched rustls' error text, which rustls 0.23 changed, so it never applied.

Drop this copy and the `[patch.crates-io]` entry in `src-tauri/Cargo.toml`
once a released mysql_async has both fixes.

## vnc-rs 0.6.1

Copied from crates.io and patched (search for "BalauDeck patch"):

- `src/config.rs`: Tight JPEG quality-level and compression-level
  pseudo-encodings (`VncEncoding::quality_level` / `compress_level`). Without
  a quality level a server never sends JPEG, so video and photos travel as
  lossless zlib — several times the data.
- `src/client/connection.rs`: the decoder's output channel holds 64 events, not
  2, so the decoder doesn't stall on every hand-over to the client.
- `src/config.rs`, `src/event.rs`, `src/client/{connection,messages}.rs`: QEMU
  Extended Key Event (`X11Event::ExtendedKeyEvent`,
  `VncClient::takes_key_positions`), to send key positions instead of characters.

Drop this copy and its `[patch.crates-io]` entry once a released vnc-rs offers
all three.
