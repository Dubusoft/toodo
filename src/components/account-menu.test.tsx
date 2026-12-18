// First, so its mocks of the bindings are in place before the menu imports them.
import { mocked, setUpApp } from "@/test/app";
import { createRef, type ReactNode } from "react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi, type MockInstance } from "vitest";
import { AccountMenu } from "@/components/account-menu";
import type { DoriConfigView } from "@/lib/dori-config";
import { I18nProvider, useLocaleFromSettings } from "@/lib/i18n";
import { fetchDoriConfig, saveDoriConfig } from "@/web/dori-config";
import type { Device } from "@/web/devices";
import { useRemoteAccess } from "@/web/remote-access";
import { apiRequest, forgetToken } from "@/web/session";

const relay = vi.hoisted(() => ({ host: null as string | null, kind: "web" as string }));

vi.mock("@/platform", async (actual) => {
  const real = await actual<typeof import("@/platform")>();
  // The real platform is a lazy Proxy, so spreading it would copy none of its members.
  return {
    ...real,
    platform: new Proxy(real.platform, {
      get: (target, key) => (key === "kind" ? relay.kind : Reflect.get(target, key)),
    }),
  };
});

vi.mock("@/web/server", async (actual) => ({
  ...(await actual<typeof import("@/web/server")>()),
  get relayHost() {
    return relay.host;
  },
}));
vi.mock("@/web/remote-access", () => ({ useRemoteAccess: vi.fn() }));
vi.mock("@/web/dori-config", () => ({ fetchDoriConfig: vi.fn(), saveDoriConfig: vi.fn() }));
vi.mock("@/web/session", async (actual) => ({ ...(await actual<typeof import("@/web/session")>()), forgetToken: vi.fn(), apiRequest: vi.fn() }));

const laptop: Device = { id: 2, label: "Chrome on macOS", createdAt: 1_791_960_000, lastSeenAt: 1_791_971_000, revokedAt: null, expiresAt: null, scope: "full", current: true };

const REVOKE_PATH = `/api/devices/${laptop.id}/revoke`;

/** Serves the device list, and answers this device's revoke with `revoke`; the real sign-out flow runs over these requests. */
function serveDevices(revoke: () => Promise<Response> = async () => Response.json({ ...laptop, revokedAt: 1_791_972_000 })) {
  vi.mocked(apiRequest).mockImplementation(async (path) => (path === "/api/devices" ? Response.json([laptop]) : revoke()));
}

const revokeCalls = () => vi.mocked(apiRequest).mock.calls.filter(([path]) => path === REVOKE_PATH);

/** The request that ends the toodo.dev account session. */
let accountLogout: MockInstance<typeof fetch>;

/** A server whose Dori writes to its owner in `language`. */
const doriConfig = (language: string): DoriConfigView => ({
  path: "/home/a/.dori/config.json",
  present: true,
  error: null,
  entries: [{ key: "ownerLanguage", kind: "string", describe: "", values: null, required: false, value: language, access: "edit", restart: false }],
});

/** A screen of the md breakpoint's width or up (`wide`), or a phone's: the width queries match only on a wide one. */
function stubViewport(wide: boolean) {
  vi.stubGlobal("matchMedia", (query: string) => ({
    matches: wide && query === "(min-width: 768px)",
    media: query,
    addEventListener: () => {},
    removeEventListener: () => {},
  }));
}

/** The screens in the language the settings pick, as the app follows them. */
function Localized({ children }: { children: ReactNode }) {
  useLocaleFromSettings();
  return children;
}

function renderMenu() {
  const onOpenSettings = vi.fn();
  render(
    <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
      <I18nProvider>
        <Localized>
          <AccountMenu onOpenSettings={onOpenSettings} triggerRef={createRef()} />
        </Localized>
      </I18nProvider>
    </QueryClientProvider>,
  );
  return onOpenSettings;
}

/** Opens the account menu, and returns it. */
async function openMenu() {
  fireEvent.click(await screen.findByRole("button", { name: "Account: dubu" }));
  return screen.findByRole("menu");
}

/** Opens the popup of one language from the account menu once the saved languages are read: the app's or Dori's. */
async function openLanguage(menu: HTMLElement, name: string) {
  const language = await within(menu).findByRole("menuitem", { name });
  await waitFor(() => expect(language).not.toHaveAttribute("aria-disabled", "true"));
  fireEvent.keyDown(language, { key: "ArrowRight" });
}

/** The radios of one language in its popup: the app's or Dori's. */
const languageGroup = async (name: string) => (await screen.findAllByRole("group", { name }))[0];

describe("AccountMenu", () => {
  setUpApp();
  beforeEach(() => {
    relay.host = null;
    relay.kind = "web";
    stubViewport(true);
    serveDevices();
    accountLogout = vi.spyOn(globalThis, "fetch").mockResolvedValue(new Response(null));
    vi.mocked(useRemoteAccess).mockReturnValue({ data: { state: "online", handle: "dubu", service: "https://toodo.dev" } } as ReturnType<typeof useRemoteAccess>);
    vi.mocked(fetchDoriConfig).mockRejectedValue(new Error("Not Found"));
    vi.mocked(saveDoriConfig).mockReset();
    // A test that switches the language or the theme keeps it on this browser: each starts in the browser's language and the system theme.
    localStorage.removeItem("toodo-locale");
    localStorage.removeItem("toodo-theme");
  });

  afterEach(() => accountLogout.mockRestore());

  it("shows the toodo.dev handle and this browser, and opens Settings and saves the language from its menu", async () => {
    mocked.setAppLanguage.mockResolvedValue("ko");
    const onOpenSettings = renderMenu();

    const account = await screen.findByRole("button", { name: "Account: dubu" });
    await waitFor(() => expect(account).toHaveTextContent("Chrome on macOS"));
    fireEvent.click(account);
    const menu = await screen.findByRole("menu");
    expect(within(menu).getAllByRole("menuitem").map((item) => item.textContent)).toEqual(["App language", "Settings", "Usage", "Log out"]);
    fireEvent.click(within(menu).getByRole("menuitem", { name: "Settings" }));
    expect(onOpenSettings).toHaveBeenCalledTimes(1);

    await openLanguage(await openMenu(), "App language");
    fireEvent.click(within(await languageGroup("App language")).getByRole("menuitemradio", { name: "Korean" }));
    await waitFor(() => expect(mocked.setAppLanguage).toHaveBeenCalledWith("ko"));
    await waitFor(() => expect(document.documentElement.lang).toBe("ko"));
  });

  it("switches the theme from the menu", async () => {
    renderMenu();
    fireEvent.click(await screen.findByRole("button", { name: "Account: dubu" }));
    const theme = await screen.findByRole("group", { name: "Theme" });
    fireEvent.click(within(theme).getByRole("button", { name: "Dark theme" }));
    expect(within(theme).getByRole("button", { name: "Dark theme" })).toHaveAttribute("aria-pressed", "true");
    expect(localStorage.getItem("toodo-theme")).toBe("dark");
  });

  it("shows the browser's language (English here) while no app language is set, whatever Dori's language is", async () => {
    localStorage.setItem("toodo-locale", "ko");
    vi.mocked(fetchDoriConfig).mockResolvedValue(doriConfig("Korean"));
    renderMenu();
    expect(document.documentElement.lang).toBe("ko");
    await waitFor(() => expect(document.documentElement.lang).toBe("en"));
  });

  it("shows the app language set, Korean, over Dori's", async () => {
    mocked.getAppLanguage.mockResolvedValue("ko");
    vi.mocked(fetchDoriConfig).mockResolvedValue(doriConfig("English"));
    renderMenu();
    await waitFor(() => expect(document.documentElement.lang).toBe("ko"));
  });

  it("offers Dori's language beside the app's, and saving it keeps the screens in theirs", async () => {
    vi.mocked(fetchDoriConfig).mockResolvedValue(doriConfig("English"));
    vi.mocked(saveDoriConfig).mockResolvedValue({ view: doriConfig("Korean"), restart: false });
    mocked.setAppLanguage.mockImplementation(async (language) => language);
    renderMenu();
    const menu = await openMenu();
    await openLanguage(menu, "App language");

    const app = await languageGroup("App language");
    expect(within(app).getAllByRole("menuitemradio").map((item) => item.textContent)).toEqual(["Korean", "English"]);
    // Unset, the App language checks the one the screens show.
    expect(within(app).getByRole("menuitemradio", { name: "English" })).toHaveAttribute("aria-checked", "true");
    await openLanguage(menu, "Dori's language");
    expect(within(menu).getAllByRole("menuitem").map((item) => item.textContent)).toEqual(["App language", "Dori's language", "Settings", "Usage", "Log out"]);
    const dori = await languageGroup("Dori's language");
    expect(within(dori).getAllByRole("menuitemradio").map((item) => item.textContent)).toEqual([
      "Not set (the language of each message)",
      "Korean",
      "English",
    ]);
    expect(within(dori).getByRole("menuitemradio", { name: "English" })).toHaveAttribute("aria-checked", "true");
    fireEvent.click(within(dori).getByRole("menuitemradio", { name: "Korean" }));

    await waitFor(() => expect(saveDoriConfig).toHaveBeenCalledWith({ key: "ownerLanguage", value: "Korean" }));
    // The App language was unset, so it is set to the one the screens show: Dori's change leaves the screens alone.
    expect(mocked.setAppLanguage).toHaveBeenCalledWith("en");
    expect(document.documentElement.lang).toBe("en");
  });

  it("drills into a language on a phone, replacing the menu with the choices and a way back", async () => {
    stubViewport(false);
    renderMenu();
    const menu = await openMenu();
    await openLanguage(menu, "App language");

    // jsdom does not apply the rule that hides the root menu while a drilled-in view has a header, so this checks
    // what it renders: the choices, the view's title, and the Back row.
    const group = await languageGroup("App language");
    expect(within(group).getAllByRole("menuitemradio").map((item) => item.textContent)).toEqual(["Korean", "English"]);
    expect(screen.getAllByText("App language").length).toBeGreaterThan(1);
    expect(screen.getByRole("menuitem", { name: "Back" })).toBeInTheDocument();
  });

  it("shows a Dori language set on the host that the menu no longer offers as unset", async () => {
    vi.mocked(fetchDoriConfig).mockResolvedValue(doriConfig("Japanese"));
    renderMenu();
    await openLanguage(await openMenu(), "Dori's language");

    const dori = await languageGroup("Dori's language");
    expect(within(dori).getAllByRole("menuitemradio")).toHaveLength(3);
    expect(within(dori).getByRole("menuitemradio", { name: "Not set (the language of each message)" })).toHaveAttribute("aria-checked", "true");
    expect(document.documentElement.lang).toBe("en");
  });

  it("offers only the app's language on a server without Dori", async () => {
    renderMenu();
    const menu = await openMenu();
    await openLanguage(menu, "App language");
    expect(await languageGroup("App language")).toBeInTheDocument();
    expect(within(menu).queryByRole("menuitem", { name: "Dori's language" })).toBeNull();
    expect(screen.queryByRole("group", { name: "Dori's language" })).toBeNull();
  });

  it("logs this browser out only after confirmation, revoking its device and forgetting its token", async () => {
    renderMenu();

    fireEvent.click(await screen.findByRole("button", { name: "Account: dubu" }));
    fireEvent.click(within(await screen.findByRole("menu")).getByRole("menuitem", { name: "Log out" }));
    const confirm = screen.getByRole("alertdialog", { name: "Log out of this browser?" });
    expect(revokeCalls()).toHaveLength(0);
    fireEvent.click(within(confirm).getByRole("button", { name: "Log out" }));

    await waitFor(() => expect(forgetToken).toHaveBeenCalled());
    expect(revokeCalls()).toHaveLength(1);
    expect(accountLogout).not.toHaveBeenCalled();
  });

  it("in the app built for the relay, also ends the toodo.dev account session before revoking the device", async () => {
    relay.host = "abcdefghijklmnopqrstuvwxya";
    const order: string[] = [];
    accountLogout.mockImplementation(async () => (order.push("account"), new Response(null)));
    serveDevices(async () => (order.push("device"), Response.json({ ...laptop, revokedAt: 1_791_972_000 })));
    renderMenu();

    fireEvent.click(await screen.findByRole("button", { name: "Account: dubu" }));
    fireEvent.click(within(await screen.findByRole("menu")).getByRole("menuitem", { name: "Log out" }));
    fireEvent.click(within(screen.getByRole("alertdialog")).getByRole("button", { name: "Log out" }));

    await waitFor(() => expect(forgetToken).toHaveBeenCalled());
    expect(order).toEqual(["account", "device"]);
  });

  it("in the native shell, revokes the device without calling the toodo.dev account logout", async () => {
    relay.host = "abcdefghijklmnopqrstuvwxya";
    relay.kind = "capacitor";
    renderMenu();

    fireEvent.click(await screen.findByRole("button", { name: "Account: dubu" }));
    fireEvent.click(within(await screen.findByRole("menu")).getByRole("menuitem", { name: "Log out" }));
    fireEvent.click(within(screen.getByRole("alertdialog")).getByRole("button", { name: "Log out" }));

    await waitFor(() => expect(forgetToken).toHaveBeenCalled());
    expect(revokeCalls()).toHaveLength(1);
    expect(accountLogout).not.toHaveBeenCalled();
  });

  it("leaves deleting the toodo.dev account to Settings, even in the app built for the relay", async () => {
    relay.host = "abcdefghijklmnopqrstuvwxya";
    renderMenu();
    fireEvent.click(await screen.findByRole("button", { name: "Account: dubu" }));
    const menu = await screen.findByRole("menu");
    expect(within(menu).getAllByRole("menuitem").map((item) => item.textContent)).toEqual(["App language", "Settings", "Usage", "Log out"]);
    expect(within(menu).queryByRole("menuitem", { name: "Delete toodo.dev account" })).toBeNull();
  });

  it("in the desktop shell, revokes the device without calling the toodo.dev account logout", async () => {
    relay.host = "abcdefghijklmnopqrstuvwxya";
    relay.kind = "tauri";
    renderMenu();

    fireEvent.click(await screen.findByRole("button", { name: "Account: dubu" }));
    fireEvent.click(within(await screen.findByRole("menu")).getByRole("menuitem", { name: "Log out" }));
    fireEvent.click(within(screen.getByRole("alertdialog")).getByRole("button", { name: "Log out" }));

    await waitFor(() => expect(forgetToken).toHaveBeenCalled());
    expect(revokeCalls()).toHaveLength(1);
    expect(accountLogout).not.toHaveBeenCalled();
  });

  it("still revokes the device and forgets the token when toodo.dev cannot end the account session", async () => {
    relay.host = "abcdefghijklmnopqrstuvwxya";
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    accountLogout.mockRejectedValue(new TypeError("Failed to fetch"));
    renderMenu();

    fireEvent.click(await screen.findByRole("button", { name: "Account: dubu" }));
    fireEvent.click(within(await screen.findByRole("menu")).getByRole("menuitem", { name: "Log out" }));
    fireEvent.click(within(screen.getByRole("alertdialog")).getByRole("button", { name: "Log out" }));

    await waitFor(() => expect(forgetToken).toHaveBeenCalled());
    expect(revokeCalls()).toHaveLength(1);
    expect(warn).toHaveBeenCalledWith("toodo: ending the toodo.dev account session failed", expect.any(TypeError));
    warn.mockRestore();
  });

  it("forgets the token even when revoking the device fails", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    serveDevices(async () => Promise.reject(new Error("offline")));
    renderMenu();

    fireEvent.click(await screen.findByRole("button", { name: "Account: dubu" }));
    fireEvent.click(within(await screen.findByRole("menu")).getByRole("menuitem", { name: "Log out" }));
    fireEvent.click(within(screen.getByRole("alertdialog")).getByRole("button", { name: "Log out" }));

    await waitFor(() => expect(forgetToken).toHaveBeenCalled());
    expect(warn).toHaveBeenCalledWith("toodo: revoking this browser's device failed", expect.any(Error));
    warn.mockRestore();
  });

  it("forgets the token even when listing the devices fails", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    renderMenu();
    fireEvent.click(await screen.findByRole("button", { name: "Account: dubu" }));
    vi.mocked(apiRequest).mockRejectedValue(new Error("offline"));
    fireEvent.click(within(await screen.findByRole("menu")).getByRole("menuitem", { name: "Log out" }));
    fireEvent.click(within(screen.getByRole("alertdialog")).getByRole("button", { name: "Log out" }));

    await waitFor(() => expect(forgetToken).toHaveBeenCalled());
    expect(revokeCalls()).toHaveLength(0);
    warn.mockRestore();
  });
});
