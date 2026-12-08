//! App updates from the release's static `latest.json`. Every outcome is logged with the
//! `updater:` prefix.

use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Mutex, PoisonError};
use std::thread;
use std::time::Duration;

use serde::Serialize;
use tauri::utils::config::BundleType;
use tauri::utils::platform::bundle_type;
use tauri::{AppHandle, Manager};
use tauri_plugin_dialog::{DialogExt, MessageDialogButtons};
use tauri_plugin_notification::NotificationExt;
use tauri_plugin_opener::OpenerExt;
use tauri_plugin_updater::{Update, UpdaterExt};

use crate::shell_texts::{self, ShellTexts};
use crate::tray;

/// How long a running app waits between its scheduled checks.
const CHECK_INTERVAL: Duration = Duration::from_secs(6 * 60 * 60);

/// Keeps one update operation at a time, the update a scheduled check found, and the version
/// last notified about.
#[derive(Default)]
pub struct UpdaterState {
    busy: AtomicBool,
    pending: Mutex<Option<Update>>,
    notified: Mutex<Option<String>>,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum Trigger {
    /// The check at startup and every `CHECK_INTERVAL` after: only tells about an update,
    /// since nobody asked for a restart.
    Scheduled,
    /// Reports the outcome and asks before installing the update and restarting: the person
    /// asked for it from the tray.
    Tray,
}

/// True for a .deb or .rpm install: the plugin can only update from the AppImage there and
/// rejects the update, so these installs download the new package from the release page.
fn installed_from_package() -> bool {
    matches!(bundle_type(), Some(BundleType::Deb | BundleType::Rpm))
}

/// The update item's label for a found update: install it, or download it on a package install.
fn update_label(texts: &ShellTexts, version: &str) -> String {
    let template = if installed_from_package() {
        &texts.download_update
    } else {
        &texts.install_update
    };
    shell_texts::fill(template, version)
}

/// Relabels the tray's update item for `texts`: the pending update's label, or the check one.
pub fn relabel_update_item(app: &AppHandle, texts: &ShellTexts) {
    let label = match app
        .state::<UpdaterState>()
        .pending
        .lock()
        .unwrap_or_else(PoisonError::into_inner)
        .as_ref()
    {
        Some(update) => update_label(texts, &update.version),
        None => texts.check_for_updates.clone(),
    };
    tray::set_update_label(app, &label);
}

fn release_page(version: &str) -> String {
    format!("https://github.com/Dubusoft/toodo/releases/tag/v{version}")
}

/// Checks now, then again every `CHECK_INTERVAL` while the app runs.
pub fn check_on_schedule(app: AppHandle) {
    let spawned = thread::Builder::new()
        .name("updater-schedule".into())
        .spawn(move || {
            loop {
                tauri::async_runtime::block_on(run(app.clone(), Trigger::Scheduled));
                thread::sleep(CHECK_INTERVAL);
            }
        });
    if let Err(err) = spawned {
        log::warn!("updater: could not start the scheduled checks: {err}");
    }
}

pub fn check_from_tray(app: AppHandle) {
    tauri::async_runtime::spawn(run(app, Trigger::Tray));
}

/// What the app's settings show about the app itself.
#[derive(Serialize)]
pub struct AppStatus {
    version: String,
    latest: Option<String>,
    error: Option<String>,
}

/// The running version and the release's latest one, checked without installing anything.
#[tauri::command]
pub async fn desktop_app_status(app: AppHandle) -> AppStatus {
    let version = app.package_info().version.to_string();
    let checked = match app.updater() {
        Ok(updater) => updater.check().await,
        Err(err) => Err(err),
    };
    match checked {
        Ok(update) => AppStatus {
            version,
            latest: update.map(|update| update.version),
            error: None,
        },
        Err(err) => {
            log::warn!("updater: status check failed: {err}");
            AppStatus {
                version,
                latest: None,
                error: Some(err.to_string()),
            }
        }
    }
}

/// The tray's "Check for updates" path, started from the app window: reports the outcome and
/// asks before installing. Returns once the operation ends; ignored while another one runs.
#[tauri::command]
pub async fn desktop_app_update(app: AppHandle) {
    run(app, Trigger::Tray).await;
}

/// Clears the busy flag however the operation ends.
struct Busy<'a>(&'a AtomicBool);

impl Drop for Busy<'_> {
    fn drop(&mut self) {
        self.0.store(false, Ordering::Release);
    }
}

async fn run(app: AppHandle, trigger: Trigger) {
    let state = app.state::<UpdaterState>();
    if state
        .busy
        .compare_exchange(false, true, Ordering::AcqRel, Ordering::Acquire)
        .is_err()
    {
        log::info!("updater: busy, ignoring the {trigger:?} request");
        return;
    }
    let _busy = Busy(&state.busy);
    if let Err(err) = update(&app, &state, trigger).await {
        log::warn!("updater: error: {err}");
        if trigger == Trigger::Tray {
            notify(&app, &shell_texts::current(&app).update_check_failed);
        }
    }
}

async fn update(
    app: &AppHandle,
    state: &UpdaterState,
    trigger: Trigger,
) -> tauri_plugin_updater::Result<()> {
    // A scheduled check leaves the pending update in place, so a failed check keeps it for the
    // tray; a newer one it finds replaces it below.
    let pending = match trigger {
        Trigger::Tray => state
            .pending
            .lock()
            .unwrap_or_else(PoisonError::into_inner)
            .take(),
        Trigger::Scheduled => None,
    };
    let update = match pending {
        // A scheduled check already found it: install without checking again.
        Some(update) => {
            tray::set_update_label(app, &shell_texts::current(app).check_for_updates);
            update
        }
        None => {
            let Some(update) = app.updater()?.check().await? else {
                let running = app.package_info().version.to_string();
                log::info!("updater: no update (running {running})");
                if trigger == Trigger::Tray {
                    let texts = shell_texts::current(app);
                    notify(app, &shell_texts::fill(&texts.up_to_date, &running));
                }
                return Ok(());
            };
            log::info!("updater: found {}", update.version);
            if first_notice(&state.notified, &update.version) {
                let texts = shell_texts::current(app);
                notify(
                    app,
                    &shell_texts::fill(&texts.update_available, &update.version),
                );
            }
            update
        }
    };

    let by_package = installed_from_package();
    if trigger == Trigger::Scheduled {
        tray::set_update_label(
            app,
            &update_label(&shell_texts::current(app), &update.version),
        );
        *state.pending.lock().unwrap_or_else(PoisonError::into_inner) = Some(update);
        return Ok(());
    }

    if by_package {
        let url = release_page(&update.version);
        log::info!("updater: opening {url} for {}", update.version);
        if let Err(err) = app.opener().open_url(&url, None::<&str>) {
            log::warn!("updater: could not open {url}: {err}");
        }
        return Ok(());
    }

    install(app, state, update).await;
    Ok(())
}

/// Asks before installing `update` and restarting. Later puts it back as the pending update, so
/// the tray item installs it; a failed install is reported and leaves the check item.
async fn install(app: &AppHandle, state: &UpdaterState, update: Update) {
    if !confirm_install(app, &update.version).await {
        log::info!("updater: {} postponed", update.version);
        tray::set_update_label(
            app,
            &update_label(&shell_texts::current(app), &update.version),
        );
        *state.pending.lock().unwrap_or_else(PoisonError::into_inner) = Some(update);
        return;
    }

    log::info!("updater: installing {}", update.version);
    if let Err(err) = update.download_and_install(|_, _| {}, || {}).await {
        log::warn!("updater: could not install {}: {err}", update.version);
        let texts = shell_texts::current(app);
        notify(
            app,
            &shell_texts::fill(&texts.update_failed, &update.version),
        );
        tray::set_update_label(app, &texts.check_for_updates);
        return;
    }
    log::info!("updater: installed {}, restarting", update.version);
    app.restart();
}

/// Shows the native install prompt for `version` on a blocking thread, off the main one; true
/// when the person chose to install and restart.
async fn confirm_install(app: &AppHandle, version: &str) -> bool {
    let texts = shell_texts::current(app);
    let message = shell_texts::fill(&texts.install_update_prompt, version);
    let app = app.clone();
    let answer = tauri::async_runtime::spawn_blocking(move || {
        app.dialog()
            .message(message)
            .title("Toodo")
            .buttons(MessageDialogButtons::OkCancelCustom(
                texts.install_and_restart,
                texts.later,
            ))
            .blocking_show()
    })
    .await;
    answer.unwrap_or_else(|err| {
        log::warn!("updater: the install prompt failed: {err}");
        false
    })
}

/// Records `version` as notified about; false when it already was, so each version found
/// shows one notification however many checks find it.
fn first_notice(notified: &Mutex<Option<String>>, version: &str) -> bool {
    let mut notified = notified.lock().unwrap_or_else(PoisonError::into_inner);
    if notified.as_deref() == Some(version) {
        return false;
    }
    *notified = Some(version.to_owned());
    true
}

/// Shows a notification titled `title`; a refused one is only logged.
fn notify(app: &AppHandle, title: &str) {
    let shown = app.notification().builder().title(title).show();
    if let Err(err) = shown {
        log::warn!("updater: could not show the notification: {err}");
    }
}

#[cfg(test)]
mod tests {
    use super::{first_notice, release_page};
    use std::sync::Mutex;

    #[test]
    fn release_page_names_the_version_tag() {
        assert_eq!(
            release_page("2.0.1-dev.556"),
            "https://github.com/Dubusoft/toodo/releases/tag/v2.0.1-dev.556"
        );
    }

    #[test]
    fn first_notice_is_true_once_per_version() {
        let notified = Mutex::new(None);

        assert!(first_notice(&notified, "2.0.1-dev.556"));
        assert!(!first_notice(&notified, "2.0.1-dev.556"));
        assert!(first_notice(&notified, "2.0.1-dev.557"));
        assert!(!first_notice(&notified, "2.0.1-dev.557"));
    }
}
