import { fireEvent, screen, waitFor, within } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import { REQUEST_TAG } from "@/components/chat/decision-panel";
import { receipt } from "@/components/chat/messages";
import { message, mocked, renderChat, serve, setupChatTests } from "@/components/chat/test-fixtures";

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
    updateChatThread: vi.fn(),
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
    expect(within(card).getByRole("tabpanel", { name: "Q1" })).toHaveTextContent("When should it ship?");
    expect(within(card).queryByRole("button", { name: "Message actions" })).not.toBeInTheDocument();
  });
});
