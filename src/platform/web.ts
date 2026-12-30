/** The browser: the PWA as it always behaved. */
import { PlatformError, type Platform, type Unsubscribe } from "@/platform/types";
import { closeShownNotifications, readChatNotifications, settledNotifications } from "@/web/chat-notifications";

/** Prefix of the `localStorage` keys `secureStore` writes, apart from the app's other keys. */
export const SECURE_KEY_PREFIX = "toodo-secure:";

/** Calls `cb` when the page becomes visible (`visible`) or hidden. */
function onVisibility(visible: boolean, cb: () => void): Unsubscribe {
  const listener = () => {
    if ((document.visibilityState === "visible") === visible) cb();
  };
  document.addEventListener("visibilitychange", listener);
  return () => document.removeEventListener("visibilitychange", listener);
}

/** Calls `cb` on the browser's `online` and `offline` events. */
export function onNetworkEvents(cb: (online: boolean) => void): Unsubscribe {
  const online = () => cb(true);
  const offline = () => cb(false);
  addEventListener("online", online);
  addEventListener("offline", offline);
  return () => {
    removeEventListener("online", online);
    removeEventListener("offline", offline);
  };
}

/** Downloads `file` under its name through a link to it. */
export async function downloadFile(file: File): Promise<void> {
  const url = URL.createObjectURL(file);
  const link = document.createElement("a");
  link.href = url;
  link.download = file.name;
  link.click();
  setTimeout(() => URL.revokeObjectURL(url), 0);
}

export function createWebPlatform(): Platform {
  return {
    kind: "web",
    onResume: (cb) => onVisibility(true, cb),
    onPause: (cb) => onVisibility(false, cb),
    onNetwork: onNetworkEvents,
    // Nothing opens a browser tab with a URL after it loaded: a link opens a page of its own.
    onOpenUrl: () => () => {},
    // A browser's notification clicks come through the service worker (`listenForOpenChat`).
    onNotificationOpen: () => () => {},
    clearChatNotifications: (place, upTo) => closeShownNotifications(readChatNotifications(place, upTo)),
    clearSettledNotifications: (settled) => closeShownNotifications(settledNotifications(settled)),
    // The browser's back button is its own, and a page cannot close the browser.
    onBackButton: () => () => {},
    // A browser loads its build from the server and has no bundle to keep.
    appReady: async () => {},
    exitApp: async () => {
      throw new PlatformError("unsupported", "A browser tab cannot close the app.");
    },
    // A browser has no keychain: this keeps secrets where the rest of the app keeps its state.
    secureStore: {
      get: async (key) => localStorage.getItem(SECURE_KEY_PREFIX + key),
      set: async (key, value) => localStorage.setItem(SECURE_KEY_PREFIX + key, value),
      remove: async (key) => localStorage.removeItem(SECURE_KEY_PREFIX + key),
    },
    pushRegister: async () => ({ kind: "webpush" }),
    pushPermission: async () => {
      if (!("Notification" in window)) return "denied";
      return Notification.permission === "default" ? "prompt" : Notification.permission;
    },
    openUrl: async (url) => {
      window.open(url, "_blank", "noopener,noreferrer");
    },
    saveFile: downloadFile,
    // Scanning in a browser needs a camera view of its own; the web app offers none yet.
    scanQr: async () => null,
    // Only the desktop shell has a tray and update notifications of its own.
    setShellTexts: async () => {},
    server: null,
  };
}
