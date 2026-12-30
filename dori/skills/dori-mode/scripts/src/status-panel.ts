// The Toodo app's status panel: the supervisor pushes a snapshot to
// the core over loopback (`PUT <url>/mcp/supervisor-status` with the server's mcp-token, the url and token file of
// tunables.toodoWriter). The core keeps the latest one and streams it to the open panels.
//
// The snapshot holds the status pages and the quota text made by the same functions as `dori status` and `dori quota`,
// and the same quota read per account for the app's usage cards.
// Lane screens and the quota read (which may call the usage
// endpoints once the shared cache is older than quotaCacheSec) are taken only while a panel is open: the core answers
// every push with how many panels follow it, and between pushes the pass asks it (`GET`). A push while none is open
// carries the shared cache file as it stands (no usage call), so a panel that opens shows usage from the snapshot the
// core replays, and the pass that hears of the panel pushes a full snapshot at once, off the usual schedule.
// A change in which lanes are asking, or work on past their pause, also triggers a push, watched or not. A successful screen read overrides
// the runner's last observation; a failed or skipped read leaves it in effect.
//
// Every listed lane's workflow runs (`dag`, read from their runners with `q.lane.dag`) ride with the snapshot while a
// panel is open, whatever the lane's status: a lane's DAG file lasts until the lane closes, so a lane that claimed done
// or paused keeps its last graph (the screens stay working-only). So that a graph follows its lane within one pass, a
// watched pass that is not otherwise due reads them again and pushes at once when any lane's runs differ from what the
// last push carried (the runs alone: a rewrite with the same runs is no change).
import {
  SUPERVISOR_RECENT_CLOSED_MAX, type SupervisorClosedLane, type SupervisorLane, type SupervisorLaneDag, SupervisorLaneQuestion, SupervisorMachine, SupervisorScreen, type SupervisorStatusSnapshot, type SupervisorStatusWatchers,
} from "../../../../../src/lib/supervisor-status.ts";
import { type Lane, type Registry, statusOf } from "./registry.ts";
import { questionKey, screenQuestion } from "./ask-user.ts";
import { redactSecrets } from "./redact.ts";
import { quotaAccounts, quotaReportText, type UsageLookup } from "./claude-quota.ts";
import type { QuotaPeek } from "./quota-cache.ts";
import { kindStatusText } from "./owner-post.ts";
import type { RunnerView, Status, StatusLane } from "./status.ts";
import { statusText } from "./status.ts";
import { readToken, TOODO_TIMEOUT_MS, type ToodoClientConfig, type ToodoFetch } from "./toodo-client.ts";

/** How often the status panel task runs; each pass decides whether a push is due. */
export const STATUS_PANEL_PASS_MS = 5_000;
/** A push this often while a panel is open. */
export const STATUS_PANEL_WATCHED_MS = 10_000;
/** A push this often while none is, so a panel that opens shows a recent status at once. */
export const STATUS_PANEL_IDLE_MS = 30_000;
/** The lines of a lane's terminal the panel shows. */
export const STATUS_PANEL_SCREEN_LINES = 40;
const QUOTA_TIMEOUT_MS = 30_000;

export type StatusPanelDeps = {
  readonly endpoint: ToodoClientConfig;
  readonly now: () => number;
  readonly timeZone?: string;
  /** The owner's language (config ownerLanguage) a lane's fixed status text is in, read at each pass. */
  readonly language?: () => string | undefined;
  /** What the status pages read (status.ts collectStatus, with the live lead pane). */
  readonly status: () => Promise<Status>;
  /** The shared quota read of `dori quota` (quota-cache.ts sharedQuotaLookup). */
  readonly quota: UsageLookup;
  /** The same cache read without a lookup (quota-cache.ts sharedQuotaPeek), for a push while no panel is open. */
  readonly cachedQuota: QuotaPeek;
  /**
   * The last STATUS_PANEL_SCREEN_LINES lines of a working lane's terminal, with their colors when its runner reads
   * them. `toolQuestion` is the runner's word that the lane's omo watch waits on a question tool call
   * (runner/protocol.ts `q.screen`); it decides `questionInForm` and is never sent to the app.
   */
  readonly screen: (key: string) => Promise<SupervisorScreen & { readonly toolQuestion?: true }>;
  /** An open lane's workflow runs (lane-ops.ts `dag`), undefined when it has none; without it no lane carries `dag`. */
  readonly dag?: (key: string) => Promise<SupervisorLaneDag | undefined>;
  /**
   * The runners' labels, read each pass: when they differ from the last push's, the pass pushes at once, so the app's
   * navigation shows a machine that just joined or left within one pass rather than at the next scheduled push.
   */
  readonly machines?: () => readonly string[];
  /** Open lanes with a pending prompt, read without fetching their screens. */
  readonly asking?: () => Promise<readonly string[]>;
  /** Paused lanes whose running turn has not stopped (Lane.stillWorking). */
  readonly stillWorking?: () => Promise<readonly string[]>;
  /**
   * Open lanes with an open owner decision their own question tool opened, read once per snapshot. The owner answers
   * that question in its form card, so a question dialog or widget on such a lane's screen is not sent as `question`
   * (the lane carries `questionInForm` instead): the app would otherwise offer a second, independent answer path.
   * A screen read with `toolQuestion` does the same for its dialog before the decision opens: the runner's watch has
   * seen the tool call, and its report becomes the form only a few seconds later.
   */
  readonly formQuestions?: () => readonly string[];
  /** The tasks closed lane `key` was recorded on (session-record-store.ts), read for each lane of `recentClosed`. */
  readonly recordedTasks?: (key: string) => readonly number[] | undefined;
  /** Live activity also wakes quiet navigation streams, which do not count as panel watchers. */
  readonly activities?: () => Promise<ReadonlyMap<string, NonNullable<SupervisorLane["activity"]>>>;
  readonly fetch?: ToodoFetch;
  readonly log?: (line: string) => void;
};

const message = (e: unknown): string => (e instanceof Error ? e.message : String(e));

/** How often the recent-closed index reads the whole archive again, for a key closed again under the same name. */
export const RECENT_CLOSED_REINDEX_MS = 10 * 60_000;
/** The archived lanes read in a row while indexing before yielding to the loop: the registry reads are synchronous. */
const RECENT_CLOSED_BATCH = 50;

/**
 * The panel's reader of the archived lanes that closed last (StatusDeps.recentClosed): at most
 * SUPERVISOR_RECENT_CLOSED_MAX, the latest `closedAt` first (then by key), none of the open keys given. It keeps each
 * archived key's close time, reading only the keys that joined the archive since the last call (and the whole archive
 * again every RECENT_CLOSED_REINDEX_MS), then reads the chosen lanes afresh. A record that is missing, unreadable, open
 * again, or without a valid close time is left out alone; a failed read is logged once, when it is indexed. A lane that
 * only recorded another's session (`records`, session-record.ts) is left out too, before the count is taken.
 */
export const recentClosedReader = (
  registry: Pick<Registry, "archivedKeys" | "read">,
  now: () => number,
  log: (line: string) => void = (line) => { console.error(line); },
): ((open: ReadonlySet<string>) => Promise<Lane[]>) => {
  // Each archived key's close time in epoch milliseconds, NaN when its record gives none or it is a recording lane.
  const closedAt = new Map<string, number>();
  let indexedAt = Number.NEGATIVE_INFINITY;
  const closeTime = (lane: Lane | null): number =>
    lane && lane.records === undefined && statusOf(lane) === "closed" && lane.closedAt ? Date.parse(lane.closedAt) : Number.NaN;
  const read = async (key: string, quiet: boolean): Promise<Lane | null> => {
    try { return await registry.read(key); } catch (e) {
      if (!quiet) log(`STATUS_PANEL_ARCHIVE_READ_FAILED ${key}: ${message(e)}`);
      return null;
    }
  };
  return async (open) => {
    if (now() - indexedAt >= RECENT_CLOSED_REINDEX_MS) {
      closedAt.clear();
      indexedAt = now();
    }
    const keys = registry.archivedKeys();
    const listed = new Set(keys);
    for (const key of closedAt.keys()) if (!listed.has(key)) closedAt.delete(key);
    let indexed = 0;
    for (const key of keys) {
      if (closedAt.has(key)) continue;
      closedAt.set(key, closeTime(await read(key, false)));
      if (++indexed % RECENT_CLOSED_BATCH === 0) await new Promise((resolve) => setTimeout(resolve, 0));
    }
    const latest = [...closedAt.entries()]
      .filter(([key, at]) => !Number.isNaN(at) && !open.has(key))
      .sort(([a, x], [b, y]) => y - x || a.localeCompare(b))
      .slice(0, SUPERVISOR_RECENT_CLOSED_MAX);
    const lanes = await Promise.all(latest.map(([key]) => read(key, true)));
    return lanes
      .flatMap((lane) => {
        const at = closeTime(lane);
        if (lane) closedAt.set(lane.key, at);
        return lane && !Number.isNaN(at) ? [{ lane, at }] : [];
      })
      .sort((a, b) => b.at - a.at || a.lane.key.localeCompare(b.lane.key))
      .map(({ lane }) => lane);
  };
};

/** A lane's dag as the snapshot carries it: null when it has none, the error when the read failed. */
const readDag = (dag: NonNullable<StatusPanelDeps["dag"]>, key: string): Promise<NonNullable<SupervisorLane["dag"]> | null> =>
  dag(key).then((value) => value ?? null, (e: unknown) => ({ error: message(e) }));

/**
 * What a push's dags are compared by: each listed lane's runs and subagents, without the time they were written or a
 * read's error.
 */
const dagPrint = (lanes: readonly (readonly [string, SupervisorLane["dag"]])[]): string =>
  JSON.stringify(lanes.map(([key, dag]) => [key, dag && "runs" in dag ? [dag.runs, dag.tasks ?? []] : null]));

/** A runner as the panel shows it: its state, version and last machine sample. */
const panelMachine = (runner: RunnerView): SupervisorMachine => {
  const m = runner.machine;
  const known = (n: number | undefined): n is number => n !== undefined && n >= 0;
  return {
    label: runner.label,
    ...(runner.name ? { name: runner.name } : {}),
    state: runner.state,
    version: runner.version ?? null,
    sample: !m ? null : {
      level: m.level,
      ...(m.os ? { os: m.os } : {}),
      ...(known(m.load1) ? { load1: m.load1 } : {}),
      ...(known(m.memFreePct) ? { memFreePct: m.memFreePct } : {}),
      ...(known(m.diskFreeGb) ? { diskFreeGb: m.diskFreeGb } : {}),
      ageSec: m.ageSec,
    },
  };
};

/**
 * The panel's report of `lane`: its public status (with a result status's post state), else its last report's kind as
 * a fixed text (owner-post.ts), else none.
 */
const publicReport = (
  lane: Partial<Pick<StatusLane, "report" | "publicStatus">>, language: string | undefined,
): { report?: { kind: string; text: string; at: number; state?: { stage: string } } } => {
  const held = lane.publicStatus;
  if (held) return { report: { kind: held.kind, text: held.text, at: held.at, ...(held.state ? { state: held.state } : {}) } };
  const kind = lane.report?.kind;
  if (!lane.report || (kind !== "progress" && kind !== "milestone" && kind !== "blocked" && kind !== "done")) return {};
  return { report: { kind, text: kindStatusText(kind, language), at: lane.report.at } };
};

/**
 * The prompt `screen` shows, as the lane panel's question card answers it: keyed as the runner checks an answer
 * (`questionKey`, over the prompt as read, before redaction), its text redacted as the LANE_ASKING line is.
 */
const panelQuestion = (q: NonNullable<ReturnType<typeof screenQuestion>>): SupervisorLaneQuestion => {
  return {
    key: questionKey(q), ...(q.header ? { header: redactSecrets(q.header) } : {}), text: redactSecrets(q.question),
    options: q.options.map((option) => redactSecrets(option)), ownAnswer: q.ownAnswer === true, pending: q.pending,
  };
};

/**
 * The snapshot of now: the status pages, every open lane with its status, and the runner machines always; the quota
 * as last cached (null while nothing is) when not `watched`, and a live quota read, the working lanes' screens, and
 * every lane's dag, taken together, when it is.
 */
export const collectPanel = async (
  deps: StatusPanelDeps, watched: boolean, sampled?: ReadonlyMap<string, NonNullable<SupervisorLane["activity"]>>,
): Promise<SupervisorStatusSnapshot> => {
  const activities = sampled ?? await deps.activities?.();
  const status = await deps.status();
  const at = Date.parse(status.at);
  const panelQuota = (read: Awaited<ReturnType<UsageLookup>>) =>
    ({ text: quotaReportText(read, at, deps.timeZone), fetchedAt: read.cache?.fetchedAt ?? null, accounts: quotaAccounts(read.results, read.cache) });
  const peeked = watched ? undefined : deps.cachedQuota();
  const quota = !watched ? Promise.resolve(peeked === undefined ? null : panelQuota(peeked))
    : deps.quota(AbortSignal.timeout(QUOTA_TIMEOUT_MS)).then(panelQuota, (e: unknown) => ({ error: message(e) }));
  const inForm = new Set(deps.formQuestions?.());
  const open = [...status.lanes.map((lane) => ({ ...lane, status: "working" as const })), ...(status.otherLanes ?? [])];
  const lanes = Promise.all(open.map(async (lane): Promise<SupervisorLane> => {
    const [fetched, dag] = await Promise.all([
      watched && lane.status === "working" ? deps.screen(lane.key).catch((e: unknown) => ({ error: message(e) })) : null,
      watched && deps.dag ? readDag(deps.dag, lane.key) : null,
    ]);
    // The app's screen is the text and colors alone; the runner's `toolQuestion` stays here.
    const toolQuestion = fetched !== null && "text" in fetched && fetched.toolQuestion === true;
    const screen = fetched !== null && "text" in fetched
      ? { text: fetched.text, ...(fetched.styled !== undefined ? { styled: fetched.styled } : {}) } : fetched;
    const read = screen !== null && "text" in screen ? screenQuestion(screen.text) : null;
    const prompt = read ? panelQuestion(read) : undefined;
    // A selection list (permission or approval) has no form card, so it is still sent. The form answers the tool's
    // question whether or not the screen read matches its dialog, so while the runner still reports the lane asking,
    // the lane stays in the form rather than flickering out whenever a read misses the prompt. A dialog the runner
    // marks as its question tool call's is the form's too, before the form opens and after the owner closes it.
    const questionInForm = (inForm.has(lane.key) && (read ? read.selected === undefined : lane.asking === true))
      || (toolQuestion && read !== null && read.selected === undefined);
    const question = questionInForm ? undefined : prompt;
    const asking = questionInForm || (screen !== null && "text" in screen ? prompt !== undefined : lane.asking);
    const activity = lane.status === "working" ? activities?.get(lane.key) : undefined;
    return {
      key: lane.key,
      status: lane.status,
      task: lane.task ?? null,
      machine: lane.machine ?? "local",
      model: lane.model ?? null,
      ageMin: lane.ageMin,
      // Only sanitized conversation activity carries the lane's words, never raw progress reports.
      ...(activity ? { activity } : {}),
      progress: null,
      ...publicReport(lane, deps.language?.()),
      // A repo guessed from a worktree directory is no owner/name, so it makes no link.
      ...(lane.repo?.includes("/") && lane.pr !== undefined ? { prUrl: `https://github.com/${lane.repo}/pull/${lane.pr}` } : {}),
      ...(lane.webManual ? { webManual: true as const } : {}),
      ...(lane.workspace !== undefined ? { workspace: lane.workspace } : {}),
      ...(lane.takeover ? { takeover: true as const } : {}),
      ...(lane.stillWorking ? { stillWorking: true as const } : {}),
      ...(lane.modelStop ? { modelStop: lane.modelStop } : {}),
      ...(lane.closesAt !== undefined ? { closesAt: lane.closesAt } : {}),
      ...(lane.omoSession ? { omoSession: lane.omoSession } : {}),
      screen,
      ...(asking ? { asking: true as const } : {}),
      // The prompt itself, as the runner's ask-user sweep reads it: a question, a permission or approval selection list.
      ...(question ? { question } : {}),
      ...(questionInForm ? { questionInForm: true as const } : {}),
      ...(deps.dag ? { dag } : {}),
    };
  }));
  // A closed lane carries no screen, dag, or words of its own: its public report, the time it closed, and its record.
  const recentClosed = status.recentClosed?.flatMap((lane): SupervisorClosedLane[] => {
    const closedAt = Date.parse(lane.closedAt);
    if (Number.isNaN(closedAt)) return [];
    const recorded = [...new Set(deps.recordedTasks?.(lane.key))];
    return [{
      key: lane.key, status: "closed", task: lane.task ?? null, machine: lane.machine ?? "local", model: lane.model ?? null,
      ageMin: lane.ageMin, closedAt, progress: null, ...publicReport(lane, deps.language?.()), screen: null,
      ...(lane.workspace !== undefined ? { workspace: lane.workspace } : {}),
      ...(recorded.length > 0 ? { recordedTasks: recorded } : {}),
      ...(lane.omoSession ? { omoSession: lane.omoSession } : {}),
    }];
  });
  return {
    // Servers require `status`, and the web apps up to 2.1.1 show it.
    at, status: [statusText(status)], quota: await quota, lanes: await lanes,
    ...(recentClosed ? { recentClosed } : {}),
    machines: (status.runners ?? []).map(panelMachine),
  };
};

/** One status panel pass for the supervisor's task loop (supervise-loop.ts). */
export const statusPanelPass = (deps: StatusPanelDeps): (() => Promise<void>) => {
  const fetch = deps.fetch ?? ((url, init) => globalThis.fetch(url, init));
  const url = `${deps.endpoint.url.replace(/\/+$/, "")}/mcp/supervisor-status`;
  const log = deps.log ?? ((line: string) => { console.error(line); });
  let watchers = 0;
  let lastPush = Number.NEGATIVE_INFINITY;
  let pushedMachines: string | undefined;
  let pushedAsking: string | undefined;
  let pushedStillWorking: string | undefined;
  let pushedActivity: string | undefined;
  let pushedWatched = false;
  // The listed lanes of the last watched push and their dags' print; undefined after an unwatched push or without `dag`.
  let dagLanes: readonly string[] = [];
  let pushedDags: string | undefined;
  let failure: string | undefined;

  const call = async (token: string, method: "GET" | "PUT", body?: string): Promise<number> => {
    const response = await fetch(url, {
      method,
      headers: { authorization: `Bearer ${token}`, ...(body === undefined ? {} : { "content-type": "application/json" }) },
      ...(body === undefined ? {} : { body }),
      signal: AbortSignal.timeout(TOODO_TIMEOUT_MS),
    });
    const text = await response.text();
    if (response.status !== 200) throw new Error(`HTTP ${response.status}: ${text.trim().slice(0, 200)}`);
    const reply = JSON.parse(text) as Partial<SupervisorStatusWatchers>;
    if (typeof reply.watchers !== "number") throw new Error("the answer names no watchers");
    return reply.watchers;
  };

  /** Whether a listed lane's runs changed since the last watched push (a failed read counts as none). */
  const dagsMoved = async (): Promise<boolean> => {
    const dag = deps.dag;
    if (!dag || watchers === 0 || pushedDags === undefined) return false;
    const read = await Promise.all(dagLanes.map(async (key) => [key, await dag(key).then((value) => value ?? null, () => null)] as const));
    return dagPrint(read) !== pushedDags;
  };

  return async () => {
    const now = deps.now();
    try {
      const token = readToken(deps.endpoint.tokenFile, (text) => new Error(text));
      const machines = deps.machines?.().join("\n");
      const asking = deps.asking ? JSON.stringify([...(await deps.asking())].sort()) : undefined;
      const stillWorking = deps.stillWorking ? JSON.stringify([...(await deps.stillWorking())].sort()) : undefined;
      const activities = await deps.activities?.();
      const activity = activities && JSON.stringify([...activities]);
      const moved = machines !== pushedMachines || asking !== pushedAsking || stillWorking !== pushedStillWorking
        || activity !== pushedActivity;
      if (!moved && watchers === 0 && now - lastPush < STATUS_PANEL_IDLE_MS) watchers = await call(token, "GET");
      const every = watchers > 0 ? STATUS_PANEL_WATCHED_MS : STATUS_PANEL_IDLE_MS;
      // A panel that opened since the last push, which was unwatched, waits for no schedule.
      const opened = (): boolean => watchers > 0 && !pushedWatched;
      if (!moved && !opened() && now - lastPush < every && !(await dagsMoved())) return;
      const push = async (): Promise<void> => {
        // Counted as pushed before it is sent: a core that is down is tried again on the same schedule, not every pass.
        lastPush = now;
        pushedMachines = machines;
        pushedAsking = asking;
        pushedStillWorking = stillWorking;
        pushedWatched = watchers > 0;
        const snapshot = await collectPanel(deps, pushedWatched, activities);
        dagLanes = snapshot.lanes.map((lane) => lane.key);
        pushedDags = pushedWatched && deps.dag ? dagPrint(snapshot.lanes.map((lane) => [lane.key, lane.dag])) : undefined;
        watchers = await call(token, "PUT", JSON.stringify(snapshot));
        pushedActivity = activity;
      };
      await push();
      // The core's answer to an unwatched push names a panel that opened meanwhile: it gets its full snapshot now.
      if (opened()) await push();
      if (failure !== undefined) log(`STATUS_PANEL_RECOVERED ${url}`);
      failure = undefined;
    } catch (e) {
      // Logged once per kind of failure: a core without the panel or a missing token file would log every pass.
      const text = message(e);
      if (text !== failure) log(`STATUS_PANEL_PUSH_FAILED ${url}: ${text}`);
      failure = text;
      watchers = 0;
    }
  };
};
