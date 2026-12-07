import { afterEach, describe, expect, it, vi } from "vitest";

const HOST = "abcdefghijklmnopqrstuvwxya";
const TOKEN_KEY = `relay:${HOST}:toodo-server-token`;

/** The runtime `@/platform` reports: the web, unless a test puts the app in a native shell. */
const shell = vi.hoisted(() => ({ kind: "web" as "web" | "tauri" }));

vi.mock("@/platform", async (original) => {
  const actual = await original<typeof import("@/platform")>();
  return {
    ...actual,
    platform: new Proxy(actual.platform, {
      get: (target, key) => (key === "kind" && shell.kind !== "web" ? shell.kind : Reflect.get(target, key)),
    }),
  };
});

/** The server's device list: this browser signed in with the shared web token, so there is no device to revoke. */
const apiRequest = vi.hoisted(() => vi.fn(async () => Response.json([])));
vi.mock("@/web/session", async (original) => ({ ...(await original<typeof import("@/web/session")>()), apiRequest }));

describe("signOutThisDevice", () => {
  afterEach(() => {
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
    vi.resetModules();
    localStorage.clear();
    shell.kind = "web";
  });

  /** Signs out of a relay build signed in to `HOST` in `kind`; returns the page's `reload`. */
  async function signOutIn(kind: "web" | "tauri") {
    shell.kind = kind;
    vi.stubEnv("VITE_TOODO_RELAY", "wss://relay.test");
    localStorage.setItem("toodo-relay-host", HOST);
    localStorage.setItem(TOKEN_KEY, "token");
    const reload = vi.fn();
    vi.stubGlobal("location", { pathname: "/", search: "", hash: "", reload });
    vi.stubGlobal("fetch", vi.fn(async () => new Response(null, { status: 204 })));
    vi.resetModules();
    const { signOutThisDevice } = await import("@/web/devices");
    await signOutThisDevice();
    return reload;
  }

  it("forgets the token and the host in a native shell and reloads, so the next sign-in names no host", async () => {
    const reload = await signOutIn("tauri");

    expect(localStorage.getItem("toodo-relay-host")).toBeNull();
    expect(localStorage.getItem(TOKEN_KEY)).toBeNull();
    expect(reload).toHaveBeenCalledOnce();
    expect(fetch).not.toHaveBeenCalled();
  });

  it("keeps the host on the web, where the caller forgets the token after the account session ends", async () => {
    const reload = await signOutIn("web");

    expect(localStorage.getItem("toodo-relay-host")).toBe(HOST);
    expect(localStorage.getItem(TOKEN_KEY)).toBe("token");
    expect(reload).not.toHaveBeenCalled();
    expect(fetch).toHaveBeenCalledOnce();
  });
});
