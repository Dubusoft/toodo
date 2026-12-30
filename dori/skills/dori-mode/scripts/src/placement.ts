import { availableParallelism } from "node:os";

import type { DoriConfig, GuardThresholds, PlacementConfig } from "./config.ts";
import { doneRepos } from "./signals.ts";
import { LaneOpsError, type LaneOps } from "./lane-ops.ts";
import { type SampleResult, UNSUPPORTED_SHELL } from "./remote-guard.ts";
import { waitingLanes } from "./launch-admission.ts";
import { canLaunch, type LaunchVerdict } from "./routing.ts";
import type { RunnerRow } from "./runner/hub.ts";
import type { WorkspaceEntry } from "./runner/protocol.ts";

/** The reserved machine name for this host. */
export const LOCAL_MACHINE = "local";
/** This host holds launches while its 1-minute load exceeds its core count times this. */
export const LOAD_PER_CORE_MAX = 4;

/** The Toodo workspace of a launch's task: the machine it names (`local`: this host) and its repository text. */
export type WorkspaceHome = { readonly machine: string; readonly repository: string | null };

export type PlacementInput = {
  readonly machine?: string; readonly cwd?: string; readonly done: string;
  /** The launch task's workspace when it names a machine (launch-service's taskWorkspaceHome). */
  readonly home?: WorkspaceHome;
  /** The repo (owner/repo or a bare repo name) the lane's worktree is made of, when the Done line does not name it. */
  readonly repo?: string;
};

export type Placement = {
  /** "local" or a machine label. */
  readonly machine: string;
  /**
   * `runner`: a runner declares the workspace; `workspace`: a workspace task while no runner declares any (this host);
   * `workspace-machine`: the machine the task's Toodo workspace names, chosen among several declaring runners, for a
   * launch with no repo because its runner is connected, or for a repo no runner declares but that machine's runner detects.
   */
  readonly source: "flag" | "runner" | "workspace" | "workspace-machine" | "default";
  /** source runner or workspace-machine: the owner/repo the chosen runner declares or detects. */
  readonly rule?: string;
  /** Only a default or workspace-machine placement without `candidates` may move (fallbackMachines). */
  readonly movable: boolean;
  /** source runner or workspace-machine with a repo: the checkout the chosen runner reported for the repo. */
  readonly cwd?: string;
  /**
   * source runner: false when the owning runner (every candidate, when there are several) is not connected, so the
   * launch holds for it. A movable workspace-machine placement that is false moves, and holds only when it cannot.
   */
  readonly online?: boolean;
  /**
   * source runner, only when two or more runners declare the repo: every declaring runner in candidate order
   * (placement.fallback order, then label); `machine`/`cwd`/`online` above are the preferred one, and planLaunch picks.
   */
  readonly candidates?: readonly PlacementCandidate[];
  /** With `candidates`: the workspace's machine when it is one of them, preferred over defaultMachine. */
  readonly home?: string;
};

/** One runner declaring the placed repo: its machine, the checkout it declared, and whether it is connected. */
type PlacementCandidate = { readonly machine: string; readonly cwd: string; readonly online: boolean };

/** What one runner reported about its repos (hub `workspaces` column) and whether it is connected now. */
export type RunnerPlacement = {
  readonly machine: string;
  readonly online: boolean;
  readonly declared: readonly WorkspaceEntry[];
  readonly detected: readonly WorkspaceEntry[];
  /** The runner's lane worktree root, when it reported one. */
  readonly worktreeRoot?: string;
  /** Whether the runner's host can drive a browser with BrowserSkill, when it reported it. */
  readonly browser?: boolean;
};

/** The placement reports of the hub's runner rows; `online` says whether a row's runner is connected. */
export const runnerPlacements = (rows: readonly RunnerRow[], online: (row: RunnerRow) => boolean): RunnerPlacement[] =>
  rows.flatMap((row) => (row.workspaces ? [{
    machine: row.label, online: online(row), declared: row.workspaces.declared, detected: row.workspaces.detected,
    ...(row.workspaces.worktreeRoot !== undefined ? { worktreeRoot: row.workspaces.worktreeRoot } : {}),
    ...(row.workspaces.browser !== undefined ? { browser: row.workspaces.browser } : {}),
  }] : []));

/** The checkout `report`'s runner declares or detects of `repo` (owner/repo, or a bare repo name). */
export const checkoutOf = (report: RunnerPlacement, repo: string): string | undefined => {
  const wanted = repo.toLowerCase();
  return [...report.declared, ...report.detected].find((e) => {
    const found = e.repo.toLowerCase();
    return wanted.includes("/") ? found === wanted : found.split("/").pop() === wanted;
  })?.path;
};

/** Some runner declares workspaces. */
const declaring = (reports: readonly RunnerPlacement[]): boolean => reports.some((r) => r.declared.length > 0);

/**
 * The declared owners of a workspace task: the runners whose declared path is the longest prefix of `cwd`, else the
 * runners declaring the first Done repo any runner declares; one candidate per machine (its first entry).
 */
const declaredOwners = (cwd: string | undefined, repos: readonly string[], reports: readonly RunnerPlacement[]): { repo: string; candidates: PlacementCandidate[] } | undefined => {
  const all = reports.flatMap((report) => report.declared.map((entry) => ({ report, entry })));
  const owners = (found: typeof all) => ({
    repo: found[0]!.entry.repo,
    candidates: found.filter((f, i) => found.findIndex((g) => g.report.machine === f.report.machine) === i)
      .map(({ report, entry }) => ({ machine: report.machine, cwd: entry.path, online: report.online })),
  });
  if (filled(cwd)) {
    const byPath = all.filter(({ entry }) => cwd === entry.path || cwd.startsWith(entry.path.endsWith("/") ? entry.path : `${entry.path}/`));
    const longest = Math.max(-1, ...byPath.map(({ entry }) => entry.path.length));
    const found = byPath.filter(({ entry }) => entry.path.length === longest);
    if (found.length) return owners(found);
  }
  for (const repo of repos) {
    const found = all.filter(({ entry }) => entry.repo.toLowerCase() === repo.toLowerCase());
    if (found.length) return owners(found);
  }
  return undefined;
};

/** Candidate order: placement.fallback order first, then the remaining machines by label. */
const candidateOrder = (candidates: readonly PlacementCandidate[], placement: PlacementConfig): PlacementCandidate[] => {
  const rank = (machine: string): number => { const i = placement.fallback.indexOf(machine); return i < 0 ? Infinity : i; };
  return [...candidates].sort((a, b) => rank(a.machine) - rank(b.machine) || a.machine.localeCompare(b.machine));
};

/** `home` (the workspace's machine) when it is one of `candidates`, else placement.defaultMachine when it is, else the first. */
const preferred = <T extends { readonly machine: string }>(candidates: readonly T[], placement: PlacementConfig, home?: string): T | undefined =>
  (home === undefined ? undefined : candidates.find((c) => c.machine === home))
  ?? candidates.find((c) => c.machine === placement.defaultMachine) ?? candidates[0];

/** Which rule picked `machine` among several declaring runners: the workspace's machine, else the runner rule. */
const candidateSource = (machine: string, home: string | undefined): Placement["source"] => (machine === home ? "workspace-machine" : "runner");

/**
 * The workspace machine of a launch whose Done line names no repo: the machine the workspace names while its runner is
 * connected, whether or not it has the workspace's repository. A lane that needs a worktree (`needsRepo`) keeps it as
 * its place while it is away too, so that it moves only to a machine with the repository. `repo` is set only when the
 * repository text names an owner/repo that runner declares or detects (as lane-toodo's laneWorkspace matches it).
 */
const workspaceMachine = (home: WorkspaceHome | undefined, needsRepo: boolean, reports: readonly RunnerPlacement[]): { machine: string; repo?: string } | undefined => {
  const report = home && reports.find((r) => r.machine === home.machine && r.online);
  if (!home) return undefined;
  if (!report) return needsRepo ? { machine: home.machine } : undefined;
  const repository = home.repository?.toLowerCase();
  const entry = repository ? [...report.declared, ...report.detected].find((e) => repository.includes(e.repo.toLowerCase())) : undefined;
  return { machine: home.machine, ...(entry ? { repo: entry.repo } : {}) };
};

/** The workspace's machine when its runner reported a checkout of one of `repos`: the first repo in Done order. */
const detectedAtHome = (repos: readonly string[], home: WorkspaceHome | undefined, reports: readonly RunnerPlacement[]): { machine: string; repo: string; cwd: string; online: boolean } | undefined => {
  const report = home && reports.find((r) => r.machine === home.machine);
  if (!report) return undefined;
  const entries = [...report.declared, ...report.detected];
  for (const repo of repos) {
    const entry = entries.find((e) => e.repo.toLowerCase() === repo.toLowerCase());
    if (entry) return { machine: report.machine, repo: entry.repo, cwd: entry.path, online: report.online };
  }
  return undefined;
};

const filled = (s: string | undefined): s is string => typeof s === "string" && s.trim() !== "";

/** The repo the launch's worktree is made of; none for a launch that brings its directory or needs no repo. */
const worktreeRepo = (input: PlacementInput): string | undefined =>
  filled(input.cwd) ? undefined : input.repo ?? doneRepos(input.done)[0];

/**
 * --machine wins. Once any runner declares workspaces, a workspace task goes to the runner that declares it (held while
 * that runner is offline) and an undeclared one to `defaultMachine`, unless the task's workspace machine detects one of
 * its Done repos: then it goes there, in that checkout (`workspace-machine`); with a `cwd` only while it is connected.
 * When several runners declare it, all are `candidates` and the preferred online one (the task's workspace machine
 * first, then defaultMachine, else candidate order) is placed; planLaunch picks. Before that, a workspace task stays on
 * this host. A launch whose Done line names no repo goes to its workspace machine (workspaceMachine), else (like
 * anything else) to `defaultMachine`.
 */
export const resolvePlacement = (input: PlacementInput, placement: PlacementConfig, reports: readonly RunnerPlacement[] = []): Placement => {
  if (filled(input.machine)) return { machine: input.machine.trim(), source: "flag", movable: false };
  const repos = doneRepos(input.done);
  const workspaceTask = filled(input.cwd) || repos.length > 0;
  if (workspaceTask && declaring(reports)) {
    const owners = declaredOwners(input.cwd, repos, reports);
    if (owners) {
      const candidates = candidateOrder(owners.candidates, placement);
      if (candidates.length === 1) {
        const only = candidates[0]!;
        return { machine: only.machine, source: "runner", rule: owners.repo, movable: false, cwd: only.cwd, online: only.online };
      }
      const home = candidates.find((c) => c.machine === input.home?.machine)?.machine;
      const lead = (preferred(candidates.filter((c) => c.online), placement, home) ?? preferred(candidates, placement, home))!;
      return {
        machine: lead.machine, source: lead.online ? candidateSource(lead.machine, home) : "runner", rule: owners.repo, movable: false,
        cwd: lead.cwd, online: lead.online, candidates, ...(home !== undefined ? { home } : {}),
      };
    }
    const detected = detectedAtHome(repos, input.home, reports);
    const movable = !filled(input.cwd);
    if (detected && (detected.online || movable)) return { machine: detected.machine, source: "workspace-machine", rule: detected.repo, movable, cwd: detected.cwd, online: detected.online };
  } else if (workspaceTask) {
    return { machine: LOCAL_MACHINE, source: "workspace", movable: false };
  } else {
    const home = workspaceMachine(input.home, worktreeRepo(input) !== undefined, reports);
    if (home) return { machine: home.machine, source: "workspace-machine", ...(home.repo !== undefined ? { rule: home.repo } : {}), movable: true };
  }
  return { machine: placement.defaultMachine, source: "default", movable: true };
};

/** `freeSlots`: lanes the pane limit still allows; absent when the limit is off or the pane count is unknown. */
export type MachineCheck = {
  readonly machine: string; readonly verdict: LaunchVerdict; readonly summary: string; readonly freeSlots?: number;
  /** Admission inputs from the same observation; absent for an unobservable or offline machine. */
  readonly paneCap?: number; readonly paneCount?: number; readonly paneIds?: readonly string[];
  /** The names of its panes: a lane's pane has its key, also before the lane's record names the pane. */
  readonly paneNames?: readonly string[];
  /** placement.maxLanes for this machine, for this host its cores when unset; absent: no lane cap. */
  readonly laneCap?: number;
  /**
   * The machine's lanes that only wait for their owner's next message, the longest waiting first. Their panes count as
   * free in `verdict` and `freeSlots` (not in `paneCount`): a launch that needs one closes it first.
   */
  readonly waiting?: readonly string[];
  /** Whether its free memory is below the floor of a launch, which closing a waiting lane raises. */
  readonly memoryShort?: boolean;
};

const freeSlots = (panes: number, t: GuardThresholds): { freeSlots?: number } =>
  t.panesMax > 0 && panes >= 0 ? { freeSlots: Math.max(0, t.panesMax - panes) } : {};

/**
 * A remote machine's launch verdict: canLaunch's memory/disk/pane rules; -1 metrics never hold, CPU load never holds.
 * A machine with an unsupported remote shell (UNSUPPORTED_SHELL) has no metrics, so only its pane count holds.
 */
export const machineVerdict = (result: SampleResult, panes: number, t: GuardThresholds, label: string): LaunchVerdict => {
  if (!result.ok && !result.detail.startsWith(UNSUPPORTED_SHELL)) return { ok: false, reasons: [`machine ${label} unreachable: ${result.detail}`] };
  const s = result.ok ? result.sample : { load1: 0, memFreePct: -1, diskFreeGb: -1, swapFreeGb: -1, swapTotalGb: -1 };
  const reasons = [...canLaunch({
    load1: s.load1,
    memFreePct: s.memFreePct === -1 ? Infinity : s.memFreePct,
    diskFreeGb: s.diskFreeGb === -1 ? Infinity : s.diskFreeGb,
    swapFreeGb: s.swapFreeGb,
    swapTotalGb: s.swapTotalGb,
    panes,
  }, t).reasons];
  if (panes < 0) reasons.push("pane count unreadable");
  return { ok: reasons.length === 0, reasons };
};

/** `memory free N%, disk free N GB, panes N`; an unreadable (-1) metric shows as `?`. */
export const summaryOf = (memFreePct: number, diskFreeGb: number, panes: number): string =>
  `memory free ${memFreePct === -1 ? "?" : `${memFreePct}%`}, disk free ${diskFreeGb === -1 ? "?" : `${diskFreeGb.toFixed(0)} GB`}, panes ${panes < 0 ? "?" : panes}`;

/** Why a machine cannot be observed: no connected runner names the install command, anything else is the runner's error. */
const unobservable = (machine: string, error: unknown): string => {
  if (error instanceof LaneOpsError && error.code === "RUNNER_UNAVAILABLE") {
    return machine === LOCAL_MACHINE
      ? `no runner (the supervisor runs the local runner: ${process.platform === "win32" ? "toodo start" : "systemctl --user start dori-supervisor.service"})`
      : `no runner (dori runner install --machine ${machine})`;
  }
  const detail = error instanceof Error ? error.message : String(error);
  return machine === LOCAL_MACHINE ? `host unobservable: ${detail}` : `machine ${machine} unreachable: ${detail}`;
};

/**
 * Whether `machine` ("local" or a label) has room for one more lane, with a short metrics summary ("" on failure). The
 * machine's runner observes it (`q.machine.observe`: its guard sample and pane list); a machine without a connected runner
 * cannot host a lane, so it holds. A remote machine is judged at the thresholds its runner-config.json sets (the
 * observation's `guard`), config.guard for every key it does not set; the local machine always at config.guard, and it
 * also holds while its 1-minute load exceeds its cores x LOAD_PER_CORE_MAX. `laneCap` is placement.maxLanes[machine];
 * this host without an entry is capped at its cores, because the load hold lags a burst of launches.
 */
export const checkMachine = async (ops: LaneOps, config: DoriConfig, machine: string): Promise<MachineCheck> => {
  let seen;
  try {
    seen = await ops.observeMachine(machine === LOCAL_MACHINE ? undefined : machine);
  } catch (error) {
    return { machine, verdict: { ok: false, reasons: [unobservable(machine, error)] }, summary: "" };
  }
  const s = seen.sample;
  const paneIds = seen.panes.map((p) => p.pane_id);
  const paneNames = seen.panes.flatMap((p) => p.label ?? []);
  const waiting = waitingLanes(config.stateDir, machine, new Set(paneIds));
  const cap = config.placement.maxLanes?.[machine] ?? (machine === LOCAL_MACHINE ? availableParallelism() : undefined);
  const laneCap = cap === undefined ? {} : { laneCap: cap };
  if (machine === LOCAL_MACHINE) {
    const cores = availableParallelism(), limit = cores * LOAD_PER_CORE_MAX;
    const held = s.panes - waiting.length;
    const reasons = [...canLaunch({ ...s, panes: held }, config.guard).reasons, ...(s.load1 > limit ? [`load ${s.load1.toFixed(1)} > ${limit} (${cores} cores x ${LOAD_PER_CORE_MAX})`] : [])];
    return {
      machine, verdict: { ok: reasons.length === 0, reasons }, summary: summaryOf(s.memFreePct, s.diskFreeGb, s.panes), ...freeSlots(held, config.guard),
      paneCap: config.guard.panesMax, paneCount: s.panes, paneIds, paneNames, ...laneCap, waiting, memoryShort: s.memFreePct < config.guard.memFreeMinPct,
    };
  }
  const panes = s.panes >= 0 ? seen.panes.length : -1;
  const result: SampleResult = {
    ok: true,
    sample: { os: seen.os, load1: s.load1, memFreePct: s.memFreePct, swapFreeGb: s.swapFreeGb, swapTotalGb: s.swapTotalGb, diskFreeGb: s.diskFreeGb },
  };
  const guard: GuardThresholds = { ...config.guard, ...seen.guard };
  const held = panes < 0 ? panes : panes - waiting.length;
  return {
    machine, verdict: machineVerdict(result, held, guard, machine), summary: summaryOf(s.memFreePct, s.diskFreeGb, panes), ...freeSlots(held, guard),
    paneCap: guard.panesMax, paneCount: panes, paneIds, paneNames, ...laneCap, waiting, memoryShort: s.memFreePct !== -1 && s.memFreePct < guard.memFreeMinPct,
  };
};

/** Local keeps the legacy `CAN_LAUNCH` / `HOLD <reasons>`; a remote line names its machine. */
export const verdictLine = (machine: string, v: LaunchVerdict): string => {
  const tag = machine === LOCAL_MACHINE ? "" : ` machine=${machine}`;
  return v.ok ? `CAN_LAUNCH${tag}` : `HOLD${tag} ${v.reasons.join(" | ")}`;
};

export const placementLine = (p: Placement): string =>
  `PLACEMENT machine=${p.machine} source=${p.source}${p.rule === undefined ? "" : ` rule=${p.rule}`}${p.cwd === undefined ? "" : ` cwd=${p.cwd}`}`;

/**
 * `dori placement`: one line per declared repo and declaring runner (`WORKSPACE repo=R machine=M path=P
 * runner=online|offline`, by repo then machine; several runners of one repo are launch candidates), one per repo only detected (`DETECTED ...`, information: it follows
 * defaultMachine), one per runner that reported a lane worktree root (`WORKTREES machine=M root=P`), one per runner that
 * reported whether it can drive a browser (`BROWSER machine=M browser=yes|no`), then `DEFAULT machine=D fallback=a,b|-`.
 */
export const placementTable = (reports: readonly RunnerPlacement[], placement: PlacementConfig): string[] => {
  const lines: string[] = [];
  const declared = new Map<string, { repo: string; at: { machine: string; path: string; online: boolean }[] }>();
  for (const r of reports) for (const e of r.declared) {
    const k = e.repo.toLowerCase();
    const row = declared.get(k) ?? { repo: e.repo, at: [] };
    row.at.push({ machine: r.machine, path: e.path, online: r.online });
    declared.set(k, row);
  }
  for (const { repo, at } of [...declared.values()].sort((a, b) => a.repo.localeCompare(b.repo))) {
    const pairs = at.filter((a, i) => at.findIndex((b) => b.machine === a.machine) === i).sort((a, b) => a.machine.localeCompare(b.machine));
    for (const a of pairs) lines.push(`WORKSPACE repo=${repo} machine=${a.machine} path=${a.path} runner=${a.online ? "online" : "offline"}`);
  }
  const detected = reports.flatMap((r) => r.detected.filter((e) => !declared.has(e.repo.toLowerCase())).map((e) => ({ ...e, machine: r.machine })))
    .sort((a, b) => a.repo.localeCompare(b.repo) || a.machine.localeCompare(b.machine));
  for (const d of detected) lines.push(`DETECTED repo=${d.repo} machine=${d.machine} path=${d.path} (no runner declares it)`);
  for (const r of reports.filter((r) => r.worktreeRoot !== undefined).sort((a, b) => a.machine.localeCompare(b.machine))) lines.push(`WORKTREES machine=${r.machine} root=${r.worktreeRoot}`);
  for (const r of reports.filter((r) => r.browser !== undefined).sort((a, b) => a.machine.localeCompare(b.machine))) lines.push(`BROWSER machine=${r.machine} browser=${r.browser ? "yes" : "no"}`);
  lines.push(`DEFAULT machine=${placement.defaultMachine} fallback=${placement.fallback.length ? placement.fallback.join(",") : "-"}`);
  return lines;
};

export type LaunchPlan = {
  readonly placement: Placement;
  /** The machine the launch goes to (a fallback with room, else the placed one) and its verdict. */
  readonly check: MachineCheck;
  /** PLACEMENT, then PLACEMENT_FALLBACK when the launch moved, or PLACEMENT_CANDIDATES (and the held candidates' HOLD lines). */
  readonly lines: readonly string[];
};

/** `PLACEMENT_CANDIDATES repo=R machines=a,b chosen=M|none` for a placement with several declaring runners. */
export const candidatesLine = (p: Placement, chosen: string): string =>
  `PLACEMENT_CANDIDATES repo=${p.rule} machines=${(p.candidates ?? []).map((c) => c.machine).join(",")} chosen=${chosen}`;

const offlineHold = (machine: string, repo: string | undefined): MachineCheck =>
  ({ machine, verdict: { ok: false, reasons: [`runner ${machine} that owns ${repo} is offline; the launch waits for it`] }, summary: "" });

/**
 * Several runners declare the repo: every online candidate is checked; the launch goes to defaultMachine when it has room,
 * else to the first candidate with room, in that runner's declared checkout. None with room holds on the preferred one
 * (`p.machine`), with a HOLD line for every other candidate.
 */
const planCandidates = async (p: Placement, candidates: readonly PlacementCandidate[], placement: PlacementConfig, check: (machine: string) => Promise<MachineCheck>): Promise<LaunchPlan> => {
  const checks = await Promise.all(candidates.filter((c) => c.online).map(async (c) => ({ c, check: await check(c.machine) })));
  const pick = preferred(checks.filter((x) => x.check.verdict.ok).map((x) => ({ ...x, machine: x.c.machine })), placement, p.home);
  if (pick) {
    const placed: Placement = { ...p, machine: pick.c.machine, source: candidateSource(pick.c.machine, p.home), cwd: pick.c.cwd, online: true };
    return { placement: placed, check: pick.check, lines: [placementLine(placed), candidatesLine(placed, pick.c.machine)] };
  }
  const held = candidates.filter((c) => c.machine !== p.machine)
    .map((c) => { const x = checks.find((y) => y.c.machine === c.machine); return verdictLine(c.machine, (x?.check ?? offlineHold(c.machine, p.rule)).verdict); });
  const lead = checks.find((x) => x.c.machine === p.machine)!.check;
  return { placement: p, check: lead, lines: [placementLine(p), candidatesLine(p, "none"), ...held] };
};

/**
 * The machines a movable placement moves to when its machine holds, in order: the `fallback` machines, after
 * defaultMachine for a workspace-machine placement (it stands in for a default one), never the placed machine itself. A
 * launch that needs a worktree goes only to a connected machine that can make one (a checkout of its repo and a
 * worktree root), and after those to every other such machine by label.
 */
const fallbackMachines = (p: Placement, input: PlacementInput, placement: PlacementConfig, reports: readonly RunnerPlacement[]): string[] => {
  const named = [...(p.source === "workspace-machine" ? [placement.defaultMachine] : []), ...placement.fallback];
  const repo = worktreeRepo(input);
  const able = repo === undefined ? [] : reports
    .filter((r) => r.online && checkoutOf(r, repo) !== undefined && (r.machine === LOCAL_MACHINE || filled(r.worktreeRoot)))
    .map((r) => r.machine).sort((a, b) => a.localeCompare(b));
  const machines = repo === undefined ? named : [...named.filter((m) => able.includes(m)), ...able];
  return [...new Set(machines)].filter((m) => m !== p.machine);
};

/**
 * The machines the launch may go to, in the order planLaunch tries them: none while its owning runner is offline, the
 * online candidates (the workspace's machine, then defaultMachine, first) when several runners declare the repo, the
 * placed machine then its fallback machines for a movable placement, else the placed machine alone.
 */
export const placementTargets = (input: PlacementInput, placement: PlacementConfig, reports: readonly RunnerPlacement[]): string[] => {
  const p = resolvePlacement(input, placement, reports);
  if (p.online === false && !p.movable) return [];
  if (p.candidates) {
    const online = p.candidates.filter((c) => c.online);
    const first = [p.home, placement.defaultMachine].filter((m): m is string => m !== undefined && online.some((c) => c.machine === m));
    return [...new Set([...first, ...online.map((c) => c.machine)])];
  }
  return p.movable ? [p.machine, ...fallbackMachines(p, input, placement, reports)] : [p.machine];
};

/**
 * Places a launch and checks it there; a movable placement on HOLD takes the first of its fallbackMachines with room. A
 * launch placed on a declaring runner that is offline holds for it unchecked: it never moves to another machine. A repo
 * several runners declare goes to one of those candidates (planCandidates); all of them offline holds like one.
 */
export const planLaunch = async (input: PlacementInput, placement: PlacementConfig, check: (machine: string) => Promise<MachineCheck>, reports: readonly RunnerPlacement[] = []): Promise<LaunchPlan> => {
  const p = resolvePlacement(input, placement, reports);
  const lines = [placementLine(p)];
  if (p.online === false && !p.movable) return { placement: p, check: offlineHold(p.machine, p.rule), lines: p.candidates ? [...lines, candidatesLine(p, "none")] : lines };
  if (p.candidates) return planCandidates(p, p.candidates, placement, check);
  const first = p.online === false ? offlineHold(p.machine, p.rule) : await check(p.machine);
  if (first.verdict.ok || !p.movable) return { placement: p, check: first, lines };
  for (const machine of fallbackMachines(p, input, placement, reports)) {
    const next = await check(machine);
    if (next.verdict.ok) return { placement: p, check: next, lines: [...lines, `PLACEMENT_FALLBACK ${p.machine} -> ${machine} (${first.verdict.reasons.join(" | ")})`] };
  }
  return { placement: p, check: first, lines };
};
