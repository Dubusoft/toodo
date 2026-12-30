/**
 * The contract between the web app and the runtime it runs in: a browser (the PWA), the
 * Tauri desktop shell, or the Capacitor mobile shell. Every shell loads the same bundled
 * web build; only the implementation of `Platform` differs (see `src/platform/index.ts`).
 */

import type { ChatMessageId, ChatPlace } from "@/lib/api";
import type { RemoteAccessView, RemoteOp } from "@/lib/remote-access";

export type PlatformKind = "web" | "tauri" | "capacitor";

/** Stops a subscription. Safe to call before a native listener finished registering. */
export type Unsubscribe = () => void;

/** Why a platform call failed: the runtime lacks the feature, the person refused it, or it broke. */
export type PlatformErrorCode = "unsupported" | "denied" | "failed";

export class PlatformError extends Error {
  constructor(
    readonly code: PlatformErrorCode,
    message: string,
  ) {
    super(message);
    this.name = "PlatformError";
  }
}

/** Key-value storage for secrets, kept by the OS keychain where the runtime has one. */
export interface SecureStore {
  /** The value stored under `key`, or null when there is none. */
  get(key: string): Promise<string | null>;
  set(key: string, value: string): Promise<void>;
  remove(key: string): Promise<void>;
}

/**
 * How this runtime receives push notifications. `webpush`: use the Web Push flow of
 * `src/web/push.ts`. `native`: the device token of the OS push service, with the device's X25519
 * public key the server seals each notification to (see `docs/push-gateway.md`).
 */
export type PushRegistration =
  | { readonly kind: "webpush" }
  | {
      readonly kind: "native";
      readonly platform: "apns" | "fcm";
      readonly token: string;
      /** The device's 32-byte X25519 public key, base64url without padding; its secret stays in native code. */
      readonly publicKey: string;
      /** The APNs environment the token belongs to; absent for FCM. */
      readonly environment?: "sandbox" | "production";
      /** Present when the app handles the server's silent signal to take a notification out of the tray. */
      readonly clears?: true;
    };

/** Whether the person allowed notifications, refused them, or has not been asked yet. */
export type PushPermission = "prompt" | "granted" | "denied";

export interface DesktopServerStatus {
  readonly installed: boolean;
  readonly running: boolean;
  /** The installed server's version, or null when none is installed. */
  readonly version: string | null;
  /** The service manager that runs the installed server (`task`: the Windows logon task), null when none is installed. */
  readonly service: "systemd" | "launchd" | "task" | "process" | null;
  /** On Linux with the systemd user service, whether it keeps running after logout; null elsewhere. */
  readonly linger: boolean | null;
  /** The last install, update, or start that failed, with the tail of the `toodo` output; null when none failed. `install` retries it. */
  readonly error: string | null;
}

/** The local `toodo-server` the desktop shell installs and runs on this machine. */
export interface DesktopServer {
  install(): Promise<void>;
  status(): Promise<DesktopServerStatus>;
  remote(op?: RemoteOp): Promise<RemoteAccessView>;
  update(): Promise<void>;
  /** Removes the installed server; its data stays. */
  uninstall(): Promise<void>;
  /** Keeps the systemd user service running after logout. */
  enableLinger(): Promise<void>;
}

/** What the app shell knows about its own version. */
export interface AppUpdateStatus {
  readonly version: string;
  /** The newest released version, or null when unknown or none is newer. */
  readonly latest: string | null;
  /** Why the latest version could not be determined; null when the check ran. */
  readonly error: string | null;
}

/** The app's own update, as far as the shell can see or run it. */
export interface AppUpdate {
  status(): Promise<AppUpdateStatus>;
  /**
   * Checks now and downloads a newer release without asking (a deb or rpm install opens its release page instead),
   * resolving once it is ready (see `onReady`) or its download failed, which the shell reports itself; absent where an
   * app store updates the app.
   */
  update?(): Promise<void>;
  /** The version downloaded and ready to install, or null while none is; absent where the shell readies none. */
  ready?(): Promise<string | null>;
  /** Calls `cb` with the version each time a download completes and its update becomes ready to install. */
  onReady?(cb: (version: string) => void): Unsubscribe;
  /**
   * Installs the ready update with no installer UI and relaunches the app; does nothing when none is ready. A ready
   * update the person does not restart into installs when the app quits.
   */
  restart?(): Promise<void>;
}

/** The texts the desktop shell shows itself; the shell replaces `{version}` in a template with the version. */
export interface ShellTexts {
  readonly open: string;
  readonly checkForUpdates: string;
  readonly quit: string;
  /** The tray's update item while an update is ready to install: it restarts into it. */
  readonly restartToUpdate: string;
  /** With `updateAvailable`, only where the app cannot install its updates itself: a deb or rpm install. */
  readonly downloadUpdate: string;
  readonly updateAvailable: string;
  /** `{version}` is the version of the running app. */
  readonly upToDate: string;
  readonly updateCheckFailed: string;
  /** The notification once a download the person started, from the tray or the window, is ready to install. */
  readonly updateReady: string;
  readonly updateFailed: string;
  /** The notice the first close of the window shows: the app keeps running in the tray. */
  readonly stillRunning: string;
}

export interface Platform {
  readonly kind: PlatformKind;
  /** Calls `cb` when the app comes back to the foreground (page shown, window focused, app resumed). */
  onResume(cb: () => void): Unsubscribe;
  /** Calls `cb` when the app goes to the background. */
  onPause(cb: () => void): Unsubscribe;
  /** Calls `cb` with whether the device has a network connection whenever that changes. */
  onNetwork(cb: (online: boolean) => void): Unsubscribe;
  /**
   * Calls `cb` with each URL the OS opens the app with: a universal link (`https://app.toodo.dev/#host=...`) or the
   * custom scheme (`toodo://...`), including the one a cold start was launched with.
   */
  onOpenUrl(cb: (url: string) => void): Unsubscribe;
  /**
   * Calls `cb` with the data of each notification the person taps in the mobile app, including the one that
   * launched it: the keys the server sent (`taskId`, `chat`, `channelId`, `threadId`), whose ids arrive as numeric
   * strings on Android and possibly as numbers on iOS. Never calls in a browser, which hears the service worker.
   */
  onNotificationOpen(cb: (data: Readonly<Record<string, unknown>>) => void): Unsubscribe;
  /**
   * Takes the chat notifications of `place` that reading it up to message `upTo` covers out of this device's
   * notification tray (see `readChatNotification`). Best effort: never rejects, and a failure leaves them shown.
   */
  clearChatNotifications(place: ChatPlace, upTo: ChatMessageId): Promise<void>;
  /**
   * Takes the notifications of decisions that are over out of this device's notification tray: `settled` answers which
   * of the tags of the shown ones are, and is not called while none may ask for a decision. Best effort like
   * `clearChatNotifications`.
   */
  clearSettledNotifications(settled: (tags: readonly string[]) => Promise<readonly string[]>): Promise<void>;
  /**
   * Calls `cb` on each press of the Android back button or gesture, with whether the web view has an entry to go
   * back to. While anything listens the shell no longer goes back by itself, so `cb` has to. Never calls outside the
   * mobile app, whose back is the browser's own.
   */
  onBackButton(cb: (canGoBack: boolean) => void): Unsubscribe;
  /**
   * Tells the mobile app's live-update plugin that this web bundle rendered, so it keeps the bundle instead of rolling
   * back to the previous one. A no-op where nothing updates the bundle, including a store build older than the plugin.
   */
  appReady(): Promise<void>;
  /** Closes the mobile app; rejects with a `PlatformError` where the runtime cannot. */
  exitApp(): Promise<void>;
  /** Storage for secrets such as tokens. */
  readonly secureStore: SecureStore;
  /** Registers for push notifications; rejects with a `PlatformError` when the runtime cannot. */
  pushRegister(): Promise<PushRegistration>;
  /** The notification permission as it stands, read without asking; `prompt` while the person has not decided. */
  pushPermission(): Promise<PushPermission>;
  /** Opens `url` outside the app: a new browser tab, or the system browser. */
  openUrl(url: string): Promise<void>;
  /**
   * Hands the person a file the app fetched, such as an attachment: a browser and the desktop shell download it under
   * its name; the mobile app, whose web view downloads nothing, opens it in the system's viewer for its type, from
   * which it can be shared or saved.
   */
  saveFile(file: File): Promise<void>;
  /** Scans a QR code with the camera; null when cancelled or unsupported. */
  scanQr(): Promise<string | null>;
  /** Gives the desktop shell its tray and update-notification texts in the UI language; other runtimes ignore it. */
  setShellTexts(texts: ShellTexts): Promise<void>;
  /** The local server the desktop shell manages; null outside Tauri. */
  readonly server: DesktopServer | null;
  /** The native app's version and update; absent in a browser, whose build reloads itself. */
  readonly appUpdate?: AppUpdate;
}

/** Turns a listener whose removal is known only later into an `Unsubscribe` usable at once. */
export function deferUnsubscribe(pending: Promise<() => unknown>): Unsubscribe {
  return () => void pending.then((stop) => stop());
}

/** A Capacitor plugin event subscription. */
export interface CapacitorListenerHandle {
  remove(): Promise<void>;
}

/** The globals the native shells inject into the web view, as far as the web app uses them. */
declare global {
  interface Window {
    __TAURI_INTERNALS__?: {
      invoke<T = unknown>(cmd: string, args?: Record<string, unknown>): Promise<T>;
      /** Registers `callback` for the shell to call; returns its id. */
      transformCallback(callback: (payload: unknown) => void, once?: boolean): number;
    };
    __TAURI_EVENT_PLUGIN_INTERNALS__?: {
      unregisterListener(event: string, eventId: number): void;
    };
    Capacitor?: {
      isNativePlatform?(): boolean;
      getPlatform?(): string;
      Plugins: Record<string, unknown>;
    };
  }
}
