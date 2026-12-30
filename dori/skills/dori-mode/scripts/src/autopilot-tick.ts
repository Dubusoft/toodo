import { type CandidatesReport, OWNER_REF_UNVERIFIED_FIX, type Reason, type UnfinishedAttempt, type Verdict } from "./autopilot.ts";
import { CONTRACT_REF_KEYS, REPO_MISMATCH_FIX } from "./autopilot-plan.ts";

/**
 * The supervisor's autopilot tick: every `tickMs` (config `autopilot.tickSec`) it judges the autopilot candidates (as
 * `dori autopilot candidates` does). Autopilot is always on; only a pause (`dori autopilot pause`) keeps it from waking
 * the lead. Otherwise it wakes the lead with an urgent `AUTOPILOT_READY` only when the LAUNCH set holds a task id the
 * last wake did not name, and once more every
 * AUTOPILOT_RENOTIFY_MS (naming the current set) while launchable tasks stay unlaunched. A set that only shrinks or
 * changes slots wakes no one; the remembered set silently follows it. A tick that finds nothing to launch forgets the
 * set, so the same ids coming back are news again. A toodo event (kick) brings the next tick forward once the burst
 * has settled: AUTOPILOT_KICK_QUIET_MS after the last kick, or AUTOPILOT_KICK_MAX_MS after the first. Reservations and
 * lane changes raise no toodo event, so an optional `localState` key is compared every pass and a change kicks. The
 * remembered set lives in memory: a supervisor restart announces a waiting set once more.
 *
 * With the optional `execute` dep and `executorOn()` true (config `autopilot.executor`), every judged tick hands its LAUNCH ids
 * to the executor first (an empty list on a pause or an empty set, so open sequences still resume) and wakes the lead only
 * for ids the executor did not take over: a result of kind review, disabled, refused or error (a throw before any execution
 * existed), or none at all. launched, held, paused, failed, ambiguous and interrupted (a throw inside an open execution,
 * resumed next pass) ids are the executor's (it journals its own AUTOPILOT_EXECUTOR_* notices). With the switch off
 * nothing is executed and the wake is exactly the one above.
 *
 * A marked planned task refused only for a contract the lead writes (no `owner:<ref>`, owner refs that all name no owner's
 * Toodo chat message, no criterion, an empty oracle slot where autopilot-oracle.ts asks for one, a blog post with no owner experience record
 * where autopilot-blog.ts asks for one), or whose launch would refuse it later (CandidatesReport.contracts: a broken
 * contract ref, lead files its description names that do not exist) while it is held for something else, would otherwise
 * wait unseen until someone asks why it never starts: every unpaused judged pass journals an urgent
 * `AUTOPILOT_CONTRACT_MISSING` for it, under an id of the task and its findings, so the journal sends it once per task and
 * finding set (again after a restart only once the dedupe tombstone expired).
 *
 * A pass that holds tasks because every quota account is spent or unreadable (`quota-over-threshold`, `quota-unreadable`)
 * wakes the lead once with an urgent `AUTOPILOT_QUOTA_HOLD`, naming the accounts: once per hold episode, again after the
 * hold cleared (or a pause) and came back or the reason changed. Nothing is set on the tasks; launches resume by themselves.
 *
 * The lane's close announces its outcome once (AUTOPILOT_LANE_DONE / AUTOPILOT_LANE_FAILED); a lead that missed it is
 * reminded: every due pass, paused or not, the optional `unfinished` dep names the tasks whose autopilot lane closed
 * AUTOPILOT_FOLLOWUP_MS ago while the task is still not done and not held (on a Toodo wait, paused by the owner after
 * the close, or named by an open dori wait), and each gets an urgent `AUTOPILOT_TASK_UNFINISHED` under
 * `autopilot-unfinished:<laneKey>`. The dep marks each lane it names (markFollowedUp) and only lanes settled with a due
 * follow-up are candidates, so a lane is named at most once and lanes closed before the reminder existed never are.
 */

export const AUTOPILOT_RENOTIFY_MS = 30 * 60_000;
/** How long after its autopilot lane closed a task still not done is reported (AUTOPILOT_TASK_UNFINISHED). */
export const AUTOPILOT_FOLLOWUP_MS = 30 * 60_000;
export const AUTOPILOT_KICK_QUIET_MS = 10_000;
export const AUTOPILOT_KICK_MAX_MS = 60_000;
/** The toodo-server stream events that bring the next tick forward (tasks-changed covers a mark set or cleared). */
export const AUTOPILOT_KICK_EVENTS: ReadonlySet<string> = new Set(["task-ready", "task-status-changed", "resync", "tasks-changed"]);

type AutopilotTickDeps = {
  /** Read every pass, so a config reload applies live. */
  readonly tickMs: () => number;
  /** judgeCandidates over the live reads; throws when toodo cannot be read. */
  readonly judge: () => Promise<CandidatesReport>;
  /** An opaque key of supervisor-local state (reservations, lanes) that raises no toodo event; a change kicks. */
  readonly localState?: () => Promise<string>;
  /** Read every pass: whether `execute` is used (config `autopilot.executor`). */
  readonly executorOn?: () => boolean;
  /** Hands LAUNCH ids to the executor (reconciling open sequences first); a throw is logged and the tick goes on. */
  readonly execute?: (ids: readonly number[]) => Promise<readonly { taskId: number; kind: string }[]>;
  /**
   * Resumes the tasks of running lanes that toodo-server paused for a prerequisite now done (lane-toodo.ts
   * resumeWaitingLaneTasks), and the open lanes of tasks the owner asked to resume (resume-requests.ts). Called on every due pass, before judging and whatever a pause or the executor switch says;
   * a throw is logged and the tick goes on.
   */
  readonly resumeLanes?: () => Promise<void>;
  /**
   * The closed autopilot lanes whose task is still unfinished and not held (autopilot.ts unfinishedAttempts), each named
   * once; called on every due pass, a throw is logged and the tick goes on.
   */
  readonly unfinished?: () => Promise<readonly UnfinishedAttempt[]>;
  readonly enqueue: (id: string, line: string) => void;
  readonly now: () => number;
  readonly log: (line: string) => void;
};

/** The urgent line for a LAUNCH set: `AUTOPILOT_READY #12,#15 slots=1`, `again` on a reminder. */
const readyLine = (ids: readonly number[], slots: number | null, again: boolean): string =>
  `AUTOPILOT_READY ${ids.map((id) => `#${id}`).join(",")} slots=${slots ?? "unlimited"}${again ? " again" : ""}`;

/** The refusals the lead fixes by adding to the task (the owner's ref, the criteria, the oracle slot, the experience record). */
const MISSING_REASONS: readonly Reason[] = ["owner-ref-missing", "criteria-missing", "oracle-missing", "experience-missing"];
/** The refusals the lead fixes on the task itself. */
const CONTRACT_REASONS: readonly Reason[] = [...MISSING_REASONS, "owner-ref-unverified"];
/** Refusals that mean the task is not one autopilot would run anyway, so a missing contract is no news. */
const NOT_CANDIDATE: readonly Reason[] = ["not-flagged", "task-missing", "not-planned"];

/** The missing contract reasons of a marked planned task's verdict; empty when nothing is missing or it is no candidate. */
const contractGaps = (v: Verdict): Reason[] =>
  v.reasons.some((r) => NOT_CANDIDATE.includes(r)) ? [] : v.reasons.filter((r) => CONTRACT_REASONS.includes(r));

/** The fix the lead makes for each kind of finding, named in this order when the findings include that kind. */
const CONTRACT_FIXES: readonly { readonly applies: (finding: string) => boolean; readonly fix: string }[] = [
  {
    applies: (f) => f === "owner-ref-missing" || f === "criteria-missing" || f === "oracle-missing",
    fix: `add the owner's word as an owner:<ref> ref and the criteria, fill the task's "## 기준 구현" section (implementation, inputs, comparison) or add an oracle:none ref`,
  },
  {
    applies: (f) => f === "experience-missing",
    fix: `attach the owner's experience to the blog task: a "## 겪은 일" section linking the work log, task (#<id>) or chat message (toodo:channel/<id>/<message>) it is written from, or an experience:<link> ref; add a blog:none ref when the task is not a blog post`,
  },
  { applies: (f) => f === "owner-ref-unverified" || f.startsWith("owner-ref-unverified:"), fix: OWNER_REF_UNVERIFIED_FIX },
  { applies: (f) => f === "repo-mismatch", fix: REPO_MISMATCH_FIX },
  {
    applies: (f) => f === "ref-invalid" || f === "ref-conflict" || f === "repo-missing",
    fix: `correct the task's invalid or duplicated contract refs (${CONTRACT_REF_KEYS.map((k) => `${k}:`).join(" ")}) with update_task`,
  },
  { applies: (f) => f === "base-not-allowed", fix: "remove the task's base: ref or name a branch that does not deploy (update_task)" },
  { applies: (f) => f.startsWith("files-missing:"), fix: "fix the paths in the task's description with update_task, or create those files" },
];

/** The fixes the lead makes for `findings`, joined in CONTRACT_FIXES order. */
export const contractFixes = (findings: readonly string[]): string =>
  CONTRACT_FIXES.filter((c) => findings.some(c.applies)).map((c) => c.fix).join("; ");

/** The urgent line for a marked task refused for its contract: `AUTOPILOT_CONTRACT_MISSING #12 owner-ref-missing: ...`. */
export const contractLine = (taskId: number, findings: readonly string[]): string =>
  `AUTOPILOT_CONTRACT_MISSING #${taskId} ${findings.join(", ")}: marked for autopilot but refused; ${contractFixes(findings)}, or clear the mark`;

/** The quota reasons that hold tasks while no account can serve them, in the order the notice prefers them. */
const QUOTA_HOLD_REASONS = ["quota-unreadable", "quota-over-threshold"] as const satisfies readonly Reason[];

/** The urgent line for tasks held on quota: `AUTOPILOT_QUOTA_HOLD #12,#15 quota-over-threshold: every account is spent (default); ...`. */
const quotaHoldLine = (ids: readonly number[], reason: (typeof QUOTA_HOLD_REASONS)[number], accounts: readonly string[]): string => {
  const list = accounts.length ? ` (${accounts.join(", ")})` : "";
  const why = reason === "quota-over-threshold" ? "every account is spent" : "no account has a usable quota read";
  return `AUTOPILOT_QUOTA_HOLD ${ids.map((id) => `#${id}`).join(",")} ${reason}: ${why}${list}; launches resume on their own once an account has room - tell the owner`;
};

/** The urgent line for a task left unfinished after its lane closed, with the lead's next step for its outcome. */
export const unfinishedLine = (u: UnfinishedAttempt): string => {
  const next = u.outcome === "done"
    ? `complete toodo task #${u.taskId} with the PR and merge SHA (complete_task), or tell the owner why it stays open`
    : `tell the owner what failed and leave the task to them; re-arm only on the owner's word (dori autopilot rearm ${u.taskId}), or conclude it (conclude_task) if the owner drops it`;
  return `AUTOPILOT_TASK_UNFINISHED #${u.taskId} lane=${u.laneKey} attempt=${u.attempt} outcome=${u.outcome} toodo=${u.mark ?? "none"} status=${u.status}: ${next}`;
};

/** Executor outcomes that leave the task to the lead (the executor started nothing and sent no notice for them). */
const LEAD_KINDS: ReadonlySet<string> = new Set(["review", "disabled", "refused", "error"]);

export class AutopilotTick {
  private nextAt = Number.NEGATIVE_INFINITY;
  private firstKickAt: number | undefined;
  private lastKickAt = Number.NEGATIVE_INFINITY;
  private remembered: { ids: readonly number[]; slots: number | null; at: number } | undefined;
  /** The last error text logged per failing step, so a repeated error is logged once. */
  private readonly errors = new Map<"local" | "execute" | "resume" | "unfinished" | "tick", string>();
  private localKey: string | undefined;
  /** The quota reason of the hold episode already announced; undefined while no quota hold stands. */
  private quotaHold: string | undefined;

  constructor(private readonly deps: AutopilotTickDeps) {}

  /** A toodo change: the next pass judges once kicks pause for AUTOPILOT_KICK_QUIET_MS, or AUTOPILOT_KICK_MAX_MS after the first. */
  kick(): void {
    const now = this.deps.now();
    this.firstKickAt ??= now;
    this.lastKickAt = now;
  }

  private warnOnce(step: "local" | "execute" | "resume" | "unfinished" | "tick", label: string, e: unknown): void {
    const why = e instanceof Error ? e.message : String(e);
    if (why !== this.errors.get(step)) this.deps.log(`${label} ${why}`);
    this.errors.set(step, why);
  }

  due(now: number): boolean {
    if (now >= this.nextAt) return true;
    return this.firstKickAt !== undefined &&
      (now - this.lastKickAt >= AUTOPILOT_KICK_QUIET_MS || now - this.firstKickAt >= AUTOPILOT_KICK_MAX_MS);
  }

  private async checkLocalState(): Promise<void> {
    if (!this.deps.localState) return;
    try {
      const key = await this.deps.localState();
      if (this.localKey !== undefined && key !== this.localKey) this.kick();
      this.localKey = key;
      this.errors.delete("local");
    } catch (e) {
      this.warnOnce("local", "AUTOPILOT_LOCAL_STATE_ERROR", e);
    }
  }

  /** Runs the executor over `ids`; returns the ids of `all` the lead must still hear about. An executor that throws leaves them to the lead. */
  private async execute(ids: readonly number[], all: readonly number[]): Promise<number[]> {
    try {
      const results = await this.deps.execute!(ids);
      this.errors.delete("execute");
      return all.filter((id) => !ids.includes(id) || results.every((r) => r.taskId !== id || LEAD_KINDS.has(r.kind)) );
    } catch (e) {
      this.warnOnce("execute", "AUTOPILOT_EXECUTOR_ERROR", e);
      return [...all];
    }
  }

  /** Journals `AUTOPILOT_QUOTA_HOLD` when an unpaused pass holds tasks on quota and this hold episode was not announced yet. */
  private noticeQuotaHold(report: CandidatesReport, now: number): void {
    const reason = report.paused ? undefined : QUOTA_HOLD_REASONS.find((r) => report.verdicts.some((v) => v.reasons.includes(r)));
    if (reason === undefined) { this.quotaHold = undefined; return; }
    if (reason === this.quotaHold) return;
    this.quotaHold = reason;
    const ids = report.verdicts.filter((v) => v.reasons.includes(reason)).map((v) => v.taskId).sort((a, b) => a - b);
    const accounts = (reason === "quota-over-threshold" ? report.quotaOver : report.quotaSkipped) ?? [];
    this.deps.enqueue(`autopilot-quota-hold:${reason}:${now}`, quotaHoldLine(ids, reason, accounts));
  }

  /** One pass: judges when due. Never throws; an unreadable toodo is logged once per distinct error and retried next tick. */
  async tick(): Promise<void> {
    await this.checkLocalState();
    const now = this.deps.now();
    if (!this.due(now)) return;
    this.nextAt = now + this.deps.tickMs();
    this.firstKickAt = undefined;
    if (this.deps.resumeLanes) {
      try {
        await this.deps.resumeLanes();
        this.errors.delete("resume");
      } catch (e) {
        this.warnOnce("resume", "AUTOPILOT_RESUME_LANES_ERROR", e);
      }
    }
    if (this.deps.unfinished) {
      try {
        for (const u of await this.deps.unfinished()) this.deps.enqueue(`autopilot-unfinished:${u.laneKey}`, unfinishedLine(u));
        this.errors.delete("unfinished");
      } catch (e) {
        this.warnOnce("unfinished", "AUTOPILOT_UNFINISHED_ERROR", e);
      }
    }
    let report: CandidatesReport;
    try {
      report = await this.deps.judge();
    } catch (e) {
      this.warnOnce("tick", "AUTOPILOT_TICK_ERROR", e);
      return;
    }
    if (this.errors.delete("tick")) this.deps.log("AUTOPILOT_TICK_OK");
    if (!report.paused) {
      const found = new Map(report.contracts?.map((c) => [c.taskId, c.findings]));
      for (const v of report.verdicts) {
        const contract = found.get(v.taskId) ?? [];
        // A gap the report details (`owner-ref-unverified: <ref> (<why>)`) is named once, by its details.
        const findings = [...contractGaps(v).filter((r) => !contract.some((f) => f.startsWith(`${r}:`))), ...contract];
        if (findings.length) this.deps.enqueue(`autopilot-contract:${v.taskId}:${findings.join(",")}`, contractLine(v.taskId, findings));
      }
    }
    this.noticeQuotaHold(report, now);
    let ids = report.verdicts.filter((v) => v.verdict === "LAUNCH").map((v) => v.taskId).sort((a, b) => a - b);
    if (this.deps.execute && this.deps.executorOn?.()) ids = await this.execute(report.paused ? [] : ids, ids);
    // A pause wakes no one; forgetting the set makes it news once the pause is lifted.
    if (!ids.length || report.paused) { this.remembered = undefined; return; }
    const prev = this.remembered;
    if (!prev || ids.some((id) => !prev.ids.includes(id))) {
      this.remembered = { ids, slots: report.slots, at: now };
      this.deps.enqueue(`autopilot-ready:${now}`, readyLine(ids, report.slots, false));
      return;
    }
    // Only a shrink or a slots change: follow it silently, keeping the time of the last wake.
    this.remembered = { ids, slots: report.slots, at: prev.at };
    if (now - prev.at < AUTOPILOT_RENOTIFY_MS) return;
    this.remembered.at = now;
    this.deps.enqueue(`autopilot-ready:${now}`, readyLine(ids, report.slots, true));
  }
}
