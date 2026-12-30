import { existsSync, type FSWatcher, realpathSync, watch } from "node:fs";
import { homedir, hostname } from "node:os";
import { join } from "node:path";
import { laneCliMain } from "./lane-cli.ts";
import { type LaneSighting, pruneCommandRecords, resolveInterrupted } from "./durability.ts";
import { listOutput, readOutput } from "./lane-files.ts";
import { laneActivityPass, laneSendRpc, REVIEW_PROFILE, RunnerLanes, type LaneRecord } from "./lanes.ts";
import { sendMessageId } from "./omo-send.ts";
import { browserWindowCheck } from "./browser-window.ts";
import { connectLaneSocket, LANE_SOCKET_DIR, laneSocketPath, type LaneSocketLanes, serveLaneSocket } from "./lane-socket.ts";
import { laneRepoOf, maskStoreSecrets, ruleMatches, secretGranter } from "./secret-grant.ts";
import { hostCommandRouter, remoteSecretGranter, remoteSecretRunner, remoteToodoReader } from "./remote-secrets.ts";
import { ToodoClient } from "../toodo-client.ts";
import { laneToodoReader, registryTaskOf } from "../toodo-lane-read.ts";
import { Registry } from "../registry.ts";
import { builtInTunables } from "../tunables.ts";
import { secretCommandRunner } from "./secret-run.ts";
import { SECRET_AUDIT_FILE, secretAuditFile } from "./secret-audit.ts";
import { SecretStore } from "../secret-store.ts";
import { addKnownSecrets, replaceKnownSecrets } from "../redact.ts";
import { laneGitEffect, repoMemories, repoMemorySources } from "./lane-git.ts";
import { ensureOmoLaneProfile, omoUserConfig } from "./omo-profile.ts";
import { runnerPolicy } from "./local-policy.ts";
import { policyReloader } from "./policy-reload.ts";
import { watchConfigFiles } from "../config-watch.ts";
import { workspaceReport, type WorkspaceReport } from "./workspaces.ts";
import { queryDispatcher } from "./queries.ts";
import { OmoWatch } from "./omo-watch.ts";
import { checkLaneFilesBody } from "../lane-file-contract.ts";
import { ensureRunnerSubdir, RUNNER_PATHS } from "./fs-safety.ts";
import { connectUnix as connectLane, listenUnix } from "./unix-transport.ts";
import { diskGuardPath, readWinSample, runnerSampleArgv, sampleHost, winSampleSource } from "../host-guard.ts";
import { sampleProcs } from "../lane-memory.ts";
import type { Pane } from "../panes.ts";
import { listPanes } from "../panes.ts";
import { parseArgs } from "node:util";
import { configPath, loadConfig } from "../config.ts";
import { realClock, run, type Runner, setDefaultRunTimeout } from "../run.ts";
import { runnerVersion } from "./version.ts";
import { enrollOverStdio, enrollRunner, RunnerAuth } from "./auth.ts";
import { GUARD_SAMPLE_MS, RunnerGuard } from "./guard.ts";
import { jobRunEffect, waitCheckEffect } from "./jobs.ts";
import { RunnerToolJobs } from "./tool-jobs.ts";
import { RunnerOmoConfig } from "./omo-config.ts";
import type { CommandResults, SupervisorCommandBodies } from "./protocol.ts";
import { stageBundlePart } from "./self-upgrade.ts";
import { sessionRuntime } from "../runtime/index.ts";
import { spawnHcEvents, watchHcEvents } from "../runtime/hc-events.ts";
import { selectPlatform } from "./platform.ts";
import { processCommands } from "./cleanup-artifacts.ts";
import { CLEANUP_STATUS_FILE, cleanupPaths, cleanupSettings, inUsePaths, runCleanup, startCleanup } from "./cleanup.ts";
import { processList, readLastRuns } from "./cleanup-dev-caches.ts";
import { readMemoryUpkeeps } from "./cleanup-memory.ts";
import { HEARTBEAT_MS, RunnerClient } from "./client.ts";
import { defaultRunnerDir, ENROLL_DIR_UNSAFE_EXIT, holdServeLock, runStartupCheck, SERVE_LOCK } from "./fs-safety.ts";
import { probe, startHealth } from "./health.ts";
import { observeHost } from "./observe.ts";
import { Outbox, OUTBOX_MAINTENANCE_MS, outboxMaintenance } from "./outbox.ts";
import { effectiveBrowser, effectiveWorktreeRoot, POLICY_FILE } from "./policy.ts";
import { commandDispatcher, type DispatchDeps, LOCAL_RUNNER, loadIdentity, parseEnrollInput, realEvery, serveRunner, trackedConnector } from "./serve.ts";
import { RunnerState } from "./state.ts";
import { connectUnix, controlSocketPath } from "./unix-transport.ts";
import { mergeListeners } from "./transport.ts";
import { acceptOne, listenWs } from "./ws-transport.ts";
import { linkRelayRunner, readRelayLink, startRelayRunner } from "./relay-transport.ts";
import { loadRelayKey } from "../../../../../../host/src/relay/uplink.ts";
import { DEFAULT_REMOTE_SERVICE } from "../../../../../../src/lib/remote-access.ts";

/**
 * The commands a runner host runs. `dori runner ...` hands them to this module,
 * and `bin.ts` runs it on its own, so the bundle installed on worker machines holds only the runner and not the rest of
 * the CLI. Returns the process exit code.
 */

const RUNNER_HOST_USAGE = "usage: runner serve [--label LABEL] [--enroll | --enroll-only] [--listen HOST:PORT] [--relay WSS_ORIGIN] | runner relay-link [--label LABEL] [--service URL] [--relay WSS_ORIGIN] [--link-code-stdin] | runner probe [--json] | runner normalize-config";

export const laneSecretIdentity = (record: LaneRecord | undefined): ReturnType<NonNullable<LaneSocketLanes["secretLane"]>> =>
  record && { tokenHash: record.tokenHash, execAllowed: !record.adopted && record.profile !== REVIEW_PROFILE && record.mode !== "review" };

/** How long a runner that replaced its bundle keeps running, so the upgrade's result reaches the supervisor first. */
const SELF_UPGRADE_EXIT_DELAY_MS = 1_000;

class Exit extends Error {
  constructor(readonly code: number, message: string) { super(message); }
}
const fail = (message: string, code = 1): never => { throw new Exit(code, message); };
const failWith = (error: unknown): never => fail(error instanceof Error ? error.message : String(error));

const probeMain = async (json: boolean): Promise<number> => {
  const result = probe({ runnerDir: defaultRunnerDir(), now: realClock.now });
  console.log(json ? JSON.stringify(result) : `RUNNER_PROBE ${result.verdict} process=${result.process} age=${result.healthAgeMs ?? "-"}ms gen=${result.gen ?? "-"}`);
  return result.verdict === "healthy" ? 0 : 1;
};

/**
 * The effect of every durable command a runner carries out (design 2.3, section 4): the lane verbs on its own lanes,
 * `lane.git` in the given root, and `guard.kill` limited to the named lanes. Each resolves to `{detail, result}`.
 */
export const runnerEffects = (deps: {
  readonly lanes: RunnerLanes; readonly guard: Pick<RunnerGuard, "killLanes">; readonly run: Runner;
  readonly worktreeRoot?: () => string | undefined;
  /** Where wait.result and job.result go; a caller that never receives those commands may omit it. */
  readonly publish?: ConstructorParameters<typeof RunnerLanes>[0]["publish"];
  /** Ties job.run to a restart of this runner; without it an interrupted job is settled at the next boot unwatched. */
  readonly jobs?: Pick<Parameters<typeof jobRunEffect>[0], "started" | "stopping">;
  /** Runs tool.job, tool.answer and tool.cancel; a caller that never receives those commands may omit it. */
  readonly toolJobs?: RunnerToolJobs;
  /** Runs omo.config.set; a caller that never receives it may omit it. */
  readonly omoConfig?: Pick<RunnerOmoConfig, "set">;
  /** Takes one runner.upgrade part (a worker's runner only); without it the command is refused. */
  readonly upgrade?: (part: Omit<SupervisorCommandBodies["runner.upgrade"], "cmdId">) => { detail: string; result: CommandResults["runner.upgrade"] };
}): DispatchDeps["effects"] => {
  const effectPublish: NonNullable<typeof deps.publish> = deps.publish ?? (() => { throw new Error("runner publish is not wired"); });
  const toolJobs = (): RunnerToolJobs => {
    if (!deps.toolJobs) throw new Error("runner tool jobs are not wired");
    return deps.toolJobs;
  };
  return {
  "guard.kill": async (command) => {
    const killed = await deps.guard.killLanes(command.body.keys);
    return { detail: `killed ${killed.length}`, result: { killed: killed.map((k) => ({ pid: k.pid, comm: k.comm, rssKb: k.rssKb, ...(k.lane ? { lane: k.lane } : {}) })) } };
  },
  "lane.start": async (command) => deps.lanes.start(command.body),
  "lane.adopt": async (command) => deps.lanes.adopt(command.body),
  "lane.stop": async (command) => deps.lanes.close(command.body.key),
  "lane.close": async (command) => deps.lanes.close(command.body.key, command.body.keepOutput),
  "lane.send": async (command) => deps.lanes.send(command.body.key, command.body.text, command.body.verify, {
    ...(command.body.mode ? { mode: command.body.mode } : {}), ...(command.body.refuseWhileAsking !== undefined ? { refuseWhileAsking: command.body.refuseWhileAsking } : {}),
    ...(command.body.answer ? {
      answer: {
        questions: command.body.answer.questions,
        answers: Object.fromEntries(command.body.answer.answers.map(({ id, selected }) => [id, { selected }])),
        ...(command.body.answer.cancelled ? { cancelled: true as const } : {}),
      },
    } : {}),
    messageId: sendMessageId(command.body.cmdId), ...(command.body.owner ? { owner: true as const } : {}),
    ...(command.body.command ? { command: true as const } : {}),
  }),
  "lane.answer": async (command) => deps.lanes.answer(command.body.key, {
    ...(command.body.question !== undefined ? { question: command.body.question } : {}),
    ...(command.body.option !== undefined ? { option: command.body.option } : {}), ...(command.body.text !== undefined ? { text: command.body.text } : {}),
    ...(command.body.owner ? { owner: true as const } : {}),
  }),
  "lane.pause": async (command) => deps.lanes.pause(command.body.key, command.body.step, command.body.owner),
  "lane.resume": async (command) => deps.lanes.resume(command.body.key, command.body.cmdId, command.body.owner),
  "lane.notify": async (command) => deps.lanes.notify(command.body),
  "lane.attach": async (command) => deps.lanes.attach(command.body),
  "lane.git": async (command) => laneGitEffect(
    { run: deps.run, dir: join(defaultRunnerDir(), RUNNER_PATHS.git) }, command.body, deps.worktreeRoot?.(),
  ),
  "lane.recover": async (command) => {
    if (command.body.files) checkLaneFilesBody(command.body.key, command.body);
    return deps.lanes.recover(command.body.key, command.body.session, command.body.briefText, command.body.files, command.body.conversation);
  },
  "lane.observe": async (command) => deps.lanes.observe(command.body.key),
  "wait.check": waitCheckEffect({ run: deps.run, publish: effectPublish }),
  "job.run": jobRunEffect({ run: deps.run, publish: effectPublish, ...deps.jobs }),
  "tool.job": async (command) => toolJobs().start(command.body),
  "tool.answer": async (command) => toolJobs().answer(command.body.job, command.body.value),
  "tool.cancel": async (command) => toolJobs().cancel(command.body.job),
  "omo.config.set": async (command) => {
    if (!deps.omoConfig) throw new Error("runner omo config is not wired");
    return deps.omoConfig.set(command.body);
  },
  "runner.upgrade": async (command) => {
    if (!deps.upgrade) throw new Error("the local runner runs the supervisor's own source; dori update restarts it instead");
    return deps.upgrade(command.body);
  },
  };
};

const serveMain = async (values: { label?: string; enroll?: boolean; "enroll-only"?: boolean; listen?: string; relay?: string }): Promise<number> => {
  const runnerDir = defaultRunnerDir();
  // RUNNER_DIR_UNSAFE on stderr and exit 1 before anything is opened; an installer's enrollment pass gets its own code,
  // so it does not report a refused enrollment.
  const enrollOnly = values["enroll-only"] === true;
  let exitCode: number | undefined;
  const io = { stderr: (text: string) => { process.stderr.write(text); }, exit: (code: number) => { exitCode = code; } };
  if (!runStartupCheck(runnerDir, io, {}, enrollOnly ? ENROLL_DIR_UNSAFE_EXIT : 1)) return exitCode ?? 1;
  const cfg = await loadConfig();
  setDefaultRunTimeout(cfg.runTimeoutMs);
  const identity = loadIdentity(runnerDir, values.label ?? LOCAL_RUNNER, hostname());
  const auth = new RunnerAuth(runnerDir);
  if (enrollOnly) {
    const text = await Bun.stdin.text();
    const input = parseEnrollInput(text);
    if (!input) return fail("RUNNER_ENROLL_INPUT_INVALID stdin must carry code=<code> and fingerprint=sha256:<hex> lines");
    const reply = /^reply=(\S+)$/m.exec(text)?.[1];
    // `replace=1` (a pasted re-enrollment's script) replaces a supervisor key pinned already; without it a different
    // pinned key refuses the enrollment with RUNNER_PIN_CONFLICT.
    const request = enrollOverStdio({
      auth, ...input, expectedFingerprint: input.fingerprint, label: identity.label, hostId: identity.hostId,
      replace: /^replace=1$/m.test(text),
    }, reply);
    if (request) {
      // The relay host id this runner uplinks under once it is linked: a pasted enrollment records it as the fallback.
      const { hostId } = await loadRelayKey(ensureRunnerSubdir(runnerDir, RUNNER_PATHS.relay));
      console.log(`RUNNER_RELAY_HOST ${hostId}`);
      console.log(`RUNNER_ENROLL_REQUEST ${request}`);
      return 9;
    }
    console.log(`RUNNER_ENROLLED runner=${identity.label} supervisor=${input.fingerprint}`);
    return 0;
  }
  // A worker the supervisor cannot dial on a private address is reached through the relay (relay-transport.ts): with
  // --relay, or with --listen once the machine is linked (`runner relay-link`), when it serves both and the supervisor
  // takes whichever answers, the private address first.
  const log0 = (line: string): void => { console.log(line); };
  // A relay the link alone turned on is the fallback: when it cannot start, the runner still serves its private address.
  const relayed = values.relay !== undefined
    ? await startRelayRunner(runnerDir, values.relay, log0).catch(failWith)
    : values.listen !== undefined && readRelayLink(runnerDir) !== undefined
      ? await startRelayRunner(runnerDir, undefined, log0).catch((error: unknown) => {
        log0(`RUNNER_RELAY_FAILED ${error instanceof Error ? error.message : String(error)}; serving ${values.listen} only`);
        return undefined;
      })
      : undefined;
  let listening: ReturnType<typeof listenWs> | undefined;
  if (values.listen !== undefined) {
    try {
      listening = listenWs(values.listen);
    } catch (error) {
      // An address this machine no longer has (it moved to another network): the relay still reaches it.
      if (relayed === undefined) failWith(error);
      console.log(`RUNNER_LISTEN_FAILED ${values.listen} ${error instanceof Error ? error.message : String(error)}; serving through the relay only`);
    }
  }
  const listeners = [...(listening ? [listening] : []), ...(relayed ? [relayed.listener] : [])];
  const accepting = listeners.length ? acceptOne(mergeListeners(listeners)) : undefined;
  const connector = accepting?.connect ?? connectUnix(controlSocketPath(runnerDir));
  const endpoint = [...(listening ? [values.listen] : []), ...(relayed ? [`relay:${relayed.hostId}`] : [])].join(",") || controlSocketPath(runnerDir);
  try {
    if (values.enroll) {
      // The one-time code and the supervisor fingerprint arrive on stdin (`dori runner enroll` output), never in argv.
      const input = parseEnrollInput(await Bun.stdin.text());
      if (!input) fail("RUNNER_ENROLL_INPUT_INVALID stdin must carry code=<code> and fingerprint=sha256:<hex> lines");
      const enrolled = await enrollRunner({
        auth, connect: connector, code: input?.code as string, label: identity.label, hostId: identity.hostId,
        expectedFingerprint: input?.fingerprint as string,
        // The operator piped a fresh `dori runner enroll` code in: an explicit re-enroll replaces the pinned key.
        replace: true,
      });
      if (!enrolled.ok) fail(`${enrolled.code} ${enrolled.detail}`);
      console.log(`RUNNER_ENROLLED runner=${identity.label} supervisor=${enrolled.ok ? enrolled.supervisorFingerprint : ""}`);
    }
    if (!auth.enrolled) fail(`RUNNER_NOT_ENROLLED runner=${identity.label}: start once with --enroll (the local runner is enrolled by the supervisor)`);
    const remote = values.listen !== undefined || relayed !== undefined;
    // The runner's own copy: a config reload rewrites it in place, so every part below that holds it sees the change.
    const policy = structuredClone(runnerPolicy(runnerDir, remote, cfg, (line) => { console.log(line); }));
    // Before the gen bump: a second serve on this directory exits here and leaves the running one's gen alone.
    const releaseServeLock = holdServeLock(runnerDir);
    if (!releaseServeLock) fail(`RUNNER_ALREADY_SERVING another runner serve holds ${join(runnerDir, SERVE_LOCK)}; stop it (e.g. a leftover dori-runner.service next to dori supervise) before starting this one`);
    const state = new RunnerState(runnerDir, { now: realClock.now });
    const gen = state.boot();
    const outbox = new Outbox(runnerDir, { now: realClock.now, log: (line) => { console.log(line); } });
    // Every runner owns the lanes it starts and observes its host's lanes from hc and /proc.
    type InventoryLane = { key: string; pane: string; tab: string; session?: string };
    // The lanes only observed (not owned), as of the last observe pass; the owned part is read fresh in each hello.
    let observedOnly: InventoryLane[] = [];
    const currentInventory = (): InventoryLane[] => {
      const owned = runnerLanes?.inventory() ?? [];
      return [...owned, ...observedOnly.filter((l) => !owned.some((o) => o.key === l.key))];
    };
    // The lanes this runner started are attributed from its own records, whatever runs in their panes now.
    const ownedPanes = async (panes: readonly Pane[], instance: string | undefined): Promise<Map<string, string>> => {
      const owned = new Map<string, string>();
      for (const record of Object.values(runnerLanes.records())) {
        const pane = await runnerLanes.currentPane(record, panes, instance);
        if (pane) owned.set(pane.pane_id, record.key);
      }
      return owned;
    };
    const observedLanes = async () => {
      const [panes, instance] = await Promise.all([listPanes(run), sessionRuntime(run).instance()]);
      const owned = await ownedPanes(panes, instance);
      return { lanes: await observeHost({ run, panes, owned: async () => owned, ...(winSample ? { procs: hostProcs } : {}) }), panes, instance };
    };
    const observe = async () => {
      const { lanes, panes, instance } = await observedLanes();
      const observed = lanes.map(({ status: _status, ...lane }) => lane);
      // The lanes this runner started come first; the rest are lanes it only observes on its host.
      observedOnly = observed;
      // An owned lane waiting on an on-screen question goes out as one lane.asking per question.
      await runnerLanes.askTick(panes, instance).catch((e: unknown) => { log(`RUNNER_LANE_ASK_FAILED ${e instanceof Error ? e.message : String(e)}`); });
      return lanes;
    };
    const version = await runnerVersion(run, import.meta.dir);
    const log = (line: string): void => { console.log(line); };
    try {
      const profile = ensureOmoLaneProfile(homedir());
      if (profile) log(profile);
    } catch (e) { log(`OMO_LANE_PROFILE_FAILED ${omoUserConfig(homedir())}: ${e instanceof Error ? e.message : String(e)}`); }
    const platform = selectPlatform(process.platform, { log });
    const dataPath = remote ? homedir() : diskGuardPath(cfg);
    // On Windows one sampler run per guard tick feeds the host sample and the process table; lanes are seeded on the
    // shell pids their records carry.
    const winSample = platform.os === "win32" ? winSampleSource(() => readWinSample(run, runnerSampleArgv(runnerDir, dataPath)), realClock.now) : undefined;
    const laneShells = (): Map<number, string> =>
      new Map(Object.values(runnerLanes.records()).flatMap((r) => (r.shellPid ? [[r.shellPid, r.key] as const] : [])));
    const hostProcs = winSample ? () => sampleProcs(run, undefined, false, { sample: winSample.procs, seeds: laneShells }) : () => sampleProcs(run);
    const tracked = trackedConnector(connector);
    let client: RunnerClient | undefined;
    const publish: ConstructorParameters<typeof RunnerLanes>[0]["publish"] = (type, body) => {
      if (!client) throw new Error("runner client is not initialized");
      client.publish(type, body);
    };
    // Every runner owns its host's lanes: the local runner on the lead host as well as a worker's. A host whose
    // runner-config sets `browser` to false runs no BrowserSkill window check.
    const browserCheck = effectiveBrowser(policy) ? browserWindowCheck(platform.os, { run, clock: realClock, log }) : undefined;
    // The activity pass samples lanes' questions on this watch, and `lane.send` answers them on it.
    const omoWatch = new OmoWatch();
    const runnerLanes = new RunnerLanes({
      runnerDir, run, clock: realClock, policy, publish, remote, sendRpc: laneSendRpc(process.env), log,
      respond: (session, call, answer) => omoWatch.respond(session, call, answer),
      steer: (session, text, key) => omoWatch.steer(session, text, key),
      laneSandboxRoot: cleanupPaths(process.platform, process.env, homedir()).laneSandbox,
      ...(winSample ? { procs: hostProcs } : {}), ...(browserCheck ? { browserCheck } : {}),
    });
    // Every runner guards its host, the local one included: the supervisor reads its samples and kills from the board
    // and does not kill by itself. Thresholds and heavyKill come from runner-config.json, else the config defaults.
    // A sample's pane count is hc's (-1 when the list cannot be read).
    const paneCount = async (): Promise<number> => { try { return (await listPanes(run)).length; } catch { return -1; } };
    const guard = new RunnerGuard({
      sample: winSample ? () => sampleHost(run, dataPath, paneCount, undefined, "win32", winSample.host) : () => sampleHost(run, dataPath, paneCount),
      thresholds: { ...cfg.guard, ...policy.guard }, heavyKill: policy.heavyKill ?? cfg.heavyKill,
      procs: hostProcs, self: process.pid, now: realClock.now, os: process.platform,
      kill: { clock: realClock, alive: platform.pidAlive, signal: platform.signal },
      publish: (type, body) => { client?.publish(type, body); },
    });
    const toolJobs = new RunnerToolJobs({ env: process.env, home: homedir() });
    const omoConfig = new RunnerOmoConfig({ env: process.env, home: homedir(), now: realClock.now });
    const dispatch = commandDispatcher({
      state, policy, realpath: realpathSync, runnerDir, log,
      rpcSend: (key) => runnerLanes.sendReady(key) !== "unsafe",
      publish: (body) => { client?.publish("cmd.result", body); },
      effects: runnerEffects({
        lanes: runnerLanes, guard, run, publish, toolJobs, omoConfig, worktreeRoot: () => effectiveWorktreeRoot(policy),
        jobs: { started: (cmdId, job) => { state.recordJob(cmdId, job); }, stopping: () => controller.signal.aborted },
        // A worker's service starts bin/dori.js again once this process exits, so the new bundle runs after the last part.
        ...(remote ? {
          upgrade: (part: Omit<SupervisorCommandBodies["runner.upgrade"], "cmdId">) => {
            const result = stageBundlePart(join(runnerDir, RUNNER_PATHS.bin), part);
            if (!result.installed) return { detail: `staged ${result.received} of ${part.total} bytes`, result };
            log(`RUNNER_SELF_UPGRADED runner=${identity.label} bundle=${part.sha256.slice(0, 12)}; restarting on it`);
            // The result is recorded and queued before this returns; the pause lets it reach the supervisor first.
            setTimeout(() => { controller.abort(); }, SELF_UPGRADE_EXIT_DELAY_MS);
            return { detail: `bundle ${part.sha256.slice(0, 12)} installed; restarting`, result };
          },
        } : {}),
      }),
    });
    // Read-only q.* control frames: answered on this host, never queued or recorded.
    const onQuery = queryDispatcher({
      omoWatch,
      files: (key) => runnerLanes.reportFiles(key),
      outputs: { list: (key) => listOutput(runnerDir, key), read: (key, path) => readOutput(runnerDir, key, path) },
      run, clock: realClock, policy, log, dataPath, os: process.platform, toolJobs, omoConfig,
      lane: (key) => {
        const r = runnerLanes.records()[key];
        return r ? {
          pane: r.pane, cwd: r.cwd, startedAt: r.startedAt, ...(r.webManual ? { webManual: r.webManual } : {}), ...(r.gen !== undefined ? { gen: r.gen } : {}),
        } : undefined;
      },
      currentPane: async (key, panes) => { const r = runnerLanes.records()[key]; return r ? runnerLanes.currentPane(r, panes) : undefined; },
      // The supervisor names a lane's pane as this runner's inventory reported it (the record's `pane`).
      toolQuestion: (pane) => { const key = runnerLanes.keyForPane(pane); return key !== undefined && runnerLanes.toolAsking(key); },
      reply: (body) => { client?.control("q.result", body); },
    });
    // A hello reuses the last report until a rescan drops it, so a reconnect storm does not rescan the roots.
    let report: WorkspaceReport | undefined;
    const workspaces = (): WorkspaceReport => (report ??= workspaceReport(policy, { realpath: realpathSync, log }));
    // New workspaces reach the supervisor only in a hello: rescan and reconnect when the report changed.
    const rescan = (): void => {
      const sent = report;
      report = undefined;
      if (!Bun.deepEquals(sent, workspaces())) client?.rehello();
    };
    // reposRoot is watched (non-recursive) for repos added, removed or renamed; events settle for 2 s before a rescan.
    let reposWatch: { root: string; watcher: FSWatcher } | undefined;
    let reposDebounce: ReturnType<typeof setTimeout> | undefined;
    const unwatchRepos = (): void => { reposWatch?.watcher.close(); reposWatch = undefined; };
    const watchRepos = (): void => {
      const root = policy.reposRoot;
      if (reposWatch && (reposWatch.root !== root || !existsSync(reposWatch.root))) unwatchRepos();
      if (reposWatch || root === undefined || !existsSync(root)) return;
      try {
        const watcher = watch(root, () => { clearTimeout(reposDebounce); reposDebounce = setTimeout(rescan, 2000); });
        watcher.on("error", (e: unknown) => {
          log(`RUNNER_REPOS_WATCH_FAILED ${e instanceof Error ? e.message : String(e)}`);
          if (reposWatch?.watcher === watcher) unwatchRepos();
        });
        reposWatch = { root, watcher };
      } catch (e) {
        log(`RUNNER_REPOS_WATCH_FAILED ${e instanceof Error ? e.message : String(e)}`);
      }
    };
    watchRepos();
    client = new RunnerClient(
      { label: identity.label, hostId: identity.hostId, ...(version ? { version } : {}) },
      { connect: tracked.connect, outbox, state, clock: realClock, inventory: currentInventory, workspaces, auth, log, onCommand: dispatch, onInvalidCommand: dispatch, onQuery },
    );
    // Reconcile launch lines before observation or hello. Safe retries use the client outbox in the background.
    await runnerLanes.reconcileLaunches(state.pendingIntents());
    // The host is observed as the inventory observes it, with this runner's own lane records: on Windows a lane's
    // process carries no DORI_LANE_KEY, so only its record attributes its pane.
    const observeLane = async (key: string): Promise<LaneSighting> => {
      try {
        const lane = (await observedLanes()).lanes.find((l) => l.key === key);
        return lane ? { seen: "present", pane: lane.pane, tab: lane.tab } : { seen: "absent" };
      } catch { return { seen: "unknown" }; }
    };
    const waiting = new Set<() => boolean>();
    for (const line of await resolveInterrupted({
      state, observeLane, now: realClock.now, retry: dispatch.retry,
      sendReady: (key, questions) => runnerLanes.sendReady(key, questions), waiting,
      recorded: (key) => runnerLanes.records()[key],
      started: (key) => runnerLanes.publishStarted(key),
      publish: (body) => publish("cmd.result", body),
    })) log(line);
    const pruneCommands = (): void => {
      const pruned = pruneCommandRecords(state, realClock.now());
      if (pruned > 0) log(`RUNNER_CMD_PRUNED ${pruned} command records past retention`);
    };
    pruneCommands();
    const stopPrune = realEvery(24 * 60 * 60_000, pruneCommands);
    const outboxTick = outboxMaintenance(outbox, realClock.now, log);
    outboxTick();
    const stopOutboxTick = realEvery(OUTBOX_MAINTENANCE_MS, outboxTick);
    // The fallback for missed watch events, and the retry for a watch that failed or a reposRoot that did not exist.
    const stopRescan = realEvery(5 * 60_000, () => { watchRepos(); rescan(); });
    const controller = new AbortController();
    controller.signal.addEventListener("abort", () => { accepting?.close(); }, { once: true });
    process.on("SIGINT", () => controller.abort());
    process.on("SIGTERM", () => controller.abort());
    console.log(`RUNNER_SERVE label=${identity.label} gen=${gen} mode=owner endpoint=${endpoint}`);
    const stopAwake = platform.holdAwake({ pid: process.pid, log });
    const stopHealth = startHealth({ runnerDir, pid: process.pid, gen, now: realClock.now, monotonic: () => Math.round(performance.now()), every: realEvery, log });
    let guarding = false;
    const guardTick = (): void => {
      if (guarding) return;
      guarding = true;
      void guard.tick().catch((e: unknown) => { log(`RUNNER_GUARD_FAILED ${e instanceof Error ? e.message : String(e)}`); }).finally(() => { guarding = false; });
    };
    guardTick();
    const stopGuard = realEvery(GUARD_SAMPLE_MS, guardTick);
    // The daily cleanup sweep of this host's caches and temp (cleanup.ts); `logs/cleanup.json` holds the last report.
    const cleanupStatus = join(ensureRunnerSubdir(runnerDir, RUNNER_PATHS.logs), CLEANUP_STATUS_FILE);
    const stopCleanup = startCleanup({
      statusFile: cleanupStatus,
      now: realClock.now, every: realEvery, log,
      delay: (ms, fn) => { const timer = setTimeout(fn, ms); return () => { clearTimeout(timer); }; },
      sweep: () => {
        const owned = Object.values(runnerLanes.records()).map((r) => ({ key: r.key, cwd: r.cwd }));
        const repos = [...workspaces().workspaces, ...workspaces().detected];
        return runCleanup({
          paths: cleanupPaths(process.platform, process.env, homedir()), now: realClock.now(), run, log,
          repos: workspaces().workspaces.map((w) => w.path),
          openLanes: [...owned, ...observedOnly.map((l) => ({ key: l.key }))],
          keepAgents: [cfg.leadCwd, ...repoMemorySources(repos)],
          memories: repoMemories(repos, cfg.leadCwd), leadRepo: cfg.memoryCheck.repo.trim(), memoryNotes: readMemoryUpkeeps(cleanupStatus),
          inUse: () => inUsePaths(process.platform, run, process.getuid?.()),
          procs: () => processCommands(process.platform, run),
          uid: process.getuid?.(),
          settings: cleanupSettings(process.env),
          // The supervisor's registry knows which lanes closed (lanes.closed, proto 9); an older supervisor refuses, and the target is skipped.
          closedLanes: async () => {
            if (!client) throw new Error("runner client is not initialized");
            return client.closedLanes();
          },
          processes: () => processList(run, process.pid),
          lastRuns: readLastRuns(cleanupStatus),
        });
      },
    });
    ensureRunnerSubdir(runnerDir, RUNNER_PATHS.sock);
    // A lane.start without cwd is checked against `lanes/` (an allowed root) before its own directory exists.
    ensureRunnerSubdir(runnerDir, RUNNER_PATHS.lanes);
    ensureRunnerSubdir(join(runnerDir, RUNNER_PATHS.sock), LANE_SOCKET_DIR);
    const laneListeners = [listenUnix(laneSocketPath(runnerDir))];
    // Every lane secret use, allowed or refused, on both runner modes: `logs/secret-audit.jsonl`, never a value.
    const audit = secretAuditFile(join(ensureRunnerSubdir(runnerDir, RUNNER_PATHS.logs), SECRET_AUDIT_FILE), { now: realClock.now, log });
    // The local runner hands out store secrets itself; a remote one asks the supervisor over the authenticated link.
    let laneSocketLanes: LaneSocketLanes = runnerLanes;
    if (remote) {
      const linked = client;
      const laneRepo = laneRepoOf(run, (key) => runnerLanes.cwdOf(key));
      const hostCommands = () => policy.hostCommands ?? {};
      // runner-config hostCommands carry no secrets, so this store is never read.
      const onHost = secretCommandRunner({
        store: { read: (name) => Promise.reject(new Error(`hostCommands carry no secrets (${name})`)) },
        commands: async () => hostCommands(),
        source: "runner-config hostCommands",
        laneRepo, log,
      });
      laneSocketLanes = {
        tokenFor: (key, token) => runnerLanes.tokenFor(key, token),
        notice: (key) => runnerLanes.notice(key),
        reportFiles: (key) => runnerLanes.reportFiles(key),
        secretLane: (key) => laneSecretIdentity(runnerLanes.records()[key]),
        secrets: remoteSecretGranter({
          client: linked, laneRepo, log, onGranted: addKnownSecrets,
        }),
        // Proxy execution: a hostCommands op runs on this worker host, any other on the supervisor host (secret.run over the link).
        secretRun: hostCommandRouter({
          hostCommands,
          onHost: (key, op) => onHost(key, op),
          onSupervisor: remoteSecretRunner({ client: linked, laneRepo, log }),
          allowedOnHost: async (key) => {
            const allowed: string[] = [];
            for (const [name, rule] of Object.entries(hostCommands())) if (await ruleMatches(rule, key, () => laneRepo(key).catch(() => undefined))) allowed.push(name);
            return allowed;
          },
        }),
        // A lane's Toodo read goes to the supervisor (toodo.read over the link), which holds the token and decides the scope.
        toodoRead: remoteToodoReader({ client: linked }),
        audit,
      };
    } else {
      const secretStore = new SecretStore({ log });
      const runOp = secretCommandRunner({
        store: secretStore,
        commands: async () => (await loadConfig()).secretCommands,
        laneRepo: laneRepoOf(run, (key) => runnerLanes.cwdOf(key)),
        log, onGranted: addKnownSecrets,
      });
      laneSocketLanes = {
        tokenFor: (key, token) => runnerLanes.tokenFor(key, token),
        notice: (key) => runnerLanes.notice(key),
        reportFiles: (key) => runnerLanes.reportFiles(key),
        secretLane: (key) => laneSecretIdentity(runnerLanes.records()[key]),
        secretRun: (key, op) => runOp(key, op),
        secrets: secretGranter({ store: secretStore, onGranted: addKnownSecrets }),
        // The local runner is on the supervisor host: it reads Toodo itself with the supervisor's token.
        // A lane's task comes from the supervisor's lane registry on this same host.
        toodoRead: laneToodoReader({
          client: () => new ToodoClient(builtInTunables().toodoEvents),
          taskOf: async (key) => registryTaskOf(new Registry((await loadConfig()).stateDir))(key),
          log,
        }),
        audit,
      };
      // Store values are masked in this runner's output from the start, not only once a lane asked for them.
      void maskStoreSecrets(secretStore, replaceKnownSecrets, log);
    }
    const stopLaneServes = laneListeners.map((listener) => serveLaneSocket(listener, laneSocketLanes, publish, log));
    const stopLaneSocket = (): void => {
      for (const stop of stopLaneServes) stop();
      for (const listener of laneListeners) listener.close();
    };
    // runner-config.json (and, on the local runner, the config.json its policy and guard defaults come from) apply
    // without a restart: a valid edit rewrites the live policy, an invalid one keeps the last good policy.
    const reloadPolicy = policyReloader({
      policy,
      load: async () => {
        const next = remote ? cfg : await loadConfig();
        const reloaded = runnerPolicy(runnerDir, remote, next, log);
        guard.reconfigure({ ...next.guard, ...reloaded.guard }, reloaded.heavyKill ?? next.heavyKill);
        return { policy: reloaded, restart: !remote && diskGuardPath(next) !== dataPath ? ["stateDir"] : [] };
      },
      applied: () => { watchRepos(); rescan(); },
      publish: (body) => { client?.publish("runner.config", body); },
      log,
    });
    const stopConfigWatch = watchConfigFiles(remote ? [join(runnerDir, POLICY_FILE)] : [join(runnerDir, POLICY_FILE), configPath()], reloadPolicy, { log });
    const activity = laneActivityPass({
      watch: omoWatch, client, lanes: runnerLanes, publish, now: realClock.now, signal: controller.signal,
    });
    const stopActivity = realEvery(2_000, () => {
      void activity().finally(() => {
        if (!controller.signal.aborted) for (const resume of waiting) if (resume()) waiting.delete(resume);
      }).catch((e: unknown) => { log(`RUNNER_ACTIVITY_FAILED ${e instanceof Error ? e.message : String(e)}`); });
    });
    try {
      await serveRunner({
        client, latest: tracked.latest, clock: realClock, every: realEvery, heartbeatMs: HEARTBEAT_MS,
        observe, log,
        // hc's own event stream triggers each read; the observe timer only backs it up.
        watch: (onChange) => watchHcEvents({ spawn: spawnHcEvents, now: realClock.now, sleep: realClock.sleep, every: realEvery, log }, onChange),
      }, controller.signal);
    } finally {
      stopActivity();
      controller.abort();
      omoWatch.close();
      stopConfigWatch();
      stopRescan();
      clearTimeout(reposDebounce);
      unwatchRepos();
      stopLaneSocket();
      stopGuard();
      stopCleanup();
      stopPrune();
      stopOutboxTick();
      stopHealth();
      stopAwake();
      outbox.close();
      state.close();
      releaseServeLock?.();
    }
    return 0;
  } finally {
    accepting?.close();
    relayed?.close();
  }
};

/** Runs a host command from `args` (the words after `runner`). */
export const runnerHostMain = async (args: readonly string[]): Promise<number> => {
  // Inside a lane this bundle is the lane-mode `dori`: report, claim-done and heavy for the lane's own key, nothing else.
  if (process.env.DORI_LANE_KEY) {
    return laneCliMain(args, {
      env: process.env, connect: connectLaneSocket(defaultRunnerDir(), (path) => connectLane(path)), stdoutIsTTY: process.stdout.isTTY === true,
      out: (line) => { console.log(line); }, err: (line) => { console.error(line); },
    });
  }
  try {
    const parsed = parseArgs({
      args: [...args], allowPositionals: true,
      options: {
        label: { type: "string" }, enroll: { type: "boolean" }, "enroll-only": { type: "boolean" }, listen: { type: "string" },
        relay: { type: "string" }, service: { type: "string" }, json: { type: "boolean" }, "link-code-stdin": { type: "boolean" },
      },
    });
    const [sub, ...extra] = parsed.positionals;
    if (extra.length) fail(RUNNER_HOST_USAGE, 2);
    if (sub === "probe") return probeMain(parsed.values.json === true);
    if (sub === "normalize-config") {
      // For `dori runner install`: runner-config.json paths still under a ~/.dori that only links to the root (normalize-config.ts).
      const { normalizeRunnerConfig } = await import("./normalize-config.ts");
      const line = normalizeRunnerConfig(homedir());
      if (line) console.log(line);
      return 0;
    }
    if (sub === "export-outbox") {
      // For `dori runner evacuate` over ssh: every event this runner has not had acked, as the frames it would send.
      const runnerDir = defaultRunnerDir();
      const identity = loadIdentity(runnerDir, parsed.values.label ?? LOCAL_RUNNER, hostname());
      // stdout carries the frames, so a missing body file is reported on stderr.
      const outbox = new Outbox(runnerDir, { now: realClock.now, log: (line) => { console.error(line); } });
      try {
        const frames = outbox.unacked(0).map((row) => ({ v: 1, runner: identity.label, gen: 0, epoch: 0, seq: row.seq, type: row.type, body: row.body }));
        console.log(JSON.stringify(frames));
      } finally {
        outbox.close();
      }
      return 0;
    }
    if (sub === "relay-link") {
      // Links this runner machine to the owner's toodo.dev account, so `serve --relay` can uplink (relay-transport.ts).
      const label = parsed.values.label ?? LOCAL_RUNNER;
      // A pasted enrollment's install passes the link code on stdin (`link=<code>`), never in an argv.
      const linkCode = parsed.values["link-code-stdin"] ? /^link=([0-9a-f]{64})$/m.exec(await Bun.stdin.text())?.[1] : undefined;
      if (parsed.values["link-code-stdin"] && linkCode === undefined) fail("RUNNER_RELAY_LINK_INPUT_INVALID stdin must carry link=<64 hex>");
      const { relay } = parsed.values;
      await linkRelayRunner(defaultRunnerDir(), parsed.values.service ?? DEFAULT_REMOTE_SERVICE, `${label} (Dori runner on ${hostname()})`, {
        log: (line) => { console.log(line); },
      }, { ...(relay === undefined ? {} : { relay }), ...(linkCode === undefined ? {} : { linkCode }) }).catch(failWith);
      return 0;
    }
    if (sub === "serve") return await serveMain(parsed.values);
    return fail(RUNNER_HOST_USAGE, 2);
  } catch (error) {
    if (error instanceof Exit) { console.error(error.message); return error.code; }
    if (error instanceof TypeError && /option|argument/i.test(error.message)) { console.error(`${error.message}\n${RUNNER_HOST_USAGE}`); return 2; }
    throw error;
  }
};
