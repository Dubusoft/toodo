//! App updates from the release's static `latest.json`. Every outcome is logged with the
//! `updater:` prefix.

use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Mutex, PoisonError};

use tauri::{AppHandle, Manager};
use tauri_plugin_notification::NotificationExt;
use tauri_plugin_updater::{Update, UpdaterExt};

use crate::tray;

/// Keeps one update operation at a time and the update a startup check found.
#[derive(Default)]
pub struct UpdaterState {
    busy: AtomicBool,
    pending: Mutex<Option<Update>>,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum Trigger {
    /// Only tells about an update, since nobody asked for a restart.
    Startup,
    /// Installs the update and restarts: the person asked for it from the tray.
    Tray,
}

pub fn check_on_startup(app: AppHandle) {
    tauri::async_runtime::spawn(run(app, Trigger::Startup));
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
    let pending = state
        .pending
        .lock()
        .unwrap_or_else(PoisonError::into_inner)
        .take();
    let update = match pending {
        // The startup check already found it: install without checking again.
        Some(update) if trigger == Trigger::Tray => {
            tray::set_update_label(app, tray::CHECK_FOR_UPDATES);
            update
        }
        _ => {
            let Some(update) = app.updater()?.check().await? else {
                log::info!("updater: no update (running {})", app.package_info().version);
                return Ok(());
            };
            log::info!("updater: found {}", update.version);
            notify(app, &update.version);
            update
        }
    };

    if trigger == Trigger::Startup {
        tray::set_update_label(app, &format!("Install update {}", update.version));
        *state.pending.lock().unwrap_or_else(PoisonError::into_inner) = Some(update);
        return Ok(());
    }

    log::info!("updater: installing {}", update.version);
    update.download_and_install(|_, _| {}, || {}).await?;
    log::info!("updater: installed {}, restarting", update.version);
    app.restart();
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
