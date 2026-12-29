// What an agent needs of a task before it works on it or relies on it, in one reply of a bounded length:
// get_task has the whole history.

import type * as B from "../../../src/lib/api.ts";
import type { Task, TaskDocument, TaskId, TaskNote } from "../domain/model.ts";
import { charCount } from "../domain/rust.ts";
import type { Storage } from "../storage/storage.ts";
import { command, invalidInput } from "./errors.ts";
import { storedTask } from "./tasks.ts";
import type { Command } from "./types.ts";

export const MIN_CONTEXT_CHARS = 2_000;
export const DEFAULT_CONTEXT_CHARS = 8_000;
export const MAX_CONTEXT_CHARS = 24_000;
/** The part of a reply kept free for `cut`, as soon as anything is left out. */
const CUT_CHARS = 500;

/** How many items of each list a reply shows, and how many characters of each text, with the "…" of a cut one. */
const MAX = {
  title: 200,
  refs: { items: 5, chars: 200 },
  criteria: { items: 20, text: 300, evidence: 200 },
  conclusion: 1_200,
  decisions: { items: 10, chars: 600 },
  blockers: { items: 5, chars: 400 },
  description: 2_000,
  prerequisites: { items: 10, conclusion: 400, decisions: 3, decision: 200 },
  progress: { items: 3, chars: 300 },
  documents: { items: 5, chars: 300 },
  related: { items: 5, chars: 300 },
};

/** The parts of a reply in the order they are shortened: one only once those before it are gone. Each has a scale
 * from 0 (left out) to 1 (up to `MAX`), which applies to its numbers of items and its lengths alike. */
const SHORTENED = ["recent", "prerequisites", "description", "main"] as const;
type Scales = Record<(typeof SHORTENED)[number], number>;
/** How finely a scale is chosen. */
const STEPS = 1_000;

/** A text, or its start, with the length of the whole text in characters. */
type Text = { readonly start: string; readonly length: number };

/** What the context of a task is built from. */
export type ContextSource = {
  readonly task: Task;
  /** The live tasks it depends on. */
  readonly prerequisites: readonly Task[];
  /** The live tasks related to it. */
  readonly related: readonly Task[];
  /** Its documents, oldest first, each with at least the first characters a reply can show. */
  readonly documents: readonly { readonly document: TaskDocument; readonly start: string }[];
};

type Section = Exclude<
  keyof B.TaskContext,
  "id" | "workspaceId" | "taskType" | "status" | "resolution" | "wait" | "cut"
>;

/** What a reply leaves out, by section. */
class Omissions {
  readonly #sections = new Map<Section, { items: number; chars: number }>();

  add(section: Section, items: number, chars: number): void {
    if (items === 0 && chars === 0) return;
    const known = this.#sections.get(section) ?? { items: 0, chars: 0 };
    this.#sections.set(section, { items: known.items + items, chars: known.chars + chars });
  }

  describe(id: TaskId): string | null {
    if (this.#sections.size === 0) return null;
    const sections = [...this.#sections].map(([section, { items, chars }]) =>
      `${section} ${items > 0 ? `${items} items, ` : ""}${chars} chars`);
    const reads = `get_task with id ${id}${this.#sections.has("documents") ? "; get_task_document for documents" : ""}`;
    return `Left out: ${sections.join("; ")}. Read the rest: ${reads}.`;
  }
}

/** The notes of `kind` that still stand, newest first, without those the server wrote. */
function standing(task: Task, kind: TaskNote["kind"]): TaskNote[] {
  return task.notes
    .filter((note) => note.kind === kind && note.closedAt === null && note.author !== "toodo")
    .toReversed();
}

const newestFirst = (a: Task, b: Task) => b.id - a.id;

/** `value` with its length, counted once however often a reply is built from it. */
function measured(value: string): Text {
  // No text shows more than the description may. Twice as many UTF-16 units hold at least that many characters.
  return { start: value.slice(0, 2 * MAX.description), length: charCount(value) };
}

const measuredOrNull = (value: string | null) => (value === null ? null : measured(value));

/** What a reply can show of `source`, each list with the items to keep longest first. */
function shownFirst({ task, prerequisites, related, documents }: ContextSource) {
  const notes = (of: Task, kind: TaskNote["kind"]) =>
    standing(of, kind).map(({ id, at, decidedBy, body }) => ({ id, at, decidedBy, text: measured(body) }));
  const linked = (other: Task) => ({
    id: other.id,
    title: measured(other.title),
    status: other.status,
    resolution: other.resolution,
    conclusion: measuredOrNull(other.completionNote),
  });
  return {
    task,
    title: measured(task.title),
    refs: task.refs.filter((ref) => ref.startsWith("lane:") || ref.startsWith("pr:")).toReversed().map(measured),
    description: measured(task.description),
    criteria: task.criteria.toSorted((a, b) => Number(a.state === "met") - Number(b.state === "met"))
      .map(({ id, state, text, target, evidence }) => ({
        id, state, text: measured(text), target: measuredOrNull(target), evidence: measuredOrNull(evidence),
      })),
    conclusion: measuredOrNull(task.completionNote),
    decisions: notes(task, "decision"),
    blockers: notes(task, "blocker"),
    prerequisites: prerequisites
      .toSorted((a, b) => Number(a.status === "done") - Number(b.status === "done") || newestFirst(a, b))
      .map((other) => ({ ...linked(other), decisions: notes(other, "decision") })),
    progress: notes(task, "progress"),
    documents: documents.toReversed().map(({ document: { id, name, source, length }, start }) => ({
      id, name, source, length, text: { start, length },
    })),
    related: related.toSorted(newestFirst).map(linked),
  };
}

/** The context of a task with each part shortened to its scale. */
function shortened(source: ReturnType<typeof shownFirst>, scales: Scales): B.TaskContext {
  const omissions = new Omissions();
  function cut(section: Section, text: Text, max: number, scale: number): string;
  function cut(section: Section, text: Text | null, max: number, scale: number): string | null;
  function cut(section: Section, text: Text | null, max: number, scale: number): string | null {
    if (text === null) return null;
    const room = Math.floor(max * scale);
    if (text.length <= room) return text.start;
    const kept = Math.max(0, room - 1);
    omissions.add(section, 0, text.length - kept);
    return room === 0 ? "" : `${[...text.start.slice(0, 2 * room)].slice(0, kept).join("")}…`;
  }
  /** The first items; `show` runs on the others too, at scale 0, so that their texts count as left out. */
  const first = <T, S>(items: readonly T[], max: number, scale: number, show: (item: T, scale: number) => S): S[] => {
    const count = Math.ceil(max * scale);
    return items.map((item, index) => show(item, index < count ? scale : 0)).slice(0, count);
  };
  const list = <T, S>(
    section: Section, items: readonly T[], max: number, scale: number, show: (item: T, scale: number) => S,
  ): S[] => {
    const shown = first(items, max, scale, show);
    omissions.add(section, items.length - shown.length, 0);
    return shown;
  };
  const { main, recent } = scales;
  const { task } = source;
  const context: B.TaskContext = {
    id: task.id,
    workspaceId: task.workspaceId,
    taskType: task.taskType,
    title: cut("title", source.title, MAX.title, main),
    status: task.status,
    resolution: task.resolution,
    wait: task.wait,
    refs: list("refs", source.refs, MAX.refs.items, main, (ref, scale) =>
      cut("refs", ref, MAX.refs.chars, scale)).toReversed(),
    description: cut("description", source.description, MAX.description, scales.description),
    criteria: list("criteria", source.criteria, MAX.criteria.items, main, (criterion, scale) => ({
      ...criterion,
      text: cut("criteria", criterion.text, MAX.criteria.text, scale),
      target: cut("criteria", criterion.target, MAX.criteria.text, scale),
      evidence: cut("criteria", criterion.evidence, MAX.criteria.evidence, scale),
    })),
    conclusion: cut("conclusion", source.conclusion, MAX.conclusion, main),
    decisions: list("decisions", source.decisions, MAX.decisions.items, main, (note, scale) => ({
      ...note, text: cut("decisions", note.text, MAX.decisions.chars, scale),
    })),
    blockers: list("blockers", source.blockers, MAX.blockers.items, main, ({ id, at, text }, scale) => ({
      id, at, text: cut("blockers", text, MAX.blockers.chars, scale),
    })),
    prerequisites: list("prerequisites", source.prerequisites, MAX.prerequisites.items, scales.prerequisites,
      (other, scale) => ({
        ...other,
        title: cut("prerequisites", other.title, MAX.title, scale),
        conclusion: cut("prerequisites", other.conclusion, MAX.prerequisites.conclusion, scale),
        decisions: first(other.decisions, MAX.prerequisites.decisions, scale, ({ text }, noteScale) =>
          cut("prerequisites", text, MAX.prerequisites.decision, noteScale)),
      })),
    progress: list("progress", source.progress, MAX.progress.items, recent, ({ id, at, text }, scale) => ({
      id, at, text: cut("progress", text, MAX.progress.chars, scale),
    })),
    documents: list("documents", source.documents, MAX.documents.items, recent, (document, scale) => ({
      ...document, text: cut("documents", document.text, MAX.documents.chars, scale),
    })),
    related: list("related", source.related, MAX.related.items, recent, (other, scale) => ({
      ...other,
      title: cut("related", other.title, MAX.title, scale),
      conclusion: cut("related", other.conclusion, MAX.related.chars, scale),
    })),
    cut: null,
  };
  return { ...context, cut: omissions.describe(task.id) };
}

const encodedLength = (value: unknown) => JSON.stringify(value).length;

/** Whether `context` takes at most `limit` characters as JSON, with `CUT_CHARS` for what it says it left out. */
function fits(context: B.TaskContext, limit: number): boolean {
  if (context.cut === null) return encodedLength(context) <= limit;
  const cut = encodedLength(context.cut);
  return encodedLength(context) - cut + Math.max(cut, CUT_CHARS) <= limit;
}

/**
 * The context of a task in at most `limit` characters of JSON, `MIN_CONTEXT_CHARS` or more. What does not fit is
 * shortened one part of `SHORTENED` after the other, each only as far as it must be.
 */
export function buildTaskContext(from: ContextSource, limit: number): B.TaskContext {
  const source = shownFirst(from);
  const scales: Scales = { recent: 1, prerequisites: 1, description: 1, main: 1 };
  let context = shortened(source, scales);
  if (fits(context, limit)) return context;
  for (const part of SHORTENED) {
    scales[part] = 0;
    context = shortened(source, scales);
    if (!fits(context, limit)) continue;
    let fitting = 0;
    let tooLong = STEPS;
    while (tooLong - fitting > 1) {
      const step = Math.floor((fitting + tooLong) / 2);
      const longer = shortened(source, { ...scales, [part]: step / STEPS });
      if (fits(longer, limit)) [context, fitting] = [longer, step];
      else tooLong = step;
    }
    return context;
  }
  // Without any text a reply is far shorter than MIN_CONTEXT_CHARS.
  return context;
}

/** What the context of task `id` is built from, as it is stored now. */
export function contextSource(storage: Storage, id: number): ContextSource {
  const task = storedTask(storage, id);
  const related = storage.relationsOf([task.id]).map(([a, b]) => (a === task.id ? b : a));
  return {
    task,
    prerequisites: storage.queryTasks({ ids: [...task.dependsOn] }),
    related: storage.queryTasks({ ids: related }),
    documents: storage.listDocuments(task.id).map((document) => ({
      document,
      start: storage.readDocument(document.id, 0, MAX.documents.chars).text,
    })),
  };
}

export const getTaskContext: Command<"getTaskContext"> = command((storage, id, limit) => {
  const chars = limit ?? DEFAULT_CONTEXT_CHARS;
  if (chars < MIN_CONTEXT_CHARS || chars > MAX_CONTEXT_CHARS) {
    throw invalidInput(
      `set limit to a number of characters from ${MIN_CONTEXT_CHARS} to ${MAX_CONTEXT_CHARS}, ` +
        `or leave it out for ${DEFAULT_CONTEXT_CHARS}`,
    );
  }
  return buildTaskContext(contextSource(storage, id), chars);
});
