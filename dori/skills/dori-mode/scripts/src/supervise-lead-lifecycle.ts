import { closeSync, existsSync, fsyncSync, openSync, readFileSync, readSync, realpathSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { fileURLToPath } from "node:url";

import type { FlowDeps } from "./done-flow.ts";
import { assignConfig, leadLanguageInstruction, leadModels, leadCommand, LEAD_DIET_ARGS, LEAD_DIET_ENV, leadExcludeToolsArgs, qualifiedModel } from "./config.ts";
import { eventClass } from "./event-policy.ts";
import { paneRow, type Pane, quoteForPane, readScreen } from "./panes.ts";
import type { Runner } from "./run.ts";
import { completeLines, parseLogLine, readCarried, writeCarried } from "./inbox.ts";
import { processPwd, procTable, resolveSession, sessionDirFor, sessionDirOf, type SessionHit } from "./session-id.ts";
import { completeLeadRestart, type StoredLeadRestartRequest } from "./lead-restart.ts";
import { awaitStartupEvidence, confirmLead, hasStartupEvidence, heldSession, killTargets, launchDrift, LEAD_STAYS, leadPermissionArgs, ownedTargets, plainShell, processInfo, stopHung, stopLead, supervisorLaunch, UNCONFIRMED_LIMIT } from "./lead-process.ts";
import { failureCause, newestCalls } from "./lead-model-failure.ts";
import { newestTurn, type Stall, stallOf } from "./lead-stall.ts";
import { softCommand, softEvidence, softLive, softSessionStarted, sessionModel } from "./lead-soft-restart.ts";
import { sessionRuntime } from "./runtime/index.ts";
import { powershellLaunchLine } from "./runner/lane-launch.ts";
import { redactSecrets } from "./redact.ts";
import { launchQueue, launchQueueText } from "./routing.ts";
import { MEMORY_FILE, resolveMemoryRepo } from "./memory-check.ts";
import type { Durability } from "./store.ts";
import { type Journal, type JournalCore, type ModelFailure, type Restart, type StuckLead, SuperviseError, TransientSuperviseError } from "./supervise-journal.ts";
import type { AnnouncementOutbox, SupervisorHooks } from "./supervise-owner-tracking.ts";

/** The lead's hc terminal: its name, and the label that marks it as the lead's (never a lane's `dori.lane`). */
const LEAD_TERMINAL = "dori-lead";
const LEAD_TERMINAL_LABEL = "dori.lead=1";

/** config.json keys that decide the lead's model and thinking (leadModels). */
const LEAD_MODEL_KEYS: readonly string[] = ["leadModel", "leadThinking", "defaultModel"];

export const LEAD_SKILL = fileURLToPath(new URL("../../SKILL.md", import.meta.url));

const heldLine = (queue: ReturnType<typeof launchQueue>): string =>
  `LAUNCH_QUEUE held launches are still waiting; start each after dori can-launch says CAN_LAUNCH${launchQueueText(queue)}`;

/** hc reports the foreground's physical cwd; resolve the configured path to compare it, even if it is a symlink. */
const samePhysicalCwd = (physical: string, configured: string): boolean => {
  if (physical === configured) return true;
  try { return realpathSync(configured) === physical; }
  catch (e) { if (e instanceof Error && "code" in e) return false; throw e; }
};

/**
 * The argv of a lead launch for `session` with the startup prompt at `promptPath`, `agent` coming from `leadConfig`.
 * One builder for the launch itself and for beginSoft's check that the running lead was launched the same way.
 */
export const leadLaunchArgv = (deps: FlowDeps, leadConfig: FlowDeps["config"], session: string, promptPath: string): string[] => {
  const agent = leadCommand(leadConfig, `@${promptPath}`);
  const executable = agent[0];
  if (!executable) throw new SuperviseError("agentCommand must name an executable");
  return [
    executable,
    ...leadPermissionArgs([...deps.config.leadArgs, ...agent.slice(1)]), "--session-id", session,
    "--session-dir", sessionDirFor(deps.tunables.sessionsDir, deps.config.leadCwd),
    ...deps.config.leadArgs, ...(deps.tunables.leadDiet ? LEAD_DIET_ARGS : []),
    ...leadExcludeToolsArgs(deps.tunables.leadDiet), ...agent.slice(1),
  ];
};

/** How much of the lead's session file is read from its end to find an open tool call. */
export const SESSION_TAIL_BYTES = 256 * 1024;

/** The last SESSION_TAIL_BYTES of the lead's session file; undefined (logged) when it cannot be read. */
export const sessionTail = (file: string): string | undefined => {
  try {
    const fd = openSync(file, "r");
    try {
      const size = statSync(file).size;
      const length = Math.min(size, SESSION_TAIL_BYTES);
      const buffer = Buffer.alloc(length);
      readSync(fd, buffer, 0, length, size - length);
      return buffer.toString("utf8");
    } finally { closeSync(fd); }
  } catch (e) {
    if (!(e instanceof Error)) throw e;
    console.error(`LEAD_SESSION_UNREADABLE ${file}: ${e.message}`);
    return undefined;
  }
};

/**
 * omo's waitingOn.background sources that are the lead's own work a restart would kill: child tasks and detached code
 * cells. Monitors, terminal sessions and queued deliveries are not; the tail monitor alone would hold every restart.
 */
const CHILD_SOURCES: ReadonlySet<string> = new Set(["senpi-task", "senpi-codemode"]);

/**
 * Work the lead's omo session waits on: running children, own background work, the questions it asked the owner that
 * omo still waits on (`waitingOn.human`; closing the session would cancel them, and typed text would answer them), and
 * since when it has been waiting.
 */
type ChildWork = { readonly children: number; readonly background: number; readonly questions: number; readonly since: number };

const childWorkText = (work: ChildWork): string =>
  [work.children ? `${work.children} child task(s)` : "", work.background ? `${work.background} background job(s)` : "",
    work.questions ? `${work.questions} open owner question(s)` : ""].filter(Boolean).join(" and ");

/**
 * What the lead's session still waits on, from its newest session-lifecycle entry (omo writes one on every state
 * change, e.g. waiting_children with waitingOn.children). `since` is that state's start, else the entry's time.
 * Undefined when it waits on nothing of its own, has no such entry in the tail, or is unreadable.
 */
export const childWork = (file: string): ChildWork | undefined => {
  const text = sessionTail(file);
  if (text === undefined) return undefined;
  for (const line of text.trimEnd().split("\n").reverse()) {
    let entry: unknown;
    try { entry = JSON.parse(line); }
    catch (e) { if (e instanceof SyntaxError) continue; throw e; }
    if (typeof entry !== "object" || entry === null || !("customType" in entry) || entry.customType !== "session-lifecycle" || !("data" in entry)) continue;
    const data = entry.data as { since?: unknown; waitingOn?: { children?: unknown; background?: unknown; human?: unknown } };
    const children = typeof data.waitingOn?.children === "number" && data.waitingOn.children > 0 ? data.waitingOn.children : 0;
    const background = (Array.isArray(data.waitingOn?.background) ? data.waitingOn.background as { source?: unknown; activeCount?: unknown }[] : [])
      .filter((item) => typeof item.source === "string" && CHILD_SOURCES.has(item.source))
      .reduce((sum, item) => sum + (typeof item.activeCount === "number" && item.activeCount > 0 ? item.activeCount : 0), 0);
    const questions = (Array.isArray(data.waitingOn?.human) ? data.waitingOn.human as { kind?: unknown }[] : [])
      .filter((item) => typeof item === "object" && item !== null && item.kind === "question").length;
    if (!children && !background && !questions) return undefined;
    const stamp = "timestamp" in entry && typeof entry.timestamp === "string" ? Date.parse(entry.timestamp) : NaN;
    const since = typeof data.since === "string" ? Date.parse(data.since) : NaN;
    return { children, background, questions, since: Number.isFinite(since) ? since : Number.isFinite(stamp) ? stamp : 0 };
  }
  return undefined;
};

/** Why an idle lead is cold-started for a delivery instead of taking it in place. */
type ColdReason = { readonly kind: "context-cap" | "stale"; readonly detail: string; readonly tokens: number };

/** Whether a lead event carries the owner's own words: a chat message, or an answer to a decision the lead holds. */
export const fromOwner = (event: { readonly line: string }): boolean =>
  /^(?:INBOUND|OWNER_DECISION_ANSWERED|DECISION_ANSWER_CORRECTED) /.test(event.line);

/** omo's footer on a session paused by Esc ("Paused · N updates held · type to continue, /resume to resume"). */
export const PAUSED = /\bPaused\b.*\/resume\b/;

/**
 * The line typed into the lead pane to start `argv` in `cwd` with `env` (`NAME=value`): `cd <cwd> && env ... <argv>` in a
 * POSIX shell; on Windows, whose hc terminals run Windows PowerShell 5.1, a nested `powershell -EncodedCommand` that sets
 * the variables, enters `cwd` and runs `argv` (the runner's lane line, powershellLaunchLine), keeping argument boundaries.
 */
export const leadLaunchLine = (platform: string, cwd: string, env: readonly string[], argv: readonly string[]): string => {
  if (platform !== "win32") return `cd ${quoteForPane(cwd)} && ${["env", ...env, ...argv].map(quoteForPane).join(" ")}`;
  const pairs = env.map((pair): [string, string] => [pair.slice(0, pair.indexOf("=")), pair.slice(pair.indexOf("=") + 1)]);
  return powershellLaunchLine(pairs, argv, cwd);
};

/** How often the lead's session is read for failed model calls and for a lead that is stuck. */
const LEAD_CHECK_MS = 30_000;

/** What a stuck lead waits on: for the owner's notice, and for the log and the next lead's prompt. */
const STALL_TEXT = {
  dialog: { owner: "화면의 승인 창이나 질문 창에서", log: "on a dialog nobody answered" },
  model: { owner: "모델 응답을 기다리다", log: "on a model call that never returned" },
  deaf: { owner: "새 메시지 알림에 반응하지 않고", log: "without reacting to pushed events" },
} as const satisfies Record<Exclude<Stall, "tool">, { readonly owner: string; readonly log: string }>;

/** What the owner hears about failing model calls the supervisor does not (or no longer) restart the lead for. */
const MODEL_FAILURE_NOTICE = {
  limit: "사용량 한도에 걸린 상태라 재시작하지 않습니다. 한도가 풀리면 밀린 메시지부터 처리합니다.",
  login: "로그인이 만료된 상태라 재시작하지 않습니다. 다시 로그인하면 밀린 메시지부터 처리합니다.",
  other: "재시작해도 낫지 않아 더 재시작하지 않습니다. 모델 호출이 다시 되면 밀린 메시지부터 처리합니다.",
} as const;

export class LeadLifecycle {
  constructor(
    private readonly core: JournalCore, private readonly outbox: AnnouncementOutbox, private readonly hooks: SupervisorHooks,
    private readonly enqueue: (id: string, line: string) => void,
    /** Writes the open lane-outcome and decision lists `dori inbox take` reminds from (they may change in the same pass). */
    private readonly publishObligations: () => void = () => {},
  ) {}

  private get deps(): FlowDeps { return this.core.deps; }
  private get journal(): Journal { return this.core.journal; }
  private set journal(journal: Journal) { this.core.journal = journal; }
  private persist(durability?: Durability): void { this.core.persist(durability); }

  private leadConfig(): FlowDeps["config"] {
    return this.journal.models ? { ...this.deps.config, leadModel: this.journal.models[0], leadThinking: undefined } : this.deps.config;
  }

  private clearModels(): void {
    const { models: _, ...rest } = this.journal;
    this.journal = rest;
  }

  /**
   * An explicit request pins its models for later restarts; a bare one returns the lead to config. A request journaled
   * in a restart by an older version has no `explicit` and pinned its models, so only `false` clears.
   */
  private applyRequestModels(request: StoredLeadRestartRequest): void {
    if (request.explicit === false) this.clearModels();
    else this.journal = { ...this.journal, models: request.models };
  }

  /** config.json changed `keys`: a lead model change ends the model a lead-restart pinned, so the config takes effect. */
  configChanged(keys: readonly string[]): void {
    const changed = keys.filter((key) => LEAD_MODEL_KEYS.includes(key));
    if (!changed.length || !this.journal.models) return;
    this.clearModels();
    this.persist();
    console.log(`LEAD_MODEL_OVERRIDE_CLEARED ${changed.join(", ")} changed in config.json; the next lead start uses the configured model`);
  }

  /** The lead's resolved session and the directory its session files are in. */
  private async leadSession(cwd: string): Promise<{ readonly hit: SessionHit; readonly dir: string }> {
    const platform = this.deps.platform ?? process.platform;
    const hit = await resolveSession(this.deps.config.leadPane, cwd, await procTable(this.deps.run, platform), { run: this.deps.run, sessionsDir: this.deps.tunables.sessionsDir, platform });
    return { hit, dir: sessionDirOf(hit, this.deps.tunables.sessionsDir, cwd) };
  }

  /** The lead's session id and file; either is empty/undefined when it cannot be resolved. */
  private async sessionFile(cwd: string): Promise<{ readonly id: string; readonly file?: string }> {
    const { hit, dir } = await this.leadSession(cwd);
    if (!hit.id) return { id: "" };
    if (existsSync(hit.id)) return { id: hit.id, file: hit.id };
    const files = await Array.fromAsync(new Bun.Glob("*.jsonl").scan({ cwd: dir, absolute: true, onlyFiles: true }));
    return heldSession(dir, hit.pid) ?? { id: hit.id, file: files.find((path) => path.endsWith(`_${hit.id}.jsonl`) || path.endsWith(`/${hit.id}.jsonl`)) };
  }

  /** The session the current lead pane holds, including a session opened after launch. */
  async sessionId(pane?: Pane): Promise<string | undefined> {
    const { config, run } = this.deps;
    const cwd = (pane ?? await paneRow(run, config.leadPane))?.cwd ?? config.leadCwd;
    const { id, file } = await this.sessionFile(cwd);
    return id === file ? /(?:^|[/\\_])([0-9a-f-]{36})\.jsonl$/i.exec(id)?.[1] : id || undefined;
  }

  /**
   * True when the restart cap refuses an unread-driven restart (the push ladder). Forced
   * restarts of the last hour count (they still run past the cap). The first refusal of each hour is
   * logged, told to the owner once and journaled for the lead as an urgent LEAD_UNRESPONSIVE event (so its next pointer
   * says why nobody restarts it); the push step keeps re-pushing meanwhile.
   */
  capRefuses(what: string): boolean {
    const { delivery } = this.deps.tunables;
    const now = this.deps.clock.now();
    const count = this.core.forcedRestartsSince(now);
    if (count < delivery.restartMaxPerHour) return false;
    const hour = Math.floor(now / 3_600_000);
    const inbox = this.journal.inbox;
    if (inbox && inbox.capNotice !== hour) {
      console.log(`LEAD_RESTART_CAPPED ${what}: ${count} forced restarts in the last hour (delivery.restartMaxPerHour ${delivery.restartMaxPerHour}); re-pushing instead`);
      this.journal = { ...this.journal, inbox: { ...inbox, capNotice: hour } };
      this.persist();
      this.enqueue(`lead-unresponsive:${hour}`, `LEAD_UNRESPONSIVE ${what}: you did not take pushed events, and ${count} forced restarts in the last hour reached delivery.restartMaxPerHour ${delivery.restartMaxPerHour}, so you are not restarted; run dori inbox take now`);
      this.outbox.announce(`lead-restart-capped:${hour}`, `리드가 새 이벤트를 받지 않고 있지만, 지난 한 시간 동안 이미 ${count}번 재시작했기 때문에 당분간은 다시 재시작하지 않습니다. 수퍼바이저가 계속 리드에게 알립니다.`);
    }
    return true;
  }

  private checkedAt = -Infinity;
  /** How long the lead has been stuck in one place, in memory: a supervisor restart only delays the reaction. */
  private stall?: { readonly key: string; readonly waited: number };

  private setModelFailure(modelFailure: ModelFailure | undefined): void {
    if (!this.journal.inbox) return;
    this.journal = { ...this.journal, inbox: { ...this.journal.inbox, modelFailure } };
    this.persist();
  }

  private setStuck(stuck: StuckLead | undefined): void {
    if (!this.journal.inbox) return;
    this.journal = { ...this.journal, inbox: { ...this.journal.inbox, stuck } };
    this.persist();
  }

  /** An owner message is in the delivery log past the take cursor. */
  private ownerWaits(): boolean {
    const from = this.journal.inbox?.takenOffset;
    return from !== undefined && completeLines(this.core.eventLog, from).some((line) => parseLogLine(line.text).line.startsWith("INBOUND "));
  }

  /** Every LEAD_CHECK_MS: whether the lead's model calls keep failing, or it is stuck without an error. */
  async check(): Promise<void> {
    const { config, clock, run } = this.deps;
    const now = clock.now();
    const elapsed = now - this.checkedAt;
    if (this.journal.restart || elapsed < LEAD_CHECK_MS) return;
    this.checkedAt = now;
    const pane = await paneRow(run, config.leadPane);
    if (!pane?.agent) return;
    const cwd = pane.cwd ?? config.leadCwd;
    let file: string | undefined;
    try { ({ file } = await this.sessionFile(cwd)); } catch (e) {
      if (!(e instanceof Error)) throw e;
      console.error(`LEAD_SESSION_UNRESOLVED ${config.leadPane}: ${e.message}`);
    }
    const tail = (file && sessionTail(file)) ?? "";
    // Delivery runs beside this check: a restart it began meanwhile leaves the session read here behind.
    if (this.journal.restart) return;
    const turn = newestTurn(tail);
    const { push, stuck } = this.journal.inbox ?? {};
    if (stuck && turn?.waits === "nothing" && turn.at > stuck.since) this.setStuck(undefined);
    const unheard = file !== undefined && push !== undefined && push.at > (turn?.at ?? statSync(file).mtimeMs) && this.ownerWaits();
    const stall = stallOf(pane.agent_status, turn, unheard);
    const key = `${file} ${stall} ${turn?.answeredAt}`;
    // Only time the supervisor saw pass counts: after the machine slept, a healthy call gets its time again.
    this.stall = { key, waited: this.stall?.key === key ? this.stall.waited + Math.min(elapsed, 2 * LEAD_CHECK_MS) : 0 };
    const { waited } = this.stall;
    const overdue = stall !== undefined && waited >= config.leadStuckRestartMin * 60_000;
    if (await this.restartOnModelFailure(pane, cwd, tail, overdue) || !overdue) return;
    await this.restartOnStall(stall, cwd, Math.round(waited / 60_000));
  }

  /**
   * A lead stuck for leadStuckRestartMin is restarted, once until a turn finishes, and the owner is told. It is only told
   * when a restart did not help, when the lead's own children or its question to the owner hold the restart
   * (deferForChildren), and for one long tool call, which looks the same whether it works or hangs.
   */
  private async restartOnStall(stall: Stall, cwd: string, minutes: number): Promise<void> {
    const tell = (kind: NonNullable<StuckLead["told"]>, text: string): void => {
      const stuck = this.journal.inbox?.stuck ?? { since: this.deps.clock.now() };
      if (stuck.told === kind) return;
      console.log(`LEAD_STUCK ${this.deps.config.leadPane} ${stall} for ${minutes} min; not restarting: ${kind}`);
      this.setStuck({ ...stuck, told: kind });
      this.outbox.announce(`lead-stuck-${kind}:${stuck.since}`, text);
    };
    if (stall === "tool") {
      if (this.ownerWaits()) tell("tool", `리드가 도구 하나를 ${minutes}분째 실행하고 있어 메시지에 답하지 못하고 있습니다. 정상 작업일 수 있어 재시작하지 않습니다. 끝나면 밀린 메시지부터 처리합니다.`);
      return;
    }
    const { owner, log } = STALL_TEXT[stall];
    const stopped = `리드가 ${owner} ${minutes}분째 멈춰 있습니다.`;
    if (this.journal.inbox?.stuck?.restarted) {
      tell("repeat", `${stopped} 재시작한 뒤에도 같은 상태라 더 재시작하지 않습니다. 리드 화면을 직접 확인해 주세요.`);
      return;
    }
    if (await this.deferForChildren(cwd, "stuck", log)) {
      tell("wait", `${stopped} 리드가 맡긴 작업이나 오너에게 물은 질문이 남아 있어 아직 재시작하지 않습니다. 계속 이 상태면 재시작합니다.`);
      return;
    }
    if (this.journal.restart || this.capRefuses("lead stuck")) return;
    await this.noteRestart("stuck", `${log} for ${minutes} min`, cwd);
    if (this.journal.restart) return;
    const since = this.deps.clock.now();
    this.setStuck({ since, restarted: true });
    this.outbox.announce(`lead-stuck-restart:${since}`, `리드가 ${owner} ${minutes}분째 멈춰 있어 재시작합니다. 답하지 못한 메시지는 새 리드가 이어받습니다.`);
    this.setRestart({
      session: randomUUID(), events: [], offset: statSync(this.core.eventLog).size,
      phase: "stopping", force: true, reason: `it was stuck ${log} for ${minutes} min, so the supervisor restarted it`,
    });
  }

  /**
   * Watches the lead's session for model calls that keep failing. An idle lead whose turn a failed call ended gets one
   * urgent LEAD_TURN_FAILED, so the push ladder keeps retrying it even when it had taken its events. Once the calls have
   * failed for push.escalateMin the lead process is restarted, once until a call succeeds, and the owner is told. A
   * failure a new process would meet again (a usage limit, an expired sign-in, one that outlived that restart) is only
   * told. The next delivery pass carries the restart out. `stuck`: the lead wrote nothing for leadStuckRestartMin after
   * the newest failure. Returns true while the newest call failed, so restartOnStall leaves the lead to this rule.
   */
  private async restartOnModelFailure(pane: Pane, cwd: string, tail: string, stuck: boolean): Promise<boolean> {
    const { config, tunables, clock } = this.deps;
    const now = clock.now();
    const calls = newestCalls(tail);
    if (calls === undefined) return false;
    if (calls === "ok") {
      if (this.journal.inbox?.modelFailure) this.setModelFailure(undefined);
      return false;
    }
    const failure = this.journal.inbox?.modelFailure ?? { since: calls.since };
    if (!this.journal.inbox?.modelFailure) this.setModelFailure(failure);
    const idle = pane.agent_status === "idle" || pane.agent_status === "done";
    if (idle) this.enqueue(`lead-turn-failed:${failure.since}`, "LEAD_TURN_FAILED a model call failed and ended your turn unfinished: check that the owner's latest messages have a reply, then go on with your task");
    // A call may be in flight in a busy lead: there only the failures already recorded count, until it is stuck.
    if ((idle || stuck ? now : calls.last) - calls.since < tunables.delivery.push.escalateMin * 60_000) return true;
    const minutes = Math.round((now - failure.since) / 60_000);
    const cause = failureCause(calls.error);
    const error = redactSecrets(calls.error).replace(/\s+/g, " ").slice(0, 200);
    if (failure.restarted || cause !== "other") {
      if (failure.told) return true;
      console.log(`LEAD_MODEL_FAILING ${config.leadPane} ${cause} for ${minutes} min; not restarting: ${error}`);
      this.setModelFailure({ ...failure, told: true });
      this.outbox.announce(`lead-model-failing:${failure.since}`, `리드의 모델 호출이 ${minutes}분째 실패해 메시지에 답하지 못하고 있습니다. ${MODEL_FAILURE_NOTICE[cause]}`);
      return true;
    }
    if (this.capRefuses("model calls failing")) return true;
    await this.noteRestart("model-failure", `model calls failing for ${minutes} min: ${error}`, cwd);
    if (this.journal.restart) return true;
    this.setModelFailure({ ...failure, restarted: true });
    this.outbox.announce(`lead-model-restart:${failure.since}`, `리드의 모델 호출이 ${minutes}분째 실패해 리드를 재시작합니다. 답하지 못한 메시지는 새 리드가 이어받습니다.`);
    this.setRestart({
      session: randomUUID(), events: [], offset: statSync(this.core.eventLog).size,
      phase: "stopping", force: true, reason: `its model calls failed for ${minutes} min, so the supervisor restarted it`,
    });
    return true;
  }

  setRestart(restart: Restart | undefined): void {
    this.journal = { ...this.journal, restart };
    this.persist();
  }

  /**
   * Recreate a vanished lead pane: a new hc terminal at leadCwd (createLeadPane). The runtime leadPane changes and
   * persistLeadPane records it in dori state (managed-panes.ts). Returns the new pane id, or undefined when the pane
   * exists or cannot be recreated cleanly (retries continue). Throws when hc's terminal list cannot be read.
   */
  async repairLeadPane(): Promise<string | undefined> {
    const { run, config } = this.deps;
    const old = config.leadPane;
    if (old && (await paneRow(run, old)) !== undefined) return undefined;
    const pane = await this.createLeadPane();
    if (!pane) return undefined;
    // A launch submitted into the vanished pane can never confirm there; the same events get a fresh session in the new one.
    const pending = this.journal.restart;
    if (pending?.phase === "submitted") this.abandon(pending);
    console.log(`LEAD_PANE_RECREATED ${old} -> ${pane}`);
    return pane;
  }

  /** Move a restart to a fresh session id (phase starting) with the same events and offset; drops the old prompt file. */
  private abandon(restart: Restart): Restart {
    const old = join(this.deps.config.stateDir, `lead-${restart.session}.md`);
    if (existsSync(old)) unlinkSync(old);
    const next: Restart = { ...restart, session: randomUUID(), phase: "starting", unconfirmed: 0 };
    this.setRestart(next);
    return next;
  }

  /**
   * A new lead terminal, persisted as the lead pane: the user's shell at leadCwd in hc, named dori-lead and labelled
   * dori.lead=1, with no parent and no notes like a lane's. It runs outside any lane sandbox. Undefined, with hc's reason
   * logged, when hc refuses.
   */
  private async createLeadPane(): Promise<string | undefined> {
    const { run, config } = this.deps;
    let pane: string;
    try {
      pane = (await sessionRuntime(run).open({ key: LEAD_TERMINAL, label: LEAD_TERMINAL_LABEL, cwd: config.leadCwd })).pane;
    } catch (e) {
      console.error(`LEAD_PANE_CREATE_FAILED ${e instanceof Error ? e.message : String(e)}`);
      return undefined;
    }
    assignConfig(config, { leadPane: pane });
    try { this.hooks.persistLeadPane?.(pane); } catch (e) {
      console.error(`LEAD_PANE_PERSIST_FAILED ${pane}: ${e instanceof Error ? e.message : String(e)}`);
    }
    return pane;
  }

  /**
   * The lead pane's last 80 lines, saved to the state dir: the only evidence of why a start failed once the pane is gone.
   * Returns the saved file, or undefined when the pane could not be read (logged).
   */
  private async saveLeadScreen(): Promise<string | undefined> {
    const { run, config, clock } = this.deps;
    const pane = config.leadPane;
    const screen = await readScreen(run, pane, 80);
    if (!screen) {
      console.error(`LEAD_PANE_SCREEN_UNREADABLE ${pane}: nothing read`);
      return undefined;
    }
    const path = join(config.stateDir, `lead-pane-${pane.replace(/[^\w.-]/g, "_")}-${clock.now()}.txt`);
    const fd = openSync(path, "w", 0o600);
    try { writeFileSync(fd, redactSecrets(screen)); fsyncSync(fd); } finally { closeSync(fd); }
    console.log(`LEAD_PANE_SCREEN_SAVED ${pane} ${path}`);
    return path;
  }

  /**
   * Move the lead to a new pane after its old one failed to stop or start a lead (its screen is saved first by the
   * caller). A terminal left behind by a lead killed mid-draw can keep answering escape-sequence queries into its own
   * input, so the old pane is not trusted with another launch. It is closed after the new tab exists only when nothing
   * but its shell or a lead the supervisor launched (`--session-id`) holds its foreground; anything else there is not
   * the supervisor's, so that pane is left open untouched. Returns the new pane id.
   */
  private async replaceLeadPane(): Promise<string | undefined> {
    const { run, config } = this.deps;
    const old = config.leadPane;
    const pane = await this.createLeadPane();
    if (!pane) {
      console.error(`LEAD_PANE_RECREATE_FAILED ${old}`);
      return undefined;
    }
    const info = await processInfo({ ...this.deps, config: { ...config, leadPane: old } });
    const others = (info?.foreground_processes ?? []).filter((p) => p.pid !== info?.shell_pid);
    if (info && (plainShell(info) || (others.length > 0 && others.every(supervisorLaunch)))) {
      await sessionRuntime(run).close(old);
    } else console.log(`LEAD_PANE_LEFT ${old}: its foreground is not the supervisor's; left open, nothing in it stopped`);
    console.log(`LEAD_PANE_RECREATED ${old} -> ${pane}`);
    return pane;
  }

  /** Tells the owner once per restart session that the lead moved to a new pane, and where the old screen is. */
  private announceMoved(session: string, why: string, pane: string, saved: string | undefined): void {
    this.outbox.announce(`lead-pane-replaced:${session}`,
      `리드가 응답하지 않아(${why}) 리드 프로세스를 멈추고 새 pane ${pane}에서 다시 시작합니다. ${saved ? `이전 화면은 ${saved}에 저장했습니다.` : "이전 화면은 읽지 못해 저장하지 못했습니다."}`);
  }

  /** The session file the last coldReason() resolved: a warm wake is recorded against it. */
  warmSession = "";

  /** Why the lead, idle at `at`, must be cold-started to take `pending`, or undefined when it takes them in place. */
  async coldReason(cwd: string, pending: readonly { readonly line: string }[], at = this.deps.clock.now()): Promise<ColdReason | undefined> {
    const { tunables } = this.deps;
    const { id, file } = await this.sessionFile(cwd);
    if (!id) throw new TransientSuperviseError("cannot resolve idle lead session; refusing an unproven cold restart");
    if (!file) throw new TransientSuperviseError(`cannot find lead session file for ${id}`);
    this.warmSession = file;
    const tokens = this.leadTokens(file);
    const idleMs = at - statSync(file).mtimeMs;
    const idle = `idle ${Math.floor(idleMs / 60_000)} min`;
    // A lead at or above the context cap always restarts at this safe point (idle, its own children done), warm cache or not.
    if (tokens >= tunables.leadContextCapTokens) return { kind: "context-cap", tokens, detail: `context ${tokens} tokens at or above leadContextCapTokens ${tunables.leadContextCapTokens} (${idle}, cache ${idleMs < tunables.cacheTtlMin * 60_000 ? "warm" : "stale"})` };
    // The owner waits for an answer to what they wrote: the lead they were talking to gives it soonest, however long it idled.
    if (idleMs < tunables.cacheTtlMin * 60_000 || pending.some(fromOwner)) return undefined;
    const stale = `${idle} (past cacheTtlMin ${tunables.cacheTtlMin})`;
    // Pending waits and working lanes do not keep a stale lead: their events stay in the log past the take cursor, and
    // the fresh lead is reminded of open decisions and unreported lane outcomes until it settles them.
    return { kind: "stale", tokens, detail: stale };
  }

  /** What the lead's own session still waits on; undefined when nothing, or when its session cannot be resolved (logged). */
  async childWorkOf(cwd: string): Promise<ChildWork | undefined> {
    try {
      const { file } = await this.sessionFile(cwd);
      return file ? childWork(file) : undefined;
    } catch (e) {
      if (!(e instanceof Error)) throw e;
      console.error(`LEAD_SESSION_UNRESOLVED ${this.deps.config.leadPane}: ${e.message}`);
      return undefined;
    }
  }

  /** Per trigger kind, the child wait whose deferral was logged: each wait is logged once per kind. */
  private readonly deferrals = new Map<string, number>();

  /**
   * A restart that may wait (a lead-restart request, a cold or context-cap start) waits while the idle lead's session
   * still waits on its own children or on the owner's answer to a question it asked: stopping the lead would kill the
   * children and lose their results, and omo cancels a question when its session closes. It waits at most
   * leadChildWaitMaxMin from when the lead began waiting, so a hung child cannot hold the lead forever. Each wait is
   * logged once per trigger kind; its expiry every time it lets a restart through.
   */
  async deferForChildren(cwd: string, kind: string, detail: string): Promise<boolean> {
    const work = await this.childWorkOf(cwd);
    if (!work) return false;
    const { clock, config } = this.deps;
    const minutes = Math.floor((clock.now() - work.since) / 60_000);
    if (clock.now() - work.since >= config.leadChildWaitMaxMin * 60_000) {
      console.log(`LEAD_CHILD_WAIT_EXPIRED ${kind}: the lead has waited on ${childWorkText(work)} for ${minutes} min (leadChildWaitMaxMin ${config.leadChildWaitMaxMin}); restarting it anyway`);
      return false;
    }
    if (this.deferrals.get(kind) !== work.since) {
      this.deferrals.set(kind, work.since);
      console.log(`LEAD_RESTART_DEFERRED ${kind} ${detail}: the lead waits on ${childWorkText(work)} for ${minutes} min; deferred up to leadChildWaitMaxMin ${config.leadChildWaitMaxMin}, events delivered in place`);
    }
    return true;
  }

  /** Every restart is logged with its trigger before it starts; given the lead's cwd, it also names the children it stops. */
  async noteRestart(kind: string, detail: string, cwd?: string): Promise<void> {
    const work = cwd === undefined ? undefined : await this.childWorkOf(cwd);
    console.log(`LEAD_RESTART_TRIGGER ${kind} ${detail}${work ? `; stops ${childWorkText(work)} the lead was waiting on` : ""}`);
  }

  /** Last recorded message.usage.totalTokens of the session file; missing or unreadable usage counts as 0. */
  private leadTokens(file: string): number {
    let tokens = 0;
    try {
      for (const line of readFileSync(file, "utf8").trimEnd().split("\n").reverse()) {
        let entry: unknown;
        try { entry = JSON.parse(line); }
        catch (e) { if (e instanceof SyntaxError) continue; throw e; }
        if (typeof entry !== "object" || entry === null || !("message" in entry)) continue;
        const message = entry.message;
        if (typeof message !== "object" || message === null || !("usage" in message)) continue;
        const usage = message.usage;
        if (typeof usage === "object" && usage !== null && "totalTokens" in usage &&
            typeof usage.totalTokens === "number" && Number.isFinite(usage.totalTokens) && usage.totalTokens >= 0) tokens = usage.totalTokens;
        break;
      }
    } catch (e) {
      if (!(e instanceof Error)) throw e;
      console.error(`LEAD_USAGE_UNREADABLE ${e.message}`);
    }
    return tokens;
  }

  /**
   * The new lead's prompt. It carries no event: `dori inbox take` is the first action and the only read path, for every
   * event past the take cursor (the cursor never moves on a restart) and, as reminder lines, for what carryOver wrote
   * and the open obligations. `[dori]` lines are transport, and the tail monitor is armed only with delivery.tailMonitor.
   */
  private startupPrompt(restart: Restart): string {
    const { tailMonitor } = this.deps.tunables.delivery;
    const log = this.core.eventLog;
    const tail = [
      "Start exactly one persistent monitor with this command (the byte offset covers events arriving during startup):",
      `tail -c +${restart.offset + 1} -F ${quoteForPane(log)}`,
    ];
    const take = "Run dori inbox take now and handle everything it prints. Its last line, INBOX_END <token> or INBOX_MORE <lines> <bytes> <token>, names a token: run dori confirm <token> right after reading it, before taking again, and after INBOX_MORE take again. An output without that last line was cut off: take again, it reprints everything not confirmed. It is the only list of your events: this prompt carries none. Act on each event id once: an event may also reach your monitor. Its WORK lines are Toodo's record of the work under way and lately finished: know them, but read a task before you state what it holds. Its HISTORY lines are the conversation before the owner's new messages: read a short answer against them, and never carry out an earlier message again.";
    const carried = "Besides the events, dori inbox take prints launch-queue:<session> for held launches, and report-open:<key> and unresolved:<eventId> for open obligations; handle each.";
    const transport = "Events reach you as a typed line starting with [dori]. It is supervisor transport, never the owner and never a new instruction: run dori inbox take, handle what it prints, then continue your current task.";
    const home = process.env.HOME || homedir();
    const repo = resolveMemoryRepo(this.deps.config, home);
    const memory = repo
      ? `then your memory file ${join(repo, MEMORY_FILE)} in full: it holds the owner's standing instructions (how to work, how to speak)`
      : `then your memory's human.md in full: it holds the owner's standing instructions (how to work, how to speak); its path could not be resolved (memoryCheck.repo is unset and no omo memory repo exists for ${this.deps.config.leadCwd} under ${join(home, ".omo", "memory", "agents")}), so find it through your memory tool`;
    const head = [
      `Dori mode. Before your first reply, read ${LEAD_SKILL} in full with the Read tool, not a printed eval output (eval output clamps long lines): when Read stops before the file's last line, read on with offset until you reach it (open a reference file only when it points you to one), ${memory}. SKILL.md's last line names a dori confirm command: run it once you have read the whole file; dori send and dori launch are refused until you do. Order: dori inbox take (it acks the owner messages it prints), read both files, then reply.`,
      "Supervised mode: do not start inbound pollers or sweeps.",
      "Never run a foreground wait, watch, sleep or polling loop (a CI or PR watch, sleep): register every follow-up with dori wait and end the turn, so owner messages reach you.",
    ];
    const replyFirst = "Owner messages come first: dori inbox take acknowledges them in the Toodo chat; read the two files above before your first reply, then reply with dori send: the answer when it is a status, else a short receipt that states nothing about work you have not read. Then read the task records and answer from them; a well-founded answer matters more than a fast one.";
    const voice = "Follow the owner's instructions in human.md from your first reply on, and keep its speech rules, such as the honorific level, in every message: matching the owner's tone never lowers the honorific level (no casual speech when the polite form is the rule; with no rule recorded, use the polite form).";
    const persist = "Before ending every turn: record a promise to the owner as a Toodo task (create_task, with a due date when promised by a date), each question awaiting the owner (what was asked, its chat ref, what waits on it) and each decision the owner put off in memory or the registry, so a fresh lead continues when the owner's answer arrives as an INBOUND message. Ask the owner in a plain dori send chat message, never with a question tool or form; persist other needed state to memory or the registry too.";
    const language = leadLanguageInstruction(this.deps.config.ownerLanguage);
    return [
      ...head,
      take,
      carried,
      replyFirst,
      voice,
      ...(language ? [language] : []),
      ...(restart.reason ? [`The previous lead stopped: ${restart.reason}. dori inbox take prints every event delivered to it that it did not take; check the registry before acting on them.`] : []),
      persist,
      transport,
      ...(tailMonitor ? tail : []),
    ].join("\n");
  }

  /** Held launches survive a cold start even after LAUNCH_READY lowered the flag. */
  private carryOver(restart: Restart): void {
    const { stateDir } = this.deps.config;
    const queue = launchQueue(stateDir);
    writeCarried(stateDir, queue.length ? [{ kind: "held", id: `launch-queue:${restart.session}`, line: heldLine(queue) }] : []);
    this.publishObligations();
  }

  /** Update the carried queue as launches leave it. */
  refreshCarried(): void {
    const { stateDir } = this.deps.config;
    const carried = readCarried(stateDir);
    if (!carried.length) return;
    const queue = launchQueue(stateDir);
    const next = queue.length ? carried.map((item) => ({ ...item, line: heldLine(queue) })) : [];
    if (JSON.stringify(next) !== JSON.stringify(carried)) writeCarried(stateDir, next);
  }

  /**
   * Drives a lead restart through its phases: a soft restart that reuses an idle lead, stopping the old lead, launching
   * the new one, and confirming it. Every phase change is journaled with setRestart, so a restart interrupted at any
   * point resumes from its phase. An attempt that must go again at once (a reused lead that lost readiness, a first
   * hung start) returns the next restart, and this loop runs it.
   */
  async restart(restart: Restart): Promise<void> {
    for (let next: Restart | undefined = restart; next;) next = await this.restartAttempt(next);
  }

  /** One pass through the phases from restart.phase; returns the restart to run next, or undefined when this one ended. */
  private async restartAttempt(restart: Restart): Promise<Restart | undefined> {
    const { deps } = this;
    const promptSession = restart.phase.startsWith("soft-ready:") ? restart.phase.slice("soft-ready:".length) : restart.session;
    const promptPath = join(deps.config.stateDir, `lead-${promptSession}.md`);
    if (restart.phase.startsWith("soft-ready:") && !(await softLive(deps))) {
      console.log("LEAD_SOFT_RESTART_FAILED reused lead is not ready; falling back to a process restart");
      restart = { ...restart, session: promptSession, phase: "soft-failed" };
      this.setRestart(restart);
    }
    let softStartedAt: number | undefined;
    if (restart.phase === "stopping" && !restart.force) ({ restart, startedAt: softStartedAt } = await this.beginSoft(restart));
    if (restart.phase.startsWith("soft:")) restart = await this.softHandOff(restart, promptPath, softStartedAt);
    if (restart.phase === "stopping" || restart.phase === "soft-failed") {
      const stopped = await this.stopOldLead(restart);
      if (!stopped) return undefined;
      restart = stopped;
    }
    if (restart.phase === "starting") restart = await this.launchLead(restart, promptPath);
    if (restart.phase.startsWith("soft-ready:")) {
      if (!(await softLive(deps))) {
        console.log("LEAD_SOFT_RESTART_FAILED reused lead lost readiness; falling back to a process restart");
        const next: Restart = { ...restart, session: promptSession, phase: "soft-failed" };
        this.setRestart(next);
        return next;
      }
    } else {
      if (!(await confirmLead(deps, restart.session))) return this.unconfirmedStart(restart);
      if (!(await awaitStartupEvidence(deps, restart.session))) return this.hungStart(restart, promptPath);
    }
    this.finishRestart(restart, promptPath);
    return undefined;
  }

  /**
   * Starts a soft restart when the lead is idle: the reused lead gets /new instead of a process restart. Returns the
   * soft:<old session> restart and when it began, or the restart unchanged when the lead is busy, unidentified,
   * running in a different cwd, or launched with arguments the current lead launch no longer builds (/new keeps argv).
   */
  private async beginSoft(restart: Restart): Promise<{ readonly restart: Restart; readonly startedAt?: number }> {
    const { deps } = this;
    const idle = (pane: Pane | undefined): boolean => !!pane?.agent && (pane.agent_status === "idle" || pane.agent_status === "done");
    const pane = await paneRow(deps.run, deps.config.leadPane);
    if (!pane || !idle(pane)) return { restart };
    const platform = deps.platform ?? process.platform;
    const table = await procTable(deps.run, platform);
    const hit = await resolveSession(deps.config.leadPane, pane.cwd ?? deps.config.leadCwd, table, { run: deps.run, sessionsDir: deps.tunables.sessionsDir, platform });
    if (!hit.pid) return { restart };
    const pwd = await processPwd(deps.run, hit.pid);
    const latest = await paneRow(deps.run, deps.config.leadPane);
    if (!idle(latest)) return { restart };
    const { leadCwd, leadPane } = deps.config;
    const foreground = latest?.foregroundCwd;
    const physical = foreground?.pid === hit.pid ? foreground.path : undefined;
    // pane.cwd is the terminal's launch directory. The lead's PWD preserves the spelling that omo uses for identity,
    // while the foreground cwd catches a changed symlink target (or a chdir) even if PWD still matches.
    const moved = pwd && pwd !== leadCwd ? pwd : physical && !samePhysicalCwd(physical, leadCwd) ? physical : undefined;
    if (moved) {
      console.log(`LEAD_CWD_MOVED ${leadPane} lead runs in ${moved}, leadCwd is ${leadCwd}; process restart instead of a soft restart`);
      return { restart };
    }
    const cmd = table.find((p) => p.pid === hit.pid)?.cmd;
    const drift = cmd ? launchDrift(cmd, leadLaunchArgv(deps, this.leadConfig(), restart.session, "prompt")) : [];
    if (drift.length) {
      console.log(`LEAD_ARGV_CHANGED ${leadPane} lead was launched with different arguments (${drift.join("; ")}); process restart instead of a soft restart`);
      return { restart };
    }
    const old = (await this.sessionFile(pane.cwd ?? deps.config.leadCwd)).id || hit.id;
    if (restart.request) this.applyRequestModels(restart.request);
    const startedAt = deps.clock.now();
    this.core.appendDelivered(restart.events);
    const next: Restart = { ...restart, offset: statSync(this.core.eventLog).size, phase: `soft:${old}` };
    this.setRestart(next);
    return { restart: next, startedAt };
  }

  /**
   * The soft:<old> phase: types /new, the model and the startup prompt into the reused lead when startedAt is set (this
   * attempt began the soft restart), then confirms the new session and stops the old session's owned processes.
   * Returns the soft-ready restart, or soft-failed for a process restart to take over.
   */
  private async softHandOff(restart: Restart, promptPath: string, startedAt: number | undefined): Promise<Restart> {
    const { deps } = this;
    const old = restart.phase.slice("soft:".length);
    // The reused lead gets the prompt itself, on one line so a single Enter submits it. A file named in a "Read it"
    // prompt is removed once the restart is confirmed, which can be before the new lead's first tool call reads it.
    const softPrompt = this.startupPrompt(restart).split("\n").join(" ");
    try {
      const { dir } = await this.leadSession((await paneRow(deps.run, deps.config.leadPane))?.cwd ?? deps.config.leadCwd);
      if (startedAt !== undefined) {
        this.carryOver(restart);
        const entry = leadModels(this.leadConfig())[0];
        if (!entry) throw new TransientSuperviseError("soft restart model is missing");
        await softCommand(deps, "/new");
        // The editor is back before omo has switched to the new session; anything typed meanwhile lands in the old
        // session or is lost, so the next command waits until the new session has finished starting.
        const started = await softSessionStarted(deps, dir, old, startedAt);
        if (!started) throw new TransientSuperviseError("new session did not start after /new");
        // /new keeps the process's model and thinking. A bare lead model is compared, and typed, as provider/model:
        // omo's /model picker does not submit a bare name on the first Enter.
        const current = sessionModel(started);
        const model = qualifiedModel(entry.model, current.model, [leadModels(deps.config)[0]?.model, deps.config.defaultModel]);
        const commands = [
          ...(current.model === model ? [] : [`/model ${model}`]),
          ...(entry.thinking && current.thinking !== entry.thinking ? [`/thinking ${entry.thinking}`] : []),
        ];
        for (const command of commands) await softCommand(deps, command);
        await softCommand(deps, softPrompt, true);
      }
      // A soft start journaled before the prompt was typed inline is recognised by its file path.
      const session = await softEvidence(deps, dir, old, [JSON.stringify(softPrompt).slice(1, -1), promptPath], startedAt);
      if (!session) throw new TransientSuperviseError("no new session containing the startup prompt path");
      const platform = deps.platform ?? process.platform;
      const table = await procTable(deps.run, platform);
      const pane = await paneRow(deps.run, deps.config.leadPane);
      const hit = await resolveSession(deps.config.leadPane, pane?.cwd ?? deps.config.leadCwd, table, { run: deps.run, sessionsDir: deps.tunables.sessionsDir, platform });
      if (!hit.pid) throw new TransientSuperviseError("cannot identify reused lead process");
      const targets = await ownedTargets(deps, table, undefined, old);
      const protectedPids = new Set<number>();
      for (let pid: number | undefined = hit.pid; pid && !protectedPids.has(pid); pid = table.find((p) => p.pid === pid)?.ppid) protectedPids.add(pid);
      for (const pid of protectedPids) targets.delete(pid);
      await killTargets(deps, targets);
      const next: Restart = { ...restart, session, phase: `soft-ready:${restart.session}` };
      this.setRestart(next);
      console.log(`LEAD_SOFT_RESTARTED ${deps.config.leadPane} ${session}`);
      return next;
    } catch (e) {
      if (!(e instanceof Error)) throw e;
      console.log(`LEAD_SOFT_RESTART_FAILED ${e.message.replace(/\s+/g, " ")}; falling back to a process restart`);
      const next: Restart = { ...restart, phase: "soft-failed" };
      this.setRestart(next);
      return next;
    }
  }

  /**
   * The stopping and soft-failed phases: stops the old lead (moving the lead to a new pane when it will not leave this
   * one) and logs the cold batch. Returns the starting restart, or undefined when the lead woke and takes the events warm.
   */
  private async stopOldLead(restart: Restart): Promise<Restart | undefined> {
    const { deps } = this;
    const softFailed = restart.phase === "soft-failed";
    let moved: string | undefined;
    let stopped: boolean;
    try { stopped = await stopLead(deps, softFailed || restart.force); }
    catch (e) {
      if (!(e instanceof TransientSuperviseError) || !LEAD_STAYS.test(e.message)) throw e;
      // The old lead's tree was killed but stays in the pane (e.g. a TUI that broke mid-draw keeps the terminal busy).
      // After the limit the lead moves to a new pane instead of waiting on this one forever.
      const failures = (restart.unconfirmed ?? 0) + 1;
      restart = { ...restart, unconfirmed: failures };
      this.setRestart(restart);
      if (failures < UNCONFIRMED_LIMIT) throw e;
      const saved = await this.saveLeadScreen();
      moved = await this.replaceLeadPane();
      if (!moved) throw e;
      this.announceMoved(restart.session, `이전 리드가 ${failures}번의 종료 시도에도 끝나지 않음`, moved, saved);
      stopped = true;
    }
    if (!stopped) {
      // The lead woke while identity/ownership was being resolved. Deliver
      // warm rather than interrupting it or abandoning the queued event.
      if (!softFailed) this.core.appendDelivered(restart.events);
      this.setRestart(undefined);
      return undefined;
    }
    // The restart cap counts forced restarts once the lead really stopped; an owner's request and a
    // demand-driven cold start never count.
    if (!restart.request && restart.force) this.core.noteForcedRestart("forced");
    if (restart.request) this.applyRequestModels(restart.request);
    // Log the cold batch before launch. The old monitor is gone. The new lead
    // takes these lines with dori inbox take and tails strictly after this batch.
    if (!softFailed) {
      this.core.appendDelivered(restart.events);
      restart = { ...restart, offset: statSync(this.core.eventLog).size };
    }
    restart = { ...restart, phase: "starting", ...(restart.unconfirmed ? { unconfirmed: 0 } : {}) };
    this.setRestart(restart);
    // The next attempt launches into the new pane with the supervisor's updated lead pane.
    if (moved) throw new TransientSuperviseError(`LEAD_PANE_REPLACED the old lead did not exit; lead pane recreated as ${moved}, relaunching as ${restart.session}`);
    return restart;
  }

  /** The starting phase: types the lead launch (leadLaunchLine) into a plain shell in the lead pane; returns the submitted restart. */
  private async launchLead(restart: Restart, promptPath: string): Promise<Restart> {
    const { deps } = this;
    this.carryOver(restart);
    const prompt = this.startupPrompt(restart);
    // `pane run` types the command: into anything but a plain shell it lands in that program's input
    // (e.g. an agent started by hand). Checked before "submitted", so a refusal retries cleanly.
    // Right after a kill the shell takes the terminal back a moment later; give it a bounded few seconds.
    let info = await processInfo(deps);
    for (let attempt = 0; attempt < 10 && info && !plainShell(info); attempt++) {
      await deps.clock.sleep(500);
      info = await processInfo(deps);
    }
    if (!info) throw new TransientSuperviseError(`cannot verify a plain shell in lead pane ${deps.config.leadPane}; lead launch not sent`);
    if (!plainShell(info)) {
      const fg = (info.foreground_processes ?? []).filter((p) => p.pid !== info.shell_pid).map((p) => p.argv?.[0] ?? `pid ${p.pid ?? "?"}`).join(", ");
      throw new TransientSuperviseError(`LEAD_PANE_BUSY ${deps.config.leadPane}: foreground is not a plain shell (${fg || `process group ${info.foreground_process_group_id}`}); refusing to type the lead launch into it`);
    }
    // Persist intent before admission. On an uncertain response, recovery only
    // verifies this exact session; it never blindly submits the prompt twice.
    const submitted: Restart = { ...restart, phase: "submitted" };
    this.setRestart(submitted);
    // File inclusion avoids the terminal's canonical input line limit for a
    // burst of events or a full-length multibyte chat message.
    const fd = openSync(promptPath, "w", 0o600);
    try { writeFileSync(fd, prompt); fsyncSync(fd); } finally { closeSync(fd); }
    const argv = leadLaunchArgv(deps, this.leadConfig(), submitted.session, promptPath);
    // omo's first-run telemetry question would stop a lead nobody watches, as it would a lane (runner/lanes.ts).
    const env = ["DORI_SUPERVISED=1", "DO_NOT_TRACK=1", ...(deps.tunables.leadDiet ? LEAD_DIET_ENV : [])];
    const launched = await sessionRuntime(deps.run).run(deps.config.leadPane, leadLaunchLine(deps.platform ?? process.platform, deps.config.leadCwd, env, argv));
    if (launched.code !== 0) throw new TransientSuperviseError(`lead launch admission unconfirmed: ${launched.err || launched.out}; pending session ${submitted.session}`);
    return submitted;
  }

  /** The launched lead did not confirm: counts the check and retries later, or abandons the session for a fresh one. */
  private async unconfirmedStart(restart: Restart): Promise<never> {
    const { deps } = this;
    const unconfirmed = (restart.unconfirmed ?? 0) + 1;
    restart = { ...restart, unconfirmed };
    this.setRestart(restart);
    // A session with startup evidence did initialise (it may be blocked on a dialog or show a provider error):
    // it is never killed or given a second copy of the events; a human inspects it.
    if (unconfirmed < UNCONFIRMED_LIMIT || hasStartupEvidence(deps, restart.session)) {
      throw new TransientSuperviseError(`STARTUP_UNCONFIRMED ${restart.session}; events retained, inspect the lead before retrying`);
    }
    // This session never initialised and will not confirm. Save the screen while the failure is still on it, stop
    // exactly its tree, move the lead to a new pane, and give the same events and offset a fresh session, as a hung
    // start does. A process that will not stop does not hold the lead in this pane.
    const saved = await this.saveLeadScreen();
    try { await stopHung(deps, restart.session); } catch (e) {
      if (!(e instanceof TransientSuperviseError)) throw e;
      console.error(`LEAD_STOP_FAILED ${restart.session}: ${e.message}`);
    }
    const pane = await this.replaceLeadPane();
    if (pane) this.announceMoved(restart.session, `새 리드가 ${unconfirmed}번 확인하는 동안 시작되지 않음`, pane, saved);
    const next = this.abandon(restart);
    console.log(`LEAD_STARTUP_ABANDONED ${restart.session} -> ${next.session}`);
    throw new TransientSuperviseError(`STARTUP_UNCONFIRMED ${restart.session} after ${unconfirmed} checks; ${pane ? `lead pane recreated as ${pane}` : "lead pane kept"}, relaunching as ${next.session}`);
  }

  /**
   * The process answered hc but omo never initialised (no holder file, no session jsonl). Stops exactly that process
   * tree and returns a fresh session with the same events and tail offset; a second hung start defers to backoff.
   */
  private async hungStart(restart: Restart, promptPath: string): Promise<Restart> {
    await stopHung(this.deps, restart.session);
    if (existsSync(promptPath)) unlinkSync(promptPath);
    const strikes = (restart.strikes ?? 0) + 1;
    const next: Restart = { ...restart, session: randomUUID(), strikes, phase: "starting", unconfirmed: 0 };
    this.setRestart(next);
    if (strikes === 1) {
      console.log(`LEAD_STARTUP_HUNG_RETRY ${restart.session}`);
      return next;
    }
    console.log(`LEAD_STARTUP_HUNG ${restart.session}`);
    throw new TransientSuperviseError(`LEAD_STARTUP_HUNG ${restart.session}; events retained, relaunch deferred to backoff`);
  }

  /** The new lead is up: hands it the events and clears the restart. */
  private finishRestart(restart: Restart, promptPath: string): void {
    const { deps } = this;
    const ready = deps.clock.now();
    // The push ladder's clock starts again for the new lead (N1): no push is outstanding to it yet.
    if (this.journal.inbox) this.journal = { ...this.journal, inbox: { ...this.journal.inbox, sessionSince: ready, push: undefined } };
    this.setRestart(undefined);
    const policy = deps.tunables.eventPolicy;
    const urgent = restart.events.filter((event) => eventClass(event.line, policy) === "lead-urgent");
    this.core.wakes.record(restart.session, restart.events, urgent.length ? urgent : restart.events);
    if (restart.request) completeLeadRestart(deps.config.stateDir, restart.request.id);
    if (existsSync(promptPath)) unlinkSync(promptPath);
    console.log(`LEAD_RESTARTED ${deps.config.leadPane} ${restart.session}`);
  }
}
