// The supervisor as the host's Worker (host/src/main.ts): the same run as `dori supervise`, stopped by the host's
// `stop` message instead of a signal, with a heartbeat the host's watchdog reads.
import { homedir } from "node:os";

import {
  HEARTBEAT_INTERVAL_MS, type HostToWorker, type LaneHostToWorker, type ServerUpdateRequest, type WorkerToHost,
} from "../../../../../host/src/protocol.ts";
import { type AutoUpdate, readServerUpdateStatus } from "./auto-update.ts";
import { leadContext } from "./commands/context.ts";
import { envFilePath, loadEnvFile } from "./credentials.ts";
import { queueReviewSummary } from "./event-sources.ts";
import { GitHubSignals } from "./github-signals.ts";
import { runSupervisor } from "./commands/supervise.ts";
import { loadConfig } from "./config.ts";
import { MachineAdmin } from "./machine-admin.ts";
import { LaneOpsError } from "./lane-ops.ts";
import { answerLane } from "./lane-answer.ts";
import { closesAt, heldUntil, resultPending } from "./done-flow.ts";
import { laneLinks, sendOwnerText, withRecordedTexts } from "./lane-continue.ts";
import { isLaneDirPath, type LaneLinks } from "../../../../../src/lib/lane-conversation.ts";
import { errText } from "./line-text.ts";
import { endLane } from "./lane-end.ts";
import { moveTaskLanes } from "./task-lanes.ts";
import { discardManualLane, laneMachines, startManualLane } from "./manual-start.ts";
import { attachOwnerFile } from "./owner-file.ts";
import { Registry } from "./registry.ts";
import { handleScheduleRequest } from "./schedule-admin.ts";
import { realClock, run, setDefaultRunTimeout } from "./run.ts";
import { readHcMachines } from "./runner/hc-machines.ts";
import { hcExecutable } from "./runtime/hc.ts";
import { HcTerminalConnection } from "./runtime/hc-terminal.ts";
import { convertJsonState } from "./store-convert.ts";
import { clearOwnerTakeovers, WebTerminals } from "./web-terminal.ts";

declare const self: Worker;

const post = (message: WorkerToHost): void => { self.postMessage(message); };

const controller = new AbortController();
const configured = loadConfig();
// The GitHub event queue's pages the host reads, kept until the polling task re-reads what they name.
const githubSignals = new GitHubSignals();
// Settings > Agent, relayed by the host: every install, sign-in and ssh read runs here, never on the core's
// thread. Built once the supervisor's lane operations exist, which reach the workers' runners for their tools.
const machinesReady = Promise.withResolvers<MachineAdmin>();
const lanesReady = Promise.withResolvers<{
  readonly deps: Parameters<typeof startManualLane>[0];
  readonly terminals: WebTerminals;
}>();
const handleLaneRequest = async (message: LaneHostToWorker): Promise<void> => {
  const { deps, terminals } = await lanesReady.promise;
  const { id, type } = message;
  switch (type) {
    case "manual-start":
      try { post({ type, id, reply: await startManualLane(deps, message.request) }); }
      catch { post({ type, id, reply: { outcome: "failed", detail: "Manual lane start failed" } }); }
      return;
    case "lane-machines":
      try { post({ type, id, reply: { ok: true, workspaces: await laneMachines(deps, message.request) } }); }
      catch (e) { post({ type, id, reply: { ok: false, error: errText(e) } }); }
      return;
    case "manual-discard":
      try { post({ type, id, reply: await discardManualLane(deps, message.request) }); }
      catch { post({ type, id, reply: { outcome: "unconfirmed", detail: "Manual lane discard could not be confirmed" } }); }
      return;
    case "lane-end":
      try { post({ type, id, reply: await endLane(deps, message.request.laneKey, "owner") }); }
      catch { post({ type, id, reply: { outcome: "unconfirmed", detail: "The lane's end could not be confirmed" } }); }
      return;
    case "task-lanes":
      try { post({ type, id, reply: await moveTaskLanes(deps, message.request) }); }
      catch (e) { post({ type, id, reply: { outcome: "failed", cause: "unconfirmed", laneKey: null, detail: errText(e) } }); }
      return;
    case "lane-terminal":
      try { post({ type, id, reply: await terminals.handle(message.request) }); }
      catch { post({ type, id, reply: { ok: false, code: "unavailable", detail: "The terminal is unavailable" } }); }
      return;
    case "lane-conversation": {
      // Read through the lane's runner on each request, never kept. Closed lanes are read from their omo session on
      // their runner. With `after` the runner may hold the answer; the deadlines on the way allow for that. With
      // `before` it answers the page of older entries before that offset of the session's file at once, of the lane's
      // stretch `visit` when a read of all its sessions (`allSessions`) said so. The answer
      // also links the lane with the one it continues and the one that continues it, a refused read's too.
      const { laneKey, after, before, outputOnDemand, allSessions, visit } = message.request;
      const { stateDir } = deps.config;
      let links: { readonly links?: LaneLinks } = {};
      try {
        const lane = (await deps.registry.open()).find((l) => l.key === laneKey) ?? await deps.registry.read(laneKey);
        if (!lane) { post({ type, id, reply: { ok: false, code: "not-found", error: `No lane ${laneKey}` } }); return; }
        const linked = laneLinks(stateDir, lane);
        const pending = resultPending(stateDir, lane, deps.clock.now()) ? { resultPending: true as const } : {};
        links = linked ? { links: { ...linked, ...pending } } : {};
        const all = allSessions ? { ...(visit === undefined ? {} : { visit }) } : undefined;
        const read = await deps.ops.conversation(lane, after, before, outputOnDemand, undefined, undefined, all);
        const conversation = withRecordedTexts(stateDir, lane, read, before !== undefined);
        // Read again after the conversation, whose read may have waited until the lane claimed done or was written to.
        const now = await deps.registry.read(laneKey);
        const until = now ? (now.continues === undefined ? closesAt(deps, now) : heldUntil(deps, now)) : undefined;
        const open = until !== undefined ? { links: { ...links.links, closesAt: Math.floor(until / 1000) } } : links;
        post({ type, id, reply: { ok: true, conversation, ...open } });
      } catch (e) {
        const error = errText(e);
        // A read that timed out: the runner's own `omo thread read timed out after` (omo-read.ts), or the supervisor's
        // deadline for a runner that never answers the query (`no q.result for q.lane.conversation`, call.ts).
        const slow = /omo thread read timed out after|no q\.result for q\.lane\.conversation .* within \d+ ms/.test(error);
        const code = e instanceof LaneOpsError && e.code === "RUNNER_CONVERSATION_UNSUPPORTED" ? "unsupported" : slow ? "slow" : "unavailable";
        post({ type, id, reply: { ok: false, code, error, ...links } });
      }
      return;
    }
    case "lane-tool-output": {
      // What one tool call of the conversation put out, read by the lane's runner as its row is unfolded, never kept. A
      // closed lane's calls are answered too, as its conversation is.
      const { laneKey, entry, line, session } = message.request;
      try {
        const lane = (await deps.registry.open()).find((l) => l.key === laneKey) ?? await deps.registry.read(laneKey);
        if (!lane) { post({ type, id, reply: { ok: false, code: "not-found", error: `No lane ${laneKey}` } }); return; }
        post({ type, id, reply: { ok: true, ...await deps.ops.toolOutput(lane, entry, line, session) } });
      } catch (e) {
        const error = errText(e);
        const code = e instanceof LaneOpsError && e.code === "RUNNER_TOOL_OUTPUT_UNSUPPORTED" ? "unsupported"
          : error.includes("RUNNER_LANE_TOOL_OUTPUT_NOT_FOUND") ? "not-found" : "unavailable";
        post({ type, id, reply: { ok: false, code, error } });
      }
      return;
    }
    case "lane-dir": {
      // One folder of the lane's working folder for the composer's `@` mention, listed by the lane's runner on each
      // request, never kept. Only an open lane has a composer. The runner's refusals say which reply code they are.
      const { laneKey, path } = message.request;
      if (!isLaneDirPath(path)) { post({ type, id, reply: { ok: false, code: "invalid", error: `No folder path ${JSON.stringify(path)}` } }); return; }
      try {
        const lane = (await deps.registry.open()).find((l) => l.key === laneKey);
        if (!lane) { post({ type, id, reply: { ok: false, code: "not-found", error: `No open lane ${laneKey}` } }); return; }
        post({ type, id, reply: { ok: true, dir: await deps.ops.dir(lane, path) } });
      } catch (e) {
        const error = errText(e);
        const code = e instanceof LaneOpsError && e.code === "RUNNER_DIR_UNSUPPORTED" ? "unsupported"
          : error.includes("RUNNER_LANE_DIR_NOT_FOUND") ? "not-found" : error.includes("RUNNER_LANE_DIR_INVALID") ? "invalid" : "unavailable";
        post({ type, id, reply: { ok: false, code, error } });
      }
      return;
    }
    case "lane-commands": {
      // The commands of the lane's omo for the composer's `/` menu, asked of its runner on each request, never kept.
      const { laneKey } = message.request;
      try {
        const lane = (await deps.registry.open()).find((l) => l.key === laneKey);
        if (!lane) { post({ type, id, reply: { ok: false, code: "not-found", error: `No open lane ${laneKey}` } }); return; }
        post({ type, id, reply: { ok: true, commands: await deps.ops.commands(lane) } });
      } catch (e) {
        const error = errText(e);
        const code = e instanceof LaneOpsError && e.code === "RUNNER_COMMANDS_UNSUPPORTED" ? "unsupported"
          : error.includes("RUNNER_LANE_NO_BRIDGE") ? "no-bridge" : "unavailable";
        post({ type, id, reply: { ok: false, code, error } });
      }
      return;
    }
    case "lane-file":
      try { post({ type, id, reply: await attachOwnerFile(deps, message.request) }); }
      catch (e) { post({ type, id, reply: { ok: false, code: "unavailable", error: errText(e) } }); }
      return;
    case "lane-send": {
      // The owner's message from the lane panel, delivered as `dori lane send` delivers the lead's, but typed as the
      // owner wrote it, with no marker and no ack line. A closed lane's starts the one lane that continues it, or goes
      // to that lane (lane-continue.ts). A refusal says why, any other failure is unavailable with its line. The app's
      // id of the text keeps a retry from typing it twice.
      const { laneKey, text, clientId } = message.request;
      try {
        const lane = (await deps.registry.open()).find((l) => l.key === laneKey) ?? await deps.registry.read(laneKey);
        if (!lane) { post({ type, id, reply: { ok: false, code: "not-found", error: `No lane ${laneKey}` } }); return; }
        post({ type, id, reply: await sendOwnerText(deps, lane, text, clientId) });
      } catch (e) {
        post({ type, id, reply: { ok: false, code: "unavailable", error: errText(e) } });
      }
      return;
    }
    case "lane-answer": {
      // The owner's answer to the prompt the lane panel shows, answered as `dori lane answer` answers the lead's, for
      // the prompt the request names only. Only an open lane gets it; a refusal says why (a runner too old to answer
      // prompts is unsupported), any other failure is unavailable with its line.
      const { request } = message;
      try {
        const lane = (await deps.registry.open()).find((l) => l.key === request.laneKey);
        if (!lane) { post({ type, id, reply: { ok: false, code: "not-found", error: `No open lane ${request.laneKey}` } }); return; }
        const answer = "option" in request ? { question: request.question, option: request.option } : { question: request.question, text: request.text };
        const answered = await answerLane(deps, lane, answer, "owner");
        post({ type, id, reply: answered.ok ? { ok: true } : { ok: false, code: answered.refusal ?? "unavailable", error: answered.line } });
      } catch (e) {
        post({ type, id, reply: { ok: false, code: "unavailable", error: errText(e) } });
      }
    }
  }
};
// The app's server update: its status is read from the state dir, a start goes to the sweeps' AutoUpdate once it exists.
const autoUpdateReady = Promise.withResolvers<AutoUpdate>();
const handleServerUpdate = async (id: number, request: ServerUpdateRequest): Promise<void> => {
  try {
    const { stateDir } = await configured;
    const started = request.op === "start" ? (await (await autoUpdateReady.promise).startManual()) === "started" : undefined;
    post({ type: "server-update", id, reply: { ok: true, update: readServerUpdateStatus(stateDir), ...(started === undefined ? {} : { started }) } });
  } catch (e) {
    post({ type: "server-update", id, reply: { ok: false, error: e instanceof Error ? e.message : String(e) } });
  }
};
self.addEventListener("message", (event: MessageEvent<HostToWorker | LaneHostToWorker>) => {
  const message = event.data;
  if (message.type === "stop") {
    controller.abort();
    void lanesReady.promise.then(({ terminals }) => terminals.closeAll());
  }
  // The Toodo web app's scheduled-jobs panel, relayed by the host: applied to sources.json, which the next pass reads.
  else if (message.type === "schedules") void configured.then((config) => { post({ type: "schedules", id: message.id, reply: handleScheduleRequest(config.stateDir, config.displayTimeZone, message.request, Date.now()) }); });
  else if (message.type === "manual-start" || message.type === "lane-machines" || message.type === "manual-discard" || message.type === "lane-end" || message.type === "task-lanes" || message.type === "lane-terminal" || message.type === "lane-conversation"
    || message.type === "lane-tool-output" || message.type === "lane-dir" || message.type === "lane-commands" || message.type === "lane-file" || message.type === "lane-send" || message.type === "lane-answer") {
    void handleLaneRequest(message);
  }
  // The web app's order for a period's summary: spooled, so the next pass wakes the lead with it.
  else if (message.type === "review-summary") void configured.then((config) => {
    const { id, order, type } = message;
    try {
      queueReviewSummary(config.stateDir, order, Date.now());
      post({ type, id, reply: { ok: true } });
    } catch (e) {
      post({ type, id, reply: { ok: false, error: errText(e) } });
    }
  });
  else if (message.type === "server-update") void handleServerUpdate(message.id, message.request);
  else if (message.type === "github-events") githubSignals.push(message.events, Date.now());
  else void machinesReady.promise.then((admin) => admin.handle(message.request)).then((reply) => { post({ type: "machines", id: message.id, reply }); });
});

const heartbeat = setInterval(() => { post({ type: "heartbeat" }); }, HEARTBEAT_INTERVAL_MS);

// toodo.service puts no secret in its environment: the Worker reads the Toodo root's env file into its own
// process.env, which the main thread never sees. The commands it starts get them through `env: process.env`.
const envFile = envFilePath(process.env.HOME || homedir());
console.log(`SUPERVISOR_ENV ${loadEnvFile(process.env, envFile).length} entries from ${envFile}`);

const config = await configured;
await convertJsonState(config.stateDir);
setDefaultRunTimeout(config.runTimeoutMs);
const registry = new Registry(config.stateDir);
// No web terminal lease outlives the worker: an owner takeover a previous worker left recorded is over.
for (const key of await clearOwnerTakeovers(registry, realClock.now())) console.error(`LANE_OWNER_RELEASED ${key} (supervisor restarted): automatic input resumes`);
const context = leadContext(config, registry, "supervise", [], { values: {}, positionals: [] });
const deps: Parameters<typeof endLane>[0] = {
  ...context.deps,
  laneEnded: ({ laneKey, task }, cause) => {
    terminals.endLane(laneKey);
    post({ type: "lane-ended", laneKey, task, cause });
  },
};
const terminals = new WebTerminals({
  // Read per lookup (only when a terminal opens), so a runner `dori runner install` just added needs no restart.
  registry, ops: deps.ops, hcMachine: (runner) => readHcMachines(config.stateDir)[runner],
  // hc routes remote attachments through this same local core using machine/tN.
  connect: () => HcTerminalConnection.open({ hcPath: hcExecutable(), env: process.env }),
  laneEnded: async (laneKey) => (await endLane(deps, laneKey, "exited")).outcome === "ended",
  post: (output) => { post({ type: "lane-terminal-output", output }); }, now: realClock.now,
});
if (controller.signal.aborted) terminals.closeAll();
lanesReady.resolve({ deps, terminals });
machinesReady.resolve(new MachineAdmin({
  stateDir: config.stateDir, guardMachines: config.guardMachines, home: process.env.HOME || homedir(),
  env: process.env, run, now: realClock.now, agentCommand: config.agentCommand,
  runners: deps.ops,
  openLanes: () => registry.open(),
  publish: (job) => { post({ type: "machine-job", job }); },
}));
post({ type: "ready" });
try { await runSupervisor(deps, controller.signal, { onAutoUpdate: autoUpdateReady.resolve, githubSignals }); }
finally { terminals.closeAll(); }
clearInterval(heartbeat);
console.log("SUPERVISOR_STOPPED");
post({ type: "stopped" });
// Shutdown is done: leftover timers, sockets or child pipes must not keep the Worker alive.
process.exit(0);
