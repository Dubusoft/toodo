import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { LaneConversation } from "@/components/lane-conversation";
import { LANE_CONVERSATION_WORKING_POLL_MS, type LaneConversationEntry, type LaneConversationReply } from "@/lib/lane-conversation";
import { en } from "@/locales/en";

const t = en.details.lane.conversation;
const PATH = "/api/supervisor/lanes/ap-7-1/conversation";

const brief: LaneConversationEntry = { kind: "user", id: "u1", text: "Add the Conversation tab." };
const plan: LaneConversationEntry = { kind: "assistant", id: "a1", text: "Reading **lane-view.tsx** first." };
const search: LaneConversationEntry = {
  kind: "tool",
  id: "t1",
  name: "grep",
  output: "src/components/lane-view.tsx:42: export function LaneView",
  truncated: true,
};
const build: LaneConversationEntry = { kind: "tool", id: "t2", name: "bash", output: null };

/** The newest window of lane ap-7-1's conversation, holding `entries`, as the core answers it. */
const windowOf = (...entries: LaneConversationEntry[]): LaneConversationReply => ({
  ok: true,
  conversation: { entries, more: false, state: "running" },
});

/**
 * Answers the reads of lane ap-7-1's conversation with `replies` in turn, the last again once they ran out, and the
 * status the core gives each; returns the paths read.
 */
function serve(...replies: LaneConversationReply[]): string[] {
  localStorage.setItem("toodo-server-token", "secret");
  const reads: string[] = [];
  vi.stubGlobal(
    "fetch",
    vi.fn(async (path: string, init?: RequestInit) => {
      expect(new Headers(init?.headers).get("authorization")).toBe("Bearer secret");
      reads.push(path);
      const reply = replies[Math.min(reads.length, replies.length) - 1];
      return Response.json(reply, { status: reply.ok ? 200 : reply.code === "not-found" ? 404 : 503 });
    }),
  );
  return reads;
}

/** A window the runner read while it watches the session: `version` and the message being written, `live`. */
const streamed = (version: number, live: string | undefined, ...entries: LaneConversationEntry[]): LaneConversationReply => ({
  ok: true,
  conversation: { version, ...(live === undefined ? {} : { live }), entries, more: false, state: "running" },
});

/**
 * Answers the reads of lane ap-7-1's conversation with `answers` in turn (a reply, or a response of the server's own);
 * once they ran out, a read is held as the runner holds it until nothing changes, until its signal aborts it. Returns
 * the paths read and the signal of each.
 */
function serveStream(...answers: (LaneConversationReply | (() => Response))[]) {
  localStorage.setItem("toodo-server-token", "secret");
  const reads: string[] = [];
  const signals: (AbortSignal | undefined)[] = [];
  vi.stubGlobal(
    "fetch",
    vi.fn((path: string, init?: RequestInit) => {
      reads.push(path);
      const signal = init?.signal ?? undefined;
      signals.push(signal);
      const answer = answers[reads.length - 1];
      if (answer === undefined) {
        return new Promise<Response>((_resolve, reject) => {
          signal?.addEventListener("abort", () => reject(signal.reason));
        });
      }
      return Promise.resolve(typeof answer === "function" ? answer() : Response.json(answer, { status: answer.ok ? 200 : 503 }));
    }),
  );
  return { reads, signals };
}

/** Shows lane ap-7-1's conversation as its tab does while the lane works. */
function renderConversation() {
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const rendered = render(
    <QueryClientProvider client={queryClient}>
      <LaneConversation laneKey="ap-7-1" working />
    </QueryClientProvider>,
  );
  return { queryClient, unmount: rendered.unmount };
}

function setVisibility(state: DocumentVisibilityState) {
  Object.defineProperty(document, "visibilityState", { configurable: true, get: () => state });
  act(() => void document.dispatchEvent(new Event("visibilitychange")));
}

afterEach(() => {
  vi.useRealTimers();
  Object.defineProperty(document, "visibilityState", { configurable: true, get: () => "visible" });
  vi.unstubAllGlobals();
  localStorage.clear();
});

describe("LaneConversation", () => {
  it("shows the lane's messages as bubbles, its agent's text as Markdown, and each tool call as a card with its output folded", async () => {
    const reads = serve(windowOf(brief, plan, search, build));
    renderConversation();
    const conversation = await screen.findByRole("region", { name: "Conversation of ap-7-1" });
    expect(await within(conversation).findByText(brief.text)).toBeVisible();
    // Markdown, so the agent's strong text is bold rather than starred.
    expect(await within(conversation).findByText("lane-view.tsx", { selector: "strong" })).toBeVisible();
    expect(within(conversation).queryByText(/\*\*/)).toBeNull();
    expect(reads).toEqual([`${PATH}?after=0`]);

    const header = within(conversation).getByText("grep").closest("summary")!;
    const call = header.closest("details")!;
    const output = within(call).getByText("src/components/lane-view.tsx:42: export function LaneView");
    expect(output.tagName).toBe("PRE");
    expect(output).not.toBeVisible();
    fireEvent.click(header);
    expect(output).toBeVisible();
    expect(within(call).getByText(t.outputTruncated)).toBeVisible();

    // A call whose result has not come has nothing to unfold.
    const pending = within(conversation).getByText("bash");
    expect(pending.closest("details")).toBeNull();
    expect(pending.closest("p")).toHaveTextContent(`${t.tool} bash ${t.toolRunning}`);
  });

  it("merges each newer window into what it showed by id, keeping the entries it moved past, without duplicates", async () => {
    const built: LaneConversationEntry = { ...build, output: "Tests passed." };
    const done: LaneConversationEntry = { kind: "assistant", id: "a2", text: "The tab is in." };
    const reads = serve(windowOf(brief, plan, search, build), windowOf(search, built, done));
    const { queryClient } = renderConversation();
    const conversation = await screen.findByRole("region", { name: "Conversation of ap-7-1" });
    expect(await within(conversation).findByText(t.toolRunning)).toBeInTheDocument();

    await act(() => queryClient.refetchQueries());
    expect(reads).toEqual([`${PATH}?after=0`, `${PATH}?after=0`]);
    expect(await within(conversation).findByText("The tab is in.")).toBeVisible();
    // The bash call took its output in place, and the brief and plan the window moved past stayed.
    expect(within(conversation).queryByText(t.toolRunning)).toBeNull();
    expect(within(conversation).getByText("bash").closest("summary")).toHaveTextContent(`${t.tool} bash ${t.toolDone}`);
    for (const text of [brief.text, "grep", "bash", "Tests passed.", "The tab is in."]) {
      expect(within(conversation).getAllByText(text)).toHaveLength(1);
    }
    expect(conversation).toHaveTextContent(/Add the Conversation tab\..*Reading lane-view\.tsx first\..*grep.*bash.*The tab is in\./);
  });

  it("shows each tool call as a card saying whether it runs, is done, failed, or got no result", async () => {
    // The agent wrote after the read call, so its result will not come.
    const interrupted: LaneConversationEntry = { kind: "tool", id: "t3", name: "read", output: null };
    const failing: LaneConversationEntry = {
      kind: "tool",
      id: "t4",
      name: "edit",
      output: "No match for the text to replace.",
      failed: true,
    };
    const listing: LaneConversationEntry = { kind: "tool", id: "t5", name: "ls", output: "" };
    const testing: LaneConversationEntry = { kind: "tool", id: "t6", name: "test", output: null };
    serve(windowOf(brief, interrupted, plan, search, failing, listing, build, testing));
    renderConversation();
    const conversation = await screen.findByRole("region", { name: "Conversation of ap-7-1" });
    await within(conversation).findByText("bash");
    const header = (name: string) => within(conversation).getByText(name).closest("summary, p")!;

    expect(header("read")).toHaveTextContent(`${t.tool} read ${t.toolNoResult}`);
    expect(header("grep")).toHaveTextContent(`${t.tool} grep ${t.toolDone}`);
    expect(header("ls")).toHaveTextContent(`${t.tool} ls ${t.emptyOutput} ${t.toolDone}`);
    // The calls after the agent's last text run beside one another while the session works.
    expect(header("bash")).toHaveTextContent(`${t.tool} bash ${t.toolRunning}`);
    expect(header("test")).toHaveTextContent(`${t.tool} test ${t.toolRunning}`);

    const failed = header("edit");
    expect(failed).toHaveTextContent(`${t.tool} edit ${t.toolFailed}`);
    const output = within(failed.closest("details")!).getByText("No match for the text to replace.");
    expect(output).not.toBeVisible();
    fireEvent.click(failed);
    expect(output).toBeVisible();
  });

  it("takes a call without a result as running while the session works, as the runner read it or else as the lane does", async () => {
    // A runner that does not watch the session: no version, no call marked failed, and here no state either.
    const unwatched = (state: string | null): LaneConversationReply => ({
      ok: true,
      conversation: { entries: [plan, search, build], more: false, state },
    });
    serve(unwatched(null));
    const first = renderConversation();
    const conversation = await screen.findByRole("region", { name: "Conversation of ap-7-1" });
    expect((await within(conversation).findByText("bash")).closest("p")).toHaveTextContent(`${t.tool} bash ${t.toolRunning}`);
    expect(within(conversation).getByText("grep").closest("summary")).toHaveTextContent(`${t.tool} grep ${t.toolDone}`);
    expect(within(conversation).queryByText(t.toolFailed)).toBeNull();
    first.unmount();

    // The runner read the session idle: the call was left without a result, though the lane still works.
    serve(unwatched("idle"));
    renderConversation();
    expect((await screen.findByText("bash")).closest("p")).toHaveTextContent(`${t.tool} bash ${t.toolNoResult}`);
  });

  it("says the lane's runner cannot show conversations yet, and why any other read failed", async () => {
    serve({ ok: false, code: "unsupported", error: "the lane's runner cannot read conversations" });
    const first = renderConversation();
    expect(await screen.findByText(t.unsupported)).toHaveAttribute("role", "status");
    expect(screen.queryByText(/cannot read conversations/)).toBeNull();
    first.unmount();

    serve({ ok: false, code: "unavailable", error: "no omo session in the lane's pane" });
    renderConversation();
    expect(await screen.findByRole("alert")).toHaveTextContent(t.failed("no omo session in the lane's pane"));
    expect(screen.queryByText(t.loading)).toBeNull();
  });

  it("keeps the entries it showed when a later read fails, saying why under them", async () => {
    serve(windowOf(brief), { ok: false, code: "not-found", error: "no open lane has the key ap-7-1" });
    const { queryClient } = renderConversation();
    expect(await screen.findByText(brief.text)).toBeVisible();

    await act(() => queryClient.refetchQueries());
    expect(await screen.findByRole("alert")).toHaveTextContent(t.failed("no open lane has the key ap-7-1"));
    expect(screen.getByText(brief.text)).toBeVisible();
  });

  it("shows the message being written after the entries, asks at once for what follows its version, and aborts that read when the tab closes", async () => {
    const { reads, signals } = serveStream(streamed(3, "Writing the **tab** now", brief));
    const { unmount } = renderConversation();
    const conversation = await screen.findByRole("region", { name: "Conversation of ap-7-1" });
    expect(await within(conversation).findByText("tab", { selector: "strong" })).toBeVisible();
    expect(conversation).toHaveTextContent(/Add the Conversation tab\..*Writing the tab now/);
    await waitFor(() => expect(reads).toEqual([`${PATH}?after=0`, `${PATH}?after=3`]));
    expect(signals[1]?.aborted).toBe(false);

    unmount();
    expect(signals[1]?.aborted).toBe(true);
    expect(reads).toHaveLength(2);
  });

  it("follows each version as it answers, and drops the message being written once it ended", async () => {
    const { reads } = serveStream(streamed(3, "Reading lane-", brief), streamed(4, undefined, brief, plan));
    renderConversation();
    const conversation = await screen.findByRole("region", { name: "Conversation of ap-7-1" });
    expect(await within(conversation).findByText("lane-view.tsx", { selector: "strong" })).toBeVisible();
    await waitFor(() => expect(reads).toEqual([`${PATH}?after=0`, `${PATH}?after=3`, `${PATH}?after=4`]));
    expect(within(conversation).queryByText("Reading lane-")).toBeNull();
    expect(within(conversation).getAllByText(brief.text)).toHaveLength(1);
  });

  it("waits the poll interval after a streaming read failed, then asks after the version it holds", async () => {
    // Only the poll's interval is fake: the reads and their renders still run on their own.
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
    const { reads } = serveStream(streamed(3, undefined, brief), () => new Response("proxy failed", { status: 500 }));
    renderConversation();
    expect(await screen.findByRole("alert")).toHaveTextContent(t.failed("proxy failed"));
    expect(reads).toEqual([`${PATH}?after=0`, `${PATH}?after=3`]);

    await act(() => vi.advanceTimersByTimeAsync(LANE_CONVERSATION_WORKING_POLL_MS - 1));
    expect(reads).toHaveLength(2);
    await act(() => vi.advanceTimersByTimeAsync(1));
    await waitFor(() => expect(reads).toEqual([`${PATH}?after=0`, `${PATH}?after=3`, `${PATH}?after=3`]));
  });

  it("reads nothing while the page is hidden, and reads as it shows again", async () => {
    setVisibility("hidden");
    const reads = serve(windowOf(brief));
    renderConversation();
    await act(async () => {});
    expect(reads).toEqual([]);
    expect(screen.getByText(t.loading)).toBeInTheDocument();

    setVisibility("visible");
    expect(await screen.findByText(brief.text)).toBeVisible();
    expect(reads).toEqual([`${PATH}?after=0`]);
  });
});
