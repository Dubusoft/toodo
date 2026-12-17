import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { LaneConversation } from "@/components/lane-conversation";
import type { LaneConversationEntry, LaneConversationReply } from "@/lib/lane-conversation";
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
  Object.defineProperty(document, "visibilityState", { configurable: true, get: () => "visible" });
  vi.unstubAllGlobals();
  localStorage.clear();
});

describe("LaneConversation", () => {
  it("shows the lane's messages as bubbles, its agent's text as Markdown, and each tool call as a chip with its output folded", async () => {
    const reads = serve(windowOf(brief, plan, search, build));
    renderConversation();
    const conversation = await screen.findByRole("region", { name: "Conversation of ap-7-1" });
    expect(await within(conversation).findByText(brief.text)).toBeVisible();
    // Markdown, so the agent's strong text is bold rather than starred.
    expect(await within(conversation).findByText("lane-view.tsx", { selector: "strong" })).toBeVisible();
    expect(within(conversation).queryByText(/\*\*/)).toBeNull();
    expect(reads).toEqual([PATH]);

    const chip = within(conversation).getByText("grep").closest("summary")!;
    const call = chip.closest("details")!;
    const output = within(call).getByText("src/components/lane-view.tsx:42: export function LaneView");
    expect(output.tagName).toBe("PRE");
    expect(output).not.toBeVisible();
    fireEvent.click(chip);
    expect(output).toBeVisible();
    expect(within(call).getByText(t.outputTruncated)).toBeVisible();

    // A call whose result has not come has nothing to unfold.
    const pending = within(conversation).getByText("bash");
    expect(pending.closest("details")).toBeNull();
    expect(within(pending.closest("p")!).getByText(t.noOutput)).toBeVisible();
  });

  it("merges each newer window into what it showed by id, keeping the entries it moved past, without duplicates", async () => {
    const built: LaneConversationEntry = { ...build, output: "Tests passed." };
    const done: LaneConversationEntry = { kind: "assistant", id: "a2", text: "The tab is in." };
    const reads = serve(windowOf(brief, plan, search, build), windowOf(search, built, done));
    const { queryClient } = renderConversation();
    const conversation = await screen.findByRole("region", { name: "Conversation of ap-7-1" });
    expect(await within(conversation).findByText(t.noOutput)).toBeInTheDocument();

    await act(() => queryClient.refetchQueries());
    expect(reads).toEqual([PATH, PATH]);
    expect(await within(conversation).findByText("The tab is in.")).toBeVisible();
    // The bash call took its output in place, and the brief and plan the window moved past stayed.
    expect(within(conversation).queryByText(t.noOutput)).toBeNull();
    for (const text of [brief.text, "grep", "bash", "Tests passed.", "The tab is in."]) {
      expect(within(conversation).getAllByText(text)).toHaveLength(1);
    }
    expect(conversation).toHaveTextContent(/Add the Conversation tab\..*Reading lane-view\.tsx first\..*grep.*bash.*The tab is in\./);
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

  it("reads nothing while the page is hidden, and reads as it shows again", async () => {
    setVisibility("hidden");
    const reads = serve(windowOf(brief));
    renderConversation();
    await act(async () => {});
    expect(reads).toEqual([]);
    expect(screen.getByText(t.loading)).toBeInTheDocument();

    setVisibility("visible");
    expect(await screen.findByText(brief.text)).toBeVisible();
    expect(reads).toEqual([PATH]);
  });
});
