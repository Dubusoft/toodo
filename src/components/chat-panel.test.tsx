import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { useState } from "react";
import { afterEach, beforeAll, beforeEach, describe, expect, it, onTestFinished, vi } from "vitest";
import { Chat } from "@/components/chat-panel";
import { suggestedTasks } from "@/components/chat/composer";
import { receipt } from "@/components/chat/messages";
import { pastThreads } from "@/components/chat/place-list";
import { totalUnread } from "@/components/chat/unread";
import { commands, events, type ChatChannel, type ChatMessage, type ChatThread, type ChatTyping, type Task } from "@/lib/bindings";
import { flushChatOutbox } from "@/lib/chat-outbox";
import { uploadChatAttachment } from "@/lib/queries";
import { taskChats } from "@/lib/task-chats";
import { apiRequest } from "@/web/session";

vi.mock("@/lib/queries", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/queries")>()),
  uploadChatAttachment: vi.fn(),
}));

vi.mock("@/web/session", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/web/session")>()),
  apiRequest: vi.fn(async (path: string) => new Response(path)),
}));

vi.mock("@/lib/bindings", () => ({
  commands: {
    listChat: vi.fn(),
    sendChatMessage: vi.fn(),
    chooseChatAction: vi.fn(),
    searchChat: vi.fn(),
    markChatRead: vi.fn(),
    listChatChannels: vi.fn(),
    reorderChatChannels: vi.fn(),
    listChatThreads: vi.fn(),
    createChatChannel: vi.fn(),
    updateChatChannel: vi.fn(),
    deleteChatChannel: vi.fn(),
    deleteChatMessage: vi.fn(),
    createChatThread: vi.fn(),
    updateChatThread: vi.fn(),
    listTasks: vi.fn(),
  },
  events: { chatTyping: { listen: vi.fn() } },
}));

const mocked = vi.mocked(commands);
const mockedEvents = vi.mocked(events, { deep: true });

function message(id: number, author: ChatMessage["author"], body: string, overrides: Partial<ChatMessage> = {}): ChatMessage {
  return {
    id,
    channelId: 1,
    threadId: null,
    author,
    body,
    at: 1700000000 + id,
    deliveredAt: null,
    ackedAt: null,
    handledAt: null,
    handledReplyId: null,
    handledTaskId: null,
    overdue: false,
    actions: [],
    chosen: null,
    choiceOf: null,
    attachments: [],
    ...overrides,
  };
}

function channel(id: number, name: string, overrides: Partial<ChatChannel> = {}): ChatChannel {
  return { id, name, push: true, createdAt: 1, unread: 0, ...overrides };
}

function thread(id: number, title: string, overrides: Partial<ChatThread> = {}): ChatThread {
  return {
    id,
    channelId: 1,
    title,
    taskId: null,
    status: "open",
    createdAt: 1,
    closedAt: null,
    awaitingAt: null,
    unread: 0,
    lastMessageAt: null,
    lastMessage: null,
    stickyNoteId: null,
    ...overrides,
  };
}

function task(id: number, status: Task["status"], refs: string[] = []): Task {
  return { id, title: `Task ${id}`, status, refs, dependsOn: [], timeline: [], notes: [] } as unknown as Task;
}

/** The open tasks the app loads; it loads no finished ones. */
function serveTasks(tasks: Task[]) {
  mocked.listTasks.mockImplementation(async (filter) => ({
    status: "ok",
    data: filter?.statuses?.includes("done") ? [] : tasks,
  }));
}

function serve(messages: ChatMessage[], channels = [channel(1, "general")], threads: ChatThread[] = []) {
  mocked.listChat.mockResolvedValue({
    status: "ok",
    data: { agent: { name: "Helper", avatarUrl: null }, messages, hasEarlier: false, typingUntil: null },
  });
  mocked.listChatChannels.mockResolvedValue({ status: "ok", data: channels });
  mocked.listChatThreads.mockResolvedValue({ status: "ok", data: threads });
}

function OpenableChat({ onShowTask }: { onShowTask: (id: number) => void }) {
  const [open, setOpen] = useState(false);
  return <Chat open={open} onOpenChange={setOpen} onShowTask={onShowTask} />;
}

function renderChat(onShowTask: (id: number) => void = () => {}) {
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  render(
    <QueryClientProvider client={queryClient}>
      <OpenableChat onShowTask={onShowTask} />
    </QueryClientProvider>,
  );
  return queryClient;
}

beforeAll(() => {
  // jsdom has no modal dialogs; Astryx Dialog opens its <dialog> with showModal.
  HTMLDialogElement.prototype.showModal ??= function (this: HTMLDialogElement) {
    this.setAttribute("open", "");
  };
  HTMLDialogElement.prototype.close ??= function (this: HTMLDialogElement) {
    this.removeAttribute("open");
  };
});

// The Markdown renderer is lazy-loaded; transform it once here so no test pays for that within its timeout.
beforeAll(async () => {
  await import("@/components/markdown");
});

beforeEach(() => {
  localStorage.clear();
  mockedEvents.chatTyping.listen.mockResolvedValue(() => {});
  mocked.markChatRead.mockResolvedValue({ status: "ok", data: null });
  serveTasks([]);
});

/** A stand-in for the browser's speech recognition that the test feeds results to. */
class FakeRecognition {
  static started: FakeRecognition[] = [];
  lang = "";
  continuous = false;
  interimResults = false;
  onstart: (() => void) | null = null;
  onend: (() => void) | null = null;
  onresult: ((event: unknown) => void) | null = null;
  start() {
    FakeRecognition.started.push(this);
    this.onstart?.();
  }
  stop() {
    this.onend?.();
  }
  abort() {
    this.onend?.();
  }
  say(transcript: string, isFinal: boolean) {
    this.onresult?.({ resultIndex: 0, results: [Object.assign([{ transcript }], { isFinal })] });
  }
}

describe("voice input", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    Reflect.deleteProperty(navigator, "mediaDevices");
    FakeRecognition.started = [];
  });

  it("shows no microphone where the browser has no speech recognition", async () => {
    serve([]);
    renderChat();
    fireEvent.click(await screen.findByRole("button", { name: "Open chat" }));
    await screen.findByRole("combobox");
    expect(screen.queryByRole("button", { name: "Voice input" })).not.toBeInTheDocument();
  });

  it("writes each phrase the person says after the draft, in the browser's language", async () => {
    vi.stubGlobal("webkitSpeechRecognition", FakeRecognition);
    serve([]);
    renderChat();
    fireEvent.click(await screen.findByRole("button", { name: "Open chat" }));
    const input = await screen.findByRole("combobox");

    fireEvent.click(screen.getByRole("button", { name: "Voice input" }));
    const recognition = FakeRecognition.started[0];
    expect(recognition.lang).toBe(navigator.language);
    act(() => recognition.say("call the bank", false));
    expect(await screen.findByText("call the bank")).toBeInTheDocument();
    act(() => recognition.say("call the bank", true));
    await waitFor(() => expect(input).toHaveTextContent("call the bank"));

    // The microphone stays while it listens, so the draft does not turn it into the send button.
    expect(screen.getByRole("button", { name: "Voice input" })).toBeInTheDocument();
    act(() => recognition.say("tomorrow", true));
    await waitFor(() => expect(input).toHaveTextContent("call the bank tomorrow"));
  });

  it("puts the send button in the microphone's place while there is a draft", async () => {
    vi.stubGlobal("webkitSpeechRecognition", FakeRecognition);
    serve([]);
    renderChat();
    fireEvent.click(await screen.findByRole("button", { name: "Open chat" }));
    const input = await screen.findByRole("combobox");
    expect(screen.getByRole("button", { name: "Voice input" })).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Send" })).not.toBeInTheDocument();

    fireEvent.input(input, { target: { textContent: "Hi" } });
    expect(await screen.findByRole("button", { name: "Send" })).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Voice input" })).not.toBeInTheDocument();

    fireEvent.input(input, { target: { textContent: "" } });
    expect(await screen.findByRole("button", { name: "Voice input" })).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Send" })).not.toBeInTheDocument();
  });

  it("leaves the microphone to speech recognition while it listens", async () => {
    // On Android the microphone serves one capture at a time: a second one leaves recognition deaf.
    const getUserMedia = vi.fn(() => new Promise<MediaStream>(() => {}));
    Object.defineProperty(navigator, "mediaDevices", { configurable: true, value: { getUserMedia } });
    vi.stubGlobal("webkitSpeechRecognition", FakeRecognition);
    serve([]);
    renderChat();
    fireEvent.click(await screen.findByRole("button", { name: "Open chat" }));
    await screen.findByRole("combobox");

    fireEvent.click(screen.getByRole("button", { name: "Voice input" }));
    expect(FakeRecognition.started).toHaveLength(1);
    expect(await screen.findByText("Listening...")).toBeInTheDocument();
    expect(getUserMedia).not.toHaveBeenCalled();
  });

  describe("auto-send", () => {
    /** Opens the chat, starts dictation, and lets the test drive time from then on. */
    async function dictate() {
      vi.stubGlobal("webkitSpeechRecognition", FakeRecognition);
      mocked.sendChatMessage.mockResolvedValue({ status: "ok", data: message(2, "user", "sent") });
      serve([]);
      renderChat();
      fireEvent.click(await screen.findByRole("button", { name: "Open chat" }));
      const input = await screen.findByRole("combobox");
      vi.useFakeTimers();
      fireEvent.click(screen.getByRole("button", { name: "Voice input" }));
      return { input, recognition: FakeRecognition.started[0] };
    }
    const elapse = (ms: number) => act(() => vi.advanceTimersByTimeAsync(ms));
    const sentBodies = () => mocked.sendChatMessage.mock.calls.map((call) => call[1]);

    afterEach(() => vi.useRealTimers());

    it("sends what was said once the person stays silent, after a countdown it shows", async () => {
      const { recognition } = await dictate();
      act(() => recognition.say("call the bank", true));

      await elapse(1499);
      expect(screen.queryByRole("button", { name: "Cancel" })).not.toBeInTheDocument();
      await elapse(1);
      expect(screen.getByText("Sending in 2s...")).toBeInTheDocument();
      await elapse(1000);
      expect(screen.getByText("Sending in 1s...")).toBeInTheDocument();
      expect(mocked.sendChatMessage).not.toHaveBeenCalled();
      await elapse(1000);
      expect(sentBodies()).toEqual(["call the bank"]);
      expect(screen.queryByRole("button", { name: "Cancel" })).not.toBeInTheDocument();
    });

    it("waits again when the person goes on speaking after a pause or during the countdown", async () => {
      const { recognition } = await dictate();
      act(() => recognition.say("call the bank", true));
      await elapse(1000);
      act(() => recognition.say("tomorrow", false));
      await elapse(3000);
      expect(screen.queryByRole("button", { name: "Cancel" })).not.toBeInTheDocument();

      act(() => recognition.say("tomorrow", true));
      await elapse(1500);
      expect(screen.getByRole("button", { name: "Cancel" })).toBeInTheDocument();
      act(() => recognition.say("at", false));
      expect(screen.queryByRole("button", { name: "Cancel" })).not.toBeInTheDocument();
      await elapse(3000);
      expect(mocked.sendChatMessage).not.toHaveBeenCalled();

      act(() => recognition.say("at nine", true));
      await elapse(3500);
      expect(sentBodies()).toEqual(["call the bank tomorrow at nine"]);
    });

    it("counts down at once when the browser stops listening by itself", async () => {
      const { recognition } = await dictate();
      act(() => recognition.say("call the bank", true));
      act(() => recognition.onend?.());
      expect(screen.getByText("Sending in 2s...")).toBeInTheDocument();
      await elapse(2000);
      expect(sentBodies()).toEqual(["call the bank"]);
    });

    it("keeps the draft unsent for editing when the countdown is cancelled", async () => {
      const { input, recognition } = await dictate();
      act(() => recognition.say("call the bank", true));
      await elapse(1500);
      fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
      await elapse(10000);

      expect(mocked.sendChatMessage).not.toHaveBeenCalled();
      expect(input).toHaveTextContent("call the bank");
      // Listening stopped, so the send button is back for when the person is done editing.
      expect(screen.getByRole("button", { name: "Send" })).toBeInTheDocument();
    });

    it("never sends after the microphone is stopped by hand", async () => {
      const { recognition } = await dictate();
      act(() => recognition.say("call the bank", true));
      await elapse(500);
      fireEvent.click(screen.getByRole("button", { name: "Voice input" }));
      await elapse(10000);
      expect(mocked.sendChatMessage).not.toHaveBeenCalled();
    });

    it("leaves sending to the send button when it is turned off", async () => {
      localStorage.setItem("toodo-voice-auto-send", "off");
      const { recognition } = await dictate();
      act(() => recognition.say("call the bank", true));
      await elapse(10000);

      expect(screen.queryByRole("button", { name: "Cancel" })).not.toBeInTheDocument();
      expect(mocked.sendChatMessage).not.toHaveBeenCalled();
      fireEvent.click(screen.getByRole("button", { name: "Voice input" }));
      fireEvent.click(screen.getByRole("button", { name: "Send" }));
      await elapse(0);
      expect(sentBodies()).toEqual(["call the bank"]);
    });
  });
});

describe("receipts", () => {
  it("go from sent to read, staying sent once delivered, with a note only while overdue", () => {
    expect(receipt(message(1, "user", "Hi"))).toEqual({ status: "sent", note: null });
    expect(receipt(message(1, "user", "Hi", { deliveredAt: 2 })).status).toBe("sent");
    expect(receipt(message(1, "user", "Hi", { deliveredAt: 2, ackedAt: 3 })).status).toBe("read");
    expect(receipt(message(1, "user", "Hi", { overdue: true })).note).toBe("Waiting for an answer");
    expect(receipt(message(1, "user", "Hi", { deliveredAt: 2, ackedAt: 3, handledAt: 4, handledTaskId: 9 }))).toEqual({
      status: "read",
      note: null,
    });
  });
});

describe("suggested tasks", () => {
  const titled = (id: number, title: string) => ({ ...task(id, "planned"), title });
  const tasks = [titled(7, "Fix login"), titled(17, "Tune search"), titled(170, "Fix search"), titled(171, "Docs"), titled(1700, "Ship")];
  const ids = (query: string) => suggestedTasks(tasks, query).map((suggested) => suggested.id);

  it("list the latest tasks, newest first, for a bare #", () => {
    expect(ids("")).toEqual([1700, 171, 170, 17, 7]);
    const many = Array.from({ length: 12 }, (_, index) => titled(index + 1, `Task ${index + 1}`));
    expect(suggestedTasks(many, "").map((suggested) => suggested.id)).toEqual([12, 11, 10, 9, 8, 7, 6, 5, 4, 3]);
  });

  it("match digits against the start of the number, the exact number first, then newest first", () => {
    expect(ids("17")).toEqual([17, 1700, 171, 170]);
    expect(ids("170")).toEqual([170, 1700]);
    expect(ids("9")).toEqual([]);
  });

  it("match other text against the title, ignoring case", () => {
    expect(ids("fix")).toEqual([170, 7]);
  });
});

describe("pastThreads", () => {
  const archived = (tasks: Task[], threads: ChatThread[]) =>
    pastThreads(threads, taskChats(tasks, threads, Date.now() / 1000)).map((candidate) => candidate.id);

  it("archives the open thread of a planned, paused, or laneless in-progress task, but not one a lane works on", () => {
    const tasks = [task(7, "planned"), task(8, "planned", ["lane:paused-8"]), task(9, "in_progress"), task(10, "in_progress", ["lane:ap-10"])];
    const threads = [
      thread(5, "#7", { taskId: 7 }),
      thread(6, "#8", { taskId: 8 }),
      thread(7, "#9", { taskId: 9 }),
      thread(8, "#10", { taskId: 10 }),
    ];
    expect(archived(tasks, threads).sort()).toEqual([5, 6, 7]);
  });

  it("archives closed threads, those of done tasks, and those of no task, but never one awaiting an answer", () => {
    const tasks = [task(7, "done"), task(8, "planned")];
    const threads = [
      thread(5, "#7", { taskId: 7 }),
      thread(6, "Old", { status: "closed", closedAt: 3 }),
      thread(7, "Loose"),
      thread(8, "#8", { taskId: 8, awaitingAt: 4 }),
    ];
    expect(archived(tasks, threads).sort()).toEqual([5, 6, 7]);
  });
});

describe("unread messages", () => {
  it("add up over every channel and the threads of the listed tasks", () => {
    const channels = [channel(1, "general", { unread: 2 }), channel(2, "work", { unread: 3 })];
    const tasks = {
      needsAnswer: [{ task: task(8, "in_review"), thread: thread(5, "#8 Task 8", { taskId: 8, unread: 4 }) }],
      inProgress: [
        { task: task(9, "in_progress", ["lane:ap-9"]), thread: null },
        { task: task(10, "in_progress", ["lane:ap-10"]), thread: thread(6, "#10", { taskId: 10, unread: 7, status: "closed", closedAt: 5 }) },
      ],
    };
    expect(totalUnread(channels, tasks)).toBe(16);
    expect(totalUnread([], { needsAnswer: [], inProgress: [] })).toBe(0);
  });
});

describe("Chat", () => {
  it("opens over a task's details and comes back to the front on a pointer press", async () => {
    const root = document.documentElement;
    root.dataset.frontPanel = "details";
    onTestFinished(() => {
      delete root.dataset.frontPanel;
    });
    serve([], [channel(1, "general")]);
    renderChat();

    fireEvent.click(await screen.findByRole("button", { name: "Open chat" }));
    const chat = await screen.findByRole("dialog", { name: "Chat" });
    expect(root.dataset.frontPanel).toBeUndefined();

    root.dataset.frontPanel = "details";
    fireEvent.pointerDown(chat);
    expect(root.dataset.frontPanel).toBeUndefined();
  });

  it("badges every channel's unread messages and marks the shown one read", async () => {
    serve([message(1, "agent", "Earlier"), message(2, "agent", "New reply")], [
      channel(1, "general", { unread: 1 }),
      channel(2, "work", { unread: 2 }),
    ]);
    renderChat();

    fireEvent.click(await screen.findByRole("button", { name: "Open chat, 3 unread" }));

    // The agent's Markdown loads lazily and replaces its fallback, so the text is looked up again.
    await waitFor(() => expect(screen.getByText("New reply")).toBeInTheDocument());
    const channels = await screen.findByRole("list", { name: "Channels" });
    expect(within(channels).getByRole("button", { name: /work/ })).toHaveTextContent("2");
    await waitFor(() => expect(mocked.markChatRead).toHaveBeenCalledWith({ channel: 1 }, 2));
  });

  it.each([
    { name: "channel", place: { channel: 2 }, list: "Channels", row: /work/ },
    { name: "task thread", place: { thread: 5 }, list: "Opened", row: /#7/ },
  ])("leaves a $name's new message unread after a narrow panel goes back to the list", async ({ place, list, row }) => {
    const channels = (unread: number) => [channel(1, "general"), channel(2, "work", { unread: "channel" in place ? unread : 0 })];
    const threads = (unread: number) => [thread(5, "#7 Ship", { taskId: 7, unread: "thread" in place ? unread : 0 })];
    serve([message(1, "agent", "Earlier")], channels(0), threads(0));
    serveTasks([task(7, "in_progress", ["lane:ap-7"])]);
    const queryClient = renderChat();
    fireEvent.click(await screen.findByRole("button", { name: "Open chat" }));
    const placeRow = async () => within(await screen.findByRole("list", { name: list })).getByRole("button", { name: row });
    fireEvent.click(await placeRow());
    await waitFor(() => expect(mocked.markChatRead).toHaveBeenCalledWith(place, 1));

    // jsdom lays nothing out, so the conversation's column measures as hidden, as on a phone.
    fireEvent.click(screen.getByRole("button", { name: "Channels" }));
    serve([message(1, "agent", "Earlier"), message(2, "agent", "New reply")], channels(1), threads(1));
    await act(() => queryClient.invalidateQueries({ queryKey: ["chat"] }));

    expect(within(await placeRow()).getByText("1")).toBeInTheDocument();
    expect(mocked.markChatRead).not.toHaveBeenCalledWith(place, 2);

    fireEvent.click(await placeRow());
    await waitFor(() => expect(mocked.markChatRead).toHaveBeenCalledWith(place, 2));
  });

  it("marks a new message read while the conversation shows beside the list", async () => {
    // A wide panel lays out both columns, even with the list shown after going back on a narrower one.
    const laidOut = vi.spyOn(HTMLElement.prototype, "getClientRects").mockReturnValue([new DOMRect(0, 0, 400, 400)] as unknown as DOMRectList);
    onTestFinished(() => laidOut.mockRestore());
    serve([message(1, "agent", "Earlier")]);
    const queryClient = renderChat();
    fireEvent.click(await screen.findByRole("button", { name: "Open chat" }));
    await waitFor(() => expect(mocked.markChatRead).toHaveBeenCalledWith({ channel: 1 }, 1));

    fireEvent.click(screen.getByRole("button", { name: "Channels" }));
    serve([message(1, "agent", "Earlier"), message(2, "agent", "New reply")]);
    await act(() => queryClient.invalidateQueries({ queryKey: ["chat"] }));

    await waitFor(() => expect(mocked.markChatRead).toHaveBeenCalledWith({ channel: 1 }, 2));
  });

  it("marks only the refreshed newest message when opening a stale conversation", async () => {
    const earlier = message(1, "agent", "Earlier reply", { channelId: 2 });
    const newest = message(2, "agent", "New reply", { channelId: 2 });
    const view = {
      agent: { name: "Helper", avatarUrl: null }, messages: [earlier], hasEarlier: false, typingUntil: null,
    };
    let finishRefresh: (() => void) | undefined;
    const refresh = new Promise<Awaited<ReturnType<typeof commands.listChat>>>((resolve) => {
      finishRefresh = () => resolve({ status: "ok", data: { ...view, messages: [earlier, newest] } });
    });
    serve([], [channel(1, "general"), channel(2, "work", { unread: 1 })]);
    const general = await mocked.listChat({ channel: 1 }, null);
    mocked.listChat.mockImplementation((place) => place.channel === 2 ? refresh : Promise.resolve(general));
    mocked.markChatRead.mockClear();
    const client = renderChat();
    const key = ["chat", "messages", { channel: 2 }];
    client.setQueryData(key, { pages: [view], pageParams: [null] });
    await client.invalidateQueries({ queryKey: key });

    fireEvent.click(await screen.findByRole("button", { name: "Open chat, 1 unread" }));
    fireEvent.click(within(await screen.findByRole("list", { name: "Channels" })).getByRole("button", { name: /work/ }));
    expect(await screen.findByText("Earlier reply")).toBeInTheDocument();
    await act(async () => finishRefresh?.());

    expect(await screen.findByText("New reply")).toBeInTheDocument();
    await waitFor(() => expect(mocked.markChatRead).toHaveBeenCalledWith({ channel: 2 }, 2));
    expect(mocked.markChatRead).not.toHaveBeenCalledWith({ channel: 2 }, 1);
  });

  it("lists tasks waiting for an answer and lanes at work, and opens a task's thread", async () => {
    serve([], undefined, [
      thread(5, "#7 Ship", { taskId: 7, lastMessage: "[progress] ap-7 Tests pass", lastMessageAt: 9 }),
    ]);
    serveTasks([task(7, "in_progress", ["lane:ap-7"]), task(8, "in_review"), task(9, "in_progress")]);
    mocked.createChatThread.mockResolvedValue({ status: "ok", data: thread(6, "#8 Task 8", { taskId: 8 }) });
    renderChat();
    fireEvent.click(await screen.findByRole("button", { name: "Open chat" }));

    const working = await screen.findByRole("list", { name: "Opened" });
    expect(working).toHaveTextContent("#7Task 7[progress] ap-7 Tests pass");
    expect(working).not.toHaveTextContent("#9");
    const waiting = screen.getByRole("list", { name: "Needs answer" });
    expect(waiting).toHaveTextContent("#8Task 8In review");

    fireEvent.click(within(waiting).getByRole("button", { name: /#8/ }));
    await waitFor(() =>
      expect(mocked.createChatThread).toHaveBeenCalledWith({ title: "#8 Task 8", taskId: 8 }),
    );
    await waitFor(() => expect(mocked.listChat).toHaveBeenCalledWith({ thread: 6 }, null));
  });

  it("flags threads waiting on a decision on the chat button and in the list, apart from the unread count", async () => {
    serve([], [channel(1, "general", { unread: 2 })], [
      thread(5, "#7 Ship", { taskId: 7, awaitingAt: 10, unread: 1 }),
      thread(6, "#9 Docs", { taskId: 9 }),
    ]);
    serveTasks([task(7, "in_progress", ["lane:ap-7"]), task(9, "in_progress", ["lane:ap-9"])]);
    renderChat();

    fireEvent.click(await screen.findByRole("button", { name: "Open chat, 1 waiting on your decision, 3 unread" }));

    const waiting = await screen.findByRole("list", { name: "Needs answer" });
    expect(within(waiting).getByRole("button", { name: /#7/ })).toHaveTextContent("Decision, waiting on your answer1");
    expect(within(screen.getByRole("list", { name: "Opened" })).getByRole("button", { name: /#9/ })).not.toHaveTextContent(
      "Decision",
    );
  });

  it("shows decisions waiting in other threads by the way back to the list", async () => {
    serve([], [channel(1, "general"), channel(2, "work")], [thread(5, "Pick a plan", { channelId: 2, awaitingAt: 10 })]);
    const queryClient = renderChat();
    fireEvent.click(await screen.findByRole("button", { name: "Open chat, 1 waiting on your decision" }));

    expect(
      await screen.findByRole("button", { name: "Channels, 1 waiting on your decision in other threads" }),
    ).toBeInTheDocument();
    const channels = screen.getByRole("list", { name: "Channels" });

    // The count opens the waiting thread, which then no longer counts as waiting elsewhere.
    fireEvent.click(screen.getByRole("button", { name: "Open the longest waiting decision (1 waiting in other threads)" }));
    await waitFor(() => expect(mocked.listChat).toHaveBeenCalledWith({ thread: 5 }, null));
    expect(await screen.findByRole("button", { name: "Channels" })).toBeInTheDocument();

    // Back in another channel, an answered decision leaves no mark.
    fireEvent.click(within(channels).getByRole("button", { name: /general/ }));
    expect(await screen.findByRole("button", { name: /^Channels, 1 waiting/ })).toBeInTheDocument();
    mocked.listChatThreads.mockResolvedValue({ status: "ok", data: [thread(5, "Pick a plan", { channelId: 2 })] });
    await act(() => queryClient.invalidateQueries({ queryKey: ["chat"] }));
    expect(await screen.findByRole("button", { name: "Channels" })).toBeInTheDocument();
  });

  it("moves an in-progress chat to the top when a new message arrives in it", async () => {
    serve([], undefined, [
      thread(5, "#7 Ship", { taskId: 7, lastMessageAt: 20 }),
      thread(6, "#9 Docs", { taskId: 9, lastMessageAt: 10 }),
    ]);
    serveTasks([task(7, "in_progress", ["lane:ap-7"]), task(9, "in_progress", ["lane:ap-9"])]);
    const queryClient = renderChat();
    fireEvent.click(await screen.findByRole("button", { name: "Open chat" }));

    const order = () =>
      within(screen.getByRole("list", { name: "Opened" }))
        .getAllByRole("button", { name: /^#\d/ })
        .map((button) => button.textContent?.slice(0, 2));
    await waitFor(() => expect(order()).toEqual(["#7", "#9"]));

    // A new message in #9's thread; a chat change refetches the threads as the server's chat-changed event does.
    mocked.listChatThreads.mockResolvedValue({
      status: "ok",
      data: [
        thread(5, "#7 Ship", { taskId: 7, lastMessageAt: 20 }),
        thread(6, "#9 Docs", { taskId: 9, lastMessageAt: 30, lastMessage: "Done" }),
      ],
    });
    await act(() => queryClient.invalidateQueries({ queryKey: ["chat"] }));

    await waitFor(() => expect(order()).toEqual(["#9", "#7"]));
  });

  it("sends a message to the shown channel under a client id", async () => {
    serve([message(1, "user", "Ship it?", { deliveredAt: 2, ackedAt: 3, handledAt: 4 })]);
    mocked.sendChatMessage.mockResolvedValue({ status: "ok", data: message(2, "user", "Thanks") });
    renderChat();
    fireEvent.click(await screen.findByRole("button", { name: "Open chat" }));

    expect(await screen.findByText("Ship it?")).toBeInTheDocument();
    expect(screen.queryByText("Handled")).not.toBeInTheDocument();
    const input = await screen.findByRole("combobox");
    fireEvent.input(input, { target: { textContent: "Thanks" } });
    fireEvent.keyDown(input, { key: "Enter" });

    await waitFor(() => expect(mocked.sendChatMessage).toHaveBeenCalledOnce());
    const [place, body, clientId, attachments] = mocked.sendChatMessage.mock.calls[0];
    expect(place).toEqual({ channel: 1 });
    expect(body).toBe("Thanks");
    expect(clientId).toMatch(/^[0-9a-f-]{36}$/);
    expect(attachments).toEqual([]);
  });

  it("deletes a message the person sent once they confirm it", async () => {
    serve([message(1, "agent", "Which report?"), message(2, "user", "Rename the weekly report")]);
    mocked.deleteChatMessage.mockResolvedValue({ status: "ok", data: null });
    renderChat();
    fireEvent.click(await screen.findByRole("button", { name: "Open chat" }));

    fireEvent.click(await screen.findByRole("button", { name: "Delete message" }));
    const confirm = await screen.findByRole("dialog", { name: "Delete this message?" });
    expect(within(confirm).getByText("Rename the weekly report")).toBeInTheDocument();
    expect(mocked.deleteChatMessage).not.toHaveBeenCalled();

    serve([message(1, "agent", "Which report?")]);
    fireEvent.click(within(confirm).getByRole("button", { name: "Delete message" }));

    await waitFor(() => expect(screen.queryAllByText("Rename the weekly report")).toHaveLength(0));
    expect(screen.queryByRole("dialog", { name: "Delete this message?" })).not.toBeInTheDocument();
    expect(mocked.deleteChatMessage.mock.calls).toEqual([[2]]);
  });

  it("offers the delete on the person's own message alone, not on the agent's, Toodo's, or one recording a choice", async () => {
    serve([
      message(1, "agent", "Which week?", {
        actions: [{ key: "this", label: "This week" }],
        chosen: { key: "this", at: 1700000002, choiceId: 2 },
      }),
      message(2, "user", "This week", { choiceOf: { messageId: 1, key: "this" } }),
      message(3, "system", "The thread was closed."),
      message(4, "user", "Thanks"),
    ]);
    renderChat();
    fireEvent.click(await screen.findByRole("button", { name: "Open chat" }));

    expect(await screen.findByText("Thanks")).toBeInTheDocument();
    expect(screen.getByText("The thread was closed.")).toBeInTheDocument();
    // One button alone: getByRole throws on a second.
    const remove = screen.getByRole("button", { name: "Delete message" });
    expect(screen.getByText("Thanks").closest("article")).toContainElement(remove);
  });

  it("keeps the confirmation open with the reason when the server refuses the deletion", async () => {
    serve([message(2, "user", "Rename the weekly report")]);
    mocked.deleteChatMessage.mockResolvedValue({
      status: "error",
      error: { kind: "rejected", code: "chatMessageNotDeletable", message: "Only a person's own message can be deleted." },
    });
    renderChat();
    fireEvent.click(await screen.findByRole("button", { name: "Open chat" }));

    fireEvent.click(await screen.findByRole("button", { name: "Delete message" }));
    const confirm = await screen.findByRole("dialog", { name: "Delete this message?" });
    fireEvent.click(within(confirm).getByRole("button", { name: "Delete message" }));

    expect(await within(confirm).findByRole("alert")).toHaveTextContent("Only your own messages can be deleted, and not one that answered a question.");
    expect(screen.getByRole("dialog", { name: "Delete this message?" })).toBeInTheDocument();
  });

  it("attaches a pasted screenshot under the time it was pasted and sends it with the message", async () => {
    serve([]);
    mocked.sendChatMessage.mockResolvedValue({ status: "ok", data: message(2, "user", "") });
    vi.mocked(uploadChatAttachment).mockImplementation(async (file) => ({
      id: 41,
      name: file.name,
      contentType: file.type,
      size: file.size,
    }) as Awaited<ReturnType<typeof uploadChatAttachment>>);
    renderChat();
    fireEvent.click(await screen.findByRole("button", { name: "Open chat" }));
    const input = await screen.findByRole("combobox");

    const screenshot = new File(["png"], "image.png", { type: "image/png" });
    fireEvent.paste(input, { clipboardData: { files: [screenshot], getData: () => "" } });

    await waitFor(() => expect(uploadChatAttachment).toHaveBeenCalledOnce());
    const uploaded = vi.mocked(uploadChatAttachment).mock.calls[0][0];
    expect(uploaded.name).toMatch(/^Pasted \d{4}-\d{2}-\d{2} \d{2}-\d{2}-\d{2}\.png$/);
    expect(uploaded.type).toBe("image/png");
    expect(within(screen.getByRole("list", { name: "Files to send" })).getByRole("img", { name: uploaded.name })).toBeInTheDocument();
    expect(input.textContent).toBe("");

    fireEvent.click(await screen.findByRole("button", { name: "Send" }));
    await waitFor(() => expect(mocked.sendChatMessage).toHaveBeenCalledOnce());
    expect(mocked.sendChatMessage.mock.calls[0][3]).toEqual([41]);
  });

  it("sends a message with a file on a page that is not a secure context", async () => {
    // A server reached over plain HTTP on a private network: no `crypto.randomUUID` and no `crypto.subtle`.
    vi.stubGlobal("crypto", { getRandomValues: crypto.getRandomValues.bind(crypto) });
    onTestFinished(() => void vi.unstubAllGlobals());
    serve([]);
    mocked.sendChatMessage.mockResolvedValue({ status: "ok", data: message(2, "user", "Here") });
    vi.mocked(uploadChatAttachment).mockResolvedValue({ id: 41, name: "notes.txt", contentType: "text/plain", size: 5 } as Awaited<
      ReturnType<typeof uploadChatAttachment>
    >);
    renderChat();
    fireEvent.click(await screen.findByRole("button", { name: "Open chat" }));
    const input = await screen.findByRole("combobox");

    fireEvent.paste(input, { clipboardData: { files: [new File(["notes"], "notes.txt", { type: "text/plain" })], getData: () => "" } });
    await waitFor(() => expect(uploadChatAttachment).toHaveBeenCalledOnce());
    fireEvent.input(input, { target: { textContent: "Here" } });
    fireEvent.click(await screen.findByRole("button", { name: "Send" }));

    await waitFor(() => expect(mocked.sendChatMessage).toHaveBeenCalledOnce());
    const [, body, clientId, attachments] = mocked.sendChatMessage.mock.calls[0];
    expect(body).toBe("Here");
    expect(clientId).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
    expect(attachments).toEqual([41]);
  });

  it("attaches the same pasted image once and a different one beside it", async () => {
    serve([]);
    vi.mocked(uploadChatAttachment).mockImplementation(async (file) => ({
      id: 41,
      name: file.name,
      contentType: file.type,
      size: file.size,
    }) as Awaited<ReturnType<typeof uploadChatAttachment>>);
    renderChat();
    fireEvent.click(await screen.findByRole("button", { name: "Open chat" }));
    const input = await screen.findByRole("combobox");

    fireEvent.paste(input, { clipboardData: { files: [new File(["png"], "image.png", { type: "image/png" })], getData: () => "" } });
    await waitFor(() => expect(uploadChatAttachment).toHaveBeenCalledOnce());
    // The files of one paste are read in order, so the other image's upload follows the decision on the copy.
    const again = new File(["png"], "image.png", { type: "image/png" });
    const other = new File(["jpg"], "diagram.jpg", { type: "image/jpeg" });
    fireEvent.paste(input, { clipboardData: { files: [again, other], getData: () => "" } });

    await waitFor(() => expect(uploadChatAttachment).toHaveBeenCalledTimes(2));
    expect(vi.mocked(uploadChatAttachment).mock.calls[1][0].name).toBe("diagram.jpg");
    expect(within(screen.getByRole("list", { name: "Files to send" })).getAllByRole("listitem")).toHaveLength(2);
  });

  it("pastes text as text without uploading anything", async () => {
    serve([]);
    renderChat();
    fireEvent.click(await screen.findByRole("button", { name: "Open chat" }));
    const input = await screen.findByRole("combobox");

    fireEvent.paste(input, { clipboardData: { files: [], getData: (type: string) => (type === "text/plain" ? "안녕 there" : "") } });

    await waitFor(() => expect(input.textContent).toBe("안녕 there"));
    expect(uploadChatAttachment).not.toHaveBeenCalled();
    expect(screen.queryByRole("list", { name: "Files to send" })).not.toBeInTheDocument();
  });

  it("shows the agent typing only in the place it is writing in", async () => {
    let announce: (event: { payload: ChatTyping }) => void = () => {};
    mockedEvents.chatTyping.listen.mockImplementation(async (handler) => {
      announce = handler as typeof announce;
      return () => {};
    });
    serve([], [channel(1, "general"), channel(2, "work")]);
    renderChat();
    fireEvent.click(await screen.findByRole("button", { name: "Open chat" }));
    fireEvent.click(within(await screen.findByRole("list", { name: "Channels" })).getByRole("button", { name: /work/ }));
    await waitFor(() => expect(mocked.listChat).toHaveBeenCalledWith({ channel: 2 }, null));
    // Its first page sets what it shows of the agent's typing, so the events come once it loaded.
    expect(await screen.findByText("No messages yet.")).toBeInTheDocument();
    const until = Math.floor(Date.now() / 1000) + 30;

    act(() => announce({ payload: { place: { channel: 1 }, until } }));
    expect(screen.queryByText("Typing")).not.toBeInTheDocument();
    act(() => announce({ payload: { place: { thread: 9 }, until } }));
    expect(screen.queryByText("Typing")).not.toBeInTheDocument();

    act(() => announce({ payload: { place: { channel: 2 }, until } }));
    expect(await screen.findByText("Typing")).toBeInTheDocument();
  });

  it("keeps the typing dots until the agent's reply loads, and shows the reply in their place", async () => {
    let announce: (event: { payload: ChatTyping }) => void = () => {};
    mockedEvents.chatTyping.listen.mockImplementation(async (handler) => {
      announce = handler as typeof announce;
      return () => {};
    });
    serve([message(1, "user", "Hello")]);
    const queryClient = renderChat();
    fireEvent.click(await screen.findByRole("button", { name: "Open chat" }));
    expect(await screen.findByText("Hello")).toBeInTheDocument();

    act(() => announce({ payload: { place: { channel: 1 }, until: Math.floor(Date.now() / 1000) + 30 } }));
    expect(await screen.findByText("Typing")).toBeInTheDocument();
    // Posting the reply stops the agent's typing before the reply loads.
    act(() => announce({ payload: { place: { channel: 1 }, until: null } }));
    expect(screen.getByText("Typing")).toBeInTheDocument();

    serve([message(1, "user", "Hello"), message(2, "agent", "Hi there")]);
    await act(() => queryClient.invalidateQueries());
    expect(await screen.findByText("Hi there")).toBeInTheDocument();
    expect(screen.queryByText("Typing")).not.toBeInTheDocument();
  });

  it("starts a new line on Enter from a touch keyboard and leaves sending to the send button", async () => {
    vi.stubGlobal("matchMedia", (query: string) => ({
      matches: query === "(pointer: coarse)",
      media: query,
      addEventListener: () => {},
      removeEventListener: () => {},
    }));
    const execCommand = vi.fn(() => true);
    Object.defineProperty(document, "execCommand", { configurable: true, value: execCommand });
    onTestFinished(() => {
      vi.unstubAllGlobals();
      Reflect.deleteProperty(document, "execCommand");
    });
    serve([]);
    mocked.sendChatMessage.mockResolvedValue({ status: "ok", data: message(1, "user", "Line one") });
    renderChat();
    fireEvent.click(await screen.findByRole("button", { name: "Open chat" }));
    const input = await screen.findByRole("combobox");
    expect(input).toHaveAttribute("enterkeyhint", "enter");

    fireEvent.input(input, { target: { textContent: "Line one" } });
    fireEvent.keyDown(input, { key: "Enter" });
    expect(execCommand).toHaveBeenCalledWith("insertLineBreak");
    expect(mocked.sendChatMessage).not.toHaveBeenCalled();

    fireEvent.click(screen.getByRole("button", { name: "Send" }));
    await waitFor(() => expect(mocked.sendChatMessage).toHaveBeenCalledOnce());
    expect(mocked.sendChatMessage.mock.calls[0][1]).toBe("Line one");
  });

  it("shows only the server bubble when a message arrives before its send request finishes", async () => {
    const saved = (clientId: string): ChatMessage => ({ ...message(2, "user", "Thanks"), clientId });
    serve([message(1, "user", "Thanks")]);
    mocked.sendChatMessage.mockImplementationOnce(() => new Promise(() => {}));
    const queryClient = renderChat();
    fireEvent.click(await screen.findByRole("button", { name: "Open chat" }));
    const input = await screen.findByRole("combobox");
    fireEvent.input(input, { target: { textContent: "Thanks" } });
    fireEvent.keyDown(input, { key: "Enter" });
    expect(await screen.findByText("Sending")).toBeInTheDocument();

    const [, , clientId] = mocked.sendChatMessage.mock.calls[0];
    serve([message(1, "user", "Thanks"), saved(clientId)]);
    await act(() => queryClient.invalidateQueries());

    await waitFor(() => expect(screen.getAllByText("Sent")).toHaveLength(2));
    expect(screen.queryByText("Sending")).not.toBeInTheDocument();
    expect(screen.getAllByText("Thanks")).toHaveLength(2);
  });

  it("keeps a message sent while the server is unreachable and sends it once, under its client id, when it answers", async () => {
    serve([]);
    mocked.sendChatMessage.mockRejectedValueOnce(new TypeError("Failed to fetch"));
    renderChat();
    fireEvent.click(await screen.findByRole("button", { name: "Open chat" }));
    const input = await screen.findByRole("combobox");
    fireEvent.input(input, { target: { textContent: "Offline hello" } });
    fireEvent.keyDown(input, { key: "Enter" });

    expect(await screen.findByText(/Not sent yet/)).toBeInTheDocument();
    expect(screen.getByText("Offline hello")).toBeInTheDocument();

    mocked.sendChatMessage.mockResolvedValue({ status: "ok", data: message(1, "user", "Offline hello") });
    serve([message(1, "user", "Offline hello")]);
    expect(await flushChatOutbox(async () => {})).toBe(1);

    expect(mocked.sendChatMessage).toHaveBeenCalledTimes(2);
    const [first, second] = mocked.sendChatMessage.mock.calls;
    expect(second[2]).toBe(first[2]);
    await waitFor(() => expect(screen.queryByText(/Not sent yet/)).not.toBeInTheDocument());
  });

  it("chooses one of the agent's actions and shows a chosen one with the others closed", async () => {
    const actions = [
      { key: "approve", label: "Approve", style: "primary" as const },
      { key: "reject", label: "Reject", style: "danger" as const },
    ];
    serve([
      message(1, "agent", "Merge?", { actions }),
      message(2, "agent", "Deploy?", { actions, chosen: { key: "reject", at: 5, choiceId: 3 } }),
      message(3, "user", "Reject", { choiceOf: { messageId: 2, key: "reject" } }),
    ]);
    mocked.chooseChatAction.mockResolvedValue({
      status: "ok",
      data: message(4, "user", "Approve", { choiceOf: { messageId: 1, key: "approve" } }),
    });
    renderChat();
    fireEvent.click(await screen.findByRole("button", { name: "Open chat" }));

    const [open, chosen] = await screen.findAllByRole("group", { name: "Choices" });
    expect(within(chosen).getByRole("button", { name: "Reject" })).toHaveAttribute("aria-pressed", "true");
    expect(within(chosen).getByRole("button", { name: "Approve" })).toHaveAttribute("aria-disabled", "true");
    expect(screen.getByText("Chose")).toBeInTheDocument();
    fireEvent.click(within(open).getByRole("button", { name: "Approve" }));

    await waitFor(() => expect(mocked.chooseChatAction).toHaveBeenCalledOnce());
    const [messageId, key, clientId] = mocked.chooseChatAction.mock.calls[0];
    expect([messageId, key]).toEqual([1, "approve"]);
    expect(clientId).toMatch(/^[0-9a-f-]{36}$/);
  });

  it("shows a message's images in a bubble of their own and pages through them in a viewer", async () => {
    // jsdom has no object URLs.
    URL.createObjectURL = () => `blob:${crypto.randomUUID()}`;
    onTestFinished(() => void Reflect.deleteProperty(URL, "createObjectURL"));
    const file = (id: number, name: string, contentType: string) => ({ id, name, contentType, size: 2048 });
    serve([
      message(1, "user", "Screens", {
        attachments: [file(1, "one.png", "image/png"), file(2, "notes.pdf", "application/pdf"), file(3, "two.jpg", "image/jpeg")],
      }),
      // Sent without text: the server names the files in the body.
      message(2, "user", "solo.png", { attachments: [file(4, "solo.png", "image/png")] }),
    ]);
    renderChat();
    fireEvent.click(await screen.findByRole("button", { name: "Open chat" }));

    const [photos, solo] = await screen.findAllByRole("region", { name: "Photos" });
    await within(solo).findByRole("button", { name: "solo.png" });
    // Only the viewer's caption, closed until a photo is opened, names it.
    expect(screen.queryAllByText("solo.png").filter((element) => element.closest("dialog") === null)).toEqual([]);
    const one = await within(photos).findByRole("button", { name: "one.png" });
    await within(photos).findByRole("button", { name: "two.jpg" });
    const files = screen.getByRole("list", { name: "Attachments" });
    expect(within(files).getByRole("button", { name: /notes\.pdf/ })).toBeInTheDocument();
    expect(within(files).queryByRole("img")).not.toBeInTheDocument();

    fireEvent.click(one);
    const viewer = await screen.findByRole("dialog", { name: "one.png" });
    fireEvent.click(within(viewer).getByRole("button", { name: "Next" }));
    await waitFor(() => expect(viewer).toHaveAccessibleName("two.jpg"));
    fireEvent.keyDown(viewer, { key: "ArrowLeft" });
    await waitFor(() => expect(viewer).toHaveAccessibleName("one.png"));

    // Escape closes the viewer alone.
    fireEvent.keyDown(viewer, { key: "Escape" });
    await waitFor(() => expect(viewer).not.toHaveAttribute("open"));
    expect(screen.getByRole("dialog", { name: "Chat" })).toHaveAttribute("data-state", "open");
  });

  it("opens a Markdown file in a viewer that keeps its HTML as text, with downloads of the file", async () => {
    // jsdom has no object URLs; each download ends by revoking its own.
    const revoked: string[] = [];
    URL.createObjectURL = () => `blob:${crypto.randomUUID()}`;
    URL.revokeObjectURL = (url: string) => void revoked.push(url);
    onTestFinished(() => {
      Reflect.deleteProperty(URL, "createObjectURL");
      Reflect.deleteProperty(URL, "revokeObjectURL");
    });
    const saved: string[] = [];
    const click = vi.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(function (this: HTMLAnchorElement) {
      saved.push(this.download);
    });
    onTestFinished(() => click.mockRestore());
    const source = [
      "# Release plan",
      "",
      "| Step | Owner |",
      "| --- | --- |",
      "| Ship the viewer | Dori |",
      "",
      "```sh",
      "npm run typecheck",
      "```",
      "",
      "![Flow](https://example.com/flow.png) ![Local flow](docs/flow.png)",
      "",
      "<script>alert(1)</script>",
    ].join("\n");
    const serveOthers = vi.mocked(apiRequest).getMockImplementation()!;
    vi.mocked(apiRequest).mockImplementation(async (path, init) =>
      path === "/api/chat/attachments/5" ? new Response(source) : serveOthers(path, init),
    );
    onTestFinished(() => void vi.mocked(apiRequest).mockImplementation(serveOthers));
    // Sent as bytes, as a browser that knows no type for .md uploads it.
    serve([
      message(1, "agent", "The plan", {
        attachments: [{ id: 5, name: "plan.md", contentType: "application/octet-stream", size: 2048 }],
      }),
    ]);
    renderChat();
    fireEvent.click(await screen.findByRole("button", { name: "Open chat" }));

    const files = await screen.findByRole("list", { name: "Attachments" });
    fireEvent.click(within(files).getByRole("button", { name: /^plan\.md/ }));
    const viewer = await screen.findByRole("dialog", { name: "plan.md" });
    expect(await within(viewer).findByRole("cell", { name: "Ship the viewer" })).toBeInTheDocument();
    expect(within(viewer).getByText("npm run typecheck").closest("pre")).not.toBeNull();
    expect(viewer).toHaveTextContent("<script>alert(1)</script>");
    expect(document.querySelector("script")).toBeNull();
    // Only web images are fetched, without the app's address as the referrer.
    const image = within(viewer).getByRole("img", { name: "Flow" });
    expect(image).toHaveAttribute("loading", "lazy");
    expect(image).toHaveAttribute("referrerpolicy", "no-referrer");
    expect(within(viewer).queryByRole("img", { name: "Local flow" })).not.toBeInTheDocument();
    expect(saved).toEqual([]);

    fireEvent.click(within(viewer).getByRole("button", { name: "Download plan.md" }));
    await waitFor(() => expect(revoked).toHaveLength(1));
    expect(saved).toEqual(["plan.md"]);

    // Escape closes the viewer alone.
    fireEvent.keyDown(viewer, { key: "Escape" });
    await waitFor(() => expect(screen.queryByRole("dialog", { name: "plan.md" })).not.toBeInTheDocument());
    expect(screen.getByRole("dialog", { name: "Chat" })).toHaveAttribute("data-state", "open");

    fireEvent.click(within(files).getByRole("button", { name: "Download plan.md" }));
    await waitFor(() => expect(revoked).toHaveLength(2));
    expect(saved).toEqual(["plan.md", "plan.md"]);
  });

  it("finds earlier messages and opens the thread of the one picked", async () => {
    serve([], undefined, [thread(5, "Deploy")]);
    mocked.searchChat.mockResolvedValue({
      status: "ok",
      data: [{ message: message(9, "agent", "Deployed to staging", { threadId: 5 }), channelName: "general", threadTitle: "Deploy" }],
    });
    renderChat();
    fireEvent.click(await screen.findByRole("button", { name: "Open chat" }));

    fireEvent.click(await screen.findByRole("button", { name: "Search messages" }));
    fireEvent.change(await screen.findByRole("textbox", { name: "Search messages" }), { target: { value: "staging" } });
    const results = await screen.findByRole("list", { name: "Search results" });
    expect(mocked.searchChat).toHaveBeenCalledWith("staging", null);
    expect(within(results).getByText("#general / Deploy")).toBeInTheDocument();
    fireEvent.click(within(results).getByRole("button", { name: /Deployed to staging/ }));

    await waitFor(() => expect(mocked.listChat).toHaveBeenCalledWith({ thread: 5 }, null));
    expect(screen.queryByRole("list", { name: "Search results" })).not.toBeInTheDocument();
  });

  it("turns a channel's bell and its mark in the list at once, before the server saves it", async () => {
    serve([]);
    mocked.updateChatChannel.mockReturnValue(new Promise(() => {}));
    renderChat();
    fireEvent.click(await screen.findByRole("button", { name: "Open chat" }));

    fireEvent.click(await screen.findByRole("button", { name: "Turn off notifications for #general" }));

    expect(await screen.findByRole("button", { name: "Turn on notifications for #general" })).toHaveAttribute("aria-pressed", "false");
    expect(within(screen.getByRole("list", { name: "Channels" })).getByLabelText("Notifications off")).toBeInTheDocument();
    expect(mocked.updateChatChannel).toHaveBeenCalledWith(1, { push: false });
  });

  it("turns a channel's bell back and says so when the server refuses the change", async () => {
    serve([]);
    mocked.updateChatChannel.mockResolvedValue({
      status: "error",
      error: { kind: "internal", code: "internal", message: "database is locked" },
    });
    renderChat();
    fireEvent.click(await screen.findByRole("button", { name: "Open chat" }));

    fireEvent.click(await screen.findByRole("button", { name: "Turn off notifications for #general" }));

    expect(await screen.findByText(/The notifications of #general could not be changed/)).toHaveAttribute("role", "alert");
    expect(screen.getByRole("button", { name: "Turn off notifications for #general" })).toHaveAttribute("aria-pressed", "true");
    expect(within(screen.getByRole("list", { name: "Channels" })).queryByLabelText("Notifications off")).not.toBeInTheDocument();
  });

  it("renames a channel and deletes it after asking, but never offers to delete the default room", async () => {
    serve([], [channel(1, "general"), channel(2, "work")]);
    mocked.updateChatChannel.mockResolvedValue({ status: "ok", data: channel(2, "ops") });
    mocked.deleteChatChannel.mockResolvedValue({ status: "ok", data: null });
    renderChat();
    fireEvent.click(await screen.findByRole("button", { name: "Open chat" }));

    expect(await screen.findByRole("button", { name: "Rename #general" })).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Delete #general" })).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "New thread" })).not.toBeInTheDocument();

    fireEvent.click(within(screen.getByRole("list", { name: "Channels" })).getByRole("button", { name: /work/ }));
    fireEvent.click(await screen.findByRole("button", { name: "Rename #work" }));
    const name = screen.getByRole("textbox", { name: "Channel name" });
    expect(name).toHaveValue("work");
    fireEvent.change(name, { target: { value: "ops" } });
    fireEvent.click(screen.getByRole("button", { name: "Rename" }));
    await waitFor(() => expect(mocked.updateChatChannel).toHaveBeenCalledWith(2, { name: "ops" }));

    fireEvent.click(await screen.findByRole("button", { name: "Delete #work" }));
    expect(await screen.findByText(/Every thread and message in #work, with their attachments, is deleted with it/)).toBeInTheDocument();
    expect(mocked.deleteChatChannel).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("button", { name: "Delete channel" }));
    await waitFor(() => expect(mocked.deleteChatChannel).toHaveBeenCalledWith(2));
  });

  it("moves a channel with Alt and an arrow key and saves the new order", async () => {
    serve([], [channel(1, "general"), channel(2, "work"), channel(3, "ops")]);
    mocked.reorderChatChannels.mockResolvedValue({
      status: "ok",
      data: [channel(2, "work"), channel(1, "general"), channel(3, "ops")],
    });
    renderChat();
    fireEvent.click(await screen.findByRole("button", { name: "Open chat" }));
    const channels = await screen.findByRole("list", { name: "Channels" });

    fireEvent.keyDown(within(channels).getByRole("button", { name: /general/ }), { key: "ArrowDown", altKey: true });

    await waitFor(() => expect(mocked.reorderChatChannels).toHaveBeenCalledWith([2, 1, 3]));
    expect(within(channels).getAllByRole("button").map((row) => row.textContent)).toEqual(["#work", "#general", "#ops"]);
    expect(screen.getByText("Moved #general to place 2 of 3")).toBeInTheDocument();
  });

  it("drops a dragged channel where its line shows, without opening it", async () => {
    serve([], [channel(1, "general"), channel(2, "work"), channel(3, "ops")]);
    mocked.reorderChatChannels.mockResolvedValue({
      status: "ok",
      data: [channel(1, "general"), channel(3, "ops"), channel(2, "work")],
    });
    // Rows 36px high, 40px apart, in the order listed.
    const rects = vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(function (this: HTMLElement) {
      const key = Number(this.closest("[data-reorder-key]")?.getAttribute("data-reorder-key") ?? 0);
      const top = [1, 2, 3].indexOf(key) * 40;
      return { top, bottom: top + 36, height: 36, left: 0, right: 200, width: 200, x: 0, y: top, toJSON: () => ({}) };
    });
    onTestFinished(() => rects.mockRestore());
    renderChat();
    fireEvent.click(await screen.findByRole("button", { name: "Open chat" }));
    const channels = await screen.findByRole("list", { name: "Channels" });
    const work = within(channels).getByRole("button", { name: /work/ });

    fireEvent.pointerDown(work, { pointerId: 1, pointerType: "mouse", isPrimary: true, button: 0, clientX: 10, clientY: 58 });
    fireEvent.pointerMove(window, { pointerId: 1, pointerType: "mouse", clientX: 10, clientY: 70 });
    fireEvent.pointerMove(window, { pointerId: 1, pointerType: "mouse", clientX: 10, clientY: 105 });
    await waitFor(() => expect(within(channels).getByRole("button", { name: /ops/ }).closest("li")).toHaveAttribute("data-drop", "after"));
    fireEvent.pointerUp(window, { pointerId: 1, pointerType: "mouse", clientX: 10, clientY: 105 });
    fireEvent.click(work);

    await waitFor(() => expect(mocked.reorderChatChannels).toHaveBeenCalledWith([1, 3, 2]));
    expect(within(channels).getAllByRole("button").map((row) => row.textContent)).toEqual(["#general", "#ops", "#work"]);
    expect(work).not.toHaveAttribute("aria-current");
  });

  it("opens a tapped channel and lets a flick scroll, without reordering", async () => {
    serve([], [channel(1, "general"), channel(2, "work")]);
    renderChat();
    fireEvent.click(await screen.findByRole("button", { name: "Open chat" }));
    const channels = await screen.findByRole("list", { name: "Channels" });
    const work = within(channels).getByRole("button", { name: /work/ });

    fireEvent.pointerDown(work, { pointerId: 2, pointerType: "touch", isPrimary: true, clientX: 10, clientY: 50 });
    fireEvent.pointerMove(window, { pointerId: 2, pointerType: "touch", clientX: 10, clientY: 90 });
    fireEvent.pointerUp(window, { pointerId: 2, pointerType: "touch", clientX: 10, clientY: 90 });
    fireEvent.pointerDown(work, { pointerId: 3, pointerType: "touch", isPrimary: true, clientX: 10, clientY: 50 });
    fireEvent.pointerUp(window, { pointerId: 3, pointerType: "touch", clientX: 10, clientY: 50 });
    fireEvent.click(work);

    await waitFor(() => expect(work).toHaveAttribute("aria-current", "page"));
    expect(channels.querySelector("[data-dragging]")).toBeNull();
    expect(mocked.reorderChatChannels).not.toHaveBeenCalled();
  });

  it("lists the channels first and names a task's thread by its task, not its lane", async () => {
    localStorage.setItem("toodo-chat-place", JSON.stringify({ channel: 1, thread: 5 }));
    serve([], undefined, [thread(5, "ap-7-1 lane title", { taskId: 7 })]);
    serveTasks([task(7, "in_progress", ["lane:ap-7-1"])]);
    renderChat();
    fireEvent.click(await screen.findByRole("button", { name: "Open chat" }));

    const working = await screen.findByRole("list", { name: "Opened" });
    const channels = screen.getByRole("list", { name: "Channels" });
    expect(channels.compareDocumentPosition(working) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(await screen.findByRole("heading", { name: "#7 Task 7" })).toBeInTheDocument();
    expect(screen.queryByText(/ap-7-1/)).not.toBeInTheDocument();
  });

  it("lists completed chats and threads that follow no task beside Opened and opens the one picked", async () => {
    serve([], undefined, [
      thread(5, "ap-7-1 lane title", { taskId: 7, lastMessage: "Merged", lastMessageAt: 20 }),
      thread(6, "Old talk", { status: "closed", closedAt: 10 }),
      thread(8, "Open talk"),
    ]);
    serveTasks([]);
    mocked.listTasks.mockImplementation(async (filter) => ({
      status: "ok",
      data: filter?.ids?.includes(7) ? [{ ...task(7, "done"), title: "Ship" }] : [],
    }));
    renderChat();
    fireEvent.click(await screen.findByRole("button", { name: "Open chat" }));

    fireEvent.click(await screen.findByRole("button", { name: /^Archived/, expanded: false }));
    const past = await screen.findByRole("list", { name: "Archived" });
    await waitFor(() => expect(within(past).getAllByRole("button").map((b) => b.textContent)).toEqual(["#7 ShipMerged", "Old talkClosed", "Open talk"]));

    fireEvent.click(within(past).getByRole("button", { name: /Old talk/ }));
    await waitFor(() => expect(mocked.listChat).toHaveBeenCalledWith({ thread: 6 }, null));
  });

  it("badges each folded section heading with its unread messages and marks a section read from its heading", async () => {
    serve([message(1, "agent", "One"), message(2, "agent", "Two")], [channel(1, "general"), channel(2, "work", { unread: 150 })], [
      thread(7, "Loose", { channelId: 2, unread: 3 }),
      thread(5, "#7 Ship", { taskId: 7, unread: 4 }),
      thread(6, "Old talk", { status: "closed", closedAt: 10, unread: 2 }),
    ]);
    serveTasks([task(7, "in_progress", ["lane:ap-7"])]);
    renderChat();
    fireEvent.click(await screen.findByRole("button", { name: /^Open chat/ }));

    const heading = async (section: string) =>
      (await screen.findByRole("button", { name: `Mark everything in ${section} as read` })).closest("div");
    // Open sections leave the count to the places they list.
    expect(await heading("Channels")).not.toHaveTextContent(/99\+/);
    expect(screen.getByRole("list", { name: "Channels" })).toHaveTextContent(/99\+/);
    expect(await heading("Opened")).not.toHaveTextContent(/4/);
    // Archived starts folded and shows its count; a thread that follows no task is counted there.
    expect(screen.getByRole("button", { name: /^Archived/, expanded: false })).toBeInTheDocument();
    expect(await heading("Archived")).toHaveTextContent(/5/);

    // Folding and opening move the count to the heading and back at once.
    fireEvent.click(screen.getByRole("button", { name: /^Channels/, expanded: true }));
    expect(await heading("Channels")).toHaveTextContent(/99\+/);
    fireEvent.click(screen.getByRole("button", { name: /^Opened/, expanded: true }));
    expect(await heading("Opened")).toHaveTextContent(/1\s*4/);
    fireEvent.click(screen.getByRole("button", { name: /^Archived/, expanded: false }));
    expect(await heading("Archived")).not.toHaveTextContent(/5/);
    const past = screen.getByRole("list", { name: "Archived" });
    expect(past).toHaveTextContent(/Loose\s*3/);
    expect(past).toHaveTextContent(/Old talk\s*Closed\s*2/);

    fireEvent.click(screen.getByRole("button", { name: "Mark everything in Channels as read" }));
    await waitFor(() => expect(mocked.markChatRead).toHaveBeenCalledWith({ channel: 2 }, 2));
    expect(mocked.markChatRead).not.toHaveBeenCalledWith({ thread: 7 }, expect.anything());
    expect(mocked.markChatRead).not.toHaveBeenCalledWith({ thread: 5 }, expect.anything());

    fireEvent.click(screen.getByRole("button", { name: "Mark everything in Archived as read" }));
    await waitFor(() => expect(mocked.markChatRead).toHaveBeenCalledWith({ thread: 7 }, 2));
    await waitFor(() => expect(mocked.markChatRead).toHaveBeenCalledWith({ thread: 6 }, 2));
    expect(mocked.markChatRead).not.toHaveBeenCalledWith({ thread: 5 }, expect.anything());
  });

  it("clears an opened place's unread count at once, before its messages load or the server records the read", async () => {
    serve([message(1, "agent", "One")], [channel(1, "general"), channel(2, "work", { unread: 2 })], [
      thread(5, "#7 Ship", { taskId: 7, unread: 4 }),
    ]);
    serveTasks([task(7, "in_progress", ["lane:ap-7"])]);
    const general = await mocked.listChat({ channel: 1 }, null);
    mocked.listChat.mockImplementation((place) => (place.channel === 1 ? Promise.resolve(general) : new Promise(() => {})));
    mocked.markChatRead.mockReturnValue(new Promise(() => {}));
    renderChat();
    fireEvent.click(await screen.findByRole("button", { name: "Open chat, 6 unread" }));

    const channels = await screen.findByRole("list", { name: "Channels" });
    fireEvent.click(within(channels).getByRole("button", { name: /work/ }));
    await waitFor(() => expect(within(channels).getByRole("button", { name: /work/ })).not.toHaveTextContent("2"));
    expect(screen.queryByRole("button", { name: "Mark everything in Channels as read" })).not.toBeInTheDocument();

    fireEvent.click(within(screen.getByRole("list", { name: "Opened" })).getByRole("button", { name: /#7/ }));
    await waitFor(() =>
      expect(screen.queryByRole("button", { name: "Mark everything in Opened as read" })).not.toBeInTheDocument(),
    );
    expect(within(screen.getByRole("list", { name: "Opened" })).getByRole("button", { name: /#7/ })).not.toHaveTextContent("4");

    fireEvent.click(screen.getAllByRole("button", { name: "Close chat" })[0]);
    expect(await screen.findByRole("button", { name: "Open chat" })).toBeInTheDocument();
  });

  it("clears a section's unread counts at once when it is marked read, before the server records it", async () => {
    serve([message(1, "agent", "One")], [channel(1, "general"), channel(2, "work", { unread: 2 }), channel(3, "ops", { unread: 3 })]);
    mocked.markChatRead.mockReturnValue(new Promise(() => {}));
    renderChat();
    fireEvent.click(await screen.findByRole("button", { name: "Open chat, 5 unread" }));

    const channels = await screen.findByRole("list", { name: "Channels" });
    fireEvent.click(await screen.findByRole("button", { name: "Mark everything in Channels as read" }));
    await waitFor(() =>
      expect(screen.queryByRole("button", { name: "Mark everything in Channels as read" })).not.toBeInTheDocument(),
    );
    expect(within(channels).getByRole("button", { name: /work/ })).not.toHaveTextContent("2");
    expect(within(channels).getByRole("button", { name: /ops/ })).not.toHaveTextContent("3");
  });

  it("shows the Opened heading with its count while no task is in progress", async () => {
    serve([], undefined, []);
    serveTasks([]);
    renderChat();
    fireEvent.click(await screen.findByRole("button", { name: "Open chat" }));

    expect(await screen.findByRole("heading", { name: /^Opened\s*0$/ })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: /^Opened/ })).toHaveAttribute("aria-expanded", "true");
    expect(screen.queryByRole("heading", { name: /^Needs answer/ })).not.toBeInTheDocument();
  });

  it("opens Channels and Opened at first, folds each from its heading, and keeps that across starts", async () => {
    serve([], [channel(1, "general"), channel(2, "work")], [thread(5, "#7 Ship", { taskId: 7 })]);
    serveTasks([task(7, "in_progress", ["lane:ap-7"])]);
    renderChat();
    fireEvent.click(await screen.findByRole("button", { name: "Open chat" }));

    expect(await screen.findByRole("list", { name: "Channels" })).toBeInTheDocument();
    expect(await screen.findByRole("list", { name: "Opened" })).toHaveTextContent("#7");
    fireEvent.click(screen.getByRole("button", { name: /^Channels\s*2$/, expanded: true }));
    fireEvent.click(screen.getByRole("button", { name: /^Opened\s*1$/, expanded: true }));
    expect(screen.queryByRole("list", { name: "Channels" })).not.toBeInTheDocument();
    expect(screen.queryByRole("list", { name: "Opened" })).not.toBeInTheDocument();
    cleanup();

    renderChat();
    fireEvent.click(await screen.findByRole("button", { name: "Open chat" }));
    fireEvent.click(await screen.findByRole("button", { name: /^Channels/, expanded: false }));
    expect(await screen.findByRole("list", { name: "Channels" })).toBeInTheDocument();
    expect(localStorage.getItem("toodo-chat-channels-shown")).toBeNull();
    expect(screen.getByRole("button", { name: /^Opened/, expanded: false })).toBeInTheDocument();
    expect(screen.queryByRole("list", { name: "Opened" })).not.toBeInTheDocument();
  });

  it("lists the latest completed chats and more each time the list is scrolled to its end, and keeps the section open across starts", async () => {
    const ends: { see: () => void }[] = [];
    vi.stubGlobal(
      "IntersectionObserver",
      class {
        constructor(private readonly callback: IntersectionObserverCallback) {}
        observe() {
          ends.push({ see: () => this.callback([{ isIntersecting: true } as IntersectionObserverEntry], this as never) });
        }
        disconnect() {}
      },
    );
    onTestFinished(() => {
      vi.unstubAllGlobals();
    });
    serve([], undefined, Array.from({ length: 30 }, (_, i) => thread(10 + i, `Talk ${i}`, { status: "closed", closedAt: i })));
    serveTasks([]);
    renderChat();
    fireEvent.click(await screen.findByRole("button", { name: "Open chat" }));

    expect(screen.queryByRole("list", { name: "Archived" })).not.toBeInTheDocument();
    fireEvent.click(await screen.findByRole("button", { name: /^Archived/, expanded: false }));
    const past = await screen.findByRole("list", { name: "Archived" });
    await waitFor(() => expect(within(past).getAllByRole("listitem")).toHaveLength(5));
    expect(within(past).getAllByRole("listitem")[0]).toHaveTextContent("Talk 29");
    act(() => ends.at(-1)?.see());
    expect(within(past).getAllByRole("listitem")).toHaveLength(25);
    const watched = ends.length;
    act(() => ends.at(-1)?.see());
    expect(within(past).getAllByRole("listitem")).toHaveLength(30);
    // With every chat listed there is no end left to watch.
    expect(ends).toHaveLength(watched);
    cleanup();

    renderChat();
    fireEvent.click(await screen.findByRole("button", { name: "Open chat" }));
    const reopened = await screen.findByRole("list", { name: "Archived" });
    expect(within(reopened).getAllByRole("listitem")).toHaveLength(5);
    fireEvent.click(screen.getByRole("button", { name: /^Archived/, expanded: true }));
    expect(screen.queryByRole("list", { name: "Archived" })).not.toBeInTheDocument();
    expect(localStorage.getItem("toodo-chat-completed-shown")).toBeNull();
  });

  it("closes the shown thread and keeps a closed one from taking messages", async () => {
    localStorage.setItem("toodo-chat-place", JSON.stringify({ channel: 1, thread: 5 }));
    serve([message(3, "agent", "Deployed", { threadId: 5 })], undefined, [thread(5, "Deploy")]);
    mocked.updateChatThread.mockResolvedValue({ status: "ok", data: thread(5, "Deploy", { status: "closed", closedAt: 9 }) });
    renderChat();
    fireEvent.click(await screen.findByRole("button", { name: "Open chat" }));

    // The agent's Markdown loads lazily and replaces its fallback, so the text is looked up again.
    await waitFor(() => expect(screen.getByText("Deployed")).toBeInTheDocument());
    await waitFor(() => expect(mocked.listChat).toHaveBeenCalledWith({ thread: 5 }, null));
    mocked.listChatThreads.mockResolvedValue({
      status: "ok",
      data: [thread(5, "Deploy", { status: "closed", closedAt: 9 })],
    });
    fireEvent.click(await screen.findByRole("button", { name: "Close thread" }));
    await waitFor(() => expect(mocked.updateChatThread).toHaveBeenCalledWith(5, { status: "closed" }));
    expect(await screen.findByText("This thread is closed. Reopen it to write in it.")).toBeInTheDocument();
    expect(screen.queryByRole("combobox")).not.toBeInTheDocument();
  });

  it("keeps a done task's thread taking messages while it waits on an answer, and shuts it again once it does not", async () => {
    localStorage.setItem("toodo-chat-place", JSON.stringify({ channel: 1, thread: 5 }));
    mocked.listTasks.mockImplementation(async (filter) => ({
      status: "ok",
      data: filter?.ids?.includes(7) ? [task(7, "done")] : [],
    }));
    serve([message(3, "agent", "Which plan?", { threadId: 5 })], undefined, [
      thread(5, "Pick a plan", { taskId: 7, awaitingAt: 10 }),
    ]);
    mocked.sendChatMessage.mockResolvedValue({ status: "ok", data: message(4, "user", "Plan B", { threadId: 5 }) });
    renderChat();
    fireEvent.click(await screen.findByRole("button", { name: "Open chat" }));

    const input = await screen.findByRole("combobox");
    fireEvent.input(input, { target: { textContent: "Plan B" } });
    fireEvent.keyDown(input, { key: "Enter" });
    await waitFor(() => expect(mocked.sendChatMessage).toHaveBeenCalledOnce());
    expect(mocked.sendChatMessage.mock.calls[0][0]).toEqual({ thread: 5 });
    expect(mocked.sendChatMessage.mock.calls[0][1]).toBe("Plan B");
  });

  it("takes no messages in a done task's thread that waits on nothing", async () => {
    localStorage.setItem("toodo-chat-place", JSON.stringify({ channel: 1, thread: 5 }));
    mocked.listTasks.mockImplementation(async (filter) => ({
      status: "ok",
      data: filter?.ids?.includes(7) ? [task(7, "done")] : [],
    }));
    serve([message(3, "agent", "Merged", { threadId: 5 })], undefined, [thread(5, "Ship", { taskId: 7 })]);
    renderChat();
    fireEvent.click(await screen.findByRole("button", { name: "Open chat" }));

    await waitFor(() => expect(mocked.listChat).toHaveBeenCalledWith({ thread: 5 }, null));
    await waitFor(() => expect(mocked.listTasks).toHaveBeenCalledWith(expect.objectContaining({ ids: [7] })));
    await waitFor(() => expect(screen.queryByRole("combobox")).not.toBeInTheDocument());
  });

  it("offers no close button on a thread waiting on an answer", async () => {
    localStorage.setItem("toodo-chat-place", JSON.stringify({ channel: 1, thread: 5 }));
    serve([message(3, "agent", "Which plan?", { threadId: 5 })], undefined, [thread(5, "Pick a plan", { awaitingAt: 10 })]);
    renderChat();
    fireEvent.click(await screen.findByRole("button", { name: "Open chat" }));
    await screen.findByRole("combobox");
    expect(screen.queryByRole("button", { name: "Close thread" })).not.toBeInTheDocument();
  });

  it("offers the close button on an open thread that waits on nothing", async () => {
    localStorage.setItem("toodo-chat-place", JSON.stringify({ channel: 1, thread: 5 }));
    serve([message(3, "agent", "Which plan?", { threadId: 5 })], undefined, [thread(5, "Pick a plan")]);
    renderChat();
    fireEvent.click(await screen.findByRole("button", { name: "Open chat" }));
    expect(await screen.findByRole("button", { name: "Close thread" })).toBeInTheDocument();
  });

  it("opens the task a message names by its number, in agent, owner, and system messages alike", async () => {
    serveTasks([task(12, "in_progress")]);
    serve([
      message(1, "agent", "Fixed in **#12**, not #999"),
      message(2, "user", "Check #12 against https://example.com/x#12"),
      message(3, "system", "Task #12 was closed"),
    ]);
    const onShowTask = vi.fn();
    renderChat(onShowTask);
    fireEvent.click(await screen.findByRole("button", { name: "Open chat" }));

    await waitFor(() => expect(screen.getAllByRole("button", { name: "Open task #12: Task 12" })).toHaveLength(3));
    for (const link of screen.getAllByRole("button", { name: "Open task #12: Task 12" })) {
      expect(link).toHaveTextContent(/^#12$/);
      fireEvent.click(link);
    }
    expect(onShowTask.mock.calls).toEqual([[12], [12], [12]]);
    expect(screen.getByText(/not #999/)).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /#999/ })).not.toBeInTheDocument();
    expect(screen.getByText(/https:\/\/example\.com\/x#12/)).toBeInTheDocument();
  });

  it("opens the panel and a conversation without loading the tasks again", async () => {
    localStorage.setItem("toodo-chat-place", JSON.stringify({ channel: 1, thread: 5 }));
    serveTasks([task(12, "in_progress")]);
    serve([message(3, "agent", "Done", { threadId: 5 })], undefined, [thread(5, "Ship it")]);
    const queryClient = renderChat();
    await waitFor(() => expect(mocked.listTasks).toHaveBeenCalled());
    await waitFor(() => expect(queryClient.isFetching()).toBe(0));
    mocked.listTasks.mockClear();
    mocked.listChat.mockClear();

    fireEvent.click(screen.getByRole("button", { name: /^Open chat/ }));
    await screen.findByRole("combobox");
    await waitFor(() => expect(mocked.listChat).toHaveBeenCalled());
    expect(mocked.listTasks).not.toHaveBeenCalled();
  });

  it("opens at the list of conversations on a narrow screen, with none shown", async () => {
    vi.stubGlobal("matchMedia", (query: string) => ({
      matches: query.startsWith("(max-width"),
      media: query,
      addEventListener: () => {},
      removeEventListener: () => {},
    }));
    onTestFinished(() => {
      vi.unstubAllGlobals();
    });
    localStorage.setItem("toodo-chat-place", JSON.stringify({ channel: 1, thread: 5 }));
    serve([message(3, "agent", "Done", { threadId: 5 })], undefined, [thread(5, "Ship it")]);
    const onTargetShown = vi.fn();
    render(
      <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
        <Chat open onOpenChange={() => {}} onShowTask={() => {}} target={{ list: true }} onTargetShown={onTargetShown} />
      </QueryClientProvider>,
    );

    expect(await screen.findByRole("list", { name: "Channels" })).toBeInTheDocument();
    // jsdom lays nothing out, so a conversation's column measures as hidden, as on a phone.
    expect(screen.queryByRole("combobox")).not.toBeInTheDocument();
    expect(screen.queryByText("Done")).not.toBeInTheDocument();
    expect(onTargetShown).toHaveBeenCalled();
  });
});
