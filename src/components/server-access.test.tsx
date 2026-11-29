import { fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ServerAccess } from "@/components/server-access";
import { guessDeviceLabel } from "@/web/devices";
import { getToken } from "@/web/session";

const deviceToken = "d".repeat(64);

function reply(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
}

/** A server whose shared token is "shared" and that knows one device token. */
function fakeServer() {
  return vi.fn(async (path: string, init: RequestInit = {}) => {
    if (path === "/api/pairing/redeem") {
      const { code, label } = JSON.parse(String(init.body)) as { code: string; label: string };
      if (code !== "7K2M-9QXD-4TRB") return new Response("Toodo API: the pairing code is wrong, already used, or expired", { status: 401 });
      return reply(201, { device: { id: 3, label, createdAt: 3, lastSeenAt: 3, revokedAt: null, expiresAt: null, scope: "full", current: true }, token: deviceToken });
    }
    const token = new Headers(init.headers).get("Authorization")?.replace("Bearer ", "");
    if (token !== "shared" && token !== deviceToken) return reply(401, "missing or wrong Toodo access token");
    if (path === "/api/devices" && (init.method ?? "GET") === "GET") {
      return reply(200, [{ id: 1, label: "Phone", createdAt: 1, lastSeenAt: 1, revokedAt: null, expiresAt: null, scope: "full", current: token === deviceToken }]);
    }
    if (path === "/api/devices" && init.method === "POST") {
      const { label } = JSON.parse(String(init.body)) as { label: string };
      return reply(201, { device: { id: 2, label, createdAt: 2, lastSeenAt: 2, revokedAt: null, expiresAt: null, scope: "full", current: false }, token: deviceToken });
    }
    return reply(404, "not found");
  });
}

async function signIn(token: string, label?: string) {
  render(
    <ServerAccess>
      <p>App</p>
    </ServerAccess>,
  );
  fireEvent.change(await screen.findByLabelText("Access token"), { target: { value: token } });
  if (label !== undefined) fireEvent.change(screen.getByLabelText("Device name"), { target: { value: label } });
  fireEvent.click(screen.getByRole("button", { name: "Continue" }));
}

describe("ServerAccess", () => {
  let server: ReturnType<typeof fakeServer>;

  beforeEach(() => {
    localStorage.clear();
    server = fakeServer();
    vi.stubGlobal("fetch", server);
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    window.history.replaceState(null, "", "/");
  });

  it("signs in with the pairing code of the link it was opened with, then drops it from the address", async () => {
    window.history.replaceState(null, "", "/#pair=7K2M-9QXD-4TRB");
    render(
      <ServerAccess>
        <p>App</p>
      </ServerAccess>,
    );
    expect(await screen.findByLabelText("Pairing code")).toHaveValue("7K2M-9QXD-4TRB");
    fireEvent.change(screen.getByLabelText("Device name"), { target: { value: "Phone" } });
    fireEvent.click(screen.getByRole("button", { name: "Sign in" }));

    expect(await screen.findByText("App")).toBeInTheDocument();
    expect(getToken()).toBe(deviceToken);
    expect(window.location.hash).toBe("");
    const redemption = server.mock.calls.find(([path]) => path === "/api/pairing/redeem");
    expect(JSON.parse(String(redemption?.[1]?.body))).toEqual({ code: "7K2M-9QXD-4TRB", label: "Phone" });
  });

  it("says a pairing code typed after choosing it is wrong, used, or expired", async () => {
    render(
      <ServerAccess>
        <p>App</p>
      </ServerAccess>,
    );
    fireEvent.click(await screen.findByRole("button", { name: "Use a pairing code" }));
    fireEvent.change(screen.getByLabelText("Pairing code"), { target: { value: "AAAA-BBBB-CCCC" } });
    fireEvent.click(screen.getByRole("button", { name: "Sign in" }));

    expect(await screen.findByRole("alert")).toHaveTextContent("wrong, already used, or expired");
    expect(getToken()).toBeNull();
  });

  it("registers this browser as a device with the shared token and keeps the device token", async () => {
    await signIn(" shared ", " Work laptop ");

    expect(await screen.findByText("App")).toBeInTheDocument();
    expect(getToken()).toBe(deviceToken);
    const registration = server.mock.calls.find(([, init]) => init?.method === "POST");
    expect(JSON.parse(String(registration?.[1]?.body))).toEqual({ label: "Work laptop", scope: "full", expiresInDays: 90 });
  });

  it("registers a read-only device whose token never expires when asked to", async () => {
    render(
      <ServerAccess>
        <p>App</p>
      </ServerAccess>,
    );
    fireEvent.click(await screen.findByRole("combobox", { name: "Access" }));
    fireEvent.click(await screen.findByRole("option", { name: "Read-only" }));
    fireEvent.click(screen.getByRole("combobox", { name: "Token expires after" }));
    fireEvent.click(await screen.findByRole("option", { name: "Never expires" }));
    fireEvent.change(screen.getByLabelText("Access token"), { target: { value: "shared" } });
    fireEvent.click(screen.getByRole("button", { name: "Continue" }));

    expect(await screen.findByText("App")).toBeInTheDocument();
    const registration = server.mock.calls.find(([, init]) => init?.method === "POST");
    expect(JSON.parse(String(registration?.[1]?.body))).toMatchObject({ scope: "read", expiresInDays: null });
  });

  it("keeps a device token as it is without registering again", async () => {
    await signIn(deviceToken);

    expect(await screen.findByText("App")).toBeInTheDocument();
    expect(getToken()).toBe(deviceToken);
    expect(server.mock.calls.some(([, init]) => init?.method === "POST")).toBe(false);
  });

  it("says when the server rejects the token and keeps nothing", async () => {
    await signIn("wrong");

    const alert = await screen.findByRole("alert");
    expect(alert).toHaveTextContent("The server did not accept this token.");
    const field = screen.getByLabelText("Access token");
    expect(field).toHaveAttribute("aria-invalid", "true");
    expect(field).toHaveAccessibleDescription(expect.stringContaining("The server did not accept this token."));
    expect(field).toHaveFocus();
    expect(getToken()).toBeNull();

    fireEvent.change(field, { target: { value: "shared" } });
    expect(field).not.toHaveAttribute("aria-invalid");
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it("shows the app without asking for a token when Cloudflare Access signs the browser in", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async (path: string) => (path === "/api/session" ? reply(200, { via: "access" }) : reply(404, "not found"))),
    );
    render(
      <ServerAccess>
        <p>App</p>
      </ServerAccess>,
    );

    expect(await screen.findByText("App")).toBeInTheDocument();
    expect(screen.queryByLabelText("Access token")).toBeNull();
    expect(getToken()).toBeNull();
  });
});

describe("guessDeviceLabel", () => {
  it("names the browser and the system", () => {
    const android =
      "Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/129.0 Mobile Safari/537.36";
    const iphone =
      "Mozilla/5.0 (iPhone; CPU iPhone OS 17_6 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.6 Mobile/15E148 Safari/604.1";
    const edge =
      "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/129.0 Safari/537.36 Edg/129.0";
    expect(guessDeviceLabel(android)).toBe("Chrome on Android");
    expect(guessDeviceLabel(iphone)).toBe("Safari on iOS");
    expect(guessDeviceLabel(edge)).toBe("Edge on Windows");
    expect(guessDeviceLabel("curl/8.5")).toBe("Browser");
  });
});
