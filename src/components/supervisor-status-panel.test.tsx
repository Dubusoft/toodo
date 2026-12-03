import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { LoneLane } from "@/components/lane-view";
import { Quota, SupervisorStatusPanel } from "@/components/supervisor-status-panel";
import { LANE_TERMINAL_TICKET_HEADER, type LaneTerminalAction, type LaneTerminalEvent } from "@/lib/api";
import type { SupervisorStatusSnapshot } from "@/lib/supervisor-status";
import { setDisplayTimeZone } from "@/lib/timeline";

// jsdom lays nothing out, so xterm.js can neither measure nor draw there: the lane terminal tests drive this stand-in,
// which keeps what was written to it and lets a test type into it and resize it.
const xterm = vi.hoisted(() => {
  class FakeTerminal {
    static last: FakeTerminal | undefined;
    cols = 80;
    rows = 24;
    readonly options: Record<string, unknown>;
    readonly written: string[] = [];
    disposed = false;
    #typed: (data: string) => void = () => {};
    #resized: (size: { cols: number; rows: number }) => void = () => {};
    constructor(options: Record<string, unknown>) {
      this.options = { ...options };
      FakeTerminal.last = this;
    }
    loadAddon() {}
    open() {}
    focus() {}
    onBinary() {}
    onData(listener: (data: string) => void) {
      this.#typed = listener;
    }
    onResize(listener: (size: { cols: number; rows: number }) => void) {
      this.#resized = listener;
    }
    write(bytes: Uint8Array, rendered: () => void) {
      this.written.push(new TextDecoder().decode(bytes));
      rendered();
    }
    resize(cols: number, rows: number) {
      this.cols = cols;
      this.rows = rows;
      this.#resized({ cols, rows });
    }
    dispose() {
      this.disposed = true;
    }
    type(data: string) {
      this.#typed(data);
    }
  }
  return { FakeTerminal };
});
vi.mock("@xterm/xterm", () => ({ Terminal: xterm.FakeTerminal }));
vi.mock("@xterm/addon-fit", () => ({ FitAddon: class { proposeDimensions() { return undefined; } } }));

const TOKEN_KEY = "toodo-server-token";

function streamOf(snapshot: SupervisorStatusSnapshot): Response {
  return new Response(
    new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new TextEncoder().encode(`event: status\ndata: ${JSON.stringify(snapshot)}\n\n`));
      },
    }),
    { status: 200, headers: { "content-type": "text/event-stream" } },
  );
}

const snapshot = (at: number): SupervisorStatusSnapshot => ({
  at,
  status: ["Dori status page 1", "Dori status page 2"],
  quota: { text: "Claude default: 5h 12% · 7d 40%", fetchedAt: at },
  lanes: [
    { key: "ap-1-1", task: 1734, machine: "local", model: "claude-opus", ageMin: 27, progress: "porting the panel", screen: { text: "$ bun test\n 12 pass" } },
    { key: "ap-2-1", task: null, machine: "mac-mini", model: null, ageMin: 3, progress: null, screen: { error: "RUNNER_UNAVAILABLE" } },
  ],
});

/** The host's answer to `GET /api/host` with the supervisor in `state`. */
const host = (state: string) => Response.json({ supervisor: { state, starts: 1, lastHeartbeatAt: null, nextStartAt: null } });

function renderPanel(active: boolean) {
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  render(
    <QueryClientProvider client={queryClient}>
      <SupervisorStatusPanel active={active} />
    </QueryClientProvider>,
  );
}

afterEach(() => {
  vi.unstubAllGlobals();
  vi.useRealTimers();
  setDisplayTimeZone(null);
  localStorage.clear();
});

describe("SupervisorStatusPanel", () => {
  it("follows the status stream while shown and shows the lanes with their screens and /status, leaving the quota to Usage", async () => {
    localStorage.setItem(TOKEN_KEY, "secret");
    const fetch = vi.fn(async (path: string, init?: RequestInit) => {
      if (path === "/api/host") return host("running");
      expect(path).toBe("/api/supervisor/status");
      expect(new Headers(init?.headers).get("authorization")).toBe("Bearer secret");
      return streamOf(snapshot(Date.now()));
    });
    vi.stubGlobal("fetch", fetch);
    renderPanel(true);

    const lane = await screen.findByRole("listitem", { name: "Lane ap-1-1" });
    expect(screen.queryByText("Claude default: 5h 12% · 7d 40%")).toBeNull();
    expect(within(lane).getByText("#1734")).toBeInTheDocument();
    expect(within(lane).getByText("porting the panel")).toBeInTheDocument();
    fireEvent.click(within(lane).getByText("Recent screen"));
    expect(within(lane).getByLabelText("Recent screen of ap-1-1")).toHaveTextContent("$ bun test 12 pass");
    expect(within(screen.getByRole("listitem", { name: "Lane ap-2-1" })).getByRole("alert")).toHaveTextContent(
      "The screen could not be read: RUNNER_UNAVAILABLE",
    );
    expect(screen.getByLabelText("Status page 2")).toHaveTextContent("Dori status page 2");
    expect(screen.getByRole("status")).toHaveTextContent(/^Updated \d+ s ago\.$/);
  });

  it("opens no stream while hidden", () => {
    const fetch = vi.fn();
    vi.stubGlobal("fetch", fetch);
    renderPanel(false);
    expect(fetch).not.toHaveBeenCalled();
    expect(screen.getByText("Waiting for the supervisor's first report...")).toBeInTheDocument();
  });

  it("says the supervisor stopped reporting when its snapshot is old", async () => {
    localStorage.setItem(TOKEN_KEY, "secret");
    vi.stubGlobal("fetch", async (path: string) => (path === "/api/host" ? host("running") : streamOf(snapshot(Date.now() - 5 * 60_000))));
    renderPanel(true);
    expect(await screen.findByText(/^The supervisor has not reported for 5 min\./)).toBeInTheDocument();
  });

  it("says Dori is off instead of waiting when the host runs without the supervisor", async () => {
    localStorage.setItem(TOKEN_KEY, "secret");
    // Without a supervisor the stream opens and never sends a snapshot.
    const silent = () => new Response(new ReadableStream<Uint8Array>(), { status: 200, headers: { "content-type": "text/event-stream" } });
    vi.stubGlobal("fetch", async (path: string) => (path === "/api/host" ? host("off") : silent()));
    renderPanel(true);
    expect(await screen.findByRole("alert")).toHaveTextContent(/^Dori is off on this server\..*TOODO_SUPERVISOR=off/);
    expect(screen.queryByText("Waiting for the supervisor's first report...")).not.toBeInTheDocument();
  });
});

describe("Quota", () => {
  it("draws each account's usage as a card with its windows, resets, and how old the read is", () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(Date.parse("2026-12-02T01:59:30Z"));
    setDisplayTimeZone("UTC");
    const at = Date.now();
    const accounts = [
      {
        provider: "Claude SDK", account: "default", unavailable: null, staleSince: at - 5 * 60_000, backoffUntil: null,
        windows: [{ window: "5h" as const, usedPct: 92, resetAt: at + 2 * 3600_000 + 30_000 }, { window: "7d" as const, usedPct: 40, resetAt: at + 3 * 86_400_000 + 30_000 }],
      },
      { provider: "Claude SDK", account: "account-2", windows: [], unavailable: "token-expired", staleSince: null, backoffUntil: null },
      {
        provider: "Claude SDK", account: "account-3", unavailable: null, staleSince: null, backoffUntil: null,
        windows: [{ window: "5h" as const, usedPct: 100, resetAt: at + 30_000 }],
      },
    ];
    render(<Quota quota={{ text: "QUOTA | raw", fetchedAt: at, accounts }} />);

    const card = screen.getByRole("region", { name: "default" });
    expect(within(card).getByText("92% used")).toHaveClass("text-destructive");
    expect(within(card).getByText("Resets in 2h (Dec 2, 04:00)")).toBeInTheDocument();
    expect(within(card).getByText("40% used")).not.toHaveClass("text-destructive");
    expect(within(card).getByText("Resets in 3d (Dec 5, 02:00)")).toBeInTheDocument();
    expect(within(screen.getByRole("region", { name: "account-3" })).getByText("Resets now (Dec 2, 02:00)")).toBeInTheDocument();
    expect(within(card).getByText("Last good read 5 min ago")).toBeInTheDocument();
    expect(within(screen.getByRole("region", { name: "account-2" })).getByText("No usage read (token-expired)")).toBeInTheDocument();
    expect(screen.queryByText("QUOTA | raw")).toBeNull();
  });
});

const MANUAL = "wm-7-0a1b2c3d4e";
const LEASE = { id: "lease-1", ticket: "ticket-1", expiresAt: 1_800_000_000_000 };

const laneSnapshot = (): SupervisorStatusSnapshot => ({
  at: Date.now(),
  status: [],
  quota: null,
  lanes: [
    { key: MANUAL, status: "working", task: 7, machine: "local", model: null, ageMin: 1, progress: null, webManual: true, screen: { text: "omo idle" } },
    { key: "ap-8-1", status: "working", task: 8, machine: "local", model: null, ageMin: 9, progress: null, screen: { text: "$ npm test" } },
  ],
});

/**
 * Signs in and serves the status stream with `laneSnapshot` and the lane terminal routes: an open answers with `opens`
 * in turn, a stream stays open for the test to `send` events on until it is aborted, and an action is accepted.
 * Returns every terminal request made.
 */
function serveTerminal(...opens: Response[]) {
  localStorage.setItem(TOKEN_KEY, "secret");
  const requests: { path: string; method: string; ticket: string | null; body: unknown }[] = [];
  let stream: ReadableStreamDefaultController<Uint8Array> | undefined;
  vi.stubGlobal(
    "fetch",
    vi.fn(async (path: string, init: RequestInit = {}) => {
      if (path.startsWith("/api/supervisor/status")) return streamOf(laneSnapshot());
      const method = init.method ?? "GET";
      const ticket = new Headers(init.headers).get(LANE_TERMINAL_TICKET_HEADER);
      requests.push({ path, method, ticket, body: init.body === undefined ? undefined : JSON.parse(String(init.body)) });
      if (path.endsWith("/actions")) return new Response(null, { status: 204 });
      if (method === "POST") return opens.shift() ?? new Response("no lease left", { status: 409 });
      const body = new ReadableStream<Uint8Array>({
        start(controller) {
          stream = controller;
          init.signal?.addEventListener("abort", () => controller.error(new DOMException("aborted", "AbortError")));
        },
      });
      return new Response(body, { status: 200, headers: { "content-type": "text/event-stream" } });
    }),
  );
  return {
    requests,
    actions: () => requests.filter((request) => request.path.endsWith("/actions")).map((request) => request.body as LaneTerminalAction),
    streaming: () => stream !== undefined,
    send: (event: LaneTerminalEvent) => stream?.enqueue(new TextEncoder().encode(`event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`)),
  };
}

describe("LaneView control of a web-manual lane", () => {
  // xterm.js loads with the first terminal taken control of; load it once here, outside any test's wait.
  beforeAll(() => import("@/components/manual-terminal"));

  it("offers no control of a lane without the web-manual mark", async () => {
    serveTerminal();
    render(
      <ul>
        <LoneLane laneKey="ap-8-1" />
      </ul>,
    );
    expect(await screen.findByLabelText("Recent screen of ap-8-1")).toHaveTextContent("$ npm test");
    expect(screen.queryByRole("button", { name: "Take control" })).toBeNull();
  });

  it("takes control only on a click, streams the terminal, sends input in order, and releases it when the view closes", async () => {
    const lane = serveTerminal(Response.json(LEASE));
    const { unmount } = render(
      <ul>
        <LoneLane laneKey={MANUAL} />
      </ul>,
    );
    const take = await screen.findByRole("button", { name: "Take control" });
    expect(screen.getByLabelText(`Recent screen of ${MANUAL}`)).toHaveTextContent("omo idle");
    expect(lane.requests).toEqual([]);

    fireEvent.click(take);
    await vi.waitFor(() => expect(lane.streaming()).toBe(true));
    // The writer is reserved at the terminal's size; its ticket opens the stream from a header, never the address.
    expect(lane.requests).toEqual([
      { path: `/api/lanes/${MANUAL}/terminal`, method: "POST", ticket: null, body: { cols: 80, rows: 24 } },
      { path: `/api/lanes/${MANUAL}/terminal`, method: "GET", ticket: "ticket-1", body: undefined },
    ]);
    const terminal = xterm.FakeTerminal.last!;
    expect(terminal.options.disableStdin).toBe(true);

    lane.send({ type: "ready" });
    lane.send({ type: "data", offset: 0, bytesB64: btoa("omo> ") });
    expect(await screen.findByText("In control")).toBeInTheDocument();
    expect(screen.getByRole("group", { name: `Terminal of ${MANUAL}` })).toBeInTheDocument();
    expect(terminal.options.disableStdin).toBe(false);
    await vi.waitFor(() => expect(terminal.written).toEqual(["omo> "]));
    await vi.waitFor(() => expect(lane.actions()).toEqual([{ type: "credit", through: 5 }]));

    terminal.type("hi");
    terminal.type("\r");
    terminal.resize(100, 30);
    await vi.waitFor(() =>
      expect(lane.actions().slice(1)).toEqual([
        { type: "input", seq: 1, bytesB64: btoa("hi\r") },
        { type: "resize", seq: 2, cols: 100, rows: 30 },
      ]),
    );

    unmount();
    expect(lane.actions().at(-1)).toEqual({ type: "close" });
    expect(terminal.disposed).toBe(true);
  });

  it("shows the recent screen again when the server ends control, and asks again only on a click", async () => {
    const lane = serveTerminal(
      Response.json(LEASE),
      new Response("Toodo API: someone controls this lane's terminal already.\n", { status: 409 }),
    );
    render(
      <ul>
        <LoneLane laneKey={MANUAL} />
      </ul>,
    );
    fireEvent.click(await screen.findByRole("button", { name: "Take control" }));
    await vi.waitFor(() => expect(lane.streaming()).toBe(true));
    lane.send({ type: "ready" });
    await screen.findByText("In control");

    lane.send({ type: "closed", reason: "lost" });
    const again = await screen.findByRole("button", { name: "Take control" });
    expect(screen.getByLabelText(`Recent screen of ${MANUAL}`)).toHaveTextContent("omo idle");
    expect(xterm.FakeTerminal.last!.disposed).toBe(true);
    // The server ended the lease, so nothing is closed, and nothing is asked for until the next click.
    expect(lane.requests.map((request) => request.method)).toEqual(["POST", "GET"]);

    fireEvent.click(again);
    const view = screen.getByRole("region", { name: `Lane ${MANUAL}` });
    expect(await within(view).findByRole("alert")).toHaveTextContent("someone controls this lane's terminal already");
    expect(lane.requests.map((request) => request.method)).toEqual(["POST", "GET", "POST"]);
  });
});
