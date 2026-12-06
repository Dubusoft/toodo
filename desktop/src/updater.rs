//! App updates from the release's static `latest.json`. Every outcome is logged with the
//! `updater:` prefix.

use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Mutex, PoisonError};
use std::thread;
use std::time::Duration;

use tauri::{AppHandle, Manager};
use tauri_plugin_notification::NotificationExt;
use tauri_plugin_updater::{Update, UpdaterExt};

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
            tray::set_update_label(app, tray::CHECK_FOR_UPDATES);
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

    if trigger == Trigger::Scheduled {
        tray::set_update_label(app, &format!("Install update {}", update.version));
        *state.pending.lock().unwrap_or_else(PoisonError::into_inner) = Some(update);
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
        .title(format!("Toodo {version} is available"))
        .show();
    if let Err(err) = shown {
        log::warn!("updater: could not show the notification: {err}");
    }
}

#[cfg(test)]
mod tests {
    use super::first_notice;
    use std::sync::Mutex;

    #[test]
    fn first_notice_is_true_once_per_version() {
        let notified = Mutex::new(None);

        assert!(first_notice(&notified, "2.0.1-dev.556"));
        assert!(!first_notice(&notified, "2.0.1-dev.556"));
        assert!(first_notice(&notified, "2.0.1-dev.557"));
        assert!(!first_notice(&notified, "2.0.1-dev.557"));
    }
}
