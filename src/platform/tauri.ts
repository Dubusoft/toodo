/** The Tauri 2 desktop shell, reached through the `__TAURI_INTERNALS__` it injects. */
import type { RemoteAccessView } from "@/lib/remote-access";
import { deferUnsubscribe, PlatformError, type AppUpdateStatus, type DesktopServerStatus, type Platform, type Unsubscribe } from "@/platform/types";
import { downloadFile, onNetworkEvents } from "@/platform/web";
import { closeShownNotifications, readChatNotifications, settledNotifications } from "@/web/chat-notifications";

type TauriInternals = NonNullable<Window["__TAURI_INTERNALS__"]>;

/** The custom commands the Rust shell must register (`tauri::generate_handler!`). */
export const TAURI_SHELL_COMMANDS = [
  /** `{ key }` -> `Option<String>` from the OS keychain. */
  "secure_store_get",
  /** `{ key, value }` -> `()`. */
  "secure_store_set",
  /** `{ key }` -> `()`. */
  "secure_store_remove",
  /** `()` -> `()`: installs `toodo-server` on this machine. */
  "server_install",
  /** `()` -> `{ installed: bool, running: bool, version: Option<String>, service: Option<String>, linger: Option<bool>, error: Option<String> }`. */
  "server_status",
  /** `{ op? }` -> the local host's remote-access view. */
  "server_remote",
  /** `()` -> `()`: updates the installed server. */
  "server_update",
  /** `()` -> `()`: removes the installed server; its data stays. */
  "server_uninstall",
  /** `()` -> `()`: keeps the systemd user service running after logout. */
  "server_enable_linger",
  /**
   * `{ texts }` -> `()`: the tray menu, update notifications, update-check result notifications, and first-close notice
   * texts in the UI language (`open`, `checkForUpdates`, `quit`, `restartToUpdate`, `downloadUpdate`,
   * `updateAvailable`, `upToDate`, `updateCheckFailed`, `updateReady`, `updateFailed`, `stillRunning`; `{version}` is
   * replaced by the shell).
   */
  "shell_set_texts",
  /** `()` -> `{ version, latest: Option<String>, error: Option<String> }`: the running app version and the newest release, checked without installing. */
  "desktop_app_status",
  /**
   * `()` -> `()`: the tray's update check from the window, without asking: downloads a newer release and returns once
   * it is ready (`app-update-ready`) or its download failed; a deb or rpm install opens the release page instead.
   */
  "desktop_app_update",
  /** `()` -> `Option<String>`: the version downloaded, verified, and ready to install; null when none is ready. */
  "desktop_app_update_ready",
  /**
   * `()` -> `()`: installs the ready update with no installer UI and relaunches the app; does nothing when none is
   * ready, and a failed install drops the ready update.
   */
  "desktop_app_restart_to_update",
] as const;

/** The plugin command `openUrl` uses: the shell must enable `tauri-plugin-opener`. */
export const TAURI_OPEN_URL_COMMAND = "plugin:opener|open_url";

/** The event the shell sends each `toodo:` link the app is opened with in, as a list of URL strings (`desktop/src/lib.rs`). */
export const TAURI_DEEP_LINK_EVENT = "deep-link";

/** The event the shell sends with the version each time an update finished downloading and is ready to install. */
export const TAURI_APP_UPDATE_READY_EVENT = "app-update-ready";

/** The plugin command that returns the links the app was launched with (`string[] | null`), from `tauri-plugin-deep-link`. */
export const TAURI_LAUNCH_LINKS_COMMAND = "plugin:deep-link|get_current";

type ShellCommand = (typeof TAURI_SHELL_COMMANDS)[number];

export function createTauriPlatform(internals: TauriInternals): Platform {
  const invoke = <T = void>(cmd: ShellCommand | typeof TAURI_OPEN_URL_COMMAND, args?: Record<string, unknown>) =>
    internals.invoke<T>(cmd, args);

  /** Listens to a Tauri event the way `@tauri-apps/api/event`'s `listen` does. */
  function listen<T>(event: string, handler: (payload: T) => void): Unsubscribe {
    const pending = internals
      .invoke<number>("plugin:event|listen", {
        event,
        target: { kind: "Any" },
        handler: internals.transformCallback((message) => handler((message as { payload: T }).payload)),
      })
      .then((eventId) => () => {
        window.__TAURI_EVENT_PLUGIN_INTERNALS__?.unregisterListener(event, eventId);
        return internals.invoke("plugin:event|unlisten", { event, eventId });
      });
    return deferUnsubscribe(pending);
  }

  /** The links a cold start was launched with go to the first subscriber only: they stay the launch links afterwards. */
  let launchLinksTaken = false;

  function onOpenUrl(cb: (url: string) => void): Unsubscribe {
    let stopped = false;
    const stop = listen<string[]>(TAURI_DEEP_LINK_EVENT, (urls) => urls.forEach((url) => cb(url)));
    // A link that launched the app can arrive before the page listens, so the page reads it again.
    if (!launchLinksTaken) {
      launchLinksTaken = true;
      internals.invoke<string[] | null>(TAURI_LAUNCH_LINKS_COMMAND).then(
        (urls) => {
          if (!stopped) urls?.forEach((url) => cb(url));
        },
        (error: unknown) => console.error("Toodo: could not read the links the app was launched with", error),
      );
    }
    return () => {
      stopped = true;
      stop();
    };
  }

  return {
    kind: "tauri",
    // A desktop window stays visible behind other windows, so focus tells a return to the app better than visibility.
    onResume: (cb) => listen("tauri://focus", cb),
    onPause: (cb) => listen("tauri://blur", cb),
    onNetwork: onNetworkEvents,
    // The shell registers the `toodo` scheme and sends each link it is opened with as the `deep-link` event.
    onOpenUrl,
    // The desktop app gets no pushes: its `tauri://` page cannot register a service worker, so the page shows its
    // notifications itself while the app runs (`src/web/push.ts`), and nothing reports their clicks.
    onNotificationOpen: () => () => {},
    clearChatNotifications: (place, upTo) => closeShownNotifications(readChatNotifications(place, upTo)),
    clearSettledNotifications: (settled) => closeShownNotifications(settledNotifications(settled)),
    // A desktop window has no back button; it closes from its title bar or tray.
    onBackButton: () => () => {},
    // The desktop shell has no live-updated bundle.
    appReady: async () => {},
    exitApp: async () => {
      throw new PlatformError("unsupported", "The desktop app closes from its window or tray.");
    },
    secureStore: {
      get: (key) => invoke<string | null>("secure_store_get", { key }),
      set: (key, value) => invoke("secure_store_set", { key, value }),
      remove: (key) => invoke("secure_store_remove", { key }),
    },
    pushRegister: async () => {
      throw new PlatformError("unsupported", "The desktop app has no native push notifications.");
    },
    pushPermission: async () => {
      throw new PlatformError("unsupported", "The desktop app has no native push notifications.");
    },
    openUrl: (url) => invoke(TAURI_OPEN_URL_COMMAND, { url }),
    saveFile: downloadFile,
    scanQr: async () => null,
    setShellTexts: (texts) => invoke("shell_set_texts", { texts }),
    server: {
      install: () => invoke("server_install"),
      status: () => invoke<DesktopServerStatus>("server_status"),
      remote: (op) => invoke<RemoteAccessView>("server_remote", op === undefined ? undefined : { op }),
      update: () => invoke("server_update"),
      uninstall: () => invoke("server_uninstall"),
      enableLinger: () => invoke("server_enable_linger"),
    },
    appUpdate: {
      status: () => invoke<AppUpdateStatus>("desktop_app_status"),
      update: () => invoke("desktop_app_update"),
      ready: () => invoke<string | null>("desktop_app_update_ready"),
      onReady: (cb) => listen<string>(TAURI_APP_UPDATE_READY_EVENT, cb),
      restart: () => invoke("desktop_app_restart_to_update"),
    },
  };
}
