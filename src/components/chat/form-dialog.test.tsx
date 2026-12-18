import { act, fireEvent, screen, waitFor, within } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { ChatForm, ChatFormAnswer, ChatFormState, ChatMessage } from "@/lib/bindings";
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

/** Three decisions: the first two suggest an option, the third suggests none. */
const form: ChatForm = {
  title: "Toodo #42",
  items: [
    {
      id: "D1",
      question: "Which database should the server use?",
      details: [
        { label: "Background", text: "Tasks are stored on the owner's machine." },
        { label: "Reason", text: "SQLite needs no service of its own." },
      ],
      options: ["SQLite", "Postgres"],
      recommend: 1,
      allowText: true,
    },
    {
      id: "D2",
      question: "Which port should it listen on?",
      details: [],
      options: ["47616", "8080", "3000"],
      recommend: 2,
      allowText: true,
    },
    {
      id: "D3",
      question: "When should it ship?",
      details: [],
      options: ["This week", "Next month"],
      recommend: null,
      allowText: true,
    },
  ],
};

const choice = (item: string, picked: number): ChatFormAnswer => ({ item, choice: picked, text: null });
const text = (item: string, written: string): ChatFormAnswer => ({ item, choice: null, text: written });

/** The agent's message 1 asking `form`, with what was saved and submitted on it. */
function formMessage(state: Partial<ChatFormState> = {}, overrides: Partial<ChatMessage> = {}): ChatMessage {
  return message(1, "agent", "[Interview] Toodo #42 · 3 decisions", {
    form: { form, draft: [], draftAt: null, submitted: null, ...state },
    ...overrides,
  });
}

/** Opens the chat, then the form's dialog, which its title names. */
async function openForm() {
  fireEvent.click(await screen.findByRole("button", { name: "Open chat" }));
  fireEvent.click(await screen.findByRole("button", { name: "Open" }));
  return screen.findByRole("dialog", { name: "Toodo #42" });
}

/** The review's rows, one for each item, in the form's order. */
function reviewRows(dialog: HTMLElement): string[] {
  return within(within(dialog).getByRole("list", { name: "Review" }))
    .getAllByRole("button")
    .map((row) => row.textContent ?? "");
}

function row(id: number): HTMLElement {
  const found = document.querySelector<HTMLElement>(`[data-message-id="${id}"]`);
  if (found === null) throw new Error(`message ${id} is not shown`);
  return found;
}

describe("a form on the agent's message", () => {
  beforeEach(() => {
    mocked.saveChatFormDraft.mockReset();
    mocked.saveChatFormDraft.mockImplementation(async (_, answers) => ({
      status: "ok",
      data: formMessage({ draft: answers, draftAt: 1700000100 }),
    }));
    mocked.submitChatForm.mockReset();
    mocked.submitChatForm.mockImplementation(async (messageId, answers) => ({
      status: "ok",
      data: message(9, "user", "D1 → 2. Postgres", { formOf: { messageId, answers } }),
    }));
  });

  it("shows as one card with how many items are answered and whether it was submitted or closed", async () => {
    const submitted = [choice("D1", 1), choice("D2", 2), text("D3", "After the release")];
    serve([
      formMessage({ draft: [choice("D1", 2)] }),
      message(2, "agent", "[Interview] Release", {
        form: { form: { ...form, title: "Release" }, draft: submitted, draftAt: 5, submitted: { at: 6, answerId: 3, answers: submitted } },
      }),
      message(3, "user", 'D1 → 1. SQLite\nD2 → 2. 8080\nD3 → "After the release"', {
        formOf: { messageId: 2, answers: submitted },
      }),
      message(4, "agent", "[Interview] Rollout", {
        form: { form: { ...form, title: "Rollout" }, draft: [], draftAt: null, submitted: { at: 6, answerId: 5, answers: submitted } },
        actionsClosed: { at: 7 },
      }),
    ]);
    renderChat();
    fireEvent.click(await screen.findByRole("button", { name: "Open chat" }));

    expect(await screen.findByText("Toodo #42")).toBeInTheDocument();
    expect(within(row(1)).getByText("1 of 3 answered")).toBeInTheDocument();
    // The card takes the place of the message's text.
    expect(screen.queryByText(/\[Interview\]/)).not.toBeInTheDocument();
    expect(within(row(1)).queryByText("Submitted")).not.toBeInTheDocument();
    // A submission counts over a later draft.
    expect(within(row(2)).getByText("3 of 3 answered")).toBeInTheDocument();
    expect(within(row(2)).getByText("Submitted")).toBeInTheDocument();
    expect(within(row(4)).getByText("Closed")).toBeInTheDocument();
    expect(within(row(4)).queryByText("Submitted")).not.toBeInTheDocument();
    expect(screen.getAllByRole("button", { name: "Open" })).toHaveLength(3);

    // The person's submission reads as its text and, like a choice, cannot be deleted.
    fireEvent.contextMenu(within(row(3)).getByText(/D1 → 1\. SQLite/));
    const menu = await screen.findByRole("menu");
    expect(within(menu).getAllByRole("menuitem").map((item) => item.textContent)).toEqual(["Copy", "Copy link"]);
  });

  it("saves the answers as the draft once they rest for a moment, and the rest when it closes", async () => {
    serve([formMessage()]);
    renderChat();
    const dialog = await openForm();
    expect(within(dialog).getByRole("tab", { name: /^Q1/ })).toHaveAttribute("aria-selected", "true");
    expect(within(dialog).getByText("Tasks are stored on the owner's machine.")).toBeInTheDocument();

    vi.useFakeTimers();
    try {
      fireEvent.click(within(dialog).getByRole("radio", { name: /Postgres/ }));
      await act(() => vi.advanceTimersByTimeAsync(599));
      expect(mocked.saveChatFormDraft).not.toHaveBeenCalled();
      await act(() => vi.advanceTimersByTimeAsync(1));
      expect(mocked.saveChatFormDraft).toHaveBeenCalledOnce();
      expect(mocked.saveChatFormDraft).toHaveBeenLastCalledWith(1, [choice("D1", 2)]);
      await act(() => vi.runOnlyPendingTimersAsync());
    } finally {
      vi.useRealTimers();
    }
    expect(within(dialog).getByRole("tab", { name: /^Q1/ })).toHaveAccessibleName(/Answered/);

    // A right-click in the dialog is the dialog's, not the message's.
    const question = within(dialog).getByRole("heading", { name: "Which database should the server use?" });
    expect(fireEvent.contextMenu(question)).toBe(true);
    expect(screen.queryByRole("menu")).not.toBeInTheDocument();

    fireEvent.click(within(dialog).getByRole("button", { name: "Next" }));
    fireEvent.click(within(dialog).getByRole("radio", { name: /3000/ }));
    fireEvent.click(within(dialog).getByRole("button", { name: "Close" }));

    expect(screen.queryByRole("dialog", { name: "Toodo #42" })).not.toBeInTheDocument();
    await waitFor(() => expect(mocked.saveChatFormDraft).toHaveBeenCalledTimes(2));
    expect(mocked.saveChatFormDraft).toHaveBeenLastCalledWith(1, [choice("D1", 2), choice("D2", 3)]);
  });

  it("answers the rest with their suggestions on the review, leaving an item that suggests none", async () => {
    serve([formMessage({ draft: [choice("D1", 2)] })]);
    renderChat();
    const dialog = await openForm();
    // It reopens with the draft, at the first item the draft leaves unanswered.
    expect(within(dialog).getByRole("tab", { name: /^Q2/ })).toHaveAttribute("aria-selected", "true");
    fireEvent.click(within(dialog).getByRole("tab", { name: "Review" }));

    expect(reviewRows(dialog)).toEqual([
      expect.stringContaining("2. Postgres"),
      expect.stringContaining("Not answered"),
      expect.stringContaining("Not answered"),
    ]);
    expect(within(dialog).getByText("2 not answered yet")).toBeInTheDocument();
    expect(within(dialog).getByRole("button", { name: "Submit" })).toHaveAttribute("aria-disabled", "true");

    fireEvent.click(within(dialog).getByRole("button", { name: "Rest as recommended" }));

    // The person's own answer stays.
    expect(reviewRows(dialog)).toEqual([
      expect.stringContaining("2. Postgres"),
      expect.stringContaining("2. 8080"),
      expect.stringContaining("Not answered"),
    ]);
    expect(within(dialog).getByText("1 not answered yet")).toBeInTheDocument();
    expect(within(dialog).getByRole("button", { name: "Submit" })).toHaveAttribute("aria-disabled", "true");
    expect(within(dialog).getByRole("button", { name: "Rest as recommended" })).toHaveAttribute("aria-disabled", "true");

    // A row opens its item.
    fireEvent.click(within(within(dialog).getByRole("list", { name: "Review" })).getAllByRole("button")[2]);
    expect(within(dialog).getByRole("tab", { name: /^Q3/ })).toHaveAttribute("aria-selected", "true");
  });

  it("names each item by its place in the form, Q1 to Q3, in the tabs, the panel and the review", async () => {
    serve([formMessage()]);
    renderChat();
    const dialog = await openForm();

    // An item's tab is named by its place, then by the mark that says whether it is answered.
    const tabs = within(dialog).getAllByRole("tab");
    expect(tabs).toHaveLength(4);
    expect(tabs[0]).toHaveAccessibleName(/^Q1\D/);
    expect(tabs[1]).toHaveAccessibleName(/^Q2\D/);
    expect(tabs[2]).toHaveAccessibleName(/^Q3\D/);
    expect(tabs[3]).toHaveAccessibleName("Review");
    expect(within(dialog).getByRole("tabpanel", { name: "Q1" })).toHaveTextContent(
      "Which database should the server use?",
    );
    fireEvent.click(within(dialog).getByRole("tab", { name: "Review" }));
    expect(reviewRows(dialog)).toEqual([
      expect.stringMatching(/^Q1Which database/),
      expect.stringMatching(/^Q2Which port/),
      expect.stringMatching(/^Q3When should/),
    ]);
    // The agent's ids name the items only in what is sent.
    expect(dialog).not.toHaveTextContent(/D[1-3]/);
  });

  it("submits an answer to every item at once, an option or a text of one's own, and closes", async () => {
    serve([formMessage({ draft: [choice("D1", 2)] })]);
    renderChat();
    const dialog = await openForm();

    // On D2, writing an answer and then choosing an option leaves the option.
    const ownPort = within(dialog).getByRole("textbox", { name: "Write your own" });
    fireEvent.change(ownPort, { target: { value: "Any free port" } });
    fireEvent.click(within(dialog).getByRole("radio", { name: /47616/ }));
    expect(ownPort).toHaveValue("");
    fireEvent.click(within(dialog).getByRole("button", { name: "Next" }));

    // On D3, choosing an option and then writing an answer leaves the answer.
    fireEvent.click(within(dialog).getByRole("radio", { name: /This week/ }));
    fireEvent.change(within(dialog).getByRole("textbox", { name: "Write your own" }), {
      target: { value: "  After the release  " },
    });
    expect(within(dialog).getByRole("radio", { name: /This week/ })).not.toBeChecked();
    fireEvent.click(within(dialog).getByRole("button", { name: "Next" }));

    expect(reviewRows(dialog)).toEqual([
      expect.stringContaining("2. Postgres"),
      expect.stringContaining("1. 47616"),
      expect.stringContaining("“After the release”"),
    ]);
    expect(within(dialog).getByText("Every question is answered.")).toBeInTheDocument();
    fireEvent.click(within(dialog).getByRole("button", { name: "Submit" }));

    await waitFor(() => expect(mocked.submitChatForm).toHaveBeenCalledOnce());
    const [messageId, answers, clientId] = mocked.submitChatForm.mock.calls[0];
    expect(messageId).toBe(1);
    expect(answers).toEqual([choice("D1", 2), choice("D2", 1), text("D3", "After the release")]);
    expect(clientId).toMatch(/^[0-9a-f-]{36}$/);
    await waitFor(() => expect(screen.queryByRole("dialog", { name: "Toodo #42" })).not.toBeInTheDocument());
  });

  it("takes a changed submission as a correction until the agent closes it", async () => {
    const submitted = [choice("D1", 1), choice("D2", 2), choice("D3", 1)];
    serve([formMessage({ draft: submitted, submitted: { at: 1700000050, answerId: 2, answers: submitted } })]);
    renderChat();
    const dialog = await openForm();

    // A submitted form opens at the review, which takes no submission until an answer changes.
    expect(within(dialog).getByRole("tab", { name: "Review" })).toHaveAttribute("aria-selected", "true");
    const note = within(dialog).getByText(/Change an answer and submit again to correct it\./);
    expect(note).toHaveTextContent(/^Submitted .+\. Change an answer/);
    expect(note.querySelector("time")).toHaveAttribute("datetime", new Date(1700000050 * 1000).toISOString());
    expect(within(dialog).getByRole("button", { name: "Submit changes" })).toHaveAttribute("aria-disabled", "true");

    fireEvent.click(within(dialog).getByRole("tab", { name: /^Q3/ }));
    fireEvent.click(within(dialog).getByRole("radio", { name: /Next month/ }));
    fireEvent.click(within(dialog).getByRole("tab", { name: "Review" }));
    fireEvent.click(within(dialog).getByRole("button", { name: "Submit changes" }));

    await waitFor(() => expect(mocked.submitChatForm).toHaveBeenCalledOnce());
    expect(mocked.submitChatForm.mock.calls[0].slice(0, 2)).toEqual([1, [choice("D1", 1), choice("D2", 2), choice("D3", 2)]]);
  });

  it("shows a closed form's submitted answers and takes no change", async () => {
    const submitted = [choice("D1", 1), choice("D2", 2), text("D3", "After the release")];
    serve([
      formMessage(
        { draft: [choice("D1", 2)], submitted: { at: 1700000050, answerId: 2, answers: submitted } },
        { actionsClosed: { at: 1700000060 } },
      ),
    ]);
    renderChat();
    const dialog = await openForm();

    // The submitted answers show, not a later draft.
    expect(within(dialog).getByRole("tab", { name: "Review" })).toHaveAttribute("aria-selected", "true");
    expect(reviewRows(dialog)).toEqual([
      expect.stringContaining("1. SQLite"),
      expect.stringContaining("2. 8080"),
      expect.stringContaining("“After the release”"),
    ]);
    expect(within(dialog).getByText("Closed: the answers can no longer be changed.")).toBeInTheDocument();
    expect(within(dialog).queryByRole("button", { name: /Submit/ })).not.toBeInTheDocument();
    expect(within(dialog).queryByRole("button", { name: "Rest as recommended" })).not.toBeInTheDocument();

    fireEvent.click(within(dialog).getByRole("tab", { name: /^Q1/ }));
    const radios = within(dialog).getAllByRole("radio");
    expect(radios).toHaveLength(2);
    for (const radio of radios) expect(radio).toBeDisabled();
    expect(within(dialog).getByRole("radio", { name: /SQLite/ })).toBeChecked();
    // An option answered, the text field is left out.
    expect(within(dialog).queryByRole("textbox")).not.toBeInTheDocument();

    fireEvent.click(within(dialog).getByRole("tab", { name: /^Q3/ }));
    expect(within(dialog).getByRole("textbox", { name: "Write your own" })).toHaveAttribute("readonly");
    expect(within(dialog).getByRole("textbox", { name: "Write your own" })).toHaveValue("After the release");

    fireEvent.click(within(dialog).getByRole("button", { name: "Close" }));
    expect(screen.queryByRole("dialog", { name: "Toodo #42" })).not.toBeInTheDocument();
    expect(mocked.saveChatFormDraft).not.toHaveBeenCalled();
  });
});
