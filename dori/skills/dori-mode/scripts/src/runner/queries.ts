import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { readdir, readFile, realpath, stat } from "node:fs/promises";
import { platform } from "node:os";
import { dirname, isAbsolute, join, relative, sep } from "node:path";

import {
  isLaneDirPath, isLaneEntryId, LANE_DIR_MAX_ENTRIES, type LaneConversation, type LaneDirEntry, type LaneToolOutput,
} from "../../../../../../src/lib/lane-conversation.ts";

import { omoSessionsDir } from "../config.ts";
import { isRecord } from "../guards.ts";
import { type HostSample, sampleHost } from "../host-guard.ts";
import { readLaneCommandRun, readLaneCommands } from "../lane-commands.ts";
import { LANE_DAG_MAX_BYTES, laneDagFile, parseLaneDag } from "../lane-dag.ts";
import {
  LANE_SESSIONS_MAX_BYTES, laneSessionsFile, type LaneSessionSpan, laneSessionSpans, parseLaneSessions, resolveLaneSession,
} from "../lane-sessions.ts";
import { listPanes, type Pane, readScreen } from "../panes.ts";
import { readProviderAccounts } from "../provider-login.ts";
import { LANE_KEY } from "../registry.ts";
import type { Clock, Runner } from "../run.ts";
import { hcPaneAbsent } from "../runtime/hc.ts";
import { type ObserveSpawn, plainRow, readStyled, spawnObserve } from "../runtime/hc-paint.ts";
import { sessionRuntime } from "../runtime/index.ts";
import { findSessionFile, procTable, sessionDirHolding, sessionDirOf } from "../session-id.ts";
import { checkDone, type SignalIo } from "../signals.ts";
import { gitTools, toolVersions } from "../tool-versions.ts";
import { defaultRunnerDir, RUNNER_PATHS } from "./fs-safety.ts";
import { gitFacts } from "./lane-git.ts";
import {
  contextTokens, type LiveMessages, omoThreadRead, openedItems, readSessionTail, SessionFiles, sessionItems, sessionWindow,
} from "./omo-read.ts";
import { readToolOutput } from "./omo-tool-output.ts";
import type { OmoWatch } from "./omo-watch.ts";
import { checkQuery, type RunnerPolicy } from "./policy.ts";
import type {
  AnySupervisorControl, JsonValue, LaneInspection, MachineObservation, QueryBodies, QueryResults, QueryType, RunnerControlBodies, WebTerminalAttestation,
} from "./protocol.ts";
import { laneStatus } from "./serve.ts";
import type { RunnerOmoConfig } from "./omo-config.ts";
import type { RunnerToolJobs } from "./tool-jobs.ts";
import { checkLaneFilesBody, LaneFileError } from "../lane-file-contract.ts";
import type { LaneFile, LaneOutputFiles, LaneOutputList } from "./protocol.ts";

/**
 * The runner's answers to the supervisor's read-only `q.*` queries (design 0.3, 2.4): control frames that are never
 * queued, journaled or recorded. Each query is answered by exactly one `q.result` with its `qid`: `ok` with the
 * `QueryResults[type]` value, or `ok: false` with the failure detail. Everything is read on the runner's own host.
 */

/** The most screen lines one `q.screen` returns, so a `q.result` stays inside one frame. */
export const SCREEN_MAX_LINES = 400;

/**
 * What the runner knows of one of its lanes (its `lanes.json` record): `webManual` and `gen` are what
 * `q.lane.web-terminal` attests.
 */
/** `startedAt`: when the lane launched (epoch ms); a Windows session lookup takes no session file written before it. */
export type QueryLane = { readonly pane?: string; readonly cwd?: string; readonly webManual?: true; readonly gen?: number; readonly startedAt?: number };

export type QueryDeps = {
  readonly omoWatch?: Pick<OmoWatch, "wait"> & Partial<Pick<OmoWatch, "live" | "messages">>;
  readonly files?: (key: string) => LaneOutputFiles | undefined;
  /** Lists a lane's output folder and reads one file of it, for `q.lane.outputs` (runner/lane-files.ts). */
  readonly outputs?: { readonly list: (key: string) => LaneOutputList; readonly read: (key: string, path: string) => LaneFile };
  readonly currentPane?: (key: string, panes: readonly Pane[]) => Promise<Pane | undefined>;
  readonly run: Runner;
  /** Starts the watch-only viewer a `styled` screen is read from (default: `hc attach --observe`). */
  readonly observe?: ObserveSpawn;
  readonly clock: Clock;
  /** The runner's own record of lane `key`, if it owns one. */
  readonly lane: (key: string) => QueryLane | undefined;
  /** The host's OS label as `guard.sample.os` carries it (default: node's `platform()`). */
  readonly os?: string;
  /** The filesystem the disk reading samples (default `/`). */
  readonly dataPath?: string;
  readonly readMemInfo?: (path: string) => Promise<string>;
  readonly exists?: (path: string) => boolean;
  /** Extra signal I/O for Done checks (tests inject `http`/`home`); `cwd` is always the inspection's. */
  readonly signalIo?: Omit<SignalIo, "cwd">;
  /** The agent session directory a `session` inspection reads when the query names none. */
  readonly sessionsDir?: string;
  /**
   * Reads the tail of a closed lane's session file, or the part before a byte offset, for `q.lane.conversation`
   * (default omo-read.ts `readSessionTail`).
   */
  readonly readSession?: typeof readSessionTail;
  /** Follows the session files of the lanes whose conversations are read (default: one shared by every read). */
  readonly sessionFiles?: Pick<SessionFiles, "read">;
  /** The guard thresholds runner-config.json sets (policy.ts `guard`), reported by `q.machine.observe`. */
  readonly guard?: RunnerPolicy["guard"];
  /** The agent profiles the runner's policy can start, reported by `q.machine.observe` (review placement reads `review`). */
  readonly profiles?: readonly string[];
  /** The runner's tool jobs, read by `q.tool.job`; with them `q.machine.observe` with `tools` reports `toolJobs`. */
  readonly toolJobs?: Pick<RunnerToolJobs, "read">;
  /** This host's omo.jsonc categories, read by `q.omo.config`; with it `q.machine.observe` reports `omoConfig`. */
  readonly omoConfig?: Pick<RunnerOmoConfig, "read">;
  /**
   * The home `q.lane.dag` reads lane DAG files under (lane-dag.ts laneDagFile), and whose runner directory holds the
   * private git directories of a `git` inspection (clean-git.ts); default the runner user's.
   */
  readonly home?: string;
  /**
   * Whether `pane` is one of the runner's lanes whose omo watch waits on a question tool call; `q.screen` then sets
   * `toolQuestion`, so the supervisor leaves that dialog to the owner form. Without it no screen carries the flag.
   */
  readonly toolQuestion?: (pane: string) => boolean;
};

/** The session files every conversation read of this runner follows. */
const followedSessions = new SessionFiles();

/** Default agent session directory on a host (omo's own). */
const defaultSessionsDir = (): string => omoSessionsDir();

type Body<T extends QueryType> = Omit<QueryBodies[T], "qid">;

/** `q.panes`: hc's pane list of this host. */
const queryPanes = async (deps: Pick<QueryDeps, "run">): Promise<QueryResults["q.panes"]> => ({ panes: await listPanes(deps.run) });

/**
 * `q.screen`: the visible screen, or the last `lines` (at most SCREEN_MAX_LINES) of scrollback and screen; `styled` adds
 * those lines with their colors, and gives the plain ones alone when the viewer painted none. `toolQuestion` marks a
 * lane whose omo watch waits on a question tool call (`QueryDeps.toolQuestion`).
 */
export const queryScreen = async (
  deps: Pick<QueryDeps, "run" | "observe" | "toolQuestion">, body: Body<"q.screen">,
): Promise<QueryResults["q.screen"]> => {
  const lines = Math.min(Math.max(1, body.lines), SCREEN_MAX_LINES);
  const flag = deps.toolQuestion?.(body.pane) ? { toolQuestion: true as const } : {};
  if (body.source === "styled") {
    const styled = await readStyled(deps.observe ?? spawnObserve, body.pane, lines);
    if (styled !== undefined) {
      return { text: styled.split("\n").map((row) => plainRow(row).trimEnd()).join("\n"), styled, ...flag };
    }
  }
  return { text: await readScreen(deps.run, body.pane, body.source === "visible" ? undefined : lines), ...flag };
};

/** The process-info of `pane` from the runtime holding it, or that runtime's error text. */
export const queryProcess = (deps: Pick<QueryDeps, "run">, body: Body<"q.process">): Promise<QueryResults["q.process"]> =>
  sessionRuntime(deps.run).processInfo(body.pane);

/** `q.stat`: whether each path exists on this host. */
export const queryStat = (deps: Pick<QueryDeps, "exists">, body: Body<"q.stat">): QueryResults["q.stat"] => {
  const exists = deps.exists ?? existsSync;
  return { exists: body.paths.map((p) => exists(p)) };
};

/**
 * `q.lane.inspect`: lane `key`'s status from hc's pane list (`laneStatus`), its pane row and process-info when
 * listed, its cwd (the query's `cwd`, else the record's) and whether it exists, and on request:
 * - `git`: toplevel/origin/branch of the cwd, the lane's worktrees in the cwd and `roots` with dirty/ahead, and the
 *   `branches` asked;
 * - `done`: the Done checks (signals.ts `checkDone`) run in the cwd, or in `doneCwd` when the cwd is gone or unset
 *   (`fallback` says the cwd was gone);
 * - `session`: lane-sessions.ts `resolveLaneSession` of the pane on this host (on Windows, the lane's session file
 *   written since its launch).
 * A lane the runner holds no record of (or no pane for) reads `missing` without listing panes.
 */
export const laneInspect = async (deps: QueryDeps, body: Body<"q.lane.inspect">): Promise<LaneInspection> => {
  const exists = deps.exists ?? existsSync;
  const record = deps.lane(body.key);
  const paneId = record?.pane;
  let pane: Pane | undefined;
  if (paneId) {
    const panes = await listPanes(deps.run);
    pane = deps.currentPane ? await deps.currentPane(body.key, panes) : panes.find((p) => p.pane_id === paneId);
  }
  const process = pane ? (await queryProcess(deps, { pane: pane.pane_id })).info : undefined;
  const cwd = body.cwd ?? record?.cwd ?? "";
  const cwdExists = cwd !== "" && exists(cwd);
  const git = body.git
    ? await gitFacts({ run: deps.run, dir: join(defaultRunnerDir(deps.home), RUNNER_PATHS.git) }, {
      key: body.key, ...(cwdExists ? { cwd } : {}), roots: body.roots ?? [], branches: body.branches ?? [], exists,
    })
    : undefined;
  let done: LaneInspection["done"];
  if (body.done !== undefined) {
    const where = cwdExists ? cwd : body.doneCwd ?? cwd;
    const checks = await checkDone(body.done, deps.run, { ...deps.signalIo, ...(where ? { cwd: where } : {}) });
    done = { cwd: where, fallback: !cwdExists && cwd !== "" && body.doneCwd !== undefined, checks };
  }
  let session: LaneInspection["session"];
  if (body.session) {
    if (!pane) session = { id: "", via: "none" };
    else {
      const sessionsDir = body.sessionsDir ?? deps.sessionsDir ?? defaultSessionsDir();
      const lookup = { run: deps.run, sessionsDir, platform: deps.os ?? platform(), ...(deps.home ? { home: deps.home } : {}) };
      const { startedAt } = record ?? {};
      const lane = { key: body.key, pane: pane.pane_id, cwd, ...(startedAt === undefined ? {} : { startedAt }) };
      const hit = await resolveLaneSession(lane, await procTable(deps.run, lookup.platform), lookup);
      session = { id: hit.id, via: hit.via };
    }
  }
  return {
    status: laneStatus(pane), ...(pane ? { pane } : {}), ...(process ? { process } : {}), cwd, cwdExists,
    ...(git ? { git } : {}), ...(done ? { done } : {}), ...(session ? { session } : {}),
  };
};

/**
 * `q.lane.dag`: lane `key`'s workflow runs as its DAG bridge last wrote them (lane-dag.ts); none for a lane without a
 * DAG file, or with one over LANE_DAG_MAX_BYTES or of another shape. A key that is no lane key is refused.
 */
export const queryLaneDag = async (deps: Pick<QueryDeps, "home">, body: Body<"q.lane.dag">): Promise<QueryResults["q.lane.dag"]> => {
  if (!LANE_KEY.test(body.key)) throw new Error(`RUNNER_LANE_KEY_INVALID ${JSON.stringify(body.key)}`);
  const file = laneDagFile(body.key, deps.home);
  let text: string;
  try {
    if ((await stat(file)).size > LANE_DAG_MAX_BYTES) return {};
    text = await readFile(file, "utf8");
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ENOENT") return {};
    throw e;
  }
  // The bridge may have rewritten the file between the two reads.
  const dag = Buffer.byteLength(text) > LANE_DAG_MAX_BYTES ? undefined : parseLaneDag(text);
  return dag ? { dag } : {};
};

/**
 * How long a lane conversation's first read (`after` 0) holds for the watch to subscribe. After that the read uses
 * what is available; the watch keeps subscribing in the background and the next read streams from it, so the tab
 * never waits the full LANE_CONVERSATION_WAIT_MS on a fresh session.
 */
export const LANE_CONVERSATION_FIRST_READ_HOLD_MS = 2_000;

/**
 * The limit of each command that resolves a lane's session (`hc get`, `ps`). The first streaming read budgets up to
 * 4 commands x 5 s, 2 s to subscribe, 2 s for messages and two CLI attempts at 2 s each (including a scope retry):
 * 28 s before file I/O. Later polls can hold for 20 s instead of 2 s, so simultaneous stalls can exceed the
 * supervisor's 35 s deadline.
 */
export const SESSION_RESOLUTION_TIMEOUT_MS = 5_000;

/**
 * Lane `key`'s own omo session: `running`, the one the agent in its pane has open now, resolved as `lane.send`
 * resolves it (runner/lane-send.ts `laneSession`); or a closed lane's (no record, no pane or no omo running in its
 * pane): the last one on the lane's list that omo saved, or without a list the one found by its file
 * (`findSessionFile`), each first in the sessions directory, then in the adjacent `sessions-archive` where cleanup
 * moves old sessions. `dir` holds the session's file, and `archived` says that it is the archive, where omo finds no
 * session to fork. `visit` is its place among the lane's `spans` (`laneSessionSpans`), absent when the list does not
 * have it. A bad key, or a lane without a session, throws an error saying so.
 */
const laneSession = async (
  deps: Pick<QueryDeps, "run" | "lane" | "sessionsDir" | "os" | "home">, key: string,
): Promise<{
  readonly id: string; readonly dir: string; readonly cwd: string; readonly running: boolean; readonly archived?: true;
  readonly spans: readonly LaneSessionSpan[]; readonly visit?: number;
}> => {
  if (!LANE_KEY.test(key)) throw new Error(`RUNNER_LANE_KEY_INVALID ${JSON.stringify(key)}`);
  const record = deps.lane(key);
  const cwd = record?.cwd ?? "";
  const sessionsDir = deps.sessionsDir ?? defaultSessionsDir();
  const resolveRun: Runner = (argv, opts) => deps.run(argv, { ...opts, timeoutMs: opts?.timeoutMs ?? SESSION_RESOLUTION_TIMEOUT_MS });
  const os = deps.os ?? platform();
  const spans = laneSessionSpans(key, deps.home);
  const hit = record?.pane
    ? await resolveLaneSession(
      { key, pane: record.pane, cwd, ...(record.startedAt === undefined ? {} : { startedAt: record.startedAt }) },
      await procTable(resolveRun, os), { run: resolveRun, sessionsDir, platform: os, ...(deps.home ? { home: deps.home } : {}) },
    )
    : undefined;
  if (hit?.id) {
    // A session the owner resumed in the lane can lie in the folder it was started in.
    const holding = hit.via === "lane-list" && hit.dir === undefined ? sessionDirHolding(sessionsDir, hit.id) : undefined;
    const last = spans.at(-1);
    const visit = last?.session === hit.id && last.until === undefined ? { visit: spans.length - 1 } : {};
    return { id: hit.id, dir: holding ?? sessionDirOf(hit, sessionsDir, cwd), cwd, running: true, spans, ...visit };
  }
  for (let visit = spans.length - 1; visit >= 0; visit -= 1) {
    const id = spans[visit]!.session;
    const saved = savedSession(sessionsDir, id);
    if (saved !== undefined) return { id, ...saved, cwd, running: false, spans, visit };
  }
  const lane = { key, ...(cwd ? { cwd } : {}) };
  // Another agent may have left the newest file in the folder of a lane with a list: only one without takes it.
  const live = spans.length > 0 ? undefined : findSessionFile(sessionsDir, lane);
  const closed = live ?? (spans.length > 0 ? undefined : findSessionFile(join(dirname(sessionsDir), "sessions-archive"), lane));
  if (!closed) {
    throw new Error(`RUNNER_LANE_CONVERSATION ${key} ${
      !record ? "is not a lane this runner holds" : !record.pane ? "has no pane" : "runs no omo session in its pane"}`);
  }
  return { id: closed.id, dir: dirname(closed.file), cwd, running: false, spans, ...(live ? {} : { archived: true as const }) };
};

/** `q.lane.sessions`: the omo sessions lane `key`'s agent had open, oldest first (lane-sessions.ts). */
export const queryLaneSessions = async (
  deps: Pick<QueryDeps, "home">, { key }: Body<"q.lane.sessions">,
): Promise<QueryResults["q.lane.sessions"]> => {
  if (!LANE_KEY.test(key)) throw new Error(`RUNNER_LANE_KEY_INVALID ${JSON.stringify(key)}`);
  const file = laneSessionsFile(key, deps.home);
  if (!existsSync(file)) return { sessions: [] };
  const text = await readFile(file, "utf8");
  if (Buffer.byteLength(text) > LANE_SESSIONS_MAX_BYTES) throw new Error(`RUNNER_LANE_SESSIONS ${key} lists too many sessions`);
  return { sessions: parseLaneSessions(text) };
};

/** Where the file of `session` lies, in the sessions directory or the archive; undefined when omo never saved it. */
const savedSession = (sessionsDir: string, session: string): { readonly dir: string; readonly archived?: true } | undefined => {
  const live = sessionDirHolding(sessionsDir, session);
  if (live !== undefined) return { dir: live };
  const dir = sessionDirHolding(join(dirname(sessionsDir), "sessions-archive"), session);
  return dir === undefined ? undefined : { dir, archived: true };
};

/** The directory holding the file of `session`, one lane `key` had open; undefined when omo never saved that session. */
const openedSessionDir = async (
  deps: Pick<QueryDeps, "sessionsDir" | "home">, key: string, session: string,
): Promise<string | undefined> => {
  if (session === "" || !(await queryLaneSessions(deps, { key })).sessions.some((visit) => visit.session === session)) {
    throw new Error(`RUNNER_LANE_CONVERSATION ${key} never had session ${JSON.stringify(session)} open`);
  }
  return savedSession(deps.sessionsDir ?? defaultSessionsDir(), session)?.dir;
};

/** The `older` of a page that starts at the end of a session's file. */
const SESSION_END = Number.MAX_SAFE_INTEGER;

/**
 * `window`, of the session lane's stretch `visit`, for a reader of all the lane's sessions: which stretch it is of, and
 * which one its `older` lies in, the one before once the window reaches the start of its own.
 */
const inVisit = (window: LaneConversation, visit: number): LaneConversation => {
  if (window.older !== undefined) return { ...window, visit, olderVisit: visit };
  return visit === 0 ? { ...window, visit } : { ...window, visit, more: true, older: SESSION_END, olderVisit: visit - 1 };
};

/**
 * The page of entries before byte offset `before` (none: its session's end) of the lane's stretch `visit`, or, when
 * that holds no more, of the nearest one before it that does. A page never holds entries of two stretches, and none
 * from outside them (`openedItems`). A session omo never saved has no entries.
 */
const visitPage = async (
  deps: Pick<QueryDeps, "sessionsDir" | "readSession">, key: string, spans: readonly LaneSessionSpan[],
  from: { readonly visit: number; readonly before?: number }, input: Parameters<typeof sessionWindow>[1],
): Promise<LaneConversation> => {
  for (let visit = from.visit, before = from.before; visit >= 0; visit -= 1, before = undefined) {
    const span = spans[visit]!;
    const dir = savedSession(deps.sessionsDir ?? defaultSessionsDir(), span.session)?.dir;
    for (let more = dir !== undefined; more;) {
      const slice = await (deps.readSession ?? readSessionTail)(dir!, span.session, before).catch(() => undefined);
      if (slice === undefined) throw new Error(`RUNNER_LANE_CONVERSATION ${key} has no session file to read older entries from`);
      const window = sessionWindow(openedItems(sessionItems(slice), span), input);
      if (window.entries.length > 0) return { ...inVisit(window, visit), session: span.session };
      before = window.older;
      more = before !== undefined;
    }
  }
  return { entries: [], more: false, state: null };
};

/**
 * `q.lane.conversation`: lane `key`'s own omo session (`laneSession`). A watched one is read from what the watch saw
 * end and, before that, from its JSONL file; else `omoThreadRead` tries the subscribed terminal before the CLI for the
 * session's state and takes the window from the file. A closed lane reads only its file. It never waits or runs omo.
 * With `olderPages` the window says where its oldest message starts in the session's file (`older`). A `before` read
 * answers at once the page of entries before that byte offset, read from the session's file alone (omo-read.ts
 * `sessionWindow`), with no omo read and no wait. With `outputOnDemand` the entries leave out what finished tool calls
 * put out (`q.lane.tool-output`). With `forkSource` a closed lane's newest window says whether its session can be
 * forked here and how much context it holds (`fork`). With `session` it reads the file of that one of the lane's
 * sessions (`queryLaneSessions`), empty when omo saved none: it does so with a session's first message. With
 * `sessionId` the answer names the session it was read from (`session`), which changes once the lane's terminal
 * switched to another one. With `allSessions` the answer holds only what its session gained while the lane had it open,
 * says which stretch of the lane's list that is (`visit`), and leads on past its start: `olderVisit` names the stretch
 * `older` lies in, to be sent back as `visit` with the `before` of the next page (`visitPage`). A lane without a list
 * answers as without it. A bad key, a `before` with `after` or below 0, a `visit` without `before` or not on the list,
 * a closed lane without a session file, or a failed read throws an error saying so.
 */
export const queryLaneConversation = async (
  deps: Pick<QueryDeps, "run" | "lane" | "sessionsDir" | "os" | "omoWatch" | "exists" | "readSession" | "sessionFiles" | "home">,
  body: Body<"q.lane.conversation">,
): Promise<QueryResults["q.lane.conversation"]> => {
  if (body.before !== undefined && (body.after !== undefined || body.before < 0)) {
    throw new Error(`RUNNER_LANE_CONVERSATION_INVALID ${body.key} takes a before of at least 0 and no after with it`);
  }
  if (body.visit !== undefined && (body.visit < 0 || body.before === undefined)) {
    throw new Error(`RUNNER_LANE_CONVERSATION_INVALID ${body.key} takes a visit of at least 0 and only with a before`);
  }
  const titles = body.toolTitle === true ? { titles: true } : {};
  // Entries carry the times their session recorded them only for one that asks (`entryTime`), closed lanes included.
  const times = body.entryTime === true ? { times: true } : {};
  // Assistant messages give how long they thought only to one that asks (`thinkingTime`), and what they thought only to
  // one that asks for that as well (`thinkingText`), closed lanes included.
  const askedText = body.thinkingTime === true && body.thinkingText === true;
  const thinking = body.thinkingTime === true ? { thinking: true, ...(askedText ? { thinkingText: true } : {}) } : {};
  const older = body.olderPages === true ? { older: true } : {};
  const onDemand = body.outputOnDemand === true ? { onDemand: true } : {};
  const shape = { ...titles, ...times, ...thinking, ...older, ...onDemand };
  if (body.visit !== undefined) {
    if (!LANE_KEY.test(body.key)) throw new Error(`RUNNER_LANE_KEY_INVALID ${JSON.stringify(body.key)}`);
    const spans = laneSessionSpans(body.key, deps.home);
    if (body.visit >= spans.length) throw new Error(`RUNNER_LANE_CONVERSATION_INVALID ${body.key} lists no visit ${body.visit}`);
    const cwd = deps.lane(body.key)?.cwd ?? "";
    return visitPage(deps, body.key, spans, { visit: body.visit, before: body.before! }, { cwd, ...shape });
  }
  let found: Awaited<ReturnType<typeof laneSession>>;
  if (body.session === undefined) found = await laneSession(deps, body.key);
  else {
    const dir = await openedSessionDir(deps, body.key, body.session);
    if (dir === undefined) return { entries: [], more: false, state: null };
    found = { id: body.session, dir, cwd: deps.lane(body.key)?.cwd ?? "", running: false, spans: [] };
  }
  const { id, dir, cwd, running, archived, spans } = found;
  const own = body.sessionId === true ? { session: id } : {};
  const visit = body.allSessions === true && body.before === undefined ? found.visit : undefined;
  if (visit !== undefined && !running) return visitPage(deps, body.key, spans, { visit }, { cwd, ...shape });
  // Read up to `before`, or to the end of a closed session.
  if (body.before !== undefined || !running) {
    const slice = await (deps.readSession ?? readSessionTail)(dir, id, body.before).catch(() => undefined);
    if (slice === undefined) {
      const entries = body.before === undefined ? "entries" : "older entries";
      throw new Error(`RUNNER_LANE_CONVERSATION ${body.key} has no session file to read ${entries} from`);
    }
    const window = sessionWindow(sessionItems(slice), { cwd, ...shape });
    if (body.forkSource !== true || body.before !== undefined || running || archived) return { ...window, ...own };
    const tokens = contextTokens(slice);
    return { ...window, ...own, fork: { session: id, ...(tokens === undefined ? {} : { tokens }) } };
  }
  // Only a supervisor that streams sends `after`, and only it accepts `version` and `live` in the answer: an older
  // one refuses keys it does not know. Take the cursor before reading so a change during the read still wakes the
  // next poll. Likewise only one that asks (`toolStatus`) accepts `failed` on a tool entry; the failed call ids mark
  // entries and never go into the answer themselves. Tool entries carry titles only for one that asks (`toolTitle`),
  // and running calls their output so far only for one that asks (`toolProgress`). How long the assistant has been
  // thinking now, which only the watch knows, goes to one that asks (`thinkingTime`) as well, and so does the session's
  // status line, which only the watch reads (`sessionStatus`), and how long the message being written thought, to
  // one that asks for both thinking times and that (`liveThought`). What it thought goes only with one of those two
  // times, to one that asks for thinking texts too (`thinkingText`).
  const hold = body.after === 0 ? [LANE_CONVERSATION_FIRST_READ_HOLD_MS] : [];
  const snapshot = body.after === undefined ? undefined : await deps.omoWatch?.wait(id, body.after, ...hold).catch(() => undefined);
  const failed = body.toolStatus === true ? snapshot?.failed : undefined;
  const progress = body.toolProgress === true ? snapshot?.progress : undefined;
  let ended: LiveMessages | undefined;
  const read = await omoThreadRead(deps.run, {
    session: id, cwd, ...(failed ? { failed } : {}), ...shape, ...(visit ? { since: spans[visit]!.since } : {}),
    ...(progress ? { progress } : {}), ...(snapshot ? { live: () => (ended = deps.omoWatch?.live?.(id)) } : {}),
    messages: async () => deps.omoWatch?.messages?.(id), busy: snapshot?.activity !== undefined,
    transcript: () => (deps.sessionFiles ?? followedSessions).read(dir, id),
  });
  const conversation = visit === undefined ? read : inVisit(read, visit);
  if (!snapshot) return { ...conversation, ...own };
  // The message being written may have ended while the session was read: its entry then shows it, and never both do.
  const written: Partial<typeof snapshot> = ended !== undefined && ended.version > snapshot.version ? {} : snapshot;
  const { live, thinking: thinkingNow, liveThought, thinkingText } = written;
  const thoughtTimes = {
    ...(body.thinkingTime === true && thinkingNow !== undefined ? { thinking: thinkingNow } : {}),
    ...(body.thinkingTime === true && body.liveThought === true && liveThought !== undefined ? { liveThought } : {}),
  };
  const timed = "thinking" in thoughtTimes || "liveThought" in thoughtTimes;
  return {
    ...conversation, ...own, version: snapshot.version, ...(live !== undefined ? { live } : {}),
    ...thoughtTimes, ...(askedText && timed && thinkingText !== undefined ? { thinkingText } : {}),
    ...(body.sessionStatus === true && snapshot.status !== undefined ? { status: snapshot.status } : {}),
  };
};

/**
 * `q.lane.tool-output`: what the call of entry `entry` of lane `key`'s conversation put out (omo-tool-output.ts), from
 * what a live watch saw end, else from the session's file, in which the entry's message starts at `line`; a closed
 * lane's too. With `session` the entry is of that one of the lane's sessions (`queryLaneSessions`), read from its file.
 * A bad key or entry is refused, and a call the session does not hold is RUNNER_LANE_TOOL_OUTPUT_NOT_FOUND.
 */
export const queryLaneToolOutput = async (
  deps: Pick<QueryDeps, "run" | "lane" | "sessionsDir" | "os" | "omoWatch" | "home">, body: Body<"q.lane.tool-output">,
): Promise<QueryResults["q.lane.tool-output"]> => {
  if (!isLaneEntryId(body.entry) || (body.line !== undefined && body.line < 0)) {
    throw new Error(`RUNNER_LANE_TOOL_OUTPUT_INVALID ${body.key} takes an entry's id and a line of at least 0`);
  }
  let output: LaneToolOutput | undefined;
  if (body.session !== undefined) {
    const dir = await openedSessionDir(deps, body.key, body.session);
    output = dir === undefined ? undefined : await readToolOutput(dir, body.session, body);
  } else {
    const { id, dir, running } = await laneSession(deps, body.key);
    output = await readToolOutput(dir, id, body, running ? deps.omoWatch?.live?.(id) : undefined);
  }
  if (output === undefined) throw new Error(`RUNNER_LANE_TOOL_OUTPUT_NOT_FOUND ${body.key} holds no such tool call`);
  return output;
};

/** The limit of the `git check-ignore` a folder listing runs; it answers in well under a second. */
const LANE_DIR_GIT_TIMEOUT_MS = 5_000;

/**
 * `q.lane.dir`: folder `path` of lane `key`'s working folder (its record's cwd), listed on this host for the composer's
 * `@` mention, folders first, then by name, at most LANE_DIR_MAX_ENTRIES. Hidden entries (a name that starts with `.`)
 * and what git ignores there are left out; where git cannot say (no repository), every other entry stays. A symbolic
 * link is listed only when it leads inside the working folder, as a folder or a file by what it leads to. A bad key or
 * path is refused, a path that names no folder inside the working folder (through a link too) is
 * RUNNER_LANE_DIR_NOT_FOUND, and a lane without a working folder here throws an error saying why.
 */
export const queryLaneDir = async (deps: Pick<QueryDeps, "run" | "lane">, body: Body<"q.lane.dir">): Promise<QueryResults["q.lane.dir"]> => {
  if (!LANE_KEY.test(body.key)) throw new Error(`RUNNER_LANE_KEY_INVALID ${JSON.stringify(body.key)}`);
  if (!isLaneDirPath(body.path)) throw new Error(`RUNNER_LANE_DIR_INVALID ${JSON.stringify(body.path)}`);
  const record = deps.lane(body.key);
  if (!record?.cwd) throw new Error(`RUNNER_LANE_DIR ${body.key} ${!record ? "is not a lane this runner holds" : "has no working folder"}`);
  let root: string;
  try {
    root = await realpath(record.cwd);
  } catch {
    throw new Error(`RUNNER_LANE_DIR ${body.key} has no working folder at ${record.cwd} any more`);
  }
  const inside = (path: string): boolean => {
    const rel = relative(root, path);
    return rel === "" || (!isAbsolute(rel) && rel.split(sep)[0] !== "..");
  };
  const notFound = new Error(`RUNNER_LANE_DIR_NOT_FOUND ${body.key} ${JSON.stringify(body.path)} is no folder of the working folder`);
  const target = await realpath(join(root, body.path)).catch(() => undefined);
  if (target === undefined || !inside(target) || !(await stat(target).then((s) => s.isDirectory(), () => false))) throw notFound;
  // Each entry with the name git is asked about: a folder's ends in `/` so a folder-only pattern (`dist/`) matches it;
  // a link's never does, as git does not follow it.
  const found: { readonly entry: LaneDirEntry; readonly asked: string }[] = [];
  for (const dirent of await readdir(target, { withFileTypes: true })) {
    const name = dirent.name;
    if (name.startsWith(".")) continue;
    if (dirent.isDirectory()) found.push({ entry: { name, dir: true }, asked: `${name}/` });
    else if (dirent.isFile()) found.push({ entry: { name }, asked: name });
    else if (dirent.isSymbolicLink()) {
      const to = await realpath(join(target, name)).then((real) => (inside(real) ? stat(real) : undefined)).catch(() => undefined);
      if (to?.isDirectory()) found.push({ entry: { name, dir: true }, asked: name });
      else if (to?.isFile()) found.push({ entry: { name }, asked: name });
    }
  }
  // Exit 0: some names are ignored, listed NUL-separated; 1: none is. Anything else (no repository, a failure) keeps
  // them all.
  const ran = found.length === 0 ? undefined : await deps.run(["git", "-C", target, "check-ignore", "--stdin", "-z"], {
    stdin: found.map((f) => `${f.asked}\0`).join(""), timeoutMs: LANE_DIR_GIT_TIMEOUT_MS,
  });
  const ignored = new Set(ran?.code === 0 ? ran.out.split("\0") : []);
  const entries = found.filter((f) => !ignored.has(f.asked)).map((f) => f.entry)
    .sort((a, b) => (a.dir === b.dir ? a.name.localeCompare(b.name, "en") : a.dir ? -1 : 1));
  return { entries: entries.slice(0, LANE_DIR_MAX_ENTRIES), more: entries.length > LANE_DIR_MAX_ENTRIES };
};

const requireCommandLane = (deps: Pick<QueryDeps, "lane">, key: string): void => {
  if (!LANE_KEY.test(key)) throw new Error(`RUNNER_LANE_KEY_INVALID ${JSON.stringify(key)}`);
  if (!deps.lane(key)) throw new Error(`RUNNER_LANE_COMMANDS ${key} is not a lane this runner holds`);
};

/** `q.lane.commands`: what lane `key`'s omo offers now, asked of the bridge in its process (lane-commands.ts). */
const queryLaneCommands = async (
  deps: Pick<QueryDeps, "clock" | "lane" | "home">, { key }: Body<"q.lane.commands">,
): Promise<QueryResults["q.lane.commands"]> => {
  requireCommandLane(deps, key);
  return { commands: await readLaneCommands(deps, key, randomUUID()) };
};

/** `q.lane.command-run`: what became of the command that lane message `messageId` ran, asked of the same bridge. */
const queryLaneCommandRun = async (
  deps: Pick<QueryDeps, "clock" | "lane" | "home">, { key, messageId }: Body<"q.lane.command-run">,
): Promise<QueryResults["q.lane.command-run"]> => {
  requireCommandLane(deps, key);
  return { run: await readLaneCommandRun(deps, key, randomUUID(), messageId) };
};

/**
 * `q.lane.web-terminal`: lane `key`'s launch generation and live hc terminal (`currentPane`: the record's hc instance and
 * terminal identity), for any lane this runner started (a web-manual lane, or one the owner takes over). Only a successful hc list proving the recorded
 * pane is absent answers GONE; a recycled address, changed record or failed read is a refusal.
 */
export const queryWebTerminal = async (deps: Pick<QueryDeps, "run" | "lane" | "currentPane">, body: Body<"q.lane.web-terminal">): Promise<WebTerminalAttestation> => {
  const record = deps.lane(body.key);
  const refused = `RUNNER_WEB_TERMINAL_REFUSED ${body.key}`;
  if (!record || record.gen === undefined || !record.pane) throw new Error(`${refused} is not a lane this runner started with a terminal; open the terminal again once the lane is running here`);
  if (!deps.currentPane || (body.expectedPane !== undefined && body.expectedPane !== record.pane)) throw new Error(`${refused} terminal identity is unknown or changed`);
  let pane: Pane | undefined;
  let gone: boolean;
  try {
    gone = await hcPaneAbsent(deps.run, record.pane);
    if (!gone) pane = await deps.currentPane(body.key, await listPanes(deps.run));
  } catch {
    throw new Error(`${refused} could not read its terminal`);
  }
  const fresh = deps.lane(body.key);
  if (!fresh || fresh.webManual !== record.webManual || fresh.gen !== record.gen || fresh.pane !== record.pane) throw new Error(`${refused} terminal identity changed`);
  if (gone) throw new Error(`RUNNER_WEB_TERMINAL_GONE ${body.key}`);
  if (pane?.pane_id !== record.pane || !pane.terminal_id) throw new Error(`${refused} terminal identity could not be verified`);
  return { gen: record.gen, pane: pane.pane_id, terminalId: pane.terminal_id };
};

/**
 * `q.machine.observe`: this host's guard sample (its `panes` filled from the pane list, -1 when unreadable), pane list,
 * the guard thresholds its runner-config.json sets (`guard`, only when it sets any), its agent profiles (`profiles`), and
 * hc's and omo's versions and git's and gh's (`git`) when the query asks for `tools` (Settings > Agent), with
 * `toolJobs` (and `windowsToolJobs`: on Windows too) and the providers omo signs in with their sign-ins (`accounts`)
 * when this runner can install, update and sign in through `tool.job`, and `omoConfig` (asked for `tools` or not)
 * when it reads and sets omo's category models itself.
 */
export const observeMachine = async (deps: QueryDeps, body: Body<"q.machine.observe"> = {}): Promise<MachineObservation> => {
  let panes: Pane[] | undefined;
  try { panes = await listPanes(deps.run); } catch { panes = undefined; }
  const listed = panes;
  const sample: HostSample = await sampleHost(deps.run, deps.dataPath ?? "/", async () => listed?.length ?? -1, deps.readMemInfo);
  const guard = deps.guard && Object.keys(deps.guard).length > 0 ? { guard: deps.guard } : {};
  const [versions, git] = body.tools ? await Promise.all([toolVersions(deps.run), gitTools(deps.run)]) : [];
  const tools = versions
    ? {
      tools: versions,
      git,
      ...(deps.toolJobs
        ? { toolJobs: true as const, windowsToolJobs: true as const, accounts: await readProviderAccounts(deps.run) }
        : {}),
    }
    : {};
  return {
    os: deps.os ?? platform(), sampledAt: deps.clock.now(), sample, panes: listed ?? [], ...guard, ...(deps.profiles ? { profiles: deps.profiles } : {}), ...tools,
    ...(deps.omoConfig ? { omoConfig: true as const } : {}),
  };
};

/** Runs one checked query and resolves to its result. */
export const answerQuery = async (deps: QueryDeps, query: AnySupervisorControl): Promise<JsonValue> => {
  const { qid: _qid, ...body } = query.body as { readonly qid: string } & Record<string, unknown>;
  const result: QueryResults[QueryType] = await (async () => {
    switch (query.type) {
      case "q.lane.files": {
        if (!deps.files) throw new Error("RUNNER_QUERY_UNSUPPORTED q.lane.files");
        const files = deps.files((body as Body<"q.lane.files">).key);
        return files ? { files } : {};
      }
      case "q.lane.outputs": {
        if (!deps.outputs) throw new Error("RUNNER_QUERY_UNSUPPORTED q.lane.outputs");
        const { key, path } = body as Body<"q.lane.outputs">;
        return path === undefined ? { list: deps.outputs.list(key) } : { file: deps.outputs.read(key, path) };
      }
      case "q.lane.dag": return queryLaneDag(deps, body as Body<"q.lane.dag">);
      case "q.lane.conversation": return queryLaneConversation(deps, body as Body<"q.lane.conversation">);
      case "q.lane.sessions": return queryLaneSessions(deps, body as Body<"q.lane.sessions">);
      case "q.lane.tool-output": return queryLaneToolOutput(deps, body as Body<"q.lane.tool-output">);
      case "q.lane.dir": return queryLaneDir(deps, body as Body<"q.lane.dir">);
      case "q.lane.commands": return queryLaneCommands(deps, body as Body<"q.lane.commands">);
      case "q.lane.command-run": return queryLaneCommandRun(deps, body as Body<"q.lane.command-run">);
      case "q.panes": return queryPanes(deps);
      case "q.screen": return queryScreen(deps, body as Body<"q.screen">);
      case "q.process": return queryProcess(deps, body as Body<"q.process">);
      case "q.stat": return queryStat(deps, body as Body<"q.stat">);
      case "q.lane.inspect": return laneInspect(deps, body as Body<"q.lane.inspect">);
      case "q.machine.observe": return observeMachine(deps, body as Body<"q.machine.observe">);
      case "q.tool.job": {
        if (!deps.toolJobs) throw new Error("RUNNER_QUERY_UNSUPPORTED q.tool.job");
        return deps.toolJobs.read((body as Body<"q.tool.job">).job);
      }
      case "q.omo.config": {
        if (!deps.omoConfig) throw new Error("RUNNER_QUERY_UNSUPPORTED q.omo.config");
        return deps.omoConfig.read();
      }
      case "q.lane.web-terminal": return queryWebTerminal(deps, body as Body<"q.lane.web-terminal">);
      default: throw new Error(`RUNNER_QUERY_UNSUPPORTED ${query.type}`);
    }
  })();
  return result as unknown as JsonValue;
};

type QueryDispatchDeps = QueryDeps & {
  /** `guard` (runner-config.json's thresholds) and the `agents` names are what `q.machine.observe` reports. */
  readonly policy: Pick<RunnerPolicy, "jobs" | "guard"> & Partial<Pick<RunnerPolicy, "agents">>;
  /** Sends the `q.result` control frame (client.ts `control("q.result", ...)`). */
  readonly reply: (body: RunnerControlBodies["q.result"]) => void;
  readonly log: (line: string) => void;
};


/**
 * The runner's query dispatcher, for client.ts `onQuery`: each `q.*` frame is checked (policy.ts `checkQuery`: schema,
 * and `jobs: "deny"` refuses a `q.lane.inspect` with `done`), answered, and replied to with one `q.result`. A refusal
 * is `ok: false` with `RUNNER_CMD_REJECTED <rule>`, a failed read `ok: false` with its error. A frame without a usable
 * `qid` cannot be answered and is only logged; a non-query control frame is ignored.
 */
export const queryDispatcher = (deps: QueryDispatchDeps) => (frame: unknown): void => {
  const type = isRecord(frame) && typeof frame.type === "string" ? frame.type : "?";
  if (!type.startsWith("q.")) return;
  const qid = isRecord(frame) && isRecord(frame.body) && typeof frame.body.qid === "string" ? frame.body.qid : undefined;
  if (!qid) { deps.log(`RUNNER_QUERY_DROPPED type=${type} no qid to answer`); return; }
  const send = (body: RunnerControlBodies["q.result"]): void => {
    try { deps.reply(body); } catch (e) { deps.log(`RUNNER_QUERY_REPLY_FAILED qid=${qid} ${e instanceof Error ? e.message : String(e)}`); }
  };
  const checked = checkQuery({ agents: {}, allowedRoots: [], sandbox: "optional", ...deps.policy }, frame);
  if (!checked.ok) {
    deps.log(`RUNNER_QUERY_REJECTED qid=${qid} type=${type} ${checked.rule}`);
    send({ qid, ok: false, detail: `RUNNER_CMD_REJECTED ${checked.rule}` });
    return;
  }
  const profiles = deps.profiles ?? (deps.policy.agents ? Object.keys(deps.policy.agents) : undefined);
  void answerQuery({ ...deps, guard: deps.guard ?? deps.policy.guard, ...(profiles ? { profiles } : {}) }, checked.query).then(
    (result) => {
      const response = { qid, ok: true, detail: "", result };
      if (checked.query.type === "q.lane.files") {
        try { checkLaneFilesBody(checked.query.body.key, response); }
        catch (error) { send({ qid, ok: false, detail: (error as Error).message }); return; }
      }
      send(response);
    },
    (error: unknown) => {
      const detail = error instanceof LaneFileError ? error.message : `RUNNER_QUERY_FAILED ${type} ${error instanceof Error ? error.message : String(error)}`.slice(0, 400);
      deps.log(`${detail} qid=${qid}`);
      send({ qid, ok: false, detail });
    },
  );
};
