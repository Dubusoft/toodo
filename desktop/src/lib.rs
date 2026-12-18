//! The Toodo desktop shell: one window on the bundled web app, kept alive in the tray, with
//! the native commands of `src/platform/tauri.ts`.

mod close_notice;
mod secure_store;
mod server;
mod shell_texts;
mod tray;
mod updater;

use tauri::{AppHandle, Emitter, Manager, Url, WindowEvent};
use tauri_plugin_deep_link::DeepLinkExt;
use tauri_plugin_log::{Target, TargetKind};

const MAIN_WINDOW: &str = "main";

/// The event that carries the `toodo:` URLs the app was opened with to the web app.
const DEEP_LINK_EVENT: &str = "deep-link";

pub fn run() {
    tauri::Builder::default()
        // First, so a second launch hands its arguments (and deep links) to the running app
        // and exits before any other plugin starts.
        .plugin(tauri_plugin_single_instance::init(|app, argv, _cwd| {
            log::info!("second instance started with {argv:?}");
            show_main_window(app);
        }))
        .plugin(
            tauri_plugin_log::Builder::new()
                .clear_targets()
                .targets([
                    Target::new(TargetKind::Stdout),
                    Target::new(TargetKind::LogDir { file_name: None }),
                ])
                .level(log::LevelFilter::Info)
                .build(),
        )
        .plugin(tauri_plugin_deep_link::init())
        .plugin(tauri_plugin_notification::init())
        .plugin(tauri_plugin_opener::init())
        .plugin(tauri_plugin_updater::Builder::new().build())
        .manage(server::ServerState::default())
        .manage(updater::UpdaterState::default())
        .setup(|app| {
            let app = app.handle();
            setup_deep_links(app)?;
            shell_texts::load(app);
            tray::build(app)?;
            updater::check_on_schedule(app.clone());
            server::ensure_on_startup(app.clone());
            Ok(())
        })
        .on_window_event(|window, event| {
            // Closing the window keeps the app running in the tray; Quit in the tray menu ends it.
            if window.label() == MAIN_WINDOW
                && let WindowEvent::CloseRequested { api, .. } = event
            {
                api.prevent_close();
                if let Err(err) = window.hide() {
                    log::warn!("could not hide the main window: {err}");
                }
                close_notice::show_once(window.app_handle());
            }
        })
        .invoke_handler(tauri::generate_handler![
            secure_store::secure_store_get,
            secure_store::secure_store_set,
            secure_store::secure_store_remove,
            server::server_enable_linger,
            server::server_install,
            server::remote::server_remote,
            server::server_status,
            server::server_uninstall,
            server::server_update,
            shell_texts::shell_set_texts,
            updater::desktop_app_status,
            updater::desktop_app_update,
            updater::desktop_app_update_ready,
            updater::desktop_app_restart_to_update,
        ])
        .build(tauri::generate_context!())
        .expect("error while building the Toodo desktop shell")
        .run(|app, event| match event {
            // An update downloaded but not restarted to installs as the app quits, so the next
            // launch is the new version.
            tauri::RunEvent::Exit => updater::install_on_exit(app),
            // The dock icon brings back a window hidden to the tray.
            #[cfg(target_os = "macos")]
            tauri::RunEvent::Reopen { .. } => show_main_window(app),
            _ => {}
        });
}

/// Brings the main window to the front, wherever it was: hidden, minimized, or behind others.
pub(crate) fn show_main_window(app: &AppHandle) {
    let Some(window) = app.get_webview_window(MAIN_WINDOW) else {
        log::warn!("the main window is missing");
        return;
    };
    // Each step is best effort: a window that fails to unminimize can still take focus.
    for (step, result) in [
        ("show", window.show()),
        ("unminimize", window.unminimize()),
        ("focus", window.set_focus()),
    ] {
        if let Err(err) = result {
            log::warn!("could not {step} the main window: {err}");
        }
    }
}

fn setup_deep_links(app: &AppHandle) -> Result<(), Box<dyn std::error::Error>> {
    // Installers register the scheme on Linux and Windows; a dev run registers it itself.
    #[cfg(all(debug_assertions, any(target_os = "linux", windows)))]
    app.deep_link().register_all()?;

    let handle = app.clone();
    app.deep_link()
        .on_open_url(move |event| open_deep_links(&handle, event.urls()));
    // A link that launched the app arrives before the page listens, so the event can be missed;
    // the web app can read it again with `plugin:deep-link|get_current`.
    if let Some(urls) = app.deep_link().get_current()? {
        open_deep_links(app, urls);
    }
    Ok(())
}

fn open_deep_links(app: &AppHandle, urls: Vec<Url>) {
    for url in &urls {
        log::info!("deep link: {}", deep_link_log_message(url));
    }
    let urls: Vec<String> = urls.into_iter().map(String::from).collect();
    if let Err(err) = app.emit(DEEP_LINK_EVENT, &urls) {
        log::warn!("could not send deep links to the web app: {err}");
    }
    show_main_window(app);
}

/// The deep link as logged: without its fragment, which can carry a one-time toodo.dev sign-in grant.
fn deep_link_log_message(url: &Url) -> String {
    let mut url_without_fragment = url.clone();
    let had_fragment = url_without_fragment.fragment().is_some();
    url_without_fragment.set_fragment(None);

    if had_fragment {
        format!("{url_without_fragment} (fragment omitted)")
    } else {
        url_without_fragment.to_string()
    }
}

#[cfg(test)]
mod tests {
    use super::deep_link_log_message;
    use tauri::Url;

    #[test]
    fn deep_link_log_message_omits_fragment() {
        let url = Url::parse("toodo://open#host=example&grant=secret").unwrap();

        let message = deep_link_log_message(&url);

        assert!(!message.contains("grant"));
        assert!(message.contains("(fragment omitted)"));
    }

    #[test]
    fn deep_link_log_message_keeps_url_without_fragment_unchanged() {
        let url = Url::parse("toodo://open?host=example").unwrap();

        assert_eq!(deep_link_log_message(&url), url.to_string());
    }
}
