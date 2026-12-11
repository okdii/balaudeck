//! Supporter app icons — a cosmetic thank-you (see src/supporter.ts). The
//! frontend decides who may pick one; this module only switches the icon.
//!
//! - Android: launcher <activity-alias> per icon, toggled by AppIcon.kt (JNI).
//! - iOS: UIApplication.setAlternateIconName (AppIcon-<Id> asset catalogs).
//! - macOS: the Dock icon while the app runs (NSApp.applicationIconImage);
//!   Finder keeps the bundle icon — the signed bundle is never modified. The
//!   frontend re-applies the choice on every launch.
//! - Windows/Linux: the window/taskbar icon, also re-applied on launch.
//!
//! Assets come from scripts/app-icons/build.sh.

/// Order matters: the index is the Android alias index in AppIcon.kt.
pub const ICON_IDS: [&str; 5] = ["default", "gold", "midnight", "light", "mono"];

fn check(id: &str) -> Result<usize, String> {
    ICON_IDS.iter().position(|i| *i == id).ok_or_else(|| format!("unknown app icon: {id}"))
}

#[cfg(desktop)]
fn desktop_png(id: &str) -> Option<&'static [u8]> {
    Some(match id {
        "gold" => include_bytes!("../icons/variants/gold.png"),
        "midnight" => include_bytes!("../icons/variants/midnight.png"),
        "light" => include_bytes!("../icons/variants/light.png"),
        "mono" => include_bytes!("../icons/variants/mono.png"),
        _ => return None,
    })
}

#[cfg(target_os = "ios")]
fn ios_name(id: &str) -> Option<String> {
    if id == "default" {
        return None;
    }
    let mut c = id.chars();
    let first = c.next().map(|f| f.to_ascii_uppercase()).unwrap_or_default();
    Some(format!("AppIcon-{first}{}", c.as_str()))
}

/// Run `f` on the main thread (UIKit/AppKit) and wait for its result.
#[cfg(any(target_os = "ios", target_os = "macos"))]
fn on_main<T: Send + 'static>(
    app: &tauri::AppHandle,
    f: impl FnOnce() -> T + Send + 'static,
) -> Result<T, String> {
    let (tx, rx) = std::sync::mpsc::channel();
    app.run_on_main_thread(move || {
        let _ = tx.send(f());
    })
    .map_err(|e| e.to_string())?;
    rx.recv().map_err(|e| e.to_string())
}

/// Which icon the OS currently shows. Mobile only (the OS remembers it);
/// desktop returns None — the frontend's saved choice is the truth there.
#[tauri::command]
pub async fn app_icon_get(app: tauri::AppHandle) -> Result<Option<String>, String> {
    let _ = &app;
    #[cfg(target_os = "android")]
    {
        let i = crate::profiles::android_secrets::appicon_current()?;
        return Ok(ICON_IDS.get(i as usize).map(|s| s.to_string()));
    }
    #[cfg(target_os = "ios")]
    {
        let name = on_main(&app, || unsafe {
            use objc2::rc::Retained;
            use objc2::runtime::AnyObject;
            use objc2::{class, msg_send};
            use objc2_foundation::NSString;
            let ui: *mut AnyObject = msg_send![class!(UIApplication), sharedApplication];
            let name: Option<Retained<NSString>> = msg_send![ui, alternateIconName];
            name.map(|n| n.to_string())
        })?;
        let id = match name {
            None => "default".to_string(),
            Some(n) => n.trim_start_matches("AppIcon-").to_ascii_lowercase(),
        };
        return Ok(Some(id));
    }
    #[allow(unreachable_code)]
    Ok(None)
}

/// Switch the app icon. On Android the launcher may take a moment to refresh
/// (and some launchers restart the app); iOS shows its own confirmation alert.
#[tauri::command]
pub async fn app_icon_set(app: tauri::AppHandle, id: String) -> Result<(), String> {
    let index = check(&id)?;
    let _ = (&app, index);
    #[cfg(target_os = "android")]
    {
        return match crate::profiles::android_secrets::appicon_set(index as i32)? {
            1 => Ok(()),
            _ => Err("couldn't switch the launcher icon".into()),
        };
    }
    #[cfg(target_os = "ios")]
    {
        let name = ios_name(&id);
        return on_main(&app, move || unsafe {
            use objc2::runtime::{AnyObject, Bool};
            use objc2::{class, msg_send};
            use objc2_foundation::NSString;
            let ui: *mut AnyObject = msg_send![class!(UIApplication), sharedApplication];
            let supported: Bool = msg_send![ui, supportsAlternateIcons];
            if !supported.as_bool() {
                return Err("this device doesn't support alternate icons".to_string());
            }
            let ns = name.as_deref().map(NSString::from_str);
            let handler: Option<&block2::DynBlock<dyn Fn(*mut AnyObject)>> = None;
            let _: () = msg_send![ui, setAlternateIconName: ns.as_deref(), completionHandler: handler];
            Ok(())
        })?;
    }
    #[cfg(target_os = "macos")]
    {
        let png = desktop_png(&id);
        return on_main(&app, move || unsafe {
            use objc2::rc::{Allocated, Retained};
            use objc2::runtime::AnyObject;
            use objc2::{class, msg_send};
            use objc2_foundation::NSData;
            let nsapp: *mut AnyObject = msg_send![class!(NSApplication), sharedApplication];
            match png {
                // nil restores the bundle's own icon.
                None => {
                    let none: Option<&AnyObject> = None;
                    let _: () = msg_send![nsapp, setApplicationIconImage: none];
                }
                Some(bytes) => {
                    let data = NSData::with_bytes(bytes);
                    let alloc: Allocated<AnyObject> = msg_send![class!(NSImage), alloc];
                    let img: Option<Retained<AnyObject>> = msg_send![alloc, initWithData: &*data];
                    let img = img.ok_or("couldn't decode the icon")?;
                    let _: () = msg_send![nsapp, setApplicationIconImage: &*img];
                }
            }
            Ok::<(), String>(())
        })?;
    }
    #[cfg(all(desktop, not(target_os = "macos")))]
    {
        use tauri::Manager;
        let icon = match desktop_png(&id) {
            Some(bytes) => tauri::image::Image::from_bytes(bytes).map_err(|e| e.to_string())?,
            None => app.default_window_icon().cloned().ok_or("no default icon")?,
        };
        for w in app.webview_windows().values() {
            w.set_icon(icon.clone()).map_err(|e| e.to_string())?;
        }
        return Ok(());
    }
    #[allow(unreachable_code)]
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn ids_are_known() {
        assert_eq!(check("default"), Ok(0));
        assert_eq!(check("mono"), Ok(4));
        assert!(check("../etc").is_err());
    }
}
