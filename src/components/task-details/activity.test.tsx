import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { render as renderBare, screen, within } from "@testing-library/react";
import { useRef, type ReactElement } from "react";
import { afterEach, beforeAll, describe, expect, it } from "vitest";
import { loadMarkdown } from "@/components/task-common";
import { TaskBlockers, TaskNotes } from "@/components/task-details/activity";
import type { NoteKind, Task, TaskNote } from "@/lib/bindings";
import { openBlockers } from "@/lib/attention";
import { I18nProvider } from "@/lib/i18n";

const at = 1_750_000_000;

const render = (ui: ReactElement) =>
  renderBare(<QueryClientProvider client={new QueryClient()}>{ui}</QueryClientProvider>);

function note(id: number, kind: NoteKind, body: string, end: Partial<TaskNote> = {}): TaskNote {
  return {
    id,
    kind,
    body,
    at: at + id * 60,
    author: "agent",
    decidedBy: kind === "decision" ? "agent" : null,
    closedAt: null,
    closedBy: null,
    closedNote: null,
    ...end,
  };
}

const withNotes = (notes: TaskNote[]) => ({ id: 1, notes, timeline: [] }) as unknown as Task;

const record = withNotes([
  note(1, "decision", "Cap retries at **60 s**", { closedAt: at + 900, closedBy: 3 }),
  note(2, "blocker", "Need a test account", { closedAt: at + 950, closedNote: "The provider sent one" }),
  note(3, "decision", "Cap retries at **30 s**"),
  note(4, "decision", "Cache the token", { closedAt: at + 1000, closedNote: "Not needed after all" }),
  note(5, "blocker", "Waiting for the API key"),
  note(6, "progress", "Retries work"),
]);

const kinds = (list: HTMLElement) =>
  within(list).getAllByRole("listitem").map((item) => item.querySelector("[data-note-kind]")?.textContent);

/** A task's notes as its details show them: the open blockers, then the fold of the others. */
function Notes({ task }: { task: Task }) {
  const fold = useRef<HTMLElement>(null);
  const blockers = openBlockers(task, new Map());
  return (
    <>
      <TaskBlockers task={task} blockers={blockers} notesFold={fold} />
      <TaskNotes task={task} blockers={blockers} fold={fold} />
    </>
  );
}

beforeAll(async () => {
  await loadMarkdown();
});

describe("TaskNotes", () => {
  afterEach(() => {
    localStorage.removeItem("toodo-locale");
  });

  it("shows open blockers outside the fold, and in it what stands apart from what ended, marked in words", () => {
    render(<Notes task={record} />);

    const blockers = screen.getByRole("list", { name: "Open blockers of #1" });
    expect(blockers).toHaveTextContent("Waiting for the API key");
    expect(blockers.closest("details")).toBeNull();
    const fold = screen.getByRole("group", { name: "Notes (5)" });
    expect(fold).not.toHaveAttribute("open");
    expect(fold.querySelector("summary")).toHaveTextContent(
      "NotesDecision (1) · Progress (1) · Resolved blockers and former decisions (3)",
    );
    const standing = screen.getByRole("list", { name: "Notes of #1" });
    expect(kinds(standing)).toEqual(["Decision", "Progress"]);
    expect(standing).toHaveTextContent("Cap retries at 30 s");
    expect(standing).not.toHaveTextContent("60 s");

    const summary = screen.getByText("Resolved blockers and former decisions (3)");
    expect(summary.closest("details")).not.toHaveAttribute("open");
    const ended = screen.getByRole("list", { name: "Resolved blockers and former decisions of #1" });
    expect(kinds(ended)).toEqual(["Decision", "Blocker", "Decision"]);
    const [superseded, resolved, withdrawn] = within(ended).getAllByRole("listitem");
    expect(superseded).toHaveTextContent(/^Decision.+Cap retries at 60 sSuperseded .+ by “Cap retries at 30 s”$/);
    expect(resolved).toHaveTextContent(/Need a test accountResolved .+The provider sent one$/);
    expect(withdrawn).toHaveTextContent(/Cache the tokenWithdrawn .+Not needed after all$/);
  });

  it("offers to close only open blockers and decisions in force", () => {
    render(<Notes task={record} />);

    expect(screen.getAllByRole("button", { hidden: true }).map((button) => button.getAttribute("aria-label"))).toEqual([
      "Resolve blocker: Waiting for the API key",
      "Withdraw decision: Cap retries at 30 s",
    ]);
  });

  it("shows every note as standing, as before, from a server that does not tell when notes ended", () => {
    const older = withNotes([
      { kind: "decision", body: "Cap retries at 60 s", at },
      { kind: "blocker", body: "Need a test account", at: at + 60 },
      { kind: "progress", body: "Retries work", at: at + 120 },
    ]);
    render(<Notes task={older} />);

    expect(kinds(screen.getByRole("list", { name: "Notes of #1" }))).toEqual(["Decision", "Blocker", "Progress"]);
    expect(screen.queryByText(/Resolved blockers|Former decisions/)).not.toBeInTheDocument();
    expect(screen.queryByRole("button")).not.toBeInTheDocument();
  });

  it("names a folded group by what it holds", () => {
    render(<Notes task={withNotes([note(1, "blocker", "Need a test account", { closedAt: at + 900 })])} />);

    expect(screen.getByText("Resolved blockers (1)")).toBeInTheDocument();
    expect(screen.queryByRole("list", { name: "Notes of #1" })).not.toBeInTheDocument();
  });

  it("marks the notes that ended in Korean", () => {
    localStorage.setItem("toodo-locale", "ko");
    render(
      <I18nProvider>
        <Notes task={record} />
      </I18nProvider>,
    );

    expect(screen.getByText("해결된 차단 요인과 이전 결정 (3개)")).toBeInTheDocument();
    const [superseded, resolved, withdrawn] = within(screen.getByRole("list", { name: "#1의 해결된 차단 요인과 이전 결정" }))
      .getAllByRole("listitem");
    expect(superseded).toHaveTextContent(/새 결정으로 대체됨: “Cap retries at 30 s”$/);
    expect(resolved).toHaveTextContent(/해결됨The provider sent one$/);
    expect(withdrawn).toHaveTextContent(/철회됨Not needed after all$/);
  });
});
