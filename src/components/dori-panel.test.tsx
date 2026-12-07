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
 * Answers the Dori section's requests: the host's supervisor in `state`, `snapshots` on the status
 * stream, no secrets and no machines.
 */
function serve(state: string, snapshots: SupervisorStatusSnapshot[]) {
  vi.stubGlobal("fetch", async (path: string, init?: RequestInit) => {
    // Through the relay `/api/host` is behind the core's gate, which refuses a request without the sign-in.
    if (path === "/api/host") {
      if (new Headers(init?.headers).get("authorization") !== "Bearer secret") return new Response("Toodo API: no token", { status: 401 });
      return Response.json({ supervisor: { state, starts: 1, lastHeartbeatAt: null, nextStartAt: null } });
    }
    if (path === "/api/supervisor/status") return stream(snapshots);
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
  render(
    <QueryClientProvider client={queryClient}>
      <DoriPanel active onOpenChat={() => {}} />
    </QueryClientProvider>,
  );
}

afterEach(() => {
  vi.unstubAllGlobals();
  localStorage.clear();
});

describe("DoriPanel", () => {
  it("sums up a working Dori: its lanes and its usage of its AI accounts", async () => {
    serve("running", [snapshot(Date.now())]);
    renderPanel();

    expect(await screen.findByText("Working normally")).toBeInTheDocument();
    expect(screen.getByText("1 task in progress")).toBeInTheDocument();
    expect(screen.getByText("How much of its AI accounts' limits Dori has used, as it last read them.")).toBeInTheDocument();
    expect(screen.getByText(/7d 40%/)).toBeInTheDocument();
    // The summary is the first block; the full status under Details lists the lane too.
    const status = screen.getAllByRole("heading", { level: 4 })[0].parentElement!;
    expect(within(status).getByRole("listitem", { name: "Lane ap-1-1" })).toHaveTextContent("porting the panel");
  });

  it("holds everything about Dori in one section, its details and secret keys folded away", async () => {
    serve("running", [snapshot(Date.now())]);
    renderPanel();

    const section = screen.getByRole("region", { name: "Dori" });
    const headings = within(section).getAllByRole("heading", { level: 4 }).map((heading) => heading.textContent);
    expect(headings.slice(0, 3)).toEqual(["Status", "Dori's routines", "Work computers"]);
    expect(within(section).getByRole("region", { name: "Work computers" })).toBeInTheDocument();

    const summary = within(section).getByText("Details");
    expect(summary.tagName).toBe("SUMMARY");
    const details = summary.closest("details")!;
    expect(details).not.toHaveAttribute("open");
    expect(within(details).getByRole("region", { name: "Work secret keys" })).toBeInTheDocument();
    expect(await within(details).findByRole("heading", { name: "Dori status in full" })).toBeInTheDocument();
    expect(within(details).getByRole("heading", { name: "Dori config file" })).toBeInTheDocument();
    expect(screen.queryByText(/account menu|under Advanced/)).toBeNull();
  });

  it("says plainly that Dori is off instead of checking on it", async () => {
    serve("off", []);
    renderPanel();

    expect(await screen.findByText("Dori is turned off on this server")).toBeInTheDocument();
    expect(screen.queryByText("Checking on Dori...")).not.toBeInTheDocument();
    expect(await screen.findByText("Dori's routines show once Dori is running.")).toBeInTheDocument();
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

    expect(await screen.findByText("Dori isn't responding")).toBeInTheDocument();
    await vi.waitFor(() => expect(hostChecks).toHaveBeenCalled());
    const before = hostChecks.mock.calls.length;
    fireEvent.click(screen.getByRole("button", { name: "Try again" }));
    await vi.waitFor(() => expect(hostChecks.mock.calls.length).toBeGreaterThan(before));
  });
});
