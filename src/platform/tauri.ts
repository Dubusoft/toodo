/** The Tauri 2 desktop shell, reached through the `__TAURI_INTERNALS__` it injects. */
import type { RemoteAccessView } from "@/lib/remote-access";
import {
  deferUnsubscribe,
  PlatformError,
  type DesktopServerStatus,
  type DoriFloatLayout,
  type Platform,
  type Unsubscribe,
} from "@/platform/types";
import { onNetworkEvents } from "@/platform/web";
import { closeReadChatNotifications } from "@/web/chat-notifications";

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
  /** `()` -> `bool`: whether the floating Dori window is on (`<app_config_dir>/dori-float.json`, on by default). */
  "dori_float_enabled",
  /** `{ enabled }` -> `()`: saves it, opens or closes the window, checks the tray item, and sends `dori-float-enabled`. */
  "dori_float_set_enabled",
  /** `{ layout: "hidden" | "collapsed" | "expanded" }` -> `()`: hides the floating window, or sizes and shows it. */
  "dori_float_layout",
  /** `{ id }` -> `()`: sends `dori-float-open-task` to the main window and shows it. */
  "dori_float_open_task",
  /** `{ target }` -> `()`: sends `dori-float-open-chat` to the floating window, if it is open. */
  "dori_float_open_chat",
] as const;

/** The plugin command `openUrl` uses: the shell must enable `tauri-plugin-opener`. */
export const TAURI_OPEN_URL_COMMAND = "plugin:opener|open_url";

/** The event the shell sends each `toodo:` link the app is opened with in, as a list of URL strings (`desktop/src/lib.rs`). */
export const TAURI_DEEP_LINK_EVENT = "deep-link";

/** The plugin command that returns the links the app was launched with (`string[] | null`), from `tauri-plugin-deep-link`. */
export const TAURI_LAUNCH_LINKS_COMMAND = "plugin:deep-link|get_current";

/** The label of the floating Dori window (`desktop/src/dori_float.rs`). */
export const TAURI_DORI_FLOAT_WINDOW = "dori-float";

/** The plugin command that drags a window; the floating window's capability allows it. */
export const TAURI_START_DRAGGING_COMMAND = "plugin:window|start_dragging";

/** The events of the floating Dori window: whether it is on (`bool`), a task to show (`number`), a chat opening (JSON). */
export const TAURI_DORI_FLOAT_EVENTS = {
  enabled: "dori-float-enabled",
  openTask: "dori-float-open-task",
  openChat: "dori-float-open-chat",
} as const;

type ShellCommand = (typeof TAURI_SHELL_COMMANDS)[number];

export function createTauriPlatform(internals: TauriInternals): Platform {
  const invoke = <T = void>(
    cmd: ShellCommand | typeof TAURI_OPEN_URL_COMMAND | typeof TAURI_START_DRAGGING_COMMAND,
    args?: Record<string, unknown>,
  ) =>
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
    // The desktop app gets Web Push, whose clicks come through the service worker.
    onNotificationOpen: () => () => {},
    clearChatNotifications: closeReadChatNotifications,
    // A desktop window has no back button; it closes from its title bar or tray.
    onBackButton: () => () => {},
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
    scanQr: async () => null,
    server: {
      install: () => invoke("server_install"),
      status: () => invoke<DesktopServerStatus>("server_status"),
      remote: (op) => invoke<RemoteAccessView>("server_remote", op === undefined ? undefined : { op }),
      update: () => invoke("server_update"),
      uninstall: () => invoke("server_uninstall"),
      enableLinger: () => invoke("server_enable_linger"),
    },
    doriFloat: {
      enabled: () => invoke<boolean>("dori_float_enabled"),
      setEnabled: (enabled) => invoke("dori_float_set_enabled", { enabled }),
      onEnabledChange: (cb) => listen<boolean>(TAURI_DORI_FLOAT_EVENTS.enabled, cb),
      setLayout: (layout: DoriFloatLayout) => invoke("dori_float_layout", { layout }),
      openTask: (id) => invoke("dori_float_open_task", { id }),
      onOpenTask: (cb) => listen<number>(TAURI_DORI_FLOAT_EVENTS.openTask, cb),
      openChat: (target) => invoke("dori_float_open_chat", { target: target ?? null }),
      onOpenChat: (cb) => listen<unknown>(TAURI_DORI_FLOAT_EVENTS.openChat, cb),
      startDragging: () => invoke(TAURI_START_DRAGGING_COMMAND, { label: TAURI_DORI_FLOAT_WINDOW }),
    },
  };
}
