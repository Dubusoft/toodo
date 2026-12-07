//! The one-time notice the first close of the main window shows: the app keeps running in the
//! tray, and how to quit it.

use std::fs;
use tauri::{AppHandle, Manager};
use tauri_plugin_notification::NotificationExt;

use crate::shell_texts;

/// The file in the app data directory that records the notice was shown.
const MARKER_FILE: &str = "close-to-tray-notice-shown";

/// Shows the notice the first time it is called, ever; best effort, so a failure only logs.
pub(crate) fn show_once(app: &AppHandle) {
    let dir = match app.path().app_data_dir() {
        Ok(dir) => dir,
        Err(err) => {
            log::warn!("close notice: no app data directory: {err}");
            return;
        }
    };
    let marker = dir.join(MARKER_FILE);
    if marker.exists() {
        return;
    }
    if let Err(err) = app
        .notification()
        .builder()
        .title("Toodo")
        .body(shell_texts::current(app).still_running)
        .show()
    {
        log::warn!("close notice: could not show the notification: {err}");
    }
    if let Err(err) = fs::create_dir_all(&dir).and_then(|()| fs::write(&marker, b"")) {
        log::warn!("close notice: could not record that it was shown: {err}");
    }
}
