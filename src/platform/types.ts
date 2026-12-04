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

/** How the floating Dori window shows: not at all, as the chat button alone, or with the chat open. */
export type DoriFloatLayout = "hidden" | "collapsed" | "expanded";

/**
 * Dori floating on the desktop in an always-on-top window of its own (`dori-float`), outside the app's window. The
 * main window asks it to open the chat, and it asks the main window to show a task.
 */
export interface DoriFloat {
  /** Whether the floating window is turned on; on by default. */
  enabled(): Promise<boolean>;
  /** Turns the floating window on or off, here or from the tray; either way `onEnabledChange` tells every window. */
  setEnabled(enabled: boolean): Promise<void>;
  onEnabledChange(cb: (enabled: boolean) => void): Unsubscribe;
  /** Sizes and shows or hides the floating window; called by that window's page. */
  setLayout(layout: DoriFloatLayout): Promise<void>;
  /** Shows the task in the main window, bringing it up. */
  openTask(id: number): Promise<void>;
  /** Calls `cb` in the main window with each task the floating window asks it to show. */
  onOpenTask(cb: (id: number) => void): Unsubscribe;
  /** Opens the floating window's chat, at `target` (the chat's `ChatOpening`) or where it was. */
  openChat(target: unknown): Promise<void>;
  /** Calls `cb` in the floating window with each chat opening the main window asks for. */
  onOpenChat(cb: (target: unknown) => void): Unsubscribe;
  /** Moves the floating window with the pointer that is pressed, until it is released. */
  startDragging(): Promise<void>;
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
   * Calls `cb` on each press of the Android back button or gesture, with whether the web view has an entry to go
   * back to. While anything listens the shell no longer goes back by itself, so `cb` has to. Never calls outside the
   * mobile app, whose back is the browser's own.
   */
  onBackButton(cb: (canGoBack: boolean) => void): Unsubscribe;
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
  /** Scans a QR code with the camera; null when cancelled or unsupported. */
  scanQr(): Promise<string | null>;
  /** The local server the desktop shell manages; null outside Tauri. */
  readonly server: DesktopServer | null;
  /** Dori floating on the desktop; null outside Tauri. */
  readonly doriFloat: DoriFloat | null;
}

/** Whether this page is the desktop shell's floating Dori window rather than the app's own. */
export function isDoriFloatWindow(win: Window = window): boolean {
  return win.__TOODO_DORI_FLOAT__ === true;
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
    /** Set by the desktop shell before any script runs in its floating Dori window. */
    __TOODO_DORI_FLOAT__?: boolean;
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
