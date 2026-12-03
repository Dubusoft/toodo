/** The Tauri 2 desktop shell, reached through the `__TAURI_INTERNALS__` it injects. */
import { deferUnsubscribe, PlatformError, type DesktopServerStatus, type Platform, type Unsubscribe } from "@/platform/types";
import { onNetworkEvents } from "@/platform/web";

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
  /** `()` -> `{ installed: bool, running: bool, version: Option<String>, service: Option<String>, linger: Option<bool> }`. */
  "server_status",
  /** `()` -> `()`: updates the installed server. */
  "server_update",
  /** `()` -> `()`: removes the installed server; its data stays. */
  "server_uninstall",
  /** `()` -> `()`: keeps the systemd user service running after logout. */
  "server_enable_linger",
] as const;

/** The plugin command `openUrl` uses: the shell must enable `tauri-plugin-opener`. */
export const TAURI_OPEN_URL_COMMAND = "plugin:opener|open_url";

type ShellCommand = (typeof TAURI_SHELL_COMMANDS)[number];

export function createTauriPlatform(internals: TauriInternals): Platform {
  const invoke = <T = void>(cmd: ShellCommand | typeof TAURI_OPEN_URL_COMMAND, args?: Record<string, unknown>) =>
    internals.invoke<T>(cmd, args);

  /** Listens to a Tauri event the way `@tauri-apps/api/event`'s `listen` does. */
  function listen(event: string, handler: () => void): Unsubscribe {
    const pending = internals
      .invoke<number>("plugin:event|listen", {
        event,
        target: { kind: "Any" },
        handler: internals.transformCallback(handler),
      })
      .then((eventId) => () => {
        window.__TAURI_EVENT_PLUGIN_INTERNALS__?.unregisterListener(event, eventId);
        return internals.invoke("plugin:event|unlisten", { event, eventId });
      });
    return deferUnsubscribe(pending);
  }

  return {
    kind: "tauri",
    // A desktop window stays visible behind other windows, so focus tells a return to the app better than visibility.
    onResume: (cb) => listen("tauri://focus", cb),
    onPause: (cb) => listen("tauri://blur", cb),
    onNetwork: onNetworkEvents,
    // The desktop shell registers no deep-link scheme, so the OS opens it with no URL.
    onOpenUrl: () => () => {},
    secureStore: {
      get: (key) => invoke<string | null>("secure_store_get", { key }),
      set: (key, value) => invoke("secure_store_set", { key, value }),
      remove: (key) => invoke("secure_store_remove", { key }),
    },
    pushRegister: async () => {
      throw new PlatformError("unsupported", "The desktop app has no native push notifications.");
    },
    openUrl: (url) => invoke(TAURI_OPEN_URL_COMMAND, { url }),
    scanQr: async () => null,
    server: {
      install: () => invoke("server_install"),
      status: () => invoke<DesktopServerStatus>("server_status"),
      update: () => invoke("server_update"),
      uninstall: () => invoke("server_uninstall"),
      enableLinger: () => invoke("server_enable_linger"),
    },
  };
}
