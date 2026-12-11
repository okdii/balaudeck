//! One place that makes reqwest clients, so every HTTPS call (HTTP API, OAuth
//! token requests, AI assistant, Google Drive, store-update check) trusts the
//! same roots on every platform.
//!
//! reqwest 0.13's default verifier is rustls-platform-verifier. On Android it
//! needs JNI initialisation plus a Kotlin component, and it cannot add a
//! collection's own CA certificate. So we keep what reqwest 0.12 did: Mozilla's
//! root store (webpki-root-certs) plus any CAs the user pastes, verified by
//! rustls on the ring provider.

use once_cell::sync::Lazy;

static ROOTS: Lazy<Vec<reqwest::Certificate>> = Lazy::new(|| {
    webpki_root_certs::TLS_SERVER_ROOT_CERTS
        .iter()
        .filter_map(|c| reqwest::Certificate::from_der(c).ok())
        .collect()
});

/// A client builder that trusts Mozilla's roots. Add more with
/// `tls_certs_merge` (see `http_auth::TlsCfg::apply`).
pub fn builder() -> reqwest::ClientBuilder {
    // reqwest uses the process-wide provider; lib.rs installs ring at startup,
    // this covers tests and anything that runs earlier.
    let _ = rustls::crypto::ring::default_provider().install_default();
    reqwest::Client::builder().tls_certs_only(ROOTS.iter().cloned())
}

#[cfg(test)]
mod tests {
    #[test]
    fn roots_load_and_client_builds() {
        assert!(super::ROOTS.len() > 100, "only {} roots", super::ROOTS.len());
        super::builder().build().unwrap();
    }
}
