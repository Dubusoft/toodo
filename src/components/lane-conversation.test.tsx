import { useState } from "react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, describe, expect, it, onTestFinished, vi } from "vitest";
import { message as chatMessage, thread as chatThread } from "@/components/chat/test-fixtures";
import { DECISION_TEXT_MAX } from "@/components/chat/decision-panel";
import { LaneConversation, suggestedEntries, thinkingDuration } from "@/components/lane-conversation";
import type { ChatFormAnswer, ChatMessage, ChatThread, ChatView, TaskId } from "@/lib/bindings";
import {
  LANE_CONTINUE_POLL_MS,
  LANE_CONVERSATION_IDLE_POLL_MS,
  LANE_CONVERSATION_WORKING_POLL_MS,
  LANE_SEND_TEXT_MAX,
  type LaneAnswerReply,
  type LaneContinuation,
  type LaneConversationEntry,
  type LaneConversationReply,
  type LaneDirEntry,
  type LaneCommand,
  type LaneCommandsReply,
  type LaneDirReply,
  type LaneSendReply,
  type LaneSessionStatus,
} from "@/lib/lane-conversation";
import { listenForLaneScreen, settleLaneScreenRequest } from "@/lib/lane-screen";
import type { SupervisorLaneQuestion } from "@/lib/supervisor-status";
import { formatMessageTime } from "@/lib/timeline";
import { en } from "@/locales/en";

const t = en.details.lane.conversation;
const PATH = "/api/supervisor/lanes/ap-7-1/conversation";
/** The read of the newest window, or of a closed lane's whole tail, with no version to follow. */
const ALL = `${PATH}?outputs=ask&sessions=all`;
const MESSAGES = "/api/supervisor/lanes/ap-7-1/messages";
const ANSWER = "/api/supervisor/lanes/ap-7-1/answer";
const DIR = "/api/supervisor/lanes/ap-7-1/dir?path=";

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
const planned: LaneConversationEntry = {
  kind: "tool",
  id: "t8",
  name: "todo",
  output: [
    "Overall: 0/1 done, 1 open.",
    'Active phase 1/1 "Survey" (0/1).',
    "  Survey:",
    "    - [ ] Read lane-view.tsx (in progress)",
  ].join("\n"),
};

/** A prompt that asks two questions in turn, on its first, which takes an answer in the owner's own words too. */
const region: SupervisorLaneQuestion = {
  key: "q-region",
  header: "Region",
  text: "Which region should the deploy go to?",
  options: ["seoul", "tokyo"],
  ownAnswer: true,
  pending: 2,
};
/** An approval prompt with no header of its own, which takes only its options. */
const permission: SupervisorLaneQuestion = {
  key: "q-permission",
  text: "Permission required: bash git push origin main",
  options: ["Allow once", "Allow always", "Deny"],
  ownAnswer: false,
  pending: 1,
};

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

/** A window the runner read while it watches the session and its agent thinks, `thinking` milliseconds in so far. */
const thinkingWindow = (version: number, thinking: number, ...entries: LaneConversationEntry[]): LaneConversationReply => ({
  ok: true,
  conversation: { version, thinking, entries, more: false, state: "running" },
});

/** A window as `thinkingWindow` reads it, while its agent has thought `thinkingText` so far. */
const thinkingAbout = (
  version: number,
  thinking: number,
  thinkingText: string,
  ...entries: LaneConversationEntry[]
): LaneConversationReply => ({
  ok: true,
  conversation: { version, thinking, thinkingText, entries, more: false, state: "running" },
});

/**
 * Answers the reads of lane ap-7-1's conversation with `answers` in turn (a reply, one once its promise settles, or a
 * response of the server's own); once they ran out, a read is held as the runner holds it until nothing changes, until
 * its signal aborts it. Returns the paths read and the signal of each.
 */
function serveStream(...answers: (LaneConversationReply | Promise<LaneConversationReply> | (() => Response))[]) {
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
      if (typeof answer === "function") return Promise.resolve(answer());
      return Promise.resolve(answer).then((reply) => Response.json(reply, { status: reply.ok ? 200 : 503 }));
    }),
  );
  return { reads, signals };
}

/**
 * Answers the reads of lane ap-7-1's conversation with `windows` as `serve` does, and each read of the page before an
 * offset with what `page` gives for that offset, once it settles; returns the paths read.
 */
function servePaged(
  page: (before: number) => LaneConversationReply | Promise<LaneConversationReply>,
  ...windows: LaneConversationReply[]
): string[] {
  localStorage.setItem("toodo-server-token", "secret");
  const reads: string[] = [];
  let read = 0;
  vi.stubGlobal(
    "fetch",
    vi.fn(async (path: string) => {
      reads.push(path);
      const before = /\?before=(\d+)&/.exec(path)?.[1];
      const reply = before === undefined ? windows[Math.min(++read, windows.length) - 1] : await page(Number(before));
      return Response.json(reply, { status: reply.ok ? 200 : 503 });
    }),
  );
  return reads;
}

/**
 * Stands in for IntersectionObserver for the rest of the test; `see` brings what each observer not disconnected yet
 * watches into view, as scrolling up to it does.
 */
function watchIntersections(): { see: () => void } {
  const live = new Set<() => void>();
  vi.stubGlobal(
    "IntersectionObserver",
    class {
      private readonly see: () => void;
      constructor(callback: IntersectionObserverCallback) {
        this.see = () => callback([{ isIntersecting: true } as IntersectionObserverEntry], this as never);
        live.add(this.see);
      }
      observe() {}
      disconnect() {
        live.delete(this.see);
      }
    },
  );
  return { see: () => [...live].forEach((see) => see()) };
}

/**
 * Answers the owner's messages to lane ap-7-1 with `replies` in turn, each once it settles and with the status the core
 * gives it, and leaves every other request to the fetch stubbed before; returns the bodies sent.
 */
function answerSends(...replies: (LaneSendReply | Promise<LaneSendReply>)[]): { text: string; clientId: string }[] {
  const sends: { text: string; clientId: string }[] = [];
  const other = globalThis.fetch;
  const refused = {
    asking: 409, takeover: 409, "not-found": 404, unavailable: 503, invalid: 400,
    "no-session": 409, manual: 409, "no-slot": 409, "runner-away": 503, "runner-outdated": 503, "start-failed": 503,
  } as const;
  vi.stubGlobal(
    "fetch",
    vi.fn(async (path: string, init?: RequestInit) => {
      if (path !== MESSAGES) return other(path, init);
      expect(init?.method).toBe("POST");
      expect(new Headers(init?.headers).get("authorization")).toBe("Bearer secret");
      expect(new Headers(init?.headers).get("content-type")).toBe("application/json");
      sends.push(JSON.parse(String(init?.body)));
      const reply = await replies[sends.length - 1];
      return Response.json(reply, { status: reply.ok ? 200 : refused[reply.code] });
    }),
  );
  return sends;
}

/** The body that sends `text` to a lane, under whatever client id it got. */
const sentAs = (text: string) => ({ text, clientId: expect.any(String) as string });

/**
 * Answers the owner's answers to the prompt lane ap-7-1 shows with `replies` in turn, each once it settles and with a
 * status the core may give it, and leaves every other request to the fetch stubbed before; returns the bodies sent.
 */
function serveAnswers(...replies: (LaneAnswerReply | Promise<LaneAnswerReply>)[]): unknown[] {
  const answers: unknown[] = [];
  const other = globalThis.fetch;
  const refused = { stale: 409, takeover: 409, "not-found": 404, unsupported: 503, unavailable: 503, invalid: 400 } as const;
  vi.stubGlobal(
    "fetch",
    vi.fn(async (path: string, init?: RequestInit) => {
      if (path !== ANSWER) return other(path, init);
      expect(init?.method).toBe("POST");
      expect(new Headers(init?.headers).get("authorization")).toBe("Bearer secret");
      expect(new Headers(init?.headers).get("content-type")).toBe("application/json");
      answers.push(JSON.parse(String(init?.body)));
      const reply = await replies[answers.length - 1];
      return Response.json(reply, { status: reply.ok ? 200 : refused[reply.code] });
    }),
  );
  return answers;
}

/**
 * Answers the listings of lane ap-7-1's working folder with `folders`, each folder's entries by its path, as the core
 * answers them: a folder it does not hold is a 404, and `refusal`, if given, refuses every listing. Leaves every other
 * request to the fetch stubbed before; returns the paths read.
 */
function serveDir(folders: Record<string, LaneDirEntry[]>, refusal?: Extract<LaneDirReply, { ok: false }>): string[] {
  const reads: string[] = [];
  const other = globalThis.fetch;
  vi.stubGlobal(
    "fetch",
    vi.fn(async (path: string, init?: RequestInit) => {
      if (!path.startsWith(DIR)) return other(path, init);
      expect(new Headers(init?.headers).get("authorization")).toBe("Bearer secret");
      reads.push(path);
      const entries = folders[decodeURIComponent(path.slice(DIR.length))];
      const reply: LaneDirReply =
        refusal ?? (entries === undefined ? { ok: false, code: "not-found", error: "No such folder" } : { ok: true, dir: { entries, more: false } });
      return Response.json(reply, { status: reply.ok ? 200 : reply.code === "not-found" ? 404 : 503 });
    }),
  );
  return reads;
}

/**
 * What the status lists for lane ap-7-1 that its tab takes, or `opening` while its tab shows before any status does.
 */
type Listed = {
  working?: boolean;
  opening?: boolean;
  asking?: boolean;
  question?: SupervisorLaneQuestion;
  questionInForm?: boolean;
  takeover?: boolean;
};

/**
 * Shows lane ap-7-1's conversation as its tab does, while the lane works unless `working` says otherwise, keeping what
 * was typed in its composer as the tab does. `working`, `asking`, `question`, and `takeover` are what the status lists
 * for the lane, `opening` that no status lists it yet, `onShowTerminal` opens the terminal, and `thread` is the task's
 * thread the lane's view hands it, if any; `relist` shows the same tab as a newer status lists the lane.
 */
function renderConversation({
  onShowTerminal = () => {},
  thread,
  queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } }),
  ...listed
}: Listed & { onShowTerminal?: () => void; thread?: ChatThread; queryClient?: QueryClient } = {}) {
  function Tab({ working = true, opening, asking = false, question, questionInForm, takeover = false }: Listed) {
    const [draft, setDraft] = useState("");
    return (
      <LaneConversation
        laneKey="ap-7-1"
        thread={thread}
        working={working}
        opening={opening}
        asking={asking}
        question={question}
        questionInForm={questionInForm}
        takeover={takeover}
        draft={draft}
        onDraftChange={setDraft}
        onShowTerminal={onShowTerminal}
      />
    );
  }
  const tab = (status: Listed) => (
    <QueryClientProvider client={queryClient}>
      <Tab {...status} />
    </QueryClientProvider>
  );
  const rendered = render(tab(listed));
  return { queryClient, unmount: rendered.unmount, relist: (status: Listed) => rendered.rerender(tab(status)) };
}

/** Shows lane ap-7-1's conversation as a closed lane's view does, with the task's `thread`, if any. */
function renderClosedConversation(
  thread?: ChatThread,
  queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } }),
) {
  return render(
    <QueryClientProvider client={queryClient}>
      <LaneConversation laneKey="ap-7-1" closed thread={thread} />
    </QueryClientProvider>,
  );
}

/** The composer's input under the closed lane's conversation, which has no `@` menu. */
const closedInput = () => screen.getByRole("textbox", { name: t.message("ap-7-1") });

/** Types `text` into the closed lane's composer and sends it. */
function sendFromClosed(text: string) {
  const input = closedInput();
  input.textContent = text;
  fireEvent.input(input);
  fireEvent.click(screen.getByRole("button", { name: t.send }));
}

/** `reply` with the lane that continues the lane it read. */
const continuedBy = (reply: LaneConversationReply, continuedIn: LaneContinuation): LaneConversationReply => ({
  ...reply,
  links: { continuedIn },
});

/** The composer's input under lane ap-7-1's conversation, a combobox for its `@` menu. */
const composerInput = () => screen.getByRole("combobox", { name: t.message("ap-7-1") });

/** Types `text` into the composer as a keyboard leaves it: the whole draft, with the caret at its end. */
function typeInComposer(text: string) {
  const input = composerInput();
  input.textContent = text;
  const caret = document.createRange();
  caret.setStart(input.firstChild!, text.length);
  getSelection()?.removeAllRanges();
  getSelection()?.addRange(caret);
  fireEvent.input(input);
}

/** The thread of task 7, which lane ap-7-1 works on. */
const THREAD = 57;
/** When the entries and the thread's messages of the tests below were recorded, in seconds since the epoch. */
const BASE = 1_700_000_000;
/** `seconds` after BASE in milliseconds, as an entry carries when the session recorded it (`at`). */
const msAt = (seconds: number) => (BASE + seconds) * 1000;

/** Dori's message `body` in task 7's thread, posted `seconds` after BASE. */
const report = (id: number, body: string, seconds: number, overrides: Partial<ChatMessage> = {}): ChatMessage =>
  chatMessage(id, "agent", body, { threadId: THREAD, at: BASE + seconds, ...overrides });

const taskThread = (overrides: Partial<ChatThread> = {}) =>
  chatThread(THREAD, "#7 Ship it", { taskId: 7 as TaskId, ...overrides });

const decision = report(2, "Which path should the view take?", 40, {
  actions: [{ key: "tabs", label: "Tabs" }, { key: "split", label: "Split view" }],
});

/** Dori's card for decision d17 in task 7's thread: its buttons' keys name the decision and their options. */
const decisionCard = report(2, "Which store should the cache use?", 40, {
  actions: [
    { key: "d17:1", label: "1. A new file", style: "primary" },
    { key: "d17:2", label: "2. Redis" },
  ],
});

/** Dori's interview in task 7's thread: a form of two items, D1 and D2, neither answered yet. */
const interview = report(2, "[Interview] Toodo #7", 40, {
  form: {
    form: {
      title: "Toodo #7",
      items: [
        {
          id: "D1",
          question: "Which store should the cache use?",
          details: [],
          options: ["SQLite", "Redis"],
          recommend: 1,
          allowText: true,
        },
        {
          id: "D2",
          question: "When should it ship?",
          details: [],
          options: ["This week", "Next month"],
          recommend: null,
          allowText: false,
        },
      ],
    },
    draft: [],
    draftAt: null,
    submitted: null,
  },
});

/**
 * Serves task 7's thread, holding `messages`, as the server does: it stores a message posted there, a choice on one
 * as the owner's message that holds the option's label and answers the card, and a form's answers and note as the
 * owner's message that submits them, which the form then holds as its submission. The page's report of the chat it
 * shows is taken, and every other request is left to the fetch stubbed before.
 * Returns the commands the conversation sent, by name with their arguments.
 */
function serveThread(messages: ChatMessage[]): { name: string; args: Record<string, unknown> }[] {
  const sent: { name: string; args: Record<string, unknown> }[] = [];
  let stored = messages;
  const other = globalThis.fetch;
  vi.stubGlobal(
    "fetch",
    vi.fn(async (path: string, init?: RequestInit) => {
      if (path === "/api/push/activity") return new Response(null, { status: 204 });
      if (!path.startsWith("/api/rpc/")) return other(path, init);
      const name = path.slice("/api/rpc/".length);
      const args = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
      sent.push({ name, args });
      if (name === "list_chat") {
        const view: ChatView = {
          agent: { name: "Dori", avatarUrl: null },
          messages: stored,
          hasEarlier: false,
          typingUntil: null,
          activity: null,
        };
        return Response.json(view);
      }
      if (name === "send_chat_message") {
        const posted = chatMessage(100 + stored.length, "user", String(args.body), { threadId: THREAD, clientId: String(args.clientId) });
        stored = [...stored, posted];
        return Response.json(posted);
      }
      if (name === "choose_chat_action") {
        const key = String(args.key);
        const offered = stored.find((message) => message.id === args.messageId)!;
        const label = offered.actions.find((action) => action.key === key)?.label ?? key;
        const answer = chatMessage(100 + stored.length, "user", label, {
          threadId: THREAD,
          at: BASE + 45,
          choiceOf: { messageId: offered.id, key },
        });
        const choice = { key, at: answer.at, choiceId: answer.id };
        stored = [
          ...stored.map((message) => (message === offered ? { ...message, chosen: choice, choices: [choice] } : message)),
          answer,
        ];
        return Response.json(answer);
      }
      if (name === "submit_chat_form") {
        const answers = args.answers as ChatFormAnswer[];
        const note = args.note as string | null;
        const asked = stored.find((message) => message.id === args.messageId)!;
        const answer = chatMessage(100 + stored.length, "user", "Answers submitted", {
          threadId: THREAD,
          at: BASE + 45,
          formOf: { messageId: asked.id, answers, note },
        });
        const submitted = { at: answer.at, answerId: answer.id, answers, note };
        stored = [
          ...stored.map((message) =>
            message === asked ? { ...message, form: { ...message.form!, draft: answers, submitted } } : message,
          ),
          answer,
        ];
        return Response.json(answer);
      }
      return Response.json(null);
    }),
  );
  return sent;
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
    expect(reads).toEqual([`${PATH}?after=0&outputs=ask&sessions=all`]);

    const header = within(conversation).getByText("grep").closest("summary")!;
    const call = header.closest("details")!;
    const output = within(call).getByText("src/components/lane-view.tsx:42: export function LaneView");
    expect(output.tagName).toBe("PRE");
    expect(output).not.toBeVisible();
    fireEvent.click(header);
    expect(output).toBeVisible();
    expect(within(call).getByText(t.outputTruncated)).toBeVisible();

    // A running call that wrote nothing yet has nothing to unfold.
    const pending = within(conversation).getByText("bash");
    expect(pending.closest("details")).toBeNull();
    expect(pending.closest("p")).toHaveTextContent(`${t.tool} bash ${t.toolRunning}`);
  });

  it("reads what a finished call put out only once it is unfolded, of that call alone, and keeps it", async () => {
    const running: LaneConversationEntry = { ...build, line: 70, progress: "Running 12 tests" };
    const done: LaneConversationEntry = { ...build, line: 70, result: "text" };
    const quiet: LaneConversationEntry = { kind: "tool", id: "t9", name: "sleep", output: null, result: "empty", line: 90 };
    const reads: string[] = [];
    let end: (reply: LaneConversationReply) => void = () => {};
    const next = new Promise<LaneConversationReply>((resolve) => {
      end = resolve;
    });
    const outputs = [
      Response.json({ ok: false, code: "unavailable", error: "the runner is away" }, { status: 503 }),
      Response.json({ ok: true, output: "12 passed", truncated: true }),
    ];
    localStorage.setItem("toodo-server-token", "secret");
    vi.stubGlobal("fetch", vi.fn(async (path: string) => {
      reads.push(path);
      if (path.startsWith("/api/supervisor/lanes/ap-7-1/tool-output")) return outputs.shift();
      const windows = reads.filter((read) => read.startsWith(PATH)).length;
      if (windows > 2) return new Promise<Response>(() => {});
      return Response.json(windows === 1 ? streamed(1, undefined, brief, running) : await next);
    }));
    renderConversation();
    const box = await screen.findByText("Running 12 tests");
    const toggle = () => fireEvent.click(screen.getByText("bash").closest("summary")!);
    toggle();
    toggle();
    expect(box).toBeVisible();

    end(streamed(2, undefined, brief, done, quiet));
    // Left open as it ended, the call reads its output, and keeps showing what it wrote until that comes.
    const alert = await screen.findByRole("alert");
    expect(alert).toHaveTextContent(t.outputFailed("the runner is away"));
    expect(screen.getByText("Running 12 tests")).toBeVisible();
    fireEvent.click(within(alert).getByRole("button", { name: en.common.retry }));
    expect(await screen.findByText("12 passed")).toBeVisible();
    expect(screen.queryByText("Running 12 tests")).toBeNull();
    expect(screen.getByText(t.outputTruncated)).toBeVisible();
    expect(screen.getByText(t.emptyOutput)).toBeVisible();

    toggle();
    toggle();
    expect(screen.getByText("12 passed")).toBeVisible();
    const asked = "/api/supervisor/lanes/ap-7-1/tool-output?entry=t2&line=70";
    expect(reads.filter((path) => !path.startsWith(PATH))).toEqual([asked, asked]);
  });

  it("pins the to-do list a window gives apart from its entries", async () => {
    serve({ ok: true, conversation: {
      entries: [brief, { kind: "tool", id: "t8", name: "todo", output: null, result: "text" }], more: false, state: "idle",
      todos: [{ name: "Survey", tasks: [{ content: "Read lane-view.tsx", status: "in_progress" }] }],
    } });
    renderConversation();
    expect(await screen.findByRole("region", { name: t.todosLabel })).toHaveTextContent("Read lane-view.tsx");
  });

  it("merges each newer window into what it showed by id, keeping the entries it moved past, without duplicates", async () => {
    const built: LaneConversationEntry = { ...build, output: "Tests passed." };
    const done: LaneConversationEntry = { kind: "assistant", id: "a2", text: "The tab is in." };
    const reads = serve(windowOf(brief, plan, search, build), windowOf(search, built, done));
    const { queryClient } = renderConversation();
    const conversation = await screen.findByRole("region", { name: "Conversation of ap-7-1" });
    expect(await within(conversation).findByText(t.toolRunning)).toBeInTheDocument();

    await act(() => queryClient.refetchQueries());
    expect(reads).toEqual([`${PATH}?after=0&outputs=ask&sessions=all`, `${PATH}?after=0&outputs=ask&sessions=all`]);
    expect(await within(conversation).findByText("The tab is in.")).toBeVisible();
    // The bash call took its output in place, and the brief and plan the window moved past stayed.
    expect(within(conversation).queryByText(t.toolRunning)).toBeNull();
    expect(within(conversation).getByText("bash").closest("summary")).toHaveTextContent(`${t.tool} bash ${t.toolDone}`);
    for (const text of [brief.text, "grep", "bash", "Tests passed.", "The tab is in."]) {
      expect(within(conversation).getAllByText(text)).toHaveLength(1);
    }
    expect(conversation).toHaveTextContent(/Add the Conversation tab\..*Reading lane-view\.tsx first\..*grep.*bash.*The tab is in\./);
  });

  it("shows an entry a later window newly holds between two entries already shown at its place in the session", async () => {
    const delivered: LaneConversationEntry = { kind: "user", id: "u2", text: "Lead says: mind the mobile layout." };
    const done: LaneConversationEntry = { kind: "assistant", id: "a2", text: "The tab is in." };
    serve(windowOf(brief, plan, done), windowOf(plan, delivered, done));
    const { queryClient } = renderConversation();
    const conversation = await screen.findByRole("region", { name: "Conversation of ap-7-1" });
    expect(await within(conversation).findByText("The tab is in.")).toBeVisible();
    expect(within(conversation).queryByText(delivered.text)).toBeNull();

    await act(() => queryClient.refetchQueries());
    expect(await within(conversation).findByText(delivered.text)).toBeVisible();
    expect(conversation).toHaveTextContent(
      /Add the Conversation tab\..*Reading lane-view\.tsx first\..*Lead says: mind the mobile layout\..*The tab is in\./,
    );
    for (const text of [brief.text, delivered.text, "The tab is in."]) {
      expect(within(conversation).getAllByText(text)).toHaveLength(1);
    }
  });

  it("reads the page before the entries once the owner scrolls up to their start, shows it before them, and keeps it", async () => {
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
    const view = watchIntersections();
    const done: LaneConversationEntry = { kind: "assistant", id: "a2", text: "The tab is in." };
    let answerPage!: (reply: LaneConversationReply) => void;
    const reads = servePaged(
      () => new Promise((resolve) => { answerPage = resolve; }),
      { ok: true, conversation: { entries: [plan, search], more: true, older: 4096, state: "running" } },
      // A newer window says where its own start is, which is no longer the start of the entries shown.
      { ok: true, conversation: { entries: [search, build, done], more: true, older: 8192, state: "running" } },
    );
    const { queryClient } = renderConversation();
    const conversation = await screen.findByRole("region", { name: "Conversation of ap-7-1" });
    expect(await within(conversation).findByText("grep")).toBeInTheDocument();
    expect(reads).toEqual([`${PATH}?after=0&outputs=ask&sessions=all`]);

    // Scrolled up near the start of the entries, which comes into view twice before the read shows.
    let top = 30;
    Object.defineProperties(conversation, {
      scrollHeight: { configurable: true, get: () => (within(conversation).queryByText(brief.text) === null ? 1_000 : 1_600) },
      scrollTop: { configurable: true, get: () => top, set: (value: number) => { top = value; } },
    });
    act(() => {
      view.see();
      view.see();
    });
    expect(reads).toEqual([`${PATH}?after=0&outputs=ask&sessions=all`, `${PATH}?before=4096&outputs=ask&sessions=all`]);
    expect(within(conversation).getByText(t.loadingEarlier)).toBeVisible();

    await act(async () => answerPage({ ok: true, conversation: { entries: [brief], more: false, state: null } }));
    expect(await within(conversation).findByText(brief.text)).toBeVisible();
    expect(conversation).toHaveTextContent(/Add the Conversation tab\..*Reading lane-view\.tsx first\..*grep/);
    // What showed stays in place: the view moved down as far as the page grew the entries above it.
    expect(top).toBe(630);
    // With every entry shown, nothing more shows over them.
    expect(within(conversation).queryByText(t.loadingEarlier)).toBeNull();
    expect(within(conversation).queryByText(t.earlierUnavailable)).toBeNull();

    // A newer window keeps the page's entries before its own.
    await act(() => queryClient.refetchQueries());
    expect(await within(conversation).findByText("The tab is in.")).toBeVisible();
    expect(conversation).toHaveTextContent(/Add the Conversation tab\..*Reading lane-view\.tsx first\..*grep.*bash.*The tab is in\./);
    act(() => view.see());
    expect(reads.filter((path) => path.includes("?before="))).toEqual([`${PATH}?before=4096&outputs=ask&sessions=all`]);
  });

  it("keeps the entries and the offset of the earlier ones when the tab is left and shown again", async () => {
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
    const view = watchIntersections();
    const reads = servePaged(
      () => ({ ok: true, conversation: { entries: [brief], more: false, state: null } }),
      { ok: true, conversation: { version: 1, entries: [plan, search], more: true, older: 4096, state: "running" } },
      // The held read answers a newer window that is not placed in the session's file, so it gives no offset.
      { ok: true, conversation: { version: 2, entries: [search, build], more: true, state: "running" } },
    );
    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const first = renderConversation({ queryClient });
    const conversation = await screen.findByRole("region", { name: "Conversation of ap-7-1" });
    expect(await within(conversation).findByText("bash")).toBeInTheDocument();
    first.unmount();

    renderConversation({ queryClient });
    const again = await screen.findByRole("region", { name: "Conversation of ap-7-1" });
    expect(await within(again).findByText("bash")).toBeInTheDocument();
    expect(within(again).queryByText(t.earlierUnavailable)).toBeNull();
    act(() => view.see());
    expect(reads.filter((path) => path.includes("?before="))).toEqual([`${PATH}?before=4096&outputs=ask&sessions=all`]);
    expect(await within(again).findByText(brief.text)).toBeVisible();
  });

  it("says why the page before the entries could not be read, and reads it again only on Retry", async () => {
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
    const view = watchIntersections();
    const pages: LaneConversationReply[] = [
      { ok: false, code: "unavailable", error: "the session's file is gone" },
      { ok: true, conversation: { entries: [brief], more: false, state: null } },
    ];
    const reads = servePaged(
      () => pages.shift()!,
      { ok: true, conversation: { entries: [plan, search], more: true, older: 4096, state: "running" } },
    );
    renderConversation();
    const conversation = await screen.findByRole("region", { name: "Conversation of ap-7-1" });
    expect(await within(conversation).findByText("grep")).toBeInTheDocument();
    act(() => view.see());
    const failure = await within(conversation).findByRole("alert");
    expect(failure).toHaveTextContent(t.loadEarlierFailed("the session's file is gone"));
    act(() => view.see());
    expect(reads.filter((path) => path.includes("?before="))).toHaveLength(1);

    fireEvent.click(within(failure).getByRole("button", { name: en.common.retry }));
    expect(await within(conversation).findByText(brief.text)).toBeVisible();
    expect(within(conversation).queryByRole("alert")).toBeNull();
    expect(reads.filter((path) => path.includes("?before="))).toEqual([`${PATH}?before=4096&outputs=ask&sessions=all`, `${PATH}?before=4096&outputs=ask&sessions=all`]);
  });

  it("says why earlier entries cannot be loaded here when a window holds more than it shows but no offset of them", async () => {
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
    const view = watchIntersections();
    const onShowTerminal = vi.fn();
    const reads = serve({ ok: true, conversation: { entries: [plan, search], more: true, state: "running" } });
    const { unmount } = renderConversation({ onShowTerminal });
    const conversation = await screen.findByRole("region", { name: "Conversation of ap-7-1" });
    expect(await within(conversation).findByText(`${t.earlierUnavailable} ${t.earlierInTerminal}`)).toBeVisible();
    fireEvent.click(within(conversation).getByRole("button", { name: t.openTerminal }));
    expect(onShowTerminal).toHaveBeenCalledTimes(1);
    act(() => view.see());
    expect(reads.filter((path) => path.includes("?before="))).toEqual([]);

    // A closed lane has no terminal to offer.
    unmount();
    renderClosedConversation();
    const closed = await screen.findByRole("region", { name: "Conversation of ap-7-1" });
    expect(await within(closed).findByText(t.earlierUnavailable)).toBeVisible();
    expect(within(closed).queryByRole("button", { name: t.openTerminal })).toBeNull();
  });

  it("takes the offset of earlier entries from a later window when the first gave none, and pages back in order", async () => {
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
    const view = watchIntersections();
    // The first window's byte budget went to an image result: nothing shown, more before it, and no offset.
    const reads = servePaged(
      () => ({ ok: true, conversation: { entries: [brief, plan], more: false, state: null } }),
      { ok: true, conversation: { entries: [], more: true, state: "running" } },
      { ok: true, conversation: { entries: [search, build], more: true, older: 8192, state: "running" } },
    );
    const { queryClient } = renderConversation();
    const conversation = await screen.findByRole("region", { name: "Conversation of ap-7-1" });
    expect(await within(conversation).findByText(`${t.earlierUnavailable} ${t.earlierInTerminal}`)).toBeVisible();

    await act(() => queryClient.refetchQueries());
    expect(await within(conversation).findByText("bash")).toBeInTheDocument();
    expect(within(conversation).queryByText(`${t.earlierUnavailable} ${t.earlierInTerminal}`)).toBeNull();
    act(() => view.see());
    expect(await within(conversation).findByText(brief.text)).toBeVisible();
    expect(reads.filter((path) => path.includes("?before="))).toEqual([`${PATH}?before=8192&outputs=ask&sessions=all`]);
    expect(conversation).toHaveTextContent(/Add the Conversation tab\..*Reading lane-view\.tsx first\..*grep.*bash/);
  });

  it("restarts at a newer window that shares no entry with those shown, and pages back through the gap in order", async () => {
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
    const view = watchIntersections();
    const reads = servePaged(
      (before): LaneConversationReply =>
        before === 8192
          ? { ok: true, conversation: { entries: [plan, search], more: true, older: 2048, state: null } }
          : { ok: true, conversation: { entries: [brief], more: false, state: null } },
      { ok: true, conversation: { entries: [brief, plan], more: true, older: 2048, state: "running" } },
      { ok: true, conversation: { entries: [build], more: true, older: 8192, state: "running" } },
    );
    const { queryClient } = renderConversation();
    const conversation = await screen.findByRole("region", { name: "Conversation of ap-7-1" });
    expect(await within(conversation).findByText(brief.text)).toBeVisible();

    await act(() => queryClient.refetchQueries());
    expect(await within(conversation).findByText("bash")).toBeInTheDocument();
    await act(async () => {});
    act(() => view.see());
    expect(await within(conversation).findByText("grep")).toBeVisible();
    // The page continues from the window's offset, not the old one, so the entries between show with no gap.
    expect(reads.filter((path) => path.includes("?before="))).toEqual([`${PATH}?before=8192&outputs=ask&sessions=all`]);
    expect(conversation).toHaveTextContent(/Reading lane-view\.tsx first\..*grep.*bash/);
    expect(within(conversation).queryByText(brief.text)).toBeNull();

    await act(async () => {});
    act(() => view.see());
    expect(await within(conversation).findByText(brief.text)).toBeVisible();
    expect(reads.filter((path) => path.includes("?before="))).toEqual([`${PATH}?before=8192&outputs=ask&sessions=all`, `${PATH}?before=2048&outputs=ask&sessions=all`]);
    expect(conversation).toHaveTextContent(/Add the Conversation tab\..*Reading lane-view\.tsx first\..*grep.*bash/);
  });

  it("shows only the new session's entries once the lane's terminal switched sessions, though some are in both", async () => {
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
    const view = watchIntersections();
    const window = { more: false, state: "idle" } as const;
    const reads = servePaged(
      (): LaneConversationReply => ({ ok: true, conversation: { entries: [], more: false, state: null } }),
      { ok: true, conversation: { ...window, session: "s1", entries: [plan, search], more: true, older: 2048 } },
      { ok: true, conversation: { ...window, session: "s2", entries: [] } },
      { ok: true, conversation: { ...window, session: "s3", entries: [plan, build] } },
    );
    const { queryClient } = renderConversation();
    const conversation = await screen.findByRole("region", { name: "Conversation of ap-7-1" });
    expect(await within(conversation).findByText("grep")).toBeInTheDocument();

    await act(() => queryClient.refetchQueries());
    await waitFor(() => expect(within(conversation).queryByText("grep")).toBeNull());
    await act(() => queryClient.refetchQueries());
    expect(await within(conversation).findByText("bash")).toBeInTheDocument();
    expect(within(conversation).queryByText("grep")).toBeNull();
    // The offset of the first session's older entries means nothing in the new one's file.
    act(() => view.see());
    expect(reads.filter((path) => path.includes("?before="))).toEqual([]);
  });

  it("leads back into the sessions the lane had open before, with a line where another one starts, and goes on in its own", async () => {
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
    const view = watchIntersections();
    const window = { more: true, state: "running", session: "b2", visit: 1, older: 9000, olderVisit: 0 } as const;
    const unfinished: LaneConversationEntry = { kind: "tool", id: "t9", name: "deploy", output: null };
    const later: LaneConversationEntry = { kind: "user", id: "u9", text: "Go on here" };
    const reads = servePaged(
      (): LaneConversationReply => ({
        ok: true, conversation: { entries: [plan, unfinished], more: false, state: null, session: "a1", visit: 0 },
      }),
      { ok: true, conversation: { ...window, entries: [] } },
      { ok: true, conversation: { ...window, entries: [later] } },
    );
    const { queryClient } = renderConversation();
    const conversation = await screen.findByRole("region", { name: "Conversation of ap-7-1" });
    await waitFor(() => expect(within(conversation).queryByText(t.loading)).toBeNull());
    await act(async () => {});
    act(() => view.see());
    // Nothing said in the new session yet: the line ends what was said before it, whose call no longer runs.
    expect(await within(conversation).findByText("deploy")).toBeInTheDocument();
    expect(within(conversation).getAllByText("Another session starts here")).toHaveLength(1);
    expect(within(conversation).queryByText("Running")).toBeNull();
    expect(reads.filter((path) => path.includes("?before="))).toEqual([`${PATH}?before=9000&visit=0&outputs=ask&sessions=all`]);

    // Its first message comes after the line, and what was read before stays.
    await act(() => queryClient.refetchQueries());
    expect(await within(conversation).findByText("Go on here")).toBeInTheDocument();
    expect(conversation).toHaveTextContent(/deploy.*Another session starts here.*Go on here/);
    expect(within(conversation).getAllByText("Another session starts here")).toHaveLength(1);
    expect(reads.filter((path) => path.includes("?before="))).toHaveLength(1);
  });

  it("reads earlier pages by itself, one at a time, while the entries do not fill the view, though no more is said", async () => {
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
    // A view 400px high, and 100px for each entry it shows: four fit without scrolling.
    const height = vi.spyOn(Element.prototype, "clientHeight", "get").mockImplementation(function (this: Element) {
      return this.getAttribute("role") === "region" ? 400 : 0;
    });
    const content = vi.spyOn(Element.prototype, "scrollHeight", "get").mockImplementation(function (this: Element) {
      return this.getAttribute("role") === "region" ? 100 * (this.textContent?.match(/Entry \d/g)?.length ?? 0) : 0;
    });
    onTestFinished(() => {
      height.mockRestore();
      content.mockRestore();
    });
    const entry = (n: number): LaneConversationEntry => ({ kind: "user", id: `u${n}`, text: `Entry ${n}` });
    const answers: ((reply: LaneConversationReply) => void)[] = [];
    const reads = servePaged(
      () => new Promise((resolve) => { answers.push(resolve); }),
      { ok: true, conversation: { entries: [entry(5), entry(6)], more: false, older: 4096, state: "idle" } },
    );
    renderConversation();
    const conversation = await screen.findByRole("region", { name: "Conversation of ap-7-1" });
    await waitFor(() => expect(reads).toEqual([`${PATH}?after=0&outputs=ask&sessions=all`, `${PATH}?before=4096&outputs=ask&sessions=all`]));
    // The next page waits for this one.
    await act(async () => {});
    expect(reads).toHaveLength(2);

    await act(async () => answers[0]!({ ok: true, conversation: { entries: [entry(3), entry(4)], more: false, older: 2048, state: null } }));
    await waitFor(() => expect(reads).toEqual([`${PATH}?after=0&outputs=ask&sessions=all`, `${PATH}?before=4096&outputs=ask&sessions=all`, `${PATH}?before=2048&outputs=ask&sessions=all`]));

    // Six entries overflow the view: the rest waits for the owner to scroll up to them.
    await act(async () => answers[1]!({ ok: true, conversation: { entries: [entry(1), entry(2)], more: true, older: 1024, state: null } }));
    expect(await within(conversation).findByText("Entry 1")).toBeVisible();
    await act(async () => {});
    expect(conversation).toHaveTextContent(/Entry 1.*Entry 2.*Entry 3.*Entry 4.*Entry 5.*Entry 6/);
    expect(reads.filter((path) => path.includes("?before="))).toHaveLength(2);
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

  it("keeps a call without a result running after a user's message, until a message of the agent follows it", async () => {
    // The lane receives the owner's message while its call runs, and its agent reads it once the call ends.
    const received: LaneConversationEntry = { kind: "user", id: "u2", text: "Check the tests too." };
    const read: LaneConversationEntry = { kind: "assistant", id: "a2", text: "Checking the tests next." };
    serve(windowOf(brief, plan, build, received), windowOf(brief, plan, build, received, read));
    const { queryClient } = renderConversation();
    const conversation = await screen.findByRole("region", { name: "Conversation of ap-7-1" });
    expect((await within(conversation).findByText("bash")).closest("p")).toHaveTextContent(`${t.tool} bash ${t.toolRunning}`);
    expect(within(conversation).queryByText(t.working)).toBeNull();

    await act(() => queryClient.refetchQueries());
    expect(await within(conversation).findByText(read.text)).toBeVisible();
    expect(within(conversation).getByText("bash").closest("p")).toHaveTextContent(`${t.tool} bash ${t.toolNoResult}`);
  });

  it("shows a tool call's title on its card between the tool's name and its status, and a call without one by its name alone", async () => {
    const reading: LaneConversationEntry = {
      kind: "tool",
      id: "t7",
      name: "read",
      title: "src/components/lane-view.tsx",
      output: "export function LaneView",
    };
    serve(windowOf(brief, reading, search));
    renderConversation();
    const conversation = await screen.findByRole("region", { name: "Conversation of ap-7-1" });
    const title = await within(conversation).findByText("src/components/lane-view.tsx");
    // The header cuts the title to one line, so the whole of it shows on hover.
    expect(title).toHaveAttribute("title", "src/components/lane-view.tsx");
    expect(title.closest("summary")).toHaveTextContent(`${t.tool} read src/components/lane-view.tsx ${t.toolDone}`);
    expect(within(conversation).getByText("grep").closest("summary")).toHaveTextContent(`${t.tool} grep ${t.toolDone}`);
  });

  it("shows consecutive calls of one tool as rows of their own, with a thought between them in its place", async () => {
    const read = (id: string, file: string): LaneConversationEntry => ({
      kind: "tool",
      id,
      name: "read",
      title: `src/components/${file}`,
      output: `The contents of ${file}`,
    });
    // How long the agent thought shows in its place between the calls.
    const glanced: LaneConversationEntry = { kind: "thinking", id: "h1", ms: 20 };
    serve(
      windowOf(
        brief,
        plan,
        read("t10", "lane-view.tsx"),
        read("t11", "lane-dag.tsx"),
        glanced,
        read("t12", "lane-conversation.tsx"),
        search,
      ),
    );
    renderConversation();
    const conversation = await screen.findByRole("region", { name: "Conversation of ap-7-1" });
    await within(conversation).findByText("src/components/lane-view.tsx");
    // Each of the two reads before the thought is a row of its own, with its own title.
    expect(within(conversation).queryByRole("button", { name: /\d+ calls/ })).toBeNull();
    for (const file of ["lane-view.tsx", "lane-dag.tsx"]) {
      expect(
        within(conversation).getByText(`src/components/${file}`).closest("summary"),
      ).toHaveTextContent(`${t.tool} read src/components/${file} ${t.toolDone}`);
    }
    // The thought shows in its place, then the read after it is a row of its own, then the grep call.
    expect(within(conversation).getByText(t.thought("20ms"))).toBeVisible();
    expect(within(conversation).getAllByText("read")).toHaveLength(3);
    expect(
      within(conversation).getByText("src/components/lane-conversation.tsx").closest("summary"),
    ).toHaveTextContent(`${t.tool} read src/components/lane-conversation.tsx ${t.toolDone}`);
    expect(within(conversation).getByText("grep").closest("summary")).toHaveTextContent(`${t.tool} grep ${t.toolDone}`);
    expect(conversation).toHaveTextContent(/lane-view\.tsx.*lane-dag\.tsx.*Thought: 20ms.*lane-conversation\.tsx.*grep/);
  });

  it("shows each call of the eval tool as its own row, as every call has its own title", async () => {
    const entries: LaneConversationEntry[] = [1, 2, 3].map((n) => ({
      kind: "tool" as const,
      id: `e${n}`,
      name: "eval",
      title: `step ${n}`,
      output: `Output ${n}`,
    }));
    serve(windowOf(brief, plan, ...entries));
    renderConversation();
    const conversation = await screen.findByRole("region", { name: "Conversation of ap-7-1" });
    await within(conversation).findByText("step 1");
    expect(within(conversation).queryByRole("button", { name: /\d+ calls/ })).toBeNull();
    for (const title of ["step 1", "step 2", "step 3"]) {
      expect(within(conversation).getAllByText(title)).toHaveLength(1);
      expect(within(conversation).getByText(title).closest("summary")).toHaveTextContent(
        `${t.tool} eval ${title} ${t.toolDone}`,
      );
    }
    expect(conversation).toHaveTextContent(/step 1.*step 2.*step 3/);
  });

  it("shows every thought in order when each call of one tool follows a thought, as a session writes them", async () => {
    const entries: LaneConversationEntry[] = [1, 2, 3].flatMap((n) => [
      { kind: "thinking" as const, id: `h${n}`, ms: n * 1_000 },
      { kind: "tool" as const, id: `e${n}`, name: "eval", title: `step ${n}`, output: `Output ${n}` },
    ]);
    serve(windowOf(brief, plan, ...entries));
    renderConversation();
    const conversation = await screen.findByRole("region", { name: "Conversation of ap-7-1" });
    await within(conversation).findByText(t.thought("1.0s"));
    for (const seconds of ["1.0s", "2.0s", "3.0s"]) {
      expect(within(conversation).getByText(t.thought(seconds))).toBeVisible();
    }
    // Each call is a row with its thought before it.
    expect(conversation).toHaveTextContent(
      /Thought: 1\.0s.*step 1.*Thought: 2\.0s.*step 2.*Thought: 3\.0s.*step 3/,
    );
  });

  it("shows consecutive calls of one tool as rows of their own, and tints the one that failed", async () => {
    const edits: LaneConversationEntry[] = [
      { kind: "tool", id: "t13", name: "edit", title: "src/a.ts", output: "Edited." },
      { kind: "tool", id: "t14", name: "edit", title: "src/b.ts", output: "No match for the text to replace.", failed: true },
      { kind: "tool", id: "t15", name: "edit", title: "src/c.ts", output: "Edited." },
    ];
    serve(windowOf(brief, plan, ...edits));
    renderConversation();
    const conversation = await screen.findByRole("region", { name: "Conversation of ap-7-1" });
    await within(conversation).findByText("src/a.ts");
    expect(within(conversation).queryByRole("button", { name: /\d+ calls/ })).toBeNull();
    expect(within(conversation).getAllByText("edit")).toHaveLength(3);
    for (const file of ["src/a.ts", "src/c.ts"]) {
      const row = within(conversation).getByText(file).closest("summary")!;
      expect(row).toHaveTextContent(`${t.tool} edit ${file} ${t.toolDone}`);
      expect(row).not.toHaveClass("bg-destructive/10");
    }
    const failed = within(conversation).getByText("src/b.ts").closest("summary")!;
    expect(failed).toHaveTextContent(`${t.tool} edit src/b.ts ${t.toolFailed}`);
    expect(failed).toHaveClass("bg-destructive/10");
    const output = within(failed.closest("details")!).getByText("No match for the text to replace.");
    fireEvent.click(failed);
    expect(output).toBeVisible();
  });

  it("shows a running call's card open with what it wrote so far in a box of its own, and folds the card once the call ends", async () => {
    // Only the poll's interval is fake, so that the conversation is read again only as the test asks.
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
    const running: LaneConversationEntry = { ...build, progress: "Running 12 tests" };
    serve(windowOf(brief, plan, running), windowOf(brief, plan, { ...build, output: "Running 12 tests\n12 passed" }));
    const { queryClient } = renderConversation();
    const conversation = await screen.findByRole("region", { name: "Conversation of ap-7-1" });
    const progress = await within(conversation).findByText("Running 12 tests");
    expect(progress.closest("details")).toHaveAttribute("open");
    expect(progress).toBeVisible();
    // The output scrolls in a box of fixed height rather than growing the conversation.
    expect(progress).toHaveClass("max-h-48", "overflow-y-auto");
    expect(within(conversation).getByText("bash").closest("summary")).toHaveTextContent(`${t.tool} bash ${t.toolRunning}`);

    await act(() => queryClient.refetchQueries());
    const output = await within(conversation).findByText(/12 passed/);
    expect(output.closest("details")).not.toHaveAttribute("open");
    expect(output).not.toBeVisible();
    const header = within(conversation).getByText("bash").closest("summary")!;
    expect(header).toHaveTextContent(`${t.tool} bash ${t.toolDone}`);

    // Opened once the call ended, the output runs at its full length in the conversation's own scroll.
    fireEvent.click(header);
    expect(output).toBeVisible();
    expect(output).not.toHaveClass("max-h-48");
    expect(output).not.toHaveClass("overflow-y-auto");
  });

  it("keeps a card as the owner left it, whatever its call does after", async () => {
    // Only the poll's interval is fake, so that the conversation is read again only as the test asks.
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
    const running: LaneConversationEntry = { ...build, progress: "Running 12 tests" };
    serve(
      windowOf(brief, plan, search, running),
      windowOf(brief, plan, search, { ...running, progress: "Running 12 tests\n3 passed" }),
      windowOf(brief, plan, search, { ...build, output: "Running 12 tests\n12 passed" }),
    );
    const { queryClient } = renderConversation();
    const conversation = await screen.findByRole("region", { name: "Conversation of ap-7-1" });
    const progress = await within(conversation).findByText("Running 12 tests");
    const found = within(conversation).getByText("src/components/lane-view.tsx:42: export function LaneView");
    const header = (name: string) => within(conversation).getByText(name).closest("summary")!;
    // The owner opens the finished search's card, and closes the running build's.
    fireEvent.click(header("grep"));
    fireEvent.click(header("bash"));
    expect(found).toBeVisible();
    expect(progress).not.toBeVisible();

    // The build wrote more: its card stays closed, and the search's stays open.
    await act(() => queryClient.refetchQueries());
    expect(await within(conversation).findByText(/3 passed/)).not.toBeVisible();
    expect(found).toBeVisible();

    // Opened again by the owner, the build's card stays open once its call ended.
    fireEvent.click(header("bash"));
    expect(within(conversation).getByText(/3 passed/)).toBeVisible();
    await act(() => queryClient.refetchQueries());
    expect(await within(conversation).findByText(/12 passed/)).toBeVisible();
    expect(header("bash")).toHaveTextContent(`${t.tool} bash ${t.toolDone}`);
  });

  it("keeps a running call's box at its newest line as the output grows, but not while the owner scrolled it up", async () => {
    // Only the poll's interval is fake, so that the conversation is read again only as the test asks.
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
    const writing = (lines: number): LaneConversationEntry => ({
      ...build,
      progress: Array.from({ length: lines }, (_, line) => `line ${line + 1}`).join("\n"),
    });
    serve(...[1, 2, 3, 4].map((lines) => windowOf(brief, plan, writing(lines))));
    const { queryClient } = renderConversation();
    const box = await screen.findByText("line 1");
    // jsdom lays nothing out: the box shows 100px of the 300px its output takes, so it scrolls 200px at most.
    let top = 0;
    Object.defineProperties(box, {
      clientHeight: { configurable: true, get: () => 100 },
      scrollHeight: { configurable: true, get: () => 300 },
      scrollTop: {
        configurable: true,
        get: () => top,
        set: (value: number) => {
          top = Math.max(0, Math.min(value, 200));
        },
      },
    });
    await act(() => queryClient.refetchQueries());
    expect(await screen.findByText(/line 2/)).toBe(box);
    expect(top).toBe(200);

    // Scrolled up by the owner, the box stays where they put it as the output grows.
    top = 50;
    fireEvent.scroll(box);
    await act(() => queryClient.refetchQueries());
    expect(await screen.findByText(/line 3/)).toBe(box);
    expect(top).toBe(50);

    // Scrolled back near its end, it follows the output again.
    top = 180;
    fireEvent.scroll(box);
    await act(() => queryClient.refetchQueries());
    expect(await screen.findByText(/line 4/)).toBe(box);
    expect(top).toBe(200);
  });

  it("pins the to-do list of the lane's newest todo call outside the conversation's scroll, each to-do with its status", async () => {
    const updated: LaneConversationEntry = {
      kind: "tool",
      id: "t9",
      name: "todo",
      output: [
        "Overall: 2/4 done, 2 open.",
        'Active phase 2/2 "Build" (1/3).',
        "  Survey:",
        "    - [X] Read lane-view.tsx",
        "  Build:",
        "    - [ ] Add the Conversation tab (in progress)",
        "    - [ ] Test the tab",
        "    - [ ] Fold the tab on a phone (dropped)",
      ].join("\n"),
    };
    serve(windowOf(brief, planned, plan, updated, search));
    renderConversation();
    const todos = await screen.findByRole("region", { name: t.todosLabel });
    expect(screen.getByRole("region", { name: "Conversation of ap-7-1" })).not.toContainElement(todos);
    // The dropped to-do counts as done, as omo counts it.
    expect(within(todos).getByText(t.todosCount(2, 4))).toBeVisible();
    const todo = (text: string) => within(todos).getByText(text).closest("li");
    expect(todo("Read lane-view.tsx")).toHaveTextContent(`${t.todoCompleted} Read lane-view.tsx`);
    expect(todo("Add the Conversation tab")).toHaveTextContent(`${t.todoInProgress} Add the Conversation tab`);
    expect(todo("Test the tab")).toHaveTextContent(`${t.todoPending} Test the tab`);
    expect(todo("Fold the tab on a phone")).toHaveTextContent(`${t.todoDropped} Fold the tab on a phone`);
    expect(within(todos).getAllByRole("listitem")).toHaveLength(4);
    // Each phase under its name, as the list has more than one; from `md` up it always shows, without a toggle.
    expect(within(todos).getByText("Survey")).toBeVisible();
    expect(within(todos).getByText("Build")).toBeVisible();
    expect(within(todos).queryByRole("button")).toBeNull();
  });

  it("pins no to-do list until the lane's agent shows one", async () => {
    serve(windowOf(brief, plan, search), windowOf(brief, plan, search, planned));
    const { queryClient } = renderConversation();
    const conversation = await screen.findByRole("region", { name: "Conversation of ap-7-1" });
    expect(await within(conversation).findByText("grep")).toBeVisible();
    expect(screen.queryByRole("region", { name: t.todosLabel })).toBeNull();

    await act(() => queryClient.refetchQueries());
    const todos = await screen.findByRole("region", { name: t.todosLabel });
    expect(within(todos).getByText("Read lane-view.tsx").closest("li")).toHaveTextContent(
      `${t.todoInProgress} Read lane-view.tsx`,
    );
    // A list of one phase goes without its name.
    expect(within(todos).queryByText("Survey")).toBeNull();
  });

  it("pins the to-do list of the newest read when an earlier read's entries came back under other ids", async () => {
    const todoList = (done: boolean) =>
      [
        `Overall: ${done ? 1 : 0}/2 done, ${done ? 1 : 2} open.`,
        'Active phase 1/1 "Survey" (0/2).',
        "  Survey:",
        `    - [${done ? "X" : " "}] Read lane-view.tsx${done ? "" : " (in progress)"}`,
        `    - [ ] Add the Conversation tab${done ? " (in progress)" : ""}`,
      ].join("\n");
    const older: LaneConversationEntry = { kind: "tool", id: "t8", name: "todo", output: todoList(false) };
    const newer: LaneConversationEntry = { kind: "tool", id: "t9", name: "todo", output: todoList(true) };
    // The runner ids the entries of a file read by their offset, not by occurrence as in a live read: the same entries
    // come back under other ids, and merged they follow the live copies, behind the entries the third read adds.
    const fromFile = [brief, plan, older].map((entry) => ({ ...entry, id: `${entry.id}-file` }));
    const reads = serve(windowOf(brief, plan, older), windowOf(...fromFile), windowOf(brief, plan, older, newer));
    const { queryClient } = renderConversation();
    const first = await screen.findByRole("region", { name: t.todosLabel });
    expect(await within(first).findByText(t.todosCount(0, 2))).toBeVisible();

    await act(() => queryClient.refetchQueries());
    await waitFor(() => expect(reads).toHaveLength(2));
    expect(within(screen.getByRole("region", { name: t.todosLabel })).getByText(t.todosCount(0, 2))).toBeVisible();

    await act(() => queryClient.refetchQueries());
    await waitFor(() => expect(reads).toHaveLength(3));
    const todos = screen.getByRole("region", { name: t.todosLabel });
    expect(await within(todos).findByText(t.todosCount(1, 2))).toBeVisible();
    expect(within(todos).queryByText(t.todosCount(0, 2))).toBeNull();
  });

  it("says that the session works after the entries while no call of it runs and no message is being written", async () => {
    // The agent thinks after its search: the session works, and nothing else on screen says so.
    serve(windowOf(brief, plan, search), windowOf(brief, plan, search, build));
    const { queryClient } = renderConversation();
    const conversation = await screen.findByRole("region", { name: "Conversation of ap-7-1" });
    expect(await within(conversation).findByText(t.working)).toHaveAttribute("role", "status");
    expect(conversation).toHaveTextContent(new RegExp(`grep.*${t.working}$`));

    // A call that runs says so on its card.
    await act(() => queryClient.refetchQueries());
    expect((await within(conversation).findByText("bash")).closest("p")).toHaveTextContent(`${t.tool} bash ${t.toolRunning}`);
    expect(within(conversation).queryByText(t.working)).toBeNull();
  });

  it("says nothing of the session working while it is idle, writes a message, or the lane waits on a prompt", async () => {
    serve({ ok: true, conversation: { entries: [brief, plan], more: false, state: "idle" } });
    const first = renderConversation();
    expect(await screen.findByText(brief.text)).toBeVisible();
    expect(screen.queryByText(t.working)).toBeNull();
    first.unmount();

    // The message being written shows that the session works.
    serveStream(streamed(3, "Writing the tab now", brief));
    const second = renderConversation();
    expect(await screen.findByText("Writing the tab now")).toBeVisible();
    expect(screen.queryByText(t.working)).toBeNull();
    second.unmount();

    // The hint to answer the prompt says what the lane waits on.
    serve(windowOf(brief));
    renderConversation({ asking: true });
    expect(await screen.findByText(brief.text)).toBeVisible();
    expect(screen.getByText(t.askingHint)).toBeVisible();
    expect(screen.queryByText(t.working)).toBeNull();
  });

  it("shows how long the agent thought before a message as a muted line of its own, before the message's text and calls", async () => {
    const pondered: LaneConversationEntry = { kind: "thinking", id: "h1", ms: 1_234 };
    const glanced: LaneConversationEntry = { kind: "thinking", id: "h2", ms: 20 };
    serve(windowOf(brief, pondered, plan, search, glanced, build));
    renderConversation();
    const conversation = await screen.findByRole("region", { name: "Conversation of ap-7-1" });
    const line = await within(conversation).findByText(t.thought("1.2s"));
    expect(line).toHaveClass("text-xs", "text-muted-foreground");
    expect(within(conversation).getByText(t.thought("20ms"))).toBeVisible();
    expect(conversation).toHaveTextContent(
      /Add the Conversation tab\..*Thought: 1\.2s.*Reading lane-view\.tsx first\..*grep.*Thought: 20ms.*bash/,
    );
  });

  it("counts how long the agent has thought so far in the working line's place while it thinks, until its thought shows", async () => {
    // The clock is fake, as is the poll's interval, so that the count goes on only as the test moves the time.
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval", "Date"] });
    const thought: LaneConversationEntry = { kind: "thinking", id: "h1", ms: 3_400 };
    let answer: (reply: LaneConversationReply) => void = () => {};
    serveStream(thinkingWindow(3, 1_200, brief, plan, search), new Promise((resolve) => (answer = resolve)));
    renderConversation();
    const conversation = await screen.findByRole("region", { name: "Conversation of ap-7-1" });
    const line = await within(conversation).findByRole("timer");
    expect(line).toHaveTextContent(t.thinking("1.2s"));
    expect(conversation).toHaveTextContent(/grep.*Thinking… 1\.2s$/);
    expect(within(conversation).queryByText(t.working)).toBeNull();

    await act(() => vi.advanceTimersByTimeAsync(2_000));
    expect(line).toHaveTextContent(t.thinking("3.2s"));

    // Its message ended in a call: the line goes, and how long it thought shows before the call.
    await act(async () => answer(streamed(4, undefined, brief, plan, search, thought, build)));
    expect(await within(conversation).findByText(t.thought("3.4s"))).toBeVisible();
    expect(within(conversation).queryByRole("timer")).toBeNull();
    expect(conversation).toHaveTextContent(/grep.*Thought: 3\.4s.*bash/);
  });

  it("keeps the agent's thinking in its own place before the message it writes, until the message's entries replace both", async () => {
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval", "Date"] });
    const thought: LaneConversationEntry = { kind: "thinking", id: "h1", ms: 3_400 };
    const written: LaneConversationEntry = { kind: "assistant", id: "a2", text: "Writing the tab now." };
    /** A window read once the agent no longer thinks, `liveThought` in, with the text written so far, `live`. */
    const frozen = (version: number, live: string | undefined, ...entries: LaneConversationEntry[]): LaneConversationReply => ({
      ok: true,
      conversation: { version, ...(live === undefined ? {} : { live }), liveThought: 3_400, entries, more: false, state: "running" },
    });
    const replies: ((reply: LaneConversationReply) => void)[] = [];
    const next = () => new Promise<LaneConversationReply>((resolve) => replies.push(resolve));
    serveStream(thinkingWindow(3, 1_200, brief), next(), next(), next(), next(), next());
    renderConversation();
    const conversation = await screen.findByRole("region", { name: "Conversation of ap-7-1" });
    expect(await within(conversation).findByRole("timer")).toHaveTextContent(t.thinking("1.2s"));
    const once = (text: string) => expect(within(conversation).getAllByText(text)).toHaveLength(1);
    /** Answers read `index` a second on, as each answer starts the next read once it is newer than the last. */
    const answer = async (index: number, reply: LaneConversationReply) => {
      await act(() => vi.advanceTimersByTimeAsync(1_000));
      await act(async () => replies[index](reply));
    };

    // It no longer thinks and writes nothing yet: how long it thought shows in the line's place, and stays still.
    await answer(0, frozen(4, undefined, brief));
    expect(await within(conversation).findByText(t.thought("3.4s"))).toBeVisible();
    expect(within(conversation).queryByRole("timer")).toBeNull();
    expect(within(conversation).queryByText(t.working)).toBeNull();
    await act(() => vi.advanceTimersByTimeAsync(2_000));
    once(t.thought("3.4s"));

    // Its message comes under it as it is written.
    for (const [index, live] of [[1, "Writing the"], [2, "Writing the tab"]] as const) {
      await answer(index, frozen(4 + index, live, brief));
      expect(await within(conversation).findByText(live)).toBeVisible();
      once(t.thought("3.4s"));
      expect(conversation).toHaveTextContent(new RegExp(`Add the Conversation tab\\..*Thought: 3\\.4s.*${live}$`));
    }

    // Its entries replace both at once, in the same order.
    await answer(3, streamed(7, undefined, brief, thought, written));
    expect(await within(conversation).findByText(written.text)).toBeVisible();
    once(t.thought("3.4s"));
    expect(within(conversation).queryByText("Writing the tab")).toBeNull();
    expect(conversation).toHaveTextContent(/Add the Conversation tab\..*Thought: 3\.4s.*Writing the tab now\./);

    // The next message, which did not think, carries none of it.
    await answer(4, streamed(8, "Done.", brief, thought, written));
    expect(await within(conversation).findByText("Done.")).toBeVisible();
    once(t.thought("3.4s"));
    expect(conversation).toHaveTextContent(/Thought: 3\.4s.*Writing the tab now\.Done\.$/);
    expect(within(conversation).queryByText(t.working)).toBeNull();
  });

  it("shows how long the agent thought before the message it writes from a first read that finds it writing", async () => {
    serveStream({
      ok: true,
      conversation: { version: 3, live: "Writing the tab", liveThought: 20, entries: [], more: false, state: "running" },
    });
    renderConversation();
    const conversation = await screen.findByRole("region", { name: "Conversation of ap-7-1" });
    expect(await within(conversation).findByText("Writing the tab")).toBeVisible();
    expect(conversation).toHaveTextContent(/^Thought: 20msWriting the tab$/);
    expect(within(conversation).queryByRole("timer")).toBeNull();
  });

  it("says nothing of the agent thinking in a closed lane's conversation or once a read failed", async () => {
    serve(thinkingWindow(3, 1_200, brief, plan));
    const first = renderClosedConversation();
    expect(await screen.findByText(brief.text)).toBeVisible();
    expect(screen.queryByRole("timer")).toBeNull();
    first.unmount();

    serveStream(thinkingWindow(3, 1_200, brief, plan), () => new Response("proxy failed", { status: 500 }));
    renderConversation();
    expect(await screen.findByRole("alert")).toHaveTextContent(t.failed("proxy failed"));
    expect(screen.getByText(brief.text)).toBeVisible();
    expect(screen.queryByRole("timer")).toBeNull();
  });

  it("folds what the agent thought under its line, and unfolds it as Markdown in the line's muted print", async () => {
    const heading = "Checking the tab's layout";
    const pondered: LaneConversationEntry = {
      kind: "thinking",
      id: "h1",
      ms: 1_234,
      text: `**${heading}**\n\nThe tab should list the calls in order.`,
    };
    serve(windowOf(brief, pondered, plan));
    renderConversation();
    const conversation = await screen.findByRole("region", { name: "Conversation of ap-7-1" });
    const header = (await within(conversation).findByText(t.thought("1.2s"))).closest("summary")!;
    const thought = header.closest("details")!;
    // Markdown, so the heading the model gave is bold rather than starred.
    const shown = await within(thought).findByText(heading, { selector: "strong" });
    expect(thought).not.toHaveAttribute("open");
    expect(shown).not.toBeVisible();

    fireEvent.click(header);
    expect(thought).toHaveAttribute("open");
    expect(shown).toBeVisible();
    expect(within(thought).getByText("The tab should list the calls in order.")).toBeVisible();
    expect(within(thought).queryByText(/\*\*/)).toBeNull();
    // In the line's small, muted print, and whole.
    expect(shown.closest(".bg-muted")).toHaveClass("text-xs", "text-muted-foreground");
    expect(within(thought).queryByText(t.truncated)).toBeNull();

    fireEvent.click(header);
    expect(thought).not.toHaveAttribute("open");
    expect(shown).not.toBeVisible();
  });

  it("shows a thought without a text as its muted line alone, with nothing to unfold", async () => {
    // A model that gives no text of its thinking, or an empty one with only its signature.
    const glanced: LaneConversationEntry = { kind: "thinking", id: "h1", ms: 20 };
    const signed: LaneConversationEntry = { kind: "thinking", id: "h2", ms: 1_234, text: "" };
    serve(windowOf(brief, glanced, plan, signed, search));
    renderConversation();
    const conversation = await screen.findByRole("region", { name: "Conversation of ap-7-1" });
    await within(conversation).findByText(t.thought("20ms"));
    for (const duration of ["20ms", "1.2s"]) {
      const line = within(conversation).getByText(t.thought(duration));
      expect(line.tagName).toBe("P");
      expect(line.closest("details")).toBeNull();
    }
  });

  it("keeps what the agent thinks unfolded as it grows, while its counting line counts the time alone", async () => {
    // The clock is fake, as is the poll's interval, so that the count goes on only as the test moves the time.
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval", "Date"] });
    const sofar = "Reading the brief first.";
    const more = "Reading the brief first. The tab goes beside the terminal.";
    let answer: (reply: LaneConversationReply) => void = () => {};
    serveStream(thinkingAbout(3, 1_200, sofar, brief), new Promise((resolve) => (answer = resolve)));
    renderConversation();
    const conversation = await screen.findByRole("region", { name: "Conversation of ap-7-1" });
    const line = await within(conversation).findByRole("timer");
    expect(line).toHaveTextContent(/^Thinking… 1\.2s$/);
    const thought = await within(conversation).findByText(sofar, { selector: "p" });
    expect(thought).not.toBeVisible();
    fireEvent.click(line.closest("summary")!);
    expect(thought).toBeVisible();
    // It is no live region of its own as it grows.
    expect(line.closest("details")!.querySelector("[aria-live]")).toBeNull();

    await act(() => vi.advanceTimersByTimeAsync(1_000));
    await act(async () => answer(thinkingAbout(4, 2_400, more, brief)));
    expect(await within(conversation).findByText(more, { selector: "p" })).toBeVisible();
    expect(within(conversation).queryByText(sofar, { selector: "p" })).toBeNull();
    expect(within(conversation).getByRole("timer")).toHaveTextContent(/^Thinking… 2\.4s$/);
  });

  it("keeps a thought unfolded from thinking through its line and its entry, and starts the next folded", async () => {
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval", "Date"] });
    const text = "The brief asks for a tab beside the terminal.";
    const thought: LaneConversationEntry = { kind: "thinking", id: "h1", ms: 3_400, text };
    const written: LaneConversationEntry = { kind: "assistant", id: "a2", text: "Writing the tab now." };
    const replies: ((reply: LaneConversationReply) => void)[] = [];
    const next = () => new Promise<LaneConversationReply>((resolve) => replies.push(resolve));
    serveStream(thinkingAbout(3, 1_200, text, brief), next(), next(), next());
    renderConversation();
    const conversation = await screen.findByRole("region", { name: "Conversation of ap-7-1" });
    /** Answers read `index` a second on, as each answer starts the next read once it is newer than the last. */
    const answer = async (index: number, reply: LaneConversationReply) => {
      await act(() => vi.advanceTimersByTimeAsync(1_000));
      await act(async () => replies[index](reply));
    };
    const unfolded = () => within(conversation).getByText(text, { selector: "p" });

    // The owner unfolds what it thinks.
    fireEvent.click((await within(conversation).findByRole("timer")).closest("summary")!);
    expect(await within(conversation).findByText(text, { selector: "p" })).toBeVisible();

    // It no longer thinks: its thought shows in the line's place, still unfolded.
    await answer(0, {
      ok: true,
      conversation: {
        version: 4,
        liveThought: 3_400,
        thinkingText: text,
        entries: [brief],
        more: false,
        state: "running",
      },
    });
    expect(await within(conversation).findByText(t.thought("3.4s"))).toBeVisible();
    expect(within(conversation).queryByRole("timer")).toBeNull();
    expect(unfolded()).toBeVisible();

    // Its entry replaces it, still unfolded, before the message it wrote.
    await answer(1, streamed(5, undefined, brief, thought, written));
    expect(await within(conversation).findByText(written.text)).toBeVisible();
    expect(within(conversation).getAllByText(t.thought("3.4s"))).toHaveLength(1);
    expect(unfolded()).toBeVisible();
    expect(conversation).toHaveTextContent(/Thought: 3\.4s.*a tab beside the terminal\..*Writing the tab now\./);

    // The next message's thought starts folded, and the one before stays unfolded.
    await answer(2, thinkingAbout(6, 500, "Checking the tests next.", brief, thought, written));
    const line = await within(conversation).findByRole("timer");
    expect(line.closest("details")).not.toHaveAttribute("open");
    expect(await within(conversation).findByText("Checking the tests next.", { selector: "p" })).not.toBeVisible();
    expect(unfolded()).toBeVisible();
  });

  it("unfolds each of two thoughts in a row on its own, each a line of its own in its place", async () => {
    const before = "The brief asks for a tab.";
    const after = "The tab goes beside the terminal.";
    serve(
      windowOf(
        brief,
        { kind: "thinking", id: "h1", ms: 1_000, text: before },
        { kind: "thinking", id: "h2", ms: 2_000, text: after },
        plan,
      ),
    );
    renderConversation();
    const conversation = await screen.findByRole("region", { name: "Conversation of ap-7-1" });
    const first = await within(conversation).findByText(before, { selector: "p" });
    const second = await within(conversation).findByText(after, { selector: "p" });
    const header = (duration: string) => within(conversation).getByText(t.thought(duration)).closest("summary")!;
    expect(conversation).toHaveTextContent(
      /Thought: 1\.0s.*The brief asks for a tab\..*Thought: 2\.0s.*The tab goes beside the terminal\..*Reading/,
    );

    fireEvent.click(header("1.0s"));
    expect(first).toBeVisible();
    expect(second).not.toBeVisible();
    fireEvent.click(header("2.0s"));
    expect(first).toBeVisible();
    expect(second).toBeVisible();
    fireEvent.click(header("1.0s"));
    expect(first).not.toBeVisible();
    expect(second).toBeVisible();
  });

  it("says under an unfolded thought that the runner cut what the agent thought", async () => {
    const cut: LaneConversationEntry = {
      kind: "thinking",
      id: "h1",
      ms: 1_234,
      text: "The tab should list",
      truncated: true,
    };
    serve(windowOf(brief, cut, plan));
    renderConversation();
    const conversation = await screen.findByRole("region", { name: "Conversation of ap-7-1" });
    const header = (await within(conversation).findByText(t.thought("1.2s"))).closest("summary")!;
    const thought = header.closest("details")!;
    const text = await within(thought).findByText("The tab should list", { selector: "p" });
    const note = within(thought).getByText(t.truncated);
    expect(note).not.toBeVisible();
    fireEvent.click(header);
    expect(text).toBeVisible();
    expect(note).toBeVisible();
  });

  it("says what an open lane does while its conversation holds nothing: that it opens, works, or has no messages yet", async () => {
    serve(windowOf());
    const first = renderConversation({ working: false, opening: true });
    expect(await screen.findByText(t.emptyOpening)).toHaveAttribute("role", "status");
    first.unmount();

    const second = renderConversation();
    expect(await screen.findByText(t.emptyWorking)).toHaveAttribute("role", "status");
    second.unmount();

    renderConversation({ working: false });
    expect(await screen.findByText(t.empty)).toHaveAttribute("role", "status");
  });

  it("shows the session's status line over the conversation as icons and short text, renewed by the next read", async () => {
    const status: LaneSessionStatus = {
      cwd: "~/worktree/toodo-ap-7-1",
      model: "Claude Opus 5.5",
      thinking: "medium",
      context: { percent: 14.7036, tokens: 147_036, window: 1_000_000 },
      cost: 1.1119858,
      monitors: { count: 2, names: ["ci watch"] },
      background: { count: 0, names: [] },
      goal: "active",
    };
    const withStatus = (version: number, lineStatus: LaneSessionStatus): LaneConversationReply => ({
      ok: true,
      conversation: { version, status: lineStatus, entries: [brief], more: false, state: "running" },
    });
    let answer: (reply: LaneConversationReply) => void = () => {};
    serveStream(withStatus(3, status), new Promise((resolve) => (answer = resolve)));
    renderConversation();
    const line = await screen.findByRole("group", { name: t.status });
    expect(within(line).getByRole("img", { name: t.statusCwd("~/worktree/toodo-ap-7-1") })).toHaveTextContent(/^toodo-ap-7-1$/);
    expect(within(line).getByRole("img", { name: `${t.statusModel("Claude Opus 5.5")}, ${t.statusThinking("medium")}` }))
      .toHaveTextContent("Claude Opus 5.5 · medium");
    expect(within(line).getByRole("img", { name: t.statusContext("15%", "147K", "1M") })).toHaveTextContent(/^15%$/);
    expect(within(line).getByRole("img", { name: t.statusCost("$1.11") })).toHaveTextContent(/^\$1\.11$/);
    expect(within(line).getByRole("img", { name: t.statusGoal.active })).toBeVisible();
    expect(within(line).getByRole("button", { name: t.statusBackground(0) })).toHaveTextContent(/^0$/);
    // The monitors' button lists their names, and how many more omo counted without one.
    fireEvent.click(within(line).getByRole("button", { name: t.statusMonitors(2) }));
    const monitors = await screen.findByRole("dialog", { name: t.statusMonitors(2) });
    expect(monitors).toHaveTextContent("ci watch");
    expect(monitors).toHaveTextContent(t.statusUnnamed(1));

    await act(async () =>
      answer(withStatus(4, { ...status, cost: 2.5, monitors: { count: 0, names: [] }, goal: undefined })),
    );
    expect(await within(line).findByRole("img", { name: t.statusCost("$2.50") })).toBeVisible();
    expect(within(line).getByRole("button", { name: t.statusMonitors(0) })).toBeVisible();
    expect(within(line).queryByRole("img", { name: t.statusGoal.active })).toBeNull();
  });

  it("shows no status line without one from the runner, nor in a closed lane's conversation", async () => {
    const status: LaneSessionStatus = { monitors: { count: 0, names: [] }, background: { count: 0, names: [] } };
    serve(windowOf(brief));
    const first = renderConversation();
    expect(await screen.findByText(brief.text)).toBeVisible();
    expect(screen.queryByRole("group", { name: t.status })).toBeNull();
    first.unmount();

    serve({ ok: true, conversation: { status, entries: [brief], more: false, state: "idle" } });
    renderClosedConversation();
    expect(await screen.findByText(brief.text)).toBeVisible();
    expect(screen.queryByRole("group", { name: t.status })).toBeNull();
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
    await waitFor(() => expect(reads).toEqual([`${PATH}?after=0&outputs=ask&sessions=all`, `${PATH}?after=3&outputs=ask&sessions=all`]));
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
    await waitFor(() => expect(reads).toEqual([`${PATH}?after=0&outputs=ask&sessions=all`, `${PATH}?after=3&outputs=ask&sessions=all`, `${PATH}?after=4&outputs=ask&sessions=all`]));
    expect(within(conversation).queryByText("Reading lane-")).toBeNull();
    expect(within(conversation).getAllByText(brief.text)).toHaveLength(1);
  });

  it("waits the poll interval after a streaming read failed, then asks after the version it holds", async () => {
    // Only the poll's interval is fake: the reads and their renders still run on their own.
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
    const { reads } = serveStream(streamed(3, undefined, brief), () => new Response("proxy failed", { status: 500 }));
    renderConversation();
    expect(await screen.findByRole("alert")).toHaveTextContent(t.failed("proxy failed"));
    expect(reads).toEqual([`${PATH}?after=0&outputs=ask&sessions=all`, `${PATH}?after=3&outputs=ask&sessions=all`]);

    await act(() => vi.advanceTimersByTimeAsync(LANE_CONVERSATION_WORKING_POLL_MS - 1));
    expect(reads).toHaveLength(2);
    await act(() => vi.advanceTimersByTimeAsync(1));
    await waitFor(() => expect(reads).toEqual([`${PATH}?after=0&outputs=ask&sessions=all`, `${PATH}?after=3&outputs=ask&sessions=all`, `${PATH}?after=3&outputs=ask&sessions=all`]));
  });

  it("sends the owner's text with Enter, shows it as theirs until the lane's copy of it shows, and reads again at once", async () => {
    // Only the poll's interval is fake, so that the conversation is read again only as the send asks.
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
    // The supervisor types the owner's text into the lane as written, with no marker.
    const copy: LaneConversationEntry = { kind: "user", id: "u2", text: "Ship it" };
    const reads = serve(windowOf(brief), windowOf(brief), windowOf(brief, copy));
    const sends = answerSends({ ok: true, delivery: "delivered" });
    const { queryClient } = renderConversation();
    const conversation = await screen.findByRole("region", { name: "Conversation of ap-7-1" });
    await within(conversation).findByText(brief.text);
    const input = composerInput();
    const send = screen.getByRole("button", { name: t.send });
    expect(send).toHaveAttribute("aria-disabled", "true");

    fireEvent.input(input, { target: { textContent: "Ship it" } });
    expect(send).not.toHaveAttribute("aria-disabled", "true");
    fireEvent.keyDown(input, { key: "Enter" });
    await vi.waitFor(() => expect(reads).toHaveLength(2));
    expect(sends).toEqual([sentAs("Ship it")]);
    // The text left the input for a bubble of its own, which stays while the lane's copy of it has not come.
    expect(await within(conversation).findByText("Ship it")).toBeVisible();
    expect(input).toHaveTextContent("");
    expect(within(conversation).getByText(t.sending)).toBeVisible();
    expect(within(conversation).queryByText(t.notConfirmed)).toBeNull();

    await act(() => queryClient.refetchQueries());
    await waitFor(() => expect(reads).toHaveLength(3));
    // The lane's copy takes the bubble's place: the text shows once, as the owner's, and not as a system line.
    await waitFor(() => expect(within(conversation).getAllByText("Ship it")).toHaveLength(1));
    expect(within(conversation).getByText("Ship it")).toBeVisible();
    expect(within(conversation).queryByText(t.systemMessage)).toBeNull();
    expect(within(conversation).queryByText(t.sending)).toBeNull();
  });

  it("replaces a sent text's bubble with the lane's copy at its place when the copy shows between entries already shown", async () => {
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
    const done: LaneConversationEntry = { kind: "assistant", id: "a2", text: "The tab is in." };
    const copy: LaneConversationEntry = { kind: "user", id: "u2", text: "Ship it" };
    const reads = serve(windowOf(brief, plan, done), windowOf(brief, plan, done), windowOf(brief, plan, copy, done));
    answerSends({ ok: true, delivery: "delivered" });
    const { queryClient } = renderConversation();
    const conversation = await screen.findByRole("region", { name: "Conversation of ap-7-1" });
    await within(conversation).findByText("The tab is in.");

    fireEvent.input(composerInput(), { target: { textContent: "Ship it" } });
    fireEvent.keyDown(composerInput(), { key: "Enter" });
    await vi.waitFor(() => expect(reads).toHaveLength(2));
    expect(await within(conversation).findByText("Ship it")).toBeVisible();

    await act(() => queryClient.refetchQueries());
    await waitFor(() =>
      expect(conversation).toHaveTextContent(/Reading lane-view\.tsx first\..*Ship it.*The tab is in\./),
    );
    expect(within(conversation).getAllByText("Ship it")).toHaveLength(1);
  });

  it("keeps showing a text the lane did not confirm it took, saying so", async () => {
    serve(windowOf(brief));
    const sends = answerSends({ ok: true, delivery: "unconfirmed" });
    renderConversation();
    const conversation = await screen.findByRole("region", { name: "Conversation of ap-7-1" });
    await within(conversation).findByText(brief.text);

    fireEvent.input(composerInput(), { target: { textContent: "Ship it" } });
    fireEvent.click(screen.getByRole("button", { name: t.send }));
    expect(await within(conversation).findByText(t.notConfirmed)).toBeVisible();
    expect(within(conversation).queryByText(t.sending)).toBeNull();
    expect(within(conversation).getByText("Ship it")).toBeVisible();
    expect(sends).toEqual([sentAs("Ship it")]);
  });

  it("shows a sent text at once, before the lane took it, and takes the next one meanwhile", async () => {
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
    const copy: LaneConversationEntry = { kind: "user", id: "u2", text: "Ship it" };
    const reads = serve(windowOf(brief), windowOf(brief, copy));
    let deliver = (_reply: LaneSendReply) => {};
    const sends = answerSends(new Promise((resolve) => (deliver = resolve)), { ok: true, delivery: "delivered" });
    renderConversation();
    const conversation = await screen.findByRole("region", { name: "Conversation of ap-7-1" });
    await within(conversation).findByText(brief.text);
    const input = composerInput();

    fireEvent.input(input, { target: { textContent: "Ship it" } });
    fireEvent.keyDown(input, { key: "Enter" });
    // The bubble shows while the lane has not answered, and the input is free for the next text.
    expect(within(conversation).getByText("Ship it")).toBeVisible();
    expect(within(conversation).getByText(t.sending)).toBeVisible();
    expect(input).toHaveTextContent("");
    expect(screen.getByRole("button", { name: t.send })).toHaveAttribute("aria-disabled", "true");
    fireEvent.input(input, { target: { textContent: "Then rebase" } });
    expect(screen.getByRole("button", { name: t.send })).not.toHaveAttribute("aria-disabled", "true");
    fireEvent.keyDown(input, { key: "Enter" });
    expect(within(conversation).getByText("Then rebase")).toBeVisible();
    // The lane takes the texts in the order sent: the second waits for the first to be delivered.
    await vi.waitFor(() => expect(sends).toEqual([sentAs("Ship it")]));
    expect(reads).toHaveLength(1);

    await act(async () => deliver({ ok: true, delivery: "delivered" }));
    await vi.waitFor(() => expect(sends).toEqual([sentAs("Ship it"), sentAs("Then rebase")]));
    // Once delivered, the lane's copy is read at once and takes the bubble's place.
    await vi.waitFor(() => expect(reads.length).toBeGreaterThanOrEqual(2));
    await waitFor(() => expect(within(conversation).getAllByText("Ship it")).toHaveLength(1));
    expect(within(conversation).getByText("Then rebase")).toBeVisible();
  });

  it("says on a sent text's bubble why it did not go, with a retry that sends it again", async () => {
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
    const copy: LaneConversationEntry = { kind: "user", id: "u2", text: "Ship it" };
    const reads = serve(windowOf(brief), windowOf(brief, copy));
    const sends = answerSends(
      { ok: false, code: "unavailable", error: "the lane's runner is away" },
      { ok: false, code: "takeover", error: "the owner took over this lane in the web terminal" },
      { ok: true, delivery: "delivered" },
    );
    renderConversation();
    const conversation = await screen.findByRole("region", { name: "Conversation of ap-7-1" });
    await within(conversation).findByText(brief.text);
    const input = composerInput();

    fireEvent.input(input, { target: { textContent: "Ship it" } });
    fireEvent.keyDown(input, { key: "Enter" });
    expect(await within(conversation).findByRole("alert")).toHaveTextContent(t.sendFailed("the lane's runner is away"));
    expect(input).toHaveTextContent("");
    expect(within(conversation).getByText("Ship it")).toBeVisible();
    expect(within(conversation).queryByText(t.sending)).toBeNull();

    fireEvent.click(within(conversation).getByRole("button", { name: en.common.retry }));
    await waitFor(() => expect(within(conversation).getByRole("alert")).toHaveTextContent(t.sendTakeover));
    expect(reads).toHaveLength(1);

    fireEvent.click(within(conversation).getByRole("button", { name: en.common.retry }));
    await vi.waitFor(() => expect(reads).toHaveLength(2));
    // Delivered at last, the bubble gives way to the lane's copy: the text shows once.
    await waitFor(() => expect(within(conversation).queryByRole("alert")).toBeNull());
    expect(within(conversation).getAllByText("Ship it")).toHaveLength(1);
    expect(within(conversation).queryByText(t.sending)).toBeNull();
    expect(sends).toEqual([sentAs("Ship it"), sentAs("Ship it"), sentAs("Ship it")]);
    // Each retry names the text by the id it first had, so that the lane gets it once.
    expect(new Set(sends.map((body) => body.clientId)).size).toBe(1);
  });

  it("shows a text that did not go again after a reload, with a retry under the id it had, until the lane took it", async () => {
    serve(windowOf(brief));
    const failed = answerSends({ ok: false, code: "unavailable", error: "the supervisor stopped before it answered" });
    const page = renderConversation();
    await screen.findByText(brief.text);
    fireEvent.input(composerInput(), { target: { textContent: "Ship it" } });
    fireEvent.keyDown(composerInput(), { key: "Enter" });
    const why = t.sendFailed("the supervisor stopped before it answered");
    expect(await screen.findByRole("alert")).toHaveTextContent(why);
    page.unmount();

    serve(windowOf(brief));
    const retried = answerSends({ ok: true, delivery: "delivered" });
    const reloaded = renderConversation();
    expect(await screen.findByRole("alert")).toHaveTextContent(why);
    expect(screen.getByText("Ship it")).toBeVisible();
    expect(retried).toEqual([]);
    fireEvent.click(screen.getByRole("button", { name: en.common.retry }));
    await waitFor(() => expect(retried).toEqual(failed));
    await waitFor(() => expect(localStorage.getItem("toodo-lane-outbox:ap-7-1")).toBeNull());
    reloaded.unmount();

    serve(windowOf(brief));
    renderConversation();
    await screen.findByText(brief.text);
    expect(screen.queryByText("Ship it")).toBeNull();
  });

  it("says after a reload that a text on its way is not confirmed, and lets the lane's copy replace it", async () => {
    // An earlier message of the same words is no copy of the text sent after it, on the reloaded page neither.
    const earlier: LaneConversationEntry = { kind: "user", id: "u2", text: "Ship it" };
    const copy: LaneConversationEntry = { kind: "user", id: "u3", text: "Ship it" };
    serve(windowOf(brief, earlier));
    const sends = answerSends(new Promise(() => {}));
    const page = renderConversation();
    await screen.findByText(brief.text);
    fireEvent.input(composerInput(), { target: { textContent: "Ship it" } });
    fireEvent.keyDown(composerInput(), { key: "Enter" });
    await waitFor(() => expect(sends).toHaveLength(1));
    page.unmount();

    serve(windowOf(brief, earlier), windowOf(brief, earlier, copy));
    const { queryClient } = renderConversation();
    expect(await screen.findByText(brief.text)).toBeVisible();
    expect(screen.getByText(t.notConfirmed)).toBeVisible();
    expect(screen.getByRole("button", { name: en.common.retry })).toBeVisible();
    expect(screen.getAllByText("Ship it")).toHaveLength(2);

    await act(() => queryClient.refetchQueries());
    await waitFor(() => expect(screen.queryByText(t.notConfirmed)).toBeNull());
    expect(screen.getAllByText("Ship it")).toHaveLength(2);
    expect(localStorage.getItem("toodo-lane-outbox:ap-7-1")).toBeNull();
  });

  it("keeps the composer after a reload though a text was refused for a prompt before it", async () => {
    serve(windowOf(brief));
    answerSends({ ok: false, code: "asking", error: "RUNNER_LANE_ASKING: the lane shows a question prompt" });
    const page = renderConversation();
    await screen.findByText(brief.text);
    fireEvent.input(composerInput(), { target: { textContent: "Ship it" } });
    fireEvent.keyDown(composerInput(), { key: "Enter" });
    expect(await screen.findByText(t.askingHint)).toBeVisible();
    page.unmount();

    serve(windowOf(brief));
    renderConversation();
    expect(await screen.findByRole("alert")).toHaveTextContent(t.sendAsking);
    expect(composerInput()).toBeVisible();
  });

  it("keeps another lane's texts apart, and starts over empty from texts it cannot read", async () => {
    const kept = { clientId: "c-1", text: "Ship it", seen: [], delivery: "unconfirmed" };
    localStorage.setItem("toodo-lane-outbox:ap-8-1", JSON.stringify([kept]));
    localStorage.setItem("toodo-lane-outbox:ap-7-1", "{not json");
    serve(windowOf(brief));
    const page = renderConversation();
    await screen.findByText(brief.text);
    expect(screen.queryByText("Ship it")).toBeNull();
    page.unmount();

    localStorage.setItem("toodo-lane-outbox:ap-7-1", JSON.stringify([{ clientId: 1 }, { ...kept, text: "Then rebase" }]));
    renderConversation();
    expect(await screen.findByText("Then rebase")).toBeVisible();
    expect(screen.getAllByText(t.notConfirmed)).toHaveLength(1);
  });

  it("still sends a text this device has no room to keep", async () => {
    serve(windowOf(brief));
    const sends = answerSends({ ok: true, delivery: "unconfirmed" });
    renderConversation();
    await screen.findByText(brief.text);
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const full = vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => {
      throw new DOMException("full", "QuotaExceededError");
    });
    onTestFinished(() => {
      full.mockRestore();
      vi.mocked(console.warn).mockRestore();
    });
    fireEvent.input(composerInput(), { target: { textContent: "Ship it" } });
    fireEvent.keyDown(composerInput(), { key: "Enter" });
    expect(await screen.findByText(t.notConfirmed)).toBeVisible();
    expect(sends).toEqual([sentAs("Ship it")]);
  });

  it("keeps a bubble for each of two sends of the same text until a copy of each shows", async () => {
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
    const first: LaneConversationEntry = { kind: "user", id: "u2", text: "Retry CI" };
    const second: LaneConversationEntry = { kind: "user", id: "u3", text: "Retry CI" };
    serve(windowOf(brief), windowOf(brief, first), windowOf(brief, first, second));
    let deliverSecond = (_reply: LaneSendReply) => {};
    answerSends({ ok: true, delivery: "delivered" }, new Promise((resolve) => (deliverSecond = resolve)));
    renderConversation();
    const conversation = await screen.findByRole("region", { name: "Conversation of ap-7-1" });
    await within(conversation).findByText(brief.text);

    for (let i = 0; i < 2; i++) {
      fireEvent.input(composerInput(), { target: { textContent: "Retry CI" } });
      fireEvent.keyDown(composerInput(), { key: "Enter" });
    }
    expect(within(conversation).getAllByText("Retry CI")).toHaveLength(2);
    expect(within(conversation).getAllByText(t.sending)).toHaveLength(2);
    // The first copy replaces only the first bubble.
    await waitFor(() => expect(within(conversation).getAllByText(t.sending)).toHaveLength(1));
    expect(within(conversation).getAllByText("Retry CI")).toHaveLength(2);

    await act(async () => deliverSecond({ ok: true, delivery: "delivered" }));
    await waitFor(() => expect(within(conversation).queryByText(t.sending)).toBeNull());
    expect(within(conversation).getAllByText("Retry CI")).toHaveLength(2);
  });

  it("sends nothing longer than a lane takes, saying so and keeping the text", async () => {
    serve(windowOf(brief));
    const sends = answerSends();
    renderConversation();
    await screen.findByText(brief.text);
    const input = composerInput();
    const text = "x".repeat(LANE_SEND_TEXT_MAX + 1);

    fireEvent.input(input, { target: { textContent: text } });
    expect(await screen.findByText(t.tooLong(LANE_SEND_TEXT_MAX + 1, LANE_SEND_TEXT_MAX))).toBeVisible();
    expect(screen.getByRole("button", { name: t.send })).toHaveAttribute("aria-disabled", "true");
    fireEvent.keyDown(input, { key: "Enter" });
    expect(input).toHaveTextContent(text);
    expect(sends).toEqual([]);
  });

  it("asks for the answer in the terminal in the composer's place while the lane waits on a prompt the status does not list", async () => {
    serve(windowOf(brief));
    const onShowTerminal = vi.fn();
    renderConversation({ asking: true, onShowTerminal });
    expect(await screen.findByText(t.askingHint)).toBeVisible();
    expect(screen.queryByRole("combobox", { name: t.message("ap-7-1") })).toBeNull();

    fireEvent.click(screen.getByRole("button", { name: t.openTerminal }));
    expect(onShowTerminal).toHaveBeenCalledOnce();
  });

  it("points at the question form instead of the terminal while the lane's own question tool waits on an answer", async () => {
    serve(windowOf(brief));
    renderConversation({ asking: true, questionInForm: true });
    expect(await screen.findByText(t.formQuestionHint)).toBeVisible();
    expect(screen.queryByText(t.askingHint)).toBeNull();
    expect(screen.queryByRole("button", { name: t.openTerminal })).toBeNull();
    expect(screen.queryByRole("region", { name: t.questionLabel })).toBeNull();
    expect(screen.queryByRole("combobox", { name: t.message("ap-7-1") })).toBeNull();
  });

  it("asks for the answer in the terminal once the lane refused a send for a question prompt", async () => {
    serve(windowOf(brief));
    const sends = answerSends({ ok: false, code: "asking", error: "RUNNER_LANE_ASKING: the lane shows a question prompt" });
    const onShowTerminal = vi.fn();
    renderConversation({ onShowTerminal });
    const conversation = await screen.findByRole("region", { name: "Conversation of ap-7-1" });
    await within(conversation).findByText(brief.text);
    const input = composerInput();

    fireEvent.input(input, { target: { textContent: "Ship it" } });
    fireEvent.keyDown(input, { key: "Enter" });
    expect(await screen.findByText(t.askingHint)).toBeVisible();
    expect(sends).toEqual([sentAs("Ship it")]);
    expect(input).not.toBeInTheDocument();
    // The text stays in the conversation, saying why it did not go, until it is sent again.
    expect(within(conversation).getByText("Ship it")).toBeVisible();
    expect(within(conversation).getByRole("alert")).toHaveTextContent(t.sendAsking);
    fireEvent.click(screen.getByRole("button", { name: t.openTerminal }));
    expect(onShowTerminal).toHaveBeenCalledOnce();
  });

  it("shows the prompt the status lists in the composer's place, as a card with its header, question, and options", async () => {
    serve(windowOf(brief));
    const onShowTerminal = vi.fn();
    const { relist } = renderConversation({ asking: true, question: region, onShowTerminal });
    const card = await screen.findByRole("region", { name: t.questionLabel });
    expect(within(card).getByText("Region")).toBeVisible();
    expect(within(card).getByText(t.questionCount(2))).toBeVisible();
    expect(within(card).getByText(region.text)).toBeVisible();
    const options = within(card).getByRole("group", { name: region.text });
    expect(within(options).getAllByRole("button").map((button) => button.textContent)).toEqual(["seoul", "tokyo"]);
    expect(within(card).getByRole("textbox", { name: t.ownAnswer })).toBeVisible();
    // The card takes the place of the composer and of the hint to answer in the terminal, which it opens too.
    expect(screen.queryByRole("combobox", { name: t.message("ap-7-1") })).toBeNull();
    expect(screen.queryByText(t.askingHint)).toBeNull();
    fireEvent.click(within(card).getByRole("button", { name: t.openTerminal }));
    expect(onShowTerminal).toHaveBeenCalledOnce();

    // A prompt with no header says that the lane waits for an answer; one that takes only its options has no field.
    relist({ asking: true, question: permission });
    const approval = screen.getByRole("region", { name: t.questionLabel });
    expect(within(approval).getByText(t.questionTitle)).toBeVisible();
    expect(within(approval).queryByText(t.questionCount(1))).toBeNull();
    expect(within(approval).getByText(permission.text)).toBeVisible();
    expect(within(approval).getAllByRole("button", { name: /^Allow|^Deny$/ })).toHaveLength(3);
    expect(within(approval).queryByRole("textbox")).toBeNull();
  });

  it("answers the prompt with the option picked, then takes no other answer until the status lists another prompt", async () => {
    serve(windowOf(brief));
    let settle: (reply: LaneAnswerReply) => void = () => {};
    const answers = serveAnswers(new Promise((resolve) => (settle = resolve)), { ok: true });
    const { relist } = renderConversation({ asking: true, question: region });
    const card = await screen.findByRole("region", { name: t.questionLabel });
    const seoul = within(card).getByRole("button", { name: "seoul" });
    const field = within(card).getByRole("textbox", { name: t.ownAnswer });

    fireEvent.click(within(card).getByRole("button", { name: "tokyo" }));
    await waitFor(() => expect(answers).toEqual([{ question: region.key, option: 1 }]));
    // While the answer goes, the card takes no other.
    expect(seoul).toHaveAttribute("aria-disabled", "true");
    expect(field).toHaveAttribute("aria-disabled", "true");

    await act(async () => settle({ ok: true }));
    expect(await within(card).findByText(t.answered)).toBeVisible();
    expect(seoul).toHaveAttribute("aria-disabled", "true");
    expect(within(card).getByRole("button", { name: "tokyo" })).toHaveAttribute("aria-disabled", "true");
    fireEvent.click(seoul);
    expect(answers).toHaveLength(1);

    // The lane shows another prompt: the card answers it afresh.
    relist({ asking: true, question: permission });
    const next = screen.getByRole("region", { name: t.questionLabel });
    expect(within(next).queryByText(t.answered)).toBeNull();
    fireEvent.click(within(next).getByRole("button", { name: "Deny" }));
    await waitFor(() =>
      expect(answers).toEqual([
        { question: region.key, option: 1 },
        { question: permission.key, option: 2 },
      ]),
    );
    expect(await within(next).findByText(t.answered)).toBeVisible();

    // The lane shows no prompt any more: the composer is back.
    relist({});
    expect(screen.queryByRole("region", { name: t.questionLabel })).toBeNull();
    expect(composerInput()).toBeInTheDocument();
  });

  it("answers in the owner's own words where the prompt takes them, trimmed, and nothing longer than a lane takes", async () => {
    serve(windowOf(brief));
    const answers = serveAnswers({ ok: true });
    renderConversation({ asking: true, question: region });
    const card = await screen.findByRole("region", { name: t.questionLabel });
    const field = within(card).getByRole("textbox", { name: t.ownAnswer });
    const submit = within(card).getByRole("button", { name: t.answer });
    expect(submit).toHaveAttribute("aria-disabled", "true");

    fireEvent.change(field, { target: { value: "x".repeat(LANE_SEND_TEXT_MAX + 1) } });
    expect(await within(card).findByText(t.tooLong(LANE_SEND_TEXT_MAX + 1, LANE_SEND_TEXT_MAX))).toBeVisible();
    expect(submit).toHaveAttribute("aria-disabled", "true");
    fireEvent.submit(field.closest("form")!);
    expect(answers).toEqual([]);

    fireEvent.change(field, { target: { value: "  busan  " } });
    fireEvent.click(submit);
    await waitFor(() => expect(answers).toEqual([{ question: region.key, text: "busan" }]));
    expect(await within(card).findByText(t.answered)).toBeVisible();
    expect(field).toHaveAttribute("aria-disabled", "true");
    expect(field).toHaveValue("  busan  ");
  });

  it("says the question changed when the lane no longer shows it, and waits for the next one", async () => {
    serve(windowOf(brief));
    const answers = serveAnswers({ ok: false, code: "stale", error: "the lane no longer shows that prompt" });
    const { relist } = renderConversation({ asking: true, question: region });
    const card = await screen.findByRole("region", { name: t.questionLabel });
    fireEvent.click(within(card).getByRole("button", { name: "seoul" }));
    expect(await within(card).findByText(t.answerStale)).toBeVisible();
    expect(screen.queryByText(/no longer shows that prompt/)).toBeNull();
    expect(within(card).getByRole("button", { name: "tokyo" })).toHaveAttribute("aria-disabled", "true");
    expect(within(card).getByRole("textbox", { name: t.ownAnswer })).toHaveAttribute("aria-disabled", "true");

    relist({ asking: true, question: permission });
    const next = screen.getByRole("region", { name: t.questionLabel });
    expect(within(next).queryByText(t.answerStale)).toBeNull();
    expect(within(next).getByRole("button", { name: "Allow once" })).not.toHaveAttribute("aria-disabled", "true");
    expect(answers).toEqual([{ question: region.key, option: 0 }]);
  });

  it("says why an answer was refused or failed, and takes an answer again, with the terminal at hand", async () => {
    serve(windowOf(brief));
    const answers = serveAnswers(
      { ok: false, code: "takeover", error: "the owner holds the lane's terminal" },
      { ok: false, code: "unsupported", error: "the lane's runner cannot answer prompts" },
      { ok: false, code: "unavailable", error: "the lane's runner is away" },
      { ok: false, code: "invalid", error: "the prompt lists no option 3" },
    );
    const onShowTerminal = vi.fn();
    renderConversation({ asking: true, question: region, onShowTerminal });
    const card = await screen.findByRole("region", { name: t.questionLabel });
    const seoul = within(card).getByRole("button", { name: "seoul" });
    for (const problem of [
      t.answerTakeover,
      t.answerUnsupported,
      t.answerFailed("the lane's runner is away"),
      t.answerFailed("the prompt lists no option 3"),
    ]) {
      fireEvent.click(seoul);
      await waitFor(() => expect(within(card).getByRole("alert")).toHaveTextContent(problem));
      expect(seoul).not.toHaveAttribute("aria-disabled", "true");
    }
    expect(answers).toEqual(Array(4).fill({ question: region.key, option: 0 }));
    fireEvent.click(within(card).getByRole("button", { name: t.openTerminal }));
    expect(onShowTerminal).toHaveBeenCalledOnce();
  });

  it("says the lane takes no messages while the owner holds its terminal", async () => {
    serve(windowOf(brief));
    renderConversation({ takeover: true });
    expect(await screen.findByText(t.takeoverNote)).toBeVisible();
    expect(composerInput()).toBeInTheDocument();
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
    expect(reads).toEqual([`${PATH}?after=0&outputs=ask&sessions=all`]);
  });

  it("reads a closed lane's conversation once, with no version to follow, showing nothing in it working", async () => {
    // Only the poll's interval is fake, so that a poll would read the conversation again.
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
    // omo last recorded the session running: the lane closed while its bash call ran.
    const reads = serve(windowOf(brief, plan, search, build));
    renderClosedConversation();
    const conversation = await screen.findByRole("region", { name: "Conversation of ap-7-1" });
    expect(await within(conversation).findByText(brief.text)).toBeVisible();
    expect(within(conversation).getByText("bash").closest("p")).toHaveTextContent(`${t.tool} bash ${t.toolNoResult}`);
    expect(within(conversation).queryByText(t.working)).toBeNull();
    expect(reads).toEqual([ALL]);

    await act(() => vi.advanceTimersByTimeAsync(LANE_CONVERSATION_IDLE_POLL_MS));
    expect(reads).toEqual([ALL]);
  });

  it("says that a new lane starts for a text to a closed lane, then opens the lane that took it", async () => {
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
    const starting = continuedBy(windowOf(brief), { laneKey: "ap-7-1-c1", state: "starting" });
    // Each send reads the conversation again, then the poll does.
    const reads = serve(windowOf(brief), starting, starting, continuedBy(windowOf(brief), { laneKey: "ap-7-1-c1", state: "started" }));
    const sends = answerSends({ ok: true, delivery: "starting", laneKey: "ap-7-1-c1" }, { ok: true, delivery: "starting", laneKey: "ap-7-1-c1" });
    renderClosedConversation();
    expect(await screen.findByText(brief.text)).toBeVisible();
    sendFromClosed("Why did it fail?");
    sendFromClosed("And fix it.");
    expect(closedInput()).toHaveTextContent("");
    await waitFor(() => expect(sends).toEqual([sentAs("Why did it fail?"), sentAs("And fix it.")]));
    await waitFor(() => expect(screen.getAllByText(t.startingNewLane)).toHaveLength(3));

    await act(() => vi.advanceTimersByTimeAsync(LANE_CONTINUE_POLL_MS));
    await waitFor(() => expect(screen.getAllByText(t.sentToNewLane)).toHaveLength(2));
    expect(screen.queryByText(t.startingNewLane)).toBeNull();
    expect(localStorage.getItem("toodo-lane-outbox:ap-7-1")).toBeNull();
    const settled = reads.length;
    await act(() => vi.advanceTimersByTimeAsync(LANE_CONTINUE_POLL_MS * 3));
    expect(reads).toHaveLength(settled);

    const opened: string[] = [];
    const stop = listenForLaneScreen((request) => opened.push(request.laneKey));
    for (const button of screen.getAllByRole("button", { name: t.openLane("ap-7-1-c1") })) fireEvent.click(button);
    stop();
    settleLaneScreenRequest("ap-7-1-c1");
    expect(opened).toEqual(["ap-7-1-c1", "ap-7-1-c1", "ap-7-1-c1"]);
  });

  it("says of an open lane that waits for the next message when it closes, and stops once the lane is back at work", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    const closesAt = Math.floor(Date.now() / 1000) + 30 * 60;
    serve(
      { ...windowOf(brief), links: { continues: "ap-6-9", closesAt } },
      { ...windowOf(brief), links: { continues: "ap-6-9", closesAt: closesAt - 60 * 60 } },
      { ...windowOf(brief), links: { continues: "ap-6-9" } },
    );
    renderConversation({ working: false });
    expect(await screen.findByText(`${t.answerDone} ${t.closesAt(formatMessageTime(closesAt))}`)).toBeVisible();
    await act(() => vi.advanceTimersByTimeAsync(LANE_CONVERSATION_IDLE_POLL_MS));
    expect(await screen.findByText(`${t.answerDone} ${t.closesSoon}`)).toBeVisible();
    await act(() => vi.advanceTimersByTimeAsync(LANE_CONVERSATION_IDLE_POLL_MS));
    await waitFor(() => expect(screen.queryByText(t.answerDone, { exact: false })).toBeNull());
  });

  it("reads a lane that just closed again until its result shows in its conversation", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    const result: LaneConversationEntry = { kind: "assistant", id: "e".repeat(16), text: "Export: Merged." };
    const reads = serve(
      { ...windowOf(brief), links: { continues: "ap-6-9", resultPending: true } },
      { ...windowOf(brief, result), links: { continues: "ap-6-9" } },
    );
    renderClosedConversation();
    expect(await screen.findByText(brief.text)).toBeVisible();
    await act(() => vi.advanceTimersByTimeAsync(LANE_CONTINUE_POLL_MS));
    expect(await screen.findByText(result.text)).toBeVisible();
    const settled = reads.length;
    await act(() => vi.advanceTimersByTimeAsync(LANE_CONTINUE_POLL_MS * 3));
    expect(reads).toHaveLength(settled);
  });

  it("keeps a text a closed lane cannot take, with why and what to do, and sends the same one on Retry", async () => {
    serve(windowOf(brief));
    const sends = answerSends(
      { ok: false, code: "no-slot", error: "HOLD panes 20/20" },
      { ok: true, delivery: "delivered", laneKey: "ap-7-1-c1" },
    );
    const { unmount } = renderClosedConversation();
    expect(await screen.findByText(brief.text)).toBeVisible();
    sendFromClosed("Go on");
    expect(await screen.findByRole("alert")).toHaveTextContent(t.notContinued["no-slot"]());
    unmount();

    renderClosedConversation();
    expect(await screen.findByText("Go on")).toBeVisible();
    expect(screen.getByRole("alert")).toHaveTextContent(t.notContinued["no-slot"]());
    fireEvent.click(screen.getByRole("button", { name: en.common.retry }));
    expect(await screen.findByText(t.sentToNewLane)).toBeVisible();
    expect(sends[1]).toEqual(sends[0]);
  });

  it("says why the new lane did not start, and that a retry of the text starts it again", async () => {
    const failed: LaneContinuation = { laneKey: "ap-7-1-c1", state: "failed", code: "start-failed", error: "no checkout" };
    serve(windowOf(brief), continuedBy(windowOf(brief), failed), continuedBy(windowOf(brief), { laneKey: "ap-7-1-c1", state: "starting" }));
    const sends = answerSends({ ok: true, delivery: "starting", laneKey: "ap-7-1-c1" }, { ok: true, delivery: "starting", laneKey: "ap-7-1-c1" });
    renderClosedConversation();
    expect(await screen.findByText(brief.text)).toBeVisible();
    sendFromClosed("Go on");
    expect(await screen.findByRole("alert")).toHaveTextContent(t.notContinued["start-failed"]("no checkout"));
    fireEvent.click(screen.getByRole("button", { name: en.common.retry }));
    await waitFor(() => expect(screen.getAllByText(t.startingNewLane)).toHaveLength(2));
    expect(screen.queryByRole("alert")).toBeNull();
    expect(sends[1]).toEqual(sends[0]);
  });

  it("opens the closed lane an open one continues", async () => {
    serve({ ...windowOf(brief), links: { continues: "ap-6-9" } });
    renderConversation();
    const opened: string[] = [];
    const stop = listenForLaneScreen((request) => opened.push(request.laneKey));
    fireEvent.click(await screen.findByRole("button", { name: t.openLane("ap-6-9") }));
    stop();
    settleLaneScreenRequest("ap-6-9");
    expect(screen.getByText(t.continues)).toBeVisible();
    expect(opened).toEqual(["ap-6-9"]);
  });

  it("says muted why a closed lane's conversation could not be read, and reads it again only on Retry", async () => {
    const reads = serve({ ok: false, code: "unavailable", error: "omo could not read the session" }, windowOf(brief));
    renderClosedConversation();
    const problem = await screen.findByText(t.failed("omo could not read the session"));
    expect(problem).toHaveAttribute("role", "status");
    expect(problem).toHaveClass("text-muted-foreground");
    expect(screen.queryByRole("alert")).toBeNull();
    expect(reads).toEqual([ALL]);

    fireEvent.click(screen.getByRole("button", { name: en.common.retry }));
    expect(await screen.findByText(brief.text)).toBeVisible();
    expect(reads).toEqual([ALL, ALL]);
    expect(screen.queryByRole("button", { name: en.common.retry })).toBeNull();
  });

  it("says muted that an open lane's conversation read timed out, and reads it again on Retry", async () => {
    const raw = "LANE_OP_FAILED runner=box RUNNER_QUERY_FAILED q.lane.conversation omo thread read timed out after 10000 ms";
    const reads = serve({ ok: false, code: "slow", error: raw }, windowOf(brief));
    renderConversation();
    const problem = await screen.findByText(t.slow);
    expect(problem).toHaveAttribute("role", "status");
    expect(screen.queryByText(raw)).toBeNull();
    expect(screen.queryByRole("alert")).toBeNull();
    expect(reads).toEqual([`${PATH}?after=0&outputs=ask&sessions=all`]);

    fireEvent.click(screen.getByRole("button", { name: en.common.retry }));
    expect(await screen.findByText(brief.text)).toBeVisible();
    expect(reads).toEqual([`${PATH}?after=0&outputs=ask&sessions=all`, `${PATH}?after=0&outputs=ask&sessions=all`]);
  });
});

describe("LaneConversation with the task's thread", () => {
  it("folds supervisor instructions but leaves the owner's words visible", async () => {
    const lead = "[LEAD] Recheck the build.";
    const relay = "[dori] Owner answered.";
    const system = "[system] CI is failing on acme/app#7.";
    const answer = "[Answer to question toolu_019LDz]\nThe user responded: (see [The user's comment for question toolu_019LDz] below)\nQ: A\n[The user's comment for question toolu_019LDz]\n[dori] Owner answered: 1. A.";
    const hcLead = '<hc from="analysis-server/t2z">Lead: Recheck the build.</hc>';
    const hcReview = '<hc from="t3 lead" reach="hc send t3 when done or stuck">Review x.rs</hc>';
    serve(windowOf(
      { ...brief, text: lead },
      { ...brief, id: "u2", text: relay },
      { ...brief, id: "u3", text: system },
      { ...brief, id: "u4", text: answer },
      { ...brief, id: "u5", text: hcLead },
      { ...brief, id: "u6", text: hcReview },
      { ...brief, id: "u7" },
    ));
    renderConversation();
    expect(await screen.findByText(brief.text)).toBeVisible();
    const lines = screen.getAllByText(t.systemMessage);
    expect(lines).toHaveLength(6);
    expect(screen.getByText(system).closest("details")).not.toBeNull();
    expect(screen.getByText(lead)).not.toBeVisible();
    expect(screen.getByText(relay)).not.toBeVisible();
    expect(screen.getByText(system)).not.toBeVisible();
    expect(screen.getByText(answer, { normalizer: (text) => text })).not.toBeVisible();
    expect(screen.getByText(hcLead)).not.toBeVisible();
    expect(screen.getByText(hcReview)).not.toBeVisible();
    fireEvent.click(lines[0]);
    expect(screen.getByText(lead)).toBeVisible();
    expect(screen.getByText(system).closest("details")).not.toBeNull();
    expect(screen.getByText(relay)).not.toBeVisible();
    expect(screen.getByText(system)).not.toBeVisible();
    expect(screen.getByText(answer, { normalizer: (text) => text })).not.toBeVisible();
    expect(screen.getByText(hcLead)).not.toBeVisible();
    expect(screen.getByText(hcReview)).not.toBeVisible();
  });

  it("orders cards and their answers among entries without listing reports, system notices or unrelated posts", async () => {
    const done: LaneConversationEntry = { kind: "assistant", id: "a2", text: "The tab is in.", at: msAt(50) };
    serve(windowOf({ ...brief, at: msAt(10) }, { ...plan, at: msAt(30) }, search, done));
    serveThread([
      report(1, "Lane ap-7-1 started.", 20),
      decision,
      report(3, "Merged.", 60),
      report(4, "Use tabs", 61, { author: "user", choiceOf: { messageId: 2, key: "tabs" } }),
      report(5, "Free post", 62, { author: "user" }),
      report(6, "Notice", 63, { author: "system" }),
      report(7, "Orphan", 64, { author: "user", choiceOf: { messageId: 3, key: "tabs" } }),
    ]);
    renderConversation({ thread: taskThread() });
    const conversation = await screen.findByRole("region", { name: "Conversation of ap-7-1" });
    expect(await within(conversation).findByText("Use tabs")).toBeVisible();
    for (const text of ["Lane ap-7-1 started.", "Merged.", "Free post", "Notice", "Orphan"]) {
      expect(conversation).not.toHaveTextContent(text);
    }
    expect(await within(conversation).findByText("The tab is in.")).toBeVisible();
    // The grep call has no time of its own: it takes the plan's, so the question asked after the plan follows it. The
    // owner's choice, made after the lane's next entry, stays right under its card all the same, as the question's pair.
    expect(conversation).toHaveTextContent(
      /Add the Conversation tab\..*Reading lane-view\.tsx first\..*grep.*Which path should the view take\?.*Use tabs.*The tab is in\./,
    );
  });

  it("shows cards after the entries while no entry has a time, as from a runner that sends none", async () => {
    serve(windowOf(brief, plan));
    serveThread([report(1, "Lane ap-7-1 started.", 20), decision]);
    renderConversation({ thread: taskThread() });
    const conversation = await screen.findByRole("region", { name: "Conversation of ap-7-1" });
    expect(await within(conversation).findByText("Which path should the view take?")).toBeVisible();
    expect(await within(conversation).findByText("lane-view.tsx", { selector: "strong" })).toBeVisible();
    expect(conversation).toHaveTextContent(
      /Add the Conversation tab\..*Reading lane-view\.tsx first\..*Which path should the view take\?/,
    );
  });

  it("records the owner's choice on a decision of the thread in place, among the lane's entries", async () => {
    serve(windowOf({ ...brief, at: msAt(10) }, { ...plan, at: msAt(50) }));
    const sent = serveThread([
      report(2, "Which path should the view take?", 40, {
        actions: [
          { key: "tabs", label: "Tabs", style: "primary" },
          { key: "split", label: "Split view" },
        ],
      }),
    ]);
    renderConversation({ thread: taskThread({ awaitingAt: BASE + 40, awaitingQuestion: "Which path?" }) });
    const conversation = await screen.findByRole("region", { name: "Conversation of ap-7-1" });
    const choices = await within(conversation).findByRole("group", { name: en.chat.choices });
    // The card says what it asks for, as the prompt a lane waits on does.
    expect(within(conversation).getByText(en.chat.laneDecision)).toBeVisible();
    fireEvent.click(within(choices).getByRole("button", { name: "Split view" }));
    await waitFor(() =>
      expect(sent).toContainEqual({
        name: "choose_chat_action",
        args: { messageId: 2, key: "split", clientId: expect.any(String) },
      }),
    );
    await waitFor(() =>
      expect(within(choices).getByRole("button", { name: "Split view" })).toHaveAttribute("aria-pressed", "true"),
    );
    // The owner's choice follows the card as a line that names it.
    const chose = en.chat.chose.replace("{choice}", "Split view");
    expect(await within(conversation).findByText((_, element) => element?.textContent === chose)).toBeVisible();
    // The decision stays where it was, between the entries it came between, with the choice right under it.
    expect(conversation).toHaveTextContent(
      /Add the Conversation tab\..*Which path should the view take\?.*Chose Split view.*Reading lane-view\.tsx first\./,
    );
  });

  it("sends the owner's text only to the lane even with an open thread", async () => {
    serve(windowOf(brief));
    const sends = answerSends({ ok: true, delivery: "delivered" });
    const sent = serveThread([report(1, "Lane ap-7-1 started.", 20)]);
    renderConversation({ thread: taskThread() });
    const conversation = await screen.findByRole("region", { name: "Conversation of ap-7-1" });
    expect(await within(conversation).findByText(brief.text)).toBeVisible();
    expect(screen.queryByRole("radio", { name: "To Dori" })).toBeNull();
    const input = composerInput();
    fireEvent.input(input, { target: { textContent: "Go with the split view" } });
    fireEvent.keyDown(input, { key: "Enter" });
    await waitFor(() => expect(sends).toEqual([sentAs("Go with the split view")]));
    expect(await within(conversation).findByText("Go with the split view")).toBeVisible();
    expect(input).toHaveTextContent("");
    expect(sent.map((call) => call.name)).not.toContain("send_chat_message");
  });

  it("keeps the lane composer while the thread waits on an answer", async () => {
    serve(windowOf(brief));
    serveThread([decision]);
    renderConversation({ thread: taskThread({ awaitingAt: BASE + 40, awaitingQuestion: "Which path?" }) });
    expect(await screen.findByText(decision.body)).toBeVisible();
    expect(screen.queryByRole("radio", { name: "To Dori" })).toBeNull();
    expect(composerInput()).toBeVisible();
  });

  it("sends a closed lane's text to the lane that continues it, never to its thread", async () => {
    serve(windowOf(brief));
    const sent = serveThread([report(1, "Lane ap-7-1 started.", 20), decision]);
    const sends = answerSends({ ok: true, delivery: "starting", laneKey: "ap-7-1-c1" });
    renderClosedConversation(taskThread());
    expect(await screen.findByText(decision.body)).toBeVisible();
    sendFromClosed("Go on");
    await waitFor(() => expect(sends).toEqual([sentAs("Go on")]));
    expect(sent.map((call) => call.name)).not.toContain("send_chat_message");
  });

  it("offers Retry under a thread's card when a closed lane's read was refused", async () => {
    const reads = serve({ ok: false, code: "slow", error: "omo thread read timed out" }, windowOf(brief));
    serveThread([decisionCard]);
    renderClosedConversation(taskThread());
    expect(await screen.findByText(decisionCard.body)).toBeVisible();
    expect(await screen.findByText(t.slow)).toHaveAttribute("role", "status");
    expect(reads).toEqual([ALL]);

    fireEvent.click(screen.getByRole("button", { name: en.common.retry }));
    expect(await screen.findByText(brief.text)).toBeVisible();
    expect(screen.getByText(decisionCard.body)).toBeVisible();
    expect(screen.queryByRole("button", { name: en.common.retry })).toBeNull();
    expect(reads).toEqual([ALL, ALL]);
  });

  it("reads a closed lane again when shown again after a refusal, and not after a good read", async () => {
    const reads = serve({ ok: false, code: "slow", error: "omo thread read timed out" }, windowOf(brief));
    serveThread([decisionCard]);
    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const refused = renderClosedConversation(taskThread(), queryClient);
    expect(await screen.findByText(t.slow)).toBeVisible();
    expect(reads).toEqual([ALL]);
    refused.unmount();

    const read = renderClosedConversation(taskThread(), queryClient);
    expect(await screen.findByText(brief.text)).toBeVisible();
    expect(reads).toEqual([ALL, ALL]);
    read.unmount();

    renderClosedConversation(taskThread(), queryClient);
    expect(screen.getByText(brief.text)).toBeVisible();
    // A read started by showing it would be under way already.
    expect(queryClient.isFetching({ queryKey: ["lane-conversation", "ap-7-1", "closed"] })).toBe(0);
    expect(reads).toEqual([ALL, ALL]);
  });

  it("shows forms without their answer summaries and without marking hidden reports read", async () => {
    serve(windowOf(brief));
    const item = { id: "A", question: "Where?", options: ["Here"], details: [], recommend: null, allowText: false };
    const answers = [{ item: "A", choice: 1, text: null }];
    const sent = serveThread([
      report(1, "Lane ap-7-1 started.", 20),
      report(2, "", 40, {
        form: {
          form: { title: "Destination", items: [item] },
          draft: [], draftAt: null, submitted: { at: BASE + 41, answerId: 3, answers, note: null },
        },
      }),
      report(3, "Stay here", 41, { author: "user", formOf: { messageId: 2, answers, note: null } }),
      report(4, "Other answer", 42, { author: "user", formOf: { messageId: 1, answers, note: null } }),
    ]);
    renderConversation({ thread: taskThread() });
    expect(await screen.findByText("Destination")).toBeVisible();
    // The card says what it asks for, as the prompt a lane waits on does.
    expect(screen.getByText(en.chat.laneRequest)).toBeVisible();
    expect(screen.queryByText("Stay here")).toBeNull();
    expect(screen.queryByText("Other answer")).toBeNull();
    expect(sent.map((call) => call.name)).not.toContain("mark_chat_read");
  });

  it("puts a file attached to a question without options on the lane's machine and its path into the answer", async () => {
    serve(windowOf(brief));
    const item = { question: "Question", details: [], recommend: null, allowText: true };
    const sent = serveThread([
      report(2, "", 40, {
        form: {
          form: {
            title: "Sample data",
            items: [
              { ...item, id: "Q1", options: [] },
              { ...item, id: "Q2", options: [], oneTime: true },
              { ...item, id: "Q3", options: ["Here"] },
            ],
          },
          draft: [], draftAt: null, submitted: null,
        },
      }),
    ]);
    const other = globalThis.fetch;
    const files: string[] = [];
    vi.stubGlobal("fetch", vi.fn(async (path: string, init?: RequestInit) => {
      if (!path.startsWith("/api/supervisor/lanes/ap-7-1/files?")) return other(path, init);
      files.push(path);
      return Response.json({ ok: true, path: "/r/briefs/a0001/data.csv" });
    }));
    renderConversation({ thread: taskThread() });
    const picker = await screen.findByLabelText(t.attach, { selector: "input" });
    const field = screen.getByRole("textbox", { name: en.chat.form.ownAnswer });
    fireEvent.change(field, { target: { value: "Use this one" } });
    fireEvent.change(picker, { target: { files: [new File(["a,b"], "data.csv", { type: "text/csv" })] } });
    await waitFor(() => expect(field).toHaveValue("Use this one\n/r/briefs/a0001/data.csv\n"));
    expect(files).toEqual(["/api/supervisor/lanes/ap-7-1/files?name=data.csv"]);
    expect(sent.map((call) => call.name)).not.toContain("submit_chat_form");
    for (const tab of [/^2\/3/, /^3\/3/]) {
      fireEvent.click(screen.getByRole("tab", { name: tab }));
      expect(screen.queryByLabelText(t.attach, { selector: "input" })).toBeNull();
    }
  });

  it("shows a form as its dialog's content in place, items named 1/2 and 2/2, and submits it there to stay at its review", async () => {
    serve(windowOf(brief));
    const sent = serveThread([interview]);
    renderConversation({ thread: taskThread() });
    const conversation = await screen.findByRole("region", { name: "Conversation of ap-7-1" });
    expect(await within(conversation).findByText("Toodo #7")).toBeVisible();
    // No card opens a dialog: the form's tabs are in the conversation, named by the items' places in it.
    expect(within(conversation).queryByRole("button", { name: "Open" })).toBeNull();
    // An item's tab is named by its place, then by the mark that says whether it is answered.
    const tabs = within(conversation).getAllByRole("tab");
    expect(tabs).toHaveLength(3);
    expect(tabs[0]).toHaveAccessibleName(/^1\/2\D/);
    expect(tabs[1]).toHaveAccessibleName(/^2\/2\D/);
    expect(tabs[2]).toHaveAccessibleName(en.chat.form.review);
    expect(within(conversation).getByRole("tabpanel", { name: "1/2" })).toHaveTextContent(
      "Which store should the cache use?",
    );

    fireEvent.click(within(conversation).getByRole("radio", { name: /Redis/ }));
    fireEvent.click(within(conversation).getByRole("button", { name: en.chat.form.next }));
    fireEvent.click(within(conversation).getByRole("radio", { name: /Next month/ }));
    fireEvent.click(within(conversation).getByRole("button", { name: en.chat.form.next }));
    fireEvent.click(within(conversation).getByRole("button", { name: en.chat.form.submit }));
    await waitFor(() =>
      expect(sent).toContainEqual({
        name: "submit_chat_form",
        args: {
          messageId: 2,
          answers: [
            { item: "D1", choice: 2, text: null },
            { item: "D2", choice: 2, text: null },
          ],
          clientId: expect.any(String),
          note: null,
        },
      }),
    );
    // It stays at its review, whose button says the answers are submitted until one changes, and the form card shows
    // its submitted answers.
    expect(await within(conversation).findByRole("button", { name: en.chat.form.submittedButton })).toHaveAttribute(
      "aria-disabled",
      "true",
    );
    expect(
      within(conversation).getByText(/The form closes once the agent takes the answers; until then, change an answer/),
    ).toBeVisible();
    expect(within(conversation).getByRole("tab", { name: en.chat.form.review })).toHaveAttribute(
      "aria-selected",
      "true",
    );
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(conversation).toHaveTextContent(/Toodo #7.*Submitted/);
  });

  it("shows a decision card as its dialog's question and answers with the option chosen under its button's key", async () => {
    serve(windowOf(brief));
    // Dori posts its cards changeable, so that the owner may choose again until it closes them.
    const sent = serveThread([{ ...decisionCard, changeable: true }]);
    renderConversation({ thread: taskThread() });
    const conversation = await screen.findByRole("region", { name: "Conversation of ap-7-1" });
    expect(await within(conversation).findByText(decisionCard.body)).toBeVisible();
    expect(within(conversation).getByText(en.chat.laneDecision)).toBeVisible();
    // The buttons' labels are its options, numbered once, the one Dori marks primary recommended; none answers alone.
    expect(within(conversation).getByRole("radio", { name: /^1\. A new file\s*Recommended$/ })).not.toBeChecked();
    const redis = within(conversation).getByRole("radio", { name: /^2\. Redis$/ });
    expect(within(conversation).queryByRole("button", { name: "2. Redis" })).toBeNull();
    const answer = within(conversation).getByRole("button", { name: t.answer });
    expect(answer).toHaveAttribute("aria-disabled", "true");

    fireEvent.click(redis);
    fireEvent.click(answer);
    await waitFor(() =>
      expect(sent).toContainEqual({
        name: "choose_chat_action",
        args: { messageId: 2, key: "d17:2", clientId: expect.any(String) },
      }),
    );
    // The owner's choice follows the card as a line that names it, and the card shows it chosen.
    const chose = en.chat.chose.replace("{choice}", "2. Redis");
    expect(await within(conversation).findByText((_, element) => element?.textContent === chose)).toBeVisible();
    expect(within(conversation).getByRole("radio", { name: /^2\. Redis$/ })).toBeChecked();
    expect(answer).toHaveAttribute("aria-disabled", "true");
    expect(sent.map((call) => call.name)).not.toContain("send_chat_message");
  });

  it("leaves the card's own options list out of the question, since the options show once as radios", async () => {
    serve(windowOf(brief));
    serveThread([
      {
        ...decisionCard,
        body: "Which view should it use?\n\n1. Tabs \u2190 \uCD94\uCC9C\n2. Split view",
        actions: [
          { key: "d17:1", label: "1. Tabs", style: "primary" },
          { key: "d17:2", label: "2. Split view" },
        ],
      },
    ]);
    renderConversation({ thread: taskThread() });
    const conversation = await screen.findByRole("region", { name: "Conversation of ap-7-1" });
    expect(await within(conversation).findByText("Which view should it use?")).toBeVisible();
    expect(within(conversation).queryByText(/Tabs \u2190/)).toBeNull();
    expect(within(conversation).getAllByText(/Tabs/)).toHaveLength(1);
    expect(within(conversation).getAllByText(/Split view/)).toHaveLength(1);
    expect(within(conversation).getByRole("radio", { name: /^1\. Tabs\s*Recommended$/ })).toBeVisible();
    expect(within(conversation).getByRole("radio", { name: /^2\. Split view$/ })).toBeVisible();
  });

  it("keeps a decision card's whole text when it holds no list of the card's options", async () => {
    serve(windowOf(brief));
    serveThread([{ ...decisionCard, body: "Which store?\n\n1. A different list\n2. Not the options" }]);
    renderConversation({ thread: taskThread() });
    const conversation = await screen.findByRole("region", { name: "Conversation of ap-7-1" });
    expect(await within(conversation).findByText("Which store?")).toBeVisible();
    expect(within(conversation).getByText(/A different list/)).toBeVisible();
    expect(within(conversation).getByText(/Not the options/)).toBeVisible();
  });

  it("posts the owner's own words on a decision card to the thread as `d17: <text>` and lists them as the card's pair", async () => {
    serve(windowOf({ ...brief, at: msAt(10) }));
    const sent = serveThread([decisionCard]);
    renderConversation({ thread: taskThread() });
    const conversation = await screen.findByRole("region", { name: "Conversation of ap-7-1" });
    const field = await within(conversation).findByRole("textbox", { name: en.chat.form.ownAnswer });
    const answer = within(field.closest("form")!).getByRole("button", { name: t.answer });
    expect(answer).toHaveAttribute("aria-disabled", "true");

    // An answer too long for the decision says so and is held back.
    fireEvent.change(field, { target: { value: "x".repeat(DECISION_TEXT_MAX + 1) } });
    expect(within(conversation).getByText(t.tooLong(DECISION_TEXT_MAX + 1, DECISION_TEXT_MAX))).toBeVisible();
    expect(answer).toHaveAttribute("aria-disabled", "true");

    fireEvent.change(field, { target: { value: "  Use the existing SQLite store\n" } });
    expect(answer).not.toHaveAttribute("aria-disabled", "true");
    fireEvent.click(answer);
    await waitFor(() =>
      expect(sent).toContainEqual({
        name: "send_chat_message",
        args: {
          place: { thread: THREAD },
          body: "d17: Use the existing SQLite store",
          clientId: expect.any(String),
          attachments: [],
          replyTo: null,
        },
      }),
    );
    // The thread is read again: the answer follows its card as the owner's words alone, and the field empties.
    expect(await within(conversation).findByText("Use the existing SQLite store")).toBeVisible();
    expect(conversation).toHaveTextContent(/Which store should the cache use\?.*Use the existing SQLite store/);
    expect(conversation).not.toHaveTextContent("d17:");
    expect(field).toHaveValue("");
  });

  it("keeps own words that could not be posted, says why, and posts them again under the same client id", async () => {
    serve(windowOf(brief));
    const sent = serveThread([decisionCard]);
    // The server refuses the first post; the next reaches the thread.
    const refused: unknown[] = [];
    const other = globalThis.fetch;
    vi.stubGlobal(
      "fetch",
      vi.fn(async (path: string, init?: RequestInit) => {
        if (path !== "/api/rpc/send_chat_message" || refused.length > 0) return other(path, init);
        refused.push(JSON.parse(String(init?.body)));
        const error = { kind: "invalidInput", code: "invalidInput", message: "The thread is busy." };
        return Response.json(error, { status: 400 });
      }),
    );
    renderConversation({ thread: taskThread() });
    const field = await screen.findByRole("textbox", { name: en.chat.form.ownAnswer });
    const answer = within(field.closest("form")!).getByRole("button", { name: t.answer });
    fireEvent.change(field, { target: { value: "Use the existing SQLite store" } });
    fireEvent.click(answer);
    expect(await screen.findByText(t.answerFailed("The thread is busy."))).toHaveAttribute("role", "alert");
    expect(field).toHaveValue("Use the existing SQLite store");

    fireEvent.click(answer);
    await waitFor(() => expect(field).toHaveValue(""));
    // Sent again as it was, client id and all, so the thread stores it once should the first try have reached it.
    expect(sent.filter((call) => call.name === "send_chat_message").map((call) => call.args)).toEqual(refused);
    expect(screen.queryByText(t.answerFailed("The thread is busy."))).toBeNull();
  });

  it("shows a closed decision's options read only with the owner's choice, as a closed lane does, and takes no words", async () => {
    serve(windowOf(brief));
    const choice = { key: "d17:2", at: BASE + 45, choiceId: 3 };
    serveThread([{ ...decisionCard, chosen: choice, choices: [choice], actionsClosed: { at: BASE + 50 } }]);
    const { unmount } = renderConversation({ thread: taskThread() });
    expect(await screen.findByText(decisionCard.body)).toBeVisible();
    expect(screen.getByRole("radio", { name: /^2\. Redis$/ })).toBeChecked();
    for (const radio of screen.getAllByRole("radio")) expect(radio).toBeDisabled();
    expect(screen.getByText(en.chat.choiceApplied)).toBeVisible();
    expect(screen.queryByRole("textbox", { name: en.chat.form.ownAnswer })).toBeNull();
    expect(screen.queryByRole("button", { name: t.answer })).toBeNull();
    expect(composerInput()).toBeVisible();
    unmount();

    serveThread([{ ...decisionCard, chosen: choice, choices: [choice] }]);
    renderClosedConversation(taskThread());
    expect(await screen.findByText(decisionCard.body)).toBeVisible();
    expect(screen.getByRole("radio", { name: /^2\. Redis$/ })).toBeChecked();
    for (const radio of screen.getAllByRole("radio")) expect(radio).toBeDisabled();
    expect(screen.getAllByRole("textbox")).toEqual([closedInput()]);
    expect(screen.queryByRole("button", { name: t.answer })).toBeNull();
  });

  it("takes the answer to an open decision in a closed lane while its task's thread is open", async () => {
    serve(windowOf(brief));
    const sent = serveThread([decisionCard]);
    renderClosedConversation(taskThread());
    const conversation = await screen.findByRole("region", { name: "Conversation of ap-7-1" });
    expect(await within(conversation).findByText(decisionCard.body)).toBeVisible();
    const redis = within(conversation).getByRole("radio", { name: /^2\. Redis$/ });
    expect(redis).toBeEnabled();
    const answer = within(conversation).getByRole("button", { name: t.answer });
    fireEvent.click(redis);
    fireEvent.click(answer);
    await waitFor(() =>
      expect(sent).toContainEqual({
        name: "choose_chat_action",
        args: { messageId: 2, key: "d17:2", clientId: expect.any(String) },
      }),
    );
  });

  it("lists the owner's own words to a decision after its card, showing their words alone, and no other text of theirs", async () => {
    serve(windowOf({ ...brief, at: msAt(10) }, { ...plan, at: msAt(50) }));
    serveThread([
      decisionCard,
      // Posted after the lane's next entry, it still pairs with its card.
      report(3, " D17:  Keep the cache in SQLite \n", 60, { author: "user" }),
      report(4, "Free post", 46, { author: "user" }),
      report(5, "d18: An answer to a decision this thread does not hold", 47, { author: "user" }),
    ]);
    renderConversation({ thread: taskThread() });
    const conversation = await screen.findByRole("region", { name: "Conversation of ap-7-1" });
    expect(await within(conversation).findByText("Keep the cache in SQLite")).toBeVisible();
    expect(conversation).toHaveTextContent(
      /Add the Conversation tab\..*Which store should the cache use\?.*Keep the cache in SQLite.*Reading lane-view\.tsx/,
    );
    // The field for another answer is the card's own, so the answer follows it as the card's pair.
    const field = within(conversation).getByRole("textbox", { name: en.chat.form.ownAnswer });
    const answer = within(conversation).getByText("Keep the cache in SQLite");
    expect(field.compareDocumentPosition(answer) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    for (const text of ["D17:", "Free post", "this thread does not hold"]) {
      expect(conversation).not.toHaveTextContent(text);
    }
  });

  /** Dori's card for request d479: no buttons and no form, with the request's head on its first line. */
  const requestHead = "[\uC694\uCCAD d479]";
  const requestCard = report(2, `${requestHead} Which branch should the release come from?\nIt blocks the build.`, 40);

  it("shows a past request card without a field to answer it", async () => {
    serve(windowOf(brief));
    serveThread([requestCard]);
    renderConversation({
      thread: taskThread({ awaitingAt: BASE + 40, awaitingQuestion: `${requestHead} Which branch should the release come from?` }),
    });
    const conversation = await screen.findByRole("region", { name: "Conversation of ap-7-1" });
    expect(await within(conversation).findByText(/Which branch should the release come from\?/)).toBeVisible();
    expect(within(conversation).getByText(en.chat.laneRequest)).toBeVisible();
    expect(within(conversation).queryByText(en.chat.laneDecision)).toBeNull();
    expect(within(conversation).queryByRole("button", { name: t.answer })).toBeNull();
  });

  it("lists the owner's own words to a request under its card, showing their words alone", async () => {
    serve(windowOf(brief));
    serveThread([requestCard, report(3, "d479: Release from main", 50, { author: "user" })]);
    renderConversation({ thread: taskThread() });
    const conversation = await screen.findByRole("region", { name: "Conversation of ap-7-1" });
    expect(await within(conversation).findByText("Release from main")).toBeVisible();
    expect(conversation).toHaveTextContent(/Which branch should the release come from\?.*Release from main/s);
    expect(conversation).not.toHaveTextContent("d479:");
  });
});

describe("LaneConversation's @ menu", () => {
  /** Lane ap-7-1's working folder as its runner lists it, folders first, and its folder src. */
  const root: LaneDirEntry[] = [
    { name: "docs", dir: true },
    { name: "src", dir: true },
    { name: "test-src", dir: true },
    { name: "README.md" },
    { name: "Src.md" },
  ];
  const src: LaneDirEntry[] = [{ name: "components", dir: true }, { name: "a.ts" }, { name: "b.ts" }];

  /** The names the menu lists, in order: each row is an entry's name over its path. */
  const listed = () =>
    within(screen.getByRole("listbox", { name: t.filesMenu }))
      .queryAllByRole("option")
      .map((option) => within(option).getAllByText(/./)[0].textContent);

  it("lists the lane's working folder after an @, folders first, and narrows it to the names typed without reading it again", async () => {
    serve(windowOf(brief));
    const reads = serveDir({ "": root });
    renderConversation();
    await screen.findByText(brief.text);

    typeInComposer("@");
    await waitFor(() => expect(listed()).toEqual(["docs/", "src/", "test-src/", "README.md", "Src.md"]));
    // Names that start with the text come first, then those that hold it, ignoring case, folders first in each.
    typeInComposer("@sr");
    await waitFor(() => expect(listed()).toEqual(["src/", "Src.md", "test-src/"]));
    expect(reads).toEqual([DIR]);
  });

  it("goes into the folder Tab picks, and the file then picked goes with the message as typed", async () => {
    serve(windowOf(brief));
    const reads = serveDir({ "": root, src });
    const sends = answerSends({ ok: true, delivery: "delivered" });
    renderConversation();
    await screen.findByText(brief.text);
    const input = composerInput();

    typeInComposer("@sr");
    await waitFor(() => expect(listed()).toEqual(["src/", "Src.md", "test-src/"]));
    fireEvent.keyDown(input, { key: "Tab" });
    // Nothing follows a folder's path, and the menu lists the folder.
    expect(input.textContent).toBe("@src/");
    await waitFor(() => expect(listed()).toEqual(["components/", "a.ts", "b.ts"]));
    expect(reads).toEqual([DIR, `${DIR}src`]);

    fireEvent.mouseDown(screen.getByText("a.ts"));
    expect(input.textContent).toBe("@src/a.ts ");
    fireEvent.keyDown(input, { key: "Enter" });
    await waitFor(() => expect(sends).toEqual([sentAs("@src/a.ts")]));
  });

  it("quotes a picked path that holds a space", async () => {
    serve(windowOf(brief));
    serveDir({ "": root, docs: [{ name: "release notes.md" }] });
    renderConversation();
    await screen.findByText(brief.text);

    typeInComposer("@docs/rel");
    fireEvent.mouseDown(await screen.findByText("release notes.md"));
    expect(composerInput().textContent).toBe('@"docs/release notes.md" ');
  });

  it("says why the folder could not be listed and sends what was typed as text", async () => {
    serve(windowOf(brief));
    const reads = serveDir({}, { ok: false, code: "unsupported", error: "the runner does not announce lane-dir-v1" });
    const sends = answerSends({ ok: true, delivery: "delivered" });
    renderConversation();
    await screen.findByText(brief.text);

    typeInComposer("@notes");
    const menu = await screen.findByRole("listbox", { name: t.filesMenu });
    expect(await within(menu).findByText(t.filesRunnerOutdated)).toBeVisible();
    fireEvent.keyDown(composerInput(), { key: "Enter" });
    await waitFor(() => expect(sends).toEqual([sentAs("@notes")]));
    expect(reads).toEqual([DIR]);
  });

  it("says the server needs an update when it answers the listing with a bare 404, and reads it once", async () => {
    serve(windowOf(brief));
    const reads: string[] = [];
    const other = globalThis.fetch;
    vi.stubGlobal(
      "fetch",
      vi.fn(async (path: string, init?: RequestInit) => {
        if (!path.startsWith(DIR)) return other(path, init);
        reads.push(path);
        return new Response(null, { status: 404 });
      }),
    );
    renderConversation();
    await screen.findByText(brief.text);

    typeInComposer("@notes");
    const menu = await screen.findByRole("listbox", { name: t.filesMenu });
    expect(await within(menu).findByText(t.filesServerOutdated)).toBeVisible();
    typeInComposer("@notes2");
    await waitFor(() => expect(within(menu).getByText(t.filesServerOutdated)).toBeVisible());
    expect(reads).toEqual([DIR]);
  });
});

describe("LaneConversation's / menu", () => {
  const COMMANDS = "/api/supervisor/lanes/ap-7-1/commands";
  const commands: LaneCommand[] = [
    { name: "goal", description: "Set the goal" },
    { name: "todo", description: "Show the to-do list" },
    { name: "reload-goal" },
    { name: "skill:goal-review", description: "Review the goal" },
  ];

  /** Answers the reads of the lane's commands with `reply`; returns the paths read. */
  function serveCommands(reply: LaneCommandsReply): string[] {
    const reads: string[] = [];
    const other = globalThis.fetch;
    vi.stubGlobal(
      "fetch",
      vi.fn(async (path: string, init?: RequestInit) => {
        if (path !== COMMANDS) return other(path, init);
        reads.push(path);
        return Response.json(reply, { status: reply.ok ? 200 : 503 });
      }),
    );
    return reads;
  }

  const menu = () => screen.queryByRole("listbox", { name: t.commandsMenu });
  const listed = () =>
    within(screen.getByRole("listbox", { name: t.commandsMenu }))
      .queryAllByRole("option")
      .map((option) => within(option).getAllByText(/./)[0].textContent);

  it("lists the lane's commands with what they do, narrows them, and picks one that takes arguments", async () => {
    serve(windowOf(brief));
    const reads = serveCommands({ ok: true, commands });
    const sends = answerSends({ ok: true, delivery: "delivered", command: { outcome: "started" } });
    renderConversation();
    await screen.findByText(brief.text);
    const input = composerInput();

    typeInComposer("/");
    await waitFor(() => expect(listed()).toEqual(["/goal", "/todo", "/reload-goal", "/skill:goal-review"]));
    expect(screen.getByText("Show the to-do list")).toBeVisible();
    // Names, a skill's too, that start with the text come first.
    typeInComposer("/go");
    await waitFor(() => expect(listed()).toEqual(["/goal", "/skill:goal-review", "/reload-goal"]));
    expect(reads).toHaveLength(1);
    fireEvent.keyDown(input, { key: "ArrowDown" });
    fireEvent.keyDown(input, { key: "Tab" });
    expect(input.textContent).toBe("/skill:goal-review ");

    typeInComposer("/skill:goal-review the plan");
    fireEvent.keyDown(input, { key: "Enter" });
    await waitFor(() => expect(sends).toEqual([sentAs("/skill:goal-review the plan")]));
    expect(await screen.findByText(t.commandOutcome.started)).toBeVisible();
  });

  it("stays shut for a / further on, a path and a name no command has, which Enter sends", async () => {
    serve(windowOf(brief));
    serveCommands({ ok: true, commands });
    serveDir({ "": [{ name: "src", dir: true }] });
    const sends = answerSends({ ok: true, delivery: "delivered" });
    renderConversation();
    await screen.findByText(brief.text);

    typeInComposer("/");
    await waitFor(() => expect(menu()).not.toBeNull());
    for (const text of ["look in /", "/repo/src/a.ts", "/goal do /"]) {
      typeInComposer(text);
      await waitFor(() => expect(menu()).toBeNull());
    }
    // The `@` menu still opens after a command.
    typeInComposer("/goal @");
    expect(await screen.findByRole("listbox", { name: t.filesMenu })).toBeVisible();
    typeInComposer("/nothing");
    await waitFor(() => expect(menu()).toBeNull());
    fireEvent.keyDown(composerInput(), { key: "Enter" });
    await waitFor(() => expect(sends).toEqual([sentAs("/nothing")]));
  });

  it("offers a command's arguments only after it, found by name or description", async () => {
    serve(windowOf(brief));
    serveCommands({ ok: true, commands: [
      { name: "model", description: "Change the model" },
      { name: "model acme/large", description: "Big One (current)" },
      { name: "model acme/small", description: "Little One" },
      ...commands,
    ] });
    const sends = answerSends({ ok: true, delivery: "delivered", command: { outcome: "ran", output: "The model is now acme/small." } });
    renderConversation();
    await screen.findByText(brief.text);
    typeInComposer("/mo");
    await waitFor(() => expect(listed()).toEqual(["/model"]));
    typeInComposer("/model ");
    await waitFor(() => expect(listed()).toEqual(["acme/large", "acme/small"]));
    typeInComposer("/model little");
    await waitFor(() => expect(listed()).toEqual(["acme/small"]));
    const input = composerInput();
    fireEvent.keyDown(input, { key: "Tab" });
    expect(input.textContent).toBe("/model acme/small ");
    await waitFor(() => expect(menu()).toBeNull());
    fireEvent.keyDown(input, { key: "Enter" });
    await waitFor(() => expect(sends).toEqual([sentAs("/model acme/small")]));
    expect(await screen.findByText("The model is now acme/small.")).toBeVisible();
  });

  it("asks a running command how it ended, also after a reload, and keeps it past the next text", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"], shouldAdvanceTime: true });
    serve(windowOf(brief));
    const running = { ok: true, delivery: "delivered", command: { outcome: "running" } } as const;
    const sends = answerSends(running, { ok: true, delivery: "delivered", command: { outcome: "busy" } }, running,
      { ok: true, delivery: "delivered", command: { outcome: "ran", output: "Compacted the conversation." } });
    const { unmount } = renderConversation();
    await screen.findByText(brief.text);
    typeInComposer("/compact");
    fireEvent.keyDown(composerInput(), { key: "Enter" });
    expect(await screen.findByText(t.commandOutcome.running)).toBeVisible();
    typeInComposer("/compact again");
    fireEvent.keyDown(composerInput(), { key: "Enter" });
    expect(await screen.findByText(t.commandOutcome.busy)).toBeVisible();
    expect(screen.getByText(t.commandOutcome.running)).toBeVisible();
    await act(() => vi.advanceTimersByTimeAsync(2_000));
    expect(sends).toHaveLength(3);
    unmount();

    renderConversation();
    expect(await screen.findByText(t.commandOutcome.running)).toBeVisible();
    await act(() => vi.advanceTimersByTimeAsync(2_000));
    expect(await screen.findByText("Compacted the conversation.")).toBeVisible();
    expect(new Set([sends[0], sends[2], sends[3]].map((send) => send.clientId)).size).toBe(1);
    await act(() => vi.advanceTimersByTimeAsync(10_000));
    expect(sends).toHaveLength(4);
  });

  it("says why there is no list and sends what was typed", async () => {
    serve(windowOf(brief));
    serveCommands({ ok: false, code: "no-bridge", error: "RUNNER_LANE_NO_BRIDGE ap-7-1" });
    const sends = answerSends({ ok: true, delivery: "delivered" });
    renderConversation();
    await screen.findByText(brief.text);

    typeInComposer("/goal");
    expect(await screen.findByText(t.commandsNoBridge)).toBeVisible();
    fireEvent.keyDown(composerInput(), { key: "Enter" });
    await waitFor(() => expect(sends).toEqual([sentAs("/goal")]));
  });

  it("shows what a command said, or that it needs the terminal, until the next text is sent", async () => {
    serve(windowOf(brief));
    answerSends({ ok: true, delivery: "delivered", command: { outcome: "ran", output: "No goal is set." } });
    renderConversation();
    await screen.findByText(brief.text);

    typeInComposer("/goal show");
    fireEvent.keyDown(composerInput(), { key: "Enter" });
    expect(await screen.findByText("No goal is set.")).toBeVisible();
    answerSends({ ok: true, delivery: "delivered", command: { outcome: "terminal" } });
    typeInComposer("/model x");
    fireEvent.keyDown(composerInput(), { key: "Enter" });
    expect(await screen.findByText(t.commandOutcome.terminal)).toBeVisible();
    expect(screen.queryByText("No goal is set.")).toBeNull();
  });
});

describe("suggestedEntries", () => {
  it("list at most 50 entries", () => {
    const entries = Array.from({ length: 60 }, (_, index): LaneDirEntry => ({ name: `f${index}.ts` }));
    expect(suggestedEntries(entries, "")).toEqual(entries.slice(0, 50));
  });
});

describe("thinkingDuration", () => {
  it("writes a duration as omo's terminal does: milliseconds, then seconds to a tenth, then two whole units", () => {
    expect(thinkingDuration(0)).toBe("0ms");
    expect(thinkingDuration(20)).toBe("20ms");
    expect(thinkingDuration(999)).toBe("999ms");
    // Seconds to a tenth under a minute, a whole second included.
    expect(thinkingDuration(1_000)).toBe("1.0s");
    expect(thinkingDuration(1_234)).toBe("1.2s");
    expect(thinkingDuration(59_900)).toBe("59.9s");
    // Past that, whole minutes and seconds, then hours and minutes, then days and hours.
    expect(thinkingDuration(60_000)).toBe("1m 0s");
    expect(thinkingDuration(65_432)).toBe("1m 5s");
    expect(thinkingDuration(3_599_999)).toBe("59m 59s");
    expect(thinkingDuration(3_725_000)).toBe("1h 2m");
    expect(thinkingDuration(97_200_000)).toBe("1d 3h");
  });
});
