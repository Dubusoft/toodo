/** The Capacitor 8 mobile shell (iOS and Android), reached through the `Capacitor` global it injects. */
import {
  deferUnsubscribe,
  PlatformError,
  type AppUpdate,
  type CapacitorListenerHandle,
  type Platform,
  type Unsubscribe,
} from "@/platform/types";
import { readChatNotifications, settledNotifications, type PickNotifications } from "@/web/chat-notifications";

type CapacitorGlobal = NonNullable<Window["Capacitor"]>;

/**
 * The plugin `secureStore` uses, which the shell provides over the iOS Keychain and the
 * Android Keystore: `get({ key }) -> { value: string | null }`, `set({ key, value })`,
 * `remove({ key })`.
 */
export const SECURE_STORAGE_PLUGIN = "ToodoSecureStorage";

/** The plugin `scanQr` uses: `@capacitor-mlkit/barcode-scanning`. */
export const BARCODE_SCANNER_PLUGIN = "BarcodeScanner";

/**
 * The plugin `pushRegister` takes the device's envelope key from, which both shells provide:
 * `get() -> { publicKey, environment?, clears? }`, creating the X25519 key on the first call. Only iOS answers an
 * environment: the server rejects one for FCM. `clears` is true on the Android builds that handle the server's silent
 * signal to take a notification out of the tray.
 */
export const PUSH_KEY_PLUGIN = "ToodoPushKey";

/**
 * The plugin `saveFile` uses, which both shells provide: `open({ name, type, data })` keeps the file, `data` its bytes in
 * base64, in the app's cache and shows it in the system's viewer for `type` (Android) or Quick Look (iOS).
 */
export const FILES_PLUGIN = "ToodoFiles";

/**
 * The live-update plugin, `@capgo/capacitor-updater`, which swaps the web bundle from our own update endpoint. A store
 * build older than the plugin does not have it.
 */
export const UPDATER_PLUGIN = "CapacitorUpdater";

/**
 * The injected `Capacitor.Plugins` hand back the listener handle itself (`native-bridge.js`), while plugins
 * built with `@capacitor/core` hand back a promise of it; the adapter takes either.
 */
type Listen<Events> = {
  addListener<E extends keyof Events & string>(
    event: E,
    cb: (data: Events[E]) => void,
  ): CapacitorListenerHandle | Promise<CapacitorListenerHandle>;
};

type AppPlugin = Listen<{
  appStateChange: { isActive: boolean };
  appUrlOpen: { url: string };
  backButton: { canGoBack: boolean };
}> & {
  getLaunchUrl(): Promise<{ url: string } | undefined>;
  getInfo(): Promise<{ version: string }>;
  /** Finishes the Android activity; iOS has no such call. */
  exitApp(): Promise<void>;
};
type NetworkPlugin = Listen<{ networkStatusChange: { connected: boolean } }>;
type BrowserPlugin = { open(options: { url: string }): Promise<void>; close(): Promise<void> };
type PushPlugin = Listen<{
  registration: { value: string };
  registrationError: { error: string };
  pushNotificationActionPerformed: { notification: { data?: Record<string, unknown> } };
}> & {
  requestPermissions(): Promise<{ receive: string }>;
  /** Answers without asking; Android below 13 needs no permission and answers `granted`. */
  checkPermissions(): Promise<{ receive: "prompt" | "prompt-with-rationale" | "granted" | "denied" }>;
  register(): Promise<void>;
  /** The notifications the OS shows: `id` and `tag` as Android posted them (iOS has no tag), `data` the carried keys. */
  getDeliveredNotifications(): Promise<{ notifications: DeliveredPush[] }>;
  /** Android cancels each by `tag` and `id`, iOS by `id`. Both reject on iOS until `register()` ran this session. */
  removeDeliveredNotifications(options: { notifications: Pick<DeliveredPush, "id" | "tag">[] }): Promise<void>;
};
type DeliveredPush = { id: string | number; tag?: string; data?: Record<string, unknown> };
type SecureStoragePlugin = {
  get(options: { key: string }): Promise<{ value: string | null }>;
  set(options: { key: string; value: string }): Promise<void>;
  remove(options: { key: string }): Promise<void>;
};
type PushKeyPlugin = {
  get(): Promise<{ publicKey: string; environment?: "sandbox" | "production"; clears?: boolean }>;
};
type FilesPlugin = {
  open(options: { name: string; type: string; data: string }): Promise<void>;
};
/** The part of the plugin's `BundleInfo` the adapter reads: `builtin` is the bundle shipped inside the store build. */
type UpdaterBundle = { id: string; version: string; status: string };
type UpdaterPlugin = Listen<{
  updateAvailable: { bundle: UpdaterBundle };
  setNext: { bundle: UpdaterBundle };
}> & {
  /** Marks the running bundle as good; a downloaded bundle that never calls it is rolled back. */
  notifyAppReady(): Promise<unknown>;
  /** The bundle queued to run at the next background, or null when none is. */
  getNextBundle(): Promise<UpdaterBundle | null>;
  current(): Promise<{ bundle: UpdaterBundle }>;
  /** Reloads the app into the bundle at once. */
  set(options: { id: string }): Promise<void>;
};
type BarcodeScannerPlugin = {
  isSupported(): Promise<{ supported: boolean }>;
  requestPermissions(): Promise<{ camera: string }>;
  scan(options: { formats: string[] }): Promise<{ barcodes: { rawValue: string }[] }>;
};

type Plugins = {
  App: AppPlugin;
  Network: NetworkPlugin;
  Browser: BrowserPlugin;
  PushNotifications: PushPlugin;
  [SECURE_STORAGE_PLUGIN]: SecureStoragePlugin;
  [BARCODE_SCANNER_PLUGIN]: BarcodeScannerPlugin;
  [PUSH_KEY_PLUGIN]: PushKeyPlugin;
  [FILES_PLUGIN]: FilesPlugin;
  [UPDATER_PLUGIN]: UpdaterPlugin;
};

/** The bytes of `file` in base64, as the bridge carries them. */
function base64(file: Blob): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    // A data URL: `data:<type>;base64,<bytes>`.
    reader.onload = () => resolve(String(reader.result).slice(String(reader.result).indexOf(",") + 1));
    reader.onerror = () => reject(reader.error);
    reader.readAsDataURL(file);
  });
}

export function createCapacitorPlatform(capacitor: CapacitorGlobal): Platform {
  function plugin<N extends keyof Plugins>(name: N): Plugins[N] {
    const found = capacitor.Plugins[name];
    if (found === undefined) {
      throw new PlatformError("unsupported", `The Capacitor plugin ${name} is not installed.`);
    }
    return found as Plugins[N];
  }

  const listen = (pending: CapacitorListenerHandle | Promise<CapacitorListenerHandle>): Unsubscribe =>
    deferUnsubscribe(Promise.resolve(pending).then((handle) => () => handle.remove()));

  const onAppState = (active: boolean, cb: () => void) =>
    listen(plugin("App").addListener("appStateChange", ({ isActive }) => isActive === active && cb()));

  /** The URL a cold start was launched with goes to the first subscriber only: it stays the launch URL afterwards. */
  let launchUrlTaken = false;

  function onOpenUrl(cb: (url: string) => void): Unsubscribe {
    const app = plugin("App");
    let stopped = false;
    const stop = listen(
      app.addListener("appUrlOpen", ({ url }) => {
        // The link may be the sign-in handback from the in-app browser sheet, which would stay on top of the app.
        plugin("Browser").close().catch(() => {}); // Rejects when no browser is open, which is fine.
        cb(url);
      }),
    );
    if (!launchUrlTaken) {
      launchUrlTaken = true;
      void app.getLaunchUrl().then((launch) => {
        if (!stopped && launch?.url) cb(launch.url);
      });
    }
    return () => {
      stopped = true;
      stop();
    };
  }

  async function pushRegister() {
    const ios = capacitor.getPlatform?.() === "ios";
    // The server seals every notification to the device's key, so it is read before anything is asked.
    const { publicKey, environment, clears } = await plugin(PUSH_KEY_PLUGIN).get();
    const push = plugin("PushNotifications");
    const { receive } = await push.requestPermissions();
    if (receive !== "granted") {
      throw new PlatformError("denied", "Push notifications were not allowed.");
    }
    const handles: (CapacitorListenerHandle | Promise<CapacitorListenerHandle>)[] = [];
    try {
      const token = await new Promise<string>((resolve, reject) => {
        handles.push(
          push.addListener("registration", ({ value }) => resolve(value)),
          push.addListener("registrationError", ({ error }) => reject(new PlatformError("failed", error))),
        );
        push.register().catch(reject);
      });
      const device = { kind: "native", token, publicKey, ...(clears ? { clears: true as const } : {}) } as const;
      return ios ? { ...device, platform: "apns" as const, environment } : { ...device, platform: "fcm" as const };
    } finally {
      handles.forEach((handle) => void Promise.resolve(handle).then((h) => h.remove()));
    }
  }

  async function pushPermission() {
    const { receive } = await plugin("PushNotifications").checkPermissions();
    // Android answers prompt-with-rationale once the person refused, which counts as a decision.
    return receive === "prompt" ? "prompt" : receive === "granted" ? "granted" : "denied";
  }

  /** Takes the delivered notifications that `pick` picks out of the tray. */
  async function removeDelivered(pick: PickNotifications) {
    try {
      const push = plugin("PushNotifications");
      const { notifications } = await push.getDeliveredNotifications();
      const done = await pick(notifications);
      if (done.length > 0) {
        await push.removeDeliveredNotifications({ notifications: done.map(({ id, tag }) => ({ id, tag })) });
      }
    } catch {
      // Best effort: iOS refuses both calls until push registered this session, and the tray keeps them then.
    }
  }

  /**
   * The downloaded bundle waiting to be applied: the plugin queues it as the next one once the download succeeds, and
   * the builtin bundle or the one already running is no update.
   */
  async function readyBundle(updater: UpdaterPlugin): Promise<UpdaterBundle | null> {
    const next = await updater.getNextBundle();
    if (next === null || next.status !== "success" || next.id === "builtin") return null;
    return next.id === (await updater.current()).bundle.id ? null : next;
  }

  /**
   * The live-update plugin's side of `AppUpdate`, absent in a store build older than the plugin. With `atBackground`
   * updates the plugin downloads in the foreground and applies the bundle only when the app next goes to the
   * background, so this tells the person a bundle is waiting and lets them reload into it sooner.
   */
  function liveUpdate(): Pick<AppUpdate, "ready" | "onReady" | "restart"> {
    if (capacitor.Plugins[UPDATER_PLUGIN] === undefined) return {};
    return {
      ready: async () => (await readyBundle(plugin(UPDATER_PLUGIN)))?.version ?? null,
      // Either event may announce a queued download, depending on the plugin's update flow.
      onReady: (cb) => {
        const updater = plugin(UPDATER_PLUGIN);
        const stopAvailable = listen(updater.addListener("updateAvailable", ({ bundle }) => cb(bundle.version)));
        const stopNext = listen(updater.addListener("setNext", ({ bundle }) => cb(bundle.version)));
        return () => {
          stopAvailable();
          stopNext();
        };
      },
      restart: async () => {
        const updater = plugin(UPDATER_PLUGIN);
        const bundle = await readyBundle(updater);
        if (bundle !== null) await updater.set({ id: bundle.id });
      },
    };
  }

  async function scanQr() {
    const scanner = plugin(BARCODE_SCANNER_PLUGIN);
    if (!(await scanner.isSupported()).supported) return null;
    if ((await scanner.requestPermissions()).camera !== "granted") return null;
    const { barcodes } = await scanner.scan({ formats: ["QR_CODE"] });
    return barcodes[0]?.rawValue ?? null;
  }

  return {
    kind: "capacitor",
    onResume: (cb) => onAppState(true, cb),
    onPause: (cb) => onAppState(false, cb),
    onNetwork: (cb) =>
      listen(plugin("Network").addListener("networkStatusChange", ({ connected }) => cb(connected))),
    onOpenUrl,
    onNotificationOpen: (cb) =>
      listen(
        plugin("PushNotifications").addListener("pushNotificationActionPerformed", ({ notification }) =>
          cb(notification.data ?? {}),
        ),
      ),
    clearChatNotifications: (place, upTo) => removeDelivered(readChatNotifications(place, upTo)),
    clearSettledNotifications: (settled) => removeDelivered(settledNotifications(settled)),
    onBackButton: (cb) => listen(plugin("App").addListener("backButton", ({ canGoBack }) => cb(canGoBack))),
    // Optional, unlike the other plugins: without it nothing replaces the bundle, so there is nothing to confirm.
    appReady: async () => {
      if (capacitor.Plugins[UPDATER_PLUGIN] !== undefined) await plugin(UPDATER_PLUGIN).notifyAppReady();
    },
    exitApp: () => plugin("App").exitApp(),
    secureStore: {
      get: async (key) => (await plugin(SECURE_STORAGE_PLUGIN).get({ key })).value,
      set: (key, value) => plugin(SECURE_STORAGE_PLUGIN).set({ key, value }),
      remove: (key) => plugin(SECURE_STORAGE_PLUGIN).remove({ key }),
    },
    pushRegister,
    pushPermission,
    openUrl: (url) => plugin("Browser").open({ url }),
    saveFile: async (file) => plugin(FILES_PLUGIN).open({ name: file.name, type: file.type, data: await base64(file) }),
    scanQr,
    // Only the desktop shell has a tray and update notifications of its own.
    setShellTexts: async () => {},
    server: null,
    // The stores update the app, so the installed version is all `status` knows and there is no installer to run; the
    // live-update plugin only swaps the web bundle, which `ready`, `onReady`, and `restart` report and apply.
    appUpdate: {
      status: async () => ({ version: (await plugin("App").getInfo()).version, latest: null, error: null }),
      ...liveUpdate(),
    },
  };
}
