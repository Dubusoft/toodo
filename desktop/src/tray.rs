//! The tray icon that keeps the app reachable while its window is hidden.

use tauri::menu::{CheckMenuItem, Menu, MenuItem};
use tauri::tray::{MouseButton, MouseButtonState, TrayIconBuilder, TrayIconEvent};
use tauri::{AppHandle, Manager, Wry};

use crate::{dori_float, show_main_window, updater};

const OPEN: &str = "open";
const DORI_FLOAT: &str = "dori-float";
const UPDATE: &str = "update";
const QUIT: &str = "quit";

/// The label of the update item while no check has found an update to install.
pub const CHECK_FOR_UPDATES: &str = "Check for updates";

/// The tray menu's update item, managed so the updater can relabel it.
pub struct UpdateMenuItem(pub MenuItem<Wry>);

/// The tray menu's Dori window item, managed so the setting can check or uncheck it.
pub struct DoriFloatMenuItem(pub CheckMenuItem<Wry>);

pub fn build(app: &AppHandle) -> tauri::Result<()> {
    let open = MenuItem::with_id(app, OPEN, "Open Toodo", true, None::<&str>)?;
    let update = MenuItem::with_id(app, UPDATE, CHECK_FOR_UPDATES, true, None::<&str>)?;
    let dori_float = CheckMenuItem::with_id(
        app,
        DORI_FLOAT,
        "Show Dori on screen",
        true,
        dori_float::is_enabled(app),
        None::<&str>,
    )?;
    let quit = MenuItem::with_id(app, QUIT, "Quit", true, None::<&str>)?;
    let menu = Menu::with_items(app, &[&open, &dori_float, &update, &quit])?;

    let mut tray = TrayIconBuilder::with_id("main")
        .tooltip("Toodo")
        .menu(&menu)
        // A left click opens the window; the menu stays on the right click.
        .show_menu_on_left_click(false)
        .on_menu_event(|app, event| match event.id().as_ref() {
            OPEN => show_main_window(app),
            DORI_FLOAT => toggle_dori_float(app.clone()),
            UPDATE => updater::check_from_tray(app.clone()),
            QUIT => app.exit(0),
            _ => {}
        })
        .on_tray_icon_event(|tray, event| {
            if let TrayIconEvent::Click {
                button: MouseButton::Left,
                button_state: MouseButtonState::Up,
                ..
            } = event
            {
                show_main_window(tray.app_handle());
            }
        });
    if let Some(icon) = app.default_window_icon() {
        tray = tray.icon(icon.clone());
    }
    tray.build(app)?;
    app.manage(UpdateMenuItem(update));
    app.manage(DoriFloatMenuItem(dori_float));
    log::info!("tray ready");
    Ok(())
}

/// Flips the Dori window setting. Off the menu handler, since creating a window there deadlocks
/// on Windows.
fn toggle_dori_float(app: AppHandle) {
    tauri::async_runtime::spawn(async move {
        let enabled = !dori_float::is_enabled(&app);
        // The setting saves, warns, and re-checks the item itself; a failed save is already logged.
        let _ = dori_float::set_enabled(&app, enabled);
    });
}

/// Checks or unchecks the tray's Dori window item; a failure only leaves the old state.
pub fn set_dori_float_checked(app: &AppHandle, checked: bool) {
    if let Some(item) = app.try_state::<DoriFloatMenuItem>()
        && let Err(err) = item.0.set_checked(checked)
    {
        log::warn!("could not update the tray Dori window item: {err}");
    }
}

/// Relabels the tray's update item; a failure only leaves the old label.
pub fn set_update_label(app: &AppHandle, label: &str) {
    if let Some(item) = app.try_state::<UpdateMenuItem>()
        && let Err(err) = item.0.set_text(label)
    {
        log::warn!("could not relabel the tray update item: {err}");
    }
}
