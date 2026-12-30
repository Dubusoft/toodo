import { closeSync, existsSync, fsyncSync, mkdirSync, openSync, readdirSync, readFileSync, renameSync, rmdirSync, unlinkSync } from "node:fs";
import { join } from "node:path";

import { acquireStateLock } from "./state-lock.ts";
import { replaceFileDurable, syncDir } from "./durable-write.ts";
import type { ModelStop } from "./runner/model-stop.ts";
import type { LaneFileRun } from "./runner/protocol.ts";
import type { ResultBrief } from "./lane-result.ts";

export const LANE_KEY = /^[a-z0-9][a-z0-9._-]{1,60}$/;

/** `ulw` for clear, contained work; `mass-ulw` for wide changes or vague instructions that need investigation first. */
export const LANE_MODES = ["ulw", "mass-ulw"] as const;
export type LaneMode = (typeof LANE_MODES)[number];

export type LaneStatus = "working" | "paused" | "done-claimed" | "verified-done" | "not-done" | "closed";
export type Claim = {
  /** The installed result admitted with this claim. */
  readonly resultSha?: string;
  readonly at: string;
  /** When the lane wrote the done report behind the claim, a few seconds before `at`. Absent for `dori claim-done`. */
  readonly reportedAt?: string;
  /** Unique per claim, so two claims made in the same millisecond stay two (claimVersion). Absent on an older claim. */
  readonly id?: string;
  readonly evidence: string;
  readonly emitted?: boolean;
  /** The journal id its LANE_DONE_CLAIMED was enqueued under, so its delivery can be read back. */
  readonly event?: string;
  /** When the watcher first read that event delivered to the lead; the objection window starts here. */
  readonly deliveredAt?: string;
  /**
   * The lane's open same-repo PRs and their head SHA when it claimed (done-flow.ts claimBindings). The supervisor merges
   * a PR only at exactly this head; a claim without it (an older dori, GitHub unreadable) never auto-merges.
   */
  readonly pulls?: readonly ClaimedPull[];
  /**
   * The lane's own done text (`dori report <key> done --text`), for the lead: never posted to the owner, as it is the
   * lane's unverified claim. The owner's summary lines come from the lane's summary.md (lane-toodo.ts laneSummary).
   */
  readonly text?: string;
  /** The supervisor found the claim clean and settles it without the lead (done-watch.ts settledAlone). */
  readonly verified?: true;
  /**
   * Nothing is left to do on the claim (done-watch.ts): its pull requests merged and its result is handed over, so the
   * lane only waits for its owner's next message until it closes (awaitsOwner).
   */
  readonly settled?: true;
};
/** Which claim a lane holds: its id, else its time (an older claim), null with none. */
export const claimVersion = (claim: Pick<Claim, "at" | "id"> | undefined): string | null => claim?.id ?? claim?.at ?? null;

/** Whether the owner's message withdrew the lane's last claim and the lane has not claimed done again since. */
export const ownerWithdrew = (lane: Pick<Lane, "closedAt" | "status" | "objection">): boolean =>
  statusOf(lane) === "working" && lane.objection?.by === "owner";

export type ClaimedPull = { readonly repo: string; readonly number: number; readonly sha: string };
export type Objection = {
  readonly at: string;
  readonly reasons: readonly string[];
  /** The owner's message withdrew the claim (done-claim.ts withdrawClaim): the lane reads working, not not-done. */
  readonly by?: "owner";
  /**
   * What an owner's withdrawal still owes: `effects` (the task, the runner, the status line and the lane's notice),
   * then `lead` (the LANE_NOT_DONE line, which the watcher hands over). Absent once both are done.
   */
  readonly pending?: "effects" | "lead";
};
export type HistoryEntry = { readonly at: string; readonly status: LaneStatus; readonly note: string };

export type Lane = {
  /** A review lane (review-lane.ts): it takes a free lane slot like any lane and runs under the review sandbox profile. */
  readonly review?: true;
  readonly fileRun?: LaneFileRun;
  readonly pendingFileRun?: LaneFileRun;
  readonly key: string;
  readonly title: string;
  readonly thread: string;
  readonly pane?: string;
  readonly machine?: string;
  readonly tab?: string;
  readonly session?: string;
  readonly sessionVia?: string;
  /**
   * The omo session id the lane's runner saw the lane's agent run (a `lane.progress` `omoSession`), shown by dori
   * status and the lane panel. Recovery resumes it when `session` is empty (runner lanes never set `session`).
   */
  readonly omoSession?: string;
  readonly brief: string;
  /** Absent on older briefs. Keep the original criteria here, not in the lane-writable Markdown alone. */
  readonly resultBrief?: ResultBrief;
  readonly done: string;
  /** `machine`: the brief declared its Done signals settle it alone; its claim and close are digest. */
  readonly autoClose?: "machine";
  /** Local directory: command Done signals and worktree checks run here. Remote lanes leave it unset (leadCwd). */
  readonly cwd?: string;
  /**
   * Who chose a local lane's `cwd`: `explicit` (dori launch --cwd), or `runner` (none given: the runner's own
   * `lanes/<key>`, which a recovery asks for again by sending none). Absent on lanes recorded before the field.
   */
  readonly cwdOrigin?: "explicit" | "runner";
  /** A remote lane's working directory on its machine; never used as a local path. */
  readonly remoteCwd?: string;
  readonly model?: string;
  /** How the lane was opened (`dori launch --mode`); absent means `ulw`. Recovery relaunches with the same mode. */
  readonly mode?: LaneMode;
  /** The GitHub issue the lane works on (`owner/repo#N`, its task's `issue:` ref); closed once its PR merges into ciMergeBase. */
  readonly ghIssue?: string;
  /**
   * The Toodo task the lane works on (`dori launch --task <id>`, a positive integer; Toodo is not asked). An autopilot lane
   * gets its reservation's task id here. Absent: no task was named (or the lane predates the field).
   */
  readonly task?: number;
  /** An internal lane's link to the task of the lane it works for (a positive integer); it reads Toodo through that task. */
  readonly parentTask?: number;
  /** The closed lane this one continues for the owner, who wrote in its conversation (lane-continue.ts). */
  readonly continues?: string;
  /** The closed web-manual lane whose session this lane records for Toodo; session-record.ts takes its claim in. */
  readonly records?: string;
  /**
   * A web-manual lane (manual-start.ts startManualLane): the owner opened it from the web app, for a task or in a
   * workspace, and drives it. It runs no goal or prompt, takes no automatic steering, notice or goal resume, and the
   * owner completes its task in Toodo. Set only by that launch, kept by recovery, never inferred from anything else.
   */
  readonly webManual?: true;
  /**
   * The Toodo workspace of a web-manual lane its owner opened without a task: such a lane never has a `task`. It stays
   * on the closed lane beside `omoSession`, so the work done in the workspace can be found after the lane ended.
   */
  readonly workspace?: number;
  /** The ManualLaneStage request id that staged (or last reused) the web-manual lane. */
  readonly manualRequest?: string;
  /**
   * The owner took over this lane (not web-manual) as the one writer of its web terminal (web-terminal.ts): `since` when
   * the writer attached, `lease` its web terminal lease. While set, the lane is treated like a web-manual lane by every
   * automatic input path (steering and lane messages, IDLE-ESCALATE, goal resume, claim settlement and merges,
   * dori lane send). Cleared when that lease ends for any reason, and every stale one when the supervisor worker starts.
   */
  readonly ownerTakeover?: { readonly since: string; readonly lease: string };
  readonly recoveryPending?: boolean;
  readonly recoveryPreviousPane?: string;
  /**
   * The pane the lane's last RUNNER_LANE_DEAD named. Another dead about the same pane raises nothing (nor a dead-panes
   * alert) until the runner sees the lane alive there again or the lane starts afresh.
   */
  readonly deadAlertPane?: string;
  /** A runner lane's recovery: the runner journal head at the hello that asked for it; a lane.started at or before it is stale. */
  readonly recoveryAfter?: number;
  /** An admission reservation is paused until its agent is registered, so recovery never launches it too. */
  readonly launchReservation?: string;
  /** The launch stopped waiting for the runner's answer (a timeout); the runner's lane.started confirms the reservation. */
  readonly launchUnconfirmed?: boolean;
  readonly worktrees?: readonly string[];
  readonly status?: LaneStatus;
  readonly claim?: Claim;
  readonly objection?: Objection;
  readonly history?: readonly HistoryEntry[];
  readonly openedAt: string;
  readonly closedAt?: string;
  readonly lastReplyAt?: number;
  /** IDLE-ESCALATE events sent for the silence lastIdleEscalateAt falls in. */
  readonly idleEscalations?: number;
  /**
   * When the last IDLE-ESCALATE was sent: one at or after the lane was last heard from belongs to the current silence,
   * and the next escalation counts from it and waits twice as long as the previous one.
   */
  readonly lastIdleEscalateAt?: number;
  readonly lastAutoReplyAt?: number;
  /** @deprecated No longer written (the sweep no longer relays pane todo items); old registries still load with it. */
  readonly lastProgressPost?: string;
  /** @deprecated No longer written; kept so old registries load. */
  readonly lastProgressAt?: number;
  /** @deprecated No longer written; kept so old registries load. */
  readonly lastProgressError?: string;
  /** @deprecated No longer written; kept so old registries load. */
  readonly statusMessageId?: string;
  /** @deprecated No longer written; kept so old registries load. */
  readonly lastRemoteReport?: string;
  /** @deprecated No longer written; kept so old registries load. */
  readonly remoteReportsSeen?: readonly { readonly hash: string; readonly at: string }[];
  /**
   * `cli`: every launch and relaunch sets this for the `dori report` footer, so it reports with `dori report` (its runner's, on
   * another machine) and never types into a pane. Absent: a lane registered by an older dori; its next relaunch moves it onto that footer.
   */
  readonly reportVia?: "cli";
  /**
   * `c`: decided once at launch (lane-conversation.ts `laneConversationMode`), the lane answers the owner's messages in
   * its task thread itself; every conversation rule reads this, never the live config. Absent: legacy for its whole life.
   */
  readonly conversation?: "c";
  /**
   * What the owner sees as the lane's state, in one place: its task thread's status line and the status panel both read
   * it (lane-toodo.ts). `kind` is the report kind that set it, or `result` for how the lane ended; `version` only
   * grows (the status line's version); `claimAt` is the claim a result answered (null: none).
   */
  readonly publicStatus?: {
    readonly text: string; readonly kind: string; readonly at: number; readonly version: number; readonly claimAt?: string | null;
    /** The event that set a blocked status, so resolving an earlier blocker cannot clear it. */
    readonly blockedEventId?: string;
    /** For a `result` status: the stage of the outcome that set it, so a reader can word it in its language. */
    readonly state?: { readonly stage: string };
  };
  /** Launched behind `laneSandbox.command` (every local `dori launch` that the sandbox fits, or `--sandbox`); recovery relaunches it the same way. */
  readonly sandbox?: true;
  /** The runner-config `grants` names the lane was launched with (`--grant`); recovery relaunches it with the same ones. */
  readonly grants?: readonly string[];
  /** @deprecated No longer written; kept so old registries load. */
  readonly leadPaneSeen?: readonly { readonly hash: string; readonly at: string }[];
  /** @deprecated No longer written; kept so old registries load. */
  readonly leadPaneViolations?: number;
  /** @deprecated No longer written; kept so old registries load. */
  readonly lastPostedReport?: string;
  /** @deprecated No longer written; kept so old registries load. */
  readonly lastSeenReport?: string;
  /** The last held-back freshness outcome, so a quiet lane logs each state change once, not every tick. */
  readonly lastFreshnessNote?: string;
  /** The owning runner raised a question and can tell us when it disappears. */
  readonly asking?: true;
  /**
   * The failed model call the lane's session stopped on, as its runner reads it from omo (runner/model-stop.ts), and
   * since when (`at`); gone once a call works again. `triedWith`: the usable accounts the lane was last set going with
   * (ai-account-alerts.ts), so that happens once per sign-in.
   */
  readonly modelStop?: ModelStop & { readonly at: number; readonly triedWith?: string };
  readonly recoveryAttempts?: number;
  readonly lastRecoveryAt?: number;
  /** A paused lane whose pane read working on the previous freshness tick (two in a row is reported, never a resume). */
  readonly pausedSeenWorking?: boolean;
  /**
   * A paused lane whose running turn is not known to have stopped: set from the pause until the turn is seen stopped,
   * and by the freshness sweep whenever Escape does not stop it. The app shows such a lane as still working.
   */
  readonly stillWorking?: true;
  /** The status a paused lane had before it was paused; `resume` restores it. */
  readonly pausedFrom?: LaneStatus;
  readonly receipt?: unknown;
  /**
   * The lane's task result was handed over while the lane stayed open for its owner (done-finish.ts finishOpenLane), on
   * claim `claim` (claimVersion). From then on nothing the lane does changes that task.
   */
  readonly finished?: { readonly at: string; readonly claim: string | null };
  /** The runner (machine label) that owns this lane; every lane gets one at launch or adopt; there is no direct path, so a lane without it is only a record left by an old version. */
  readonly runner?: string;
  /** When the lane was bound to its runner (ms since epoch). */
  readonly runnerAdoptedAt?: number;
  /** Since when the owning runner has been silent (ms since epoch); unset while it reports. */
  readonly runnerStaleSince?: number;
  /** When the owning runner last reported for this lane (ms since epoch). */
  readonly lastRunnerReportAt?: number;
  /** Bumped by every registry write; a write carrying an older version than the stored one was made from stale state. */
  readonly version?: number;
};

export const statusOf = (lane: Pick<Lane, "closedAt" | "status">): LaneStatus => (lane.closedAt ? "closed" : (lane.status ?? "working"));

/** The Toodo task a lane shows under: its own, or for one that continues a closed lane for the owner, that lane's. */
export const shownTask = (lane: Pick<Lane, "task" | "continues" | "parentTask">): number | undefined =>
  lane.task ?? (lane.continues === undefined ? undefined : lane.parentTask);

/** Driven by its owner, so no automatic input reaches it: a web-manual lane, or one the owner took over (ownerTakeover). */
export const ownerDriven = (lane: Pick<Lane, "webManual" | "ownerTakeover">): boolean => lane.webManual === true || lane.ownerTakeover !== undefined;

/**
 * Whether the lane stays open for its owner's next message after its done claim (continuation-end.ts heldUntil): one
 * run for a task of its own, or one that continues a closed lane.
 */
export const staysForOwner = (lane: Lane): boolean =>
  !lane.review && lane.records === undefined && !ownerDriven(lane)
  && (lane.continues !== undefined || (lane.task !== undefined && lane.parentTask === undefined));

/**
 * Whether what the lane does now is between it and its owner alone: it continues a closed lane, or its task's result is
 * handed over. The owner's messages to it and its answers are no news for the lead.
 */
export const servesOwner = (lane: Pick<Lane, "continues" | "finished">): boolean => lane.continues !== undefined || lane.finished !== undefined;

/** Whether the lane's task result was handed over on the claim it holds now, so that claim has nothing more to tell. */
export const handedOver = (lane: Pick<Lane, "finished" | "claim">): boolean =>
  lane.finished !== undefined && lane.finished.claim === claimVersion(lane.claim);

/**
 * Whether the lane has nothing left to do and only waits for its owner's next message: it gives up its slot to a new
 * lane.
 */
export const awaitsOwner = (lane: Lane): boolean =>
  statusOf(lane) === "done-claimed" && lane.claim?.settled === true && staysForOwner(lane);

/**
 * Whether the runner takes the owner's conversation texts and answers for a lane that refuses every other input: a
 * web-manual lane its owner opened in a workspace. One started for a task is written to in its terminal.
 */
export const takesOwnerInput = (lane: Pick<Lane, "webManual" | "workspace">): boolean => lane.webManual === true && lane.workspace !== undefined;

/**
 * The fields that end an owner takeover: the flag goes, and the lane's silence counts from `now` (lastReplyAt), so the
 * time the owner spent in its terminal never makes it look idle (no IDLE-ESCALATE the moment it is released).
 */
export const takeoverReleased = (lane: Lane, now: number): Partial<Lane> => ({ ownerTakeover: undefined, lastReplyAt: Math.max(lane.lastReplyAt ?? 0, now) });

export const preservesWork = ({ receipt }: Lane): boolean =>
  typeof receipt === "object" && receipt !== null && "preserveWork" in receipt && receipt.preserveWork === true;

/**
 * A local lane's cwd as a checkout git may run in, else undefined: the directory a runner made for a lane started
 * without --cwd (`cwdOrigin: "runner"`) holds no checkout, so git work for that lane runs in leadCwd as it did before.
 */
export const laneCheckout = (lane: Pick<Lane, "cwd" | "cwdOrigin">): string | undefined => (lane.cwdOrigin === "runner" ? undefined : lane.cwd);

export const withStatus = (lane: Lane, status: LaneStatus, note: string, at: string, patch: Partial<Lane> = {}): Lane => ({
  ...lane,
  ...patch,
  status,
  ...(status === "closed" ? { asking: undefined, modelStop: undefined } : {}),
  ...(status === "paused" ? {} : { stillWorking: undefined }),
  history: [...(lane.history ?? []), { at, status, note }],
});

const missing = (e: unknown): boolean => e instanceof Error && "code" in e && e.code === "ENOENT";

/** The parsed lane file, or null when there is none (a lane moved to the archive meanwhile reads as missing here). */
const readLaneFile = (path: string): Lane | null => {
  try {
    return JSON.parse(readFileSync(path, "utf8")) as Lane;
  }
  catch (e) { if (missing(e)) return null; throw e; }
};

/**
 * `lanes/` holds open lanes only, so the sweeps read O(open lanes). A closed lane is saved there and then renamed into
 * `lanes-archive/` (one atomic step, so a crash leaves it in exactly one place); `read` falls back to the archive, so
 * a closed key is still found (launch refuses to reuse it, close and status still see it). Hand-moved files from the
 * old `lanes-closed/` directory are kept verbatim under `lanes-archive/legacy/`.
 */
export class Registry {
  readonly dir: string;
  readonly archiveDir: string;
  readonly legacyDir: string;
  private readonly oldClosedDir: string;
  private migrated = false;
  constructor(stateDir: string) {
    this.dir = join(stateDir, "lanes");
    this.archiveDir = join(stateDir, "lanes-archive");
    this.legacyDir = join(this.archiveDir, "legacy");
    this.oldClosedDir = join(stateDir, "lanes-closed");
  }

  path(key: string): string {
    return join(this.dir, `${key}.json`);
  }

  archivePath(key: string): string {
    return join(this.archiveDir, `${key}.json`);
  }

  /** The open file first, then the archive: a lane renamed between the two reads is found in the archive. */
  async read(key: string): Promise<Lane | null> {
    return readLaneFile(this.path(key)) ?? readLaneFile(this.archivePath(key));
  }

  /** SQLite releases this per-lane lock even if the owner is killed; live operations never expire. */
  private lock(key: string): Promise<() => void> {
    return acquireStateLock(join(this.dir, `${key}.lock.sqlite`));
  }

  /** Temp file, fsync, rename, then fsync the directory, so a reader or a crash never sees a half-written lane. */
  private save(lane: Lane): Lane {
    mkdirSync(this.dir, { recursive: true });
    let stored: number | undefined;
    let archived = false;
    try {
      const open = readLaneFile(this.path(lane.key));
      const old = open ?? readLaneFile(this.archivePath(lane.key));
      archived = !open && old !== null;
      stored = old?.version;
    } catch { stored = undefined; }
    if (lane.version !== undefined && stored !== undefined && lane.version < stored) {
      console.error(`REGISTRY_STALE_WRITE ${lane.key} written from v${lane.version} over v${stored}; use registry.update`);
    }
    const next: Lane = { ...lane, version: Math.max(stored ?? 0, lane.version ?? 0) + 1 };
    const closed = statusOf(next) === "closed";
    // An archived lane that stays closed is rewritten in place; anything else is written to lanes/ first.
    const dir = closed && archived ? this.archiveDir : this.dir;
    const target = join(dir, `${lane.key}.json`);
    replaceFileDurable(target, JSON.stringify(next, null, 1), 0o600);
    if (closed && !archived) this.moveToArchive(lane.key);
    else if (!closed && archived) {
      // Reopened: the archived copy goes, so the key lives in exactly one place.
      unlinkSync(this.archivePath(lane.key));
      syncDir(this.archiveDir);
    }
    return next;
  }

  /** Atomic rename lanes/<key>.json -> lanes-archive/<key>.json; the caller holds the lane lock. */
  private moveToArchive(key: string): void {
    mkdirSync(this.archiveDir, { recursive: true });
    renameSync(this.path(key), this.archivePath(key));
    syncDir(this.archiveDir);
    syncDir(this.dir);
  }

  /** Archives a closed lane left in lanes/ (written by older code, or a crash between save and rename). */
  private async archiveIfClosed(key: string): Promise<void> {
    const release = await this.lock(key);
    try {
      const lane = readLaneFile(this.path(key));
      if (lane && statusOf(lane) === "closed") this.moveToArchive(key);
    } finally { release(); }
  }

  /**
   * Once per instance: files hand-moved to the old lanes-closed/ go to lanes-archive/legacy/ under their own names
   * (they are not lane records `read` may return: some are dead or abandoned copies of keys that are open again).
   * A name already taken in legacy/ stays in lanes-closed/, which closedKeys keeps reading.
   */
  private migrateLegacy(): void {
    if (this.migrated) return;
    this.migrated = true;
    if (!existsSync(this.oldClosedDir)) return;
    mkdirSync(this.legacyDir, { recursive: true });
    for (const f of readdirSync(this.oldClosedDir)) {
      const to = join(this.legacyDir, f);
      if (!existsSync(to)) renameSync(join(this.oldClosedDir, f), to);
    }
    syncDir(this.legacyDir);
    if (readdirSync(this.oldClosedDir).length === 0) rmdirSync(this.oldClosedDir);
  }

  /** Last writer wins (stale writes are logged as REGISTRY_STALE_WRITE). Prefer `update` for load-modify-save. */
  async write(lane: Lane): Promise<void> {
    const release = await this.lock(lane.key);
    try { this.save(lane); } finally { release(); }
  }

  /**
   * Lock, read the lane fresh, apply `mutate`, save. `mutate` gets null for a missing lane; returning undefined
   * writes nothing. Returns the lane as stored afterwards.
   */
  async update(key: string, mutate: (current: Lane | null) => Lane | undefined | Promise<Lane | undefined>): Promise<Lane | null> {
    const release = await this.lock(key);
    try {
      const current = await this.read(key);
      const next = await mutate(current);
      if (next === undefined) return current;
      if (next.key !== key) throw new Error(`update of lane ${key} returned lane ${next.key}`);
      return this.save({ ...next, version: current?.version ?? 0 });
    } finally { release(); }
  }

  /**
   * `update` that changes only the given fields of the fresh lane (a function gets the fresh lane and may return
   * undefined to write nothing). A missing lane is never recreated: returns null and writes nothing.
   */
  async patch<T extends Lane = Lane>(key: string, fields: Partial<T> | ((current: T) => Partial<T> | undefined)): Promise<T | null> {
    let missing = false;
    const stored = await this.update(key, (current) => {
      if (!current) { missing = true; return undefined; }
      const p = typeof fields === "function" ? fields(current as T) : fields;
      if (p === undefined) return undefined;
      const next = { ...current, ...p, key };
      return JSON.stringify(next) === JSON.stringify(current) ? undefined : next;
    });
    return missing ? null : (stored as T | null);
  }

  /**
   * Remove only the caller's failed admission, never a lane that has since been replaced or launched. With
   * `keepStarted` a reservation the runner's lane.started already gave a pane is launched too and stays: true says it
   * was kept, for the caller to confirm. An adoption omits it, since its draft carries the pane before the runner
   * takes it over.
   */
  async releaseReservation(key: string, token: string, options: { readonly keepStarted?: boolean } = {}): Promise<boolean> {
    const release = await this.lock(key);
    try {
      const current = await this.read(key);
      if (current?.launchReservation !== token) return false;
      if (options.keepStarted && current.pane) return true;
      unlinkSync(this.path(key));
      syncDir(this.dir);
      return false;
    } finally { release(); }
  }

  /** Open lanes: reads lanes/ only, never the archive. A closed lane still found there is archived on the way. */
  async open(): Promise<Lane[]> {
    mkdirSync(this.dir, { recursive: true });
    this.migrateLegacy();
    const lanes: Lane[] = [];
    for (const f of readdirSync(this.dir)) {
      if (!f.endsWith(".json")) continue;
      const lane = readLaneFile(join(this.dir, f));
      if (!lane) continue;
      if (statusOf(lane) === "closed") await this.archiveIfClosed(lane.key);
      else lanes.push(lane);
    }
    return lanes;
  }

  /** Keys of archived lanes, from file names alone (no file is read). */
  archivedKeys(): string[] {
    if (!existsSync(this.archiveDir)) return [];
    return readdirSync(this.archiveDir).filter((f) => f.endsWith(".json")).map((f) => f.slice(0, -".json".length));
  }

  /** Every archived (closed) lane record. Reads the whole archive: for rare or periodic callers only. */
  async archived(): Promise<Lane[]> {
    await this.open();
    return this.readArchive();
  }

  private readArchive(): Lane[] {
    return this.archivedKeys().flatMap((key) => readLaneFile(this.archivePath(key)) ?? []);
  }

  /** Open and archived lanes. Reads the whole archive: for rare or periodic callers only. */
  async list(): Promise<Lane[]> {
    const open = await this.open();
    const keys = new Set(open.map((l) => l.key));
    return [...open, ...this.readArchive().filter((l) => !keys.has(l.key))];
  }

  /** Hand-moved closed files (lanes-archive/legacy/, and lanes-closed/ when anything is left there): [path, name]. */
  legacyFiles(): [string, string][] {
    this.migrateLegacy();
    return [this.legacyDir, this.oldClosedDir].flatMap((dir) => existsSync(dir) ? readdirSync(dir).map((f): [string, string] => [join(dir, f), f]) : []);
  }
}

/** Lock, fresh load, mutate, save: a stale copy can never overwrite newer state (objection, pause). */
export const updateRegistry = (registry: Registry, key: string, mutate: Parameters<Registry["update"]>[1]): Promise<Lane | null> =>
  registry.update(key, mutate);
