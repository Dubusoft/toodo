import { readFileSync } from "node:fs";

import type { GitHubView } from "../../../../../src/lib/remote-access.ts";
import { isRecord } from "./guards.ts";
import { OWNER_REF_INVALID, ownerMessageWhy, type OwnerRefMessage, ownerRefTarget, type ToodoTask } from "./autopilot.ts";
import type { TaskContext } from "./task-context.ts";

/**
 * The toodo-server clients. ToodoClient reads for autopilot: `list_tasks`, `get_task` and `get_workspace` over
 * `POST <url>/api/rpc/<command>` with the bearer token read from `tokenFile` (the same url and token file as the toodo
 * event stream). A read that gets no answer (network error, timeout) or a 429 or 5xx is sent again after
 * TOODO_RETRY_DELAY_MS, TOODO_READ_ATTEMPTS times in all: every command is a read, so repeating one is safe. Every
 * failure left (token file missing or empty, the last attempt failing, another non-200, a reply that is not a task
 * list) throws ToodoUnreadable, so a caller maps any of them to `toodo-unreadable`. A missing task on `get_task` (404)
 * is undefined, not an error. In a task list, a task not marked for autopilot whose shape the predicate cannot read is
 * left out with a TOODO_TASK_SKIPPED log line instead (it reads as absent, and an absent prerequisite is not
 * satisfied); a marked one still throws.
 * ToodoWriter (below) writes to a task over the MCP endpoint and reads every write back.
 */

export const TOODO_TIMEOUT_MS = 10_000;
/** A chat attachment's upload or download: files run to toodo-server's 25 MB limit, so they get longer than a tool call. */
const TOODO_FILE_TIMEOUT_MS = 120_000;
/** Kept small: the autopilot executor reads under the launch lock, so every retry holds it longer. */
const TOODO_READ_ATTEMPTS = 2;
const TOODO_RETRY_DELAY_MS = 500;
/** The GitHub App check of `dori repos add` waits this long for the server. */
const GITHUB_VIEW_TIMEOUT_MS = 5_000;
/** list_tasks takes at most this many ids per call. */
const TOODO_MAX_IDS = 500;
/** The most characters get_task_context answers with; a smaller reply cuts the prerequisites a brief takes. */
const TOODO_CONTEXT_CHARS = 24_000;
/** list_tasks returns at most this many tasks per page (its `limit`, highest ids first). */
export const TOODO_PAGE_SIZE = 500;

export type ToodoClientConfig = { readonly url: string; readonly tokenFile: string };
export type ToodoFetch = (url: string, init: RequestInit) => Promise<Response>;

/** The read commands of toodo-server's `/api/rpc` that ToodoClient sends (all in toodo's read-only device scope). */
export type ToodoReadCommand =
  | "list_tasks" | "search_tasks" | "get_task" | "get_task_context" | "get_task_document" | "get_workspace"
  | "list_task_relations" | "get_chat_message" | "list_chat";

export class ToodoUnreadable extends Error {
  constructor(message: string, readonly status?: number, readonly unknownCommand = false) {
    super(message);
    this.name = "ToodoUnreadable";
  }
}

/** Whether toodo-server is too old to know a command (ToodoClient.raw answers undefined for a missing record). */
export const isUnknownCommand = (e: unknown): boolean => e instanceof ToodoUnreadable && e.unknownCommand;

/** The token in `tokenFile`; `fail` builds the error for a file that cannot be read or is empty. */
export const readToken = (tokenFile: string, fail: (message: string) => Error): string => {
  let token: string;
  try { token = readFileSync(tokenFile, "utf8").trim(); } catch (e) {
    throw fail(`cannot read the token file ${tokenFile}: ${e instanceof Error && "code" in e ? String(e.code) : String(e)}`);
  }
  if (!token) throw fail(`the token file ${tokenFile} is empty`);
  return token;
};

/**
 * The account's GitHub App state as the Toodo server reports it (`GET <url>/api/github`), read once with a short
 * timeout and no retry: a caller that only advises (`dori repos add`) must not wait on it. Every failure (token file,
 * request, a status other than 200, a reply that is not a GitHubView) throws ToodoUnreadable; a server without the
 * route answers 404, which the error carries as its status.
 */
export const readGitHubView = async (
  config: ToodoClientConfig,
  deps: { readonly fetch?: ToodoFetch; readonly timeoutMs?: number } = {},
): Promise<GitHubView> => {
  const token = readToken(config.tokenFile, (message) => new ToodoUnreadable(message));
  const url = `${config.url.replace(/\/+$/, "")}/api/github`;
  let response: Response;
  let text: string;
  try {
    response = await (deps.fetch ?? ((u, init) => fetch(u, init)))(url, {
      headers: { authorization: `Bearer ${token}` },
      signal: AbortSignal.timeout(deps.timeoutMs ?? GITHUB_VIEW_TIMEOUT_MS),
    });
    text = await response.text();
  } catch (e) {
    throw new ToodoUnreadable(`toodo-server GET ${url} failed: ${e instanceof Error ? e.message : String(e)}`);
  }
  if (response.status !== 200) throw new ToodoUnreadable(`toodo-server GET ${url} answered HTTP ${response.status}`, response.status);
  let reply: unknown;
  try { reply = JSON.parse(text); } catch { throw new ToodoUnreadable(`toodo-server GET ${url} answered non-JSON`); }
  if (isRecord(reply) && reply.state === "signed-out") return { state: "signed-out" };
  if (!isRecord(reply) || reply.state !== "connected" || !Array.isArray(reply.installations)
    || !(reply.installUrl === null || typeof reply.installUrl === "string")) {
    throw new ToodoUnreadable(`toodo-server GET ${url} answered an unreadable GitHub state`);
  }
  return reply as GitHubView;
};

const isId = (v: unknown): v is number => Number.isSafeInteger(v) && (v as number) >= 0;
const STATUSES = new Set(["planned", "in_progress", "in_review", "done"]);
const RESOLUTIONS = new Set(["merged", "completed", "not_adopted"]);
/** The progress note toodo-server records with `wait_task` (`Waiting until <time>`, or `Wait changed: waiting until <time>`). */
const WAIT_SET_NOTE = /^(Waiting until |Wait changed: waiting until )/;

type TimelineEntry = { readonly status: ToodoTask["status"]; readonly reason?: string | null };

/**
 * The predicate's fields of one task as toodo-server returns it, with its status moves, oldest first; ToodoUnreadable on a
 * shape the predicate cannot read.
 */
const readTask = (raw: unknown): { readonly task: ToodoTask; readonly timeline: readonly TimelineEntry[] } => {
  const bad = (what: string): never => { throw new ToodoUnreadable(`toodo-server returned a task with ${what}`); };
  if (!isRecord(raw) || !isId(raw.id)) return bad("no id");
  const id = raw.id;
  if (!isId(raw.workspaceId)) return bad(`no workspaceId (#${id})`);
  if (typeof raw.title !== "string" || typeof raw.description !== "string") return bad(`no title or description (#${id})`);
  if (typeof raw.status !== "string" || !STATUSES.has(raw.status)) return bad(`status ${JSON.stringify(raw.status)} (#${id})`);
  const resolution = raw.resolution ?? null;
  if (resolution !== null && (typeof resolution !== "string" || !RESOLUTIONS.has(resolution))) return bad(`resolution ${JSON.stringify(resolution)} (#${id})`);
  const dependsOn = raw.dependsOn ?? [];
  if (!Array.isArray(dependsOn) || !dependsOn.every(isId)) return bad(`unreadable dependsOn (#${id})`);
  const refs = raw.refs ?? [];
  if (!Array.isArray(refs) || !refs.every((r) => typeof r === "string")) return bad(`unreadable refs (#${id})`);
  const criteria = raw.criteria ?? [];
  if (!Array.isArray(criteria) || !criteria.every((c) => isRecord(c) && isId(c.id) && typeof c.text === "string"
    && typeof c.kind === "string" && (c.target == null || typeof c.target === "string"))) return bad(`unreadable criteria (#${id})`);
  const wait = raw.wait ?? null;
  if (wait !== null && (!isRecord(wait) || typeof wait.until !== "number" || typeof wait.status !== "string")) return bad(`unreadable wait (#${id})`);
  const autopilot = raw.autopilot ?? false;
  if (typeof autopilot !== "boolean") return bad(`unreadable autopilot (#${id})`);
  const autopilotAt = raw.autopilotAt ?? null;
  if (autopilotAt !== null && typeof autopilotAt !== "number") return bad(`unreadable autopilotAt (#${id})`);
  const resumeRequestedAt = raw.resumeRequestedAt ?? null;
  if (resumeRequestedAt !== null && typeof resumeRequestedAt !== "number") return bad(`unreadable resumeRequestedAt (#${id})`);
  const dueDate = raw.dueDate ?? null;
  if (dueDate !== null && typeof dueDate !== "string") return bad(`unreadable dueDate (#${id})`);
  const milestones = raw.milestones ?? null;
  if (milestones !== null && !isRecord(milestones)) return bad(`unreadable milestones (#${id})`);
  const pausedAt = milestones?.pausedAt ?? null;
  if (pausedAt !== null && typeof pausedAt !== "number") return bad(`unreadable milestones.pausedAt (#${id})`);
  const completedAt = milestones?.completedAt ?? null;
  if (completedAt !== null && typeof completedAt !== "number") return bad(`unreadable milestones.completedAt (#${id})`);
  const completionNote = raw.completionNote ?? null;
  if (completionNote !== null && typeof completionNote !== "string") return bad(`unreadable completionNote (#${id})`);
  const notes = raw.notes ?? [];
  if (!Array.isArray(notes) || !notes.every((n) => isRecord(n) && typeof n.kind === "string" && typeof n.body === "string" && typeof n.at === "number")) return bad(`unreadable notes (#${id})`);
  const timeline = raw.timeline ?? [];
  if (!Array.isArray(timeline) || !timeline.every((e) => isRecord(e) && typeof e.status === "string" && STATUSES.has(e.status)
    && (e.reason === undefined || e.reason === null || typeof e.reason === "string"))) return bad(`unreadable timeline (#${id})`);
  const moves = timeline as TimelineEntry[];
  const pausedReason = pausedAt === null ? undefined : moves.findLast((e) => e.status === "planned")?.reason;
  const waitSet = (notes as { kind: string; body: string; at: number }[]).filter((n) => n.kind === "progress" && WAIT_SET_NOTE.test(n.body)).map((n) => n.at);
  const task: ToodoTask = {
    id, workspaceId: raw.workspaceId, title: raw.title, description: raw.description, status: raw.status as ToodoTask["status"],
    resolution: resolution as ToodoTask["resolution"], dependsOn: dependsOn as number[], refs: refs as string[],
    criteria: (criteria as Record<string, unknown>[]).map((c) => ({
      id: c.id as number, text: c.text as string, kind: c.kind as string, ...(typeof c.target === "string" ? { target: c.target } : {}),
    })),
    wait: wait === null ? null : { until: (wait as { until: number }).until, status: (wait as { status: string }).status },
    autopilot, dueDate, pausedAt, waitSetAt: waitSet.length ? Math.max(...waitSet) : null,
    ...(pausedReason ? { pausedReason } : {}),
    ...(autopilotAt !== null ? { autopilotAt } : {}),
    ...(resumeRequestedAt !== null ? { resumeRequestedAt } : {}),
    ...(completedAt !== null ? { completedAt } : {}),
    ...(completionNote ? { completionNote } : {}),
    ...(notes.length > 0 ? { notes: (notes as Record<string, unknown>[]).map((n) => ({
      kind: n.kind as string, body: n.body as string, ...(typeof n.closedAt === "number" ? { closed: true as const } : {}), ...(n.decidedBy === "owner" ? { byOwner: true as const } : {}),
    })) } : {}),
  };
  return { task, timeline: moves };
};

const toTask = (raw: unknown): ToodoTask => readTask(raw).task;

/** A task with its first start and its latest status move, as `get_task` shows them (`milestones.startedAt`, the last `timeline` entry). */
export type ToodoTaskMoves = {
  readonly task: ToodoTask;
  /** Seconds; null when work never started. */
  readonly startedAt: number | null;
  /** null when the timeline is empty. */
  readonly latest: { readonly status: ToodoTask["status"]; readonly reason: string | null } | null;
};

const toTaskMoves = (raw: unknown): ToodoTaskMoves => {
  const { task, timeline } = readTask(raw);
  const bad = (what: string): never => { throw new ToodoUnreadable(`toodo-server returned a task with ${what} (#${task.id})`); };
  const record = raw as Record<string, unknown>;
  const milestones = record.milestones ?? null;
  const startedAt = isRecord(milestones) ? milestones.startedAt ?? null : null;
  if (startedAt !== null && typeof startedAt !== "number") return bad("unreadable milestones.startedAt");
  const last = timeline.at(-1);
  return {
    task, startedAt,
    latest: last === undefined ? null : { status: last.status, reason: last.reason ?? null },
  };
};

const isTextOrNull = (v: unknown): v is string | null => v === null || typeof v === "string";

const toTaskContext = (raw: unknown): TaskContext => {
  const prerequisites = isRecord(raw) ? raw.prerequisites : undefined;
  if (!Array.isArray(prerequisites) || !prerequisites.every((p) => isRecord(p) && isId(p.id) && typeof p.title === "string"
    && typeof p.status === "string" && isTextOrNull(p.resolution) && isTextOrNull(p.conclusion)
    && Array.isArray(p.decisions) && p.decisions.every((d) => typeof d === "string"))) {
    throw new ToodoUnreadable("toodo-server get_task_context answered unreadable prerequisites");
  }
  return { prerequisites };
};

/** The tasks of a `list_tasks` reply; one that toTask cannot read is skipped and logged unless it is (or may be) marked for autopilot. */
const toTasks = (reply: readonly unknown[], log: (line: string) => void): ToodoTask[] => {
  const out: ToodoTask[] = [];
  for (const raw of reply) {
    try { out.push(toTask(raw)); } catch (e) {
      if (!(e instanceof ToodoUnreadable) || !isRecord(raw) || (raw.autopilot ?? false) !== false) throw e;
      log(`TOODO_TASK_SKIPPED ${isId(raw.id) ? `#${raw.id}` : "(no id)"} not marked for autopilot: ${e.message}`);
    }
  }
  return out;
};

/** A chat message of `get_chat_message` or `list_chat`, as an owner ref check reads it. */
const toChatMessage = (raw: unknown, command: ToodoReadCommand): OwnerRefMessage => {
  if (!isRecord(raw) || !isId(raw.id) || !isId(raw.channelId) || !(raw.threadId === null || raw.threadId === undefined || isId(raw.threadId)) || typeof raw.author !== "string") {
    throw new ToodoUnreadable(`toodo-server ${command} returned an unreadable chat message`);
  }
  return { id: raw.id, channelId: raw.channelId, threadId: (raw.threadId as number | null | undefined) ?? null, author: raw.author };
};

export class ToodoClient {
  private readonly fetch: ToodoFetch;
  private readonly timeoutMs: number;
  private readonly log: (line: string) => void;
  private readonly sleep: (ms: number) => Promise<void>;

  /** `log` receives the TOODO_TASK_SKIPPED lines (default: stderr). */
  constructor(
    private readonly config: ToodoClientConfig,
    deps: {
      readonly fetch?: ToodoFetch; readonly timeoutMs?: number; readonly log?: (line: string) => void;
      readonly sleep?: (ms: number) => Promise<void>;
    } = {},
  ) {
    this.fetch = deps.fetch ?? ((url, init) => fetch(url, init));
    this.timeoutMs = deps.timeoutMs ?? TOODO_TIMEOUT_MS;
    this.log = deps.log ?? ((line) => { console.error(line); });
    this.sleep = deps.sleep ?? ((ms) => new Promise((resolve) => setTimeout(resolve, ms)));
  }

  private token(): string {
    return readToken(this.config.tokenFile, (message) => new ToodoUnreadable(message));
  }

  /** One read command; `allow404` returns undefined on 404 instead of throwing. */
  private async call(command: ToodoReadCommand, args: unknown, allow404 = false): Promise<unknown> {
    const url = `${this.config.url.replace(/\/+$/, "")}/api/rpc/${command}`;
    const token = this.token();
    for (let attempt = 1; ; attempt++) {
      const last = attempt === TOODO_READ_ATTEMPTS;
      const tried = attempt > 1 ? ` (tried ${attempt} times)` : "";
      let response: Response;
      let text: string;
      try {
        response = await this.fetch(url, {
          method: "POST",
          headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
          body: JSON.stringify(args),
          signal: AbortSignal.timeout(this.timeoutMs),
        });
        text = await response.text();
      } catch (e) {
        if (!last) { await this.sleep(TOODO_RETRY_DELAY_MS); continue; }
        throw new ToodoUnreadable(`toodo-server ${command} at ${url} failed${tried}: ${e instanceof Error ? e.message : String(e)}`);
      }
      // An older toodo-server answers an unknown command 404 as well; that is no missing record.
      if (allow404 && response.status === 404 && !text.includes(`"unknownCommand"`)) return undefined;
      if (response.status === 404 && text.includes(`"unknownCommand"`)) {
        throw new ToodoUnreadable(`toodo-server does not know ${command}; update it with \`toodo update\``, 404, true);
      }
      if (!last && (response.status === 429 || response.status >= 500)) { await this.sleep(TOODO_RETRY_DELAY_MS); continue; }
      if (response.status !== 200) throw new ToodoUnreadable(`toodo-server ${command} answered HTTP ${response.status}${response.status === 401 ? " (the token was refused)" : ""}${tried}`, response.status);
      try { return JSON.parse(text) as unknown; } catch { throw new ToodoUnreadable(`toodo-server ${command} answered non-JSON`); }
    }
  }

  /**
   * One read command's reply as toodo-server sends it, unparsed (undefined on 404): what a lane's `dori toodo` shows
   * (toodo-lane-read.ts). Only read commands are typed, so a lane's request can never reach a write.
   */
  raw(command: ToodoReadCommand, args: unknown): Promise<unknown> {
    return this.call(command, args, true);
  }

  /** The tasks with these ids that toodo still has (archived or deleted ones are absent), in batches of TOODO_MAX_IDS. */
  async tasksByIds(ids: readonly number[]): Promise<ToodoTask[]> {
    const unique = [...new Set(ids)];
    const out: ToodoTask[] = [];
    for (let i = 0; i < unique.length; i += TOODO_MAX_IDS) {
      const reply = await this.call("list_tasks", { filter: { ids: unique.slice(i, i + TOODO_MAX_IDS) } });
      if (!Array.isArray(reply)) throw new ToodoUnreadable("toodo-server list_tasks did not answer a task list");
      out.push(...toTasks(reply, this.log));
    }
    return out;
  }

  /**
   * The planned tasks marked for autopilot, of every workspace. The RPC task filter has no autopilot key, so this reads
   * every planned task and keeps the marked ones.
   */
  async flaggedTasks(): Promise<ToodoTask[]> {
    const reply = await this.call("list_tasks", { filter: { statuses: ["planned"] } });
    if (!Array.isArray(reply)) throw new ToodoUnreadable("toodo-server list_tasks did not answer a task list");
    return toTasks(reply, this.log).filter((t) => t.autopilot);
  }

  /**
   * Every task with one of `statuses`, of one workspace or of all, and completed since `completedSince` (seconds) when
   * given, read in pages of TOODO_PAGE_SIZE: toodo-server answers the highest ids first, and each next page asks for
   * the ids below the lowest one read, until a page comes back short.
   */
  async tasksWhere(filter: { readonly workspaceId?: number; readonly statuses: readonly ToodoTask["status"][]; readonly completedSince?: number }): Promise<ToodoTask[]> {
    const out: ToodoTask[] = [];
    let before: number | undefined;
    for (;;) {
      const reply = await this.call("list_tasks", { filter: { ...filter, limit: TOODO_PAGE_SIZE, ...(before !== undefined ? { before } : {}) } });
      if (!Array.isArray(reply)) throw new ToodoUnreadable("toodo-server list_tasks did not answer a task list");
      out.push(...toTasks(reply, this.log));
      const ids = reply.map((raw) => (isRecord(raw) ? raw.id : undefined)).filter(isId);
      if (reply.length < TOODO_PAGE_SIZE || ids.length === 0) return out;
      before = Math.min(...ids);
    }
  }

  /** One task, or undefined when toodo-server has no such task (missing or archived). */
  async task(id: number): Promise<ToodoTask | undefined> {
    const reply = await this.call("get_task", { id }, true);
    return reply === undefined ? undefined : toTask(reply);
  }

  /**
   * What a brief takes of task `id`'s context (task-context.ts), or undefined when toodo-server is older than
   * `get_task_context`. It only adds to a brief, so any other failure is logged and undefined too.
   */
  async taskContext(id: number): Promise<TaskContext | undefined> {
    try {
      const reply = await this.call("get_task_context", { id, limit: TOODO_CONTEXT_CHARS });
      return toTaskContext(reply);
    } catch (e) {
      if (!(e instanceof ToodoUnreadable)) throw e;
      if (!isUnknownCommand(e)) this.log(`TOODO_CONTEXT_SKIPPED #${id} the brief goes without its prerequisites' records: ${e.message}`);
      return undefined;
    }
  }

  /** One task with its start and latest status move (ToodoTaskMoves), or undefined when toodo-server has no such task. */
  async taskMoves(id: number): Promise<ToodoTaskMoves | undefined> {
    const reply = await this.call("get_task", { id }, true);
    return reply === undefined ? undefined : toTaskMoves(reply);
  }

  /**
   * Why each checkable owner ref among `refs` (autopilot.ts ownerRefTarget) names no owner's chat message, by ref; refs
   * that check out or cannot be checked are left out, and nothing is read when none is checkable. One `get_chat_message`
   * per distinct message (404: it does not exist) and one walk of `list_chat` pages per distinct thread, until an owner
   * (author `user`) message or the thread's first page (404: the thread does not exist).
   */
  async ownerRefFailures(refs: readonly string[]): Promise<Map<string, string>> {
    const messages = new Map<number, Promise<OwnerRefMessage | null>>();
    const threads = new Map<number, Promise<boolean | null>>();
    const message = (id: number) => messages.get(id) ?? messages.set(id, this.call("get_chat_message", { id }, true)
      .then((reply) => (reply === undefined ? null : toChatMessage(reply, "get_chat_message")))).get(id)!;
    const thread = (id: number) => threads.get(id) ?? threads.set(id, this.threadHasOwnerMessage(id)).get(id)!;
    const failures = new Map<string, string>();
    await Promise.all([...new Set(refs)].map(async (ref) => {
      const target = ownerRefTarget(ref);
      if (target === undefined) return;
      let why: string | undefined;
      if (target.kind === "invalid") why = OWNER_REF_INVALID;
      else if (target.kind === "message") why = ownerMessageWhy(target, await message(target.message));
      else {
        const found = await thread(target.thread);
        why = found === null ? `thread ${target.thread} does not exist` : found ? undefined : `thread ${target.thread} has no owner message`;
      }
      if (why !== undefined) failures.set(ref, why);
    }));
    return failures;
  }

  /** Whether thread `id` holds a message of the owner (author `user`); null when toodo-server has no such thread. */
  private async threadHasOwnerMessage(id: number): Promise<boolean | null> {
    for (let before: number | undefined; ;) {
      const reply = await this.call("list_chat", { place: { thread: id }, ...(before !== undefined ? { before } : {}) }, true);
      if (reply === undefined) return null;
      if (!isRecord(reply) || !Array.isArray(reply.messages)) throw new ToodoUnreadable("toodo-server list_chat did not answer a chat page");
      const page = reply.messages.map((raw) => toChatMessage(raw, "list_chat"));
      if (page.some((m) => m.author === "user")) return true;
      if (reply.hasEarlier !== true || page.length === 0) return false;
      before = Math.min(...page.map((m) => m.id));
    }
  }

  /**
   * A workspace's optional `repository` (free text toodo does not interpret), the default repo of its autopilot tasks;
   * null when it has none or toodo-server has no such workspace.
   */
  async workspaceRepository(workspaceId: number): Promise<string | null> {
    return (await this.workspace(workspaceId))?.repository ?? null;
  }

  /**
   * A workspace's `name`, `repository` and `machine` (the Dori runner it lives on, `local` for toodo-server's host), each
   * null when unset; undefined when toodo-server has no such workspace.
   */
  async workspace(workspaceId: number): Promise<{ readonly name: string | null; readonly repository: string | null; readonly machine: string | null } | undefined> {
    const reply = await this.call("get_workspace", { id: workspaceId }, true);
    if (reply === undefined) return undefined;
    const text = (key: string): string | null => {
      const value = isRecord(reply) ? reply[key] ?? null : undefined;
      if (value !== null && typeof value !== "string") throw new ToodoUnreadable(`toodo-server get_workspace returned workspace ${workspaceId} with an unreadable ${key}`);
      return value;
    };
    return { name: text("name"), repository: text("repository"), machine: text("machine") };
  }
}

/** The `code` of a ToodoWriteFailed for a tool the toodo-server lacks (an older server answers JSON-RPC -32602 "tool not found"). */
export const TOODO_TOOL_NOT_FOUND = "toolNotFound";

/** A refused, unanswered or unconfirmed toodo write; `code` is toodo's error code when the server gave one (e.g. `taskNotFound`). */
export class ToodoWriteFailed extends Error {
  constructor(message: string, readonly code?: string) {
    super(message);
    this.name = "ToodoWriteFailed";
  }
}

/** The fields of a task that ToodoWriter's writes change, as `get_task` shows them. */
export type ToodoTaskRecord = {
  readonly id: number;
  readonly status: ToodoTask["status"];
  readonly resolution: ToodoTask["resolution"];
  readonly refs: readonly string[];
  /** Whether the owner's Resume waits for a lane (`resumeRequestedAt`). */
  readonly resumeRequested?: true;
  /** Oldest first; `kind` is `progress`, `decision` or `blocker`. */
  readonly notes: readonly { readonly kind: string; readonly body: string }[];
  /** `state` is `pending`, `met` or `failed`; `text` is empty when toodo sent none. */
  readonly criteria: readonly {
    readonly id: number; readonly text: string; readonly kind: string; readonly target?: string | null;
    readonly state: string; readonly evidence: string | null;
  }[];
};

/** A decision a lane handed in, with the texts it gets on a newer and on an older server. */
export type LaneDecision = {
  /** The decision and why, without who took it unless `decidedBy` cannot say it. */
  readonly text: string;
  readonly decidedBy: "owner" | "agent";
  /** `text` with who took it, for a server whose decisions have no field for it. */
  readonly signed: string;
};

/** A confirmed write: `wrote` is false when the task already was in the wanted state and nothing was sent. */
export type ToodoWrite = { readonly wrote: boolean; readonly task: ToodoTaskRecord };

/**
 * The task of a `get_task` reply: toodo-server's MCP wraps it with its links (`{task, dependsOn, dependents, related,
 * ...}`); a bare task is read as is.
 */
const toTaskRecord = (reply: unknown): ToodoTaskRecord => {
  const raw = isRecord(reply) && isRecord(reply.task) ? reply.task : reply;
  const bad = (what: string): never => { throw new ToodoWriteFailed(`toodo-server get_task returned a task with ${what}`); };
  if (!isRecord(raw) || !isId(raw.id)) return bad("no id");
  const id = raw.id;
  if (typeof raw.status !== "string" || !STATUSES.has(raw.status)) return bad(`status ${JSON.stringify(raw.status)} (#${id})`);
  const resolution = raw.resolution ?? null;
  if (resolution !== null && (typeof resolution !== "string" || !RESOLUTIONS.has(resolution))) return bad(`resolution ${JSON.stringify(resolution)} (#${id})`);
  const refs = raw.refs ?? [];
  if (!Array.isArray(refs) || !refs.every((r) => typeof r === "string")) return bad(`unreadable refs (#${id})`);
  const notes = raw.notes ?? [];
  if (!Array.isArray(notes) || !notes.every((n) => isRecord(n) && typeof n.kind === "string" && typeof n.body === "string")) return bad(`unreadable notes (#${id})`);
  const criteria = raw.criteria ?? [];
  if (!Array.isArray(criteria) || !criteria.every((c) => isRecord(c) && isId(c.id) && typeof c.kind === "string" && typeof c.state === "string"
    && (c.target == null || typeof c.target === "string")
    && (c.evidence === undefined || c.evidence === null || typeof c.evidence === "string"))) return bad(`unreadable criteria (#${id})`);
  return {
    id, status: raw.status as ToodoTask["status"], resolution: resolution as ToodoTask["resolution"], refs: refs as string[],
    ...(typeof raw.resumeRequestedAt === "number" ? { resumeRequested: true as const } : {}),
    notes: (notes as Record<string, unknown>[]).map((n) => ({ kind: n.kind as string, body: n.body as string })),
    criteria: (criteria as Record<string, unknown>[]).map((c) => ({
      id: c.id as number, text: typeof c.text === "string" ? c.text : "", kind: c.kind as string, state: c.state as string, evidence: (c.evidence as string | null | undefined) ?? null,
      ...(typeof c.target === "string" ? { target: c.target } : {}),
    })),
  };
};

const hasRefs = (task: ToodoTaskRecord, refs: readonly string[]): boolean => refs.every((r) => task.refs.includes(r));

/** A chat attachment as toodo-server lists it on a message and answers an upload with. */
export type ToodoAttachment = { readonly id: number; readonly name: string; readonly contentType: string; readonly size: number };

/** A file to attach to a chat message: its name, bytes and media type. */
export type ToodoFile = { readonly name: string; readonly data: Uint8Array; readonly contentType: string };

/** The attachment `raw` describes, or undefined when it is not one. */
export const toAttachment = (raw: unknown): ToodoAttachment | undefined =>
  isRecord(raw) && isId(raw.id) && raw.id > 0 && typeof raw.name === "string" && typeof raw.contentType === "string" && isId(raw.size)
    ? { id: raw.id, name: raw.name, contentType: raw.contentType, size: raw.size }
    : undefined;

/**
 * Which newer tool arguments toodo-server's MCP advertises (`tools/list`): `reply_in_chat` `effect_key`, `update_thread`
 * `status_line`, and `ids` on both `take_pending` and `take_deleted_chat`. A conversation lane needs all three.
 * `decided` is `close_chat_actions` `decided_key`: the lock of a card the lead settled records its choice and answer.
 * `form` is `reply_in_chat` `form`: a message can carry a chat form, so a lane's questions can be bundled into one.
 * `formNotice` is the tool `set_form_notice`: an open form can show a notice. `taskDocuments` is the tool
 * `put_task_document`. `keyedDecisions` is `add_progress_note` with both `decided_by` and `effect_key`.
 */
export type ToodoCapabilities = {
  readonly effectKey: boolean; readonly statusLine: boolean; readonly takeIds: boolean; readonly decided: boolean;
  readonly form: boolean; readonly formNotice: boolean; readonly taskDocuments: boolean; readonly keyedDecisions: boolean;
};

export const NO_CAPABILITIES: ToodoCapabilities = {
  effectKey: false, statusLine: false, takeIds: false, decided: false, form: false, formNotice: false,
  taskDocuments: false, keyedDecisions: false,
};

/**
 * The last probe's answer per server URL, shared by every ToodoMcp of this process (callers build one per pass). A
 * probe of another URL drops the others (the writer URL changed); a refused `unknown field` call drops its URL; a
 * failed probe is not kept, so the next asks again.
 */
const capabilityCache = new Map<string, ToodoCapabilities>();

/** Forgets every cached probe (tests). */
export const resetToodoCapabilities = (): void => { capabilityCache.clear(); };

const argumentsOf = (tools: unknown, name: string): readonly string[] => {
  const tool = Array.isArray(tools) ? tools.find((t) => isRecord(t) && t.name === name) : undefined;
  const schema = isRecord(tool) && isRecord(tool.inputSchema) ? tool.inputSchema : undefined;
  return schema && isRecord(schema.properties) ? Object.keys(schema.properties) : [];
};

/**
 * One stateless JSON-RPC `tools/call` to toodo-server's MCP endpoint (`POST <url>/mcp`) with the bearer token read from
 * `tokenFile` on every call. That is the server's `mcp-token`: `/mcp` refuses the web token, and `/api` refuses the MCP
 * token. The tool's JSON text is returned parsed; anything else (no answer, a non-200, a JSON-RPC error, a tool error
 * with toodo's message and code, a result that is not JSON) throws ToodoWriteFailed.
 */
export class ToodoMcp {
  private readonly fetch: ToodoFetch;
  private readonly timeoutMs: number;
  private readonly fileTimeoutMs: number;
  private requestId = 0;

  constructor(private readonly config: ToodoClientConfig, deps: { readonly fetch?: ToodoFetch; readonly timeoutMs?: number; readonly fileTimeoutMs?: number } = {}) {
    this.fetch = deps.fetch ?? ((url, init) => fetch(url, init));
    this.timeoutMs = deps.timeoutMs ?? TOODO_TIMEOUT_MS;
    this.fileTimeoutMs = deps.fileTimeoutMs ?? TOODO_FILE_TIMEOUT_MS;
  }

  private url(path: string): string {
    return `${this.config.url.replace(/\/+$/, "")}${path}`;
  }

  private token(): string {
    return readToken(this.config.tokenFile, (message) => new ToodoWriteFailed(message));
  }

  /** One request to a `/mcp/attachments` route with the MCP token; ToodoWriteFailed when it gets no answer or not `ok`. */
  private async file(what: string, path: string, init: RequestInit, ok: number): Promise<Response> {
    const url = this.url(path);
    let response: Response;
    try {
      response = await this.fetch(url, { ...init, headers: { ...init.headers as Record<string, string>, authorization: `Bearer ${this.token()}` }, signal: AbortSignal.timeout(this.fileTimeoutMs) });
    } catch (e) {
      if (e instanceof ToodoWriteFailed) throw e;
      throw new ToodoWriteFailed(`toodo-server ${what} at ${url} failed: ${e instanceof Error ? e.message : String(e)}`);
    }
    if (response.status !== ok) {
      const detail = (await response.text().catch(() => "")).replace(/\s+/g, " ").slice(0, 160);
      throw new ToodoWriteFailed(`toodo-server ${what} answered HTTP ${response.status}${response.status === 401 ? " (the token was refused)" : ""}${detail ? `: ${detail}` : ""}`);
    }
    return response;
  }

  /**
   * Uploads a file for a chat message (`POST /mcp/attachments?name=`): the returned attachment's id goes into the
   * message's `attachments`. An upload no message takes within a day is dropped by the server.
   */
  async uploadAttachment(file: ToodoFile): Promise<ToodoAttachment> {
    const what = `upload of ${JSON.stringify(file.name)}`;
    const response = await this.file(what, `/mcp/attachments?name=${encodeURIComponent(file.name)}`, {
      method: "POST", headers: { "content-type": file.contentType || "application/octet-stream" }, body: file.data,
    }, 201);
    let raw: unknown;
    try { raw = JSON.parse(await response.text()); } catch { throw new ToodoWriteFailed(`toodo-server ${what} answered non-JSON`); }
    const attachment = toAttachment(raw);
    if (!attachment) throw new ToodoWriteFailed(`toodo-server ${what} answered no attachment`);
    return attachment;
  }

  /** The bytes of chat attachment `id` (`GET /mcp/attachments/<id>`). */
  async attachment(id: number): Promise<Uint8Array> {
    const response = await this.file(`attachment ${id}`, `/mcp/attachments/${id}`, { method: "GET" }, 200);
    return new Uint8Array(await response.arrayBuffer());
  }

  /** One JSON-RPC request to `/mcp` (`what` names it in errors); the reply object, or ToodoWriteFailed. */
  private async rpc(what: string, method: string, params: Record<string, unknown>): Promise<Record<string, unknown>> {
    const url = this.url("/mcp");
    const token = this.token();
    let response: Response;
    let text: string;
    try {
      response = await this.fetch(url, {
        method: "POST",
        headers: { authorization: `Bearer ${token}`, "content-type": "application/json", accept: "application/json, text/event-stream" },
        body: JSON.stringify({ jsonrpc: "2.0", id: ++this.requestId, method, params }),
        signal: AbortSignal.timeout(this.timeoutMs),
      });
      text = await response.text();
    } catch (e) {
      throw new ToodoWriteFailed(`toodo-server ${what} at ${url} failed: ${e instanceof Error ? e.message : String(e)}`);
    }
    if (response.status !== 200) throw new ToodoWriteFailed(`toodo-server ${what} answered HTTP ${response.status}${response.status === 401 ? " (the token was refused)" : ""}`);
    let reply: unknown;
    try { reply = JSON.parse(text); } catch { throw new ToodoWriteFailed(`toodo-server ${what} answered non-JSON`); }
    if (!isRecord(reply)) throw new ToodoWriteFailed(`toodo-server ${what} answered no JSON-RPC reply`);
    if (isRecord(reply.error)) {
      const unknownTool = reply.error.code === -32602 && reply.error.message === "tool not found";
      throw new ToodoWriteFailed(`toodo-server ${what} failed: ${String(reply.error.message)}`, unknownTool ? TOODO_TOOL_NOT_FOUND : undefined);
    }
    return reply;
  }

  /** What probeCapabilities answers, or every capability false when the probe fails; it is asked again next time. */
  async capabilities(): Promise<ToodoCapabilities> {
    try { return await this.probeCapabilities(); } catch (e) {
      if (!(e instanceof ToodoWriteFailed)) throw e;
      return NO_CAPABILITIES;
    }
  }

  /**
   * What the server's tools take (MCP `tools/list`, read-only), cached per server URL (`capabilityCache`). A failed probe
   * throws, for a caller that must not take a server that did not answer for an older one.
   */
  async probeCapabilities(): Promise<ToodoCapabilities> {
    const url = this.url("/mcp");
    const cached = capabilityCache.get(url);
    if (cached) return cached;
    for (const other of [...capabilityCache.keys()]) if (other !== url) capabilityCache.delete(other);
    const result = (await this.rpc("tools/list", "tools/list", {})).result;
    const tools = isRecord(result) ? result.tools : undefined;
    if (!Array.isArray(tools)) return NO_CAPABILITIES;
    const has = (name: string): boolean => tools.some((tool) => isRecord(tool) && tool.name === name);
    const noteArguments = argumentsOf(tools, "add_progress_note");
    const found: ToodoCapabilities = {
      effectKey: argumentsOf(tools, "reply_in_chat").includes("effect_key"),
      statusLine: argumentsOf(tools, "update_thread").includes("status_line"),
      takeIds: argumentsOf(tools, "take_pending").includes("ids") && argumentsOf(tools, "take_deleted_chat").includes("ids"),
      decided: argumentsOf(tools, "close_chat_actions").includes("decided_key"),
      form: argumentsOf(tools, "reply_in_chat").includes("form"),
      formNotice: has("set_form_notice"),
      taskDocuments: has("put_task_document"),
      keyedDecisions: noteArguments.includes("decided_by") && noteArguments.includes("effect_key"),
    };
    capabilityCache.set(url, found);
    return found;
  }

  async call(name: string, args: Record<string, unknown>): Promise<unknown> {
    let reply: Record<string, unknown>;
    try { reply = await this.rpc(name, "tools/call", { name, arguments: args }); } catch (e) {
      // The server no longer takes an argument the probe said it did (a downgrade): probe again before the next use.
      if (e instanceof ToodoWriteFailed && /unknown field/.test(e.message)) capabilityCache.delete(this.url("/mcp"));
      throw e;
    }
    const result = reply.result;
    const content = isRecord(result) && Array.isArray(result.content) ? result.content[0] : undefined;
    const body = isRecord(content) && typeof content.text === "string" ? content.text : undefined;
    if (!isRecord(result) || body === undefined) throw new ToodoWriteFailed(`toodo-server ${name} answered no tool result`);
    if (result.isError === true) {
      if (/unknown field/.test(body)) capabilityCache.delete(this.url("/mcp"));
      const error = isRecord(result.structuredContent) && isRecord(result.structuredContent.error) ? result.structuredContent.error : undefined;
      throw new ToodoWriteFailed(`toodo-server refused ${name}: ${body}`, typeof error?.code === "string" ? error.code : undefined);
    }
    try { return JSON.parse(body) as unknown; } catch { throw new ToodoWriteFailed(`toodo-server ${name} answered a result that is not JSON`); }
  }
}

/**
 * Writes to a toodo task over toodo-server's MCP endpoint (ToodoMcp). The `/api/rpc` commands have no progress note or
 * blocker, so all writes go through MCP.
 *
 * Every write is idempotent and confirmed. It reads the task with `get_task` first, and when the task already is in the
 * wanted state it sends nothing (`wrote: false`). Otherwise it calls the tool and reads the task back, so a write whose
 * reply was lost (network error, timeout, a 5xx) still succeeds once the read-back shows it. Any other outcome throws
 * ToodoWriteFailed: a refused write (with toodo's message and code), a read-back that does not show the write, or a
 * token, read or reply that cannot be used. Notes count as written when the task has a note of the same kind and text.
 */
export class ToodoWriter {
  private readonly mcp: ToodoMcp;

  constructor(config: ToodoClientConfig, deps: { readonly fetch?: ToodoFetch; readonly timeoutMs?: number } = {}) {
    this.mcp = new ToodoMcp(config, deps);
  }

  private tool(name: string, args: Record<string, unknown>): Promise<unknown> {
    return this.mcp.call(name, args);
  }

  /** The task as toodo has it now. */
  async read(id: number): Promise<ToodoTaskRecord> {
    return toTaskRecord(await this.tool("get_task", { id }));
  }

  /**
   * Calls `name` unless `written` already holds, then reads the task back until `written` is shown or the write fails.
   * `args` may depend on the task as read before the write.
   */
  private async write(
    id: number, written: (task: ToodoTaskRecord) => boolean, name: string,
    args: Record<string, unknown> | ((before: ToodoTaskRecord) => Record<string, unknown>),
    allow?: (before: ToodoTaskRecord) => boolean,
  ): Promise<ToodoWrite> {
    const before = await this.read(id);
    if (written(before) || (allow && !allow(before))) return { wrote: false, task: before };
    let failure: ToodoWriteFailed | undefined;
    try { await this.tool(name, typeof args === "function" ? args(before) : args); } catch (e) {
      if (!(e instanceof ToodoWriteFailed)) throw e;
      failure = e;
    }
    const after = await this.read(id).catch((e: unknown) => { throw failure ?? e; });
    if (written(after)) return { wrote: true, task: after };
    throw failure ?? new ToodoWriteFailed(`toodo-server ${name} on #${id} answered, but reading the task back does not show the write`);
  }

  /** Starts the task (`in_progress`) and appends `refs`; already written when it is in progress with every ref. */
  startTask(id: number, opts: { readonly reason?: string; readonly refs?: readonly string[] } = {}): Promise<ToodoWrite> {
    const refs = (opts.refs ?? []).map((r) => r.trim());
    return this.write(id, (t) => t.status === "in_progress" && hasRefs(t, refs), "start_task", {
      id, refs, ...(opts.reason === undefined ? {} : { reason: opts.reason }),
    });
  }

  /**
   * Puts the task in review (`in_review`) and appends `refs`; already written when it is in review with every ref.
   * toodo-server refuses `in_review` again for a task in review, so only the refs are sent then.
   */
  review(id: number, refs: readonly string[]): Promise<ToodoWrite> {
    const shown = refs.map((r) => r.trim());
    return this.write(id, (t) => t.status === "in_review" && hasRefs(t, shown), "update_task", (before) => ({
      id, refs: shown, ...(before.status === "in_review" ? {} : { status: "in_review" }),
    }));
  }

  /** Pauses the task: toodo-server moves an `in_progress` or `in_review` task to `planned`; already written when planned. */
  pause(id: number, reason: string): Promise<ToodoWrite> {
    return this.write(id, (t) => t.status === "planned", "pause_task", { id, reason: reason.trim() });
  }

  /**
   * Pauses a paused task again whose Resume (`resumeRequestedAt`) could not be answered: toodo-server drops the request
   * and records `reason`; already written when the task has none.
   */
  withdrawResume(id: number, reason: string): Promise<ToodoWrite> {
    return this.write(id, (t) => !t.resumeRequested, "pause_task", { id, reason: reason.trim() });
  }

  /** Resumes a paused (started, `planned`) task: toodo-server starts it again (`in_progress`); already written when in progress. */
  resume(id: number, note?: string): Promise<ToodoWrite> {
    return this.write(id, (t) => t.status === "in_progress", "resume_task", { id, ...(note === undefined ? {} : { note: note.trim() }) });
  }

  /**
   * Moves the task back to `in_progress`. toodo-server's update_task sets no status but `in_review`, and `in_review` only
   * moves to `planned` or `done`, so a task in review is paused with `reason` first and then resumed.
   */
  async backToInProgress(id: number, reason: string): Promise<ToodoWrite> {
    await this.write(id, (t) => t.status !== "in_review", "pause_task", { id, reason: reason.trim() });
    return this.resume(id, reason);
  }

  /** Adds a progress (or decision) note in Markdown. */
  addProgressNote(taskId: number, note: string, kind: "progress" | "decision" = "progress"): Promise<ToodoWrite> {
    const body = note.trim();
    return this.write(taskId, (t) => t.notes.some((n) => n.kind === kind && n.body === body), "add_progress_note", { task_id: taskId, note: body, kind });
  }

  /**
   * Adds a decision note once per `key` in the task, also when the same words stand there already or its note was closed
   * since. The server's answer confirms it, and a write without one is sent again: the key makes that safe. An older
   * server gets the `signed` text by addProgressNote's rule. A server that does not say which it is throws, as each
   * rule would add its own note.
   */
  async addDecision(taskId: number, decision: LaneDecision, key: string): Promise<void> {
    if (!(await this.mcp.probeCapabilities()).keyedDecisions) {
      await this.addProgressNote(taskId, decision.signed, "decision");
      return;
    }
    const args = { task_id: taskId, note: decision.text, kind: "decision", decided_by: decision.decidedBy, effect_key: key };
    try { await this.tool("add_progress_note", args); } catch (e) {
      if (!(e instanceof ToodoWriteFailed)) throw e;
      await this.tool("add_progress_note", args);
    }
  }

  /** Records what blocks the task (a `blocker` note; the status stays). */
  reportBlocker(taskId: number, note: string): Promise<ToodoWrite> {
    const body = note.trim();
    return this.write(taskId, (t) => t.notes.some((n) => n.kind === "blocker" && n.body === body), "report_blocker", { task_id: taskId, note: body });
  }

  /** Checks a manual criterion with its evidence (`met` false unchecks it); already written when it shows that state and evidence. */
  checkCriterion(taskId: number, criterionId: number, evidence: string, met = true,
    allow?: (before: ToodoTaskRecord) => boolean): Promise<ToodoWrite> {
    const shown = evidence.trim();
    return this.write(taskId, (t) => {
      const c = t.criteria.find((x) => x.id === criterionId);
      return c !== undefined && (met ? c.state === "met" && c.evidence === shown : c.state === "pending");
    }, "check_criterion", { task_id: taskId, criterion_id: criterionId, met, evidence: shown }, allow);
  }

  /** Completes the task (`done`, `completed`) and appends `refs`; toodo refuses while a criterion is not met. */
  completeTask(id: number, opts: { readonly note?: string; readonly refs?: readonly string[];
    readonly allow?: (before: ToodoTaskRecord) => boolean } = {}): Promise<ToodoWrite> {
    const refs = (opts.refs ?? []).map((r) => r.trim());
    return this.write(id, (t) => t.status === "done" && t.resolution === "completed" && hasRefs(t, refs), "complete_task", {
      id, refs, ...(opts.note === undefined ? {} : { note: opts.note }),
    }, opts.allow);
  }

  /** Concludes the task not adopted (`done`, `not_adopted`) with its required note; already written when it reads so. */
  concludeNotAdopted(id: number, note: string): Promise<ToodoWrite> {
    return this.write(id, (t) => t.status === "done" && t.resolution === "not_adopted", "conclude_task", { id, note: note.trim(), outcome: "not_adopted" });
  }
}
