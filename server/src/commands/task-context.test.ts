import { expect, test } from "bun:test";
import { criterionId } from "../domain/criteria.ts";
import { documentId, taskId, workspaceId, type Task, type TaskNote } from "../domain/model.ts";
import { memoryStorage, newTask, workspace } from "../storage/storage-fixtures.ts";
import { commandFailure } from "./command-fixtures.ts";
import {
  buildTaskContext,
  getTaskContext,
  MAX_CONTEXT_CHARS,
  MIN_CONTEXT_CHARS,
  type ContextSource,
} from "./task-context.ts";

/** Quotes, line breaks, a control character, and backslashes, which JSON writes longer, beside Korean and emoji. */
const PIECES = ['"', "\n", "\\", "\u0001", "\uac00\ub098\ub2e4", "\u{1f30d}", "\u{1f468}\u200d\u{1f680}", "plain "];
/** A repetition of them for each piece it can start with, longer than any text of these tests. */
const FILLS = PIECES.map((_, start) => {
  const repeated = [...PIECES.slice(start), ...PIECES.slice(0, start)].join("").repeat(400);
  return [...repeated];
});

/** `length` characters of `PIECES`, from piece `start` on. */
function filled(length: number, start = 0): string {
  return FILLS[start % FILLS.length]!.slice(0, length).join("");
}

function noteOf(id: number, kind: TaskNote["kind"], body: string, fields: Partial<TaskNote> = {}): TaskNote {
  return {
    id, kind, body, at: 1_700_000_000 + id, author: "agent", decidedBy: null,
    closedAt: null, closedBy: null, closedNote: null, ...fields,
  };
}

function taskOf(id: number, fields: Partial<Task> = {}): Task {
  return {
    id: taskId(id), workspaceId: workspaceId(1), taskType: "feat", title: `Task ${id}`, description: "",
    status: "planned", resolution: null, dependsOn: new Set(), estimate: null, dueDate: null, labels: [], refs: [],
    completionNote: null, timeline: [], notes: [], criteria: [], wait: null, autopilotAt: null, resumeRequestedAt: null, ...fields,
  };
}

/** A task with `items` of everything, each text `chars` characters long. */
function sourceOf(items: number, chars: number): ContextSource {
  const each = <T>(show: (n: number) => T): T[] => Array.from({ length: items }, (_, n) => show(n + 1));
  const text = (n: number) => filled(chars, n);
  const full = (id: number) => taskOf(id, {
    title: text(id), completionNote: text(id), status: "done", resolution: "completed",
    notes: each((n) => noteOf(n, "decision", text(n))),
  });
  return {
    task: taskOf(9_000_000, {
      title: text(0),
      description: text(1),
      completionNote: text(2),
      refs: each((n) => `lane:${n}${text(n)}`),
      criteria: each((n) => ({
        id: criterionId(n), text: text(n), kind: "url", target: `https://example.com/${text(n)}`,
        state: n % 2 === 0 ? "met" : "pending", evidence: text(n), checkedBy: "agent", checkedAt: 1,
      })),
      notes: (["decision", "blocker", "progress"] as const).flatMap((kind, k) =>
        each((n) => noteOf(1_000 * k + n, kind, text(n)))),
    }),
    prerequisites: each((n) => full(100 + n)),
    related: each((n) => full(200 + n)),
    documents: each((n) => ({
      document: {
        id: documentId(n), taskId: taskId(9_000_000), name: filled(Math.min(chars, 200), n), source: "lane:docs",
        revision: 1, length: chars, createdAt: 1, updatedAt: 1,
      },
      start: [...text(n)].slice(0, 300).join(""),
    })),
  };
}

/** The context of `source`, checked to keep its limit and to hold only whole characters. */
function checked(source: ContextSource, limit: number) {
  const context = buildTaskContext(source, limit);
  const json = JSON.stringify(context);
  expect(json.length).toBeLessThanOrEqual(limit);
  expect(JSON.parse(json)).toEqual(context);
  // JSON.stringify writes half a surrogate pair as an escape.
  expect(json).not.toMatch(/\\ud[89a-f]/);
  return { context, length: json.length };
}

test.each([2_000, 8_000, 24_000])("Full of long items a reply keeps %d characters and says what it cut", (limit) => {
  for (const [items, chars] of [[50, 200], [50, 5_000]] as const) {
    const { context, length } = checked(sourceOf(items, chars), limit);
    // What is shortened last fills the room that the others left; 500 characters are kept for what was cut.
    expect(length).toBeGreaterThan(limit * 0.6);
    expect(context.cut!.length).toBeLessThanOrEqual(500);
    expect(context.cut).toContain("Read the rest: get_task with id 9000000; get_task_document for documents.");
    expect(context.title).not.toBe("");
    expect(context.decisions[0]!.id).toBe(50);
  }
});

test("Every size of task keeps every limit", () => {
  // A fixed linear congruential generator: the same sizes on every run.
  let seed = 3289;
  const next = (below: number) => {
    seed = (seed * 1_103_515_245 + 12_345) % 2_147_483_648;
    return Math.floor((seed / 2_147_483_648) * below);
  };
  for (let run = 0; run < 40; run++) {
    const limit = MIN_CONTEXT_CHARS + next(MAX_CONTEXT_CHARS - MIN_CONTEXT_CHARS + 1);
    const { context } = checked(sourceOf(next(25), 1 + next(2_500)), limit);
    if (context.cut === null) expect(context.title.endsWith("…")).toBe(false);
  }
});

test("Texts up to their maximum come whole, and longer ones say how much is missing", () => {
  const task = (chars: number) => ({
    task: taskOf(7, { completionNote: "c".repeat(chars) }), prerequisites: [], related: [], documents: [],
  });
  expect(checked(task(1_200), 8_000).context).toMatchObject({ conclusion: "c".repeat(1_200), cut: null });
  expect(checked(task(1_201), 8_000).context).toMatchObject({
    conclusion: `${"c".repeat(1_199)}…`,
    cut: "Left out: conclusion 2 chars. Read the rest: get_task with id 7.",
  });
});

test("Recent work goes first, then prerequisites, then the description, and the rest last", () => {
  const source = sourceOf(3, 190);
  const parts = (limit: number) => {
    const { context } = checked(source, limit);
    const omitted = (name: string) => context.cut?.includes(`${name} `) ?? false;
    return {
      recent: omitted("progress") || omitted("documents") || omitted("related"),
      prerequisites: omitted("prerequisites"),
      description: omitted("description"),
      main: omitted("decisions") || omitted("conclusion") || omitted("criteria"),
    };
  };
  const seen = new Set<string>();
  for (let limit = MAX_CONTEXT_CHARS; limit >= MIN_CONTEXT_CHARS; limit -= 250) {
    const { recent, prerequisites, description, main } = parts(limit);
    if (main) expect(description).toBe(true);
    if (description) expect(prerequisites).toBe(true);
    if (prerequisites) expect(recent).toBe(true);
    seen.add([recent, prerequisites, description, main].filter(Boolean).length.toString());
  }
  expect(seen.size).toBeGreaterThanOrEqual(4);
});

test("Only what still stands is shown, unmet criteria and unfinished prerequisites first", () => {
  const criterion = (id: number, state: "met" | "pending" | "failed") => ({
    id: criterionId(id), text: `Check ${id}`, kind: "manual" as const, target: null, state, evidence: null,
    checkedBy: null, checkedAt: null,
  });
  const { context } = checked({
    task: taskOf(1, {
      refs: ["lane:old", "https://example.com", "pr:1", "pr:2", "pr:3", "pr:4", "lane:new"],
      criteria: [criterion(1, "met"), criterion(2, "pending"), criterion(3, "failed")],
      notes: [
        noteOf(1, "decision", "Replaced", { closedAt: 5, closedBy: 3 }),
        noteOf(2, "decision", "Criteria changed", { author: "toodo" }),
        noteOf(3, "decision", "In force", { decidedBy: "owner" }),
        noteOf(4, "decision", "From before authors were kept", { author: null }),
        noteOf(5, "blocker", "Resolved", { closedAt: 6 }),
        noteOf(6, "blocker", "Waits for #2", { author: "toodo" }),
        noteOf(7, "blocker", "Needs a key"),
        noteOf(8, "progress", "Paused", { author: "toodo" }),
        noteOf(9, "progress", "Halfway"),
      ],
    }),
    prerequisites: [
      taskOf(2, { status: "in_progress" }),
      taskOf(3, {
        status: "done", resolution: "completed", completionNote: "Chose SQLite",
        notes: [
          noteOf(10, "decision", "Use WAL"),
          noteOf(11, "decision", "Withdrawn", { closedAt: 7 }),
          noteOf(12, "decision", "Changed", { author: "toodo" }),
        ],
      }),
    ],
    related: [], documents: [],
  }, 8_000);
  expect(context.refs).toEqual(["pr:1", "pr:2", "pr:3", "pr:4", "lane:new"]);
  expect(context.criteria.map(({ id }) => id)).toEqual([2, 3, 1]);
  expect(context.decisions.map(({ id, decidedBy }) => [id, decidedBy])).toEqual([[4, null], [3, "owner"]]);
  expect(context.blockers.map(({ text }) => text)).toEqual(["Needs a key"]);
  expect(context.progress.map(({ text }) => text)).toEqual(["Halfway"]);
  expect(context.prerequisites).toEqual([
    { id: 2, title: "Task 2", status: "in_progress", resolution: null, conclusion: null, decisions: [] },
    {
      id: 3, title: "Task 3", status: "done", resolution: "completed", conclusion: "Chose SQLite",
      decisions: ["Use WAL"],
    },
  ]);
  expect(context.cut).toBe("Left out: refs 1 items, 8 chars. Read the rest: get_task with id 1.");
});

test("A stored task is read with its links and documents, within the lengths a caller may ask for", () => {
  const storage = memoryStorage();
  const ws = workspace(storage);
  const [task, before, beside] = ["Build", "Plan", "Compare"].map((title) => storage.createTask(newTask(ws, title)));
  storage.addDependency(task!.id, before!.id);
  storage.addRelated(beside!.id, task!.id);
  storage.putDocument(task!.id, { name: "report", source: "lane:build", body: "\u{1f319}".repeat(301) });
  const context = getTaskContext(storage, task!.id, null);
  expect(context.prerequisites.map(({ id }) => id)).toEqual([before!.id]);
  expect(context.related.map(({ id }) => id)).toEqual([beside!.id]);
  expect(context.documents).toMatchObject([{ name: "report", length: 301, text: `${"\u{1f319}".repeat(299)}…` }]);
  expect(context.cut).toContain("documents 2 chars");

  for (const limit of [MIN_CONTEXT_CHARS, MAX_CONTEXT_CHARS]) {
    expect(getTaskContext(storage, task!.id, limit).id).toBe(task!.id);
  }
  for (const limit of [MIN_CONTEXT_CHARS - 1, MAX_CONTEXT_CHARS + 1]) {
    expect(commandFailure(() => getTaskContext(storage, task!.id, limit)).message)
      .toBe("set limit to a number of characters from 2000 to 24000, or leave it out for 8000");
  }
  expect(commandFailure(() => getTaskContext(storage, 999, null)).code).toBe("taskNotFound");
});
