import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { RelayHostForm } from "@/components/relay-host-form";

const openUrl = vi.hoisted(() => vi.fn(() => Promise.resolve()));
vi.mock("@/web/opener", () => ({ openUrl }));

/** The runtime `@/platform` reports: the web, unless a test puts the app in a native shell, whose links open here. */
const shell = vi.hoisted(() => ({ kind: "web" as "web" | "tauri" | "capacitor", openUrl: vi.fn(async (_url: string) => {}) }));

vi.mock("@/platform", async (original) => {
  const actual = await original<typeof import("@/platform")>();
  return {
    ...actual,
    platform: new Proxy(actual.platform, {
      get: (target, key) => {
        const native = { kind: shell.kind, openUrl: shell.openUrl } as Record<PropertyKey, unknown>;
        return shell.kind !== "web" && key in native ? native[key] : Reflect.get(target, key);
      },
    }),
  };
});

describe("RelayHostForm", () => {
  afterEach(() => {
    cleanup();
    vi.unstubAllGlobals();
    localStorage.clear();
    shell.kind = "web";
    shell.openUrl.mockReset();
  });

  it("opens the toodo.dev account deletion page before any host is set", () => {
    render(<RelayHostForm />);

    fireEvent.click(screen.getByRole("button", { name: "Manage or delete your toodo.dev account" }));

    expect(openUrl).toHaveBeenCalledWith("https://toodo.dev/account/#delete");
  });

  it("turns the demo on and reloads into it", () => {
    const reload = vi.fn();
    vi.stubGlobal("location", { ...location, reload });
    render(<RelayHostForm />);

    fireEvent.click(screen.getByRole("button", { name: "Try the demo" }));

    expect(localStorage.getItem("toodo-demo")).not.toBeNull();
    expect(reload).toHaveBeenCalledOnce();
  });

  it("offers the toodo.dev sign-in of the account's primary machine in the desktop shell, beside the relay link", async () => {
    shell.kind = "tauri";
    render(<RelayHostForm />);

    fireEvent.click(screen.getByRole("button", { name: "Sign in with your toodo.dev account" }));

    expect(await screen.findByText(/Finish signing in to your toodo.dev account in your browser/)).toBeInTheDocument();
    expect(shell.openUrl).toHaveBeenCalledOnce();
    expect(shell.openUrl).toHaveBeenCalledWith("https://toodo.dev/api/v1/account/open?native=1");
    expect(screen.getByLabelText("Relay link or host ID")).toBeInTheDocument();
  });

  it("offers the toodo.dev sign-in through the system browser in the mobile shell too", async () => {
    shell.kind = "capacitor";
    render(<RelayHostForm />);

    fireEvent.click(screen.getByRole("button", { name: "Sign in with your toodo.dev account" }));

    expect(await screen.findByText(/Finish signing in to your toodo.dev account in your browser/)).toBeInTheDocument();
    expect(shell.openUrl).toHaveBeenCalledWith("https://toodo.dev/api/v1/account/open?native=1");
  });

  it("asks only for the relay link on the web", () => {
    render(<RelayHostForm />);

    expect(screen.getByLabelText("Relay link or host ID")).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Sign in with your toodo.dev account" })).toBeNull();
  });
});
