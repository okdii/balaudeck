//! Crash log: records why the app went down, so a report like "it just closed"
//! comes with a cause. Release builds on Windows have no console, so without
//! this a panic or a stack overflow leaves no trace at all.
//!
//! - Every Rust panic (any thread) is appended to `crash.log` in the app's log
//!   folder, with version, OS, thread, location and a backtrace.
//! - Windows release builds also point the process's stderr at that file: the
//!   standard library prints "thread '…' has overflowed its stack" and abort
//!   messages there, which no panic hook sees.
//!
//! Folder (Tauri's app_log_dir): Windows `%LOCALAPPDATA%\com.okdii.balaudeck\logs`,
//! macOS `~/Library/Logs/com.okdii.balaudeck`, Linux `~/.local/share/com.okdii.balaudeck/logs`.
//! Nothing is sent anywhere; the user opens the file from About.

use std::fs::{self, OpenOptions};
use std::io::Write;
use std::path::PathBuf;
use std::sync::OnceLock;
use tauri::{AppHandle, Manager};

static PATH: OnceLock<PathBuf> = OnceLock::new();
/// Keep the log small: past this size it is moved to crash.old.log on launch.
const MAX_BYTES: u64 = 512 * 1024;

pub fn install(app: &AppHandle) {
    let Ok(dir) = app.path().app_log_dir() else { return };
    if fs::create_dir_all(&dir).is_err() {
        return;
    }
    let path = dir.join("crash.log");
    if fs::metadata(&path).is_ok_and(|m| m.len() > MAX_BYTES) {
        let _ = fs::rename(&path, dir.join("crash.old.log"));
    }
    install_at(path);
}

fn install_at(path: PathBuf) {
    #[cfg(all(windows, not(debug_assertions)))]
    redirect_stderr(&path);
    let _ = PATH.set(path);

    let prev = std::panic::take_hook();
    std::panic::set_hook(Box::new(move |info| {
        let thread = std::thread::current();
        let msg = info
            .payload()
            .downcast_ref::<&str>()
            .map(|s| s.to_string())
            .or_else(|| info.payload().downcast_ref::<String>().cloned())
            .unwrap_or_else(|| "(non-string panic payload)".into());
        let loc = info.location().map(|l| format!("{}:{}", l.file(), l.line())).unwrap_or_default();
        let entry = format!(
            "\n=== {} · BalauDeck {} · {} {} ===\npanic in thread '{}' at {loc}\n{msg}\n{}\n",
            chrono::Local::now().format("%Y-%m-%d %H:%M:%S %z"),
            env!("CARGO_PKG_VERSION"),
            std::env::consts::OS,
            std::env::consts::ARCH,
            thread.name().unwrap_or("<unnamed>"),
            std::backtrace::Backtrace::force_capture(),
        );
        append(&entry);
        // On Windows release stderr IS the log file, so the default hook would
        // write the same panic twice; elsewhere it still prints to the terminal.
        if !cfg!(all(windows, not(debug_assertions))) {
            prev(info);
        }
    }));
}

fn append(text: &str) {
    if let Some(p) = PATH.get() {
        if let Ok(mut f) = OpenOptions::new().create(true).append(true).open(p) {
            let _ = f.write_all(text.as_bytes());
        }
    }
}

#[cfg(all(windows, not(debug_assertions)))]
fn redirect_stderr(path: &std::path::Path) {
    use std::os::windows::io::IntoRawHandle;
    use windows_sys::Win32::System::Console::{SetStdHandle, STD_ERROR_HANDLE};
    if let Ok(f) = OpenOptions::new().create(true).append(true).open(path) {
        // The handle is leaked on purpose: stderr must stay valid for the
        // process's whole life (std writes to GetStdHandle on every call).
        let h = f.into_raw_handle();
        unsafe {
            SetStdHandle(STD_ERROR_HANDLE, h as _);
        }
    }
}

#[derive(serde::Serialize)]
pub struct CrashLogInfo {
    path: String,
    /// Size in bytes; 0 when there is no log yet (nothing has crashed).
    size: u64,
}

#[tauri::command]
pub fn crash_log_info() -> Option<CrashLogInfo> {
    let p = PATH.get()?;
    let size = fs::metadata(p).map(|m| m.len()).unwrap_or(0);
    Some(CrashLogInfo { path: p.to_string_lossy().into_owned(), size })
}

/// Most recent part of crash.log (the last `MAX_READ` bytes) for Settings → Crash log.
#[tauri::command]
pub fn crash_log_read() -> String {
    const MAX_READ: usize = 256 * 1024;
    let Some(bytes) = PATH.get().and_then(|p| fs::read(p).ok()) else { return String::new() };
    let start = bytes.len().saturating_sub(MAX_READ);
    let text = String::from_utf8_lossy(&bytes[start..]).into_owned();
    if start > 0 {
        format!("… (earlier entries trimmed)\n{text}")
    } else {
        text
    }
}

/// Empty crash.log (and drop crash.old.log). Truncates rather than deletes: on
/// Windows stderr keeps the file open for the life of the process.
#[tauri::command]
pub fn crash_log_clear() -> Result<(), String> {
    let p = PATH.get().ok_or("No crash log on this device.")?;
    if p.exists() {
        OpenOptions::new().write(true).truncate(true).open(p).map_err(|e| e.to_string())?;
    }
    if let Some(dir) = p.parent() {
        let _ = fs::remove_file(dir.join("crash.old.log"));
    }
    Ok(())
}

/// Show crash.log in Explorer / Finder.
#[tauri::command]
pub fn crash_log_reveal(app: AppHandle) -> Result<(), String> {
    let p = PATH.get().ok_or("No crash log on this device.")?;
    if !p.exists() {
        return Err("No crash has been logged.".into());
    }
    #[cfg(desktop)]
    {
        use tauri_plugin_opener::OpenerExt;
        app.opener().reveal_item_in_dir(p).map_err(|e| e.to_string())
    }
    #[cfg(mobile)]
    {
        let _ = app;
        Err("Opening the log folder isn't supported on this device.".into())
    }
}

#[cfg(test)]
mod tests {
    #[test]
    fn panic_is_written_to_the_log() {
        let p = std::env::temp_dir().join(format!("bd-crash-{}.log", std::process::id()));
        let _ = std::fs::remove_file(&p);
        super::install_at(p.clone());
        let r = std::thread::Builder::new()
            .name("db-worker".into())
            .spawn(|| panic!("boom from test"))
            .unwrap()
            .join();
        assert!(r.is_err());
        let log = std::fs::read_to_string(&p).unwrap();
        let _ = std::fs::remove_file(&p);
        assert!(log.contains("boom from test"), "{log}");
        assert!(log.contains("thread 'db-worker'"), "{log}");
        assert!(log.contains(env!("CARGO_PKG_VERSION")), "{log}");
    }
}
