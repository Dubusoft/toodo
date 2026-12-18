//! The tray icon that keeps the app reachable while its window is hidden.

use tauri::menu::{Menu, MenuItem};
use tauri::tray::{MouseButton, MouseButtonState, TrayIconBuilder, TrayIconEvent};
use tauri::{AppHandle, Manager, Wry};

use crate::shell_texts::{self, ShellTexts};
use crate::{show_main_window, updater};

const OPEN: &str = "open";
const UPDATE: &str = "update";
const QUIT: &str = "quit";

/// The tray menu's items, managed so the texts and the updater can relabel them.
pub struct TrayItems {
    open: MenuItem<Wry>,
    update: MenuItem<Wry>,
    quit: MenuItem<Wry>,
}

/// Builds the tray with the texts in use; they must be loaded already.
pub fn build(app: &AppHandle) -> tauri::Result<()> {
    let texts = shell_texts::current(app);
    let open = MenuItem::with_id(app, OPEN, &texts.open, true, None::<&str>)?;
    let update = MenuItem::with_id(app, UPDATE, &texts.check_for_updates, true, None::<&str>)?;
    let quit = MenuItem::with_id(app, QUIT, &texts.quit, true, None::<&str>)?;
    let menu = Menu::with_items(app, &[&open, &update, &quit])?;

    let mut tray = TrayIconBuilder::with_id("main")
        .tooltip("Toodo")
        .menu(&menu)
        // A left click opens the window; the menu stays on the right click.
        .show_menu_on_left_click(false)
        .on_menu_event(|app, event| match event.id().as_ref() {
            OPEN => show_main_window(app),
            UPDATE => updater::update_from_tray(app.clone()),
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
    app.manage(TrayItems { open, update, quit });
    log::info!("tray ready");
    Ok(())
}

/// Relabels the tray's update item; a failure only leaves the old label.
pub fn set_update_label(app: &AppHandle, label: &str) {
    if let Some(items) = app.try_state::<TrayItems>()
        && let Err(err) = items.update.set_text(label)
    {
        log::warn!("could not relabel the tray update item: {err}");
    }
}

/// Relabels the tray's Open and Quit items; a failure only leaves the old label.
pub fn set_texts(app: &AppHandle, texts: &ShellTexts) {
    let Some(items) = app.try_state::<TrayItems>() else {
        return;
    };
    for (name, item, label) in [
        ("open", &items.open, &texts.open),
        ("quit", &items.quit, &texts.quit),
    ] {
        if let Err(err) = item.set_text(label) {
            log::warn!("could not relabel the tray {name} item: {err}");
        }
    }
}
