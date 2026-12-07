//! The texts the shell shows itself (tray menu, update notifications and prompt, first-close notice). The web app owns the
//! localization and sends them with `shell_set_texts`; the last ones are kept in the app config
//! dir so the next start already speaks that language before the page loads.

use std::fs;
use std::path::PathBuf;
use std::sync::{Mutex, PoisonError};

use serde::{Deserialize, Serialize};
use tauri::{AppHandle, Manager};

use crate::{tray, updater};

/// The file in the app config dir that keeps the last texts.
const FILE_NAME: &str = "shell-texts.json";

/// The placeholder in a template that stands for a version: the update's, or the running app's
/// in `up_to_date`.
const VERSION: &str = "{version}";

/// The shell's texts; any of them may be a template with a `{version}` placeholder.
/// A field missing from saved or sent texts keeps its English default.
#[derive(Clone, Debug, PartialEq, Eq, Deserialize, Serialize)]
#[serde(rename_all = "camelCase", default)]
pub struct ShellTexts {
    pub open: String,
    pub check_for_updates: String,
    pub quit: String,
    pub install_update: String,
    pub download_update: String,
    pub update_available: String,
    pub up_to_date: String,
    pub update_check_failed: String,
    pub install_update_prompt: String,
    pub install_and_restart: String,
    pub later: String,
    pub update_failed: String,
    pub still_running: String,
}

impl Default for ShellTexts {
    fn default() -> Self {
        Self {
            open: "Open Toodo".into(),
            check_for_updates: "Check for updates".into(),
            quit: "Quit".into(),
            install_update: "Install update {version}".into(),
            download_update: "Download update {version}".into(),
            update_available: "Toodo {version} is available".into(),
            up_to_date: "You're on the latest version ({version}).".into(),
            update_check_failed: "Couldn't check for updates. Try again later.".into(),
            install_update_prompt: "Install Toodo {version} and restart?".into(),
            install_and_restart: "Install and restart".into(),
            later: "Later".into(),
            update_failed: "Couldn't install the update. Try again later.".into(),
            still_running: "Toodo is still running in the menu bar or system tray. To quit, right-click its icon and choose Quit.".into(),
        }
    }
}

/// `template` with its `{version}` placeholder replaced by `version`.
pub fn fill(template: &str, version: &str) -> String {
    template.replace(VERSION, version)
}

/// The texts in use, managed so the tray and the updater read the latest.
pub struct ShellTextsState(Mutex<ShellTexts>);

impl ShellTextsState {
    fn set(&self, texts: ShellTexts) {
        *self.0.lock().unwrap_or_else(PoisonError::into_inner) = texts;
    }
}

/// The texts in use now.
pub fn current(app: &AppHandle) -> ShellTexts {
    app.state::<ShellTextsState>()
        .0
        .lock()
        .unwrap_or_else(PoisonError::into_inner)
        .clone()
}

/// Manages the last saved texts, or the English defaults when there are none or they are
/// unreadable. Call before anything that shows a text.
pub fn load(app: &AppHandle) {
    let texts = file_path(app)
        .and_then(|path| {
            fs::read_to_string(&path).map_err(|err| format!("{}: {err}", path.display()))
        })
        .and_then(|json| serde_json::from_str(&json).map_err(|err| err.to_string()));
    let texts = texts.unwrap_or_else(|err| {
        log::info!("shell texts: using the English defaults ({err})");
        ShellTexts::default()
    });
    app.manage(ShellTextsState(Mutex::new(texts)));
}

fn file_path(app: &AppHandle) -> Result<PathBuf, String> {
    app.path()
        .app_config_dir()
        .map(|dir| dir.join(FILE_NAME))
        .map_err(|err| format!("no config dir: {err}"))
}

fn persist(app: &AppHandle, texts: &ShellTexts) -> Result<(), String> {
    let path = file_path(app)?;
    if let Some(dir) = path.parent() {
        fs::create_dir_all(dir).map_err(|err| format!("{}: {err}", dir.display()))?;
    }
    let json = serde_json::to_string(texts).map_err(|err| err.to_string())?;
    fs::write(&path, json).map_err(|err| format!("{}: {err}", path.display()))
}

/// Switches the shell to the web app's texts: stores and saves them, then relabels the tray.
#[tauri::command]
pub fn shell_set_texts(app: AppHandle, texts: ShellTexts) -> Result<(), String> {
    if let Err(err) = persist(&app, &texts) {
        log::warn!("could not save the shell texts: {err}");
    }
    app.state::<ShellTextsState>().set(texts.clone());
    tray::set_texts(&app, &texts);
    updater::relabel_update_item(&app, &texts);
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::{ShellTexts, fill};

    #[test]
    fn fill_replaces_the_version_placeholder() {
        assert_eq!(
            fill("Install update {version}", "2.0.1-dev.556"),
            "Install update 2.0.1-dev.556"
        );
        assert_eq!(fill("Quit", "2.0.1"), "Quit");
    }

    #[test]
    fn texts_read_the_camel_case_fields_the_web_app_sends() {
        let json = r#"{
            "open": "a", "checkForUpdates": "b", "quit": "c",
            "installUpdate": "d {version}", "downloadUpdate": "e {version}",
            "updateAvailable": "f {version}", "upToDate": "g {version}",
            "installUpdatePrompt": "h {version}", "installAndRestart": "i"
        }"#;

        let texts: ShellTexts = serde_json::from_str(json).unwrap();

        assert_eq!(texts.check_for_updates, "b");
        assert_eq!(texts.update_available, "f {version}");
        assert_eq!(texts.up_to_date, "g {version}");
        assert_eq!(texts.install_update_prompt, "h {version}");
        assert_eq!(texts.install_and_restart, "i");
        assert_eq!(texts.later, "Later");
    }
}
