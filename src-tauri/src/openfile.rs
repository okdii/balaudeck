//! Files opened from Finder: a double-click on a `.balaudeck` file, or "Open
//! With" (macOS; the type is declared in tauri.macos.conf.json). They can arrive
//! before the window has loaded or while it is locked, so they wait here until
//! the frontend asks for them; `files://opened` tells it there is something new.

use serde::Serialize;
use std::path::PathBuf;
use std::sync::Mutex;
use tauri::State;

/// Far above any real drawing; keeps a wrong file from filling the memory.
const MAX_BYTES: u64 = 200 * 1024 * 1024;

#[derive(Default)]
pub struct OpenedState(Mutex<Vec<PathBuf>>);

#[derive(Serialize)]
pub struct OpenedFile {
    path: String,
    name: String,
    text: Option<String>,
    error: Option<String>,
}

fn is_ours(path: &std::path::Path) -> bool {
    path.extension().is_some_and(|e| e.eq_ignore_ascii_case("balaudeck") || e.eq_ignore_ascii_case("excalidraw"))
}

fn read(path: &std::path::Path) -> Result<String, String> {
    let size = std::fs::metadata(path).map_err(|e| e.to_string())?.len();
    if size > MAX_BYTES {
        return Err("The file is too large.".into());
    }
    std::fs::read_to_string(path).map_err(|e| e.to_string())
}

/// Remember files macOS asked the app to open.
#[cfg(target_os = "macos")]
pub fn opened(app: &tauri::AppHandle, paths: impl Iterator<Item = PathBuf>) {
    use tauri::{Emitter, Manager};
    let mut list: Vec<PathBuf> = paths.filter(|p| is_ours(p)).collect();
    if list.is_empty() {
        return;
    }
    app.state::<OpenedState>().0.lock().unwrap().append(&mut list);
    let _ = app.emit("files://opened", ());
}

/// The files waiting to be opened, each handed over once.
#[tauri::command]
pub fn opened_files_take(state: State<'_, OpenedState>) -> Vec<OpenedFile> {
    let list = std::mem::take(&mut *state.0.lock().unwrap());
    list.into_iter()
        .filter(|p| is_ours(p))
        .map(|p| {
            let r = read(&p);
            OpenedFile {
                path: p.to_string_lossy().into_owned(),
                name: p.file_stem().map(|s| s.to_string_lossy().into_owned()).unwrap_or_default(),
                text: r.as_ref().ok().cloned(),
                error: r.err(),
            }
        })
        .collect()
}
