// Settings > Agent in the supervisor Worker (src/lib/machines.ts): the host relays each request of the
// Toodo web app here, so every command runs on this thread and none on the core's. It lists the server host and the
// runners the hub knows with hc's and omo's versions, reads and edits a runner's runner-config.json (the local one, or
// a worker's over ssh; the runner's own file watch applies a saved change without a restart), reads and sets omo's
// per-category models in a machine's ~/.omo/omo.jsonc (omo-config.ts: on the host itself, through a connected runner
// that does it on its host with `q.omo.config` and `omo.config.set`, else over ssh), and runs the jobs that
// install or update hc and omo (tool-jobs.ts) and sign in the providers omo lists (provider-login.ts), publishing
// each job's state as it changes: on the host itself, and on a runner's machine through that runner (`tool.job`, whose
// state and log it reads with `q.tool.job`, and `tool.answer` for what a sign-in asks the owner). It adds
// another computer as a runner: over ssh, after the checks of runner/precheck.ts, as a job running `dori runner install`;
// or by a pasted command, whose enrollment code, installer download and enrollment exchange runner/paste-enroll.ts answers.
// It removes an added machine the way `dori runner remove` cleans up after its ssh uninstall: revokes the key, closes
// the link and forgets the endpoint, the saved machine and the hub row, leaving the computer itself untouched.

import { join } from "node:path";

import {
  type EnrollStatus, HOST_MACHINE, MACHINE_JOB_LOG_LIMIT, type MachineAccount, type MachineGit, type MachineJob, type MachineJobsUnavailable, type MachineProvider, type MachineReply,
  type MachineRequest, type MachineRow, type MachineTool, type OmoModelsView, type ProviderAuthType, type RunnerConfigView,
} from "../../../../../src/lib/machines.ts";
import type { DoriConfigEntry, DoriModelList } from "../../../../../src/lib/dori-config.ts";
import { ConfigKeyError, formatValue, type Json, parseValue, RUNNER_CONFIG_KEYS } from "./config-keys.ts";
import { type LaneOps, LaneOpsError } from "./lane-ops.ts";
import { redactSecrets } from "./redact.ts";
import type { Lane } from "./registry.ts";
import { checkMachineName, readMachineNames, writeMachineName } from "./machine-names.ts";
import { localOmoConfigIO, type OmoConfigIO, type OmoConfigView, readOmoView, remoteOmoConfigIO, sshCommandRunner, writeCategoryModel } from "./omo-config.ts";
import { type CommandRunner, listModels, MODEL_CACHE_MS, omoCommandRunner } from "./omo-models.ts";
import { type GuardMachine, listGuardMachines, machineKind, type MachineKind } from "./remote-guard.ts";
import { doriBun, type Runner } from "./run.ts";
import { SupervisorAuth } from "./runner/auth.ts";
import { readRunnerLinks, removeRunnerEndpoint } from "./runner/endpoints.ts";
import { forgetRunner, readRunnerRows } from "./runner/hub.ts";
import { buildBundle } from "./runner/install.ts";
import { PLACEMENT_ONLY_KEYS } from "./runner/local-policy.ts";
import { labelFromHost, parseInstallTarget, removeRunnerMachine } from "./runner/machines.ts";
import { bootstrapScript, EnrollRefused, PasteEnrollments } from "./runner/paste-enroll.ts";
import { installProblem, precheckRunner } from "./runner/precheck.ts";
import { LABEL_PATTERN } from "./runner/protocol.ts";
import {
  checkProviderJob, providerCommand, type ProviderJobKind, type ProviderJobTarget, type ProviderLoginHandle, readProviderAccounts, startProviderJob,
} from "./provider-login.ts";
import { localRunnerConfigIO, remoteRunnerConfigIO, type RunnerConfigIO, runRunnerSetup } from "./runner/runner-setup.ts";
import { defaultsPrompter } from "./setup-cli.ts";
import { queueRunnerAdmin } from "./runner/serve.ts";
import { runnerLaneCount, runnerViews } from "./status.ts";
import { envRunner, installCommand, jobLog, runStreamedJob, type ToolJobKind, withLocalBin } from "./tool-jobs.ts";
import { gitTools, toolVersions, type ToolVersions } from "./tool-versions.ts";

/**
 * The runner-config keys the web app may change: only those that declare placement. Every other key either runs a
 * command (agents, sandboxCheck, hostCommands), moves the sandbox boundary (allowedRoots, sandbox, grants, jobs) or
 * kills processes (heavyKill), so it is changed on that machine; and on the host a file holding any other key replaces
 * the policy the local runner derives from config.json (runner/local-policy.ts).
 */
const EDITABLE_RUNNER_KEYS: ReadonlySet<string> = new Set(PLACEMENT_ONLY_KEYS);

/** `dori runner install`: bundling, then up to three ssh passes of INSTALL_TIMEOUT_MS (Windows: longer) each. */
const RUNNER_INSTALL_TIMEOUT_MS = 30 * 60_000;
/** The `dori` CLI a runner install job runs, with dori's bun (run.ts doriBun). */
const CLI_ENTRY = join(import.meta.dir, "cli.ts");
/** A running job's state is published at most this often; its end is published at once. */
const PUBLISH_EVERY_MS = 250;
const KEPT_JOBS = 10;
/** How often a runner's tool job is read while it runs. */
const FOLLOW_EVERY_MS = 500;
/** A runner's tool job that cannot be read for this long (its runner gone) ends failed. */
const FOLLOW_GIVE_UP_MS = 2 * 60_000;

type MachineAdminDeps = {
  readonly stateDir: string;
  readonly guardMachines: Readonly<Record<string, string>>;
  readonly runnerDir: string;
  readonly home: string;
  /** The environment the jobs and version reads run in; ~/.local/bin, where hc and omo install, is put on its PATH. */
  readonly env: Readonly<Record<string, string | undefined>>;
  /**
   * Runs the ssh commands that read and write a worker's runner-config.json and pre-check a new one, and the host's git
   * and gh sign-in checks, whose own variables (no prompt) `#run` would drop.
   */
  readonly run: Runner;
  /** The lead's agent command, for the starter runner-config.json a pasted enrollment writes. */
  readonly agentCommand: readonly string[];
  readonly now: () => number;
  /**
   * A connected worker's runner: hc's and omo's versions, the providers omo signs in there, whether it runs tool jobs
   * and edits omo's category models (`q.machine.observe` with `tools`), its tool jobs (`tool.job`, `q.tool.job`,
   * `tool.answer`, `tool.cancel`), and omo's category models there (`q.omo.config`, `omo.config.set`).
   */
  readonly runners: Pick<LaneOps, "observeMachine" | "toolJob" | "toolJobState" | "toolAnswer" | "toolCancel" | "omoConfig" | "omoConfigSet">;
  /** The registry's open lanes, so a machine a lane runs on is not removed. */
  readonly openLanes: () => Promise<readonly Lane[]>;
  /** Receives each job's latest state while it runs and once it ends. */
  readonly publish: (job: MachineJob) => void;
};

const errorText = (e: unknown): string => (e instanceof Error ? e.message : String(e));

/** A job the Worker holds; `answer` passes a running sign-in the owner's pasted answer. */
type Running = { job: MachineJob; readonly kill: () => void | Promise<void>; answer?: (value: string) => void | Promise<void> };
type Update = (patch: Partial<MachineJob>, now?: boolean) => void;

export class MachineAdmin {
  readonly #deps: MachineAdminDeps;
  readonly #env: Record<string, string>;
  readonly #run: Runner;
  readonly #jobs = new Map<string, Running>();
  readonly #enrollments: PasteEnrollments;
  /** Each machine's model listing, kept MODEL_CACHE_MS; one with an error is dropped, so the next read retries. */
  readonly #models = new Map<string, { readonly at: number; readonly list: Promise<DoriModelList> }>();
  #lastId = 0;
  #auth: SupervisorAuth | undefined;
  #bundle: Promise<string> | undefined;

  constructor(deps: MachineAdminDeps) {
    this.#deps = deps;
    this.#env = withLocalBin(deps.env, deps.home);
    this.#run = envRunner(this.#env);
    this.#enrollments = new PasteEnrollments({
      auth: () => (this.#auth ??= new SupervisorAuth(deps.stateDir, { now: deps.now })),
      bundle: () => this.#runnerBundle(),
      agentCommand: deps.agentCommand,
      stateDir: deps.stateDir,
      now: deps.now,
    });
  }

  /** The runner bundle a pasted enrollment downloads, built once per Worker; a failed build is tried again next time. */
  #runnerBundle(): Promise<string> {
    this.#bundle ??= buildBundle(this.#run, undefined, this.#deps.stateDir)().catch((e: unknown) => {
      this.#bundle = undefined;
      throw e;
    });
    return this.#bundle;
  }

  async handle<R extends MachineRequest>(request: R): Promise<MachineReply<R["op"]>> {
    return (await this.#answer(request)) as MachineReply<R["op"]>;
  }

  async #answer(request: MachineRequest): Promise<MachineReply> {
    try {
      switch (request.op) {
        case "list": return { ok: true, machines: await this.#machines(), jobs: this.jobs() };
        case "config": return { ok: true, config: await this.#config(request.machine) };
        case "config-set": return { ok: true, config: await this.#configSet(request.machine, request.key, request.value) };
        case "omo-models": return { ok: true, omo: await this.#omoModels(request.machine) };
        case "omo-model-set": return { ok: true, omo: await this.#omoModelSet(request.machine, request.category, request.model, request.reasoning) };
        case "install": return { ok: true, job: await this.#install(request.machine, request.tool) };
        case "login":
        case "account-remove":
          return { ok: true, job: await this.#providerJob(request.op, request.machine, request.provider, request.authType, request) };
        case "login-answer": return { ok: true, job: await this.#loginAnswer(request.job, request.value) };
        case "cancel": return { ok: true, job: await this.#cancel(request.job) };
        case "precheck": return { ok: true, precheck: await precheckRunner(this.#deps, request) };
        case "add-ssh": return { ok: true, job: this.#addRunner(request.target, request.label) };
        case "enroll-code": return { ok: true, enrollment: this.#enrollments.issue(request.label, request.address, request.relay, request.relayError) };
        case "revoke": return { ok: true, revoked: await this.#revoke(request.machine) };
        case "rename": return { ok: true, name: this.#rename(request.machine, request.name) };
        case "enroll-bootstrap": return { ok: true, script: bootstrapScript(request.shell) };
        case "enroll-script": return { ok: true, script: await this.#enrollments.script(request.label, request.shell, request.token, request.address) };
        case "enroll-exchange": return { ok: true, enrolled: this.#enrollments.exchange(request.label, request.token, request.request, request.relayHost) };
        case "enroll-status": return { ok: true, status: this.#enrollStatus(request.label, request.token) };
      }
    } catch (e) {
      return e instanceof EnrollRefused ? { ok: false, error: e.message, refused: true } : { ok: false, error: errorText(e) };
    }
  }

  /**
   * Removes runner `label`: refused for the host, whose machine is always listed, and while an open lane runs there. The
   * key goes at once, so its hellos are refused; the live link closes when the supervisor's runners task takes the request.
   */
  async #revoke(label: string): Promise<string> {
    if (label === HOST_MACHINE) throw new Error("the Toodo server's own machine cannot be removed");
    const lanes = runnerLaneCount(await this.#deps.openLanes(), label);
    if (lanes > 0) throw new Error(`${lanes === 1 ? "a lane runs" : `${lanes} lanes run`} on ${label}; close ${lanes === 1 ? "it" : "them"} first`);
    const { stateDir, now } = this.#deps;
    const revoked = (this.#auth ??= new SupervisorAuth(stateDir, { now })).revoke(label);
    if (revoked) queueRunnerAdmin(stateDir, "revoke", label, now());
    removeRunnerEndpoint(stateDir, label);
    removeRunnerMachine(stateDir, label);
    writeMachineName(stateDir, label, undefined);
    if (!forgetRunner(stateDir, label) && !revoked) throw new Error(`${label} is not a runner Dori knows`);
    return label;
  }

  /**
   * Names machine `label` (the host or a runner Dori knows) `name`, or drops its name for "" or its own label. A name
   * another machine has as its label or name is refused, case-insensitively, so `--machine` names one machine.
   */
  #rename(label: string, name: string): string | null {
    const { stateDir, now } = this.#deps;
    const labels = runnerViews(readRunnerRows(stateDir), now()).map((view) => view.label);
    if (!labels.includes(label)) throw new Error(`${label} is not a machine Dori knows`);
    const checked = checkMachineName(name);
    if ("error" in checked) throw new Error(checked.error);
    const wanted = checked.name.toLowerCase();
    if (wanted === "" || wanted === label.toLowerCase()) {
      writeMachineName(stateDir, label, undefined);
      return null;
    }
    const names = readMachineNames(stateDir);
    const taken = labels.find((other) => other !== label && (other.toLowerCase() === wanted || names[other]?.toLowerCase() === wanted));
    if (taken !== undefined) throw new Error(`${taken} already has that name`);
    writeMachineName(stateDir, label, checked.name);
    return checked.name;
  }

  /** Whether `label`'s runner said hello since its pasted enrollment (PasteEnrollments.connectedSince), and on which endpoint. */
  #enrollStatus(label: string, token: string): EnrollStatus {
    const since = this.#enrollments.connectedSince(label, token);
    const row = readRunnerRows(this.#deps.stateDir).find((r) => r.label === label);
    const view = row === undefined ? undefined : runnerViews([row], this.#deps.now()).find((v) => v.label === label);
    const connected = row?.lastHelloAt !== undefined && row.lastHelloAt >= since && view?.state === "connected";
    return { connected, endpoint: connected ? readRunnerLinks(this.#deps.stateDir)[label]?.endpoint ?? null : null };
  }

  jobs(): MachineJob[] {
    return [...this.#jobs.values()].map((r) => r.job).sort((a, b) => b.startedAt - a.startedAt);
  }

  async #machines(): Promise<MachineRow[]> {
    const ssh = new Set(this.#sshTargets().map((m) => m.label));
    const views = runnerViews(readRunnerRows(this.#deps.stateDir), this.#deps.now());
    const names = readMachineNames(this.#deps.stateDir);
    return Promise.all(views.map(async (view): Promise<MachineRow> => {
      const host = view.label === HOST_MACHINE;
      let os = view.machine?.os ?? (host ? process.platform : null);
      let tools: ToolVersions | null = null;
      let toolsError: string | null = null;
      let jobsUnavailable: MachineJobsUnavailable | null = null;
      let accounts: readonly MachineAccount[] | null = null;
      let git: MachineGit | null = null;
      let omoConfig = false;
      if (host) {
        [tools, accounts, git] = await Promise.all([toolVersions(this.#run), readProviderAccounts(this.#run), gitTools(this.#deps.run)]);
      } else if (view.state !== "connected") toolsError = `the runner is ${view.state}`;
      else {
        try {
          const seen = await this.#deps.runners.observeMachine(view.label, { tools: true });
          os = seen.os;
          tools = seen.tools ?? null;
          accounts = seen.accounts ?? null;
          git = seen.git ?? null;
          omoConfig = seen.omoConfig === true;
          if (tools === null) toolsError = "the runner does not report tool versions yet; update it (dori update)";
          // A runner that predates tool jobs, or one on Windows from before they ran there, refuses them.
          const runsJobs = seen.toolJobs === true && (seen.os !== "win32" || seen.windowsToolJobs === true);
          jobsUnavailable = runsJobs ? null : "runner-outdated";
        } catch (e) {
          toolsError = errorText(e);
        }
      }
      return {
        label: view.label, name: names[view.label] ?? null, state: view.state, version: view.version ?? null, os, tools, toolsError, git, jobsUnavailable, accounts,
        config: host || ssh.has(view.label), omo: host || omoConfig || ssh.has(view.label),
      };
    }));
  }

  /** Runner `label`'s ssh target and shell; `refusal` says what is changed on that machine instead when it has none. */
  async #reach(label: string, refusal: string): Promise<{ readonly machine: GuardMachine; readonly kind: MachineKind }> {
    if (!this.#sshTargets().some((m) => m.label === label)) throw new Error(`the host has no ssh target for ${label}, so ${refusal}`);
    return this.#sshReach(label);
  }

  /** The runners the host reaches over ssh (config guardMachines and the machines `dori runner install` saved). */
  #sshTargets(): GuardMachine[] {
    return listGuardMachines(this.#deps.guardMachines, this.#deps.stateDir);
  }

  /** Runner `label`'s ssh target, which the host has, and its shell. */
  async #sshReach(label: string): Promise<{ readonly machine: GuardMachine; readonly kind: MachineKind }> {
    const machine = this.#sshTargets().find((m) => m.label === label)!;
    const kind = await machineKind(this.#deps.run, machine);
    if (!kind.ok) throw new Error(`${label} cannot be reached over ssh: ${kind.detail}`);
    return { machine, kind: kind.kind };
  }

  async #io(label: string): Promise<RunnerConfigIO> {
    if (label === HOST_MACHINE) return localRunnerConfigIO(this.#deps.runnerDir);
    const { machine, kind } = await this.#reach(label, "its runner-config.json is changed on that machine (dori runner setup)");
    return remoteRunnerConfigIO(this.#deps.run, machine, kind);
  }

  /**
   * How `label`'s ~/.omo/omo.jsonc is reached: `runner` when it is a connected runner that reads and sets omo's category
   * models itself (`q.machine.observe` `omoConfig`); else where it is read and written from here (the host's own file,
   * or over ssh when the host has a target for that runner) and how its omo lists models (a string: why it cannot from
   * here). A runner too old for it, or neither connected nor reachable over ssh, is refused.
   */
  async #omoIO(label: string): Promise<"runner" | { readonly io: OmoConfigIO; readonly omo: { readonly bin: string; readonly run: CommandRunner } | string }> {
    if (label === HOST_MACHINE) {
      return { io: localOmoConfigIO(this.#deps.home), omo: { bin: this.#deps.agentCommand[0] ?? "omo", run: omoCommandRunner(this.#run) } };
    }
    const connected = runnerViews(readRunnerRows(this.#deps.stateDir), this.#deps.now()).find((v) => v.label === label)?.state === "connected";
    let unanswered: string | undefined;
    if (connected) {
      try {
        if ((await this.#deps.runners.observeMachine(label)).omoConfig === true) return "runner";
      } catch (e) {
        unanswered = errorText(e);
      }
    }
    if (!this.#sshTargets().some((m) => m.label === label)) {
      if (!connected) throw new Error(`${label} is not connected and the host has no ssh target for it`);
      throw new Error(unanswered ?? `the runner on ${label} cannot edit omo's category models yet; update it on that machine (dori update)`);
    }
    const { machine, kind } = await this.#sshReach(label);
    return {
      io: remoteOmoConfigIO(this.#deps.run, machine, kind),
      omo: kind === "windows" ? "omo's models are not listed over ssh on a Windows machine yet" : { bin: "omo", run: sshCommandRunner(this.#deps.run, machine) },
    };
  }

  /** Runner `label`'s view as `label`'s: its path there as `label:<path>`. */
  #runnerView(label: string, view: OmoConfigView): OmoModelsView {
    return { machine: label, ...view, where: `${label}:${view.where}` };
  }

  #listModels(label: string, omo: { readonly bin: string; readonly run: CommandRunner } | string): Promise<DoriModelList> {
    if (typeof omo === "string") return Promise.resolve({ models: [], error: omo });
    const at = this.#deps.now();
    const cached = this.#models.get(label);
    if (cached && at - cached.at < MODEL_CACHE_MS) return cached.list;
    const listing = { at, list: listModels(omo.bin, omo.run) };
    this.#models.set(label, listing);
    void listing.list.then((r) => { if (r.error !== null && this.#models.get(label) === listing) this.#models.delete(label); });
    return listing.list;
  }

  async #omoModels(label: string): Promise<OmoModelsView> {
    const reach = await this.#omoIO(label);
    if (reach === "runner") return this.#runnerView(label, await this.#deps.runners.omoConfig(label));
    return { machine: label, ...(await readOmoView(reach.io, this.#listModels(label, reach.omo))) };
  }

  /** Sets `category`'s model ("" unsets its models) with `reasoning` ("" for none) in `label`'s omo.jsonc, that span alone. */
  async #omoModelSet(label: string, category: string, model: string, reasoning: string): Promise<OmoModelsView> {
    const reach = await this.#omoIO(label);
    if (reach === "runner") {
      try {
        return this.#runnerView(label, await this.#deps.runners.omoConfigSet(label, { category, model, reasoning }));
      } catch (e) {
        // The runner's refusal names its own file (`<path>: ...`), or the rule its policy refused the change by.
        if (!(e instanceof LaneOpsError) || e.code !== "LANE_OP_FAILED") throw e;
        const detail = e.detail.replace(/^omo\.config\.set (RUNNER_CMD_FAILED )?/, "");
        if (detail.startsWith("RUNNER_CMD_REJECTED jobs-denied")) {
          throw new Error(`the runner on ${label} refuses changes from here (its runner-config.json sets jobs to deny)`);
        }
        throw new Error(`${label}:${detail}`);
      }
    }
    await writeCategoryModel(reach.io, category, model, reasoning);
    return { machine: label, ...(await readOmoView(reach.io, this.#listModels(label, reach.omo))) };
  }

  async #view(label: string, io: RunnerConfigIO): Promise<RunnerConfigView> {
    const text = await io.read();
    let raw: Json = {};
    if (text !== undefined) {
      const parsed: unknown = JSON.parse(text);
      if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) throw new Error(`${io.where} is not a JSON object`);
      raw = parsed as Json;
    }
    const entries = RUNNER_CONFIG_KEYS.map((spec): DoriConfigEntry => {
      const value = formatValue(spec, raw[spec.key]);
      // A value that looks like a credential is never shown, whatever key holds it.
      const redacted = redactSecrets(value);
      const access = redacted !== value ? "masked" : EDITABLE_RUNNER_KEYS.has(spec.key) ? "edit" : "readOnly";
      return {
        key: spec.key, kind: spec.kind, describe: spec.describe, values: spec.values ?? null, required: spec.required,
        value: redacted, access, restart: false,
      };
    });
    return { machine: label, where: io.where, present: text !== undefined, entries };
  }

  async #config(label: string): Promise<RunnerConfigView> {
    return this.#view(label, await this.#io(label));
  }

  async #configSet(label: string, key: string, value: string): Promise<RunnerConfigView> {
    const spec = RUNNER_CONFIG_KEYS.find((s) => s.key === key);
    if (spec === undefined) throw new Error(`${key} is not a runner-config key`);
    if (!EDITABLE_RUNNER_KEYS.has(key)) throw new Error(`${key} is changed only on that machine (dori runner setup)`);
    let patch: Json = {};
    const unset: string[] = [];
    if (value.trim() === "") unset.push(key);
    else {
      try { patch = { [key]: parseValue(spec, value) }; } catch (e) {
        if (e instanceof ConfigKeyError) throw new Error(e.message);
        throw e;
      }
    }
    const io = await this.#io(label);
    const lines: string[] = [];
    const code = await runRunnerSetup({
      io, prompt: defaultsPrompter, interactive: false, log: (line) => { lines.push(line); }, mode: "new",
      seenPath: join(this.#deps.stateDir, "runner-setup-keys", `${label}.json`),
    }, { patch, unset });
    if (code === 1) throw new Error(lines.find((l) => l.startsWith("RUNNER_SETUP_FAILED")) ?? lines.at(-1) ?? "runner setup failed");
    return this.#view(label, io);
  }

  #runningFor(machine: string, tool: MachineTool): Running | undefined {
    return [...this.#jobs.values()].find((r) => r.job.machine === machine && r.job.tool === tool && r.job.state === "running");
  }

  /** Installs a runner on `target` over ssh: the same `dori runner install` an operator runs, as a job. */
  #addRunner(target: string, label: string): MachineJob {
    const host = parseInstallTarget(target.trim()).host;
    const name = label.trim() || labelFromHost(host);
    if (!LABEL_PATTERN.test(name) || name === HOST_MACHINE) throw new Error(`${name} is not a label for another computer`);
    const busy = [...this.#jobs.values()].find((r) => r.job.kind === "runner" && r.job.machine === name && r.job.state === "running");
    if (busy) throw new Error(`${name} is already being installed (${busy.job.id})`);
    const args = ["runner", "install", target.trim(), "--label", name, "--yes"];
    return this.#start("runner", null, name, [doriBun(), CLI_ENTRY, ...args], `dori ${args.join(" ")}`, RUNNER_INSTALL_TIMEOUT_MS);
  }

  /** Installs or updates `tool` on the host or on runner `machine`'s host. */
  async #install(machine: string, tool: MachineTool): Promise<MachineJob> {
    if (machine !== HOST_MACHINE) return this.#runnerToolJob(machine, { tool, kind: "install" });
    const installed = (await toolVersions(this.#run))[tool] !== null;
    // Checked after the version read, so two requests that arrive together cannot both start.
    const busy = this.#runningFor(machine, tool);
    if (busy) throw new Error(`a ${tool} job is already running (${busy.job.id})`);
    const { argv, command, timeoutMs } = installCommand(tool, installed);
    return this.#start("install", tool, machine, argv, command, timeoutMs);
  }

  /**
   * Signs omo provider `id` in the way `authType` names, its `account` again when named or one more account with `add`,
   * or removes that account, on the host or on runner `machine`'s host, once omo there lists it and checkProviderJob
   * lets it pass. It runs in omo, so it is refused while another omo job runs there; a runner older than this list (no
   * `accounts` in its observation, none with `signedIn` when an account is named, or no `canAdd` beside the accounts it
   * counts when one is added) is refused.
   */
  async #providerJob(
    kind: ProviderJobKind, machine: string, id: string, authType: ProviderAuthType, { account, add }: ProviderJobTarget,
  ): Promise<MachineJob> {
    const host = machine === HOST_MACHINE;
    let accounts: readonly MachineAccount[] | null | undefined;
    if (host) accounts = await readProviderAccounts(this.#run);
    else {
      accounts = (await this.#deps.runners.observeMachine(machine, { tools: true })).accounts;
      if (accounts === undefined) throw new Error(`the runner on ${machine} cannot sign omo's providers in yet; update it on that machine (dori update)`);
    }
    if (accounts === null) throw new Error(`omo on ${machine} could not list its providers`);
    const listed = accounts.find((a) => a.id === id && a.authType === authType);
    if (listed === undefined) throw new Error(`omo on ${machine} does not sign ${id} in with ${authType === "oauth" ? "OAuth" : "an API key"}`);
    if (add && !host && listed.accounts !== null && listed.canAdd === undefined) {
      throw new Error(`the runner on ${machine} cannot add an account yet; update it on that machine (dori update)`);
    }
    checkProviderJob(kind, listed, { account, add });
    const provider: MachineProvider = { id: listed.id, name: listed.name, authType: listed.authType };
    if (!host) return this.#runnerToolJob(machine, { tool: "omo", kind, provider, account, add });
    const busy = this.#runningFor(machine, "omo");
    if (busy) throw new Error(`an omo job is already running (${busy.job.id})`);
    const command = providerCommand(kind, provider, { account, add });
    const lines: string[] = [];
    const log = (): string => jobLog(command, lines.map((l) => `${l}\n`).join(""), MACHINE_JOB_LOG_LIMIT);
    let handle: ProviderLoginHandle | undefined;
    const { running, update } = this.#track(this.#newId(), kind, "omo", provider, machine, command, () => { handle?.cancel(); }, account);
    handle = startProviderJob(kind, {
      provider, account, add, env: this.#env, cwd: this.#deps.home,
      onLog: (line) => { lines.push(line); update({ log: log() }); },
      onSignIn: (signIn) => { update({ signIn }); },
      onEnd: ({ state, error }) => {
        if (error !== null && lines.at(-1) !== error) lines.push(error);
        update({ state, log: log(), signIn: null, endedAt: this.#deps.now() }, true);
      },
    });
    if (kind === "login") running.answer = (value) => { handle?.answer(value); };
    return running.job;
  }

  /** Passes the owner's answer to sign-in `id` (never kept or logged here). */
  async #loginAnswer(id: string, value: string): Promise<MachineJob> {
    const running = this.#jobs.get(id);
    if (running === undefined) throw new Error(`no job ${id}`);
    if (running.job.state !== "running" || running.answer === undefined) throw new Error(`${id} is not a sign-in that waits for an answer`);
    if (value.trim() === "") throw new Error("the answer is empty");
    await running.answer(value);
    return running.job;
  }

  /**
   * Starts the tool job on runner `machine`, which runs it on its host, then reads its state and log there every
   * FOLLOW_EVERY_MS and publishes them like a host job's, until it ends or cannot be read for FOLLOW_GIVE_UP_MS.
   */
  async #runnerToolJob(
    machine: string, body: ProviderJobTarget & { readonly tool: MachineTool; readonly kind: ToolJobKind; readonly provider?: MachineProvider },
  ): Promise<MachineJob> {
    const busy = this.#runningFor(machine, body.tool);
    if (busy) throw new Error(`a ${body.tool} job is already running on ${machine} (${busy.job.id})`);
    const id = this.#newId();
    const { provider, account, add, ...rest } = body;
    const { command } = await this.#deps.runners.toolJob(machine, {
      job: id, ...rest, ...(provider ? { provider: provider.id, auth: provider.authType } : {}), ...(account === undefined ? {} : { account }),
      ...(add ? { add } : {}),
    });
    const { running, update } = this.#track(
      id, body.kind, body.tool, body.provider ?? null, machine, command, () => this.#deps.runners.toolCancel(machine, id), account,
    );
    if (body.kind === "login") running.answer = (value) => this.#deps.runners.toolAnswer(machine, id, value);
    let failingSince: number | undefined;
    const follow = async (): Promise<void> => {
      try {
        const view = await this.#deps.runners.toolJobState(machine, id);
        failingSince = undefined;
        if (view.state === "running") {
          update({ log: view.log, signIn: view.signIn });
          setTimeout(follow, FOLLOW_EVERY_MS);
          return;
        }
        update({ state: view.state, log: view.log, signIn: null, exitCode: view.exitCode, version: view.version, endedAt: this.#deps.now() }, true);
      } catch (e) {
        failingSince ??= this.#deps.now();
        // A restarted runner no longer knows the job: it will never end there.
        if (!errorText(e).includes("no tool job") && this.#deps.now() - failingSince < FOLLOW_GIVE_UP_MS) {
          setTimeout(follow, FOLLOW_EVERY_MS);
          return;
        }
        update({ state: "failed", log: `${running.job.log}\n${errorText(e)}\n`, endedAt: this.#deps.now() }, true);
      }
    };
    setTimeout(follow, FOLLOW_EVERY_MS);
    return running.job;
  }

  async #cancel(id: string): Promise<MachineJob> {
    const running = this.#jobs.get(id);
    if (running === undefined) throw new Error(`no job ${id}`);
    if (running.job.state === "running") await running.kill();
    return running.job;
  }

  #newId(): string {
    return `job-${this.#deps.now()}-${++this.#lastId}`;
  }

  /** Runs `argv` on the host as an install or runner job, its masked output published as it arrives. */
  #start(
    kind: "install" | "runner", tool: MachineTool | null, machine: string, argv: readonly string[], command: string, timeoutMs: number,
  ): MachineJob {
    const id = this.#newId();
    let kill = (): void => {};
    const { running, update } = this.#track(id, kind, tool, null, machine, command, () => { kill(); });
    kill = runStreamedJob({
      argv, env: this.#env, cwd: this.#deps.home, timeoutMs,
      onOutput: (output) => { update({ log: jobLog(command, output, MACHINE_JOB_LOG_LIMIT) }); },
      onEnd: ({ exitCode, output, cancelled }) => {
        running.job = { ...running.job, log: jobLog(command, output, MACHINE_JOB_LOG_LIMIT) };
        void (async () => {
          const version = tool === null ? null : (await toolVersions(this.#run).catch(() => undefined))?.[tool] ?? null;
          const state = cancelled ? "cancelled" : exitCode === 0 ? "succeeded" : "failed";
          const problem = kind === "runner" && state === "failed" ? installProblem(output) : null;
          update({ state, exitCode, version, problem, endedAt: this.#deps.now() }, true);
        })();
      },
    }).kill;
    return running.job;
  }

  /** Holds a new running job and returns the function that changes it and publishes it, at most every PUBLISH_EVERY_MS. */
  #track(
    id: string, kind: MachineJob["kind"], tool: MachineTool | null, provider: MachineProvider | null, machine: string, command: string,
    kill: Running["kill"], account?: string,
  ): { readonly running: Running; readonly update: Update } {
    const running: Running = {
      job: {
        id, kind, tool, provider, account: account ?? null, machine, state: "running", command, startedAt: this.#deps.now(), endedAt: null,
        log: `$ ${command}\n`, exitCode: null, version: null, signIn: kind === "login" ? { url: null, ask: null, options: null, secret: false } : null, problem: null,
      },
      kill,
    };
    this.#jobs.set(id, running);
    this.#prune();
    let publishedAt = 0;
    let pending: ReturnType<typeof setTimeout> | undefined;
    const update = (patch: Partial<MachineJob>, now = false): void => {
      running.job = { ...running.job, ...patch };
      if (pending !== undefined) clearTimeout(pending);
      pending = undefined;
      const wait = PUBLISH_EVERY_MS - (this.#deps.now() - publishedAt);
      if (now || wait <= 0) {
        publishedAt = this.#deps.now();
        this.#deps.publish(running.job);
      } else {
        pending = setTimeout(() => { pending = undefined; publishedAt = this.#deps.now(); this.#deps.publish(running.job); }, wait);
      }
    };
    update({}, true);
    return { running, update };
  }

  /** Drops the oldest ended jobs past KEPT_JOBS; a running one is never dropped. */
  #prune(): void {
    const ended = this.jobs().filter((j) => j.state !== "running");
    while (this.#jobs.size > KEPT_JOBS && ended.length > 0) this.#jobs.delete(ended.pop()!.id);
  }
}
