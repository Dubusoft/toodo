import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { render } from "@testing-library/react";
import { useRef, useState } from "react";
import { beforeAll, beforeEach, vi } from "vitest";
import { Chat, ChatButton } from "@/components/chat-panel";
import { commands, events, type ChatChannel, type ChatMessage, type ChatThread, type Task } from "@/lib/bindings";

export const mocked = vi.mocked(commands);
export const mockedEvents = vi.mocked(events, { deep: true });

export function message(id: number, author: ChatMessage["author"], body: string, overrides: Partial<ChatMessage> = {}): ChatMessage {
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
    choices: [],
    changeable: false,
    actionsClosed: null,
    form: null,
    formOf: null,
    choiceOf: null,
    attachments: [],
    ...overrides,
  };
}

export function channel(id: number, name: string, overrides: Partial<ChatChannel> = {}): ChatChannel {
  return { id, name, push: true, createdAt: 1, unread: 0, ...overrides };
}

export function thread(id: number, title: string, overrides: Partial<ChatThread> = {}): ChatThread {
  return {
    id,
    channelId: 1,
    title,
    taskId: null,
    status: "open",
    createdAt: 1,
    closedAt: null,
    awaitingAt: null,
    awaitingQuestion: null,
    statusLine: null,
    statusLineAt: null,
    unread: 0,
    lastMessageAt: null,
    lastMessage: null,
    stickyNoteId: null,
    ...overrides,
  };
}

export function task(id: number, status: Task["status"], refs: string[] = []): Task {
  return { id, title: `Task ${id}`, status, refs, dependsOn: [], timeline: [], notes: [] } as unknown as Task;
}

/** The open tasks the app loads; it loads no finished ones. */
export function serveTasks(tasks: Task[]) {
  mocked.listTasks.mockImplementation(async (filter) => ({
    status: "ok",
    data: filter?.statuses?.includes("done") ? [] : tasks,
  }));
}

export function serve(messages: ChatMessage[], channels = [channel(1, "general")], threads: ChatThread[] = []) {
  mocked.listChat.mockResolvedValue({
    status: "ok",
    data: { agent: { name: "Helper", avatarUrl: null }, messages, hasEarlier: false, typingUntil: null, activity: null },
  });
  mocked.listChatChannels.mockResolvedValue({ status: "ok", data: channels });
  mocked.listChatThreads.mockResolvedValue({ status: "ok", data: threads });
}

/** The chat and its button, as the sidebar shows it from `md` up. */
function OpenableChat({ onShowTask }: { onShowTask: (id: number) => void }) {
  const [open, setOpen] = useState(false);
  const button = useRef<HTMLButtonElement>(null);
  return (
    <>
      <Chat open={open} onOpenChange={setOpen} onShowTask={onShowTask} returnFocus={() => button.current} />
      <ChatButton ref={button} placement="sidebar" open={open} onOpenChange={setOpen} />
    </>
  );
}

export function renderChat(onShowTask: (id: number) => void = () => {}) {
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  render(
    <QueryClientProvider client={queryClient}>
      <OpenableChat onShowTask={onShowTask} />
    </QueryClientProvider>,
  );
  return queryClient;
}

export function setupChatTests() {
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
    mockedEvents.chatActivity.listen.mockResolvedValue(() => {});
    mocked.markChatRead.mockResolvedValue({ status: "ok", data: null });
    serveTasks([]);
  });
}
