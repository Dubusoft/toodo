import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from "vitest";
import type { ChatPlace } from "@/lib/api";
import { readChatNotification } from "@/web/chat-notifications";
import {
  chatAddress,
  chatTargetAt,
  decodeBase64Url,
  listenForOpenChat,
  listenForOpenStickyNotes,
  listenForOpenTask,
  pushSupport,
  stickyNotesAt,
} from "@/web/push";

const TOKEN_KEY = "toodo-server-token";

// Unpadded base64url with both URL-safe characters, and the bytes it encodes.
const publicKey = "BP8A-_w";
/** The push state of a browser signed in as a device. */
const keyBytes = [4, 255, 0, 251, 252];

const settings = { important: true, messages: true, started: false, completion: true, finished: false };

/** Every alert the page may raise: one the server never pushes, then each setting's. */
const allKinds = [null, "important", "messages", "started", "completion", "finished"] as const;

/** A fresh copy of the module, since it remembers whether push is on. */
async function freshPush() {
  vi.resetModules();
  return import("@/web/push");
}

function browserSubscription(endpoint: string, key: readonly number[] = keyBytes) {
  return {
    endpoint,
    options: { userVisibleOnly: true, applicationServerKey: new Uint8Array(key).buffer },
    toJSON: () => ({ endpoint, expirationTime: null, keys: { p256dh: "BNcRdreALRFX", auth: "tBHItJI5svbpez7KI4CCXg" } }),
    unsubscribe: vi.fn(async () => true),
  };
}

function installServiceWorker(existing: ReturnType<typeof browserSubscription> | null) {
  const created = browserSubscription("https://push.example/new");
  const pushManager = {
    getSubscription: vi.fn(async () => existing),
    subscribe: vi.fn(async (_options: PushSubscriptionOptionsInit) => created),
  };
  const registration = { pushManager };
  Object.defineProperty(navigator, "serviceWorker", {
    configurable: true,
    value: { getRegistration: async () => registration, ready: Promise.resolve(registration) },
  });
  return { pushManager, created };
}

function serve(routes: Record<string, () => Response>) {
  const fetch = vi.fn(async (path: string, init: RequestInit = {}) => {
    const route = routes[`${init.method ?? "GET"} ${path}`];
    if (route === undefined) {
      throw new Error(`unexpected request ${init.method ?? "GET"} ${path}`);
    }
    return route();
  });
  vi.stubGlobal("fetch", fetch);
  return fetch;
}

function requests(fetch: ReturnType<typeof serve>): string[] {
  return fetch.mock.calls.map(([path, init]) => `${init?.method ?? "GET"} ${path}`);
}

function body(fetch: ReturnType<typeof serve>, index: number): unknown {
  return JSON.parse(String(fetch.mock.calls[index][1]?.body));
}

function json(value: unknown, status = 200): Response {
  return new Response(JSON.stringify(value), { status, headers: { "Content-Type": "application/json" } });
}

describe("decodeBase64Url", () => {
  it.each([
    { text: "BP8A-_w", bytes: keyBytes },
    { text: "BP8A", bytes: [4, 255, 0] },
  ])("decodes $text", ({ text, bytes }) => {
    expect([...decodeBase64Url(text)]).toEqual(bytes);
  });
});

describe("pushSupport", () => {
  const android =
    "Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/141.0.0.0 Mobile Safari/537.36";
  const iPhone =
    "Mozilla/5.0 (iPhone; CPU iPhone OS 18_5 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.5 Mobile/15E148 Safari/604.1";
  const mac =
    "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.5 Safari/605.1.15";

  afterEach(() => {
    vi.unstubAllGlobals();
    for (const property of ["userAgent", "maxTouchPoints", "standalone", "serviceWorker"]) {
      Reflect.deleteProperty(navigator, property);
    }
  });

  it.each([
    { browser: "a browser with Web Push", userAgent: android, push: true, standalone: false, touchPoints: 5, support: "supported" },
    { browser: "Safari on an iPhone", userAgent: iPhone, push: false, standalone: false, touchPoints: 5, support: "needs-install" },
    { browser: "Safari on an iPad, posing as a Mac", userAgent: mac, push: false, standalone: false, touchPoints: 5, support: "needs-install" },
    { browser: "a Home Screen app before iOS 16.4", userAgent: iPhone, push: false, standalone: true, touchPoints: 5, support: "unsupported" },
    { browser: "a Mac browser without Web Push", userAgent: mac, push: false, standalone: false, touchPoints: 0, support: "unsupported" },
  ])("reports $support for $browser", ({ userAgent, push, standalone, touchPoints, support }) => {
    Object.defineProperty(navigator, "userAgent", { configurable: true, value: userAgent });
    Object.defineProperty(navigator, "maxTouchPoints", { configurable: true, value: touchPoints });
    Object.defineProperty(navigator, "standalone", { configurable: true, value: standalone });
    Object.defineProperty(navigator, "serviceWorker", { configurable: true, value: {} });
    vi.stubGlobal("matchMedia", (query: string) => ({ matches: standalone && query === "(display-mode: standalone)" }));
    if (push) {
      vi.stubGlobal("PushManager", class {});
      vi.stubGlobal("Notification", class {});
    }

    expect(pushSupport()).toBe(support);
  });
});

describe("push on this device", () => {
  beforeEach(() => {
    localStorage.setItem(TOKEN_KEY, "device-token");
    vi.stubGlobal("Notification", { permission: "granted" });
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    Reflect.deleteProperty(navigator, "serviceWorker");
    localStorage.clear();
  });

  it.each([
    { server: "none", known: null },
    { server: "another endpoint", known: { endpoint: "https://push.example/old", settings, lastFailure: null } },
  ])("sends the browser's subscription again when the server has $server", async ({ known }) => {
    const browser = browserSubscription("https://push.example/a");
    installServiceWorker(browser);
    const fetch = serve({
      "GET /api/push": () => json({ publicKey, device: true, subscription: known }),
      "PUT /api/push/subscription": () => json({ endpoint: browser.endpoint, settings, lastFailure: null }),
    });
    const push = await freshPush();

    const state = await push.getPushState();

    expect(requests(fetch)).toEqual(["GET /api/push", "PUT /api/push/subscription"]);
    expect(body(fetch, 1)).toEqual(browser.toJSON());
    expect(state.subscription).toEqual({ endpoint: browser.endpoint, settings, lastFailure: null });
    expect(push.pushActive()).toBe(true);
  });

  it("keeps a subscription the server has", async () => {
    const browser = browserSubscription("https://push.example/a");
    installServiceWorker(browser);
    const fetch = serve({
      "GET /api/push": () => json({ publicKey, device: true, subscription: { endpoint: browser.endpoint, settings, lastFailure: null } }),
    });
    const push = await freshPush();

    const state = await push.getPushState();

    expect(requests(fetch)).toEqual(["GET /api/push"]);
    expect(state).toEqual({ publicKey, device: true, permission: "granted", subscription: { endpoint: browser.endpoint, settings, lastFailure: null } });
    expect(push.pushActive()).toBe(true);
  });

  it("drops a browser subscription bound to an earlier key of the server", async () => {
    const stale = browserSubscription("https://push.example/a", [4, 1, 2]);
    installServiceWorker(stale);
    const fetch = serve({
      "GET /api/push": () => json({ publicKey, device: true, subscription: { endpoint: stale.endpoint, settings, lastFailure: null } }),
    });
    const push = await freshPush();

    const state = await push.getPushState();

    expect(stale.unsubscribe).toHaveBeenCalledOnce();
    expect(requests(fetch)).toEqual(["GET /api/push"]);
    expect(state.subscription).toBeNull();
    expect(push.pushActive()).toBe(false);
  });

  it("subscribes with the server's key and registers the subscription", async () => {
    const { pushManager, created } = installServiceWorker(null);
    const fetch = serve({ "PUT /api/push/subscription": () => json({ endpoint: created.endpoint, settings, lastFailure: null }) });
    const push = await freshPush();

    const subscription = await push.enablePush(Promise.resolve("granted"), publicKey);

    expect(pushManager.subscribe).toHaveBeenCalledWith({
      userVisibleOnly: true,
      applicationServerKey: new Uint8Array(keyBytes),
    });
    expect(requests(fetch)).toEqual(["PUT /api/push/subscription"]);
    expect(body(fetch, 0)).toEqual(created.toJSON());
    expect(subscription).toEqual({ endpoint: created.endpoint, settings, lastFailure: null });
    expect(push.pushActive()).toBe(true);
  });

  it("subscribes nowhere when notifications are not allowed", async () => {
    const { pushManager } = installServiceWorker(null);
    const fetch = serve({});
    const push = await freshPush();

    await expect(push.enablePush(Promise.resolve("denied"), publicKey)).rejects.toThrow("not allowed");

    expect(pushManager.subscribe).not.toHaveBeenCalled();
    expect(requests(fetch)).toEqual([]);
  });

  it("drops the new subscription when the server refuses it", async () => {
    const { created } = installServiceWorker(null);
    serve({
      "PUT /api/push/subscription": () =>
        json({ kind: "rejected", code: "rejected", message: "sign in with a device token to get notifications" }, 403),
    });
    const push = await freshPush();

    await expect(push.enablePush(Promise.resolve("granted"), publicKey)).rejects.toThrow("device token");

    expect(created.unsubscribe).toHaveBeenCalledOnce();
    expect(push.pushActive()).toBe(false);
  });

  it("sends no subscription again for a browser that is not a device", async () => {
    installServiceWorker(browserSubscription("https://push.example/a"));
    const fetch = serve({ "GET /api/push": () => json({ publicKey, device: false, subscription: null }) });
    const push = await freshPush();

    const state = await push.getPushState();

    expect(requests(fetch)).toEqual(["GET /api/push"]);
    expect(state.device).toBe(false);
    expect(state.subscription).toBeNull();
    expect(push.pushActive()).toBe(false);
  });

  it("unsubscribes the browser before telling the server", async () => {
    const browser = browserSubscription("https://push.example/a");
    installServiceWorker(browser);
    const fetch = serve({
      "GET /api/push": () => json({ publicKey, device: true, subscription: { endpoint: browser.endpoint, settings, lastFailure: null } }),
      "DELETE /api/push/subscription": () => json(null),
    });
    const push = await freshPush();
    await push.getPushState();

    await push.disablePush();

    expect(requests(fetch)).toEqual(["GET /api/push", "DELETE /api/push/subscription"]);
    expect(browser.unsubscribe.mock.invocationCallOrder[0]).toBeLessThan(fetch.mock.invocationCallOrder[1]);
    expect(push.pushActive()).toBe(false);
  });

  it("has the page show only the alerts the server never pushes, and only while push is on", async () => {
    const browser = browserSubscription("https://push.example/a");
    installServiceWorker(browser);
    const changed = { ...settings, completion: false, finished: true };
    serve({
      "GET /api/push": () => json({ publicKey, device: true, subscription: { endpoint: browser.endpoint, settings, lastFailure: null } }),
      "PUT /api/push/settings": () => json({ endpoint: browser.endpoint, settings: changed, lastFailure: null }),
      "DELETE /api/push/subscription": () => json(null),
    });
    const push = await freshPush();
    const shown = () => allKinds.map((kind) => push.pageShows(kind));

    expect(shown()).toEqual([false, false, false, false, false, false]);
    await push.getPushState();
    expect(shown()).toEqual([true, false, false, false, false, false]);
    await push.saveSettings(changed);
    expect(shown()).toEqual([true, false, false, false, false, false]);
    await push.disablePush();
    expect(shown()).toEqual([false, false, false, false, false, false]);
  });

  it("loads the device's state once for alerts raised at the same time", async () => {
    const browser = browserSubscription("https://push.example/a");
    installServiceWorker(browser);
    vi.stubGlobal("PushManager", class {});
    const fetch = serve({
      "GET /api/push": () => json({ publicKey, device: true, subscription: { endpoint: browser.endpoint, settings, lastFailure: null } }),
    });
    const push = await freshPush();

    await Promise.all([push.knowPushState(), push.knowPushState()]);
    await push.knowPushState();

    expect(requests(fetch)).toEqual(["GET /api/push"]);
    expect(push.pageShows(null)).toBe(true);
  });

  it("counts a device whose state cannot be read as off, and tries again next time", async () => {
    installServiceWorker(null);
    vi.stubGlobal("PushManager", class {});
    const fetch = serve({ "GET /api/push": () => new Response("<!doctype html>", { headers: { "Content-Type": "text/html" } }) });
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const push = await freshPush();

    await expect(push.knowPushState()).resolves.toBeUndefined();
    expect(push.pageShows(null)).toBe(false);
    expect(warn).toHaveBeenCalledOnce();
    await push.knowPushState();

    expect(requests(fetch)).toEqual(["GET /api/push", "GET /api/push"]);
    warn.mockRestore();
  });

  it("asks nothing of a browser that cannot get notifications", async () => {
    const fetch = serve({});
    const push = await freshPush();

    await push.knowPushState();

    expect(requests(fetch)).toEqual([]);
    expect(push.pageShows(null)).toBe(false);
  });

  it("saves the settings of this device", async () => {
    const fetch = serve({ "PUT /api/push/settings": () => json({ endpoint: "https://push.example/a", settings, lastFailure: null }) });
    const push = await freshPush();

    await expect(push.saveSettings(settings)).resolves.toEqual({ endpoint: "https://push.example/a", settings, lastFailure: null });

    expect(body(fetch, 0)).toEqual(settings);
  });

  const htmlPage = () => new Response("<!doctype html><title>Sign in</title>", { headers: { "Content-Type": "text/html" } });

  it.each([
    { answer: "a proxy's HTML page", response: htmlPage, error: "GET /api/push is not JSON" },
    { answer: "a body without the subscription", response: () => json({ publicKey }), error: "GET /api/push is not the push data" },
    {
      answer: "a subscription without its last failure",
      response: () => json({ publicKey, device: true, subscription: { endpoint: "https://push.example/a", settings } }),
      error: "GET /api/push is not the push data",
    },
  ])("rejects $answer for the push state", async ({ response, error }) => {
    installServiceWorker(null);
    serve({ "GET /api/push": response });
    const push = await freshPush();

    await expect(push.getPushState()).rejects.toThrow(error);

    expect(push.pushActive()).toBe(false);
  });

  it.each([
    { answer: "a proxy's HTML page", response: htmlPage, error: "PUT /api/push/settings is not JSON" },
    {
      answer: "settings of another shape",
      response: () => json({ endpoint: "https://push.example/a", settings: { completion: "yes" }, lastFailure: null }),
      error: "PUT /api/push/settings is not the push data",
    },
  ])("rejects $answer for saved settings", async ({ response, error }) => {
    serve({ "PUT /api/push/settings": response });
    const push = await freshPush();

    await expect(push.saveSettings(settings)).rejects.toThrow(error);

    expect(push.pushActive()).toBe(false);
  });

  it("gives up on a service worker that never becomes active", async () => {
    vi.useFakeTimers();
    try {
      const { pushManager } = installServiceWorker(null);
      Object.assign(navigator.serviceWorker, { ready: new Promise<never>(() => {}) });
      const fetch = serve({});
      const push = await freshPush();

      const enabling = expect(push.enablePush(Promise.resolve("granted"), publicKey)).rejects.toSatisfy(
        (error: unknown) =>
          error instanceof push.PushSetupError &&
          error.message === "Notifications could not be set up. Reload and try again." &&
          error.detail.includes("did not become active within 10 seconds"),
      );
      await vi.advanceTimersByTimeAsync(10_000);
      await enabling;

      expect(pushManager.subscribe).not.toHaveBeenCalled();
      expect(requests(fetch)).toEqual([]);
    } finally {
      vi.useRealTimers();
    }
  });

  it("asks nothing after sign-in: browsers ask only from a click", async () => {
    const requestPermission = vi.fn(async () => "granted");
    vi.stubGlobal("Notification", { permission: "default", requestPermission });
    const fetch = serve({});
    const push = await freshPush();

    await push.promptPushAfterSignIn();

    expect(requestPermission).not.toHaveBeenCalled();
    expect(requests(fetch)).toEqual([]);
  });

  it("reports why the test push failed", async () => {
    serve({ "POST /api/push/test": () => new Response("the push service refused the notification", { status: 502 }) });
    const push = await freshPush();

    await expect(push.sendTest()).rejects.toThrow("push service refused");
  });
});

describe("push in the mobile app", () => {
  const devicePublicKey = "3p7bfXt9wbTTW2HC7OQ1Nz-DQ8hbeGdNrfx-FG-IK08";
  const native = { platform: "apns", createdAt: 1_760_000_000, settings, lastFailure: null };

  /**
   * The Capacitor shell on `os`, whose push plugin hands out `apns-token` once registered; only iOS names an environment.
   * The OS permission stands at `permission` until asked, and the person then answers `answer`.
   */
  function installApp(os: "ios" | "android" = "ios", permission = "granted", answer = "granted", clears = false) {
    const listeners: Record<string, (data: { value: string }) => void> = {};
    const PushNotifications = {
      checkPermissions: vi.fn(async () => ({ receive: permission })),
      requestPermissions: vi.fn(async () => ({ receive: answer })),
      addListener: vi.fn((event: string, cb: (data: { value: string }) => void) => {
        listeners[event] = cb;
        return { remove: async () => {} };
      }),
      register: vi.fn(async () => listeners.registration?.({ value: "apns-token" })),
    };
    const ToodoPushKey = {
      get: vi.fn(async () => ({
        publicKey: devicePublicKey,
        ...(os === "ios" && { environment: "sandbox" }),
        ...(clears && { clears }),
      })),
    };
    vi.stubGlobal("Capacitor", { isNativePlatform: () => true, getPlatform: () => os, Plugins: { PushNotifications, ToodoPushKey } });
    return { PushNotifications, ToodoPushKey };
  }

  beforeEach(() => {
    localStorage.setItem(TOKEN_KEY, "device-token");
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    localStorage.clear();
  });

  it("is supported without a service worker and asks the OS, not the web view, for permission", async () => {
    installApp();
    const push = await freshPush();

    expect("serviceWorker" in navigator).toBe(false);
    expect(push.pushSupport()).toBe("supported");
    await expect(push.askPermission()).resolves.toBe("default");
  });

  it("shows the app's registration as this device's subscription", async () => {
    installApp();
    const fetch = serve({ "GET /api/push": () => json({ publicKey, device: true, subscription: null, native }) });
    const push = await freshPush();

    const state = await push.getPushState();

    expect(requests(fetch)).toEqual(["GET /api/push"]);
    expect(state).toEqual({ publicKey, device: true, permission: "default", subscription: native });
    expect(push.pushActive()).toBe(true);
  });

  it("is off while the server has no registration of the app", async () => {
    installApp();
    serve({ "GET /api/push": () => json({ publicKey, device: true, subscription: null, native: null }) });
    const push = await freshPush();

    const state = await push.getPushState();

    expect(state.subscription).toBeNull();
    expect(push.pushActive()).toBe(false);
  });

  it("registers the OS push token and the device key", async () => {
    const { PushNotifications, ToodoPushKey } = installApp();
    const fetch = serve({ "PUT /api/push/native": () => json({ publicKey, device: true, subscription: null, native }) });
    const push = await freshPush();

    const subscription = await push.enablePush(push.askPermission(), publicKey);

    expect(ToodoPushKey.get).toHaveBeenCalledOnce();
    expect(PushNotifications.requestPermissions).toHaveBeenCalledOnce();
    expect(requests(fetch)).toEqual(["PUT /api/push/native"]);
    expect(body(fetch, 0)).toEqual({ platform: "apns", token: "apns-token", environment: "sandbox", publicKey: devicePublicKey });
    expect(subscription).toEqual(native);
    expect(push.pushActive()).toBe(true);
  });

  it("rejects an answer without the registration", async () => {
    installApp();
    serve({ "PUT /api/push/native": () => json({ publicKey, device: true, subscription: null, native: null }) });
    const push = await freshPush();

    await expect(push.enablePush(push.askPermission(), publicKey)).rejects.toThrow("PUT /api/push/native is not the push data");

    expect(push.pushActive()).toBe(false);
  });

  it("registers the Android app with its FCM token and device key, without an environment", async () => {
    installApp("android");
    const fetch = serve({ "PUT /api/push/native": () => json({ publicKey, device: true, subscription: null, native }) });
    const push = await freshPush();

    await push.enablePush(push.askPermission(), publicKey);

    expect(requests(fetch)).toEqual(["PUT /api/push/native"]);
    expect(body(fetch, 0)).toStrictEqual({ platform: "fcm", token: "apns-token", publicKey: devicePublicKey });
  });

  it("forgets the registration when turned off", async () => {
    installApp();
    const fetch = serve({
      "GET /api/push": () => json({ publicKey, device: true, subscription: null, native }),
      "DELETE /api/push/native": () => json(null),
    });
    const push = await freshPush();
    await push.getPushState();

    await push.disablePush();

    expect(requests(fetch)).toEqual(["GET /api/push", "DELETE /api/push/native"]);
    expect(push.pushActive()).toBe(false);
  });

  describe("after sign-in", () => {
    it("asks once and registers a device that has not decided yet", async () => {
      const { PushNotifications } = installApp("android", "prompt");
      const fetch = serve({
        "GET /api/push": () => json({ publicKey, device: true, subscription: null, native: null }),
        "PUT /api/push/native": () => json({ publicKey, device: true, subscription: null, native }),
      });
      const push = await freshPush();

      // A second sign-in or mount while the first asks waits for it.
      await Promise.all([push.promptPushAfterSignIn(), push.promptPushAfterSignIn()]);

      expect(PushNotifications.requestPermissions).toHaveBeenCalledOnce();
      expect(requests(fetch)).toEqual(["GET /api/push", "PUT /api/push/native"]);
      expect(push.pushActive()).toBe(true);
    });

    it("does nothing when the permission is denied", async () => {
      const { PushNotifications } = installApp("ios", "denied");
      const fetch = serve({});
      const push = await freshPush();

      await push.promptPushAfterSignIn();

      expect(PushNotifications.requestPermissions).not.toHaveBeenCalled();
      expect(requests(fetch)).toEqual([]);
    });

    it("does not ask when the permission is granted already", async () => {
      const { PushNotifications } = installApp("ios", "granted");
      const off = { publicKey, device: true, subscription: null, native: null };
      const fetch = serve({ "GET /api/push": () => json(off) });
      const push = await freshPush();

      await push.promptPushAfterSignIn();

      // Notifications are off for this device, so it is not registered again.
      expect(PushNotifications.requestPermissions).not.toHaveBeenCalled();
      expect(requests(fetch)).toEqual(["GET /api/push"]);
    });

    it("registers again with a server that does not know the app handles the clear signal", async () => {
      installApp("android", "granted", "granted", true);
      const answer = (clears: boolean) => () =>
        json({ publicKey, device: true, subscription: null, native: { ...native, clears } });
      const fetch = serve({ "GET /api/push": answer(false), "PUT /api/push/native": answer(true) });
      const push = await freshPush();

      await push.promptPushAfterSignIn();

      expect(requests(fetch)).toEqual(["GET /api/push", "PUT /api/push/native"]);
      expect(body(fetch, 1)).toStrictEqual({
        platform: "fcm",
        token: "apns-token",
        publicKey: devicePublicKey,
        clears: true,
      });
    });

    it.each([
      { reason: "the server knows already", handles: true, server: { ...native, clears: true } },
      { reason: "the server is older", handles: true, server: native },
      { reason: "the app does not handle the signal", handles: false, server: { ...native, clears: false } },
    ])("registers with the OS but not the server again when $reason", async ({ handles, server }) => {
      const { PushNotifications } = installApp("android", "granted", "granted", handles);
      const fetch = serve({
        "GET /api/push": () => json({ publicKey, device: true, subscription: null, native: server }),
      });
      const push = await freshPush();

      await push.promptPushAfterSignIn();

      expect(PushNotifications.register).toHaveBeenCalledOnce();
      expect(requests(fetch)).toEqual(["GET /api/push"]);
    });

    it.each([
      { reason: "not a device", server: { publicKey, device: false, subscription: null, native: null } },
      { reason: "registered already", server: { publicKey, device: true, subscription: null, native } },
    ])("does not ask when the app is $reason", async ({ server }) => {
      const { PushNotifications } = installApp("ios", "prompt");
      const fetch = serve({ "GET /api/push": () => json(server) });
      const push = await freshPush();

      await push.promptPushAfterSignIn();

      expect(PushNotifications.requestPermissions).not.toHaveBeenCalled();
      expect(requests(fetch)).toEqual(["GET /api/push"]);
    });

    it("reports a refusal without rejecting", async () => {
      installApp("ios", "prompt", "denied");
      const fetch = serve({ "GET /api/push": () => json({ publicKey, device: true, subscription: null, native: null }) });
      const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
      const push = await freshPush();

      await expect(push.promptPushAfterSignIn()).resolves.toBeUndefined();

      expect(warn).toHaveBeenCalledWith(expect.any(String), expect.objectContaining({ code: "denied" }));
      expect(requests(fetch)).toEqual(["GET /api/push"]);
      expect(push.pushActive()).toBe(false);
      warn.mockRestore();
    });
  });

  it("saves the settings of the app's registration", async () => {
    installApp();
    const changed = { ...settings, started: true };
    const fetch = serve({ "PUT /api/push/settings": () => json({ ...native, settings: changed }) });
    const push = await freshPush();

    await expect(push.saveSettings(changed)).resolves.toEqual({ ...native, settings: changed });

    expect(body(fetch, 0)).toEqual(changed);
    expect(allKinds.map((kind) => push.pageShows(kind))).toEqual([true, false, false, false, false, false]);
  });
});

describe("notifications in the desktop app", () => {
  const shown = vi.fn();
  const requestPermission = vi.fn(async (): Promise<NotificationPermission> => "granted");

  /** The Tauri shell, whose page has no service worker, with the notification permission at `permission`. */
  function installDesktop(permission: NotificationPermission = "default") {
    vi.stubGlobal("__TAURI_INTERNALS__", { invoke: vi.fn(), transformCallback: vi.fn() });
    vi.stubGlobal(
      "Notification",
      Object.assign(
        class {
          constructor(title: string, options?: NotificationOptions) {
            shown(title, options);
          }
        },
        { permission, requestPermission },
      ),
    );
  }

  beforeEach(() => {
    shown.mockReset();
    requestPermission.mockClear();
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    localStorage.clear();
  });

  it("is supported and off until turned on, without asking the server", async () => {
    installDesktop();
    const fetch = serve({});
    const push = await freshPush();

    expect("serviceWorker" in navigator).toBe(false);
    expect(push.pushSupport()).toBe("supported");
    await expect(push.getPushState()).resolves.toEqual({ publicKey: "", device: true, permission: "default", subscription: null });
    await push.knowPushState();
    expect(allKinds.map((kind) => push.pageShows(kind))).toEqual([false, false, false, false, false, false]);
    expect(requests(fetch)).toEqual([]);
  });

  it("turns on with the settings a new device gets once notifications are allowed", async () => {
    installDesktop();
    const fetch = serve({});
    const push = await freshPush();

    const subscription = await push.enablePush(push.askPermission(), "");

    expect(requestPermission).toHaveBeenCalledOnce();
    expect(subscription).toEqual({ settings, lastFailure: null });
    expect(JSON.parse(localStorage.getItem(push.LOCAL_SETTINGS_KEY) ?? "null")).toEqual(settings);
    expect(allKinds.map((kind) => push.pageShows(kind))).toEqual([true, true, true, false, true, false]);
    expect(requests(fetch)).toEqual([]);
  });

  it("stays off when notifications are not allowed", async () => {
    installDesktop();
    const push = await freshPush();

    await expect(push.enablePush(Promise.resolve("denied"), "")).rejects.toThrow("not allowed");

    expect(localStorage.getItem(push.LOCAL_SETTINGS_KEY)).toBeNull();
    expect(push.pageShows(null)).toBe(false);
  });

  it("keeps saved settings for the next start and forgets them when turned off", async () => {
    installDesktop("granted");
    const changed = { ...settings, completion: false, started: true };
    const fetch = serve({});
    let push = await freshPush();
    await push.enablePush(Promise.resolve("granted"), "");

    await expect(push.saveSettings(changed)).resolves.toEqual({ settings: changed, lastFailure: null });
    push = await freshPush();
    await expect(push.getPushState()).resolves.toEqual({
      publicKey: "",
      device: true,
      permission: "granted",
      subscription: { settings: changed, lastFailure: null },
    });
    expect(allKinds.map((kind) => push.pageShows(kind))).toEqual([true, true, true, true, false, false]);

    await push.disablePush();

    expect(localStorage.getItem(push.LOCAL_SETTINGS_KEY)).toBeNull();
    expect(push.pageShows(null)).toBe(false);
    expect(requests(fetch)).toEqual([]);
  });

  it("counts unreadable settings as off", async () => {
    installDesktop();
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    localStorage.setItem("toodo-notification-settings", "{\"important\": \"yes\"}");
    const push = await freshPush();

    await expect(push.getPushState()).resolves.toMatchObject({ subscription: null });

    expect(push.pageShows(null)).toBe(false);
    expect(warn).toHaveBeenCalledOnce();
    warn.mockRestore();
  });

  it("shows the test notification itself", async () => {
    installDesktop("granted");
    const fetch = serve({});
    const push = await freshPush();

    await push.sendTest();

    expect(shown).toHaveBeenCalledWith("Toodo", { body: "This is a test notification." });
    expect(requests(fetch)).toEqual([]);
  });
});

describe("listenForNativeOpen", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  /** The Capacitor shell, whose push plugin lets the test tap a notification carrying `data`. */
  async function installApp() {
    let tap: (event: { notification: { data?: Record<string, unknown> } }) => void = () => {};
    const remove = vi.fn(async () => {});
    const PushNotifications = {
      addListener: vi.fn((_event: string, cb: typeof tap) => {
        tap = cb;
        return { remove };
      }),
    };
    vi.stubGlobal("Capacitor", { isNativePlatform: () => true, getPlatform: () => "android", Plugins: { PushNotifications } });
    const { listenForNativeOpen } = await freshPush();
    const openChat = vi.fn();
    const openTask = vi.fn();
    const openStickyNotes = vi.fn();
    const stop = listenForNativeOpen({ openChat, openStickyNotes, openTask });
    return { openChat, openStickyNotes, openTask, stop, remove, tap: (data?: Record<string, unknown>) => tap({ notification: { data } }) };
  }

  it.each([
    { name: "numeric strings", data: { chat: "true", channelId: "2", threadId: "5" }, target: { channel: 2, thread: 5 } },
    { name: "numbers", data: { chat: true, channelId: 3, threadId: 6 }, target: { channel: 3, thread: 6 } },
    { name: "a channel without a thread", data: { chat: true, channelId: 4 }, target: { channel: 4, thread: null } },
    { name: "a channel id alone", data: { channelId: "7", threadId: "x" }, target: { channel: 7, thread: null } },
    { name: "a chat without a usable place", data: { chat: true, channelId: "0" }, target: null },
    {
      name: "a numeric-string task id",
      data: { chat: "true", channelId: "2", threadId: "5", taskId: "9" },
      target: { channel: 2, thread: 5, task: 9 },
    },
  ])("opens the chat a tap names with $name", async ({ data, target }) => {
    const app = await installApp();

    app.tap(data);

    expect(app.openChat.mock.calls).toEqual([[target]]);
    expect(app.openTask).not.toHaveBeenCalled();
    app.stop();
  });

  it.each(["7", 7])("opens the task a tap names as %j", async (taskId) => {
    const app = await installApp();

    app.tap({ taskId });

    expect(app.openTask.mock.calls).toEqual([[7]]);
    expect(app.openChat).not.toHaveBeenCalled();
    app.stop();
  });

  it.each(["7", 7])("opens the sticky notes board for a tap that names the sticky note %j", async (stickyNoteId) => {
    const app = await installApp();

    app.tap({ stickyNoteId });

    expect(app.openStickyNotes).toHaveBeenCalledOnce();
    expect(app.openChat).not.toHaveBeenCalled();
    expect(app.openTask).not.toHaveBeenCalled();
    app.stop();
  });

  it.each(["abc", 0, -3, 1.5, "9007199254740993"])("ignores a tap with the junk sticky note id %j", async (stickyNoteId) => {
    const app = await installApp();

    app.tap({ stickyNoteId });

    expect(app.openStickyNotes).not.toHaveBeenCalled();
    expect(app.openChat).not.toHaveBeenCalled();
    expect(app.openTask).not.toHaveBeenCalled();
    app.stop();
  });

  it.each([
    { name: "no data", data: undefined },
    { name: "no ids", data: { tag: "chat-1" } },
    { name: "junk task ids", data: { taskId: "abc" } },
    { name: "a zero task id", data: { taskId: 0 } },
    { name: "a negative task id", data: { taskId: -3 } },
    { name: "a fractional task id", data: { taskId: 1.5 } },
    { name: "an unsafe task id", data: { taskId: "9007199254740993" } },
  ])("ignores a tap with $name", async ({ data }) => {
    const app = await installApp();

    app.tap(data);

    expect(app.openChat).not.toHaveBeenCalled();
    expect(app.openTask).not.toHaveBeenCalled();
    app.stop();
  });

  it("stops listening when asked", async () => {
    const app = await installApp();

    app.stop();

    await vi.waitFor(() => expect(app.remove).toHaveBeenCalledOnce());
  });
});

describe("listenForOpenTask", () => {
  afterEach(() => {
    Reflect.deleteProperty(navigator, "serviceWorker");
  });

  it("opens the task the service worker asks for and ignores other messages", () => {
    const container = new EventTarget();
    Object.defineProperty(navigator, "serviceWorker", { configurable: true, value: container });
    const open = vi.fn();
    const stop = listenForOpenTask(open);

    container.dispatchEvent(new MessageEvent("message", { data: { type: "toodo-open-task", taskId: 7 } }));
    container.dispatchEvent(new MessageEvent("message", { data: { type: "other", taskId: 8 } }));

    expect(open.mock.calls).toEqual([[7]]);
    stop();
  });

  it("stops listening when asked", () => {
    const container = new EventTarget();
    Object.defineProperty(navigator, "serviceWorker", { configurable: true, value: container });
    const open = vi.fn();
    const stop = listenForOpenTask(open);

    stop();
    container.dispatchEvent(new MessageEvent("message", { data: { type: "toodo-open-task", taskId: 9 } }));

    expect(open).not.toHaveBeenCalled();
  });
});

describe("listenForOpenStickyNotes", () => {
  afterEach(() => {
    Reflect.deleteProperty(navigator, "serviceWorker");
  });

  it("opens the board when the service worker asks for it and ignores other messages", () => {
    const container = new EventTarget();
    Object.defineProperty(navigator, "serviceWorker", { configurable: true, value: container });
    const open = vi.fn();
    const stop = listenForOpenStickyNotes(open);

    container.dispatchEvent(new MessageEvent("message", { data: { type: "toodo-open-sticky-notes", stickyNoteId: 4 } }));
    container.dispatchEvent(new MessageEvent("message", { data: { type: "toodo-open-sticky-notes", stickyNoteId: "x" } }));
    container.dispatchEvent(new MessageEvent("message", { data: { type: "toodo-open-sticky-notes", stickyNoteId: 0 } }));
    container.dispatchEvent(new MessageEvent("message", { data: { type: "toodo-open-sticky-notes" } }));
    container.dispatchEvent(new MessageEvent("message", { data: { type: "other", stickyNoteId: 5 } }));

    expect(open).toHaveBeenCalledOnce();
    stop();
  });

  it("stops listening when asked", () => {
    const container = new EventTarget();
    Object.defineProperty(navigator, "serviceWorker", { configurable: true, value: container });
    const open = vi.fn();
    const stop = listenForOpenStickyNotes(open);

    stop();
    container.dispatchEvent(new MessageEvent("message", { data: { type: "toodo-open-sticky-notes", stickyNoteId: 4 } }));

    expect(open).not.toHaveBeenCalled();
  });
});

describe("stickyNotesAt", () => {
  it.each([
    { search: "?sticky=4", asked: true },
    { search: "?task=3&sticky=12", asked: true },
    { search: "?sticky=0", asked: false },
    { search: "?sticky=x", asked: false },
    { search: "?sticky=-2", asked: false },
    { search: "?sticky=1.5", asked: false },
    { search: "?sticky", asked: false },
    { search: "", asked: false },
  ])("reads $search as $asked", ({ search, asked }) => {
    expect(stickyNotesAt(search)).toBe(asked);
  });
});

describe("listenForOpenChat", () => {
  afterEach(() => {
    Reflect.deleteProperty(navigator, "serviceWorker");
  });

  it("opens the channel or thread the service worker asks for", () => {
    const container = new EventTarget();
    Object.defineProperty(navigator, "serviceWorker", { configurable: true, value: container });
    const open = vi.fn();
    const stop = listenForOpenChat(open);

    container.dispatchEvent(new MessageEvent("message", { data: { type: "toodo-open-chat", channelId: 2, threadId: 5 } }));
    container.dispatchEvent(new MessageEvent("message", { data: { type: "toodo-open-chat", channelId: 3, threadId: null } }));
    container.dispatchEvent(
      new MessageEvent("message", { data: { type: "toodo-open-chat", channelId: 2, threadId: 6, taskId: 9 } }),
    );
    container.dispatchEvent(new MessageEvent("message", { data: { type: "toodo-open-chat" } }));
    container.dispatchEvent(new MessageEvent("message", { data: { type: "other", channelId: 4 } }));

    expect(open.mock.calls).toEqual([
      [{ channel: 2, thread: 5 }],
      [{ channel: 3, thread: null }],
      [{ channel: 2, thread: 6, task: 9 }],
      [null],
    ]);
    stop();
  });
});

describe("chatTargetAt", () => {
  it.each([
    { search: "?chat=2&thread=5", target: { channel: 2, thread: 5, message: null } },
    { search: "?chat=2&thread=5&task=9", target: { channel: 2, thread: 5, task: 9, message: null } },
    { search: "?chat=3&task=9", target: { channel: 3, thread: null, message: null } },
    { search: "?chat=3", target: { channel: 3, thread: null, message: null } },
    { search: "?chat=2&thread=5&message=9", target: { channel: 2, thread: 5, message: 9 } },
    { search: "?chat=3&message=9", target: { channel: 3, thread: null, message: 9 } },
    { search: "?chat=3&message=x", target: { channel: 3, thread: null, message: null } },
    { search: "?message=9", target: null },
    { search: "?chat", target: null },
    { search: "?chat=x&thread=5", target: null },
    { search: "", target: null },
  ])("reads $search", ({ search, target }) => {
    expect(chatTargetAt(search)).toEqual(target);
  });

  it("reads the address chatAddress writes, which keeps the page's path and hash in place of its query", () => {
    const before = location.href;
    history.replaceState(null, "", "/app/?view=list&task=4#host=abc");
    onTestFinished(() => history.replaceState(null, "", before));

    const address = chatAddress({ channel: 2, thread: 5, message: 9 });
    expect(address).toBe(`${location.origin}/app/?chat=2&thread=5&message=9#host=abc`);
    expect(chatTargetAt(new URL(address).search)).toEqual({ channel: 2, thread: 5, message: 9 });

    const forTask = chatAddress({ channel: 2, thread: 5, task: 4 });
    expect(forTask).toBe(`${location.origin}/app/?chat=2&thread=5&task=4#host=abc`);
    expect(chatTargetAt(new URL(forTask).search)).toEqual({ channel: 2, thread: 5, task: 4, message: null });
    expect(chatAddress({ channel: 3, thread: null, message: 7 })).toBe(`${location.origin}/app/?chat=3&message=7#host=abc`);
  });
});

describe("clearing the notifications of settled decisions", () => {
  /** A service worker showing the notifications of two decisions; `close` of each records that it left the tray. */
  function installTray() {
    const shown = ["chat-4", "sticky-2-asking"].map((tag) => ({ tag, close: vi.fn() }));
    const getNotifications = vi.fn(async () => shown);
    Object.defineProperty(navigator, "serviceWorker", {
      configurable: true,
      value: { getRegistration: async () => ({ getNotifications }) },
    });
    return { shown, getNotifications };
  }

  beforeEach(() => {
    localStorage.setItem(TOKEN_KEY, "device-token");
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    localStorage.clear();
    Reflect.deleteProperty(navigator, "serviceWorker");
  });

  it("asks the server about the shown tags and closes the settled ones", async () => {
    const { shown } = installTray();
    const fetch = serve({ "POST /api/push/settled": () => json({ tags: ["chat-4"] }) });
    const push = await freshPush();

    await push.clearSettledNotifications();

    expect(requests(fetch)).toEqual(["POST /api/push/settled"]);
    expect(body(fetch, 0)).toEqual({ tags: ["chat-4", "sticky-2-asking"] });
    expect(shown.map(({ close }) => close.mock.calls.length)).toEqual([1, 0]);
  });

  it.each([
    { failure: "the server is older", answer: () => new Response("not found", { status: 404 }) },
    { failure: "the answer is not tags", answer: () => json({ tags: [4] }) },
    {
      failure: "the device is offline",
      answer: (): Response => {
        throw new TypeError("Failed to fetch");
      },
    },
  ])("keeps the tray when $failure", async ({ answer }) => {
    const { shown } = installTray();
    const fetch = serve({ "POST /api/push/settled": answer });
    const push = await freshPush();

    await expect(push.clearSettledNotifications()).resolves.toBeUndefined();

    expect(fetch).toHaveBeenCalled();
    expect(shown.map(({ close }) => close.mock.calls.length)).toEqual([0, 0]);
  });

  it("folds the calls made while one runs into one more run", async () => {
    const { getNotifications } = installTray();
    const fetch = serve({ "POST /api/push/settled": () => json({ tags: [] }) });
    const push = await freshPush();

    const { clearSettledNotifications: clear } = push;
    await Promise.all([clear(), clear(), clear()]);

    expect(getNotifications).toHaveBeenCalledTimes(2);
    expect(requests(fetch)).toEqual(["POST /api/push/settled", "POST /api/push/settled"]);

    await clear();
    expect(getNotifications).toHaveBeenCalledTimes(3);
  });

  it("does nothing while signed out", async () => {
    localStorage.clear();
    const { getNotifications } = installTray();
    const push = await freshPush();

    await push.clearSettledNotifications();

    expect(getNotifications).not.toHaveBeenCalled();
  });
});

describe("readChatNotification", () => {
  const channel = { channel: 2 } as ChatPlace;
  const thread = { thread: 5 } as ChatPlace;

  it.each([
    { name: "a channel message read up to its id", place: channel, tag: "chat-10", data: { chat: true, channelId: 2, threadId: null }, read: true },
    { name: "an Android channel message with string ids", place: channel, tag: "chat-9", data: { chat: "true", channelId: "2" }, read: true },
    { name: "a web channel message with ids under chat", place: channel, tag: "chat-10", data: { taskId: null, chat: { channelId: 2, threadId: null } }, read: true },
    { name: "a message newer than the read", place: channel, tag: "chat-11", data: { chat: true, channelId: 2, threadId: null }, read: false },
    { name: "a message of another channel", place: channel, tag: "chat-3", data: { chat: true, channelId: 7, threadId: null }, read: false },
    { name: "a thread message when its channel is read", place: channel, tag: "chat-3", data: { chat: true, channelId: 2, threadId: 5 }, read: false },
    { name: "a thread message with numeric ids", place: thread, tag: "chat-10", data: { chat: true, channelId: 2, threadId: 5 }, read: true },
    { name: "a thread message with string ids", place: thread, tag: "chat-4", data: { chat: "true", channelId: "2", threadId: "5" }, read: true },
    { name: "a message of another thread", place: thread, tag: "chat-4", data: { chat: true, channelId: 2, threadId: 6 }, read: false },
    { name: "a channel message when a thread is read", place: thread, tag: "chat-4", data: { chat: true, channelId: 2, threadId: null }, read: false },
    { name: "the thread's awaiting alert", place: thread, tag: "thread-5-awaiting", data: { chat: true, channelId: 2, threadId: 5 }, read: true },
    { name: "another thread's awaiting alert", place: thread, tag: "thread-6-awaiting", data: { chat: true, channelId: 2, threadId: 5 }, read: false },
    { name: "a task notification", place: channel, tag: "chat-1", data: { taskId: 3, chat: null }, read: false },
    { name: "a notification without data", place: channel, tag: "chat-1", data: undefined, read: false },
  ])("tells $name: $read", ({ place, tag, data, read }) => {
    expect(readChatNotification(place, 10, { tag, data })).toBe(read);
  });

  it("takes the tag from the carried data when the notification has none, as on iOS", () => {
    expect(readChatNotification(thread, 10, { data: { chat: true, channelId: 2, threadId: 5, tag: "chat-8" } })).toBe(true);
  });
});
