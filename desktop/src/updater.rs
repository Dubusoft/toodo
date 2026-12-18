//! App updates from the release's static `latest.json`: downloaded in the background into the app
//! cache dir, then installed with no installer UI when the person restarts to update or the app
//! quits. Every outcome is logged with the `updater:` prefix.

use std::ffi::OsStr;
use std::fs;
use std::io;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Mutex, MutexGuard, PoisonError};
use std::thread;
use std::time::Duration;

use serde::Serialize;
use tauri::async_runtime::spawn_blocking;
use tauri::utils::config::BundleType;
use tauri::utils::platform::bundle_type;
use tauri::{AppHandle, Emitter, Manager};
use tauri_plugin_notification::NotificationExt;
use tauri_plugin_opener::OpenerExt;
use tauri_plugin_updater::{Update, UpdaterExt};

use crate::shell_texts::{self, ShellTexts};
use crate::tray;

/// How long a running app waits between its scheduled checks.
const CHECK_INTERVAL: Duration = Duration::from_secs(6 * 60 * 60);

/// The event that tells the web app an update is ready to install, with its version.
const READY_EVENT: &str = "app-update-ready";

/// The app cache dir's subdirectory that keeps the downloaded packages, one file per version.
const CACHE_DIR: &str = "updates";

/// An update downloaded and verified, with the cached package that installs it.
struct Ready {
    update: Update,
    package: PathBuf,
}

/// Keeps one update operation at a time, the update ready to install, the update a scheduled
/// check found on a .deb or .rpm install, and the version last notified about.
#[derive(Default)]
pub struct UpdaterState {
    busy: AtomicBool,
    ready: Mutex<Option<Ready>>,
    found: Mutex<Option<Update>>,
    notified: Mutex<Option<String>>,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum Trigger {
    /// The check at startup and every `CHECK_INTERVAL` after: downloads an update without a
    /// notification, since nobody asked for one.
    Scheduled,
    /// Reports the outcome with notifications: the person asked for it from the tray or the
    /// app window.
    Tray,
}

/// True for a .deb or .rpm install: the plugin can only update from the AppImage there and
/// rejects the update, so these installs download the new package from the release page.
fn installed_from_package() -> bool {
    matches!(bundle_type(), Some(BundleType::Deb | BundleType::Rpm))
}

fn lock<T>(mutex: &Mutex<T>) -> MutexGuard<'_, T> {
    mutex.lock().unwrap_or_else(PoisonError::into_inner)
}

/// Relabels the tray's update item for `texts`: restart to the ready update, download the update
/// found on a package install, or check.
pub fn relabel_update_item(app: &AppHandle, texts: &ShellTexts) {
    let state = app.state::<UpdaterState>();
    let ready = lock(&state.ready)
        .as_ref()
        .map(|ready| shell_texts::fill(&texts.restart_to_update, &ready.update.version));
    let label = ready
        .or_else(|| {
            lock(&state.found)
                .as_ref()
                .map(|update| shell_texts::fill(&texts.download_update, &update.version))
        })
        .unwrap_or_else(|| texts.check_for_updates.clone());
    tray::set_update_label(app, &label);
}

fn release_page(version: &str) -> String {
    format!("https://github.com/Dubusoft/toodo/releases/tag/v{version}")
}

/// The name of the cached package of `version` in the cache dir.
fn package_file_name(version: &str) -> String {
    format!("toodo-{version}.update")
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

/// The tray's update item: restarts to the ready update, or else checks and downloads one as the
/// app window's update action does.
pub fn update_from_tray(app: AppHandle) {
    tauri::async_runtime::spawn(async move {
        if ready_version(&app).is_some() {
            restart_to_update(app).await;
        } else {
            run(app, Trigger::Tray).await;
        }
    });
}

fn ready_version(app: &AppHandle) -> Option<String> {
    lock(&app.state::<UpdaterState>().ready)
        .as_ref()
        .map(|ready| ready.update.version.clone())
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

/// The tray's "Check for updates" path, started from the app window: checks now, downloads an
/// update it finds, and reports the outcome. Returns once the update is ready or the operation
/// failed; ignored while another one runs.
#[tauri::command]
pub async fn desktop_app_update(app: AppHandle) {
    run(app, Trigger::Tray).await;
}

/// The version downloaded, verified, and ready to install, if any.
#[tauri::command]
pub fn desktop_app_update_ready(app: AppHandle) -> Option<String> {
    ready_version(&app)
}

/// Installs the ready update with no installer UI and relaunches the app.
#[tauri::command]
pub async fn desktop_app_restart_to_update(app: AppHandle) {
    restart_to_update(app).await;
}

/// Clears the busy flag however the operation ends.
struct Busy<'a>(&'a AtomicBool);

impl<'a> Busy<'a> {
    /// Marks an update operation as running; `None` while another one runs.
    fn claim(flag: &'a AtomicBool) -> Option<Self> {
        flag.compare_exchange(false, true, Ordering::AcqRel, Ordering::Acquire)
            .ok()
            .map(|_| Self(flag))
    }
}

impl Drop for Busy<'_> {
    fn drop(&mut self) {
        self.0.store(false, Ordering::Release);
    }
}

async fn run(app: AppHandle, trigger: Trigger) {
    let state = app.state::<UpdaterState>();
    let Some(_busy) = Busy::claim(&state.busy) else {
        log::info!("updater: busy, ignoring the {trigger:?} request");
        return;
    };
    if let Err(err) = update(&app, &state, trigger).await {
        log::warn!("updater: error: {err}");
        if trigger == Trigger::Tray {
            notify(&app, &shell_texts::current(&app).update_check_failed);
        }
    }
}

/// Checks for an update and downloads it, or on a package install offers its release page.
/// Fails only when the check does; a failed download is reported here.
async fn update(
    app: &AppHandle,
    state: &UpdaterState,
    trigger: Trigger,
) -> tauri_plugin_updater::Result<()> {
    let by_package = installed_from_package();
    // On a package install a scheduled check already found the update the tray item names: open
    // its release page without checking again.
    let found = match trigger {
        Trigger::Tray if by_package => lock(&state.found).take(),
        _ => None,
    };
    let update = match found {
        Some(update) => {
            tray::set_update_label(app, &shell_texts::current(app).check_for_updates);
            update
        }
        None => {
            let Some(update) = app.updater()?.check().await? else {
                let running = app.package_info().version.to_string();
                log::info!("updater: no update (running {running})");
                if !by_package {
                    drop_ready(app, state).await;
                }
                if trigger == Trigger::Tray {
                    let texts = shell_texts::current(app);
                    notify(app, &shell_texts::fill(&texts.up_to_date, &running));
                }
                return Ok(());
            };
            log::info!("updater: found {}", update.version);
            update
        }
    };

    if by_package {
        offer_release_page(app, state, update, trigger);
        return Ok(());
    }

    let version = update.version.clone();
    if ready_version(app).as_deref() == Some(version.as_str()) {
        log::info!("updater: {version} is ready already");
        if trigger == Trigger::Tray {
            announce_ready(app, &version, trigger);
        }
        return Ok(());
    }
    if let Err(err) = download(app, state, update, trigger).await {
        log::warn!("updater: could not download {version}: {err}");
        if trigger == Trigger::Tray {
            let texts = shell_texts::current(app);
            notify(app, &shell_texts::fill(&texts.update_failed, &version));
        }
    }
    Ok(())
}

/// A .deb or .rpm install's update: notifies once per version, then a scheduled check leaves it to
/// the tray item and a requested one opens its release page.
fn offer_release_page(app: &AppHandle, state: &UpdaterState, update: Update, trigger: Trigger) {
    if first_notice(&state.notified, &update.version) {
        let texts = shell_texts::current(app);
        notify(
            app,
            &shell_texts::fill(&texts.update_available, &update.version),
        );
    }
    if trigger == Trigger::Scheduled {
        let texts = shell_texts::current(app);
        tray::set_update_label(
            app,
            &shell_texts::fill(&texts.download_update, &update.version),
        );
        *lock(&state.found) = Some(update);
        return;
    }
    let url = release_page(&update.version);
    log::info!("updater: opening {url} for {}", update.version);
    if let Err(err) = app.opener().open_url(&url, None::<&str>) {
        log::warn!("updater: could not open {url}: {err}");
    }
}

/// Downloads `update` into the cache dir, or reuses its cached package when that still verifies,
/// then makes it the ready update and drops the other versions' packages.
async fn download(
    app: &AppHandle,
    state: &UpdaterState,
    update: Update,
    trigger: Trigger,
) -> tauri_plugin_updater::Result<()> {
    let dir = cache_dir(app)?;
    let package = dir.join(package_file_name(&update.version));
    let cached = {
        let package = package.clone();
        spawn_blocking(move || fs::read(package).ok()).await?
    };
    match cached.map(|bytes| update.verify(&bytes)) {
        Some(Ok(())) => log::info!("updater: reusing the cached package of {}", update.version),
        rejected => {
            if let Some(Err(err)) = rejected {
                log::info!(
                    "updater: the cached package of {} is unusable: {err}",
                    update.version
                );
            }
            log::info!("updater: downloading {}", update.version);
            let bytes = update.download(|_, _| {}, || {}).await?;
            let (dir, package) = (dir.clone(), package.clone());
            spawn_blocking(move || {
                fs::create_dir_all(&dir)?;
                fs::write(&package, bytes)
            })
            .await??;
        }
    }

    let version = update.version.clone();
    let keep = package.file_name().map(OsStr::to_owned);
    *lock(&state.ready) = Some(Ready { update, package });
    match spawn_blocking(move || prune_cache(&dir, keep.as_deref())).await {
        Ok(Ok(())) => {}
        Ok(Err(err)) => log::warn!("updater: could not drop older packages: {err}"),
        Err(err) => log::warn!("updater: could not drop older packages: {err}"),
    }
    log::info!("updater: {version} is ready");
    let texts = shell_texts::current(app);
    tray::set_update_label(app, &shell_texts::fill(&texts.restart_to_update, &version));
    announce_ready(app, &version, trigger);
    Ok(())
}

/// Tells the web app `version` is ready; a requested download also shows a notification.
fn announce_ready(app: &AppHandle, version: &str, trigger: Trigger) {
    if let Err(err) = app.emit(READY_EVENT, version) {
        log::warn!("updater: could not tell the web app {version} is ready: {err}");
    }
    if trigger == Trigger::Tray {
        let texts = shell_texts::current(app);
        notify(app, &shell_texts::fill(&texts.update_ready, version));
    }
}

/// Installs the ready update with no installer UI and relaunches the app; on Windows the process
/// exits while the installer runs, which relaunches it. A failed install is reported and drops
/// the update and its package, leaving the check item.
async fn restart_to_update(app: AppHandle) {
    let state = app.state::<UpdaterState>();
    let Some(_busy) = Busy::claim(&state.busy) else {
        log::info!("updater: busy, ignoring the restart to update");
        return;
    };
    let Some(Ready { update, package }) = lock(&state.ready).take() else {
        log::info!("updater: no update is ready, nothing to restart to");
        return;
    };
    let version = update.version.clone();
    log::info!("updater: installing {version} and restarting");
    let installed = match spawn_blocking(move || install(&update, &package)).await {
        Ok(installed) => installed,
        Err(err) => Err(err.into()),
    };
    if let Err(err) = installed {
        log::warn!("updater: could not install {version}: {err}");
        let texts = shell_texts::current(&app);
        notify(&app, &shell_texts::fill(&texts.update_failed, &version));
        tray::set_update_label(&app, &texts.check_for_updates);
        clear_cache(&app).await;
        return;
    }
    log::info!("updater: installed {version}, restarting");
    app.restart();
}

/// Installs the ready update as the app quits, with no UI and without relaunching, so the next
/// launch is the new version. Takes it out of the state first so it is never installed twice.
pub fn install_on_exit(app: &AppHandle) {
    let Some(Ready { update, package }) = lock(&app.state::<UpdaterState>().ready).take() else {
        return;
    };
    let version = update.version.clone();
    log::info!("updater: installing {version} as the app quits");
    match install(&update.restart_after_install(false), &package) {
        Ok(()) => log::info!("updater: installed {version}, the next launch runs it"),
        Err(err) => log::warn!("updater: could not install {version} on quit: {err}"),
    }
}

/// Installs `update` from its cached `package`, verifying it first. On Windows this exits the
/// process once the installer starts.
fn install(update: &Update, package: &Path) -> tauri_plugin_updater::Result<()> {
    let bytes = fs::read(package)?;
    update.install(bytes)
}

/// Drops the ready update, if any, and every cached package.
async fn drop_ready(app: &AppHandle, state: &UpdaterState) {
    if lock(&state.ready).take().is_some() {
        tray::set_update_label(app, &shell_texts::current(app).check_for_updates);
    }
    clear_cache(app).await;
}

/// Deletes every cached package; a failure is only logged.
async fn clear_cache(app: &AppHandle) {
    let cleared = match cache_dir(app) {
        Ok(dir) => match spawn_blocking(move || prune_cache(&dir, None)).await {
            Ok(cleared) => cleared.map_err(|err| err.to_string()),
            Err(err) => Err(err.to_string()),
        },
        Err(err) => Err(err.to_string()),
    };
    if let Err(err) = cleared {
        log::warn!("updater: could not clear the cached packages: {err}");
    }
}

fn cache_dir(app: &AppHandle) -> tauri::Result<PathBuf> {
    Ok(app.path().app_cache_dir()?.join(CACHE_DIR))
}

/// Deletes every entry of `dir` but the one named `keep`; a missing `dir` has nothing to delete.
fn prune_cache(dir: &Path, keep: Option<&OsStr>) -> io::Result<()> {
    let entries = match fs::read_dir(dir) {
        Ok(entries) => entries,
        Err(err) if err.kind() == io::ErrorKind::NotFound => return Ok(()),
        Err(err) => return Err(err),
    };
    for entry in entries {
        let entry = entry?;
        if Some(entry.file_name().as_os_str()) == keep {
            continue;
        }
        if entry.file_type()?.is_dir() {
            fs::remove_dir_all(entry.path())?;
        } else {
            fs::remove_file(entry.path())?;
        }
    }
    Ok(())
}

/// Records `version` as notified about; false when it already was, so each version found
/// shows one notification however many checks find it.
fn first_notice(notified: &Mutex<Option<String>>, version: &str) -> bool {
    let mut notified = lock(notified);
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
    use super::{first_notice, package_file_name, prune_cache, release_page};
    use std::ffi::OsStr;
    use std::fs;
    use std::sync::Mutex;

    #[test]
    fn release_page_names_the_version_tag() {
        assert_eq!(
            release_page("2.0.1-dev.556"),
            "https://github.com/Dubusoft/toodo/releases/tag/v2.0.1-dev.556"
        );
    }

    #[test]
    fn package_file_name_names_the_version() {
        assert_eq!(
            package_file_name("2.0.1-dev.556"),
            "toodo-2.0.1-dev.556.update"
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

    #[test]
    fn prune_cache_keeps_only_the_named_package() {
        let dir = tempfile::tempdir().unwrap();
        let keep = package_file_name("2.0.2");
        for name in [package_file_name("2.0.1"), keep.clone()] {
            fs::write(dir.path().join(name), b"package").unwrap();
        }
        fs::create_dir(dir.path().join("leftover")).unwrap();

        prune_cache(dir.path(), Some(OsStr::new(&keep))).unwrap();

        let left: Vec<_> = fs::read_dir(dir.path())
            .unwrap()
            .map(|entry| entry.unwrap().file_name())
            .collect();
        assert_eq!(left, [OsStr::new(&keep)]);
    }

    #[test]
    fn prune_cache_without_a_package_to_keep_empties_the_dir() {
        let dir = tempfile::tempdir().unwrap();
        fs::write(dir.path().join(package_file_name("2.0.1")), b"package").unwrap();

        prune_cache(dir.path(), None).unwrap();

        assert_eq!(fs::read_dir(dir.path()).unwrap().count(), 0);
    }

    #[test]
    fn prune_cache_accepts_a_missing_dir() {
        let dir = tempfile::tempdir().unwrap();

        prune_cache(&dir.path().join("updates"), None).unwrap();
    }
}
