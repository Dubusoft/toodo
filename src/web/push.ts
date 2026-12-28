/**
 * Web Push on this device. The browser subscribes with the server's public key, the server
 * keeps the subscription under this device's token and pushes alerts to it even while Toodo
 * is closed, and the service worker (see `vite-pwa.ts`) shows them and opens their task.
 *
 * The mobile app registers its OS push token instead (`PUT /api/push/native`, see
 * `docs/push-gateway.md`), with the device key the server seals each notification to.
 *
 * The desktop app gets no pushes: its page, served from `tauri://`, cannot register a service
 * worker. There notifications are local, kept in this computer's `localStorage` and shown by the
 * page while the app runs (see `pageShows`).
 */
import { en, type Messages } from "@/locales/en";
import type { ChatChannelId, ChatMessageId, ChatThreadId, TaskId } from "@/lib/bindings";
import { platform, type PushRegistration } from "@/platform";
import { isAppleMobile, runsInstalled } from "@/web/install";
import { apiRequest, isSignedIn } from "@/web/session";

/** Which notifications this device gets (see `PushKind` in `server/src/domain/push.ts`). */
export interface PushSettings {
  /** Chat: the agent's messages that wait on the people, and a thread starting to wait on their answer. */
  readonly important: boolean;
  /** Chat: every message of the agent connected over MCP. */
  readonly messages: boolean;
  /** Tasks: a task started. */
  readonly started: boolean;
  /** Tasks: a task is awaiting completion. */
  readonly completion: boolean;
  /** Tasks: a task was completed or concluded. */
  readonly finished: boolean;
}

/** Why the latest notification did not reach this device; `at` is in Unix seconds. */
export interface PushFailure {
  readonly message: string;
  readonly at: number;
}

/** What the server pushes to this device, whether through Web Push or the mobile app's registration. */
export interface DeviceSubscription {
  readonly settings: PushSettings;
  /** Kept until a notification reaches this device again. */
  readonly lastFailure: PushFailure | null;
}

/** A browser's Web Push subscription as the server keeps it. */
export interface ServerSubscription extends DeviceSubscription {
  readonly endpoint: string;
}

/** The mobile app's registration as the server shows it; never its token. */
export interface NativeSubscription extends DeviceSubscription {
  readonly platform: "apns" | "fcm";
  /** Whether the server sends this app the silent clear signal; absent from servers older than it. */
  readonly clears?: boolean;
  /** Unix seconds. */
  readonly createdAt: number;
}

export interface PushState {
  /** The key the server signs pushes with, base64url-encoded; subscriptions are bound to it. */
  readonly publicKey: string;
  /** Whether this browser signed in as a device; subscriptions belong to devices. */
  readonly device: boolean;
  readonly permission: NotificationPermission;
  /** This device's subscription, null while the server does not push to this device. */
  readonly subscription: DeviceSubscription | null;
}

/** Whether this runtime gets pushes through the mobile app's OS push service rather than Web Push. */
function nativePush(): boolean {
  return platform.kind === "capacitor";
}

/** Whether this runtime is the desktop app, whose notifications are local to this computer. */
function localNotifications(): boolean {
  return platform.kind === "tauri";
}

/** Where the desktop app keeps this computer's notification settings; absent while notifications are off. */
export const LOCAL_SETTINGS_KEY = "toodo-notification-settings";

/** What notifications start with when turned on, as `DEFAULT_PUSH_SETTINGS` in `server/src/domain/push.ts`. */
const defaultSettings: PushSettings = { important: true, messages: true, started: false, completion: true, finished: false };

/**
 * Whether this browser can get pushes. iOS and iPadOS (16.4 or later) offer them only to web
 * apps added to the Home Screen, so there Toodo has to be installed first.
 */
export type PushSupport = "supported" | "needs-install" | "unsupported";

export function pushSupport(): PushSupport {
  // The mobile app asks the OS for its token and the desktop app shows its notifications itself; neither needs a service worker.
  if (nativePush() || localNotifications()) {
    return "supported";
  }
  if ("serviceWorker" in navigator && "PushManager" in window && "Notification" in window) {
    return "supported";
  }
  return isAppleMobile() && !runsInstalled() ? "needs-install" : "unsupported";
}

/** This device's notification settings, null while notifications are off for it. */
let pushed: PushSettings | null = null;

/** Whether `pushed` reflects this device yet, rather than the start of the page. */
let known = false;

function remember(settings: PushSettings | null): void {
  pushed = settings;
  known = true;
}

/** Whether notifications are on for this device. */
export function pushActive(): boolean {
  return pushed !== null;
}

/**
 * Whether the page shows an alert of setting `kind` (null for one the server never pushes, see
 * `server/src/push/alerts.ts`) as a notification of its own. Nothing shows while notifications are
 * off for this device. On the web and in the mobile app the server pushes the alerts of every
 * setting and the service worker or the OS shows them, so the page shows only the others. The
 * desktop app gets no pushes and shows each alert its settings allow. Call `knowPushState` first.
 */
export function pageShows(kind: keyof PushSettings | null): boolean {
  if (pushed === null) {
    return false;
  }
  if (localNotifications()) {
    return kind === null || pushed[kind];
  }
  return kind === null;
}

/** The load of this device's notification state that is running, so alerts raised meanwhile wait for it. */
let loading: Promise<void> | null = null;

/**
 * Loads whether notifications are on for this device once per page, unless the Notifications
 * settings did already. Never rejects: a device whose state cannot be read counts as off, and the
 * next call tries again.
 */
export function knowPushState(): Promise<void> {
  if (known) {
    return Promise.resolve();
  }
  if (pushSupport() !== "supported") {
    remember(null);
    return Promise.resolve();
  }
  loading ??= getPushState()
    .then(
      () => undefined,
      (error: unknown) => console.warn("toodo: could not tell whether notifications are on for this device; showing none", error),
    )
    .finally(() => {
      loading = null;
    });
  return loading;
}

function storedSettings(): PushSettings | null {
  const text = localStorage.getItem(LOCAL_SETTINGS_KEY);
  if (text === null) {
    return null;
  }
  let value: unknown = null;
  try {
    value = JSON.parse(text);
  } catch {
    // Reported below with the other unusable values.
  }
  if (isSettings(value)) {
    return value;
  }
  console.warn("toodo: ignoring unreadable notification settings", text);
  return null;
}

/** Keeps the desktop app's settings, which turns its notifications on. */
function storeSettings(settings: PushSettings): DeviceSubscription {
  localStorage.setItem(LOCAL_SETTINGS_KEY, JSON.stringify(settings));
  remember(settings);
  return { settings, lastFailure: null };
}

export function decodeBase64Url(text: string): Uint8Array<ArrayBuffer> {
  const base64 = text.replaceAll("-", "+").replaceAll("_", "/");
  const padded = base64.padEnd(Math.ceil(base64.length / 4) * 4, "=");
  return Uint8Array.from(atob(padded), (char) => char.charCodeAt(0));
}

/**
 * Whether `subscription` is bound to `key`: push services refuse pushes signed with another
 * one. A browser that does not tell is trusted.
 */
function boundTo(subscription: PushSubscription, key: Uint8Array): boolean {
  const bound = subscription.options.applicationServerKey;
  return (
    bound === null ||
    (bound.byteLength === key.length && new Uint8Array(bound).every((byte, index) => byte === key[index]))
  );
}

/** The service worker, which the built app installs; `npm run dev` has none. */
function registration(): Promise<ServiceWorkerRegistration | undefined> {
  return navigator.serviceWorker.getRegistration();
}

/** This browser's subscription for `key`; one bound to an earlier key of the server is dropped. */
async function browserSubscription(key: Uint8Array): Promise<PushSubscription | null> {
  const subscription = (await (await registration())?.pushManager.getSubscription()) ?? null;
  if (subscription === null || boundTo(subscription, key)) {
    return subscription;
  }
  await subscription.unsubscribe();
  return null;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

function isSettings(value: unknown): value is PushSettings {
  return (
    isRecord(value) &&
    ["important", "messages", "started", "completion", "finished"].every((key) => typeof value[key] === "boolean")
  );
}

function isFailure(value: unknown): value is PushFailure {
  return isRecord(value) && typeof value.message === "string" && typeof value.at === "number";
}

function isDeviceSubscription(value: unknown): value is DeviceSubscription {
  return isRecord(value) && isSettings(value.settings) && (value.lastFailure === null || isFailure(value.lastFailure));
}

function isSubscription(value: unknown): value is ServerSubscription {
  return isRecord(value) && typeof value.endpoint === "string" && isDeviceSubscription(value);
}

function isNative(value: unknown): value is NativeSubscription {
  return (
    isDeviceSubscription(value) &&
    isRecord(value) &&
    (value.platform === "apns" || value.platform === "fcm") &&
    (value.clears === undefined || typeof value.clears === "boolean") &&
    typeof value.createdAt === "number"
  );
}

interface ServerPush {
  publicKey: string;
  device: boolean;
  subscription: ServerSubscription | null;
  /** Absent from servers older than native notifications. */
  native?: NativeSubscription | null;
}

function isServerPush(value: unknown): value is ServerPush {
  return (
    isRecord(value) &&
    typeof value.publicKey === "string" &&
    typeof value.device === "boolean" &&
    (value.subscription === null || isSubscription(value.subscription)) &&
    (value.native === undefined || value.native === null || isNative(value.native))
  );
}

/**
 * The body of the server's answer to `request`, which has to be JSON that `expected` accepts.
 * Anything else, such as a proxy's HTML page or an older server's shape, is rejected with an
 * error that says so instead of failing later on a missing field.
 */
type PushMessages = Messages["settings"]["pushPanel"];

async function answer<T>(request: string, response: Response, expected: (value: unknown) => value is T, t: PushMessages): Promise<T> {
  const text = await response.text();
  let body: unknown;
  try {
    body = JSON.parse(text);
  } catch {
    throw new Error(t.notJson(request));
  }
  if (!expected(body)) {
    throw new Error(t.wrongData(request));
  }
  return body;
}

async function sendSubscription(subscription: PushSubscription, t: PushMessages): Promise<ServerSubscription> {
  const response = await apiRequest("/api/push/subscription", {
    method: "PUT",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(subscription.toJSON()),
  });
  return answer("PUT /api/push/subscription", response, isSubscription, t);
}

/**
 * Push on this device. A subscription of this browser that the server does not have, such as
 * one the browser renewed while Toodo was closed, is sent to it again; a browser that is not a
 * device yet has no subscription the server could keep.
 */
export async function getPushState(t: PushMessages = en.settings.pushPanel): Promise<PushState> {
  if (localNotifications()) {
    const settings = storedSettings();
    remember(settings);
    return {
      publicKey: "",
      device: true,
      permission: notificationPermission(),
      subscription: settings && { settings, lastFailure: null },
    };
  }
  const server = await answer("GET /api/push", await apiRequest("/api/push"), isServerPush, t);
  if (nativePush()) {
    // The app's registration is the device's subscription; the OS asks for permission after sign-in or when push is turned on.
    const subscription = server.device ? (server.native ?? null) : null;
    remember(subscription?.settings ?? null);
    return { publicKey: server.publicKey, device: server.device, permission: notificationPermission(), subscription };
  }
  const browser = await browserSubscription(decodeBase64Url(server.publicKey));
  const subscription =
    browser === null || !server.device
      ? null
      : browser.endpoint === server.subscription?.endpoint
        ? server.subscription
        : await sendSubscription(browser, t);
  remember(subscription?.settings ?? null);
  return { publicKey: server.publicKey, device: server.device, permission: Notification.permission, subscription };
}

/** The web view's notification permission; the app's web view may have no `Notification` at all. */
function notificationPermission(): NotificationPermission {
  return "Notification" in window ? Notification.permission : "default";
}

/**
 * The permission the click that turns push on asks for, passed on to `enablePush`. Browsers only
 * prompt during a user gesture; the mobile app asks the OS itself while registering.
 */
export function askPermission(): Promise<NotificationPermission> {
  return nativePush() ? Promise.resolve(notificationPermission()) : Notification.requestPermission();
}

/** Registers the app's OS push token and device key with the server. */
async function registerNative(
  registration: Extract<PushRegistration, { kind: "native" }>,
  t: PushMessages,
): Promise<NativeSubscription> {
  const { platform: pushPlatform, token, environment, publicKey, clears } = registration;
  const response = await apiRequest("/api/push/native", {
    method: "PUT",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ platform: pushPlatform, token, environment, publicKey, clears }),
  });
  const isRegistered = (value: unknown): value is ServerPush & { native: NativeSubscription } =>
    isServerPush(value) && isNative(value.native);
  const { native } = await answer("PUT /api/push/native", response, isRegistered, t);
  remember(native.settings);
  return native;
}

/**
 * A failure of turning push on that people can act on without knowing why: `message` is the one plain
 * sentence to show, `detail` the internal cause to keep behind a disclosure.
 */
export class PushSetupError extends Error {
  constructor(
    message: string,
    readonly detail: string,
  ) {
    super(message);
    this.name = "PushSetupError";
  }
}

/** How long turning push on waits for the service worker to become active. */
const workerReadyMs = 10_000;

/**
 * The registration once its service worker is active. A worker that never activates, such as
 * one whose install failed, would otherwise keep `navigator.serviceWorker.ready` pending forever.
 */
async function activeWorker(t: PushMessages): Promise<ServiceWorkerRegistration> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(
      () =>
        reject(new PushSetupError(t.notReady, t.workerTimeout(workerReadyMs / 1000))),
      workerReadyMs,
    );
  });
  try {
    return await Promise.race([navigator.serviceWorker.ready, timeout]);
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Turns push on for this device. `permission` is the answer to `Notification.requestPermission()`,
 * which the click that turns push on has to ask itself: browsers only prompt during a user gesture.
 */
export async function enablePush(
  permission: Promise<NotificationPermission>,
  publicKey: string,
  t: PushMessages = en.settings.pushPanel,
): Promise<DeviceSubscription> {
  if (nativePush()) {
    // Rejects with the OS's refusal when notifications are not allowed.
    const registration = await platform.pushRegister();
    if (registration.kind === "native") {
      return registerNative(registration, t);
    }
  }
  if ((await permission) !== "granted") {
    throw new Error(t.notAllowed);
  }
  if (localNotifications()) {
    return storeSettings(defaultSettings);
  }
  if ((await registration()) === undefined) {
    throw new PushSetupError(t.notReady, t.needWorker);
  }
  const { pushManager } = await activeWorker(t);
  const key = decodeBase64Url(publicKey);
  const subscription =
    (await browserSubscription(key)) ??
    (await pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: key }));
  try {
    const sent = await sendSubscription(subscription, t);
    remember(sent.settings);
    return sent;
  } catch (error) {
    // A subscription the server refused would be sent again, and refused, on every start.
    await subscription.unsubscribe();
    throw error;
  }
}

/** The setup after sign-in that is running, so a second sign-in or mount waits for it instead of asking again. */
let settingUp: Promise<void> | null = null;

/**
 * In the mobile app, sets this device's notifications up right after sign-in. While the person has not decided, it asks
 * the OS for permission and, once allowed, registers the device, the way Enable in Settings > Notifications does, so
 * nobody is asked twice. A device that gets pushes already registers with the OS again, which iOS needs before it lets
 * the app read the tray, and tells the server when the app has learned to handle the silent clear signal. A device
 * whose notifications are off stays off. Browsers prompt only during a click, so there it does nothing. Never rejects:
 * a refusal or failure is logged and the Notifications settings show what came of it.
 */
export function promptPushAfterSignIn(t: PushMessages = en.settings.pushPanel): Promise<void> {
  if (!nativePush()) return Promise.resolve();
  settingUp ??= setUpNativePush(t)
    .catch((error: unknown) => console.warn("toodo: could not turn on notifications after sign-in", error))
    .finally(() => {
      settingUp = null;
    });
  return settingUp;
}

async function setUpNativePush(t: PushMessages): Promise<void> {
  const permission = await platform.pushPermission();
  if (permission === "denied") return;
  const state = await getPushState(t);
  if (!state.device) return;
  if (permission === "prompt") {
    if (state.subscription === null) await enablePush(askPermission(), state.publicKey, t);
    return;
  }
  const server = state.subscription;
  if (!isNative(server)) return;
  const registration = await platform.pushRegister();
  if (registration.kind === "native" && registration.clears && server.clears === false) {
    await registerNative(registration, t);
  }
}

function isSettled(value: unknown): value is { tags: string[] } {
  return isRecord(value) && Array.isArray(value.tags) && value.tags.every((tag) => typeof tag === "string");
}

/** Which of `tags` belong to decisions that are over, as the server says. */
async function settledTags(tags: readonly string[]): Promise<string[]> {
  const response = await apiRequest("/api/push/settled", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ tags }),
  });
  return (await answer("POST /api/push/settled", response, isSettled, en.settings.pushPanel)).tags;
}

/** The clearing of the tray that is running, and whether another call came while it ran. */
let clearing: Promise<void> | null = null;
let clearAgain = false;

async function clearUntilCurrent(): Promise<void> {
  try {
    do {
      clearAgain = false;
      await platform.clearSettledNotifications(settledTags);
    } while (clearAgain);
  } finally {
    clearing = null;
  }
}

/**
 * Takes the notifications of decisions that are over out of this device's tray, while signed in. Calls that come while
 * one runs are folded into one more run after it, so a burst of server events makes no burst of requests. Never
 * rejects: an older server or a lost connection leaves the tray as it is.
 */
export function clearSettledNotifications(): Promise<void> {
  if (!isSignedIn()) return Promise.resolve();
  if (clearing === null) {
    clearing = clearUntilCurrent();
  } else {
    clearAgain = true;
  }
  return clearing;
}

/**
 * Turns push off for this device. The browser drops its subscription first, so the device
 * stops getting pushes even when the server cannot be told.
 */
export async function disablePush(): Promise<void> {
  if (localNotifications()) {
    localStorage.removeItem(LOCAL_SETTINGS_KEY);
    remember(null);
    return;
  }
  if (nativePush()) {
    remember(null);
    await apiRequest("/api/push/native", { method: "DELETE" });
    return;
  }
  const subscription = await (await registration())?.pushManager.getSubscription();
  await subscription?.unsubscribe();
  remember(null);
  await apiRequest("/api/push/subscription", { method: "DELETE" });
}

export async function saveSettings(settings: PushSettings, t: PushMessages = en.settings.pushPanel): Promise<DeviceSubscription> {
  if (localNotifications()) {
    return storeSettings(settings);
  }
  const response = await apiRequest("/api/push/settings", {
    method: "PUT",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(settings),
  });
  // The server answers with the device's subscription or its app registration, whichever it has.
  const saved = await answer<DeviceSubscription>("PUT /api/push/settings", response, nativePush() ? isNative : isSubscription, t);
  remember(saved.settings);
  return saved;
}

/** Sends this device a test notification; the desktop app shows it itself. */
export async function sendTest(t: PushMessages = en.settings.pushPanel): Promise<void> {
  if (localNotifications()) {
    new Notification(t.testTitle, { body: t.testBody });
    return;
  }
  await apiRequest("/api/push/test", { method: "POST" });
}

/** The message the service worker sends a page that is open when a notification is clicked. */
const openTaskMessage = "toodo-open-task";

/** The message the service worker sends an open page when a chat notification is clicked. */
const openChatMessage = "toodo-open-chat";

/** The message the service worker sends an open page when a sticky note question notification is clicked. */
const openStickyNotesMessage = "toodo-open-sticky-notes";

/** The channel, or the thread under it, a clicked chat notification or a link to a chat message shows. */
export interface ChatTarget {
  readonly channel: ChatChannelId;
  readonly thread: ChatThreadId | null;
  /** The task whose thread `thread` is, when the notification or address knows it: the thread then opens in the
   * task's details. */
  readonly task?: TaskId | null;
  /** The message there to show, which only an address names (see `chatTargetAt`). */
  readonly message?: ChatMessageId | null;
}

function isId(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0;
}

function chatTarget(channel: unknown, thread: unknown, task: unknown = null): ChatTarget | null {
  if (!isId(channel)) return null;
  if (!isId(thread)) return { channel, thread: null };
  return isId(task) ? { channel, thread, task } : { channel, thread };
}

/**
 * The place in the chat that the address of a page the service worker opened names, as
 * `?chat=<channel>&thread=<thread>`, the task whose thread it is with `&task=<id>` (only read together with a
 * thread), and the message there that a link to one names with `&message=<id>` (see `chatAddress`); null for a
 * bare `?chat` or no chat at all.
 */
export function chatTargetAt(search: string): ChatTarget | null {
  const params = new URLSearchParams(search);
  const number = (name: string) => {
    const text = params.get(name);
    return text === null || !/^\d+$/.test(text) ? null : Number(text);
  };
  const target = chatTarget(number("chat"), number("thread"), number("task"));
  const message = number("message");
  return target && { ...target, message: isId(message) ? message : null };
}

/**
 * The address that opens this page's chat at `target`, which `chatTargetAt` reads: the page's own address, its
 * hash too (where the relay app names the host it reaches), with the chat's query in place of its own.
 */
export function chatAddress(target: ChatTarget): string {
  const params = new URLSearchParams({ chat: String(target.channel) });
  if (target.thread !== null) params.set("thread", String(target.thread));
  if (target.thread !== null && target.task != null) params.set("task", String(target.task));
  if (target.message != null) params.set("message", String(target.message));
  const address = new URL(location.href);
  address.search = `?${params}`;
  return address.href;
}

/**
 * Calls `open` each time a clicked chat notification asks an open page to show the chat, with
 * the place it names, with the task of its thread when the notification carried it (null when it names no
 * place). A page the service worker opens gets the place in its address instead (see `chatTargetAt`). Returns the
 * function that stops listening.
 */
export function listenForOpenChat(open: (target: ChatTarget | null) => void): () => void {
  if (!("serviceWorker" in navigator)) {
    return () => {};
  }
  const container = navigator.serviceWorker;
  const onMessage = ({ data }: MessageEvent<unknown>) => {
    if (isRecord(data) && data.type === openChatMessage) {
      open(chatTarget(data.channelId, data.threadId, data.taskId));
    }
  };
  container.addEventListener("message", onMessage);
  return () => container.removeEventListener("message", onMessage);
}

/**
 * Whether the address of a page the service worker opened asks for the sticky notes board, as
 * `?sticky=<note>` (the note whose question was tapped). A junk id asks for nothing.
 */
export function stickyNotesAt(search: string): boolean {
  const text = new URLSearchParams(search).get("sticky");
  return text !== null && /^\d+$/.test(text) && isId(Number(text));
}

/**
 * Calls `open` each time a clicked sticky note question notification asks an open page to show the sticky notes
 * board. A page the service worker opens gets `?sticky=<note>` in its address instead (see `stickyNotesAt`).
 * Returns the function that stops listening.
 */
export function listenForOpenStickyNotes(open: () => void): () => void {
  if (!("serviceWorker" in navigator)) {
    return () => {};
  }
  const container = navigator.serviceWorker;
  const onMessage = ({ data }: MessageEvent<unknown>) => {
    if (isRecord(data) && data.type === openStickyNotesMessage && isId(data.stickyNoteId)) {
      open();
    }
  };
  container.addEventListener("message", onMessage);
  return () => container.removeEventListener("message", onMessage);
}

/** An id as the native shells carry it: a number on iOS, a numeric string in an Android intent extra. */
function nativeId(value: unknown): unknown {
  return typeof value === "string" && /^\d+$/.test(value) ? Number(value) : value;
}

/**
 * Calls `openChat`, `openStickyNotes`, or `openTask` for each tap on a notification of the mobile app, from the
 * data the notification carried: a chat one (`chat` set, or a `channelId`) opens its place, with the task of its
 * thread when `taskId` names one, null when the ids are unusable; a sticky note one (`stickyNoteId`) opens the
 * sticky notes board; a task one (`taskId`) opens that task. Anything else is ignored. Returns the function that
 * stops listening.
 */
export function listenForNativeOpen(handlers: {
  openChat: (target: ChatTarget | null) => void;
  openStickyNotes: () => void;
  openTask: (id: TaskId) => void;
}): () => void {
  return platform.onNotificationOpen((data) => {
    if (data.chat === true || data.chat === "true" || data.channelId !== undefined) {
      handlers.openChat(chatTarget(nativeId(data.channelId), nativeId(data.threadId), nativeId(data.taskId)));
      return;
    }
    if (isId(nativeId(data.stickyNoteId))) {
      handlers.openStickyNotes();
      return;
    }
    const task = nativeId(data.taskId);
    if (isId(task)) handlers.openTask(task as TaskId);
  });
}

/**
 * Calls `open` for each task a clicked notification asks for in the service worker's messages
 * to a page that was open already. A page the service worker opens gets the task in its
 * address, which the app's route reads. Returns the function that stops listening.
 */
export function listenForOpenTask(open: (id: TaskId) => void): () => void {
  // Pages outside a secure context have no service workers.
  if (!("serviceWorker" in navigator)) {
    return () => {};
  }
  const container = navigator.serviceWorker;
  const onMessage = ({ data }: MessageEvent<unknown>) => {
    if (
      typeof data === "object" &&
      data !== null &&
      "type" in data &&
      data.type === openTaskMessage &&
      "taskId" in data &&
      typeof data.taskId === "number"
    ) {
      open(data.taskId);
    }
  };
  container.addEventListener("message", onMessage);
  return () => container.removeEventListener("message", onMessage);
}
