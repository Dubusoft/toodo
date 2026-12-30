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
    dismissChatForm: vi.fn(),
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

/** The description of D1's first option, SQLite. */
const sqliteNote = "One file beside the server, with no service to run.";

/** `form` with a description under D1's first option only: its second has none, and D2 and D3 give none. */
const described: ChatForm = {
  ...form,
  items: [{ ...form.items[0], optionDescriptions: [sqliteNote, null] }, ...form.items.slice(1)],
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

/** Opens the chat, which shows the form of message 1 in place, under the form's title. */
async function showForm() {
  fireEvent.click(await screen.findByRole("button", { name: "Open chat" }));
  await screen.findByText("Toodo #42");
  return row(1);
}

/** The review's rows, one for each item, in the form's order. */
function reviewRows(card: HTMLElement): string[] {
  return within(within(card).getByRole("list", { name: "Review" }))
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
    mocked.submitChatForm.mockImplementation(async (messageId, answers, _, note) => ({
      status: "ok",
      data: message(9, "user", "D1 → 2. Postgres", { formOf: { messageId, answers, note } }),
    }));
    mocked.dismissChatForm.mockReset();
    mocked.dismissChatForm.mockImplementation(async (messageId) => ({
      status: "ok",
      data: message(9, "user", "Closed the form without answering.", { formOf: { messageId, answers: [], note: null } }),
    }));
  });

  it("shows in place of the message, without its menu, with how many items are answered and whether it was submitted or closed", async () => {
    const submitted = [choice("D1", 1), choice("D2", 2), text("D3", "After the release")];
    serve([
      formMessage({ draft: [choice("D1", 2)] }),
      message(2, "agent", "[Interview] Release", {
        form: { form: { ...form, title: "Release" }, draft: submitted, draftAt: 5, submitted: { at: 6, answerId: 3, answers: submitted, note: null } },
      }),
      message(3, "user", 'D1 → 1. SQLite\nD2 → 2. 8080\nD3 → "After the release"', {
        formOf: { messageId: 2, answers: submitted, note: null },
      }),
      message(4, "agent", "[Interview] Rollout", {
        form: { form: { ...form, title: "Rollout" }, draft: [], draftAt: null, submitted: { at: 6, answerId: 5, answers: submitted, note: null } },
        actionsClosed: { at: 7 },
      }),
    ]);
    renderChat();
    fireEvent.click(await screen.findByRole("button", { name: "Open chat" }));

    expect(await screen.findByText("Toodo #42")).toBeInTheDocument();
    expect(within(row(1)).getByText("1 of 3 answered")).toBeInTheDocument();
    // The card takes the place of the message's text.
    expect(screen.queryByText(/\[Interview\]/)).not.toBeInTheDocument();
    expect(within(row(1)).queryByText(/^Submitted/)).not.toBeInTheDocument();
    // A submission counts over a later draft.
    expect(within(row(2)).getByText("3 of 3 answered")).toBeInTheDocument();
    expect(within(row(2)).getByText(/change an answer and submit again to correct it\./)).toHaveTextContent(/^Submitted /);
    expect(within(row(4)).getByText("Closed: the answers can no longer be changed.")).toBeInTheDocument();
    expect(within(row(4)).queryByText(/^Submitted/)).not.toBeInTheDocument();
    // Each form shows its questions in place; none opens a dialog, and a form's message has no menu.
    expect(screen.getAllByRole("tablist", { name: "Questions" })).toHaveLength(3);
    expect(screen.queryByRole("button", { name: "Open" })).not.toBeInTheDocument();
    for (const id of [1, 2, 4]) {
      expect(within(row(id)).queryByRole("button", { name: "Message actions" })).not.toBeInTheDocument();
    }

    // The stored answer has no bubble; its form card shows the submission.
    expect(screen.queryByText(/D1 → 1\. SQLite/)).not.toBeInTheDocument();
  });

  it("saves the answers as the draft once they rest for a moment, and the rest when it goes", async () => {
    serve([formMessage()]);
    renderChat();
    const card = await showForm();
    expect(within(card).getByRole("tab", { name: /^1\/\d/ })).toHaveAttribute("aria-selected", "true");
    expect(within(card).getByText("Tasks are stored on the owner's machine.")).toBeInTheDocument();

    vi.useFakeTimers();
    try {
      fireEvent.click(within(card).getByRole("radio", { name: /Postgres/ }));
      await act(() => vi.advanceTimersByTimeAsync(599));
      expect(mocked.saveChatFormDraft).not.toHaveBeenCalled();
      await act(() => vi.advanceTimersByTimeAsync(1));
      expect(mocked.saveChatFormDraft).toHaveBeenCalledOnce();
      expect(mocked.saveChatFormDraft).toHaveBeenLastCalledWith(1, [choice("D1", 2)]);
      await act(() => vi.runOnlyPendingTimersAsync());
    } finally {
      vi.useRealTimers();
    }
    expect(within(card).getByRole("tab", { name: /^1\/\d/ })).toHaveAccessibleName(/Answered/);

    // A right-click on the form opens no message menu.
    const question = within(card).getByRole("heading", { name: "Which database should the server use?" });
    expect(fireEvent.contextMenu(question)).toBe(true);
    expect(screen.queryByRole("menu")).not.toBeInTheDocument();

    fireEvent.click(within(card).getByRole("button", { name: "Next" }));
    fireEvent.click(within(card).getByRole("radio", { name: /3000/ }));
    // Closing the chat takes the form away, which saves the answers the delay still holds.
    fireEvent.click(screen.getByRole("button", { name: "Close chat", expanded: true }));

    expect(screen.queryByText("Toodo #42")).not.toBeInTheDocument();
    await waitFor(() => expect(mocked.saveChatFormDraft).toHaveBeenCalledTimes(2));
    expect(mocked.saveChatFormDraft).toHaveBeenLastCalledWith(1, [choice("D1", 2), choice("D2", 3)]);
  });

  it("answers the rest with their suggestions on the review, leaving an item that suggests none", async () => {
    serve([formMessage({ draft: [choice("D1", 2)] })]);
    renderChat();
    const card = await showForm();
    // It opens with the draft, at the first item the draft leaves unanswered.
    expect(within(card).getByRole("tab", { name: /^2\/\d/ })).toHaveAttribute("aria-selected", "true");
    fireEvent.click(within(card).getByRole("tab", { name: "Review" }));

    expect(reviewRows(card)).toEqual([
      expect.stringContaining("2. Postgres"),
      expect.stringContaining("Not answered"),
      expect.stringContaining("Not answered"),
    ]);
    expect(within(card).getByText("2 not answered yet")).toBeInTheDocument();
    expect(within(card).getByRole("button", { name: "Submit" })).toHaveAttribute("aria-disabled", "true");

    fireEvent.click(within(card).getByRole("button", { name: "Rest as recommended" }));

    // The person's own answer stays.
    expect(reviewRows(card)).toEqual([
      expect.stringContaining("2. Postgres"),
      expect.stringContaining("2. 8080"),
      expect.stringContaining("Not answered"),
    ]);
    expect(within(card).getByText("1 not answered yet")).toBeInTheDocument();
    expect(within(card).getByRole("button", { name: "Submit" })).toHaveAttribute("aria-disabled", "true");
    expect(within(card).getByRole("button", { name: "Rest as recommended" })).toHaveAttribute("aria-disabled", "true");

    // A row opens its item.
    fireEvent.click(within(within(card).getByRole("list", { name: "Review" })).getAllByRole("button")[2]);
    expect(within(card).getByRole("tab", { name: /^3\/\d/ })).toHaveAttribute("aria-selected", "true");
  });

  it("names each item by its place in the form, 1/3 to 3/3, in the tabs, the panel and the review", async () => {
    serve([formMessage()]);
    renderChat();
    const card = await showForm();

    // An item's tab is named by its place, then by the mark that says whether it is answered.
    const tabs = within(card).getAllByRole("tab");
    expect(tabs).toHaveLength(4);
    expect(tabs[0]).toHaveAccessibleName(/^1\/3\D/);
    expect(tabs[1]).toHaveAccessibleName(/^2\/3\D/);
    expect(tabs[2]).toHaveAccessibleName(/^3\/3\D/);
    expect(tabs[3]).toHaveAccessibleName("Review");
    expect(within(card).getByRole("tabpanel", { name: "1/3" })).toHaveTextContent(
      "Which database should the server use?",
    );
    fireEvent.click(within(card).getByRole("tab", { name: "Review" }));
    expect(reviewRows(card)).toEqual([
      expect.stringMatching(/^1\/3Which database/),
      expect.stringMatching(/^2\/3Which port/),
      expect.stringMatching(/^3\/3When should/),
    ]);
    // The agent's ids name the items only in what is sent.
    expect(card).not.toHaveTextContent(/D[1-3]/);
  });

  it("submits an answer to every item at once, an option or a text of one's own, and stays at the review", async () => {
    serve([formMessage({ draft: [choice("D1", 2)] })]);
    renderChat();
    const card = await showForm();

    // On D2, writing an answer and then choosing an option leaves the option.
    const ownPort = within(card).getByRole("textbox", { name: "Write your own" });
    fireEvent.change(ownPort, { target: { value: "Any free port" } });
    fireEvent.click(within(card).getByRole("radio", { name: /47616/ }));
    expect(ownPort).toHaveValue("");
    fireEvent.click(within(card).getByRole("button", { name: "Next" }));

    // On D3, choosing an option and then writing an answer leaves the answer.
    fireEvent.click(within(card).getByRole("radio", { name: /This week/ }));
    fireEvent.change(within(card).getByRole("textbox", { name: "Write your own" }), {
      target: { value: "  After the release  " },
    });
    expect(within(card).getByRole("radio", { name: /This week/ })).not.toBeChecked();
    fireEvent.click(within(card).getByRole("button", { name: "Next" }));

    expect(reviewRows(card)).toEqual([
      expect.stringContaining("2. Postgres"),
      expect.stringContaining("1. 47616"),
      expect.stringContaining("“After the release”"),
    ]);
    expect(within(card).getByText("Every question is answered.")).toBeInTheDocument();
    fireEvent.click(within(card).getByRole("button", { name: "Submit" }));

    await waitFor(() => expect(mocked.submitChatForm).toHaveBeenCalledOnce());
    const [messageId, answers, clientId, note] = mocked.submitChatForm.mock.calls[0];
    expect(messageId).toBe(1);
    expect(answers).toEqual([choice("D1", 2), choice("D2", 1), text("D3", "After the release")]);
    expect(clientId).toMatch(/^[0-9a-f-]{36}$/);
    // No note was written, so none is sent.
    expect(note).toBeNull();
    expect(within(card).getByRole("tab", { name: "Review" })).toHaveAttribute("aria-selected", "true");
  });

  it("asks an item with no options for a text only, without an option list, and submits the text", async () => {
    const ask: ChatForm = {
      title: "Lane question",
      items: [{ id: "Q1", question: "What should the lane call it?", details: [], options: [], recommend: null, allowText: true }],
    };
    serve([
      message(1, "agent", "[Questions] Lane question", {
        form: { form: ask, draft: [], draftAt: null, submitted: null },
      }),
    ]);
    renderChat();
    fireEvent.click(await screen.findByRole("button", { name: "Open chat" }));
    await screen.findByText("Lane question");
    const card = row(1);

    expect(within(card).getByRole("heading", { name: "What should the lane call it?" })).toBeInTheDocument();
    expect(within(card).queryByRole("radiogroup")).not.toBeInTheDocument();
    expect(within(card).queryByRole("radio")).not.toBeInTheDocument();
    fireEvent.change(within(card).getByRole("textbox", { name: "Write your own" }), { target: { value: "Ledger" } });
    fireEvent.click(within(card).getByRole("button", { name: "Next" }));
    expect(reviewRows(card)).toEqual([expect.stringContaining("“Ledger”")]);
    fireEvent.click(within(card).getByRole("button", { name: "Submit" }));

    await waitFor(() => expect(mocked.submitChatForm).toHaveBeenCalledOnce());
    expect(mocked.submitChatForm.mock.calls[0].slice(0, 2)).toEqual([1, [text("Q1", "Ledger")]]);
  });

  it("takes a changed submission as a correction until the agent closes it", async () => {
    const submitted = [choice("D1", 1), choice("D2", 2), choice("D3", 1)];
    serve([formMessage({ draft: submitted, submitted: { at: 1700000050, answerId: 2, answers: submitted, note: null } })]);
    renderChat();
    const card = await showForm();

    // A submitted form opens at the review, which takes no submission until an answer changes.
    expect(within(card).getByRole("tab", { name: "Review" })).toHaveAttribute("aria-selected", "true");
    const note = within(card).getByText(/change an answer and submit again to correct it\./);
    expect(note).toHaveTextContent(/^Submitted .+\. The form closes once the agent takes the answers/);
    expect(note.querySelector("time")).toHaveAttribute("datetime", new Date(1700000050 * 1000).toISOString());
    expect(within(card).getByRole("button", { name: "Submitted" })).toHaveAttribute("aria-disabled", "true");

    fireEvent.click(within(card).getByRole("tab", { name: /^3\/\d/ }));
    fireEvent.click(within(card).getByRole("radio", { name: /Next month/ }));
    fireEvent.click(within(card).getByRole("tab", { name: "Review" }));
    fireEvent.click(within(card).getByRole("button", { name: "Submit changes" }));

    await waitFor(() => expect(mocked.submitChatForm).toHaveBeenCalledOnce());
    expect(mocked.submitChatForm.mock.calls[0].slice(0, 2)).toEqual([1, [choice("D1", 1), choice("D2", 2), choice("D3", 2)]]);
  });

  it("tells a submitted, still open form that it closes once the agent takes the answers", async () => {
    const submitted = [choice("D1", 1), choice("D2", 2), choice("D3", 1)];
    serve([formMessage({ draft: submitted, submitted: { at: 1700000050, answerId: 2, answers: submitted, note: null } })]);
    renderChat();
    const card = await showForm();

    expect(within(card).getByRole("button", { name: "Submitted" })).toHaveAttribute("aria-disabled", "true");
    expect(within(card).getByText(/until then, change an answer and submit again to correct it\./)).toHaveTextContent(
      /^Submitted .+\. The form closes once the agent takes the answers; until then,/,
    );

    fireEvent.click(within(card).getByRole("tab", { name: /^3\/\d/ }));
    fireEvent.click(within(card).getByRole("radio", { name: /Next month/ }));
    fireEvent.click(within(card).getByRole("tab", { name: "Review" }));
    expect(within(card).getByRole("button", { name: "Submit changes" })).not.toHaveAttribute("aria-disabled", "true");
  });

  it("sends a note added at the review with the answers, trimmed, and keeps it out of the draft", async () => {
    const answered = [choice("D1", 1), choice("D2", 2), choice("D3", 1)];
    serve([formMessage({ draft: answered })]);
    renderChat();
    const card = await showForm();

    // Every item answered, the form opens at its review, where the note is optional and starts empty.
    expect(within(card).getByRole("tab", { name: "Review" })).toHaveAttribute("aria-selected", "true");
    const note = within(card).getByRole("textbox", { name: "Add a note" });
    expect(note).toHaveValue("");
    expect(note).toHaveAccessibleDescription("Optional. Sent with your answers.");
    expect(note).toHaveAttribute("maxlength", "1000");

    vi.useFakeTimers();
    try {
      fireEvent.change(note, { target: { value: "  Ask me before the migration.  " } });
      await act(() => vi.advanceTimersByTimeAsync(600));
    } finally {
      vi.useRealTimers();
    }
    // The note is no part of the draft, so writing it saves none.
    expect(mocked.saveChatFormDraft).not.toHaveBeenCalled();

    fireEvent.click(within(card).getByRole("button", { name: "Submit" }));
    await waitFor(() => expect(mocked.submitChatForm).toHaveBeenCalledOnce());
    expect(mocked.submitChatForm.mock.calls[0]).toEqual([1, answered, expect.any(String), "Ask me before the migration."]);
  });

  it("takes a note changed alone as a correction, each note a submission of its own", async () => {
    const submitted = [choice("D1", 1), choice("D2", 2), choice("D3", 1)];
    const stored = (note: string | null) =>
      formMessage({ draft: submitted, submitted: { at: 1700000050, answerId: 2, answers: submitted, note } });
    serve([stored("Keep the old port.")]);
    renderChat();
    const card = await showForm();
    const noteField = () => within(card).getByRole("textbox", { name: "Add a note" });
    // The button reads "Submitted" while the note and answers are those submitted, "Submit changes" once either changes.
    const submitChanges = () => within(card).getByRole("button", { name: /^Submit(ted| changes)$/ });

    // The review opens with the submitted note, and takes no submission until the note or an answer changes.
    expect(noteField()).toHaveValue("Keep the old port.");
    expect(submitChanges()).toHaveAttribute("aria-disabled", "true");
    fireEvent.change(noteField(), { target: { value: "Move to 8080 after all." } });
    expect(submitChanges()).not.toHaveAttribute("aria-disabled", "true");

    // Once the server holds the new note, the form takes no submission until the note changes again.
    serve([stored("Move to 8080 after all.")]);
    fireEvent.click(submitChanges());
    await waitFor(() => expect(submitChanges()).toHaveAttribute("aria-disabled", "true"));
    fireEvent.change(noteField(), { target: { value: "   " } });
    fireEvent.click(submitChanges());

    // A blank note is sent as none, and each note made a submission with an id of its own.
    await waitFor(() => expect(mocked.submitChatForm).toHaveBeenCalledTimes(2));
    const [first, second] = mocked.submitChatForm.mock.calls;
    expect(first).toEqual([1, submitted, expect.any(String), "Move to 8080 after all."]);
    expect(second).toEqual([1, submitted, expect.any(String), null]);
    expect(second[2]).not.toBe(first[2]);
  });

  it("submits a one-time value without saving it as a draft, and says a closed form no longer has it", async () => {
    const ask: ChatForm = {
      ...form,
      items: [
        { id: "Q1", question: "Which code did your phone get?", details: [], options: [], recommend: null, allowText: true, oneTime: true },
      ],
    };
    const erased = [text("Q1", "")];
    serve([
      formMessage({ form: ask }),
      message(3, "agent", "Earlier", {
        form: { form: ask, draft: [], draftAt: null, submitted: { at: 1700000050, answerId: 2, answers: erased, note: null } },
        actionsClosed: { at: 1700000060 },
      }),
    ]);
    renderChat();
    fireEvent.click(await screen.findByRole("button", { name: "Open chat" }));
    await screen.findAllByText("Toodo #42");
    const card = row(1);
    const field = within(card).getByRole("textbox", { name: "Write your own" });
    expect(field).toHaveAccessibleDescription(/^Used once and not kept/);

    vi.useFakeTimers();
    try {
      fireEvent.change(field, { target: { value: "493 027" } });
      await act(() => vi.advanceTimersByTimeAsync(600));
    } finally {
      vi.useRealTimers();
    }
    expect(mocked.saveChatFormDraft).not.toHaveBeenCalled();
    fireEvent.click(within(card).getByRole("button", { name: "Next" }));
    fireEvent.click(within(card).getByRole("button", { name: "Submit" }));
    await waitFor(() => expect(mocked.submitChatForm).toHaveBeenCalledOnce());
    expect(mocked.submitChatForm.mock.calls[0]).toEqual([1, [text("Q1", "493 027")], expect.any(String), null]);

    expect(within(row(3)).getByText("One-time value, not kept")).toBeInTheDocument();
    expect(within(row(3)).queryByText("Not answered")).not.toBeInTheDocument();
  });

  it("shows a closed form's submitted answers and takes no change", async () => {
    const submitted = [choice("D1", 1), choice("D2", 2), text("D3", "After the release")];
    serve([
      formMessage(
        { draft: [choice("D1", 2)], submitted: { at: 1700000050, answerId: 2, answers: submitted, note: null } },
        { actionsClosed: { at: 1700000060 } },
      ),
    ]);
    renderChat();
    const card = await showForm();

    // The submitted answers show, not a later draft.
    expect(within(card).getByRole("tab", { name: "Review" })).toHaveAttribute("aria-selected", "true");
    expect(reviewRows(card)).toEqual([
      expect.stringContaining("1. SQLite"),
      expect.stringContaining("2. 8080"),
      expect.stringContaining("“After the release”"),
    ]);
    expect(within(card).getByText("Closed: the answers can no longer be changed.")).toBeInTheDocument();
    expect(within(card).queryByRole("button", { name: /Submit/ })).not.toBeInTheDocument();
    expect(within(card).queryByRole("button", { name: "Rest as recommended" })).not.toBeInTheDocument();
    // Submitted without a note, it shows no note field.
    expect(within(card).queryByRole("textbox", { name: "Add a note" })).not.toBeInTheDocument();

    fireEvent.click(within(card).getByRole("tab", { name: /^1\/\d/ }));
    const radios = within(card).getAllByRole("radio");
    expect(radios).toHaveLength(2);
    for (const radio of radios) expect(radio).toBeDisabled();
    expect(within(card).getByRole("radio", { name: /SQLite/ })).toBeChecked();
    // An option answered, the text field is left out.
    expect(within(card).queryByRole("textbox")).not.toBeInTheDocument();

    fireEvent.click(within(card).getByRole("tab", { name: /^3\/\d/ }));
    expect(within(card).getByRole("textbox", { name: "Write your own" })).toHaveAttribute("readonly");
    expect(within(card).getByRole("textbox", { name: "Write your own" })).toHaveValue("After the release");

    fireEvent.click(screen.getByRole("button", { name: "Close chat", expanded: true }));
    expect(screen.queryByText("Toodo #42")).not.toBeInTheDocument();
    expect(mocked.saveChatFormDraft).not.toHaveBeenCalled();
  });

  it("shows a closed form's submitted note read-only, without saying it goes with the answers", async () => {
    const submitted = [choice("D1", 1), choice("D2", 2), choice("D3", 1)];
    serve([
      formMessage(
        { draft: submitted, submitted: { at: 1700000050, answerId: 2, answers: submitted, note: "Ship it after the release." } },
        { actionsClosed: { at: 1700000060 } },
      ),
    ]);
    renderChat();
    const card = await showForm();

    const note = within(card).getByRole("textbox", { name: "Add a note" });
    expect(note).toHaveAttribute("readonly");
    expect(note).toHaveValue("Ship it after the release.");
    expect(note).not.toHaveAccessibleDescription();
  });

  it("closes without answering from every tab, keeping the closing's id on a retry, then shows its review", async () => {
    serve([formMessage({ draft: [choice("D1", 2)] })]);
    renderChat();
    const card = await showForm();
    const close = () => within(card).getByRole("button", { name: "Close without answering" });
    // It opens at 2/3, the first item not answered; the review and every other item offer it too.
    expect(close()).toBeInTheDocument();
    fireEvent.click(within(card).getByRole("tab", { name: "Review" }));
    expect(close()).toBeInTheDocument();
    fireEvent.click(within(card).getByRole("tab", { name: /^1\/\d/ }));

    mocked.dismissChatForm.mockResolvedValueOnce({
      status: "error",
      error: { code: "internal", kind: "internal", message: "the server could not answer" },
    });
    fireEvent.click(close());
    expect(await within(card).findByRole("alert")).toHaveTextContent(
      "The form could not be closed: the server could not answer",
    );

    // The retry closes it: the server now serves the form closed, with a submission that answers nothing.
    serve([
      formMessage(
        { draft: [choice("D1", 2)], submitted: { at: 1700000070, answerId: 9, answers: [], note: null } },
        { actionsClosed: { at: 1700000070 } },
      ),
    ]);
    fireEvent.click(close());
    await waitFor(() => expect(mocked.dismissChatForm).toHaveBeenCalledTimes(2));
    const [first, retry] = mocked.dismissChatForm.mock.calls;
    expect(first[0]).toBe(1);
    expect(first[1]).toMatch(/^[0-9a-f-]{36}$/);
    expect(retry).toEqual(first);
    expect(await within(card).findByText("Closed without answering.")).toBeInTheDocument();
    expect(within(card).getByRole("tab", { name: "Review" })).toHaveAttribute("aria-selected", "true");
    expect(within(card).queryByRole("button", { name: "Close without answering" })).not.toBeInTheDocument();
    expect(within(card).queryByRole("alert")).not.toBeInTheDocument();
    expect(mocked.saveChatFormDraft).not.toHaveBeenCalled();
  });

  it("shows the agent's notice as plain text on every tab while the form takes answers", async () => {
    serve([formMessage({ notice: "The lane went on **without** an answer." })]);
    renderChat();
    const card = await showForm();

    for (const tab of within(card).getAllByRole("tab")) {
      fireEvent.click(tab);
      const notice = within(card).getByText("The lane went on **without** an answer.");
      expect(notice.closest("[role=status]")).toBeInTheDocument();
    }
  });

  it("shows no notice on a closed form, nor when the agent set none or a blank one", async () => {
    serve([
      formMessage({ notice: "The lane went on." }, { actionsClosed: { at: 1700000060 } }),
      message(2, "agent", "None", { form: { form, draft: [], draftAt: null, submitted: null, notice: null } }),
      message(3, "agent", "Blank", { form: { form, draft: [], draftAt: null, submitted: null, notice: "  " } }),
      message(4, "agent", "Older server", { form: { form, draft: [], draftAt: null, submitted: null } }),
    ]);
    renderChat();
    fireEvent.click(await screen.findByRole("button", { name: "Open chat" }));
    expect(await screen.findAllByText("Toodo #42")).toHaveLength(4);

    expect(screen.queryByText("The lane went on.")).not.toBeInTheDocument();
    // The text fields keep an empty status of their own; the notice's is the one with an icon.
    for (const id of [1, 2, 3, 4]) expect(row(id).querySelector("[role=status] svg")).toBeNull();
  });

  it("says at its review that a form was closed without answering, in place of the closed note", async () => {
    serve([
      formMessage(
        { draft: [choice("D1", 2)], submitted: { at: 1700000050, answerId: 2, answers: [], note: null } },
        { actionsClosed: { at: 1700000050 } },
      ),
    ]);
    renderChat();
    const card = await showForm();

    // It opens at the review, which shows no answer, not even the draft's.
    expect(within(card).getByRole("tab", { name: "Review" })).toHaveAttribute("aria-selected", "true");
    expect(within(card).getByText("Closed without answering.")).toBeInTheDocument();
    expect(within(card).queryByText("Closed: the answers can no longer be changed.")).not.toBeInTheDocument();
    expect(reviewRows(card)).toEqual([
      expect.stringContaining("Not answered"),
      expect.stringContaining("Not answered"),
      expect.stringContaining("Not answered"),
    ]);
    expect(within(card).queryByRole("button", { name: /Submit|Close without answering/ })).not.toBeInTheDocument();
  });

  it("shows an option's description under it, while the form takes answers and once it is closed", async () => {
    const submitted = [choice("D1", 1), choice("D2", 2), choice("D3", 1)];
    serve([
      formMessage({ form: described }),
      message(2, "agent", "[Interview] Release", {
        form: {
          form: { ...described, title: "Release" },
          draft: submitted,
          draftAt: 5,
          submitted: { at: 6, answerId: 3, answers: submitted, note: null },
        },
        actionsClosed: { at: 7 },
      }),
    ]);
    renderChat();
    const open = await showForm();
    const closed = row(2);
    fireEvent.click(within(closed).getByRole("tab", { name: /^1\/\d/ }));

    for (const card of [open, closed]) {
      expect(within(card).getByText(sqliteNote)).toBeInTheDocument();
      // The description is its option's, not the next one's.
      expect(within(card).getByRole("radio", { name: /SQLite/ })).toHaveAccessibleDescription(sqliteNote);
      expect(within(card).getByRole("radio", { name: /Postgres/ })).not.toHaveAccessibleDescription();
    }
  });

  it("shows an option without a description with its label alone", async () => {
    serve([formMessage({ form: described })]);
    renderChat();
    const card = await showForm();

    // An option whose description is null shows its label and nothing under it.
    expect(within(card).getByRole("radio", { name: "2. Postgres" })).not.toHaveAccessibleDescription();
    // Nor does an item that gives no descriptions show any.
    fireEvent.click(within(card).getByRole("button", { name: "Next" }));
    const radios = within(card).getAllByRole("radio");
    expect(radios).toHaveLength(3);
    for (const radio of radios) expect(radio).not.toHaveAccessibleDescription();
    expect(within(card).getByRole("radio", { name: "1. 47616" })).toBeInTheDocument();
    expect(within(card).queryByText(sqliteNote)).not.toBeInTheDocument();
  });
});
