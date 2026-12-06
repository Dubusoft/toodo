//! The tray icon that keeps the app reachable while its window is hidden.

use tauri::menu::{Menu, MenuItem};
use tauri::tray::{MouseButton, MouseButtonState, TrayIconBuilder, TrayIconEvent};
use tauri::{AppHandle, Manager, Wry};

use crate::{show_main_window, updater};

const OPEN: &str = "open";
const UPDATE: &str = "update";
const QUIT: &str = "quit";

/// The label of the update item while no check has found an update to install.
pub const CHECK_FOR_UPDATES: &str = "Check for updates";

/// The tray menu's update item, managed so the updater can relabel it.
pub struct UpdateMenuItem(pub MenuItem<Wry>);

pub fn build(app: &AppHandle) -> tauri::Result<()> {
    let open = MenuItem::with_id(app, OPEN, "Open Toodo", true, None::<&str>)?;
    let update = MenuItem::with_id(app, UPDATE, CHECK_FOR_UPDATES, true, None::<&str>)?;
    let quit = MenuItem::with_id(app, QUIT, "Quit", true, None::<&str>)?;
    let menu = Menu::with_items(app, &[&open, &update, &quit])?;

    let mut tray = TrayIconBuilder::with_id("main")
        .tooltip("Toodo")
        .menu(&menu)
        // A left click opens the window; the menu stays on the right click.
        .show_menu_on_left_click(false)
        .on_menu_event(|app, event| match event.id().as_ref() {
            OPEN => show_main_window(app),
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
    log::info!("tray ready");
    Ok(())
}

/// Relabels the tray's update item; a failure only leaves the old label.
pub fn set_update_label(app: &AppHandle, label: &str) {
    if let Some(item) = app.try_state::<UpdateMenuItem>()
        && let Err(err) = item.0.set_text(label)
    {
        log::warn!("could not relabel the tray update item: {err}");
    }
}
