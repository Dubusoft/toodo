// @vitest-environment-options {"url":"https://qa.toodo.test/"}
import { afterEach, describe, expect, it, vi } from "vitest";

const iPhone =
  "Mozilla/5.0 (iPhone; CPU iPhone OS 18_5 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.5 Mobile/15E148 Safari/604.1";
const android =
  "Mozilla/5.0 (Linux; Android 16; Pixel 7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/133.0.0.0 Mobile Safari/537.36";

function device(userAgent: string, installed: boolean) {
  Object.defineProperty(navigator, "userAgent", { configurable: true, value: userAgent });
  vi.stubGlobal("matchMedia", (query: string) => ({ matches: installed && query === "(display-mode: standalone)" }));
}

async function freshSession() {
  vi.resetModules();
  return import("@/web/session");
}

function handoff(): string | undefined {
  return document.cookie.split("; ").find((cookie) => cookie.startsWith("__Host-toodo-token="));
}

describe("the token another tab changes", () => {
  afterEach(() => localStorage.clear());

  it("tells this tab when another tab signs in or out, and not for other keys", async () => {
    const session = await freshSession();
    const listener = vi.fn();
    const unsubscribe = session.subscribeToken(listener);

    dispatchEvent(new StorageEvent("storage", { key: "toodo-chat-outbox" }));
    expect(listener).not.toHaveBeenCalled();
    dispatchEvent(new StorageEvent("storage", { key: "toodo-server-token" }));
    expect(listener).toHaveBeenCalledTimes(1);

    unsubscribe();
    dispatchEvent(new StorageEvent("storage", { key: "toodo-server-token" }));
    expect(listener).toHaveBeenCalledTimes(1);
  });

  it("keeps a token stored after the one the server rejected", async () => {
    const session = await freshSession();
    session.setToken("new-token");

    session.forgetRejected(session.authorization("old-token"));
    expect(session.getToken()).toBe("new-token");

    session.forgetRejected(session.authorization("new-token"));
    expect(session.getToken()).toBeNull();
  });
});

describe("the token handed to the app added to the Home Screen", () => {
  afterEach(() => {
    localStorage.clear();
    document.cookie = "__Host-toodo-token=; Path=/; Secure; Max-Age=0";
    vi.unstubAllGlobals();
    Reflect.deleteProperty(navigator, "userAgent");
  });

  it("is left in a cookie by Safari on an iPhone and taken once by the installed app", async () => {
    device(iPhone, false);
    (await freshSession()).setToken("device-token");
    expect(handoff()).toBe("__Host-toodo-token=device-token");

    // The installed app starts with storage of its own and only Safari's cookies.
    localStorage.clear();
    device(iPhone, true);
    const app = await freshSession();

    expect(app.getToken()).toBe("device-token");
    expect(handoff()).toBeUndefined();
  });

  it("is dropped when Safari signs out", async () => {
    device(iPhone, false);
    const safari = await freshSession();
    safari.setToken("device-token");

    safari.forgetToken();

    expect(handoff()).toBeUndefined();
  });

  it("never replaces the token the installed app has", async () => {
    device(iPhone, false);
    (await freshSession()).setToken("safari-token");
    localStorage.clear();
    localStorage.setItem("toodo-server-token", "app-token");
    device(iPhone, true);

    expect((await freshSession()).getToken()).toBe("app-token");
  });

  it("is not left by a browser whose installed app shares its storage", async () => {
    device(android, false);

    (await freshSession()).setToken("device-token");

    expect(handoff()).toBeUndefined();
  });
});
