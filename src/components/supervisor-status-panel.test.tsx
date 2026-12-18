import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { fireEvent, render, screen, within } from "@testing-library/react";
import type { ReactElement } from "react";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { LaneView } from "@/components/lane-view";
import { Quota, SupervisorStatusPanel } from "@/components/supervisor-status-panel";
import { LANE_TERMINAL_TICKET_HEADER, type LaneTerminalAction, type LaneTerminalEvent } from "@/lib/api";
import type { SupervisorStatusSnapshot } from "@/lib/supervisor-status";
import { setDisplayTimeZone } from "@/lib/timeline";
import { FakeTerminal } from "@/test/fake-xterm";
import { useSupervisorStatus } from "@/web/supervisor-status";

vi.mock("@xterm/xterm", async () => ({ Terminal: (await import("@/test/fake-xterm")).FakeTerminal }));
vi.mock("@xterm/addon-fit", async () => ({ FitAddon: (await import("@/test/fake-xterm")).FakeFitAddon }));
vi.mock("@xterm/addon-webgl", async () => ({ WebglAddon: (await import("@/test/fake-xterm")).FakeWebglAddon }));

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
  renderLane(<SupervisorStatusPanel active={active} />);
}

/** Renders lane views with the query client their language settings read from. */
function renderLane(ui: ReactElement) {
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(<QueryClientProvider client={queryClient}>{ui}</QueryClientProvider>);
}

afterEach(() => {
  vi.unstubAllGlobals();
  vi.useRealTimers();
  setDisplayTimeZone(null);
  localStorage.clear();
});

describe("SupervisorStatusPanel", () => {
  it("follows the status stream while shown and shows the lanes with their screens and /status, leaving the quota to the Dori section's summary", async () => {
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
    expect(screen.getByText("Waiting for Dori's first report...")).toBeInTheDocument();
  });

  it("says the supervisor stopped reporting when its snapshot is old", async () => {
    localStorage.setItem(TOKEN_KEY, "secret");
    vi.stubGlobal("fetch", async (path: string) => (path === "/api/host" ? host("running") : streamOf(snapshot(Date.now() - 5 * 60_000))));
    renderPanel(true);
    expect(await screen.findByText(/^Dori has not reported for 5 min\./)).toBeInTheDocument();
  });

  it("says Dori is off instead of waiting when the host runs without the supervisor", async () => {
    localStorage.setItem(TOKEN_KEY, "secret");
    // Without a supervisor the stream opens and never sends a snapshot.
    const silent = () => new Response(new ReadableStream<Uint8Array>(), { status: 200, headers: { "content-type": "text/event-stream" } });
    vi.stubGlobal("fetch", async (path: string) => (path === "/api/host" ? host("off") : silent()));
    renderPanel(true);
    expect(await screen.findByRole("alert")).toHaveTextContent(/^Dori is off on this server\.Advanced input.*TOODO_SUPERVISOR=off/);
    expect(screen.queryByText("Waiting for Dori's first report...")).not.toBeInTheDocument();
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
    expect(within(screen.getByRole("region", { name: "account-2" })).getByText("Its sign-in expired, so no usage was read. Sign in to this account again.")).toBeInTheDocument();
    expect(screen.queryByText("QUOTA | raw")).toBeNull();
  });
});

const MANUAL = "wm-7-0a1b2c3d4e";
const LEASE = { id: "lease-1", ticket: "ticket-1", expiresAt: 1_800_000_000_000 };
const WATCH = { id: "watch-1", ticket: "watch-ticket-1", expiresAt: 1_800_000_000_000 };

const laneSnapshot = (): SupervisorStatusSnapshot => ({
  at: Date.now(),
  status: [],
  quota: null,
  lanes: [
    { key: MANUAL, status: "working", task: 7, machine: "local", model: null, ageMin: 1, progress: null, webManual: true, screen: { text: "omo idle" } },
    { key: "ap-8-1", status: "working", task: 8, machine: "local", model: null, ageMin: 9, progress: null, screen: { text: "$ npm test" } },
  ],
});

type TerminalRequest = { path: string; method: string; ticket: string | null; body: unknown };

/**
 * Signs in and serves the status stream with `laneSnapshot` and the lane terminal routes: a watch answers with
 * `watches` in turn, then as a server that cannot be watched does; taking control answers with `controls` in turn; a
 * stream stays open for the test to `send` events on until it is aborted, and an action is accepted. Returns every
 * terminal request made, and the live view's (`watch`) and control's (`control`) apart.
 */
function serveTerminal({ watches = [], controls = [] }: { watches?: Response[]; controls?: Response[] } = {}) {
  localStorage.setItem(TOKEN_KEY, "secret");
  const requests: TerminalRequest[] = [];
  let stream: ReadableStreamDefaultController<Uint8Array> | undefined;
  vi.stubGlobal(
    "fetch",
    vi.fn(async (path: string, init: RequestInit = {}) => {
      if (path.startsWith("/api/supervisor/status")) return streamOf(laneSnapshot());
      if (path === "/api/dori/config") {
        return Response.json({ path: "/home/a/.dori/config.json", present: true, error: null, entries: [] });
      }
      const method = init.method ?? "GET";
      if (/^\/api\/supervisor\/lanes\/[^/]+\/conversation(\?|$)/.test(path)) {
        return Response.json({ ok: true, conversation: { entries: [], more: false, state: null } });
      }
      const ticket = new Headers(init.headers).get(LANE_TERMINAL_TICKET_HEADER);
      requests.push({ path, method, ticket, body: init.body === undefined ? undefined : JSON.parse(String(init.body)) });
      if (path.endsWith("/actions")) return new Response(null, { status: 204 });
      if (path.endsWith("/watch")) return watches.shift() ?? new Response("Toodo API: not found.\n", { status: 404 });
      if (method === "POST") return controls.shift() ?? new Response("no lease left", { status: 409 });
      const body = new ReadableStream<Uint8Array>({
        start(controller) {
          stream = controller;
          init.signal?.addEventListener("abort", () => controller.error(new DOMException("aborted", "AbortError")));
        },
      });
      return new Response(body, { status: 200, headers: { "content-type": "text/event-stream" } });
    }),
  );
  const watching = (request: TerminalRequest) =>
    request.path.endsWith("/watch") || request.ticket === WATCH.ticket || request.path.includes(`/${WATCH.id}/`);
  return {
    requests,
    watch: () => requests.filter(watching),
    control: () => requests.filter((request) => !watching(request)),
    actions: (lease: string) =>
      requests.filter((request) => request.path.endsWith(`/${lease}/actions`)).map((request) => request.body as LaneTerminalAction),
    streaming: () => stream !== undefined,
    send: (event: LaneTerminalEvent) => stream?.enqueue(new TextEncoder().encode(`event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`)),
  };
}

/** A lane followed live (`useSupervisorStatus`), shown alone as the Agents page's open lane is. */
function LiveLane({ laneKey }: { laneKey: string }) {
  const { snapshot, error } = useSupervisorStatus(true);
  return (
    <li data-lane-panel="lone" className="flex min-h-0 flex-1 flex-col p-4">
      <LaneView laneKey={laneKey} snapshot={snapshot} error={error} />
    </li>
  );
}

describe("LaneView control of a web-manual lane", () => {
  // xterm.js loads with the first lane terminal shown; load it once here, outside any test's wait.
  beforeAll(() => Promise.all([import("@/components/lane-watch"), import("@/components/manual-terminal")]));

  it("offers no control of a lane without the web-manual mark", async () => {
    serveTerminal();
    renderLane(
      <ul>
        <LiveLane laneKey="ap-8-1" />
      </ul>,
    );
    expect(await screen.findByLabelText("Recent screen of ap-8-1")).toHaveTextContent("$ npm test");
    expect(screen.queryByRole("button", { name: "Type here" })).toBeNull();
    expect(screen.queryByRole("button", { name: "End lane" })).toBeNull();
  });

  it("takes control in place of the live view only on a click, streams the terminal, sends input in order, and releases it when the view closes", async () => {
    const lane = serveTerminal({ watches: [Response.json(WATCH)], controls: [Response.json(LEASE)] });
    const { unmount } = renderLane(
      <ul>
        <LiveLane laneKey={MANUAL} />
      </ul>,
    );
    fireEvent.click(await screen.findByRole("radio", { name: "Terminal (debug)" }));
    const take = await screen.findByRole("button", { name: "Type here" });
    expect(screen.getByLabelText(`Recent screen of ${MANUAL}`)).toHaveTextContent("omo idle");
    await vi.waitFor(() => expect(lane.streaming()).toBe(true));
    lane.send({ type: "ready" });
    expect(await screen.findByText("Live")).toBeInTheDocument();
    expect(lane.control()).toEqual([]);

    fireEvent.click(take);
    // Control takes the live view's place, closing its watch. The writer is reserved at the terminal's size; its
    // ticket opens the stream from a header, never the address.
    await vi.waitFor(() =>
      expect(lane.control()).toEqual([
        { path: `/api/lanes/${MANUAL}/terminal`, method: "POST", ticket: null, body: { cols: 80, rows: 24 } },
        { path: `/api/lanes/${MANUAL}/terminal`, method: "GET", ticket: "ticket-1", body: undefined },
      ]),
    );
    expect(lane.actions(WATCH.id)).toEqual([{ type: "close" }]);
    const terminal = FakeTerminal.last!;
    expect(terminal.options.disableStdin).toBe(true);

    lane.send({ type: "ready" });
    lane.send({ type: "data", offset: 0, bytesB64: btoa("omo> ") });
    expect(await screen.findByText("Typing here")).toBeInTheDocument();
    expect(screen.getByRole("group", { name: `Terminal of ${MANUAL}` })).toBeInTheDocument();
    expect(terminal.options.disableStdin).toBe(false);
    await vi.waitFor(() => expect(terminal.written).toEqual(["omo> "]));
    await vi.waitFor(() => expect(lane.actions(LEASE.id)).toEqual([{ type: "credit", through: 5 }]));

    terminal.type("hi");
    terminal.type("\r");
    terminal.resize(100, 30);
    await vi.waitFor(() =>
      expect(lane.actions(LEASE.id).slice(1)).toEqual([
        { type: "input", seq: 1, bytesB64: btoa("hi") },
        { type: "input", seq: 2, bytesB64: btoa("\r") },
        { type: "resize", seq: 3, cols: 100, rows: 30 },
      ]),
    );

    unmount();
    expect(lane.actions(LEASE.id).at(-1)).toEqual({ type: "close" });
    expect(terminal.disposed).toBe(true);
  });

  it("shows the lane's screen again, watching anew, when the server ends control, and asks again only on a click", async () => {
    const lane = serveTerminal({
      controls: [Response.json(LEASE), new Response("Toodo API: someone controls this lane's terminal already.\n", { status: 409 })],
    });
    renderLane(
      <ul>
        <LiveLane laneKey={MANUAL} />
      </ul>,
    );
    fireEvent.click(await screen.findByRole("radio", { name: "Terminal (debug)" }));
    const take = await screen.findByRole("button", { name: "Type here" });
    await vi.waitFor(() => expect(lane.watch()).toHaveLength(1));
    fireEvent.click(take);
    await vi.waitFor(() => expect(lane.streaming()).toBe(true));
    const terminal = FakeTerminal.last!;
    lane.send({ type: "ready" });
    await screen.findByText("Typing here");

    lane.send({ type: "closed", reason: "lost" });
    const again = await screen.findByRole("button", { name: "Type here" });
    expect(screen.getByLabelText(`Recent screen of ${MANUAL}`)).toHaveTextContent("omo idle");
    expect(terminal.disposed).toBe(true);
    // The server ended the lease, so nothing is closed and control is not asked for until the next click; the live
    // view is, as whenever the lane's screen shows.
    expect(lane.control().map((request) => request.method)).toEqual(["POST", "GET"]);
    await vi.waitFor(() => expect(lane.watch()).toHaveLength(2));

    fireEvent.click(again);
    const view = screen.getByRole("region", { name: `Lane ${MANUAL}` });
    expect(await within(view).findByRole("alert")).toHaveTextContent("someone controls this lane's terminal already");
    expect(lane.control().map((request) => request.method)).toEqual(["POST", "GET", "POST"]);
  });
});

describe("LaneView live view of a working lane", () => {
  // xterm.js loads with the first lane terminal shown; load it once here, outside any test's wait.
  beforeAll(() => import("@/components/lane-watch"));

  it("watches the lane's terminal at the lane's size, typing nothing, and closes the watch when the view closes", async () => {
    const lane = serveTerminal({ watches: [Response.json(WATCH)] });
    const { unmount } = renderLane(
      <ul>
        <LiveLane laneKey="ap-8-1" />
      </ul>,
    );
    fireEvent.click(await screen.findByRole("radio", { name: "Terminal (debug)" }));
    // The recent screen shows while the watch connects.
    expect(await screen.findByLabelText("Recent screen of ap-8-1")).toHaveTextContent("$ npm test");
    await vi.waitFor(() => expect(lane.streaming()).toBe(true));
    // The watch is opened for the room's size, which the lane's terminal never takes; its ticket opens the stream from
    // a header, as a writer's does.
    expect(lane.requests).toEqual([
      { path: "/api/lanes/ap-8-1/terminal/watch", method: "POST", ticket: null, body: { cols: 80, rows: 24 } },
      { path: "/api/lanes/ap-8-1/terminal", method: "GET", ticket: WATCH.ticket, body: undefined },
    ]);
    const terminal = FakeTerminal.last!;
    expect(terminal.options).toMatchObject({ cursorBlink: false, disableStdin: true });

    lane.send({ type: "ready" });
    lane.send({ type: "size", cols: 120, rows: 40 });
    lane.send({ type: "data", offset: 0, bytesB64: btoa("$ npm test") });
    expect(await screen.findByText("Live")).toBeInTheDocument();
    expect(screen.getByRole("group", { name: "Live screen of ap-8-1" })).toBeInTheDocument();
    expect(screen.queryByLabelText("Recent screen of ap-8-1")).toBeNull();
    expect(screen.queryByText(/^Updated/)).toBeNull();
    await vi.waitFor(() => expect(lane.actions(WATCH.id)).toEqual([{ type: "credit", through: 10 }]));
    expect(terminal.written).toEqual(["$ npm test"]);
    expect([terminal.cols, terminal.rows]).toEqual([120, 40]);
    expect(terminal.options.disableStdin).toBe(true);

    unmount();
    expect(lane.actions(WATCH.id)).toEqual([{ type: "credit", through: 10 }, { type: "close" }]);
    expect(terminal.disposed).toBe(true);
  });

  it("shows the recent screen again once the watch ends, and asks again only when the view opens anew", async () => {
    const lane = serveTerminal({ watches: [Response.json(WATCH)] });
    const first = renderLane(
      <ul>
        <LiveLane laneKey="ap-8-1" />
      </ul>,
    );
    fireEvent.click(await screen.findByRole("radio", { name: "Terminal (debug)" }));
    await vi.waitFor(() => expect(lane.streaming()).toBe(true));
    const terminal = FakeTerminal.last!;
    lane.send({ type: "ready" });
    expect(await screen.findByText("Live")).toBeInTheDocument();

    lane.send({ type: "closed", reason: "lane" });
    expect(await screen.findByLabelText("Recent screen of ap-8-1")).toHaveTextContent("$ npm test");
    expect(screen.getByText(/^Screen as of .* ago$/)).toBeInTheDocument();
    expect(screen.queryByText("Live")).toBeNull();
    expect(terminal.disposed).toBe(true);
    // The server ended the watch, so nothing is closed, and nothing is asked for while the view stays open.
    expect(lane.requests.map((request) => request.method)).toEqual(["POST", "GET"]);

    first.unmount();
    renderLane(
      <ul>
        <LiveLane laneKey="ap-8-1" />
      </ul>,
    );
    fireEvent.click(await screen.findByRole("radio", { name: "Terminal (debug)" }));
    // Opened anew, the view asks again; refused this time, it keeps showing the recent screen.
    await vi.waitFor(() => expect(lane.requests.map((request) => request.method)).toEqual(["POST", "GET", "POST"]));
    await vi.waitFor(() => expect(screen.queryByRole("group", { name: "Live screen of ap-8-1" })).toBeNull());
    expect(screen.getByLabelText("Recent screen of ap-8-1")).toHaveTextContent("$ npm test");
    expect(screen.queryByText("Live")).toBeNull();
  });
});
