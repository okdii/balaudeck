//! Remote Desktop audio: the server's sound played on this device.
//!
//! IronRDP's RDPSND static channel with its cpal playback backend (CoreAudio on
//! macOS/iOS, WASAPI on Windows, ALSA on Linux, AAudio on Android). Built without
//! the Opus codec (which needs cmake and a C toolchain on every target), so the
//! server falls back to PCM — more bandwidth, no extra native code.

use ironrdp_client::config::ConfigBuilder;

/// Add the RDPSND channel to a connection being configured.
pub fn attach(builder: ConfigBuilder) -> ConfigBuilder {
    builder.with_static_channel(|_ps| {
        Some(ironrdp_rdpsnd::client::Rdpsnd::new(Box::new(
            ironrdp_rdpsnd_native::cpal::RdpsndBackend::new(),
        )))
    })
}
