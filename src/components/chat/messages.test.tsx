import { fireEvent, screen, waitFor, within } from "@testing-library/react";
import { describe, expect, it, onTestFinished, vi } from "vitest";
import { REQUEST_TAG } from "@/components/chat/decision-panel";
import { receipt } from "@/components/chat/messages";
import { message, mocked, renderChat, serve, setupChatTests } from "@/components/chat/test-fixtures";
import type { ChatMessage } from "@/lib/bindings";
import { en } from "@/locales/en";

vi.mock("@/web/session", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/web/session")>()),
  apiRequest: vi.fn(async (path: string) => new Response(path)),
}));

vi.mock("@/lib/bindings", () => ({
  commands: {
    listChat: vi.fn(),
    sendChatMessage: vi.fn(),
    chooseChatAction: vi.fn(),
    saveChatFormDraft: vi.fn(),
    submitChatForm: vi.fn(),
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

function row(id: number): HTMLElement {
  const found = document.querySelector<HTMLElement>(`[data-message-id="${id}"]`);
  if (found === null) throw new Error(`message ${id} is not shown`);
  return found;
}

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

describe("Dori's cards in the chat", () => {
  it("shows a decision as the decision panel without a menu, answering with the card's key", async () => {
    serve([
      message(1, "agent", "Which cache should the server use?\n\n1. Redis\n2. Memcached", {
        actions: [
          { key: "d487:1", label: "1. Redis", style: "primary" },
          { key: "d487:2", label: "2. Memcached" },
        ],
        changeable: true,
      }),
      message(2, "agent", "Merged the cache change."),
    ]);
    mocked.chooseChatAction.mockResolvedValue({
      status: "ok",
      data: message(3, "user", "2. Memcached", { choiceOf: { messageId: 1, key: "d487:2" } }),
    });
    renderChat();
    fireEvent.click(await screen.findByRole("button", { name: "Open chat" }));

    await screen.findByText("Which cache should the server use?");
    const card = row(1);
    expect(within(card).getByText("Decision")).toBeInTheDocument();
    // The options show once, as the panel's choices, rather than as the card's list and buttons.
    expect(within(card).getByRole("radio", { name: /Redis/ })).toBeInTheDocument();
    expect(within(card).queryByRole("group", { name: "Choices" })).not.toBeInTheDocument();
    expect(within(card).queryByRole("button", { name: "Message actions" })).not.toBeInTheDocument();
    expect(fireEvent.contextMenu(card)).toBe(true);
    expect(screen.queryByRole("menu")).not.toBeInTheDocument();

    fireEvent.click(within(card).getByRole("radio", { name: /Memcached/ }));
    fireEvent.click(within(card).getByRole("button", { name: "Answer" }));
    await waitFor(() => expect(mocked.chooseChatAction).toHaveBeenCalledOnce());
    const [messageId, key, clientId] = mocked.chooseChatAction.mock.calls[0];
    expect([messageId, key]).toEqual([1, "d487:2"]);
    expect(clientId).toMatch(/^[0-9a-f-]{36}$/);
  });

  it("keeps the menu, with Copy and Copy link, on a plain message of the agent", async () => {
    serve([message(2, "agent", "Merged the cache change.")]);
    renderChat();
    fireEvent.click(await screen.findByRole("button", { name: "Open chat" }));
    await screen.findByText("Merged the cache change.");

    fireEvent.click(within(row(2)).getByRole("button", { name: "Message actions" }));
    const menu = await screen.findByRole("menu");
    expect(within(menu).getAllByRole("menuitem").map((item) => item.textContent)).toEqual(["Copy", "Copy link"]);
  });

  it("shows a request's text under its heading without a menu", async () => {
    serve([message(1, "agent", `[${REQUEST_TAG} d3] Which region should the server run in?`)]);
    renderChat();
    fireEvent.click(await screen.findByRole("button", { name: "Open chat" }));

    await screen.findByText(/Which region should the server run in\?/);
    expect(within(row(1)).getByText("Request")).toBeInTheDocument();
    expect(within(row(1)).queryByRole("button", { name: "Message actions" })).not.toBeInTheDocument();
  });

  it("shows a form's questions in place, without a menu", async () => {
    serve([
      message(1, "agent", "[Interview] Release", {
        form: {
          form: {
            title: "Release",
            items: [{ id: "A", question: "When should it ship?", details: [], options: ["Today"], recommend: null, allowText: false }],
          },
          draft: [],
          draftAt: null,
          submitted: null,
        },
      }),
    ]);
    renderChat();
    fireEvent.click(await screen.findByRole("button", { name: "Open chat" }));

    await screen.findByText("Release");
    const card = row(1);
    expect(within(card).getByText("Request")).toBeInTheDocument();
    expect(within(card).getByRole("tablist", { name: "Questions" })).toBeInTheDocument();
    expect(within(card).getByRole("tabpanel", { name: "1/1" })).toHaveTextContent("When should it ship?");
    expect(within(card).queryByRole("button", { name: "Message actions" })).not.toBeInTheDocument();
  });

  it("shows a form's photos once, above its title on every tab, and its other files under it", async () => {
    // jsdom has no object URLs.
    URL.createObjectURL = () => `blob:${crypto.randomUUID()}`;
    onTestFinished(() => void Reflect.deleteProperty(URL, "createObjectURL"));
    serve([
      message(1, "agent", "[Interview] New header", {
        form: {
          form: {
            title: "New header",
            items: [{ id: "A", question: "Ship it?", details: [], options: ["Approve", "Reject"], recommend: null, allowText: false }],
          },
          draft: [],
          draftAt: null,
          submitted: null,
        },
        attachments: [
          { id: 1, name: "header.png", contentType: "image/png", size: 2048 },
          { id: 2, name: "notes.pdf", contentType: "application/pdf", size: 2048 },
        ],
      }),
    ]);
    renderChat();
    fireEvent.click(await screen.findByRole("button", { name: "Open chat" }));

    await screen.findByText("New header");
    const card = row(1);
    const photos = await within(card).findAllByRole("button", { name: "header.png" });
    // Once, in the card: not again in a bubble of its own under the form's buttons.
    expect(photos).toHaveLength(1);
    const [photo] = photos;
    // Before the form's title, so the person sees it before answering.
    const title = within(card).getByText("New header");
    expect(photo.compareDocumentPosition(title) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    const files = within(card).getByRole("list", { name: "Attachments" });
    expect(within(files).getByRole("button", { name: /notes\.pdf/ })).toBeInTheDocument();

    // It stays in view on the review too.
    fireEvent.click(within(card).getByRole("tab", { name: "Review" }));
    expect(within(card).getByRole("tabpanel", { name: "Review" })).toBeInTheDocument();
    expect(photo).toBeInTheDocument();
  });
});

/** Dori's closed decision card `id`, which asks decision `d<id>` which cache `what` should use. */
function closedDecision(id: number, what: string, overrides: Partial<ChatMessage> = {}): ChatMessage {
  return message(id, "agent", `Which cache should ${what} use?\n\n1. Redis\n2. Memcached`, {
    actions: [
      { key: `d${id}:1`, label: "1. Redis", style: "primary" },
      { key: `d${id}:2`, label: "2. Memcached" },
    ],
    actionsClosed: { at: 1700000040 + id },
    ...overrides,
  });
}

describe("a decision the lead settled itself", () => {
  async function showChat() {
    renderChat();
    fireEvent.click(await screen.findByRole("button", { name: "Open chat" }));
    await screen.findByText("Which cache should the server use?");
  }

  it("shows the lead's option chosen read only, marked as the lead's, with its answer to the lane", async () => {
    serve([
      closedDecision(1, "the server", {
        decided: { key: "d1:2", note: "Use **Memcached**: the server already runs it." },
      }),
      // An answer in words alone chooses no option.
      closedDecision(2, "the worker", { decided: { key: null, note: "Neither: the worker keeps no cache." } }),
    ]);
    await showChat();

    const chose = row(1);
    expect(within(chose).getByRole("radio", { name: /Memcached/ })).toBeChecked();
    expect(within(chose).getByRole("radio", { name: /Redis/ })).not.toBeChecked();
    for (const radio of within(chose).getAllByRole("radio")) expect(radio).toBeDisabled();
    expect(within(chose).queryByRole("button", { name: "Answer" })).not.toBeInTheDocument();
    expect(within(chose).getByText(en.chat.decidedByLead)).toBeInTheDocument();
    expect(within(chose).getByRole("term")).toHaveTextContent(en.chat.leadAnswer);
    // The answer shows as Markdown, as the card's text does.
    expect(within(chose).getByRole("definition")).toHaveTextContent("Use Memcached: the server already runs it.");
    expect(within(chose).getByText("Memcached", { selector: "strong" })).toBeInTheDocument();

    const wrote = row(2);
    for (const radio of within(wrote).getAllByRole("radio")) expect(radio).not.toBeChecked();
    expect(within(wrote).getByText(en.chat.decidedByLead)).toBeInTheDocument();
    expect(within(wrote).getByRole("definition")).toHaveTextContent("Neither: the worker keeps no cache.");
  });

  it("shows the owner's choice and nothing of the lead's when the owner chose first", async () => {
    const choice = { key: "d1:1", at: 1700000030, choiceId: 3 };
    serve([
      closedDecision(1, "the server", {
        chosen: choice,
        choices: [choice],
        decided: { key: "d1:2", note: "Use Memcached." },
      }),
    ]);
    await showChat();

    const card = row(1);
    expect(within(card).getByRole("radio", { name: /Redis/ })).toBeChecked();
    expect(within(card).getByRole("radio", { name: /Memcached/ })).not.toBeChecked();
    expect(within(card).queryByText(en.chat.decidedByLead)).not.toBeInTheDocument();
    expect(within(card).queryByText(en.chat.leadAnswer)).not.toBeInTheDocument();
    expect(within(card).queryByText("Use Memcached.")).not.toBeInTheDocument();
    expect(within(card).getByText(en.chat.choiceApplied)).toBeInTheDocument();
  });

  it("shows a closed card the lead did not settle as before, from this server or an older one", async () => {
    serve([
      closedDecision(1, "the server", { decided: null }),
      // An older server sends no `decided` at all.
      closedDecision(2, "the worker"),
    ]);
    await showChat();

    for (const card of [row(1), row(2)]) {
      for (const radio of within(card).getAllByRole("radio")) {
        expect(radio).not.toBeChecked();
        expect(radio).toBeDisabled();
      }
      expect(within(card).queryByText(en.chat.decidedByLead)).not.toBeInTheDocument();
      expect(within(card).queryByText(en.chat.leadAnswer)).not.toBeInTheDocument();
      expect(within(card).getByText(en.chat.choiceApplied)).toBeInTheDocument();
    }
  });
});
