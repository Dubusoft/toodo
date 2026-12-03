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
});

describe("tauri platform", () => {
  it("opens links through the opener plugin", async () => {
    const internals = fakeTauri();

    await createTauriPlatform(internals).openUrl("https://toodo.dev");

    expect(internals.invoke).toHaveBeenCalledWith("plugin:opener|open_url", { url: "https://toodo.dev" });
  });
});

describe("capacitor platform", () => {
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
    const capacitor = createCapacitorPlatform({ Plugins: { App } });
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

  it("takes the listener handle the injected plugins return without a promise", async () => {
    const remove = vi.fn(async () => {});
    const App = { addListener: vi.fn(() => ({ remove })) };

    const stop = createCapacitorPlatform({ Plugins: { App } }).onResume(() => {});
    stop();

    expect(App.addListener).toHaveBeenCalledWith("appStateChange", expect.any(Function));
    await vi.waitFor(() => expect(remove).toHaveBeenCalledOnce());
  });
});
