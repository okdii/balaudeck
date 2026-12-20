//! Remote Desktop audio: the server's sound played on this device.
//!
//! IronRDP's RDPSND static channel with its cpal playback backend (CoreAudio on
//! macOS/iOS, WASAPI on Windows, ALSA on Linux, AAudio on Android). Built without
//! the Opus codec (which needs cmake and a C toolchain on every target), so the
//! server falls back to PCM — more bandwidth, no extra native code.
//!
//! Windows only starts audio redirection when the client also offers the device
//! redirection channel (RDPDR), as mstsc and FreeRDP do; rdp.rs turns on
//! IronRDP's no-op RDPDR alongside this channel.
//!
//! The backend is wrapped in [`Probe`], which reports what the server offered,
//! what we accepted and whether sound arrived as `audio` events, so a silent
//! session can be told apart: no RDPSND traffic at all, no playable format, or
//! audio arriving but not heard (device side).

use std::borrow::Cow;
use std::sync::atomic::{AtomicU32, Ordering};
use std::sync::Arc;
use std::time::{Duration, Instant};

use ironrdp_client::config::ConfigBuilder;
use ironrdp_rdpsnd::client::RdpsndClientHandler;
use ironrdp_rdpsnd::pdu::{AudioFormat, AudioFormatFlags, PitchPdu, VolumePdu};
use ironrdp_rdpsnd_native::cpal::RdpsndBackend;
use serde_json::json;
use tauri::ipc::Channel;

/// Add the RDPSND channel to a connection being configured.
///
/// `level` is the local volume (0–100 %), changed from the pane while the
/// session runs; it scales whatever level the remote session sets.
pub fn attach(builder: ConfigBuilder, events: Channel<serde_json::Value>, level: Arc<AtomicU32>) -> ConfigBuilder {
    #[cfg(target_os = "ios")]
    ios_session(&events);
    send(&events, "waiting", "Audio on: waiting for the server to start sound".into());
    builder.with_static_channel(move |_ps| {
        let origin = Instant::now();
        Some(
            ironrdp_rdpsnd::client::Rdpsnd::new(Box::new(Probe::new(events.clone(), level.clone())))
                // Wave Confirm timing: how long each block was held before playing.
                .with_clock(Box::new(move || origin.elapsed())),
        )
    })
}

fn send(events: &Channel<serde_json::Value>, stage: &str, text: String) {
    if std::env::var_os("BALAUDECK_RDP_AUDIO_TRACE").is_some() {
        eprintln!("[rdp audio] {stage}: {text}");
    }
    let _ = events.send(json!({ "type": "audio", "stage": stage, "text": text }));
}

fn describe(f: &AudioFormat) -> String {
    format!("{:?} {} ch {} Hz {}-bit", f.format, f.n_channels, f.n_samples_per_sec, f.bits_per_sample)
}

/// iOS: play through the `Playback` category and activate the session before
/// the first stream opens. Left at the default (`SoloAmbient`), remote audio is
/// muted by silent mode and stops when another app plays. Mixes with other
/// apps rather than interrupting them.
#[cfg(target_os = "ios")]
fn ios_session(events: &Channel<serde_json::Value>) {
    use objc2_avf_audio::{AVAudioSession, AVAudioSessionCategoryOptions, AVAudioSessionCategoryPlayback};
    // SAFETY: the shared session is a process-wide singleton; these calls are
    // documented as callable from any thread, and the category is a constant.
    let result = unsafe {
        let session = AVAudioSession::sharedInstance();
        match AVAudioSessionCategoryPlayback {
            Some(cat) => session
                .setCategory_withOptions_error(cat, AVAudioSessionCategoryOptions::MixWithOthers)
                .and_then(|()| session.setActive_error(true))
                .map_err(|e| e.localizedDescription().to_string()),
            None => Err("AVAudioSessionCategoryPlayback unavailable".into()),
        }
    };
    if let Err(e) = result {
        send(events, "error", format!("Couldn't set up the audio session: {e}"));
    }
}

/// The cpal backend, plus reports of what happens on the channel.
struct Probe {
    inner: RdpsndBackend,
    events: Channel<serde_json::Value>,
    waves: u64,
    bytes: u64,
    playing: Option<AudioFormat>,
    last_report: Instant,
    /// Local volume (0–100 %) and the value last applied to the backend.
    level: Arc<AtomicU32>,
    applied_level: u32,
    /// Last level the remote session asked for (full until it says otherwise).
    server_volume: (u16, u16),
}

impl std::fmt::Debug for Probe {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("Probe").field("inner", &self.inner).field("waves", &self.waves).finish()
    }
}

impl Probe {
    fn new(events: Channel<serde_json::Value>, level: Arc<AtomicU32>) -> Self {
        let mut probe = Self {
            inner: RdpsndBackend::new(),
            events,
            waves: 0,
            bytes: 0,
            playing: None,
            last_report: Instant::now(),
            level,
            applied_level: 100,
            server_volume: (0xFFFF, 0xFFFF),
        };
        probe.apply_level();
        probe
    }

    /// Pass the remote level, scaled by the local one, to the backend (which
    /// applies it to the samples, or to the audio session on Windows).
    fn apply_level(&mut self) {
        let pct = self.level.load(Ordering::Relaxed).min(100);
        self.applied_level = pct;
        let scale = |v: u16| u16::try_from(u32::from(v) * pct / 100).unwrap_or(u16::MAX);
        self.inner.set_volume(VolumePdu {
            volume_left: scale(self.server_volume.0),
            volume_right: scale(self.server_volume.1),
        });
    }
}

impl RdpsndClientHandler for Probe {
    fn get_flags(&self) -> AudioFormatFlags {
        self.inner.get_flags()
    }

    fn get_formats(&self) -> &[AudioFormat] {
        self.inner.get_formats()
    }

    fn choose_formats(&self, server_formats: &[AudioFormat]) -> Vec<AudioFormat> {
        let chosen = self.inner.choose_formats(server_formats);
        if chosen.is_empty() {
            let offered: Vec<String> = server_formats.iter().map(describe).collect();
            send(
                &self.events,
                "error",
                format!("No playable audio format among the {} the server offered: {}", offered.len(), offered.join(", ")),
            );
        } else {
            send(
                &self.events,
                "formats",
                format!(
                    "Server offered {} audio formats, {} playable (first: {})",
                    server_formats.len(),
                    chosen.len(),
                    describe(&chosen[0])
                ),
            );
        }
        chosen
    }

    fn wave(&mut self, format: &AudioFormat, ts: u32, data: Cow<'_, [u8]>) {
        if self.level.load(Ordering::Relaxed) != self.applied_level {
            self.apply_level();
        }
        self.waves += 1;
        self.bytes += data.len() as u64;
        if self.playing.as_ref() != Some(format) {
            self.playing = Some(format.clone());
            send(&self.events, "playing", format!("Receiving sound: {}", describe(format)));
        }
        self.inner.wave(format, ts, data);
        if self.last_report.elapsed() >= Duration::from_secs(5) {
            self.last_report = Instant::now();
            send(
                &self.events,
                "playing",
                format!(
                    "Receiving sound: {} · {} blocks, {} KB · buffered {} ms",
                    self.playing.as_ref().map(describe).unwrap_or_default(),
                    self.waves,
                    self.bytes / 1024,
                    self.inner.playback_latency().as_millis()
                ),
            );
        }
    }

    fn playback_latency(&self) -> Duration {
        self.inner.playback_latency()
    }

    fn set_volume(&mut self, volume: VolumePdu) {
        if volume.volume_left == 0 && volume.volume_right == 0 {
            send(&self.events, "muted", "The remote session set its volume to 0".into());
        }
        self.server_volume = (volume.volume_left, volume.volume_right);
        self.apply_level();
    }

    fn set_pitch(&mut self, pitch: PitchPdu) {
        self.inner.set_pitch(pitch);
    }

    fn close(&mut self) {
        self.inner.close();
    }
}
