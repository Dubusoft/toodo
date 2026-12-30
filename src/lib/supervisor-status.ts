// The Dori status panel's snapshot: what the supervisor Worker pushes to the core over
// loopback (`PUT /mcp/supervisor-status` with the MCP token), and what the core streams to
// the web app (`GET /api/supervisor/status`). The core keeps only the latest one, in memory.
// Types only: the server, the web app, and the supervisor in `dori/` all import this file.

/** Where a lane is in its life, as Dori's lane registry names it. */
export type SupervisorLaneStatus = "working" | "paused" | "done-claimed" | "verified-done" | "not-done" | "closed";

/**
 * The last lines of a lane's terminal; `styled`, from a runner that reads it, holds the same lines with their SGR
 * colors and styles, one row per line, each row starting from the default style.
 */
export type SupervisorScreen = { readonly text: string; readonly styled?: string };

/**
 * A workflow node's state as omo's DAG names it: `pending`, `blocked`, `scheduled`, `running`, `completed`, `failed`,
 * `cancelled` or `skipped`. A string, so a state a newer omo adds still reaches the app, which draws it as unknown.
 */
export type SupervisorDagNodeState = string;

/** One node of a lane's workflow run: its id, the label it was given, its state and what it waits for. */
export type SupervisorDagNode = {
  readonly id: string;
  readonly label?: string;
  readonly state: SupervisorDagNodeState;
  /** The ids of the nodes it depends on (its incoming edges). */
  readonly dependsOn: readonly string[];
  readonly attempt: number;
  /** The node is held by a paused run. */
  readonly paused?: true;
  /** ISO time the node was created: a node not started yet has waited since then. */
  readonly createdAt?: string;
  /** ISO times the node started and settled, when it has. */
  readonly startedAt?: string;
  readonly completedAt?: string;
  /** The last error's message, cut short. */
  readonly error?: string;
  /**
   * What runs the node, from its child task as omo's `omo.task.updated` reports it: the category it was routed to
   * (`visual-engineering`), or the agent it was given (`explore`), and the model it runs on (`provider/model`). Absent
   * until omo has spawned the node's task.
   */
  readonly category?: string;
  readonly agent?: string;
  readonly model?: string;
  /** The task's latest line of output while it ran, cut short: the last one it reported, kept once it settles. */
  readonly output?: string;
  /**
   * How far the task has got, from its child task as omo reports it: the turns it has taken, the tool calls it has made,
   * and what it has cost in US dollars, each absent until omo has said it. Kept once it settles.
   */
  readonly turns?: number;
  readonly toolCalls?: number;
  readonly costUsd?: number;
};

/** One workflow (mass-ulw) run of a lane's omo session, as omo's `omo.dag.updated` projects it, without prompts. */
export type SupervisorDagRun = {
  readonly runId: string;
  readonly name: string | null;
  /** The run's status as omo names it (`running`, `paused`, `completed`, `failed`, `cancelled`, ...). */
  readonly status: string;
  /** ISO times. */
  readonly createdAt: string;
  readonly updatedAt: string;
  readonly completedAt?: string;
  /** How many nodes are in each state, and `total`. */
  readonly counts: Readonly<Record<string, number>>;
  readonly nodes: readonly SupervisorDagNode[];
  /** The waves in order, each the ids of its nodes. */
  readonly waves: readonly (readonly string[])[];
};

/**
 * A subagent a lane's omo session spawned outside its workflow runs (a `task` child that no workflow step runs), as
 * omo's `omo.task.updated` reports it.
 */
export type SupervisorLaneTask = {
  /** omo's task id (`st_...`). */
  readonly id: string;
  /** The task's summary, or else its name, cut short. */
  readonly label?: string;
  /**
   * The task's status as omo names it: `pending`, `running`, `paused`, `completed`, `error`, `cancelled`, `interrupted`
   * or `lost`. A string, so a status a newer omo adds still reaches the app, which draws it as unknown.
   */
  readonly state: string;
  /** ISO times the task was created and started, and the last time it changed once it settled. */
  readonly createdAt?: string;
  readonly startedAt?: string;
  readonly completedAt?: string;
  /** The error's message, cut short. */
  readonly error?: string;
  /** What runs it, its latest line of output, and how far it has got, as for a workflow step (`SupervisorDagNode`). */
  readonly category?: string;
  readonly agent?: string;
  readonly model?: string;
  readonly output?: string;
  readonly turns?: number;
  readonly toolCalls?: number;
  readonly costUsd?: number;
};

/**
 * A lane's workflow runs, newest last, and `at`, the epoch milliseconds the lane's omo last reported them. Empty `runs`
 * when its session has started none. `tasks` are the subagents it spawned outside its runs, oldest first (at most
 * LANE_DAG_MAX_TASKS, the newest); absent from an older bridge or runner.
 */
export type SupervisorLaneDag = {
  readonly at: number;
  readonly runs: readonly SupervisorDagRun[];
  readonly tasks?: readonly SupervisorLaneTask[];
};

/**
 * The newest item of a working lane's conversation as one line, which its runner keeps from watching the lane's omo
 * session live (the watch its Conversation tab reads), so the app can say what the lane does without opening it.
 * `doing` names the item's kind as the chat's activity does (`ChatActivityDoing`): `writing` for an assistant reply,
 * `thinking`, the kind of the tool it runs or writes a call to (`reading`, `editing`, `running`, ...), or `working`
 * between those; a string, so a kind a newer runner adds still arrives. `text` is the item's own words, sanitized on the runner: for a reply, its newest
 * non-empty line; for a tool call, its one-line title; each only when it holds no command, path, code, link, or
 * secret (`activityStep`), and cut to LANE_ACTIVITY_TEXT_MAX characters. `step` is the to-do step the lane marked
 * under way, sanitized the same way. `at` is the epoch milliseconds the runner saw the item at.
 */
export type SupervisorLaneActivity = {
  readonly doing: string;
  readonly text?: string;
  readonly step?: string;
  readonly at: number;
};

/** The longest `SupervisorLaneActivity.text` and `step`, in characters. */
export const LANE_ACTIVITY_TEXT_MAX = 160;

/** One open lane as the panel shows it. */
export type SupervisorLane = {
  readonly key: string;
  /** Absent from an older supervisor, which sends working lanes only. */
  readonly status?: SupervisorLaneStatus;
  /** The Toodo task the lane works on, when it named one. */
  readonly task: number | null;
  /** The runner the lane runs on (`local` for this host). */
  readonly machine: string;
  readonly model: string | null;
  /** Minutes since the lane opened. */
  readonly ageMin: number;
  /** Epoch milliseconds the lane closed at: set on the lanes of `recentClosed`, absent on open ones. */
  readonly closedAt?: number;
  /** The lane's last progress line. */
  readonly progress: string | null;
  /**
   * The lane's latest `dori report` row: its kind (`progress`, `milestone`, `blocked`, `question`, `done`, ...), its text,
   * and `at`, the epoch milliseconds it was reported at. Absent when the lane has no report, and from an older supervisor.
   */
  readonly report?: {
    readonly kind: string;
    readonly text: string;
    readonly at: number;
    /**
     * For a `result` report, the state Dori's post stated: its stage (`working`, `pr-open`, `merged`, ...) and, for
     * `pr-open`, the checks of its pull requests (`pending`, `passed`, `failed`), so the app can show the line in its
     * own language. Strings, so a stage a newer Dori adds still arrives; absent from an older supervisor.
     */
    readonly state?: { readonly stage: string };
  };
  /** The lane's pull request as an `https` link, when it has one; absent from an older supervisor. */
  readonly prUrl?: string;
  /**
   * The owner started the lane from the web app with its agent waiting for them: only such a lane offers its terminal for
   * input (the core decides each attempt). Absent on every other lane, and from an older supervisor.
   */
  readonly webManual?: true;
  /**
   * The Toodo workspace the owner opened the lane in to work without a task, whose name then names the lane: only a
   * lane with no `task` has it. Absent on every other lane, and from an older supervisor.
   */
  readonly workspace?: number;
  /**
   * The tasks the work of a closed lane the owner opened was recorded on, in the order of its topics, each once: the
   * first names a lane with no `task`. For showing alone: the lane never worked on them, so nothing it does moves them.
   * Absent until the record wrote a task, when there was nothing to record, and from an older supervisor.
   */
  readonly recordedTasks?: readonly number[];
  /**
   * The owner took this lane (not web-manual) over as the writer of its web terminal: while this is set no automatic input
   * (steering, goal resume, claim settlement or merges) reaches it, and the lane goes back to its automatic flow
   * once the writer detaches. Absent on every other lane, and from an older supervisor.
   */
  readonly takeover?: true;
  /**
   * The lane is `paused`, but the turn it was running has not stopped: it still works, and Dori keeps stopping it.
   * Absent once the turn stopped, on every other lane, and from an older supervisor.
   */
  readonly stillWorking?: true;
  /**
   * Why a failed model call stopped the lane while its `status` still reads working: `login` until an AI account of its
   * machine signs in again, `limit` for a usage limit, `other` for any other failure omo does not retry. Absent while
   * its model calls work, and from an older supervisor or runner.
   */
  readonly modelStop?: "login" | "limit" | "other";
  /**
   * When (epoch ms) the lane closes, while its work is done and it only stays open for the owner's next message. Absent
   * on every other lane, and from an older supervisor.
   */
  readonly closesAt?: number;
  /** The lane's omo session id: absent until its runner reported it, and from an older supervisor. */
  readonly omoSession?: string;
  /**
   * The last lines of the lane's terminal, read when the snapshot was taken; `null` when
   * nobody was watching the panel then, an error when the screen could not be read.
   */
  readonly screen: SupervisorScreen | { readonly error: string } | null;
  /**
   * The lane waits on a question or approval prompt. A successful screen read takes precedence over the runner's
   * last observation, which is available even without a watcher. Absent when not asking or unknown.
   */
  readonly asking?: true;
  /**
   * The prompt itself, set with `asking`: what the Conversation tab shows as a card the owner answers
   * (`laneAnswerPath`). Absent with `asking` from an older supervisor.
   */
  readonly question?: SupervisorLaneQuestion;
  /**
   * The lane's question prompt is one it asked with its question tool: the owner form it opened in the lane's
   * conversation is still open, or the lane's runner reports the tool call pending (the form opens moments later).
   * That form is the one place to answer it, so `question` is left out for that prompt. Absent otherwise, and from an
   * older supervisor.
   */
  readonly questionInForm?: true;
  /**
   * The lane's workflow runs, read with its screen while a panel is watching: `null` when nobody was, or when its omo
   * has reported none (an agent without the DAG bridge, a runner too old to read it); an error when the read failed.
   * Absent from an older supervisor.
   */
  readonly dag?: SupervisorLaneDag | { readonly error: string } | null;
  /**
   * The newest item of the lane's conversation while it works (see `SupervisorLaneActivity`). Absent while its runner
   * has not seen one, on a lane that does not work, and from an older supervisor or runner.
   */
  readonly activity?: SupervisorLaneActivity;
};

/**
 * A question or approval prompt on a lane's screen, as its screen parser read it, secrets redacted. `key` names this
 * prompt (its header, text and options) for an answer, which is refused once the screen shows another. `options` are the
 * prompt's choices in order; `ownAnswer` says whether it also takes an answer in the owner's own words. `pending` counts
 * the questions it holds (more than one when it asks several in turn).
 */
export type SupervisorLaneQuestion = {
  readonly key: string;
  readonly header?: string;
  readonly text: string;
  readonly options: readonly string[];
  readonly ownAnswer: boolean;
  readonly pending: number;
};

/** One runner machine Dori knows, connected or not, `local` (this host) first. */
export type SupervisorMachine = {
  readonly label: string;
  /** The name the owner gave it, shown in place of the label; absent when it has none, and from an older supervisor. */
  readonly name?: string;
  readonly state: "connected" | "stale" | "offline" | "lost" | "revoked";
  /** The runner's version, when it reported one. */
  readonly version: string | null;
  /** The machine's last guard sample, `null` before the first; a reading the runner could not take is absent. */
  readonly sample: {
    readonly level: "ok" | "alert" | "critical";
    readonly os?: string;
    readonly load1?: number;
    readonly memFreePct?: number;
    readonly diskFreeGb?: number;
    /** Seconds since the sample was taken. */
    readonly ageSec: number;
  } | null;
};

/** One usage window of an AI account: `5h` (the five-hour limit) or `7d` (the weekly one). */
export type SupervisorQuotaWindow = {
  readonly window: "5h" | "7d";
  /** Percent of the limit used, 0 to 100. */
  readonly usedPct: number;
  /** Epoch milliseconds the window resets at, when the provider said. */
  readonly resetAt: number | null;
};

/** One AI account's usage as the panel draws it, from the same read as the quota text. */
export type SupervisorQuotaAccount = {
  /** The provider's display name (`Claude SDK`, `OpenAI`). */
  readonly provider: string;
  /** The account, named only when its provider has more than one. */
  readonly account: string | null;
  /** Its windows; empty when no usage was read. */
  readonly windows: readonly SupervisorQuotaWindow[];
  /** Why no usage was read (`token-expired`, `stale-read`), when none was. */
  readonly unavailable: string | null;
  /** Epoch milliseconds of the usage shown, when it is older than the cache keeps reads fresh. */
  readonly staleSince: number | null;
  /** Epoch milliseconds until which the account is not asked again, after a rate limit. */
  readonly backoffUntil: number | null;
};

export type SupervisorStatusSnapshot = {
  /** Epoch milliseconds the supervisor collected the snapshot at. */
  readonly at: number;
  /** The text of `dori status`, for the web apps up to 2.1.1, which show it. */
  readonly status: readonly string[];
  /**
   * The `/quota` text read through the shared quota cache, `fetchedAt` being when the usage
   * endpoints were last called; an error when the read failed; `null` when nobody was
   * watching the panel, so no read was made. `accounts` is the same read per account; absent from an older
   * supervisor, whose text is shown as it is.
   */
  readonly quota:
    | { readonly text: string; readonly fetchedAt: number | null; readonly accounts?: readonly SupervisorQuotaAccount[] }
    | { readonly error: string }
    | null;
  readonly lanes: readonly SupervisorLane[];
  /**
   * The lanes that closed last, outside `lanes`: at most SUPERVISOR_RECENT_CLOSED_MAX archived lanes, the latest closed
   * first, each with its public report alone (no progress, screen or dag). Absent from an older supervisor.
   */
  readonly recentClosed?: readonly SupervisorClosedLane[];
  /** Absent from an older supervisor. */
  readonly machines?: readonly SupervisorMachine[];
};

/** A lane of `recentClosed`: closed, with the time it closed at. */
export type SupervisorClosedLane = SupervisorLane & { readonly status: "closed"; readonly closedAt: number };

/** The most lanes a snapshot's `recentClosed` holds. */
export const SUPERVISOR_RECENT_CLOSED_MAX = 30;

/** The core's answer to a push, and to `GET /mcp/supervisor-status`: how many panels are open. */
export type SupervisorStatusWatchers = { readonly watchers: number };

/** The event a panel stream sends with each snapshot. A stream opened before the first push
 * starts with `ready` and gets its first `status` with that push. */
export const SUPERVISOR_STATUS_EVENT = "status";
