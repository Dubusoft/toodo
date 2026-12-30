import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { describe, expect, it, onTestFinished, vi } from "vitest";
import { Chat, type ChatOpening } from "@/components/chat-panel";
import { ShowThread } from "@/components/chat/conversation";
import { commands, type ChatActivityChanged, type ChatMessage, type ChatTyping } from "@/lib/bindings";
import { queryKeys, uploadChatAttachment } from "@/lib/queries";
import { flushChatOutbox } from "@/lib/chat-outbox";
import { bringToFront } from "@/lib/front-panel";
import { apiRequest } from "@/web/session";
import { en } from "@/locales/en";
import { channel, message, mocked, mockedEvents, renderChat, serve, serveTasks, setupChatTests, task, thread } from "@/components/chat/test-fixtures";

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
    listTasks: vi.fn(),
  },
  events: { chatTyping: { listen: vi.fn() }, chatActivity: { listen: vi.fn() } },
}));

setupChatTests();

type Watch = { options?: IntersectionObserverInit; live: boolean; see: () => void };

/**
 * Stands in for IntersectionObserver for the rest of the test and returns the observers made meanwhile,
 * each live until it is disconnected; `see` brings its element into view.
 */
function watchIntersections(): Watch[] {
  const watches: Watch[] = [];
  vi.stubGlobal(
    "IntersectionObserver",
    class {
      private readonly watch: Watch;
      constructor(callback: IntersectionObserverCallback, options?: IntersectionObserverInit) {
        this.watch = { options, live: true, see: () => callback([{ isIntersecting: true } as IntersectionObserverEntry], this as never) };
        watches.push(this.watch);
      }
      observe() {}
      disconnect() {
        this.watch.live = false;
      }
    },
  );
  onTestFinished(() => {
    vi.unstubAllGlobals();
  });
  return watches;
}

/** A page of a conversation as the server answers it, with earlier messages left before it or none. */
function chatPage(messages: ChatMessage[], hasEarlier: boolean) {
  return {
    status: "ok" as const,
    data: { agent: { name: "Helper", avatarUrl: null }, messages, hasEarlier, typingUntil: null, activity: null },
  };
}

/**
 * Collects the id of each message row as it is highlighted, for the rest of the test. The highlight lasts a moment,
 * so each row is caught as it is highlighted rather than looked for afterwards.
 */
function watchHighlights(): (string | undefined)[] {
  const highlighted: (string | undefined)[] = [];
  const rows = new MutationObserver((records) => {
    for (const { target } of records) {
      if (target instanceof HTMLElement && target.hasAttribute("data-highlighted")) highlighted.push(target.dataset.messageId);
    }
  });
  rows.observe(document.body, { subtree: true, attributes: true, attributeFilter: ["data-highlighted"] });
  onTestFinished(() => rows.disconnect());
  return highlighted;
}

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

  it("keeps the chat open when details come to the front", async () => {
    onTestFinished(() => bringToFront("chat"));
    serve([], [channel(1, "general")]);
    renderChat();
    fireEvent.click(await screen.findByRole("button", { name: "Open chat" }));
    await screen.findByRole("dialog", { name: "Chat" });

    act(() => bringToFront("details"));
    expect(screen.getByRole("dialog", { name: "Chat" })).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Open chat" })).not.toBeInTheDocument();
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

  it("leaves a channel's new message unread after a narrow panel goes back to the list", async () => {
    const place = { channel: 2 };
    const channels = (unread: number) => [channel(1, "general"), channel(2, "work", { unread })];
    serve([message(1, "agent", "Earlier")], channels(0));
    const queryClient = renderChat();
    fireEvent.click(await screen.findByRole("button", { name: /^Open chat/ }));
    const placeRow = async () => within(await screen.findByRole("list", { name: "Channels" })).getByRole("button", { name: /work/ });
    fireEvent.click(await placeRow());
    await waitFor(() => expect(mocked.markChatRead).toHaveBeenCalledWith(place, 1));

    // jsdom lays nothing out, so the conversation's column measures as hidden, as on a phone.
    fireEvent.click(screen.getByRole("button", { name: "Channels" }));
    serve([message(1, "agent", "Earlier"), message(2, "agent", "New reply")], channels(1));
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
      agent: { name: "Helper", avatarUrl: null }, messages: [earlier], hasEarlier: false, typingUntil: null, activity: null,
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

  it("lists the channels alone, no thread waiting, open, or finished, and counts no thread's unread messages", async () => {
    serve([], [channel(1, "general"), channel(2, "work")], [
      thread(5, "#7 Ship", { taskId: 7, awaitingAt: 10, unread: 3, lastMessage: "Which plan?" }),
      thread(6, "#8 Docs", { taskId: 8, unread: 2 }),
      thread(7, "Old talk", { status: "closed", closedAt: 5, unread: 4 }),
      thread(8, "Open talk", { unread: 1 }),
    ]);
    serveTasks([task(7, "in_progress", ["lane:ap-7"]), task(8, "in_review")]);
    renderChat();
    fireEvent.click(await screen.findByRole("button", { name: "Open chat" }));

    const nav = await screen.findByRole("navigation", { name: "Chat channels" });
    await waitFor(() => expect(within(nav).getAllByRole("list").map((list) => list.getAttribute("aria-label"))).toEqual(["Channels"]));
    expect(within(nav).getAllByRole("listitem").map((item) => item.textContent)).toEqual(["#general", "#work"]);
    expect(screen.queryByText(/#7|#8|Old talk|Open talk/)).not.toBeInTheDocument();
  });

  it("flags threads waiting on a decision on the chat button and in the conversation's header, apart from the unread count", async () => {
    serve([], [channel(1, "general", { unread: 2 })], [
      thread(5, "Pick a plan", { awaitingAt: 10, unread: 1 }),
      thread(6, "Docs"),
      thread(7, "#7 Ship", { taskId: 7, awaitingAt: 5, unread: 4 }),
    ]);
    renderChat();

    fireEvent.click(await screen.findByRole("button", { name: "Open chat, 1 waiting on your decision, 2 unread" }));

    const mark = await screen.findByRole("button", { name: "Open the longest waiting decision (1 waiting in other threads)" });
    expect(mark).toHaveTextContent("1");
    // Narrow, back to the list names the list alone: the list holds no decision.
    expect(screen.getByRole("button", { name: "Channels" })).toBeInTheDocument();
  });

  it("opens the longest waiting decision from the conversation's header, which drops the mark once it is answered", async () => {
    serve([], [channel(1, "general"), channel(2, "work")], [thread(5, "Pick a plan", { channelId: 2, awaitingAt: 10 })]);
    const queryClient = renderChat();
    fireEvent.click(await screen.findByRole("button", { name: "Open chat, 1 waiting on your decision" }));
    const channels = await screen.findByRole("list", { name: "Channels" });

    // The mark opens the waiting thread, which then no longer counts as waiting elsewhere.
    fireEvent.click(await screen.findByRole("button", { name: "Open the longest waiting decision (1 waiting in other threads)" }));
    await waitFor(() => expect(mocked.listChat).toHaveBeenCalledWith({ thread: 5 }, null));
    expect(await screen.findByRole("heading", { name: "Pick a plan" })).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /^Open the longest waiting decision/ })).not.toBeInTheDocument();

    // Back in a channel, the mark shows again until the decision is answered.
    fireEvent.click(within(channels).getByRole("button", { name: /general/ }));
    expect(await screen.findByRole("button", { name: /^Open the longest waiting decision/ })).toBeInTheDocument();
    mocked.listChatThreads.mockResolvedValue({ status: "ok", data: [thread(5, "Pick a plan", { channelId: 2 })] });
    await act(() => queryClient.invalidateQueries({ queryKey: ["chat"] }));
    await waitFor(() =>
      expect(screen.queryByRole("button", { name: /^Open the longest waiting decision/ })).not.toBeInTheDocument(),
    );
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

  it("sends a message of files alone when Enter is pressed on an empty input", async () => {
    serve([]);
    mocked.sendChatMessage.mockResolvedValue({ status: "ok", data: message(2, "user", "") });
    vi.mocked(uploadChatAttachment).mockResolvedValue({ id: 41, name: "notes.txt", contentType: "text/plain", size: 5 } as Awaited<
      ReturnType<typeof uploadChatAttachment>
    >);
    renderChat();
    fireEvent.click(await screen.findByRole("button", { name: "Open chat" }));
    const input = await screen.findByRole("combobox");

    fireEvent.paste(input, { clipboardData: { files: [new File(["notes"], "notes.txt", { type: "text/plain" })], getData: () => "" } });
    // The file is hashed before its upload starts, so the upload is the first thing to wait for.
    await waitFor(() => expect(uploadChatAttachment).toHaveBeenCalledOnce());
    await waitFor(() => expect(screen.getByRole("button", { name: "Send" })).toBeEnabled());
    fireEvent.keyDown(input, { key: "Enter" });

    await waitFor(() => expect(mocked.sendChatMessage).toHaveBeenCalledOnce());
    const [, body, , attachments] = mocked.sendChatMessage.mock.calls[0];
    expect(body).toBe("");
    expect(attachments).toEqual([41]);
  });

  it("keeps the typed text when Enter is pressed while a file is still uploading", async () => {
    serve([]);
    mocked.sendChatMessage.mockResolvedValue({ status: "ok", data: message(2, "user", "Here") });
    let finish: (attachment: Awaited<ReturnType<typeof uploadChatAttachment>>) => void = () => {};
    vi.mocked(uploadChatAttachment).mockReturnValue(new Promise((resolve) => (finish = resolve)));
    renderChat();
    fireEvent.click(await screen.findByRole("button", { name: "Open chat" }));
    const input = await screen.findByRole("combobox");

    fireEvent.paste(input, { clipboardData: { files: [new File(["notes"], "notes.txt", { type: "text/plain" })], getData: () => "" } });
    await waitFor(() => expect(uploadChatAttachment).toHaveBeenCalledOnce());
    fireEvent.input(input, { target: { textContent: "Here" } });
    fireEvent.keyDown(input, { key: "Enter" });

    expect(mocked.sendChatMessage).not.toHaveBeenCalled();
    expect(input.textContent).toBe("Here");

    await act(async () => finish({ id: 41, name: "notes.txt", contentType: "text/plain", size: 5 } as Awaited<ReturnType<typeof uploadChatAttachment>>));
    await waitFor(() => expect(screen.getByRole("button", { name: "Send" })).toBeEnabled());
    expect(input.textContent).toBe("Here");
    fireEvent.keyDown(input, { key: "Enter" });

    await waitFor(() => expect(mocked.sendChatMessage).toHaveBeenCalledOnce());
    expect(mocked.sendChatMessage.mock.calls[0][1]).toBe("Here");
    expect(mocked.sendChatMessage.mock.calls[0][3]).toEqual([41]);
  });

  it("deletes a message the person sent once they confirm it", async () => {
    serve([message(1, "agent", "Which report?"), message(2, "user", "Rename the weekly report")]);
    mocked.deleteChatMessage.mockResolvedValue({ status: "ok", data: null });
    renderChat();
    fireEvent.click(await screen.findByRole("button", { name: "Open chat" }));

    const own = (await screen.findByText("Rename the weekly report")).closest("article");
    expect(own).not.toBeNull();
    fireEvent.click(within(own!).getByRole("button", { name: "Message actions" }));
    fireEvent.click(await screen.findByRole("menuitem", { name: "Delete message" }));
    const confirm = await screen.findByRole("dialog", { name: "Delete this message?" });
    expect(within(confirm).getByText("Rename the weekly report")).toBeInTheDocument();
    expect(mocked.deleteChatMessage).not.toHaveBeenCalled();

    serve([message(1, "agent", "Which report?")]);
    fireEvent.click(within(confirm).getByRole("button", { name: "Delete message" }));

    await waitFor(() => expect(screen.queryAllByText("Rename the weekly report")).toHaveLength(0));
    expect(screen.queryByRole("dialog", { name: "Delete this message?" })).not.toBeInTheDocument();
    expect(mocked.deleteChatMessage.mock.calls).toEqual([[2]]);
  });

  it("offers the message menu on the agent's messages and every one of the person's, not on Toodo's", async () => {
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
    const menus = screen.getAllByRole("button", { name: "Message actions" });
    expect(menus.map((more) => more.closest("[data-message-id]")?.getAttribute("data-message-id"))).toEqual(["1", "2", "4"]);
  });

  it("opens the message menu by a long-press on the person's own message, and copies its text", async () => {
    const writeText = vi.fn(async () => {});
    Object.defineProperty(navigator, "clipboard", { value: { writeText }, configurable: true });
    serve([message(2, "user", "Rename the weekly report")]);
    renderChat();
    fireEvent.click(await screen.findByRole("button", { name: "Open chat" }));
    const bubble = await screen.findByText("Rename the weekly report");

    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    onTestFinished(() => void vi.useRealTimers());
    // A finger that moves is scrolling, so its press opens nothing.
    fireEvent.pointerDown(bubble, { pointerId: 1, pointerType: "touch", isPrimary: true, clientX: 10, clientY: 10 });
    fireEvent.pointerMove(bubble, { pointerId: 1, pointerType: "touch", clientX: 10, clientY: 40 });
    act(() => void vi.advanceTimersByTime(600));
    fireEvent.pointerUp(bubble, { pointerId: 1, pointerType: "touch", clientX: 10, clientY: 40 });
    expect(screen.getByRole("button", { name: "Message actions" })).toHaveAttribute("aria-expanded", "false");

    fireEvent.pointerDown(bubble, { pointerId: 2, pointerType: "touch", isPrimary: true, clientX: 10, clientY: 10 });
    act(() => void vi.advanceTimersByTime(499));
    expect(screen.getByRole("button", { name: "Message actions" })).toHaveAttribute("aria-expanded", "false");
    act(() => void vi.advanceTimersByTime(1));
    vi.useRealTimers();

    const menu = await screen.findByRole("menu");
    expect(within(menu).getAllByRole("menuitem").map((item) => item.textContent)).toEqual(["Copy", "Reply", "Delete message"]);
    fireEvent.click(within(menu).getByRole("menuitem", { name: "Copy" }));
    expect(writeText).toHaveBeenCalledWith("Rename the weekly report");
  });

  it("replies to the agent's message, quoted above the composer until sent, while a link in the message keeps the browser's own menu", async () => {
    serve([message(5, "agent", "Merged in [the PR](https://example.com/pr/1).")]);
    mocked.sendChatMessage.mockResolvedValue({ status: "ok", data: message(6, "user", "Thanks") });
    renderChat();
    fireEvent.click(await screen.findByRole("button", { name: "Open chat" }));

    const link = await screen.findByRole("link", { name: "the PR" });
    expect(fireEvent.contextMenu(link)).toBe(true);
    expect(screen.queryByRole("menu")).not.toBeInTheDocument();

    fireEvent.contextMenu(link.closest("article")!);
    const menu = await screen.findByRole("menu");
    expect(within(menu).getAllByRole("menuitem").map((item) => item.textContent)).toEqual(["Copy", "Reply"]);
    fireEvent.click(within(menu).getByRole("menuitem", { name: "Reply" }));
    const quote = await screen.findByRole("group", { name: "Replying to" });
    expect(quote).toHaveTextContent("HelperMerged in the PR.");
    const input = await screen.findByRole("combobox");
    fireEvent.input(input, { target: { textContent: "Thanks" } });
    fireEvent.keyDown(input, { key: "Enter" });

    await waitFor(() => expect(mocked.sendChatMessage).toHaveBeenCalledOnce());
    expect(mocked.sendChatMessage.mock.calls[0][4]).toBe(5);
    expect(screen.queryByRole("group", { name: "Replying to" })).not.toBeInTheDocument();
  });

  it("sends no reply once it is cancelled", async () => {
    serve([message(5, "agent", "Which week?")]);
    mocked.sendChatMessage.mockResolvedValue({ status: "ok", data: message(6, "user", "Hello") });
    renderChat();
    fireEvent.click(await screen.findByRole("button", { name: "Open chat" }));
    fireEvent.click(await screen.findByRole("button", { name: "Message actions" }));
    fireEvent.click(await screen.findByRole("menuitem", { name: "Reply" }));
    fireEvent.click(await screen.findByRole("button", { name: "Cancel reply" }));
    expect(screen.queryByRole("group", { name: "Replying to" })).not.toBeInTheDocument();
    const input = await screen.findByRole("combobox");
    fireEvent.input(input, { target: { textContent: "Hello" } });
    fireEvent.keyDown(input, { key: "Enter" });

    await waitFor(() => expect(mocked.sendChatMessage).toHaveBeenCalledOnce());
    expect(mocked.sendChatMessage.mock.calls[0][4]).toBeNull();
  });

  it("shows the original in a reply, which a press on it highlights, or that it was deleted", async () => {
    serve([
      message(1, "agent", "Which week?"),
      message(3, "user", "This one", { replyTo: { messageId: 1, original: { author: "agent", body: "Which week?" } } }),
      message(4, "user", "And that", { replyTo: { messageId: 2, original: null } }),
    ]);
    renderChat();
    fireEvent.click(await screen.findByRole("button", { name: "Open chat" }));
    const row = (body: string) => screen.getByText(body).closest("article")!;

    await screen.findByText("This one");
    fireEvent.click(within(row("This one")).getByRole("button", { name: /Which week\?/ }));
    await waitFor(() => expect(document.querySelector('[data-message-id="1"]')).toHaveAttribute("data-highlighted"));
    expect(row("And that")).toHaveTextContent("The original message was deleted.");
  });

  it("offers no Delete on a message recording a choice", async () => {
    serve([
      message(1, "agent", "Which week?", {
        actions: [{ key: "this", label: "This week" }],
        chosen: { key: "this", at: 1700000002, choiceId: 2 },
      }),
      message(2, "user", "This week", { choiceOf: { messageId: 1, key: "this" } }),
    ]);
    renderChat();
    fireEvent.click(await screen.findByRole("button", { name: "Open chat" }));

    const choice = (await screen.findByText("Chose", { exact: false })).closest("article");
    expect(choice).not.toBeNull();
    fireEvent.contextMenu(choice!);
    const menu = await screen.findByRole("menu");
    expect(within(menu).getAllByRole("menuitem").map((item) => item.textContent)).toEqual(["Copy", "Reply"]);
  });

  it("keeps the confirmation open with the reason when the server refuses the deletion", async () => {
    serve([message(2, "user", "Rename the weekly report")]);
    mocked.deleteChatMessage.mockResolvedValue({
      status: "error",
      error: { kind: "rejected", code: "chatMessageNotDeletable", message: "Only a person's own message can be deleted." },
    });
    renderChat();
    fireEvent.click(await screen.findByRole("button", { name: "Open chat" }));

    fireEvent.contextMenu(await screen.findByText("Rename the weekly report"));
    fireEvent.click(await screen.findByRole("menuitem", { name: "Delete message" }));
    const confirm = await screen.findByRole("dialog", { name: "Delete this message?" });
    fireEvent.click(within(confirm).getByRole("button", { name: "Delete message" }));

    expect(await within(confirm).findByRole("alert")).toHaveTextContent("Only your own messages can be deleted, and not one that answered a question.");
    expect(screen.getByRole("dialog", { name: "Delete this message?" })).toBeInTheDocument();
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

  it("says under the typing dots what the agent is doing, from the chat's answer and then its events", async () => {
    let announce: (event: { payload: ChatActivityChanged }) => void = () => {};
    mockedEvents.chatActivity.listen.mockImplementation(async (handler) => {
      announce = handler as typeof announce;
      return () => {};
    });
    serve([]);
    mocked.listChat.mockResolvedValue({
      status: "ok",
      data: {
        agent: { name: "Helper", avatarUrl: null },
        messages: [message(1, "user", "Hello")],
        hasEarlier: false,
        typingUntil: Math.floor(Date.now() / 1000) + 30,
        activity: { doing: "reading", step: null },
      },
    });
    renderChat();
    fireEvent.click(await screen.findByRole("button", { name: "Open chat" }));
    expect(await screen.findByText(en.chat.activity.reading)).toBeInTheDocument();
    expect(screen.queryByText(en.chat.typing)).not.toBeInTheDocument();

    const step = "Fix the sign-in form";
    act(() => announce({ payload: { activity: { doing: "editing", step } } }));
    expect(screen.getByText(en.chat.activityStep(en.chat.activity.editing, step))).toBeInTheDocument();
    expect(screen.queryByText(en.chat.activity.reading)).not.toBeInTheDocument();

    // Once nobody says what the agent is doing, the dots say it is typing again.
    act(() => announce({ payload: { activity: null } }));
    expect(screen.getByText(en.chat.typing)).toBeInTheDocument();
  });

  it("says the words of the agent's newest item under the typing dots, as a working lane's line does", async () => {
    let announce: (event: { payload: ChatActivityChanged }) => void = () => {};
    mockedEvents.chatActivity.listen.mockImplementation(async (handler) => {
      announce = handler as typeof announce;
      return () => {};
    });
    serve([]);
    const text = "Checking the lane list";
    mocked.listChat.mockResolvedValue({
      status: "ok",
      data: {
        agent: { name: "Helper", avatarUrl: null },
        messages: [message(1, "user", "Hello")],
        hasEarlier: false,
        typingUntil: Math.floor(Date.now() / 1000) + 30,
        activity: { doing: "reading", step: null, text },
      },
    });
    renderChat();
    fireEvent.click(await screen.findByRole("button", { name: "Open chat" }));
    expect(await screen.findByText(en.chat.activityStep(en.chat.activity.reading, text))).toBeInTheDocument();

    // A reply's own words stand alone, without a label.
    const reply = "Here is the plan";
    act(() => announce({ payload: { activity: { doing: "writing", step: null, text: reply } } }));
    expect(screen.getByText(reply)).toBeInTheDocument();

    // The item's words win over the to-do step.
    act(() => announce({ payload: { activity: { doing: "editing", step: "Fix the sign-in form", text } } }));
    expect(screen.getByText(en.chat.activityStep(en.chat.activity.editing, text))).toBeInTheDocument();
    expect(screen.queryByText(/Fix the sign-in form/)).not.toBeInTheDocument();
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

  it("shows the typing dots again under a reply when the agent goes on writing before it loads", async () => {
    let announce: (event: { payload: ChatTyping }) => void = () => {};
    mockedEvents.chatTyping.listen.mockImplementation(async (handler) => {
      announce = handler as typeof announce;
      return () => {};
    });
    serve([message(1, "user", "Hello")]);
    const queryClient = renderChat();
    fireEvent.click(await screen.findByRole("button", { name: "Open chat" }));
    expect(await screen.findByText("Hello")).toBeInTheDocument();
    const place = { channel: 1 };
    const until = Math.floor(Date.now() / 1000) + 30;

    act(() => announce({ payload: { place, until } }));
    expect(await screen.findByText("Typing")).toBeInTheDocument();
    // The first part's post stops the typing and the agent starts it again, both before one render.
    act(() => {
      announce({ payload: { place, until: null } });
      announce({ payload: { place, until } });
    });
    serve([message(1, "user", "Hello"), message(2, "agent", "First part")]);
    await act(() => queryClient.invalidateQueries());
    expect(await screen.findByText("First part")).toBeInTheDocument();
    expect(screen.getByText("Typing")).toBeInTheDocument();

    // The last part ends it.
    act(() => announce({ payload: { place, until: null } }));
    serve([message(1, "user", "Hello"), message(2, "agent", "First part"), message(3, "agent", "Last part")]);
    await act(() => queryClient.invalidateQueries());
    expect(await screen.findByText("Last part")).toBeInTheDocument();
    expect(screen.queryByText("Typing")).not.toBeInTheDocument();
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

  it("lets a changeable message's choice be changed until the agent closes it, listing each change", async () => {
    const actions = [
      { key: "approve", label: "Approve" },
      { key: "reject", label: "Reject" },
      { key: "later", label: "Later" },
    ];
    const choices = [
      { key: "approve", at: 1700000010, choiceId: 2 },
      { key: "reject", at: 1700000020, choiceId: 3 },
      { key: "later", at: 1700000030, choiceId: 4 },
    ];
    serve([message(1, "agent", "Deploy?", { actions, changeable: true, choices, chosen: choices[2] })]);
    mocked.chooseChatAction.mockClear();
    mocked.chooseChatAction.mockResolvedValue({
      status: "ok",
      data: message(5, "user", "Approve", { choiceOf: { messageId: 1, key: "approve" } }),
    });
    renderChat();
    fireEvent.click(await screen.findByRole("button", { name: "Open chat" }));

    const group = await screen.findByRole("group", { name: "Choices" });
    expect(within(group).getByRole("button", { name: "Later" })).toHaveAttribute("aria-pressed", "true");
    expect(within(group).getByRole("button", { name: "Approve" })).not.toHaveAttribute("aria-disabled", "true");
    expect(within(group).getByRole("button", { name: "Reject" })).not.toHaveAttribute("aria-disabled", "true");
    const changes = within(screen.getByRole("list", { name: "Change history" })).getAllByRole("listitem");
    expect(changes.map((change) => change.textContent)).toEqual([
      expect.stringContaining("Approve → Reject"),
      expect.stringContaining("Reject → Later"),
    ]);
    // Each change shows when it was made, the time of the choice it made.
    expect(changes.map((change) => change.querySelector("time")?.getAttribute("datetime"))).toEqual([
      new Date(1700000020 * 1000).toISOString(),
      new Date(1700000030 * 1000).toISOString(),
    ]);
    expect(screen.queryByText("Already applied")).not.toBeInTheDocument();

    fireEvent.click(within(group).getByRole("button", { name: "Approve" }));
    await waitFor(() => expect(mocked.chooseChatAction).toHaveBeenCalledOnce());
    expect(mocked.chooseChatAction.mock.calls[0].slice(0, 2)).toEqual([1, "approve"]);
  });

  it("locks a changeable message's choices once the agent closes them, showing the choice as already applied", async () => {
    const actions = [
      { key: "approve", label: "Approve" },
      { key: "reject", label: "Reject" },
    ];
    const choices = [{ key: "approve", at: 1700000010, choiceId: 2 }];
    serve([
      message(1, "agent", "Deploy?", { actions, changeable: true, choices, chosen: choices[0], actionsClosed: { at: 1700000040 } }),
    ]);
    mocked.chooseChatAction.mockClear();
    renderChat();
    fireEvent.click(await screen.findByRole("button", { name: "Open chat" }));

    const group = await screen.findByRole("group", { name: "Choices" });
    expect(within(group).getByRole("button", { name: "Approve" })).toHaveAttribute("aria-pressed", "true");
    const reject = within(group).getByRole("button", { name: "Reject" });
    expect(reject).toHaveAttribute("aria-disabled", "true");
    expect(screen.getByText("Already applied")).toBeInTheDocument();
    // A single choice has no change to list.
    expect(screen.queryByRole("list", { name: "Change history" })).not.toBeInTheDocument();

    fireEvent.click(reject);
    expect(mocked.chooseChatAction).not.toHaveBeenCalled();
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

  it("finds earlier messages and opens the thread of the one picked at it, loading pages until it is there, and highlights it", async () => {
    const highlighted = watchHighlights();
    const deployed = message(9, "agent", "Deployed to staging", { threadId: 5 });
    serve([], undefined, [thread(5, "Deploy")]);
    mocked.listChat.mockImplementation(async (place, before) =>
      place.thread === undefined
        ? chatPage([], false)
        : before === null
          ? chatPage([message(10, "user", "Now production", { threadId: 5 }), message(11, "agent", "Deployed to production", { threadId: 5 })], true)
          : chatPage([message(8, "user", "Deploy it", { threadId: 5 }), deployed], true),
    );
    mocked.searchChat.mockResolvedValue({ status: "ok", data: [{ message: deployed, channelName: "general", threadTitle: "Deploy" }] });
    renderChat();
    fireEvent.click(await screen.findByRole("button", { name: "Open chat" }));

    // The list's header has the first search button; the conversation's has the second (see the next test).
    fireEvent.click((await screen.findAllByRole("button", { name: "Search messages" }))[0]);
    fireEvent.change(await screen.findByRole("textbox", { name: "Search messages" }), { target: { value: "staging" } });
    const results = await screen.findByRole("list", { name: "Search results" });
    expect(mocked.searchChat).toHaveBeenCalledWith("staging", null);
    expect(within(results).getByText("#general / Deploy")).toBeInTheDocument();
    mocked.listChat.mockClear();
    fireEvent.click(within(results).getByRole("button", { name: /Deployed to staging/ }));

    await waitFor(() => expect(highlighted).toEqual(["9"]));
    expect(screen.queryByRole("list", { name: "Search results" })).not.toBeInTheDocument();
    expect(screen.getByLabelText("Messages in Deploy").textContent).toMatch(/Deploy it.*Deployed to staging.*Now production.*Deployed to production/s);
    // Found on the second page, it asks for none before it, though one is left.
    expect(mocked.listChat.mock.calls).toEqual([
      [{ thread: 5 }, null],
      [{ thread: 5 }, 10],
    ]);
  });

  it("searches from a conversation's header too, as a narrow panel hides the list, and shows the message picked in the thread shown", async () => {
    const highlighted = watchHighlights();
    localStorage.setItem("toodo-chat-place", JSON.stringify({ channel: 1, thread: 5 }));
    const deployed = message(9, "agent", "Deployed to staging", { threadId: 5 });
    serve([message(8, "user", "Deploy it", { threadId: 5 }), deployed, message(10, "user", "Now production", { threadId: 5 })], undefined, [
      thread(5, "Deploy"),
    ]);
    mocked.searchChat.mockResolvedValue({ status: "ok", data: [{ message: deployed, channelName: "general", threadTitle: "Deploy" }] });
    renderChat();
    fireEvent.click(await screen.findByRole("button", { name: "Open chat" }));
    await within(await screen.findByLabelText("Messages in Deploy")).findByText("Deployed to staging");

    // Narrower than @2xl a conversation hides the list with the search button of its header, so the conversation's
    // header has one too; jsdom applies no styles, so both are found, the list's first.
    const searches = screen.getAllByRole("button", { name: "Search messages" });
    expect(searches).toHaveLength(2);
    fireEvent.click(searches[1]);
    const query = await screen.findByRole("textbox", { name: "Search messages" });
    expect(screen.queryByLabelText("Messages in Deploy")).not.toBeInTheDocument();
    fireEvent.change(query, { target: { value: "staging" } });
    fireEvent.click(within(await screen.findByRole("list", { name: "Search results" })).getByRole("button", { name: /Deployed to staging/ }));

    await waitFor(() => expect(highlighted).toEqual(["9"]));
    expect(screen.queryByRole("textbox", { name: "Search messages" })).not.toBeInTheDocument();
    expect(screen.getByLabelText("Messages in Deploy")).toBeInTheDocument();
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

  it("shows the default room in place of a task's thread selected before", async () => {
    localStorage.setItem("toodo-chat-place", JSON.stringify({ channel: 1, thread: 5 }));
    serve([], undefined, [thread(5, "ap-7-1 lane title", { taskId: 7 })]);
    serveTasks([task(7, "in_progress", ["lane:ap-7-1"])]);
    renderChat();
    fireEvent.click(await screen.findByRole("button", { name: "Open chat" }));

    expect(await screen.findByRole("heading", { name: "#general" })).toBeInTheDocument();
    await waitFor(() => expect(mocked.listChat).toHaveBeenLastCalledWith({ channel: 1 }, null));
  });

  it("badges the folded Channels heading with its unread messages and marks them read from it, no thread with them", async () => {
    serve([message(1, "agent", "One"), message(2, "agent", "Two")], [channel(1, "general"), channel(2, "work", { unread: 150 })], [
      thread(7, "Loose", { channelId: 2, unread: 3 }),
      thread(5, "#7 Ship", { taskId: 7, unread: 4 }),
    ]);
    serveTasks([task(7, "in_progress", ["lane:ap-7"])]);
    renderChat();
    fireEvent.click(await screen.findByRole("button", { name: /^Open chat/ }));

    const heading = async () =>
      (await screen.findByRole("button", { name: "Mark everything in Channels as read" })).closest("div");
    // The open section leaves the count to the channels it lists.
    expect(await heading()).not.toHaveTextContent(/99\+/);
    expect(screen.getByRole("list", { name: "Channels" })).toHaveTextContent(/99\+/);

    // Folding moves the count to the heading at once.
    fireEvent.click(screen.getByRole("button", { name: /^Channels/, expanded: true }));
    expect(await heading()).toHaveTextContent(/99\+/);

    fireEvent.click(screen.getByRole("button", { name: "Mark everything in Channels as read" }));
    await waitFor(() => expect(mocked.markChatRead).toHaveBeenCalledWith({ channel: 2 }, 2));
    expect(mocked.markChatRead).not.toHaveBeenCalledWith({ thread: 7 }, expect.anything());
    expect(mocked.markChatRead).not.toHaveBeenCalledWith({ thread: 5 }, expect.anything());
  });

  it("clears an opened place's unread count at once, before its messages load or the server records the read", async () => {
    serve([message(1, "agent", "One")], [channel(1, "general"), channel(2, "work", { unread: 2 })], [
      thread(5, "Pick a plan", { awaitingAt: 10, unread: 4 }),
    ]);
    const general = await mocked.listChat({ channel: 1 }, null);
    mocked.listChat.mockImplementation((place) => (place.channel === 1 ? Promise.resolve(general) : new Promise(() => {})));
    mocked.markChatRead.mockReturnValue(new Promise(() => {}));
    renderChat();
    fireEvent.click(await screen.findByRole("button", { name: "Open chat, 1 waiting on your decision, 2 unread" }));

    const channels = await screen.findByRole("list", { name: "Channels" });
    fireEvent.click(within(channels).getByRole("button", { name: /work/ }));
    await waitFor(() => expect(within(channels).getByRole("button", { name: /work/ })).not.toHaveTextContent("2"));
    expect(screen.queryByRole("button", { name: "Mark everything in Channels as read" })).not.toBeInTheDocument();

    fireEvent.click(screen.getAllByRole("button", { name: "Close chat" })[0]);
    expect(await screen.findByRole("button", { name: "Open chat, 1 waiting on your decision" })).toBeInTheDocument();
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

  it("opens Channels at first, folds it from its heading, and keeps that across starts", async () => {
    serve([], [channel(1, "general"), channel(2, "work")]);
    renderChat();
    fireEvent.click(await screen.findByRole("button", { name: "Open chat" }));

    expect(await screen.findByRole("list", { name: "Channels" })).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: /^Channels\s*2$/, expanded: true }));
    expect(screen.queryByRole("list", { name: "Channels" })).not.toBeInTheDocument();
    cleanup();

    renderChat();
    fireEvent.click(await screen.findByRole("button", { name: "Open chat" }));
    fireEvent.click(await screen.findByRole("button", { name: /^Channels/, expanded: false }));
    expect(await screen.findByRole("list", { name: "Channels" })).toBeInTheDocument();
    expect(localStorage.getItem("toodo-chat-channels-shown")).toBeNull();
  });

  it("loads earlier messages as the conversation is scrolled near its start, keeping the ones in view in place", async () => {
    const watches = watchIntersections();
    let answerEarlier = () => {};
    const earlier = new Promise<Awaited<ReturnType<typeof commands.listChat>>>((resolve) => {
      answerEarlier = () => resolve(chatPage([message(1, "user", "First"), message(2, "user", "Second")], false));
    });
    serve([]);
    mocked.listChat.mockClear();
    mocked.listChat.mockImplementation(async (_place, before) =>
      before === null ? chatPage([message(3, "user", "Third"), message(4, "user", "Fourth")], true) : earlier,
    );
    renderChat();
    fireEvent.click(await screen.findByRole("button", { name: "Open chat" }));
    const scroller = await screen.findByLabelText("Messages in #general");
    await within(scroller).findByText("Fourth");
    expect(screen.queryByRole("button", { name: "Show earlier messages" })).not.toBeInTheDocument();

    // jsdom lays nothing out: each message stands 300px tall in a 400px view scrolled 100px down.
    let top = 100;
    const shown = () => ["First", "Second", "Third", "Fourth"].filter((body) => within(scroller).queryByText(body) !== null);
    Object.defineProperties(scroller, {
      clientHeight: { configurable: true, get: () => 400 },
      scrollHeight: { configurable: true, get: () => 300 * shown().length },
      scrollTop: {
        configurable: true,
        get: () => top,
        set: (value: number) => {
          top = value;
        },
      },
    });
    fireEvent.scroll(scroller);
    const fromEnd = () => scroller.scrollHeight - scroller.scrollTop;
    expect(fromEnd()).toBe(500);

    const startWatches = () => watches.filter((watch) => watch.live && watch.options?.root === scroller);
    expect(startWatches()).toHaveLength(1);
    expect(startWatches()[0].options?.rootMargin).toBe("400px 0px 0px 0px");
    act(() => startWatches()[0].see());
    expect(await within(scroller).findByText("Loading earlier messages...")).toHaveAttribute("role", "status");
    expect(mocked.listChat).toHaveBeenLastCalledWith({ channel: 1 }, 3);

    await act(async () => answerEarlier());
    expect(await within(scroller).findByText("First")).toBeInTheDocument();
    expect(scroller.textContent).toMatch(/First.*Second.*Third.*Fourth/s);
    expect(fromEnd()).toBe(500);
    // With no earlier messages left, nothing watches for the start and nothing more is asked for.
    expect(startWatches()).toHaveLength(0);
    expect(within(scroller).queryByText("Loading earlier messages...")).not.toBeInTheDocument();
    expect(mocked.listChat.mock.calls).toEqual([
      [{ channel: 1 }, null],
      [{ channel: 1 }, 3],
    ]);
  });

  it("keeps the conversation when its earlier messages fail to load, and asks for them again only on retry", async () => {
    const watches = watchIntersections();
    const latest = chatPage([message(3, "user", "Third"), message(4, "user", "Fourth")], true);
    serve([]);
    mocked.listChat.mockClear();
    mocked.listChat.mockImplementation(async (_place, before) =>
      before === null ? latest : { status: "error", error: { code: "internal", kind: "internal", message: "database is locked" } },
    );
    renderChat();
    fireEvent.click(await screen.findByRole("button", { name: "Open chat" }));
    const scroller = await screen.findByLabelText("Messages in #general");
    await within(scroller).findByText("Fourth");
    const startWatches = () => watches.filter((watch) => watch.live && watch.options?.root === scroller);
    expect(startWatches()).toHaveLength(1);

    act(() => startWatches()[0].see());
    const failed = await within(scroller).findByRole("alert");
    expect(failed).toHaveTextContent("database is locked");
    expect(within(scroller).getByText("Fourth")).toBeInTheDocument();
    // The start is not watched while the page before it has failed, so it is not asked for again by itself.
    expect(startWatches()).toHaveLength(0);

    mocked.listChat.mockImplementation(async (_place, before) =>
      before === null ? latest : chatPage([message(1, "user", "First"), message(2, "user", "Second")], false),
    );
    fireEvent.click(within(failed).getByRole("button", { name: "Retry now" }));
    expect(await within(scroller).findByText("First")).toBeInTheDocument();
    expect(within(scroller).queryByRole("alert")).not.toBeInTheDocument();
    expect(mocked.listChat.mock.calls).toEqual([
      [{ channel: 1 }, null],
      [{ channel: 1 }, 3],
      [{ channel: 1 }, 3],
    ]);
  });

  it("opens at a message on an earlier page, loading pages until it is there, and highlights it", async () => {
    const highlighted = watchHighlights();
    serve([]);
    mocked.listChat.mockClear();
    mocked.listChat.mockImplementation(async (_place, before) =>
      before === null
        ? chatPage([message(3, "user", "Third"), message(4, "user", "Fourth")], true)
        : chatPage([message(1, "user", "First"), message(2, "user", "Second")], true),
    );
    render(
      <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
        <Chat open onOpenChange={() => {}} onShowTask={() => {}} target={{ channel: 1, thread: null, message: 2 }} />
      </QueryClientProvider>,
    );

    await waitFor(() => expect(highlighted).toEqual(["2"]));
    expect(screen.getByLabelText("Messages in #general").textContent).toMatch(/First.*Second.*Third.*Fourth/s);
    // Found on the second page, it asks for none before it, though one is left.
    expect(mocked.listChat.mock.calls).toEqual([
      [{ channel: 1 }, null],
      [{ channel: 1 }, 3],
    ]);
  });

  it("notes a message it cannot find once the pages loaded start before it, and one whose lookup found nothing", async () => {
    serve([]);
    mocked.listChat.mockClear();
    mocked.listChat.mockImplementation(async (_place, before) =>
      before === null
        ? chatPage([message(5, "user", "Fifth"), message(6, "user", "Sixth")], true)
        : chatPage([message(2, "user", "Second"), message(3, "user", "Third")], true),
    );
    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const chatAt = (target: ChatOpening) => (
      <QueryClientProvider client={queryClient}>
        <Chat open onOpenChange={() => {}} onShowTask={() => {}} target={target} />
      </QueryClientProvider>
    );
    const { rerender } = render(chatAt({ channel: 1, thread: null, message: 4 }));

    expect(await screen.findByText("Message msg:4 could not be found.")).toHaveAttribute("role", "status");
    expect(screen.getByText("Second")).toBeInTheDocument();
    // The second page starts before it, so no page before that is asked for.
    expect(mocked.listChat.mock.calls).toEqual([
      [{ channel: 1 }, null],
      [{ channel: 1 }, 5],
    ]);

    rerender(chatAt({ missingMessage: 1485 }));
    expect(await screen.findByText("Message msg:1485 could not be found.")).toHaveAttribute("role", "status");
    expect(screen.queryByText("Message msg:4 could not be found.")).not.toBeInTheDocument();
    expect(mocked.listChat).toHaveBeenCalledTimes(2);
  });

  it("shows a closed thread's messages with no composer and no button to reopen it", async () => {
    localStorage.setItem("toodo-chat-place", JSON.stringify({ channel: 1, thread: 5 }));
    serve([message(3, "agent", "Deployed", { threadId: 5 })], undefined, [thread(5, "Deploy", { status: "closed", closedAt: 9 })]);
    renderChat();
    fireEvent.click(await screen.findByRole("button", { name: "Open chat" }));

    // The agent's Markdown loads lazily and replaces its fallback, so the text is looked up again.
    await waitFor(() => expect(screen.getByText("Deployed")).toBeInTheDocument());
    expect(await screen.findByText("This conversation is closed.")).toBeInTheDocument();
    expect(screen.queryByRole("combobox")).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /thread/i })).not.toBeInTheDocument();
  });

  it("opens a routed task thread directly but sends a search hit through task routing", async () => {
    const highlighted = watchHighlights();
    const taskThread = thread(5, "#7 Ship", { taskId: 7 });
    const found = message(9, "agent", "Deployed to staging", { threadId: 5 });
    serve([found], undefined, [taskThread]);
    mocked.searchChat.mockResolvedValue({ status: "ok", data: [{ message: found, channelName: "general", threadTitle: "#7 Ship" }] });
    const showThread = vi.fn();
    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    // The app looks the thread up before it opens the chat at it, so the threads are loaded already.
    queryClient.setQueryData(queryKeys.chatThreads({}), [taskThread]);
    render(
      <QueryClientProvider client={queryClient}>
        <ShowThread value={showThread}>
          <Chat open onOpenChange={() => {}} onShowTask={() => {}} target={{ channel: 1, thread: 5, message: 9 }} />
        </ShowThread>
      </QueryClientProvider>,
    );

    await waitFor(() => expect(highlighted).toEqual(["9"]));
    expect(showThread).not.toHaveBeenCalled();
    expect(mocked.listChat).toHaveBeenCalledWith({ thread: 5 }, null);

    fireEvent.click((await screen.findAllByRole("button", { name: "Search messages" }))[0]);
    fireEvent.change(await screen.findByRole("textbox", { name: "Search messages" }), { target: { value: "staging" } });
    fireEvent.click(within(await screen.findByRole("list", { name: "Search results" })).getByRole("button", { name: /Deployed to staging/ }));
    await waitFor(() => expect(showThread).toHaveBeenCalledOnce());
    expect(showThread).toHaveBeenLastCalledWith(taskThread, 9);
  });

  it.each([null, 10])("keeps a done task read only unless it awaits an answer (awaitingAt: %s)", async (awaitingAt) => {
    const actions = [{ key: "approve", label: "Approve" }];
    serve([message(9, "agent", "Merge?", { threadId: 5, actions })], undefined, [thread(5, "Ship", { taskId: 7, awaitingAt })]);
    mocked.listTasks.mockResolvedValue({ status: "ok", data: [task(7, "done")] });
    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    render(
      <QueryClientProvider client={queryClient}>
        <Chat open onOpenChange={() => {}} onShowTask={() => {}} target={{ channel: 1, thread: 5 }} />
      </QueryClientProvider>,
    );
    await screen.findByRole("heading", { name: "#7 Task 7" });
    if (awaitingAt === null) {
      expect(screen.queryByRole("combobox")).toBeNull();
      fireEvent.click(await screen.findByRole("button", { name: "Mention in channel" }));
      expect(await screen.findByRole("heading", { name: "#general" })).toBeVisible();
      expect(await screen.findByRole("combobox")).toHaveTextContent("#7");
    } else {
      expect(await screen.findByRole("combobox")).toBeVisible();
      mocked.chooseChatAction.mockResolvedValue({
        status: "ok",
        data: message(10, "user", "Approve", { threadId: 5, choiceOf: { messageId: 9, key: "approve" } }),
      });
      fireEvent.click(await screen.findByRole("button", { name: "Approve" }));
      await waitFor(() => expect(mocked.chooseChatAction).toHaveBeenCalledWith(9, "approve", expect.any(String)));
    }
  });

  it("offers no close button on a thread waiting on an answer", async () => {
    localStorage.setItem("toodo-chat-place", JSON.stringify({ channel: 1, thread: 5 }));
    serve([message(3, "agent", "Which plan?", { threadId: 5 })], undefined, [thread(5, "Pick a plan", { awaitingAt: 10 })]);
    renderChat();
    fireEvent.click(await screen.findByRole("button", { name: "Open chat" }));
    await screen.findByRole("combobox");
    expect(screen.queryByRole("button", { name: "Close thread" })).not.toBeInTheDocument();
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

  it("opens the panel and a conversation again without loading the tasks again", async () => {
    localStorage.setItem("toodo-chat-place", JSON.stringify({ channel: 1, thread: 5 }));
    serveTasks([task(12, "in_progress")]);
    serve([message(3, "agent", "Done", { threadId: 5 })], undefined, [thread(5, "Ship it")]);
    const queryClient = renderChat();
    fireEvent.click(await screen.findByRole("button", { name: /^Open chat/ }));
    await screen.findByRole("combobox");
    await waitFor(() => expect(mocked.listTasks).toHaveBeenCalled());
    await waitFor(() => expect(queryClient.isFetching()).toBe(0));
    fireEvent.click(screen.getAllByRole("button", { name: "Close chat" })[0]);
    await screen.findByRole("button", { name: "Open chat" });
    mocked.listTasks.mockClear();

    fireEvent.click(screen.getByRole("button", { name: /^Open chat/ }));
    await screen.findByRole("combobox");
    await waitFor(() => expect(queryClient.isFetching()).toBe(0));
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

