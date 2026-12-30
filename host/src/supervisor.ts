import type {
  LaneMachinesReply, LaneMachinesRequest, LaneTerminalOutput, LaneTerminalReply, LaneTerminalRequest, LaneEnd, LaneEndReply, ManualLaneDiscard, ManualLaneDiscardReply, ManualLaneStage, ManualLaneStageReply,
  ServerUpdateStatus, TaskLanesReply, TaskLanesRequest,
} from "../../src/lib/api.ts";
import {
  LANE_CONVERSATION_WAIT_MS, type LaneAnswerReply, type LaneAnswerRequest, type LaneCommandsReply, type LaneCommandsRequest, type LaneConversationReply, type LaneConversationRequest, type LaneDirReply, type LaneDirRequest, type LaneFileReply, type LaneFileRequest, type LaneSendReply, type LaneSendRequest,
  type LaneToolOutputReply, type LaneToolOutputRequest,
} from "../../src/lib/lane-conversation.ts";
import type { MachineJob, MachineReply, MachineRequest } from "../../src/lib/machines.ts";
import type { ReviewSummaryOrder, ReviewSummaryOrderReply } from "../../src/lib/review-summary-request.ts";
import type { ScheduleReply, ScheduleRequest } from "../../src/lib/supervisor-schedules.ts";
import {
  type GitHubSignal, HEARTBEAT_INTERVAL_MS, type HostToWorker, type LaneEndedMessage, type ServerUpdateReply, type ServerUpdateRequest, type WorkerToHost,
} from "./protocol.ts";

type WorkerHandle = {
  readonly post: (message: HostToWorker) => void;
  readonly terminate: () => void;
};

export type WorkerEvents = {
  readonly message: (message: WorkerToHost) => void;
  readonly error: (reason: string) => void;
  readonly exit: (code: number) => void;
};

export type Spawn = (events: WorkerEvents) => WorkerHandle;

export type Timers = {
  readonly now: () => number;
  readonly setTimeout: (run: () => void, ms: number) => unknown;
  readonly clearTimeout: (handle: unknown) => void;
};

export const realTimers: Timers = {
  now: () => Date.now(),
  setTimeout: (run, ms) => setTimeout(run, ms),
  clearTimeout: (handle) => { clearTimeout(handle as ReturnType<typeof setTimeout>); },
};

export type SupervisorTunables = {
  /** How often the watchdog looks at the last heartbeat. */
  readonly heartbeatIntervalMs: number;
  /** A Worker silent this long is hung: its event loop is blocked or it never started. */
  readonly heartbeatTimeoutMs: number;
  readonly backoffBaseMs: number;
  readonly backoffMaxMs: number;
  /** A Worker that ran this long before failing starts the backoff over. */
  readonly stableAfterMs: number;
  /** This many failures within `breakerWindowMs` open the breaker. */
  readonly breakerThreshold: number;
  readonly breakerWindowMs: number;
  /** How long an open breaker waits before it tries one Worker again. */
  readonly breakerCooldownMs: number;
  /** How long a stop waits for the Worker's `stopped` before terminating it. */
  readonly stopDeadlineMs: number;
  /** How long a scheduled-jobs request waits for the Worker's answer. */
  readonly requestTimeoutMs: number;
  /** How long a machines request waits: it may ask every runner, or read a worker's file over ssh. */
  readonly machinesTimeoutMs: number;
  /** A manual start waits for placement and an idle agent: the runner's 90 s `lane.start` plus the brief. */
  readonly manualStartTimeoutMs: number;
  /** Manual discard and end both wait for the runner's 60 s `lane.close`. */
  readonly manualDiscardTimeoutMs: number;
  /** A terminal operation may ask the runner (15 s) and verify the hc terminal. */
  readonly terminalTimeoutMs: number;
  /** How long a pause or resume of a task's lanes may take: less than the 30 s the app waits, so it shows why. */
  readonly taskLanesTimeoutMs: number;
  /** Starting the server update waits for its launcher (up to 60 s registering the Windows task) and a release's version. */
  readonly serverUpdateTimeoutMs: number;
};

const DEFAULT_TUNABLES: SupervisorTunables = {
  heartbeatIntervalMs: HEARTBEAT_INTERVAL_MS,
  heartbeatTimeoutMs: 3 * HEARTBEAT_INTERVAL_MS,
  backoffBaseMs: 1_000,
  backoffMaxMs: 5 * 60_000,
  stableAfterMs: 10 * 60_000,
  breakerThreshold: 5,
  breakerWindowMs: 10 * 60_000,
  breakerCooldownMs: 30 * 60_000,
  // Above the supervisor's own stop deadline (SUPERVISE_STOP_DEADLINE_MS, 15 s), so a clean stop is never cut short.
  stopDeadlineMs: 20_000,
  requestTimeoutMs: 10_000,
  machinesTimeoutMs: 60_000,
  manualStartTimeoutMs: 150_000,
  manualDiscardTimeoutMs: 90_000,
  terminalTimeoutMs: 20_000,
  taskLanesTimeoutMs: 25_000,
  serverUpdateTimeoutMs: 90_000,
};

type SupervisorState = "idle" | "starting" | "running" | "backoff" | "open" | "stopping" | "stopped";

export type SupervisorSnapshot = {
  readonly state: SupervisorState;
  /** Workers started so far, the first one included. */
  readonly starts: number;
  readonly lastHeartbeatAt: number | null;
  /** When the next start is due while in `backoff` or `open`. */
  readonly nextStartAt: number | null;
};

export type SupervisorEvent =
  | { readonly kind: "started"; readonly start: number }
  | { readonly kind: "ready"; readonly start: number }
  | { readonly kind: "failed"; readonly start: number; readonly reason: string; readonly retryInMs: number | null }
  | { readonly kind: "breaker-open"; readonly failures: number; readonly retryInMs: number }
  | { readonly kind: "stopped"; readonly start: number; readonly forced: boolean };

/**
 * Runs the supervisor Worker and keeps it running: a heartbeat watchdog, a restart backoff, and a breaker that stops
 * restarting a Worker that keeps failing. The Worker can fail any way it likes; the thread that owns this object only
 * sees messages and exit codes, so the core serving HTTP on it keeps answering.
 */
export class SupervisorHost {
  readonly #spawn: Spawn;
  readonly #timers: Timers;
  readonly #tune: SupervisorTunables;
  readonly #listeners = new Set<(event: SupervisorEvent) => void>();
  readonly #jobListeners = new Set<(job: MachineJob) => void>();
  readonly #outputListeners = new Set<(output: LaneTerminalOutput) => void>();
  readonly #laneEndListeners = new Set<(event: LaneEndedMessage) => void>();
  /** Leases whose `attach` or `watch` the Worker accepted and whose `end` it has not sent: the ones a Worker loss must end. */
  readonly #leases = new Set<string>();

  #state: SupervisorState = "idle";
  #worker: WorkerHandle | undefined;
  #starts = 0;
  #startedAt = 0;
  #readyAt: number | undefined;
  #lastHeartbeatAt: number | undefined;
  #attempt = 0;
  #failures: number[] = [];
  #halfOpen = false;
  #watchdog: unknown;
  #pending: unknown;
  #nextStartAt: number | undefined;
  #stopping: { readonly done: Promise<void>; readonly finish: (forced: boolean) => void } | undefined;
  #lastRequest = 0;
  readonly #requests = new Map<number, {
    readonly resolve: (reply: never) => void;
    readonly reject: (error: Error) => void;
    readonly timer: unknown;
    /** The lease an `attach` or `watch` request asks for. */
    readonly attach: string | undefined;
  }>();

  constructor(spawn: Spawn, options: {
    timers?: Timers; tunables?: Partial<SupervisorTunables>;
  } = {}) {
    this.#spawn = spawn;
    this.#timers = options.timers ?? realTimers;
    this.#tune = { ...DEFAULT_TUNABLES, ...options.tunables };
  }

  on(listener: (event: SupervisorEvent) => void): () => void {
    this.#listeners.add(listener);
    return () => { this.#listeners.delete(listener); };
  }

  snapshot(): SupervisorSnapshot {
    return {
      state: this.#state,
      starts: this.#starts,
      lastHeartbeatAt: this.#lastHeartbeatAt ?? null,
      nextStartAt: this.#nextStartAt ?? null,
    };
  }

  /** Follows the state of every machines job (install, update, sign-in) the Worker runs, as it sends them. */
  onJob(listener: (job: MachineJob) => void): () => void {
    this.#jobListeners.add(listener);
    return () => { this.#jobListeners.delete(listener); };
  }

  /** Hands a scheduled-jobs request to the running Worker and resolves with its answer; rejects when none is running or it does not answer. */
  schedules(request: ScheduleRequest): Promise<ScheduleReply> {
    return this.#request<ScheduleReply>((id) => ({ type: "schedules", id, request }), this.#tune.requestTimeoutMs);
  }

  /** Hands an order for a review summary to the running Worker, like `schedules`. */
  reviewSummary(order: ReviewSummaryOrder): Promise<ReviewSummaryOrderReply> {
    return this.#request<ReviewSummaryOrderReply>((id) => ({ type: "review-summary", id, order }), this.#tune.requestTimeoutMs);
  }

  /** Hands a Settings > Agent request to the running Worker, like `schedules`. */
  machines(request: MachineRequest): Promise<MachineReply> {
    return this.#request<MachineReply>((id) => ({ type: "machines", id, request }), this.#tune.machinesTimeoutMs);
  }

  /** Hands a manual-lane start to the running Worker; the lane is staged idle and not yet linked to the task. */
  manualStart(request: ManualLaneStage): Promise<ManualLaneStageReply> {
    return this.#request<ManualLaneStageReply>((id) => ({ type: "manual-start", id, request }), this.#tune.manualStartTimeoutMs);
  }

  /** Has the running Worker say where a lane without a task opens in each workspace; same deadline as the terminal. */
  laneMachines(request: LaneMachinesRequest): Promise<LaneMachinesReply> {
    return this.#request<LaneMachinesReply>((id) => ({ type: "lane-machines", id, request }), this.#tune.terminalTimeoutMs);
  }

  /** Has the running Worker close a lane that `manualStart` staged but the core could not commit. */
  manualDiscard(request: ManualLaneDiscard): Promise<ManualLaneDiscardReply> {
    return this.#request<ManualLaneDiscardReply>((id) => ({ type: "manual-discard", id, request }), this.#tune.manualDiscardTimeoutMs);
  }

  endLane(request: LaneEnd): Promise<LaneEndReply> {
    return this.#request<LaneEndReply>((id) => ({ type: "lane-end", id, request }), this.#tune.manualDiscardTimeoutMs);
  }

  /** Has the running Worker pause or resume the open lanes of a task. */
  taskLanes(request: TaskLanesRequest): Promise<TaskLanesReply> {
    return this.#request<TaskLanesReply>((id) => ({ type: "task-lanes", id, request }), this.#tune.taskLanesTimeoutMs);
  }

  onLaneEnded(listener: (event: LaneEndedMessage) => void): () => void {
    this.#laneEndListeners.add(listener);
    return () => { this.#laneEndListeners.delete(listener); };
  }

  /** Hands a web terminal operation to the running Worker, like `schedules`. */
  terminal(request: LaneTerminalRequest): Promise<LaneTerminalReply> {
    return this.#request<LaneTerminalReply>(
      (id) => ({ type: "lane-terminal", id, request }),
      this.#tune.terminalTimeoutMs,
      request.op === "attach" || request.op === "watch" ? request.lease : undefined,
    );
  }

  /**
   * Hands a lane conversation read to the running Worker, which asks the lane's runner; same deadline as the terminal,
   * plus LANE_CONVERSATION_WAIT_MS for a read with `after`, which the runner may hold until the session changes.
   */
  conversation(request: LaneConversationRequest): Promise<LaneConversationReply> {
    const timeoutMs = this.#tune.terminalTimeoutMs + (request.after === undefined ? 0 : LANE_CONVERSATION_WAIT_MS);
    return this.#request<LaneConversationReply>((id) => ({ type: "lane-conversation", id, request }), timeoutMs);
  }

  /**
   * Hands a read of what one tool call of a lane's conversation put out to the running Worker, which asks the lane's
   * runner; same deadline as the terminal.
   */
  toolOutput(request: LaneToolOutputRequest): Promise<LaneToolOutputReply> {
    return this.#request<LaneToolOutputReply>((id) => ({ type: "lane-tool-output", id, request }), this.#tune.terminalTimeoutMs);
  }

  /**
   * Hands a read of one folder of a lane's working folder to the running Worker, which asks the lane's runner; same
   * deadline as the terminal.
   */
  dir(request: LaneDirRequest): Promise<LaneDirReply> {
    return this.#request<LaneDirReply>((id) => ({ type: "lane-dir", id, request }), this.#tune.terminalTimeoutMs);
  }

  /** Hands a read of the commands a lane's agent takes to the running Worker; same way and deadline as `dir`. */
  commands(request: LaneCommandsRequest): Promise<LaneCommandsReply> {
    return this.#request<LaneCommandsReply>((id) => ({ type: "lane-commands", id, request }), this.#tune.terminalTimeoutMs);
  }

  /** Has the running Worker put the owner's file on the machine of the lane it was attached to. */
  file(request: LaneFileRequest): Promise<LaneFileReply> {
    return this.#request<LaneFileReply>((id) => ({ type: "lane-file", id, request }), this.#tune.manualDiscardTimeoutMs);
  }

  /**
   * Hands the owner's message to a lane to the running Worker, which delivers it through the lane's runner; same
   * deadline as the terminal.
   */
  send(request: LaneSendRequest): Promise<LaneSendReply> {
    return this.#request<LaneSendReply>((id) => ({ type: "lane-send", id, request }), this.#tune.terminalTimeoutMs);
  }

  /**
   * Hands the owner's answer to a lane's on-screen prompt to the running Worker, which presses it through the lane's
   * runner; same deadline as the terminal.
   */
  answer(request: LaneAnswerRequest): Promise<LaneAnswerReply> {
    return this.#request<LaneAnswerReply>((id) => ({ type: "lane-answer", id, request }), this.#tune.terminalTimeoutMs);
  }

  /** The server's own update as the running Worker reads it from the supervisor's state; rejects when it cannot. */
  serverUpdateStatus(): Promise<ServerUpdateStatus> {
    return this.#serverUpdate({ op: "status" }, this.#tune.requestTimeoutMs).then((reply) => reply.update);
  }

  /** Has the running Worker start the server's update now; `started` is false when one already runs. */
  serverUpdateStart(): Promise<{ readonly started: boolean; readonly update: ServerUpdateStatus }> {
    return this.#serverUpdate({ op: "start" }, this.#tune.serverUpdateTimeoutMs).then((reply) => ({ started: reply.started === true, update: reply.update }));
  }

  async #serverUpdate(request: ServerUpdateRequest, timeoutMs: number): Promise<Extract<ServerUpdateReply, { ok: true }>> {
    const reply = await this.#request<ServerUpdateReply>((id) => ({ type: "server-update", id, request }), timeoutMs);
    if (!reply.ok) throw new Error(reply.error);
    return reply;
  }

  /**
   * Hands one page of the GitHub event queue to the running Worker, unanswered. False when no Worker runs: the host
   * then leaves the page unacked, so it comes again once one does.
   */
  githubEvents(events: readonly GitHubSignal[]): boolean {
    if (this.#worker === undefined || this.#state !== "running") return false;
    this.#worker.post({ type: "github-events", events });
    return true;
  }

  /** Follows the output and end of every attached web terminal lease, as the Worker sends them. */
  onTerminalOutput(listener: (output: LaneTerminalOutput) => void): () => void {
    this.#outputListeners.add(listener);
    return () => { this.#outputListeners.delete(listener); };
  }

  #request<Reply>(message: (id: number) => HostToWorker, timeoutMs: number, attach?: string): Promise<Reply> {
    const worker = this.#worker;
    if (worker === undefined || this.#state !== "running") return Promise.reject(new Error(`the supervisor is ${this.#state}`));
    const id = ++this.#lastRequest;
    return new Promise<Reply>((resolve, reject) => {
      const timer = this.#timers.setTimeout(() => {
        this.#requests.delete(id);
        reject(new Error(`the supervisor did not answer within ${timeoutMs} ms`));
      }, timeoutMs);
      this.#requests.set(id, { resolve: resolve as (reply: never) => void, reject, timer, attach });
      worker.post(message(id));
    });
  }

  start(): void {
    if (this.#state !== "idle") throw new Error(`supervisor already ${this.#state}`);
    this.#launch();
  }

  /** Replaces the Worker with a fresh one that loads the code on disk now; the core is left alone. */
  async reload(): Promise<void> {
    if (this.#state === "stopped") return;
    await this.#stopWorker();
    this.#attempt = 0;
    this.#failures = [];
    this.#halfOpen = false;
    this.#launch();
  }

  async stop(): Promise<void> {
    await this.#stopWorker();
    this.#state = "stopped";
  }

  #emit(event: SupervisorEvent): void {
    for (const listener of this.#listeners) listener(event);
  }

  #launch(): void {
    this.#clearPending();
    const start = ++this.#starts;
    this.#state = "starting";
    this.#startedAt = this.#timers.now();
    this.#readyAt = undefined;
    // Starting counts as a heartbeat, so a Worker that hangs before its first one is caught by the same watchdog.
    this.#lastHeartbeatAt = this.#startedAt;
    const current = () => this.#starts === start && this.#worker !== undefined;
    this.#worker = this.#spawn({
      message: (message) => { if (current()) this.#onMessage(start, message); },
      error: (reason) => { if (current()) this.#fail(start, `error: ${reason}`); },
      exit: (code) => {
        if (this.#starts !== start) return;
        if (this.#stopping) this.#stopping.finish(false);
        else if (this.#worker !== undefined) this.#fail(start, `exited with code ${code}`);
      },
    });
    this.#armWatchdog(start);
    this.#emit({ kind: "started", start });
  }

  #onMessage(start: number, message: WorkerToHost): void {
    this.#lastHeartbeatAt = this.#timers.now();
    if (message.type === "ready" && this.#state === "starting") {
      this.#state = "running";
      this.#readyAt = this.#lastHeartbeatAt;
      this.#emit({ kind: "ready", start });
    } else if (message.type === "stopped" && this.#stopping) {
      this.#stopping.finish(false);
    } else if (message.type === "schedules" || message.type === "review-summary" || message.type === "machines" || message.type === "manual-start" || message.type === "lane-machines"
      || message.type === "manual-discard" || message.type === "lane-end" || message.type === "task-lanes" || message.type === "lane-terminal" || message.type === "lane-conversation"
      || message.type === "lane-tool-output" || message.type === "lane-dir" || message.type === "lane-commands" || message.type === "lane-file" || message.type === "lane-send" || message.type === "lane-answer" || message.type === "server-update") {
      const request = this.#requests.get(message.id);
      if (request === undefined) return;
      this.#requests.delete(message.id);
      this.#timers.clearTimeout(request.timer);
      if (message.type === "lane-terminal" && message.reply.ok && request.attach !== undefined) this.#leases.add(request.attach);
      request.resolve(message.reply as never);
    } else if (message.type === "machine-job") {
      for (const listener of this.#jobListeners) listener(message.job);
    } else if (message.type === "lane-ended") {
      for (const listener of this.#laneEndListeners) listener(message);
    } else if (message.type === "lane-terminal-output") {
      if (message.output.type === "end") this.#leases.delete(message.output.lease);
      this.#emitOutput(message.output);
    }
  }

  #emitOutput(output: LaneTerminalOutput): void {
    for (const listener of this.#outputListeners) listener(output);
  }

  #armWatchdog(start: number): void {
    this.#watchdog = this.#timers.setTimeout(() => {
      if (this.#starts !== start || this.#worker === undefined || this.#stopping) return;
      const silent = this.#timers.now() - (this.#lastHeartbeatAt ?? this.#startedAt);
      if (silent >= this.#tune.heartbeatTimeoutMs) this.#fail(start, `no heartbeat for ${silent} ms`);
      else this.#armWatchdog(start);
    }, this.#tune.heartbeatIntervalMs);
  }

  #fail(start: number, reason: string): void {
    // A Worker that dies while being stopped has stopped: restarting it would outlive the stop.
    if (this.#stopping) {
      this.#stopping.finish(false);
      return;
    }
    const now = this.#timers.now();
    this.#dropWorker();
    const stable = this.#readyAt !== undefined && now - this.#readyAt >= this.#tune.stableAfterMs;
    if (stable) {
      this.#attempt = 0;
      this.#failures = [];
      this.#halfOpen = false;
    }
    this.#failures = [...this.#failures.filter((at) => now - at < this.#tune.breakerWindowMs), now];
    if (this.#halfOpen || this.#failures.length >= this.#tune.breakerThreshold) {
      this.#emit({ kind: "failed", start, reason, retryInMs: null });
      this.#openBreaker();
      return;
    }
    const delay = Math.min(this.#tune.backoffBaseMs * 2 ** this.#attempt, this.#tune.backoffMaxMs);
    this.#attempt += 1;
    this.#state = "backoff";
    this.#schedule(delay, () => { this.#launch(); });
    this.#emit({ kind: "failed", start, reason, retryInMs: delay });
  }

  #openBreaker(): void {
    const failures = this.#failures.length;
    this.#state = "open";
    this.#schedule(this.#tune.breakerCooldownMs, () => {
      // Half-open: one Worker gets to prove itself; failing before it is stable opens the breaker again.
      this.#halfOpen = true;
      this.#failures = [];
      this.#attempt = 0;
      this.#launch();
    });
    this.#emit({ kind: "breaker-open", failures, retryInMs: this.#tune.breakerCooldownMs });
  }

  #schedule(ms: number, run: () => void): void {
    this.#clearPending();
    this.#nextStartAt = this.#timers.now() + ms;
    this.#pending = this.#timers.setTimeout(() => {
      this.#pending = undefined;
      this.#nextStartAt = undefined;
      run();
    }, ms);
  }

  #clearPending(): void {
    if (this.#pending !== undefined) this.#timers.clearTimeout(this.#pending);
    this.#pending = undefined;
    this.#nextStartAt = undefined;
  }

  #dropWorker(): void {
    const worker = this.#worker;
    this.#worker = undefined;
    if (this.#watchdog !== undefined) this.#timers.clearTimeout(this.#watchdog);
    this.#watchdog = undefined;
    worker?.terminate();
    for (const request of this.#requests.values()) {
      this.#timers.clearTimeout(request.timer);
      request.reject(new Error("the supervisor stopped before it answered"));
    }
    this.#requests.clear();
    // The Worker's hc connections died with it: every lease it held is over, and the core must say so to its browser.
    const leases = [...this.#leases];
    this.#leases.clear();
    for (const lease of leases) this.#emitOutput({ type: "end", lease, reason: "lost" });
  }

  async #stopWorker(): Promise<void> {
    this.#clearPending();
    const worker = this.#worker;
    if (worker === undefined) return;
    const start = this.#starts;
    this.#state = "stopping";
    let finish: (forced: boolean) => void = () => {};
    const done = new Promise<void>((resolve) => {
      let settled = false;
      finish = (forced) => {
        if (settled) return;
        settled = true;
        this.#timers.clearTimeout(deadline);
        this.#stopping = undefined;
        this.#dropWorker();
        this.#emit({ kind: "stopped", start, forced });
        resolve();
      };
    });
    const deadline = this.#timers.setTimeout(() => { finish(true); }, this.#tune.stopDeadlineMs);
    this.#stopping = { done, finish };
    worker.post({ type: "stop" });
    await done;
  }
}

export const workerSpawner = (entry: URL | string): Spawn => (events) => {
  const worker = new Worker(entry);
  worker.addEventListener("message", (event: MessageEvent<WorkerToHost>) => { events.message(event.data); });
  // Bun puts a source excerpt above the `error: <message>` line; the message alone is what a log line needs.
  worker.addEventListener("error", (event: ErrorEvent) => { events.error(/^error: (.+)$/m.exec(event.message)?.[1] ?? event.message); });
  worker.addEventListener("close", (event: Event) => { events.exit((event as CloseEvent).code); });
  return {
    post: (message) => { worker.postMessage(message); },
    terminate: () => { worker.terminate(); },
  };
};
