import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { DoriPanel } from "@/components/dori-panel";
import type { DoriConfigView } from "@/lib/dori-config";
import type { SupervisorStatusSnapshot } from "@/lib/supervisor-status";

const TOKEN_KEY = "toodo-server-token";

const config: DoriConfigView = { path: "/home/a/.dori/config.json", present: true, error: null, entries: [] };

const snapshot = (at: number): SupervisorStatusSnapshot => ({
  at,
  status: ["Dori status page 1"],
  quota: { text: "Claude default: 5h 12% · 7d 40%", fetchedAt: at },
  lanes: [{ key: "ap-1-1", task: 1734, machine: "local", model: null, ageMin: 27, progress: "porting the panel", screen: null }],
});

function stream(snapshots: SupervisorStatusSnapshot[]): Response {
  return new Response(
    new ReadableStream<Uint8Array>({
      start(controller) {
        for (const s of snapshots) controller.enqueue(new TextEncoder().encode(`event: status\ndata: ${JSON.stringify(s)}\n\n`));
      },
    }),
    { status: 200, headers: { "content-type": "text/event-stream" } },
  );
}

/**
 * Answers the Agent section's requests: the host's supervisor in `state`, `snapshots` on the status
 * stream, no secrets and no machines.
 */
function serve(state: string, snapshots: SupervisorStatusSnapshot[]) {
  vi.stubGlobal("fetch", async (path: string, init?: RequestInit) => {
    // Through the relay `/api/host` is behind the core's gate, which refuses a request without the sign-in.
    if (path === "/api/host") {
      if (new Headers(init?.headers).get("authorization") !== "Bearer secret") return new Response("Toodo API: no token", { status: 401 });
      return Response.json({ supervisor: { state, starts: 1, lastHeartbeatAt: null, nextStartAt: null } });
    }
    if (path === "/api/supervisor/status?watch=0") return stream(snapshots);
    if (path === "/api/dori/config") return Response.json(config);
    if (path === "/api/dori/secrets") return Response.json({ dir: "/home/a/.dori/secrets", error: null, entries: [], reauth: "none", reauthReason: null });
    if (path === "/api/machines/jobs") return new Response(new ReadableStream(), { headers: { "content-type": "text/event-stream" } });
    if (path === "/api/machines") return Response.json({ ok: true, machines: [], jobs: [] });
    return Response.json({ ok: true, jobs: [], timeZone: { name: "Asia/Seoul", label: "KST" } });
  });
}

function renderPanel() {
  localStorage.setItem(TOKEN_KEY, "secret");
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const onOpenAgents = vi.fn();
  render(
    <QueryClientProvider client={queryClient}>
      <DoriPanel active onOpenChat={() => {}} onOpenAgents={onOpenAgents} />
    </QueryClientProvider>,
  );
  return { onOpenAgents };
}

afterEach(() => {
  vi.unstubAllGlobals();
  localStorage.clear();
});

describe("DoriPanel", () => {
  it("says a working Dori works and how many tasks are in progress, with the way to the Agents page and no usage", async () => {
    serve("running", [snapshot(Date.now())]);
    const { onOpenAgents } = renderPanel();

    expect(await screen.findByText("Working normally")).toBeInTheDocument();
    expect(screen.getByText("1 task in progress")).toBeInTheDocument();
    expect(screen.queryByText(/7d 40%/)).toBeNull();
    expect(screen.queryByText("porting the panel")).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Open the Agents page" }));
    expect(onOpenAgents).toHaveBeenCalledOnce();
  });

  it("holds everything about Dori in one section, its details and secret keys folded away", async () => {
    serve("running", [snapshot(Date.now())]);
    renderPanel();

    const section = screen.getByRole("region", { name: "Agent" });
    const details = within(section).getByText("Details").closest("details")!;
    expect(details).not.toHaveAttribute("open");
    expect(await within(details).findByRole("heading", { name: "Agent config file" })).toBeInTheDocument();
    const headings = within(section).getAllByRole("heading", { level: 4 }).map((heading) => heading.textContent);
    expect(headings).toEqual(["Status", "Work computers", "Routines", "Work secret keys", "Add a secret key", "Agent config file", "Runner settings"]);
  });

  it("says plainly that Dori is off instead of checking on it, and how to turn it on", async () => {
    serve("off", []);
    renderPanel();

    expect(await screen.findByText("The agent is turned off on this server")).toBeInTheDocument();
    expect(screen.queryByText("Checking on the agent...")).not.toBeInTheDocument();
    expect(await screen.findByText("Routines show once the agent is running.")).toBeInTheDocument();
    expect(screen.getByText("Turn on the agent").closest("details")).toHaveTextContent("TOODO_SUPERVISOR=off");
  });

  it("only says how to turn Dori on, folded into one line, on a server without Dori", async () => {
    serve("running", []);
    const answer = globalThis.fetch;
    vi.stubGlobal("fetch", (path: string, init?: RequestInit) =>
      path === "/api/dori/config" ? Promise.resolve(new Response("Not Found", { status: 404 })) : answer(path, init));
    renderPanel();

    expect(await screen.findByText("The agent is not running on this server")).toBeInTheDocument();
    const details = screen.getByText("Turn on the agent").closest("details")!;
    expect(details).not.toHaveAttribute("open");
    expect(within(details).getByText("toodo init")).toBeInTheDocument();
    // Each computer needs git, and this server's gh; the App installed under Account & devices only sends updates.
    const prerequisites = within(details).getByText("dori doctor").closest("p");
    expect(prerequisites).toHaveTextContent(/\bgit\b/);
    expect(prerequisites).toHaveTextContent("Settings > Account & devices");
    expect(prerequisites).toHaveTextContent(/\bgh\b/);
    expect(screen.getAllByRole("heading", { level: 4 }).map((heading) => heading.textContent)).toEqual(["Status"]);
  });

  it("says Dori is not responding and checks on it again when asked", async () => {
    serve("failed", []);
    const answer = globalThis.fetch;
    const hostChecks = vi.fn();
    vi.stubGlobal("fetch", (path: string, init?: RequestInit) => {
      if (path === "/api/host") hostChecks();
      return answer(path, init);
    });
    renderPanel();

    expect(await screen.findByText("The agent isn't responding")).toBeInTheDocument();
    await vi.waitFor(() => expect(hostChecks).toHaveBeenCalled());
    const before = hostChecks.mock.calls.length;
    fireEvent.click(screen.getByRole("button", { name: "Try again" }));
    await vi.waitFor(() => expect(hostChecks.mock.calls.length).toBeGreaterThan(before));
  });
});
