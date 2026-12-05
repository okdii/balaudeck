//! Local file system side of the file panel's dual-pane view and folder sync:
//! list / mkdir / rename / delete on this device, plus setting a file's
//! modified time so a synced copy compares equal to its source next time.
//!
//! On iOS the browsable root is the app's Documents folder (what Files shows
//! under On My iPhone → BalauDeck); elsewhere it starts at the user's home.

use crate::sftp::SftpEntry;
use std::path::{Path, PathBuf};
use std::time::{Duration, UNIX_EPOCH};

fn secs(t: std::io::Result<std::time::SystemTime>) -> Option<u64> {
    t.ok().and_then(|t| t.duration_since(UNIX_EPOCH).ok()).map(|d| d.as_secs())
}

#[cfg(unix)]
fn mode_of(m: &std::fs::Metadata) -> u32 {
    use std::os::unix::fs::PermissionsExt;
    m.permissions().mode()
}
#[cfg(not(unix))]
fn mode_of(m: &std::fs::Metadata) -> u32 {
    let base = if m.is_dir() { 0o755 } else { 0o644 };
    if m.permissions().readonly() {
        base & !0o222
    } else {
        base
    }
}

fn home() -> PathBuf {
    #[cfg(target_os = "ios")]
    {
        if let Ok(h) = std::env::var("HOME") {
            let d = PathBuf::from(h).join("Documents");
            let _ = std::fs::create_dir_all(&d);
            return d;
        }
    }
    #[cfg(target_os = "android")]
    {
        if let Some(d) = dirs::document_dir().or_else(dirs::data_dir) {
            return d;
        }
    }
    dirs::home_dir().unwrap_or_else(|| PathBuf::from("/"))
}

#[tauri::command]
pub fn localfs_home() -> String {
    home().to_string_lossy().into_owned()
}

/// One folder's entries. Symlinks are followed for type/size (a link to a
/// folder lists as a folder); a dangling link shows as an empty file.
pub(crate) fn list(dir: &Path) -> Result<Vec<SftpEntry>, String> {
    let rd = std::fs::read_dir(dir).map_err(|e| format!("{}: {e}", dir.display()))?;
    let mut out = Vec::new();
    for ent in rd.flatten() {
        let name = ent.file_name().to_string_lossy().into_owned();
        let meta = match std::fs::metadata(ent.path()).or_else(|_| ent.metadata()) {
            Ok(m) => m,
            Err(_) => continue,
        };
        out.push(SftpEntry {
            name,
            is_dir: meta.is_dir(),
            size: if meta.is_dir() { 0 } else { meta.len() },
            mtime: secs(meta.modified()).unwrap_or(0),
            permissions: mode_of(&meta),
            created: secs(meta.created()),
        });
    }
    Ok(out)
}

#[tauri::command]
pub async fn localfs_list(path: String) -> Result<Vec<SftpEntry>, String> {
    tokio::task::spawn_blocking(move || list(Path::new(&path)))
        .await
        .map_err(|e| e.to_string())?
}

#[tauri::command]
pub async fn localfs_mkdir(path: String) -> Result<(), String> {
    tokio::fs::create_dir_all(&path).await.map_err(|e| format!("mkdir failed: {e}"))
}

#[tauri::command]
pub async fn localfs_rename(from: String, to: String) -> Result<(), String> {
    tokio::fs::rename(&from, &to).await.map_err(|e| format!("rename failed: {e}"))
}

#[tauri::command]
pub async fn localfs_remove(path: String, is_dir: bool) -> Result<(), String> {
    let r = if is_dir {
        tokio::fs::remove_dir_all(&path).await
    } else {
        tokio::fs::remove_file(&path).await
    };
    r.map_err(|e| format!("delete failed: {e}"))
}

pub(crate) fn set_mtime(path: &Path, mtime: u64) -> Result<(), String> {
    let f = std::fs::OpenOptions::new()
        .write(true)
        .open(path)
        .map_err(|e| format!("set time failed: {e}"))?;
    f.set_modified(UNIX_EPOCH + Duration::from_secs(mtime))
        .map_err(|e| format!("set time failed: {e}"))
}

/// Give a file the source's modified time (seconds since the epoch).
#[tauri::command]
pub async fn localfs_set_mtime(path: String, mtime: u64) -> Result<(), String> {
    tokio::task::spawn_blocking(move || set_mtime(Path::new(&path), mtime))
        .await
        .map_err(|e| e.to_string())?
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn list_and_set_mtime() {
        let dir = std::env::temp_dir().join(format!("bd-localfs-{}", std::process::id()));
        std::fs::create_dir_all(dir.join("sub")).unwrap();
        std::fs::write(dir.join("a.txt"), "hello").unwrap();
        set_mtime(&dir.join("a.txt"), 1_700_000_000).unwrap();
        let mut l = list(&dir).unwrap();
        l.sort_by(|a, b| a.name.cmp(&b.name));
        assert_eq!(l.len(), 2);
        assert_eq!((l[0].name.as_str(), l[0].is_dir, l[0].size, l[0].mtime), ("a.txt", false, 5, 1_700_000_000));
        assert_eq!((l[1].name.as_str(), l[1].is_dir), ("sub", true));
        std::fs::remove_dir_all(&dir).unwrap();
    }
}
