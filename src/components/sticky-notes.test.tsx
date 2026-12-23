import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { StickyNotes, StickyNotesButton } from "@/components/sticky-notes";
import { commands, type ChatThread, type StickyNote, type Task, type Workspace } from "@/lib/bindings";

vi.mock("@/lib/bindings", () => ({
  commands: {
    listStickyNotes: vi.fn(),
    createStickyNote: vi.fn(),
    updateStickyNote: vi.fn(),
    holdStickyNote: vi.fn(),
    removeStickyNote: vi.fn(),
    answerStickyNote: vi.fn(),
    listWorkspaces: vi.fn(),
    listChatThreads: vi.fn(),
    listTasks: vi.fn(),
  },
}));

const mocked = vi.mocked(commands);

const app: Workspace = { id: 1, name: "app", description: null, repository: null, machine: null, archivedAt: null };

function ok<T>(data: T) {
  return { status: "ok" as const, data };
}

function note(id: number, body: string, overrides: Partial<StickyNote> = {}): StickyNote {
  return {
    id,
    workspaceId: null,
    body,
    status: "posted",
    threadId: null,
    question: null,
    answer: null,
    answeredAt: null,
    taskIds: [],
    createdAt: 1700000000,
    takenAt: null,
    closedAt: null,
    closeNote: null,
    overdue: false,
    autopilot: true,
    ...overrides,
  };
}

type CreateResult = Awaited<ReturnType<typeof commands.createStickyNote>>;

/** A create answer the test hands over when it chooses. */
function deferredCreate() {
  let answer!: (result: CreateResult) => void;
  const promise = new Promise<CreateResult>((resolve) => {
    answer = resolve;
  });
  return { promise, answer };
}

const question: ChatThread = {
  id: 7,
  channelId: 2,
  title: "Note #3",
  taskId: null,
  status: "open",
  createdAt: 1,
  closedAt: null,
  awaitingAt: 2,
  awaitingQuestion: null,
  unread: 0,
  lastMessageAt: 2,
  lastMessage: "Which repository?",
  stickyNoteId: 3,
};

/** Renders the button with the board open on `notes`, and the past notes `closed` answers for
 * each page, and the callbacks it reports to. */
function renderBoard(notes: StickyNote[], open = true, closed: (before: number | null) => StickyNote[] = () => []) {
  mocked.listStickyNotes.mockImplementation((filter) =>
    Promise.resolve(ok(filter.open ? notes : closed(filter.before ?? null))),
  );
  const onOpenChange = vi.fn();
  const onShowThread = vi.fn();
  const onShowTask = vi.fn();
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  render(
    <QueryClientProvider client={queryClient}>
      <StickyNotes open={open} onOpenChange={onOpenChange} onShowThread={onShowThread} onShowTask={onShowTask} />
      <StickyNotesButton placement="sidebar" open={open} onOpenChange={onOpenChange} />
    </QueryClientProvider>,
  );
  return { onOpenChange, onShowThread, onShowTask };
}

// Markdown is lazy-loaded; transform it once here so no test pays for that within its timeout.
beforeAll(async () => {
  await import("@/components/markdown");
});

describe("StickyNotes", () => {
  beforeEach(() => {
    vi.resetAllMocks();
    mocked.listWorkspaces.mockResolvedValue(ok([app]));
    mocked.listChatThreads.mockResolvedValue(ok([question]));
    mocked.holdStickyNote.mockImplementation((id) => Promise.resolve(ok(note(id, "Held"))));
  });

  it("counts the open notes on its button and opens the board from it", async () => {
    const { onOpenChange } = renderBoard([note(1, "Fix the login page"), note(2, "Add dark mode", { overdue: true })], false);

    const button = await screen.findByRole("button", {
      name: "Open sticky notes, 2 open, 1 not delivered for over 10 minutes",
    });
    expect(screen.queryByRole("dialog", { name: "Sticky notes" })).not.toBeInTheDocument();
    fireEvent.click(button);
    expect(onOpenChange).toHaveBeenCalledWith(true);
  });

  it("shows each open note with where it stands and its workspace", async () => {
    renderBoard([
      note(1, "Fix the login page", { workspaceId: app.id }),
      note(2, "Add dark mode", { overdue: true }),
      note(3, "Rename the CLI", { status: "asking", threadId: question.id }),
      note(4, "Speed up search", { status: "taken", takenAt: 1700000100 }),
    ]);

    const list = await screen.findByRole("list", { name: "Open notes" });
    const first = within(list).getByRole("listitem", { name: "Note #1" });
    expect(within(first).getByText("Fix the login page")).toBeInTheDocument();
    expect(within(first).getByText("Waiting")).toBeInTheDocument();
    expect(await within(first).findByText("app")).toBeInTheDocument();
    expect(within(list).getByRole("listitem", { name: "Note #2" })).toHaveTextContent("Waiting over 10 minutes");
    expect(within(list).getByRole("listitem", { name: "Note #3" })).toHaveTextContent("Asking you");
    expect(within(list).getByRole("listitem", { name: "Note #4" })).toHaveTextContent("Delivered");
  });

  it("holds a posted note from the lead while it is edited and lets it go when the edit closes", async () => {
    renderBoard([note(1, "Fix the login page")]);

    fireEvent.click(await screen.findByRole("button", { name: "Edit Note #1" }));
    await waitFor(() => expect(mocked.holdStickyNote).toHaveBeenCalledWith(1, true));
    expect(mocked.holdStickyNote).not.toHaveBeenCalledWith(1, false);
    const form = screen.getByRole("form", { name: "Edit Note #1" });
    fireEvent.click(within(form).getByRole("button", { name: "Discard" }));
    await waitFor(() => expect(mocked.holdStickyNote).toHaveBeenLastCalledWith(1, false));
  });

  it("edits and removes a posted note", async () => {
    mocked.updateStickyNote.mockResolvedValue(ok(note(1, "Fix the sign-in page")));
    mocked.removeStickyNote.mockResolvedValue(ok(note(1, "Fix the login page", { status: "dismissed", closedAt: 1 })));
    renderBoard([note(1, "Fix the login page")]);

    const posted = await screen.findByRole("listitem", { name: "Note #1" });
    fireEvent.click(within(posted).getByRole("button", { name: "Edit Note #1" }));
    const form = within(screen.getByRole("listitem", { name: "Note #1" })).getByRole("form", { name: "Edit Note #1" });
    fireEvent.change(within(form).getByRole("textbox", { name: "Note" }), { target: { value: "  Fix the sign-in page " } });
    const autopilot = within(form).getByRole("checkbox", { name: "Create this note's tasks with autopilot" });
    expect(autopilot).toBeChecked();
    fireEvent.click(autopilot);
    fireEvent.click(within(form).getByRole("button", { name: "Save" }));
    await waitFor(() =>
      expect(mocked.updateStickyNote).toHaveBeenCalledWith(1, { workspaceId: null, body: "Fix the sign-in page", autopilot: false }),
    );

    fireEvent.click(await within(screen.getByRole("listitem", { name: "Note #1" })).findByRole("button", { name: "Remove Note #1" }));
    const confirm = screen.getByRole("group", { name: "Remove Note #1?" });
    expect(confirm).toHaveTextContent("Remove this note?");
    fireEvent.click(within(confirm).getByRole("button", { name: "Delete" }));
    await waitFor(() => expect(mocked.removeStickyNote).toHaveBeenCalledWith(1));
  });

  it("edits and removes a note the lead has, saying the edit goes to the lead as a new note", async () => {
    mocked.updateStickyNote.mockResolvedValue(ok(note(5, "Speed up search everywhere")));
    mocked.removeStickyNote.mockResolvedValue(ok(note(3, "Rename the CLI", { status: "dismissed", closedAt: 1 })));
    renderBoard([
      note(4, "Speed up search", { status: "taken" }),
      note(3, "Rename the CLI", { status: "asking", threadId: question.id }),
    ]);

    fireEvent.click(await within(await screen.findByRole("listitem", { name: "Note #4" })).findByRole("button", { name: "Edit Note #4" }));
    const form = screen.getByRole("form", { name: "Edit Note #4" });
    expect(form).toHaveTextContent("saving withdraws it and hands your edit to Dori as a new note");
    fireEvent.change(within(form).getByRole("textbox", { name: "Note" }), { target: { value: "Speed up search everywhere" } });
    fireEvent.click(within(form).getByRole("button", { name: "Save" }));
    await waitFor(() =>
      expect(mocked.updateStickyNote).toHaveBeenCalledWith(4, { workspaceId: null, body: "Speed up search everywhere", autopilot: true }),
    );
    expect(mocked.holdStickyNote).not.toHaveBeenCalled();

    fireEvent.click(within(screen.getByRole("listitem", { name: "Note #3" })).getByRole("button", { name: "Remove Note #3" }));
    const confirm = screen.getByRole("group", { name: "Remove Note #3?" });
    expect(confirm).toHaveTextContent("Dori has this note already. Remove it so Dori drops it?");
    fireEvent.click(within(confirm).getByRole("button", { name: "Delete" }));
    await waitFor(() => expect(mocked.removeStickyNote).toHaveBeenCalledWith(3));
  });

  it("says why a note the lead closed meanwhile cannot be changed", async () => {
    mocked.updateStickyNote.mockResolvedValue({
      status: "error",
      error: { code: "stickyNoteClosed", kind: "rejected", message: "sticky note 1 is registered" },
    } as unknown as Awaited<ReturnType<typeof commands.updateStickyNote>>);
    renderBoard([note(1, "Fix the login page")]);

    fireEvent.click(await screen.findByRole("button", { name: "Edit Note #1" }));
    const form = screen.getByRole("form", { name: "Edit Note #1" });
    fireEvent.change(within(form).getByRole("textbox", { name: "Note" }), { target: { value: "Fix it all" } });
    fireEvent.click(within(form).getByRole("button", { name: "Save" }));

    expect(await within(form).findByRole("alert")).toHaveTextContent("Dori closed this note already");
  });

  it("posts a note with Ctrl+Enter under one client id and clears the form", async () => {
    mocked.createStickyNote.mockResolvedValue(ok(note(5, "Write release notes")));
    renderBoard([]);

    expect(await screen.findByText("No open notes.")).toBeInTheDocument();
    const form = screen.getByRole("form", { name: "Post" });
    const field = within(form).getByRole("textbox", { name: "Note" });
    fireEvent.change(field, { target: { value: " Write release notes " } });
    fireEvent.keyDown(field, { key: "Enter", ctrlKey: true });

    await waitFor(() => expect(mocked.createStickyNote).toHaveBeenCalledTimes(1));
    const [posted] = mocked.createStickyNote.mock.calls[0];
    expect(posted).toEqual({ workspaceId: null, body: "Write release notes", clientId: expect.any(String), autopilot: true });
    await waitFor(() => expect(field).toHaveValue(""));
  });

  it("shows a posted note on the board and clears the form before the server answers", async () => {
    const create = deferredCreate();
    mocked.createStickyNote.mockReturnValue(create.promise);
    const open: StickyNote[] = [];
    renderBoard(open);

    expect(await screen.findByText("No open notes.")).toBeInTheDocument();
    const form = screen.getByRole("form", { name: "Post" });
    const field = within(form).getByRole("textbox", { name: "Note" });
    fireEvent.change(field, { target: { value: "Write release notes" } });
    fireEvent.click(within(form).getByRole("button", { name: "Post" }));

    const posting = await screen.findByRole("listitem", { name: "Note being posted" });
    expect(posting).toHaveTextContent("Write release notes");
    expect(posting).toHaveTextContent("Posting...");
    expect(within(posting).queryByRole("button")).not.toBeInTheDocument();
    expect(field).toHaveValue("");

    const created = note(5, "Write release notes");
    open.push(created);
    create.answer(ok(created));
    expect(await screen.findByRole("listitem", { name: "Note #5" })).toHaveTextContent("Waiting");
    expect(screen.queryByRole("listitem", { name: "Note being posted" })).not.toBeInTheDocument();
    expect(within(screen.getByRole("list", { name: "Open notes" })).getAllByRole("listitem")).toHaveLength(1);
  });

  it("takes a refused post off the board and puts its text back to post again under the same client id", async () => {
    const create = deferredCreate();
    mocked.createStickyNote.mockReturnValueOnce(create.promise).mockResolvedValueOnce(ok(note(5, "Write release notes")));
    renderBoard([]);

    expect(await screen.findByText("No open notes.")).toBeInTheDocument();
    const form = screen.getByRole("form", { name: "Post" });
    const field = within(form).getByRole("textbox", { name: "Note" });
    fireEvent.change(field, { target: { value: "Write release notes" } });
    fireEvent.click(within(form).getByRole("button", { name: "Post" }));
    expect(await screen.findByRole("listitem", { name: "Note being posted" })).toBeInTheDocument();

    create.answer({
      status: "error",
      error: { code: "internal", kind: "internal", message: "database is locked" },
    } as unknown as CreateResult);
    expect(await within(form).findByRole("alert")).toHaveTextContent("The note was not posted");
    expect(field).toHaveValue("Write release notes");
    expect(screen.queryByRole("listitem", { name: "Note being posted" })).not.toBeInTheDocument();

    fireEvent.click(within(form).getByRole("button", { name: "Post" }));
    await waitFor(() => expect(mocked.createStickyNote).toHaveBeenCalledTimes(2));
    const [[first], [second]] = mocked.createStickyNote.mock.calls;
    expect(second).toEqual(first);
    expect(second.clientId).toEqual(expect.any(String));
  });

  it("lists the past notes below the open ones and loads earlier ones as the board scrolls near their end", async () => {
    type Watch = { callback: IntersectionObserverCallback; options?: IntersectionObserverInit; live: boolean };
    const watches: Watch[] = [];
    vi.stubGlobal(
      "IntersectionObserver",
      class {
        readonly watch: Watch;
        constructor(callback: IntersectionObserverCallback, options?: IntersectionObserverInit) {
          this.watch = { callback, options, live: true };
          watches.push(this.watch);
        }
        observe() {}
        unobserve() {}
        disconnect() {
          this.watch.live = false;
        }
        takeRecords() {
          return [];
        }
      },
    );
    try {
      const past = (id: number) => note(id, `Past note ${id}`, { status: "dismissed", closedAt: 1 });
      const pages = new Map<number | null, StickyNote[]>([
        [null, [past(20), past(19)]],
        [19, [past(18), past(17)]],
        [17, []],
      ]);
      const pendingPages = new Map<number, (result: Awaited<ReturnType<typeof commands.listStickyNotes>>) => void>();
      renderBoard([note(1, "Fix the login page")], true, (before) => pages.get(before) ?? []);
      mocked.listStickyNotes.mockImplementation((filter) => {
        if (filter.open) return Promise.resolve(ok([note(1, "Fix the login page")]));
        if (filter.before === 19 || filter.before === 17) {
          return new Promise((resolve) => pendingPages.set(filter.before!, resolve));
        }
        return Promise.resolve(ok(pages.get(filter.before ?? null) ?? []));
      });

      const list = await screen.findByRole("list", { name: "Past notes" });
      const open = screen.getByRole("list", { name: "Open notes" });
      expect(open.compareDocumentPosition(list) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
      expect(screen.queryByRole("button", { name: "Past notes" })).not.toBeInTheDocument();
      expect(screen.queryByRole("button", { name: "Show earlier notes" })).not.toBeInTheDocument();

      // The end of the list comes into reach of the board's scroll area, ahead of its visible end.
      const reachEnd = async () => {
        const watch = await waitFor(() => {
          const live = watches.filter((candidate) => candidate.live);
          expect(live).toHaveLength(1);
          return live[0];
        });
        expect(watch.options?.root).toBeInstanceOf(HTMLElement);
        expect(watch.options?.rootMargin).toBe("0px 0px 400px 0px");
        watch.callback([{ isIntersecting: true } as IntersectionObserverEntry], {} as IntersectionObserver);
      };
      await reachEnd();
      await waitFor(() => expect(pendingPages.has(19)).toBe(true));
      const loading = await screen.findByText("Loading earlier notes...");
      const loadingStatus = loading.closest('[role="status"]');
      expect(loadingStatus).not.toBeNull();
      expect(loadingStatus?.querySelector('[aria-hidden="true"]')).toBeInTheDocument();
      pendingPages.get(19)!(ok(pages.get(19)!));
      await waitFor(() => expect(within(list).getAllByRole("listitem")).toHaveLength(4));
      expect(screen.queryByText("Loading earlier notes...")).not.toBeInTheDocument();
      await reachEnd();
      await waitFor(() => expect(pendingPages.has(17)).toBe(true));
      const finalPageLoading = await screen.findByText("Loading earlier notes...");
      expect(finalPageLoading.closest('[role="status"]')?.querySelector('[aria-hidden="true"]')).toBeInTheDocument();
      pendingPages.get(17)!(ok(pages.get(17)!));
      await waitFor(() => {
        expect(watches.filter((watch) => watch.live)).toHaveLength(0);
        expect(screen.queryByText("Loading earlier notes...")).not.toBeInTheDocument();
      });

      expect(within(list).getAllByRole("listitem").map((item) => item.getAttribute("aria-label"))).toEqual([
        "Note #20",
        "Note #19",
        "Note #18",
        "Note #17",
      ]);
      const requested = mocked.listStickyNotes.mock.calls.filter(([filter]) => !filter.open).map(([filter]) => filter.before);
      expect(requested).toEqual([null, 19, 17]);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("opens the thread the lead asked about a note in before questions moved to the board", async () => {
    const { onShowThread } = renderBoard([note(3, "Rename the CLI", { status: "asking", threadId: question.id })]);

    fireEvent.click(await screen.findByRole("button", { name: "View question" }));
    expect(onShowThread).toHaveBeenCalledWith(question);
    expect(screen.queryByRole("form", { name: "Answer the question about Note #3" })).not.toBeInTheDocument();
  });

  it("shows what the lead asks about a note and sends the answer, which hands the note back to the lead", async () => {
    const asking = note(3, "Rename the CLI", { status: "asking", takenAt: 1700000100, question: "Rename it to **toodo** or `td`?" });
    const answered = note(3, "Rename the CLI", {
      takenAt: 1700000100,
      question: asking.question,
      answer: "toodo, with td as an alias",
      answeredAt: 1700000200,
    });
    mocked.answerStickyNote.mockImplementation(() => {
      // The lists' refetch is still on its way when the answer lands.
      mocked.listStickyNotes.mockReturnValue(new Promise(() => {}));
      return Promise.resolve(ok(answered));
    });
    renderBoard([asking]);

    const item = await screen.findByRole("listitem", { name: "Note #3" });
    expect(item).toHaveTextContent("Asking you");
    expect(within(item).getByRole("term")).toHaveTextContent("Dori's question");
    expect(await within(item).findByText("toodo", { selector: "strong" })).toBeInTheDocument();
    expect(within(item).queryByRole("button", { name: "View question" })).not.toBeInTheDocument();
    const form = within(item).getByRole("form", { name: "Answer the question about Note #3" });
    const send = within(form).getByRole("button", { name: "Answer" });
    expect(send).toHaveAttribute("aria-disabled", "true");
    fireEvent.change(within(form).getByRole("textbox", { name: "Your answer" }), {
      target: { value: "  toodo, with td as an alias " },
    });
    expect(send).not.toHaveAttribute("aria-disabled", "true");
    fireEvent.click(send);
    await waitFor(() => expect(mocked.answerStickyNote).toHaveBeenCalledWith(3, "toodo, with td as an alias"));

    // Answered, the note waits for the lead again at once, with the question and the answer on it.
    await waitFor(() => expect(within(item).queryByRole("form")).not.toBeInTheDocument());
    expect(item).toHaveTextContent("Waiting");
    expect(within(item).getAllByRole("term").map((term) => term.textContent)).toEqual([
      "Dori's question",
      expect.stringMatching(/^Your answer/),
    ]);
    expect(within(item).getByText("toodo, with td as an alias")).toBeInTheDocument();
    expect(mocked.answerStickyNote).toHaveBeenCalledTimes(1);
  });

  it("says why an answer sent with Cmd+Enter did not reach the lead", async () => {
    mocked.answerStickyNote.mockResolvedValue({
      status: "error",
      error: { code: "stickyNoteClosed", kind: "rejected", message: "sticky note 3 is dismissed" },
    } as unknown as Awaited<ReturnType<typeof commands.answerStickyNote>>);
    renderBoard([note(3, "Rename the CLI", { status: "asking", question: "Which name?" })]);

    const form = await screen.findByRole("form", { name: "Answer the question about Note #3" });
    const field = within(form).getByRole("textbox", { name: "Your answer" });
    fireEvent.change(field, { target: { value: "toodo" } });
    fireEvent.keyDown(field, { key: "Enter", metaKey: true });

    expect(await within(form).findByRole("alert")).toHaveTextContent("Dori closed this note already");
    expect(mocked.answerStickyNote).toHaveBeenCalledWith(3, "toodo");
    expect(field).toHaveValue("toodo");
  });

  it("shows the question and the answer of a note read only, on the open and the past notes alike", async () => {
    const exchange = { question: "Which login page?", answer: "The sign-in page of the web app.", answeredAt: 1700000200 };
    renderBoard([note(4, "Fix the login page", { status: "taken", takenAt: 1700000300, ...exchange })], true, (before) =>
      before === null ? [note(2, "Add dark mode", { status: "registered", closedAt: 1700000400, taskIds: [9], ...exchange })] : [],
    );

    for (const name of ["Note #4", "Note #2"]) {
      const item = await screen.findByRole("listitem", { name });
      expect(await within(item).findByText("Which login page?")).toBeInTheDocument();
      expect(within(item).getByText("The sign-in page of the web app.")).toBeInTheDocument();
      expect(within(item).queryByRole("form")).not.toBeInTheDocument();
    }
  });

  it("opens the task a note names by its number, leaving unknown numbers and code as text", async () => {
    mocked.listTasks.mockResolvedValue(ok([{ id: 5, title: "Login page" } as Task]));
    const { onShowTask } = renderBoard([note(1, "Follow up on #5 and #404, not `#5`")]);

    const link = await screen.findByRole("button", { name: "Open task #5: Login page" });
    expect(link).toHaveTextContent(/^#5$/);
    expect(screen.queryByRole("button", { name: /#404/ })).not.toBeInTheDocument();
    expect(screen.getByText("#5", { selector: "code" })).toBeInTheDocument();
    fireEvent.click(link);
    expect(onShowTask).toHaveBeenCalledWith(5);
  });
});
