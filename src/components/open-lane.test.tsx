import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from "vitest";
import { useDoriConnected } from "@/components/dori-config-panel";
import { OpenLaneButton, OpenLaneNote } from "@/components/open-lane";
import { MANUAL_START_REQUEST_ID, type Workspace, type WorkspaceLaneFailure, type WorkspaceLaneStartReply } from "@/lib/api";
import { type LaneScreenRequest, listenForLaneScreen, settleLaneScreenRequest } from "@/lib/lane-screen";
import { en } from "@/locales/en";
import { ApiFailure, apiRequest } from "@/web/session";

vi.mock("@/components/dori-config-panel", async (original) => ({
  ...(await original<typeof import("@/components/dori-config-panel")>()),
  useDoriConnected: vi.fn(),
}));
vi.mock("@/web/session", async (original) => ({ ...(await original<typeof import("@/web/session")>()), apiRequest: vi.fn() }));

const t = en.app.openLane;
const workspace = (id: number, name: string): Workspace => ({ id, name, description: null, repository: null, machine: null, archivedAt: null });

function show(...workspaces: Workspace[]) {
  render(
    <QueryClientProvider client={new QueryClient()}>
      <OpenLaneButton workspaces={workspaces} />
      <OpenLaneNote />
    </QueryClientProvider>,
  );
}

function laneScreenRequests(): LaneScreenRequest[] {
  const requests: LaneScreenRequest[] = [];
  const stop = listenForLaneScreen((request) => requests.push(request));
  onTestFinished(() => {
    stop();
    for (const { laneKey } of requests) settleLaneScreenRequest(laneKey);
  });
  return requests;
}

const answer = (reply: WorkspaceLaneStartReply) => vi.mocked(apiRequest).mockResolvedValueOnce(Response.json(reply));
const asked = () =>
  vi.mocked(apiRequest).mock.calls.map(([path, init]) => ({ path, id: (JSON.parse(String(init?.body)) as { requestId: string }).requestId }));

describe("OpenLaneButton", () => {
  beforeEach(() => void vi.mocked(useDoriConnected).mockReturnValue(true));
  afterEach(() => void vi.mocked(apiRequest).mockReset());

  it("opens a lane in the one workspace with a click and moves to its conversation", async () => {
    const requests = laneScreenRequests();
    let reply = (_: Response) => {};
    vi.mocked(apiRequest).mockReturnValueOnce(new Promise((resolve) => (reply = resolve)));
    show(workspace(7, "toodo"));
    fireEvent.click(screen.getByRole("button", { name: t.action }));
    expect(await screen.findByText(t.preparing)).toBeInTheDocument();
    reply(Response.json({ outcome: "started", laneKey: "ws-7-0123456789" } satisfies WorkspaceLaneStartReply));
    await vi.waitFor(() => expect(requests).toEqual([{ laneKey: "ws-7-0123456789", task: null, start: true, workspace: 7 }]));
    expect(asked()).toEqual([{ path: "/api/workspaces/7/lanes", id: expect.stringMatching(MANUAL_START_REQUEST_ID) }]);
  });

  it("says which part of the preparation failed and what to do next, and moves nowhere", async () => {
    const requests = laneScreenRequests();
    const failure: WorkspaceLaneFailure = { code: "install-failed", message: "npm ci (exit 1): out of sync" };
    vi.mocked(apiRequest).mockRejectedValueOnce(new ApiFailure(502, failure.message, failure.code ?? null));
    show(workspace(7, "toodo"));
    fireEvent.click(screen.getByRole("button", { name: t.action }));
    const alert = await screen.findByRole("alert");
    expect(alert).toHaveTextContent(t.failed(t.preparation["install-failed"].why));
    expect(alert).toHaveTextContent(t.preparation["install-failed"].next);
    expect(alert).toHaveTextContent(failure.message);
    expect(requests).toEqual([]);
  });

  it("asks for the same lane again after its start could not be confirmed, without saying that no agent runs", async () => {
    answer({ outcome: "unconfirmed", laneKey: "ws-8-0123456789", detail: "no answer in time" });
    answer({ outcome: "started", laneKey: "ws-8-0123456789" });
    laneScreenRequests();
    show(workspace(8, "notes"));
    fireEvent.click(screen.getByRole("button", { name: t.action }));
    expect(await screen.findByRole("alert")).toHaveTextContent(t.failed(t.unconfirmed("no answer in time")));
    expect(screen.queryByText(t.next)).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: t.action }));
    await vi.waitFor(() => expect(asked()).toHaveLength(2));
    expect(asked()[0]).toEqual(asked()[1]);
  });

  it("is not offered while Dori is not connected", () => {
    vi.mocked(useDoriConnected).mockReturnValue(false);
    show(workspace(7, "toodo"));
    expect(screen.queryByRole("button")).toBeNull();
  });
});
