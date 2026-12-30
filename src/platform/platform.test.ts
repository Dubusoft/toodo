import { afterEach, describe, expect, it, vi } from "vitest";
import { createCapacitorPlatform } from "@/platform/capacitor";
import { detectPlatformKind } from "@/platform/index";
import { createTauriPlatform } from "@/platform/tauri";
import { createWebPlatform, SECURE_KEY_PREFIX } from "@/platform/web";

function setVisibility(state: DocumentVisibilityState) {
  Object.defineProperty(document, "visibilityState", { configurable: true, get: () => state });
  document.dispatchEvent(new Event("visibilitychange"));
}

function fakeTauri() {
  return { invoke: vi.fn(async () => undefined as never), transformCallback: vi.fn(() => 1) };
}

describe("detectPlatformKind", () => {
  it("tells Tauri, a native Capacitor app, and a browser apart", () => {
    expect(detectPlatformKind({ __TAURI_INTERNALS__: fakeTauri() } as unknown as Window)).toBe("tauri");
    const native = { Capacitor: { isNativePlatform: () => true, Plugins: {} } } as unknown as Window;
    expect(detectPlatformKind(native)).toBe("capacitor");
    // Capacitor's web build defines the global in a browser too.
    const browser = { Capacitor: { isNativePlatform: () => false, Plugins: {} } } as unknown as Window;
    expect(detectPlatformKind(browser)).toBe("web");
    expect(detectPlatformKind({} as Window)).toBe("web");
  });
});

describe("web platform", () => {
  afterEach(() => {
    setVisibility("visible");
    localStorage.clear();
  });

  it("resumes when the page is shown, until unsubscribed", () => {
    const resumed = vi.fn();
    const stop = createWebPlatform().onResume(resumed);

    setVisibility("hidden");
    setVisibility("visible");
    stop();
    setVisibility("hidden");
    setVisibility("visible");

    expect(resumed).toHaveBeenCalledOnce();
  });

  it("reports going offline and online, until unsubscribed", () => {
    const network = vi.fn();
    const stop = createWebPlatform().onNetwork(network);

    dispatchEvent(new Event("offline"));
    dispatchEvent(new Event("online"));
    stop();
    dispatchEvent(new Event("offline"));

    expect(network.mock.calls).toEqual([[false], [true]]);
  });

  it("is never opened with a URL", () => {
    const opened = vi.fn();

    createWebPlatform().onOpenUrl(opened)();

    expect(opened).not.toHaveBeenCalled();
  });

  it("keeps secrets under its own prefix", async () => {
    const { secureStore } = createWebPlatform();

    await secureStore.set("token", "secret");
    expect(await secureStore.get("token")).toBe("secret");
    expect(localStorage.getItem(`${SECURE_KEY_PREFIX}token`)).toBe("secret");

    await secureStore.remove("token");
    expect(await secureStore.get("token")).toBeNull();
  });

  it("closes the shown notifications of a read chat place only", async () => {
    const shown = [
      { tag: "chat-4", data: { taskId: null, chat: { channelId: 2, threadId: null } }, close: vi.fn() },
      { tag: "chat-9", data: { taskId: null, chat: { channelId: 2, threadId: null } }, close: vi.fn() },
      { tag: "chat-3", data: { taskId: null, chat: { channelId: 2, threadId: 5 } }, close: vi.fn() },
      { tag: "task-1", data: { taskId: 1, chat: null }, close: vi.fn() },
    ];
    const getNotifications = vi.fn(async () => shown);
    Object.defineProperty(navigator, "serviceWorker", {
      configurable: true,
      value: { getRegistration: async () => ({ getNotifications }) },
    });
    try {
      await createWebPlatform().clearChatNotifications({ channel: 2 }, 5);
    } finally {
      Reflect.deleteProperty(navigator, "serviceWorker");
    }

    expect(shown.map(({ close }) => close.mock.calls.length)).toEqual([1, 0, 0, 0]);
  });

  it("closes the shown notifications of settled decisions only", async () => {
    const tags = ["chat-4", "chat-9", "thread-5-awaiting", "thread-6-awaiting", "task-1"];
    const shown = tags.map((tag) => ({ tag, close: vi.fn() }));
    Object.defineProperty(navigator, "serviceWorker", {
      configurable: true,
      value: { getRegistration: async () => ({ getNotifications: async () => shown }) },
    });
    const settled = vi.fn(async (_tags: readonly string[]) => ["chat-4", "thread-6-awaiting"]);
    try {
      await createWebPlatform().clearSettledNotifications(settled);
    } finally {
      Reflect.deleteProperty(navigator, "serviceWorker");
    }

    expect(settled).toHaveBeenCalledExactlyOnceWith(["chat-4", "chat-9", "thread-5-awaiting", "thread-6-awaiting"]);
    expect(shown.map(({ close }) => close.mock.calls.length)).toEqual([1, 0, 0, 1, 0]);
  });

  it("clears no notifications without a service worker", async () => {
    await expect(createWebPlatform().clearChatNotifications({ thread: 5 }, 5)).resolves.toBeUndefined();
  });
});

describe("tauri platform", () => {
  it("opens links through the opener plugin", async () => {
    const internals = fakeTauri();

    await createTauriPlatform(internals).openUrl("https://toodo.dev");

    expect(internals.invoke).toHaveBeenCalledWith("plugin:opener|open_url", { url: "https://toodo.dev" });
  });

  it("sends the shell its texts", async () => {
    const internals = fakeTauri();
    const texts = {
      open: "Open",
      checkForUpdates: "Check",
      quit: "Quit",
      restartToUpdate: "Restart to {version}",
      downloadUpdate: "Download {version}",
      updateAvailable: "{version} is available",
      upToDate: "Latest version {version}",
      updateCheckFailed: "Update check failed",
      updateReady: "{version} is ready",
      updateFailed: "Update failed",
      stillRunning: "Still running",
    };

    await createTauriPlatform(internals).setShellTexts(texts);

    expect(internals.invoke).toHaveBeenCalledWith("shell_set_texts", { texts });
  });

  it("reads the app status and the ready update, and runs the update and the restart through the shell commands", async () => {
    const status = { version: "2.0.1", latest: "2.0.2", error: null };
    const answers: Record<string, unknown> = { desktop_app_status: status, desktop_app_update_ready: "2.0.2" };
    const internals = fakeTauri();
    internals.invoke.mockImplementation((async (cmd: string) => answers[cmd]) as never);
    const { appUpdate } = createTauriPlatform(internals);

    await expect(appUpdate?.status()).resolves.toEqual(status);
    await expect(appUpdate?.ready?.()).resolves.toBe("2.0.2");
    await appUpdate?.update?.();
    await appUpdate?.restart?.();

    expect(internals.invoke).toHaveBeenCalledWith("desktop_app_update", undefined);
    expect(internals.invoke).toHaveBeenCalledWith("desktop_app_restart_to_update", undefined);
  });

  /** A shell that launched the app with `launch` and hands each event it sends to the handlers the page registered. */
  function eventShell(launch: string[] | null = null) {
    const handlers: ((message: unknown) => void)[] = [];
    const internals = {
      invoke: vi.fn(async (cmd: string) => {
        if (cmd === "plugin:event|listen") return handlers.length as never;
        if (cmd === "plugin:deep-link|get_current") return launch as never;
        return undefined as never;
      }),
      transformCallback: vi.fn((callback: (message: unknown) => void) => handlers.push(callback)),
    };
    const send = (event: string, payload: unknown) => handlers.forEach((handler) => handler({ event, id: 1, payload }));
    return { internals, send };
  }

  it("delivers the launch links once and each deep link the app is opened with, until unsubscribed", async () => {
    const { internals, send } = eventShell(["toodo://open#host=launch&grant=g"]);
    const tauri = createTauriPlatform(internals);
    const first = vi.fn();
    const second = vi.fn();

    const stopFirst = tauri.onOpenUrl(first);
    const stopSecond = tauri.onOpenUrl(second);
    await vi.waitFor(() => expect(first).toHaveBeenCalledWith("toodo://open#host=launch&grant=g"));
    send("deep-link", ["toodo://open#host=later&grant=h"]);
    stopFirst();
    stopSecond();

    expect(internals.invoke).toHaveBeenCalledWith("plugin:event|listen", { event: "deep-link", target: { kind: "Any" }, handler: 1 });
    expect(internals.invoke.mock.calls.filter(([cmd]) => cmd === "plugin:deep-link|get_current")).toHaveLength(1);
    expect(first.mock.calls).toEqual([["toodo://open#host=launch&grant=g"], ["toodo://open#host=later&grant=h"]]);
    expect(second.mock.calls).toEqual([["toodo://open#host=later&grant=h"]]);
    await vi.waitFor(() => expect(internals.invoke.mock.calls.filter(([cmd]) => cmd === "plugin:event|unlisten")).toHaveLength(2));
  });

  it("delivers no launch link when the app was started without one", async () => {
    const { internals } = eventShell(null);
    const opened = vi.fn();

    createTauriPlatform(internals).onOpenUrl(opened);
    await vi.waitFor(() => expect(internals.invoke).toHaveBeenCalledWith("plugin:deep-link|get_current"));
    await Promise.resolve();

    expect(opened).not.toHaveBeenCalled();
  });

  it("reports the version of each update the shell readies, until unsubscribed", async () => {
    const { internals, send } = eventShell();
    const ready = vi.fn();

    const stop = createTauriPlatform(internals).appUpdate?.onReady?.(ready);
    send("app-update-ready", "2.0.2");
    stop?.();

    expect(internals.invoke).toHaveBeenCalledWith("plugin:event|listen", { event: "app-update-ready", target: { kind: "Any" }, handler: 1 });
    expect(ready.mock.calls).toEqual([["2.0.2"]]);
    await vi.waitFor(() =>
      expect(internals.invoke).toHaveBeenCalledWith("plugin:event|unlisten", { event: "app-update-ready", eventId: 1 }),
    );
  });
});

describe("capacitor platform", () => {
  it("hands a file to the shell's viewer with its name, type, and bytes in base64", async () => {
    const ToodoFiles = { open: vi.fn(async () => {}) };
    const capacitor = createCapacitorPlatform({ Plugins: { ToodoFiles } });

    await capacitor.saveFile(new File(["%PDF-1.4\n"], "report.pdf", { type: "application/pdf" }));

    expect(ToodoFiles.open).toHaveBeenCalledWith({ name: "report.pdf", type: "application/pdf", data: btoa("%PDF-1.4\n") });
  });

  it("confirms the bundle through the live-update plugin, and does nothing without it", async () => {
    const CapacitorUpdater = { notifyAppReady: vi.fn(async () => ({})) };

    await createCapacitorPlatform({ Plugins: { CapacitorUpdater } }).appReady();
    expect(CapacitorUpdater.notifyAppReady).toHaveBeenCalledOnce();

    await expect(createCapacitorPlatform({ Plugins: {} }).appReady()).resolves.toBeUndefined();
  });

  describe("live update", () => {
    const bundle = (id: string, version: string, status = "success") => ({ id, version, status });
    const updater = (next: ReturnType<typeof bundle> | null, current = bundle("cur", "1.0.0")) => {
      const listeners = new Map<string, (event: { bundle: ReturnType<typeof bundle> }) => void>();
      const remove = vi.fn(async () => {});
      return {
        listeners,
        remove,
        plugin: {
          notifyAppReady: vi.fn(async () => ({})),
          getNextBundle: vi.fn(async () => next),
          current: vi.fn(async () => ({ bundle: current })),
          set: vi.fn(async () => {}),
          addListener: vi.fn((event: string, cb: (event: { bundle: ReturnType<typeof bundle> }) => void) => {
            listeners.set(event, cb);
            return { remove };
          }),
        },
      };
    };
    const appUpdate = (CapacitorUpdater: object) => createCapacitorPlatform({ Plugins: { CapacitorUpdater } }).appUpdate!;

    it("reports the version of a queued successful bundle", async () => {
      await expect(appUpdate(updater(bundle("new", "2.0.0")).plugin).ready!()).resolves.toBe("2.0.0");
    });

    it("reports no ready bundle when none is queued, it is the running or builtin one, or it did not download", async () => {
      await expect(appUpdate(updater(null).plugin).ready!()).resolves.toBeNull();
      await expect(appUpdate(updater(bundle("cur", "1.0.0")).plugin).ready!()).resolves.toBeNull();
      await expect(appUpdate(updater(bundle("builtin", "1.0.0")).plugin).ready!()).resolves.toBeNull();
      await expect(appUpdate(updater(bundle("new", "2.0.0", "downloading")).plugin).ready!()).resolves.toBeNull();
    });

    it("restarts into the queued bundle, and does nothing when none is ready", async () => {
      const queued = updater(bundle("new", "2.0.0"));
      await appUpdate(queued.plugin).restart!();
      expect(queued.plugin.set).toHaveBeenCalledExactlyOnceWith({ id: "new" });

      const none = updater(null);
      await appUpdate(none.plugin).restart!();
      expect(none.plugin.set).not.toHaveBeenCalled();
    });

    it("announces a download from either event and removes both listeners when unsubscribed", async () => {
      const { plugin, listeners, remove } = updater(null);
      const ready = vi.fn();

      const stop = appUpdate(plugin).onReady!(ready);
      listeners.get("updateAvailable")!({ bundle: bundle("a", "2.0.0") });
      listeners.get("setNext")!({ bundle: bundle("b", "2.0.1") });
      stop();

      expect([...listeners.keys()].sort()).toEqual(["setNext", "updateAvailable"]);
      expect(ready.mock.calls).toEqual([["2.0.0"], ["2.0.1"]]);
      await vi.waitFor(() => expect(remove).toHaveBeenCalledTimes(2));
    });

    it("has no ready, onReady, or restart without the plugin", () => {
      const { appUpdate: update } = createCapacitorPlatform({ Plugins: {} });
      expect(update!.ready).toBeUndefined();
      expect(update!.onReady).toBeUndefined();
      expect(update!.restart).toBeUndefined();
    });
  });

  it("maps network status changes and removes its listener", async () => {
    let listener: (status: { connected: boolean }) => void = () => {};
    const remove = vi.fn(async () => {});
    const Network = {
      addListener: vi.fn(async (_event: string, cb: typeof listener) => {
        listener = cb;
        return { remove };
      }),
    };
    const network = vi.fn();

    const stop = createCapacitorPlatform({ Plugins: { Network } }).onNetwork(network);
    listener({ connected: false });
    listener({ connected: true });
    stop();

    expect(Network.addListener).toHaveBeenCalledWith("networkStatusChange", expect.any(Function));
    expect(network.mock.calls).toEqual([[false], [true]]);
    await vi.waitFor(() => expect(remove).toHaveBeenCalledOnce());
  });

  it("delivers the launch URL once and each URL the app is opened with, until unsubscribed", async () => {
    const listeners: ((event: { url: string }) => void)[] = [];
    const remove = vi.fn(async () => {});
    const App = {
      addListener: vi.fn((_event: string, cb: (event: { url: string }) => void) => {
        listeners.push(cb);
        return { remove };
      }),
      getLaunchUrl: vi.fn(async () => ({ url: "toodo://open#host=launch" })),
    };
    const Browser = { close: vi.fn(async () => {}) };
    const capacitor = createCapacitorPlatform({ Plugins: { App, Browser } });
    const first = vi.fn();
    const second = vi.fn();

    const stopFirst = capacitor.onOpenUrl(first);
    const stopSecond = capacitor.onOpenUrl(second);
    await vi.waitFor(() => expect(first).toHaveBeenCalledWith("toodo://open#host=launch"));
    listeners.forEach((listener) => listener({ url: "https://app.toodo.dev/#host=later" }));
    stopFirst();
    stopSecond();

    expect(App.addListener).toHaveBeenCalledWith("appUrlOpen", expect.any(Function));
    expect(App.getLaunchUrl).toHaveBeenCalledOnce();
    // Only a URL the running app is opened with closes the in-app browser sheet, not the launch URL.
    expect(Browser.close).toHaveBeenCalledTimes(2);
    expect(first.mock.calls).toEqual([["toodo://open#host=launch"], ["https://app.toodo.dev/#host=later"]]);
    expect(second.mock.calls).toEqual([["https://app.toodo.dev/#host=later"]]);
    await vi.waitFor(() => expect(remove).toHaveBeenCalledTimes(2));
  });

  it("delivers no launch URL when the app was started without one", async () => {
    const getLaunchUrl = vi.fn(async () => undefined);
    const App = { addListener: vi.fn(() => ({ remove: async () => {} })), getLaunchUrl };
    const opened = vi.fn();

    createCapacitorPlatform({ Plugins: { App } }).onOpenUrl(opened);
    await vi.waitFor(() => expect(getLaunchUrl).toHaveBeenCalledOnce());
    await Promise.resolve();

    expect(opened).not.toHaveBeenCalled();
  });

  it("registers for pushes on iOS with the device's envelope key", async () => {
    let registered: (data: { value: string }) => void = () => {};
    const PushNotifications = {
      requestPermissions: vi.fn(async () => ({ receive: "granted" })),
      addListener: vi.fn((event: string, cb: (data: { value: string }) => void) => {
        if (event === "registration") registered = cb;
        return { remove: async () => {} };
      }),
      register: vi.fn(async () => registered({ value: "apns-token" })),
    };
    const ToodoPushKey = { get: vi.fn(async () => ({ publicKey: "key", environment: "production" })) };

    const registration = await createCapacitorPlatform({
      getPlatform: () => "ios",
      Plugins: { PushNotifications, ToodoPushKey },
    }).pushRegister();

    expect(registration).toEqual({ kind: "native", platform: "apns", token: "apns-token", publicKey: "key", environment: "production" });
  });

  it("registers for pushes on Android with the device's envelope key and no environment", async () => {
    let registered: (data: { value: string }) => void = () => {};
    const PushNotifications = {
      requestPermissions: vi.fn(async () => ({ receive: "granted" })),
      addListener: vi.fn((event: string, cb: (data: { value: string }) => void) => {
        if (event === "registration") registered = cb;
        return { remove: async () => {} };
      }),
      register: vi.fn(async () => registered({ value: "fcm-token" })),
    };
    const ToodoPushKey = { get: vi.fn(async () => ({ publicKey: "key" })) };

    const registration = await createCapacitorPlatform({
      getPlatform: () => "android",
      Plugins: { PushNotifications, ToodoPushKey },
    }).pushRegister();

    expect(registration).toStrictEqual({ kind: "native", platform: "fcm", token: "fcm-token", publicKey: "key" });
  });

  it("says the app handles the clear signal when its key plugin does", async () => {
    let registered: (data: { value: string }) => void = () => {};
    const PushNotifications = {
      requestPermissions: vi.fn(async () => ({ receive: "granted" })),
      addListener: vi.fn((event: string, cb: (data: { value: string }) => void) => {
        if (event === "registration") registered = cb;
        return { remove: async () => {} };
      }),
      register: vi.fn(async () => registered({ value: "fcm-token" })),
    };
    const ToodoPushKey = { get: vi.fn(async () => ({ publicKey: "key", clears: true })) };

    const registration = await createCapacitorPlatform({
      getPlatform: () => "android",
      Plugins: { PushNotifications, ToodoPushKey },
    }).pushRegister();

    expect(registration).toStrictEqual({
      kind: "native",
      platform: "fcm",
      token: "fcm-token",
      publicKey: "key",
      clears: true,
    });
  });

  it.each([
    { receive: "prompt", permission: "prompt" },
    { receive: "prompt-with-rationale", permission: "denied" },
    { receive: "granted", permission: "granted" },
    { receive: "denied", permission: "denied" },
  ])("reads the push permission $receive as $permission without asking", async ({ receive, permission }) => {
    const PushNotifications = { checkPermissions: vi.fn(async () => ({ receive })), requestPermissions: vi.fn() };

    await expect(createCapacitorPlatform({ Plugins: { PushNotifications } }).pushPermission()).resolves.toBe(permission);

    expect(PushNotifications.requestPermissions).not.toHaveBeenCalled();
  });

  it("forwards the data of a tapped notification and stops", async () => {
    let tapped: (event: { notification: { data?: Record<string, unknown> } }) => void = () => {};
    const remove = vi.fn(async () => {});
    const PushNotifications = {
      addListener: vi.fn((_event: string, cb: typeof tapped) => {
        tapped = cb;
        return { remove };
      }),
    };
    const opened = vi.fn();

    const stop = createCapacitorPlatform({ Plugins: { PushNotifications } }).onNotificationOpen(opened);
    tapped({ notification: { data: { channelId: "2", threadId: 5 } } });
    tapped({ notification: {} });
    stop();

    expect(PushNotifications.addListener).toHaveBeenCalledWith("pushNotificationActionPerformed", expect.any(Function));
    expect(opened.mock.calls).toEqual([[{ channelId: "2", threadId: 5 }], [{}]]);
    await vi.waitFor(() => expect(remove).toHaveBeenCalledOnce());
  });

  it("takes the listener handle the injected plugins return without a promise", async () => {
    const remove = vi.fn(async () => {});
    const App = { addListener: vi.fn(() => ({ remove })) };

    const stop = createCapacitorPlatform({ Plugins: { App } }).onResume(() => {});
    stop();

    expect(App.addListener).toHaveBeenCalledWith("appStateChange", expect.any(Function));
    await vi.waitFor(() => expect(remove).toHaveBeenCalledOnce());
  });

  it("removes the delivered notifications of a read chat place only", async () => {
    const PushNotifications = {
      getDeliveredNotifications: vi.fn(async () => ({
        notifications: [
          { id: 1, tag: "chat-4", data: { chat: "true", channelId: "2", threadId: "5", tag: "chat-4" } },
          { id: 1, tag: "chat-8", data: { chat: "true", channelId: "2", threadId: "5", tag: "chat-8" } },
          { id: 1, tag: "chat-3", data: { chat: "true", channelId: "2", tag: "chat-3" } },
          { id: 1, tag: "thread-5-awaiting", data: { chat: "true", channelId: "2", threadId: "5" } },
          { id: 1, tag: "task", data: { taskId: "7", tag: "task" } },
        ],
      })),
      removeDeliveredNotifications: vi.fn(async () => {}),
    };

    await createCapacitorPlatform({ Plugins: { PushNotifications } }).clearChatNotifications({ thread: 5 }, 6);

    expect(PushNotifications.removeDeliveredNotifications).toHaveBeenCalledExactlyOnceWith({
      notifications: [
        { id: 1, tag: "chat-4" },
        { id: 1, tag: "thread-5-awaiting" },
      ],
    });
  });

  it("removes nothing when no delivered notification matches", async () => {
    const PushNotifications = {
      getDeliveredNotifications: vi.fn(async () => ({ notifications: [{ id: "a", data: { taskId: 3 } }] })),
      removeDeliveredNotifications: vi.fn(async () => {}),
    };

    await createCapacitorPlatform({ Plugins: { PushNotifications } }).clearChatNotifications({ channel: 2 }, 6);

    expect(PushNotifications.removeDeliveredNotifications).not.toHaveBeenCalled();
  });

  it.each<{ shape: string; delivered: (tag: string) => { id: number | string; tag?: string; data: { tag: string } } }>([
    { shape: "Android, with a tag", delivered: (tag: string) => ({ id: 0, tag, data: { tag } }) },
    { shape: "iOS, with data.tag only", delivered: (tag: string) => ({ id: tag, tag: undefined, data: { tag } }) },
  ])("removes the delivered notifications of settled decisions only ($shape)", async ({ delivered }) => {
    const notifications = ["chat-4", "chat-8", "thread-5-awaiting", "thread-6-awaiting", "task-7"].map(delivered);
    const PushNotifications = {
      getDeliveredNotifications: vi.fn(async () => ({ notifications })),
      removeDeliveredNotifications: vi.fn(async () => {}),
    };
    const settled = vi.fn(async (_tags: readonly string[]) => ["chat-4", "thread-5-awaiting"]);

    await createCapacitorPlatform({ Plugins: { PushNotifications } }).clearSettledNotifications(settled);

    expect(settled).toHaveBeenCalledExactlyOnceWith(["chat-4", "chat-8", "thread-5-awaiting", "thread-6-awaiting"]);
    expect(PushNotifications.removeDeliveredNotifications).toHaveBeenCalledExactlyOnceWith({
      notifications: [notifications[0], notifications[2]].map(({ id, tag }) => ({ id, tag })),
    });
  });

  it("asks about no notifications while none may be a decision's", async () => {
    const PushNotifications = {
      getDeliveredNotifications: vi.fn(async () => ({ notifications: [{ id: 1, tag: "task-7", data: {} }] })),
      removeDeliveredNotifications: vi.fn(async () => {}),
    };
    const settled = vi.fn(async (_tags: readonly string[]) => []);

    await createCapacitorPlatform({ Plugins: { PushNotifications } }).clearSettledNotifications(settled);

    expect(settled).not.toHaveBeenCalled();
    expect(PushNotifications.removeDeliveredNotifications).not.toHaveBeenCalled();
  });

  it("keeps the tray when asking which decisions are over fails", async () => {
    const PushNotifications = {
      getDeliveredNotifications: vi.fn(async () => ({ notifications: [{ id: 1, tag: "chat-4" }] })),
      removeDeliveredNotifications: vi.fn(async () => {}),
    };
    const settled = vi.fn(async () => {
      throw new Error("offline");
    });

    await expect(
      createCapacitorPlatform({ Plugins: { PushNotifications } }).clearSettledNotifications(settled),
    ).resolves.toBeUndefined();
    expect(PushNotifications.removeDeliveredNotifications).not.toHaveBeenCalled();
  });

  it("swallows the refusal iOS gives before push registered", async () => {
    const PushNotifications = {
      getDeliveredNotifications: vi.fn(async () => {
        throw new Error("event capacitorDidRegisterForRemoteNotifications not called");
      }),
      removeDeliveredNotifications: vi.fn(async () => {}),
    };

    await expect(
      createCapacitorPlatform({ Plugins: { PushNotifications } }).clearChatNotifications({ channel: 2 }, 6),
    ).resolves.toBeUndefined();
    expect(PushNotifications.removeDeliveredNotifications).not.toHaveBeenCalled();
  });
});
