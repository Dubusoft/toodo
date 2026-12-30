import { redactSecrets } from "./redact.ts";
import { isRecord } from "./guards.ts";
import { oneLine } from "./line-text.ts";
import { dropCutWord } from "./task-context.ts";
import { isUnknownCommand, type ToodoReadCommand } from "./toodo-client.ts";

/**
 * A lane's read-only view of Toodo (in a lane, `dori toodo get [<id>] | search <query> | context [<id>] |
 * document <id> [<offset>]`). It runs on the
 * supervisor host only, where toodo-server's token is: the local runner calls it for its lanes and the supervisor for
 * a remote runner's sealed `toodo.read`. A lane never holds a Toodo token, and only the read commands below reach
 * toodo-server; Toodo writes stay with `dori report` and the supervisor.
 *
 * Scope: a lane reads through its own task, the one its registry record names (`task`, else `parentTask`: an internal
 * lane reads through the task of the lane it works for). It may read that task, the tasks it depends on or is related to
 * (in any workspace) and every task of the same workspace; `search` is toodo-server's search, kept to that workspace.
 * Any other task is TOODO_LANE_OUT_OF_SCOPE, so the other workspaces (personal ones too) stay closed, and a lane
 * without a task is TOODO_LANE_NO_TASK. A linked task outside that scope shows only its id, and a document has the
 * scope of its task. The answer is JSON text through redactSecrets, cut at LANE_TOODO_OUTPUT_CAP bytes. A toodo-server
 * without `get_task_context` answers `context` as `get`.
 */

export type LaneToodoRequest =
  | { readonly op: "get"; readonly id?: number }
  | { readonly op: "search"; readonly query: string }
  | { readonly op: "context"; readonly id?: number }
  | { readonly op: "document"; readonly id: number; readonly offset?: number };

/** What a refused request is told it may be. */
export const LANE_TOODO_OPS = "op get [id], search with a query, context [id] or document with an id [offset]";

export type LaneToodoResult =
  | { readonly ok: true; readonly text: string; readonly truncated: boolean }
  | { readonly ok: false; readonly code: string; readonly detail: string };

export type LaneToodoReader = (key: string, request: LaneToodoRequest) => Promise<LaneToodoResult>;

/** What the reader needs of ToodoClient: one read command's raw reply, undefined on 404. */
type ToodoRawReader = { raw(command: ToodoReadCommand, args: unknown): Promise<unknown> };

const LANE_TOODO_QUERY_MAX = 200;
/** The byte cap on an answer; a sealed answer stays far under the frame limit (MAX_FRAME_BYTES). */
const LANE_TOODO_OUTPUT_CAP = 256 * 1024;
const LANE_TOODO_SEARCH_LIMIT = 50;
/** How many hits a search asks for: the most search_tasks answers. */
const SEARCH_ASK = 100;
const CONCLUSION_MAX = 200;
/** The characters (code points) of one part of a document. */
const DOCUMENT_PART = 16_000;

const isId = (v: unknown): v is number => Number.isSafeInteger(v) && (v as number) >= 0;

/**
 * The request a lane socket line or a `toodo.read` body carries, checked again on the supervisor side (a runner
 * passes on what its lane sent); undefined when it is not one of the reads.
 */
export const laneToodoRequest = (op: unknown, id: unknown, query: unknown, offset?: unknown): LaneToodoRequest | undefined => {
  if (op === "document") return query === undefined && isId(id) && (offset === undefined || isId(offset)) ? { op, id, ...(offset === undefined ? {} : { offset }) } : undefined;
  if (offset !== undefined) return undefined;
  if ((op === "get" || op === "context") && query === undefined && (id === undefined || isId(id))) return id === undefined ? { op } : { op, id };
  if (op === "search" && id === undefined && typeof query === "string" && query.trim() && query.length <= LANE_TOODO_QUERY_MAX) return { op, query: query.trim() };
  return undefined;
};

/** The task a lane's registry record names: its own `task`, else the `parentTask` it works for. */
export const registryTaskOf = (registry: { read(key: string): Promise<{ readonly task?: number; readonly parentTask?: number } | null> }) =>
  async (key: string): Promise<number | undefined> => {
    const lane = await registry.read(key);
    return lane?.task ?? lane?.parentTask;
  };

type Task = Record<string, unknown> & { readonly id: number; readonly workspaceId: number; readonly dependsOn: readonly number[] };

class Unreadable extends Error {}

const asTask = (raw: unknown, what: string): Task => {
  if (!isRecord(raw) || !isId(raw.id) || !isId(raw.workspaceId)) throw new Unreadable(`toodo-server returned ${what} without id or workspaceId`);
  const dependsOn = raw.dependsOn ?? [];
  if (!Array.isArray(dependsOn) || !dependsOn.every(isId)) throw new Unreadable(`toodo-server returned task #${raw.id} with unreadable dependsOn`);
  return { ...raw, id: raw.id, workspaceId: raw.workspaceId, dependsOn };
};

const asTasks = (raw: unknown): Task[] => {
  if (!Array.isArray(raw)) throw new Unreadable("toodo-server list_tasks did not answer a task list");
  return raw.map((t) => asTask(t, "a task"));
};

/** The ids related to `id` in a `list_task_relations` reply (links go both ways). */
const relatedIds = (relations: unknown, id: number): number[] => {
  if (!Array.isArray(relations)) throw new Unreadable("toodo-server list_task_relations did not answer a relation list");
  const out = new Set<number>();
  for (const r of relations) {
    if (!isRecord(r) || !isId(r.taskId) || !isId(r.relatedId)) throw new Unreadable("toodo-server returned an unreadable task relation");
    if (r.taskId === id) out.add(r.relatedId);
    if (r.relatedId === id) out.add(r.taskId);
  }
  return [...out].sort((a, b) => a - b);
};

const summary = (t: Task) => ({ id: t.id, workspaceId: t.workspaceId, title: t.title, status: t.status, resolution: t.resolution ?? null, dependsOn: t.dependsOn });

/** The start of the task's completion note on one line, or null; redacted first, as the cut could split a secret. */
const conclusionOf = (t: Task): string | null =>
  typeof t.completionNote === "string" ? [...oneLine(redactSecrets(t.completionNote))].slice(0, CONCLUSION_MAX).join("") || null : null;

type DocumentPart = { readonly document: Record<string, unknown> & { readonly taskId: number; readonly revision: unknown }; readonly text: string; readonly nextOffset: number | null };

const asPart = (raw: unknown, id: number, offset: number): DocumentPart => {
  if (!isRecord(raw) || !isRecord(raw.document) || !isId(raw.document.taskId) || typeof raw.text !== "string"
    || !(raw.nextOffset === null || (isId(raw.nextOffset) && raw.nextOffset > offset))) {
    throw new Unreadable(`toodo-server returned an unreadable part of document ${id}`);
  }
  return raw as DocumentPart;
};

/** `text` cut to `cap` UTF-8 bytes (never inside a character). */
const capText = (text: string, cap: number): { text: string; truncated: boolean } => {
  const bytes = Buffer.from(text, "utf8");
  if (bytes.length <= cap) return { text, truncated: false };
  return { text: new TextDecoder().decode(bytes.subarray(0, cap)).replace(/\uFFFD$/, ""), truncated: true };
};

export const laneToodoReader = (deps: {
  readonly client: () => ToodoRawReader;
  /** The lane's recorded task (registryTaskOf); undefined means the lane has no task to read through. */
  readonly taskOf: (key: string) => Promise<number | undefined>;
  readonly log: (line: string) => void;
}): LaneToodoReader => async (key, request) => {
  const refuse = (code: string, detail: string): Extract<LaneToodoResult, { ok: false }> => {
    deps.log(`TOODO_LANE_READ_DENIED lane=${key} op=${request.op} code=${code}`);
    return { ok: false, code, detail };
  };
  try {
    const ownId = await deps.taskOf(key);
    if (ownId === undefined) return refuse("TOODO_LANE_NO_TASK", `${key} has no recorded Toodo task (dori launch --task <id> records one), so it has no task to read through`);
    const api = deps.client();
    const ownRaw = await api.raw("get_task", { id: ownId });
    if (ownRaw === undefined) return refuse("TOODO_LANE_NO_TASK", `toodo has no task #${ownId} (archived or deleted)`);
    const own = asTask(ownRaw, `task #${ownId}`);
    const relations = await api.raw("list_task_relations", {});
    const ownLinks = new Set([...own.dependsOn, ...relatedIds(relations, ownId)]);
    const inScope = (t: Task): boolean => t.id === ownId || t.workspaceId === own.workspaceId || ownLinks.has(t.id);
    /** The task with this id when the lane may read it, else the refusal. */
    const open = async (id: number): Promise<{ readonly raw: unknown; readonly task: Task } | Extract<LaneToodoResult, { ok: false }>> => {
      const raw = id === ownId ? ownRaw : await api.raw("get_task", { id });
      if (raw === undefined) return refuse("TOODO_LANE_NOT_FOUND", `toodo has no task #${id} (archived or deleted)`);
      const task = id === ownId ? own : asTask(raw, `task #${id}`);
      if (inScope(task)) return { raw, task };
      return refuse("TOODO_LANE_OUT_OF_SCOPE", `#${id} is in another workspace and is neither a dependency nor a related task of #${ownId}; a lane reads its own task, the tasks it depends on or is related to, and the tasks of its own workspace`);
    };
    let value: unknown;
    if (request.op === "search") {
      const found = await api.raw("search_tasks", { query: request.query, limit: SEARCH_ASK, workspaceId: own.workspaceId });
      if (!Array.isArray(found) || !found.every(isId)) throw new Unreadable("toodo-server search_tasks did not answer a list of task ids");
      const numbered = Number(/^#?(\d+)$/.exec(request.query)?.[1]);
      const ids = [...new Set(isId(numbered) ? [numbered, ...found] : found)];
      const tasks = ids.length ? asTasks(await api.raw("list_tasks", { filter: { ids } }) ?? []) : [];
      // An older server ignores workspaceId and answers for every workspace, and a number may be any task's.
      const hits = ids.flatMap((id) => tasks.filter((t) => t.id === id && t.workspaceId === own.workspaceId));
      value = {
        workspaceId: own.workspaceId, query: request.query,
        tasks: hits.slice(0, LANE_TOODO_SEARCH_LIMIT).map((t) => ({ ...summary(t), conclusion: conclusionOf(t) })),
        more: hits.length > LANE_TOODO_SEARCH_LIMIT || found.length === SEARCH_ASK,
      };
    } else if (request.op === "document") {
      const { id, offset = 0 } = request;
      const readPart = async (from: number): Promise<DocumentPart | undefined> => {
        const raw = await api.raw("get_task_document", { id, offset: from });
        return raw === undefined ? undefined : asPart(raw, id, from);
      };
      const first = await readPart(0);
      if (!first) return refuse("TOODO_LANE_NOT_FOUND", `toodo has no document ${id}, or its task is archived; list a task's documents with dori toodo context <task id>`);
      const opened = await open(first.document.taskId);
      if ("ok" in opened) return opened;
      let { text, nextOffset } = first;
      while (nextOffset !== null) {
        const part = await readPart(nextOffset);
        if (!part || part.document.revision !== first.document.revision) throw new Unreadable(`document ${id} changed while it was read; read it again from the start`);
        text += part.text;
        nextOffset = part.nextOffset;
      }
      // Offsets count the redacted text: a part of the stored one could start or end inside a secret.
      const shown = [...redactSecrets(text)];
      const end = offset + DOCUMENT_PART;
      value = { document: first.document, text: shown.slice(offset, end).join(""), nextOffset: end < shown.length ? end : null };
    } else {
      const id = request.id ?? ownId;
      const opened = await open(id);
      if ("ok" in opened) return opened;
      const { raw, task } = opened;
      const related = relatedIds(relations, id);
      const linkIds = [...new Set([...task.dependsOn, ...related])];
      const linked = linkIds.length ? asTasks(await api.raw("list_tasks", { filter: { ids: linkIds } }) ?? []) : [];
      const readable = new Map(linked.filter(inScope).map((t) => [t.id, t]));
      const context = request.op === "context"
        ? await api.raw("get_task_context", { id }).catch((e: unknown) => { if (isUnknownCommand(e)) return undefined; throw e; })
        : undefined;
      if (context === undefined) {
        const show = (ids: readonly number[]) => ids.map((n) => { const t = readable.get(n); return t ? summary(t) : { id: n }; });
        value = { task: raw, dependsOn: show(task.dependsOn), related: show(related) };
      } else {
        if (!isRecord(context) || !Array.isArray(context.prerequisites) || !Array.isArray(context.related)) throw new Unreadable(`toodo-server returned an unreadable context of task #${id}`);
        const show = (items: readonly unknown[]) => items.flatMap((t) => !isRecord(t) || !isId(t.id) ? [] : [readable.has(t.id) ? t : { id: t.id }]);
        const shown = { ...context, prerequisites: show(context.prerequisites), related: show(context.related) };
        value = JSON.parse(JSON.stringify(shown), (_, v: unknown) => (typeof v === "string" ? dropCutWord(v) : v));
      }
    }
    deps.log(`TOODO_LANE_READ lane=${key} op=${request.op}`);
    const { text, truncated } = capText(redactSecrets(JSON.stringify(value, null, 2)), LANE_TOODO_OUTPUT_CAP);
    return { ok: true, text, truncated };
  } catch (e) {
    return refuse("TOODO_LANE_UNREADABLE", (e instanceof Error ? e.message : String(e)).replace(/\s+/g, " ").slice(0, 300));
  }
};
