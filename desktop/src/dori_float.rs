//! Dori's floating chat window: a small always-on-top window, independent of the main window,
//! that keeps Dori on screen over every app. The bundled web app runs in it with
//! `window.__TOODO_DORI_FLOAT__` set, and sizes it through `dori_float_layout`.

use std::fs;
use std::path::PathBuf;
use std::sync::atomic::{AtomicBool, Ordering};

use serde::{Deserialize, Serialize};
use tauri::{
    AppHandle, Emitter, Manager, PhysicalPosition, PhysicalSize, WebviewUrl, WebviewWindow,
    WebviewWindowBuilder,
};

use crate::{MAIN_WINDOW, show_main_window, tray};

pub const DORI_FLOAT_WINDOW: &str = "dori-float";

/// The setting file under the app config directory.
const SETTINGS_FILE: &str = "dori-float.json";

/// Sent to every webview with the new setting, a bool.
const ENABLED_EVENT: &str = "dori-float-enabled";
/// Sent to the main window with the id of the task to open.
const OPEN_TASK_EVENT: &str = "dori-float-open-task";
/// Sent to the float window with the chat to open (the web app's `ChatOpening`, or null).
const OPEN_CHAT_EVENT: &str = "dori-float-open-chat";

/// Set before any page script runs, so the web app renders only Dori's chat.
const INIT_SCRIPT: &str = "window.__TOODO_DORI_FLOAT__ = true;";

/// Logical sizes of the two visible layouts, and the gap kept to the work area's edges.
const COLLAPSED_SIZE: (f64, f64) = (88.0, 88.0);
const EXPANDED_SIZE: (f64, f64) = (420.0, 680.0);
const MARGIN: f64 = 16.0;

/// Whether the float window has been placed since it was created; until then its first show
/// anchors it to the bottom-right of the work area.
#[derive(Default)]
pub struct DoriFloatState {
    placed: AtomicBool,
}

#[derive(Serialize, Deserialize)]
struct Settings {
    enabled: bool,
}

/// What the float page asks the window to be.
#[derive(Deserialize, Clone, Copy, Debug, PartialEq, Eq)]
#[serde(rename_all = "lowercase")]
pub enum Layout {
    Hidden,
    Collapsed,
    Expanded,
}

#[tauri::command]
pub fn dori_float_enabled(app: AppHandle) -> bool {
    is_enabled(&app)
}

// Async, like every command here that creates a window: a synchronous one deadlocks on Windows.
#[tauri::command]
pub async fn dori_float_set_enabled(app: AppHandle, enabled: bool) -> Result<(), String> {
    set_enabled(&app, enabled)
}

#[tauri::command]
pub async fn dori_float_layout(app: AppHandle, layout: Layout) {
    apply_layout(&app, layout);
}

#[tauri::command]
pub fn dori_float_open_task(app: AppHandle, id: u64) {
    if let Err(err) = app.emit_to(MAIN_WINDOW, OPEN_TASK_EVENT, id) {
        log::warn!("could not send the task to open to the main window: {err}");
    }
    show_main_window(&app);
}

#[tauri::command]
pub fn dori_float_open_chat(app: AppHandle, target: serde_json::Value) {
    if app.get_webview_window(DORI_FLOAT_WINDOW).is_none() {
        return;
    }
    if let Err(err) = app.emit_to(DORI_FLOAT_WINDOW, OPEN_CHAT_EVENT, target) {
        log::warn!("could not send the chat to open to the Dori window: {err}");
    }
}

/// The saved setting; a missing or unreadable file means on.
pub fn is_enabled(app: &AppHandle) -> bool {
    let Some(path) = settings_path(app) else {
        return true;
    };
    fs::read(&path)
        .ok()
        .and_then(|bytes| serde_json::from_slice::<Settings>(&bytes).ok())
        .is_none_or(|settings| settings.enabled)
}

/// Saves the setting, opens or closes the window, checks the tray item, and tells every
/// webview. The window follows the setting even when saving it fails; the error is returned.
pub fn set_enabled(app: &AppHandle, enabled: bool) -> Result<(), String> {
    let saved = save_enabled(app, enabled);
    if let Err(err) = &saved {
        log::warn!("could not save the Dori window setting: {err}");
    }
    if enabled {
        open_window(app);
    } else {
        close_window(app);
    }
    tray::set_dori_float_checked(app, enabled);
    if let Err(err) = app.emit(ENABLED_EVENT, enabled) {
        log::warn!("could not send the Dori window setting to the web app: {err}");
    }
    saved
}

fn settings_path(app: &AppHandle) -> Option<PathBuf> {
    match app.path().app_config_dir() {
        Ok(dir) => Some(dir.join(SETTINGS_FILE)),
        Err(err) => {
            log::warn!("could not find the app config directory: {err}");
            None
        }
    }
}

fn save_enabled(app: &AppHandle, enabled: bool) -> Result<(), String> {
    let path = settings_path(app).ok_or("the app config directory is unknown")?;
    if let Some(dir) = path.parent() {
        fs::create_dir_all(dir).map_err(|err| format!("{}: {err}", dir.display()))?;
    }
    let json = serde_json::to_vec(&Settings { enabled }).map_err(|err| err.to_string())?;
    fs::write(&path, json).map_err(|err| format!("{}: {err}", path.display()))
}

/// Creates the float window, hidden, unless it already exists; the page shows it.
pub fn open_window(app: &AppHandle) {
    if app.get_webview_window(DORI_FLOAT_WINDOW).is_some() {
        return;
    }
    let built =
        WebviewWindowBuilder::new(app, DORI_FLOAT_WINDOW, WebviewUrl::App("index.html".into()))
            .title("Dori")
            .initialization_script(INIT_SCRIPT)
            .inner_size(COLLAPSED_SIZE.0, COLLAPSED_SIZE.1)
            .transparent(true)
            .decorations(false)
            .always_on_top(true)
            .skip_taskbar(true)
            .resizable(false)
            .shadow(false)
            .visible_on_all_workspaces(true)
            .focused(false)
            .visible(false)
            .build();
    match built {
        Ok(_) => {
            app.state::<DoriFloatState>()
                .placed
                .store(false, Ordering::SeqCst);
            log::info!("Dori window ready");
        }
        Err(err) => log::warn!("could not create the Dori window: {err}"),
    }
}

/// Reloads the float window's page, if there is one. The page reads the server, the sign-in, and
/// the demo flag once as it loads, so it follows the main window each time that one loads anew
/// (after a sign-in, entering or leaving the demo, or a change of host).
pub fn reload_window(app: &AppHandle) {
    if let Some(window) = app.get_webview_window(DORI_FLOAT_WINDOW)
        && let Err(err) = window.reload()
    {
        log::warn!("could not reload the Dori window: {err}");
    }
}

fn close_window(app: &AppHandle) {
    if let Some(window) = app.get_webview_window(DORI_FLOAT_WINDOW)
        && let Err(err) = window.close()
    {
        log::warn!("could not close the Dori window: {err}");
    }
}

fn apply_layout(app: &AppHandle, layout: Layout) {
    let Some(window) = app.get_webview_window(DORI_FLOAT_WINDOW) else {
        log::warn!("the Dori window is missing");
        return;
    };
    let size = match layout {
        Layout::Hidden => {
            if let Err(err) = window.hide() {
                log::warn!("could not hide the Dori window: {err}");
            }
            return;
        }
        Layout::Collapsed => COLLAPSED_SIZE,
        Layout::Expanded => EXPANDED_SIZE,
    };

    let state = app.state::<DoriFloatState>();
    let first_show = !state.placed.load(Ordering::SeqCst);
    match place_window(app, &window, size, first_show) {
        Ok(()) => state.placed.store(true, Ordering::SeqCst),
        Err(err) => log::warn!("could not place the Dori window: {err}"),
    }

    // The collapsed button shows without taking focus from the app in front; the open chat
    // takes it, for typing.
    let expanded = layout == Layout::Expanded;
    if let Err(err) = window.set_focusable(expanded) {
        log::warn!("could not set whether the Dori window takes focus: {err}");
    }
    if let Err(err) = window.show() {
        log::warn!("could not show the Dori window: {err}");
    }
    if expanded && let Err(err) = window.set_focus() {
        log::warn!("could not focus the Dori window: {err}");
    }
}

/// Resizes the window to `size` (logical) inside its monitor's work area: keeping its
/// bottom-right corner, or on the first show putting that corner at the work area's.
fn place_window(
    app: &AppHandle,
    window: &WebviewWindow,
    size: (f64, f64),
    first_show: bool,
) -> tauri::Result<()> {
    // The first show follows the main window's monitor; later ones stay where Dori was dragged.
    let main_monitor = || {
        app.get_webview_window(MAIN_WINDOW)
            .and_then(|main| main.current_monitor().ok().flatten())
    };
    let monitor = if first_show { main_monitor() } else { None };
    let monitor = match monitor {
        Some(monitor) => Some(monitor),
        None => window.current_monitor()?,
    };
    let Some(monitor) = monitor.or(window.primary_monitor()?) else {
        log::warn!("no monitor to place the Dori window on");
        return Ok(());
    };

    let scale = monitor.scale_factor();
    let area = monitor.work_area();
    let work_area = Rect {
        x: f64::from(area.position.x),
        y: f64::from(area.position.y),
        width: f64::from(area.size.width),
        height: f64::from(area.size.height),
    };
    let anchor = if first_show {
        None
    } else {
        let position = window.outer_position()?;
        let current = window.outer_size()?;
        Some((
            f64::from(position.x) + f64::from(current.width),
            f64::from(position.y) + f64::from(current.height),
        ))
    };
    let frame = place(
        work_area,
        anchor,
        (size.0 * scale, size.1 * scale),
        MARGIN * scale,
    );

    window.set_size(PhysicalSize::new(
        frame.width.round() as u32,
        frame.height.round() as u32,
    ))?;
    window.set_position(PhysicalPosition::new(
        frame.x.round() as i32,
        frame.y.round() as i32,
    ))
}

/// A rectangle in physical pixels.
#[derive(Clone, Copy, Debug, PartialEq)]
struct Rect {
    x: f64,
    y: f64,
    width: f64,
    height: f64,
}

/// Where a window of `size` goes in `work_area`: its bottom-right corner at `anchor`, or
/// `margin` inside the work area's bottom-right corner without one. The size shrinks to fit the
/// work area less `margin` on each side, and the result stays inside the work area.
fn place(work_area: Rect, anchor: Option<(f64, f64)>, size: (f64, f64), margin: f64) -> Rect {
    let width = size.0.min(work_area.width - 2.0 * margin).max(1.0);
    let height = size.1.min(work_area.height - 2.0 * margin).max(1.0);
    let right_edge = work_area.x + work_area.width;
    let bottom_edge = work_area.y + work_area.height;
    let (right, bottom) = anchor.unwrap_or((right_edge - margin, bottom_edge - margin));
    Rect {
        x: (right - width).min(right_edge - width).max(work_area.x),
        y: (bottom - height).min(bottom_edge - height).max(work_area.y),
        width,
        height,
    }
}

#[cfg(test)]
mod tests {
    use super::{Layout, Rect, place};

    const WORK_AREA: Rect = Rect {
        x: 0.0,
        y: 25.0,
        width: 1440.0,
        height: 875.0,
    };

    #[test]
    fn first_show_anchors_to_bottom_right_with_margin() {
        let frame = place(WORK_AREA, None, (88.0, 88.0), 16.0);

        assert_eq!(
            frame,
            Rect {
                x: 1440.0 - 16.0 - 88.0,
                y: 900.0 - 16.0 - 88.0,
                width: 88.0,
                height: 88.0,
            }
        );
    }

    #[test]
    fn resizing_keeps_the_bottom_right_corner() {
        let frame = place(WORK_AREA, Some((700.0, 800.0)), (420.0, 680.0), 16.0);

        assert_eq!(frame.x + frame.width, 700.0);
        assert_eq!(frame.y + frame.height, 800.0);
        assert_eq!((frame.width, frame.height), (420.0, 680.0));
    }

    #[test]
    fn expanding_clamps_size_and_position_into_the_work_area() {
        let small = Rect {
            x: 100.0,
            y: 0.0,
            width: 400.0,
            height: 600.0,
        };

        let frame = place(small, Some((150.0, 200.0)), (420.0, 680.0), 16.0);

        assert_eq!(
            frame,
            Rect {
                x: 100.0,
                y: 0.0,
                width: 368.0,
                height: 568.0,
            }
        );
    }

    #[test]
    fn layout_reads_the_page_names() {
        let layouts: Vec<Layout> =
            serde_json::from_str(r#"["hidden", "collapsed", "expanded"]"#).unwrap();

        assert_eq!(
            layouts,
            [Layout::Hidden, Layout::Collapsed, Layout::Expanded]
        );
    }
}
