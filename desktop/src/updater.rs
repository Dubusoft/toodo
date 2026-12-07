//! App updates from the release's static `latest.json`. Every outcome is logged with the
//! `updater:` prefix.

use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Mutex, PoisonError};
use std::thread;
use std::time::Duration;

use tauri::utils::config::BundleType;
use tauri::utils::platform::bundle_type;
use tauri::{AppHandle, Manager};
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
    /// Installs the update and restarts: the person asked for it from the tray.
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
                log::info!(
                    "updater: no update (running {})",
                    app.package_info().version
                );
                return Ok(());
            };
            log::info!("updater: found {}", update.version);
            if first_notice(&state.notified, &update.version) {
                notify(app, &update.version);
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

    log::info!("updater: installing {}", update.version);
    update.download_and_install(|_, _| {}, || {}).await?;
    log::info!("updater: installed {}, restarting", update.version);
    app.restart();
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

fn notify(app: &AppHandle, version: &str) {
    let shown = app
        .notification()
        .builder()
        .title(shell_texts::fill(
            &shell_texts::current(app).update_available,
            version,
        ))
        .show();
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
