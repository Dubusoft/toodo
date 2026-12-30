import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeAll, beforeEach, describe, expect, it, onTestFinished, vi } from "vitest";
import { loadMarkdown } from "@/components/task-common";
import { TaskDocuments } from "@/components/task-details/documents";
import { commands, type CommandError, type Task, type TaskDocument, type TaskDocumentPart } from "@/lib/bindings";
import { I18nProvider } from "@/lib/i18n";
import { queryKeys } from "@/lib/queries";

vi.mock("@/lib/bindings", () => ({
  commands: {
    listTaskDocuments: vi.fn(),
    getTaskDocument: vi.fn(),
  },
}));

const mocked = vi.mocked(commands);

const ok = <T,>(data: T) => ({ status: "ok" as const, data });
const failed = (error: CommandError) => ({ status: "error" as const, error });
const locked: CommandError = { kind: "internal", code: "internal", message: "database is locked" };

const task = { id: 4, title: "Compare caches" } as Task;

function report(overrides: Partial<TaskDocument> = {}): TaskDocument {
  return {
    id: 11,
    taskId: 4,
    name: "report.md",
    source: "lane:cache-study",
    revision: 1,
    length: 60,
    createdAt: 1_750_000_000,
    updatedAt: 1_750_000_000,
    ...overrides,
  };
}

function part(text: string, nextOffset: number | null, revision = 1): TaskDocumentPart {
  return { document: report({ revision }), text, nextOffset };
}

function renderDocuments() {
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const view = render(
    <QueryClientProvider client={queryClient}>
      <I18nProvider>
        <TaskDocuments task={task} />
      </I18nProvider>
    </QueryClientProvider>,
  );
  return { ...view, queryClient };
}

/** Opens the report from the task's documents. */
async function openReport(name = "report.md") {
  const list = await screen.findByRole("list", { name: "Documents of #4" });
  fireEvent.click(within(list).getByRole("button", { name: new RegExp(`^${name}`) }));
  return screen.findByRole("dialog", { name });
}

beforeAll(async () => {
  // jsdom has no modal dialogs; Astryx Dialog opens its <dialog> with showModal.
  HTMLDialogElement.prototype.showModal ??= function (this: HTMLDialogElement) {
    this.setAttribute("open", "");
  };
  HTMLDialogElement.prototype.close ??= function (this: HTMLDialogElement) {
    this.removeAttribute("open");
  };
  await loadMarkdown();
});

describe("TaskDocuments", () => {
  beforeEach(() => {
    vi.resetAllMocks();
    mocked.listTaskDocuments.mockResolvedValue(ok([report()]));
  });

  afterEach(() => {
    localStorage.removeItem("toodo-locale");
  });

  it("lists the task's documents with where each came from", async () => {
    mocked.listTaskDocuments.mockResolvedValue(
      ok([report({ length: 8214 }), report({ id: 12, name: "notes.md", source: "attachment:3", length: 90 })]),
    );
    renderDocuments();

    const list = await screen.findByRole("list", { name: "Documents of #4" });
    const items = within(list).getAllByRole("listitem");
    expect(items[0]).toHaveTextContent(/^report\.mdLane cache-study · 8,214 characters · /);
    expect(items[1]).toHaveTextContent(/^notes\.mdCopy of an attached file · 90 characters · /);
    expect(screen.getByRole("region", { name: "Documents (2)" })).toBeInTheDocument();
    expect(mocked.listTaskDocuments).toHaveBeenCalledWith(4);
  });

  it("reads a document in parts to its end and shows it as Markdown, a line at a time", async () => {
    let finish: (part: ReturnType<typeof ok<TaskDocumentPart>>) => void = () => {};
    mocked.getTaskDocument.mockImplementation((_id, offset) =>
      offset === 0
        ? Promise.resolve(ok(part("# Findings\n\nThe first line\nThe sec", 30)))
        : new Promise((resolve) => (finish = resolve)),
    );
    renderDocuments();

    const viewer = await openReport();
    expect(await within(viewer).findByRole("heading", { name: "Findings" })).toBeInTheDocument();
    expect(within(viewer).getByText("The first line")).toBeInTheDocument();
    // The line the first part cuts waits for the rest.
    expect(within(viewer).queryByText(/The sec/)).not.toBeInTheDocument();
    expect(await within(viewer).findByText("Loading the rest of the document... (50%)")).toHaveAttribute("role", "status");

    finish(ok(part("ond line\n\nThe last line", null)));
    expect(await within(viewer).findByText("The last line")).toBeInTheDocument();
    expect(within(viewer).getByText(/The second line/)).toBeInTheDocument();
    expect(within(viewer).queryByText(/Loading the rest/)).not.toBeInTheDocument();
    expect(mocked.getTaskDocument.mock.calls).toEqual([
      [11, 0, null],
      [11, 30, null],
    ]);
  });

  it.each([
    ["report.md", "report.md"],
    ["Findings", "Findings.md"],
  ])("downloads all of %s as %s once it is read to its end", async (name, saved) => {
    const files: File[] = [];
    // jsdom has no object URLs.
    URL.createObjectURL = (file) => `blob:${files.push(file as File)}`;
    onTestFinished(() => void Reflect.deleteProperty(URL, "createObjectURL"));
    const click = vi.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(() => {});
    onTestFinished(() => click.mockRestore());
    let finish: (part: ReturnType<typeof ok<TaskDocumentPart>>) => void = () => {};
    mocked.listTaskDocuments.mockResolvedValue(ok([report({ name })]));
    mocked.getTaskDocument
      .mockResolvedValueOnce(ok(part("The first line\nThe sec", 30)))
      .mockReturnValueOnce(new Promise((resolve) => (finish = resolve)));
    renderDocuments();

    const viewer = await openReport(name);
    await within(viewer).findByText("The first line");
    const button = within(viewer).getByRole("button", { name: `Download ${name}` });
    fireEvent.click(button);
    expect(files).toEqual([]);

    finish(ok(part("ond line\n", null)));
    await within(viewer).findByText(/The second line/);
    fireEvent.click(button);
    expect(files.map((file) => [file.name, file.type])).toEqual([[saved, "text/markdown"]]);
    expect(await files[0]!.text()).toBe("The first line\nThe second line\n");
  });

  it("reads a document again from its start when it was replaced while it was read", async () => {
    mocked.getTaskDocument
      .mockResolvedValueOnce(ok(part("The old start\n", 14)))
      .mockResolvedValueOnce(ok(part("of something else\n", null, 2)))
      .mockResolvedValueOnce(ok(part("The new text\n", null, 2)));
    renderDocuments();

    const viewer = await openReport();
    expect(await within(viewer).findByText("The new text")).toBeInTheDocument();
    expect(within(viewer).queryByText("The old start")).not.toBeInTheDocument();
    expect(within(viewer).queryByText(/something else/)).not.toBeInTheDocument();
    expect(mocked.getTaskDocument.mock.calls).toEqual([
      [11, 0, null],
      [11, 14, null],
      [11, 0, null],
    ]);
  });

  it("keeps the text read so far when a part cannot be read, and reads on after Retry", async () => {
    mocked.getTaskDocument
      .mockResolvedValueOnce(ok(part("The first part\n\n", 16)))
      .mockResolvedValueOnce(failed(locked))
      .mockResolvedValueOnce(ok(part("The last part\n", null)));
    renderDocuments();

    const viewer = await openReport();
    expect(await within(viewer).findByRole("alert")).toHaveTextContent(
      "The rest of the document could not be read: database is locked",
    );
    expect(within(viewer).getByText("The first part")).toBeInTheDocument();

    fireEvent.click(within(viewer).getByRole("button", { name: "Retry" }));
    expect(await within(viewer).findByText("The last part")).toBeInTheDocument();
    expect(within(viewer).queryByRole("alert")).not.toBeInTheDocument();
    expect(mocked.getTaskDocument).toHaveBeenLastCalledWith(11, 16, null);
  });

  it("says when a document cannot be read at all, and reads it after Retry", async () => {
    mocked.getTaskDocument.mockResolvedValueOnce(failed(locked)).mockResolvedValueOnce(ok(part("Read at last\n", null)));
    renderDocuments();

    const viewer = await openReport();
    expect(await within(viewer).findByRole("alert")).toHaveTextContent("The document could not be read: database is locked");
    fireEvent.click(within(viewer).getByRole("button", { name: "Retry" }));
    expect(await within(viewer).findByText("Read at last")).toBeInTheDocument();
  });

  it("says why the documents could not be listed, and lists them after Retry", async () => {
    mocked.listTaskDocuments.mockResolvedValueOnce(failed(locked)).mockResolvedValueOnce(ok([report()]));
    renderDocuments();

    expect(await screen.findByRole("alert")).toHaveTextContent("database is locked");
    fireEvent.click(screen.getByRole("button", { name: "Retry" }));
    expect(await screen.findByRole("list", { name: "Documents of #4" })).toBeInTheDocument();
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
  });

  it.each([
    ["a task without documents", ok([])],
    ["a server older than documents", failed({ kind: "notFound", code: "unknownCommand", message: "unknown command" })],
  ])("shows nothing for %s", async (_case, answer) => {
    mocked.listTaskDocuments.mockResolvedValue(answer);
    const { container, queryClient } = renderDocuments();

    await waitFor(() => expect(queryClient.getQueryState(queryKeys.taskDocuments(4))?.status).toBe("success"));
    expect(container).toBeEmptyDOMElement();
  });

  it("names the documents in Korean", async () => {
    localStorage.setItem("toodo-locale", "ko");
    mocked.listTaskDocuments.mockResolvedValue(ok([report({ length: 8214 })]));
    renderDocuments();

    const list = await screen.findByRole("list", { name: "#4 문서" });
    expect(within(list).getByRole("listitem")).toHaveTextContent(/^report\.md레인 cache-study · 8,214자 · /);
    expect(screen.getByRole("region", { name: "문서 (1개)" })).toBeInTheDocument();
  });
});
