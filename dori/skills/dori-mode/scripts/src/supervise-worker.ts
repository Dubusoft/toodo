// The supervisor as the host's Worker (host/src/main.ts): the same run as `dori supervise`, stopped by the host's
// `stop` message instead of a signal, with a heartbeat the host's watchdog reads.
import { homedir } from "node:os";
import { join } from "node:path";

import { HEARTBEAT_INTERVAL_MS, type HostToWorker, type LaneHostToWorker, type WorkerToHost } from "../../../../../host/src/protocol.ts";
import { leadContext } from "./commands/context.ts";
import { envFilePath, loadEnvFile } from "./credentials.ts";
import { runSupervisor } from "./commands/supervise.ts";
import { loadConfig } from "./config.ts";
import { MachineAdmin } from "./machine-admin.ts";
import { discardManualLane, endManualLane, startManualLane } from "./manual-start.ts";
import { Registry } from "./registry.ts";
import { handleScheduleRequest } from "./schedule-admin.ts";
import { realClock, run, setDefaultRunTimeout } from "./run.ts";
import { defaultRunnerDir } from "./runner/fs-safety.ts";
import { hcExecutable } from "./runtime/hc.ts";
import { HcTerminalConnection } from "./runtime/hc-terminal.ts";
import { convertJsonState } from "./store-convert.ts";
import { WebTerminals } from "./web-terminal.ts";

declare const self: Worker;

const post = (message: WorkerToHost): void => { self.postMessage(message); };

const controller = new AbortController();
const configured = loadConfig();
// Settings > Machines & accounts, relayed by the host: every install, sign-in and ssh read runs here, never on the core's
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
    case "manual-discard":
      try { post({ type, id, reply: await discardManualLane(deps, message.request) }); }
      catch { post({ type, id, reply: { outcome: "unconfirmed", detail: "Manual lane discard could not be confirmed" } }); }
      return;
    case "manual-end":
      try {
        const reply = await endManualLane(deps, message.request, "owner");
        if (reply.outcome === "ended") terminals.endLane(message.request.laneKey);
        post({ type, id, reply });
      } catch { post({ type, id, reply: { outcome: "unconfirmed", detail: "Manual lane end could not be confirmed" } }); }
      return;
    case "lane-terminal":
      try { post({ type, id, reply: await terminals.handle(message.request) }); }
      catch { post({ type, id, reply: { ok: false, code: "unavailable", detail: "The terminal is unavailable" } }); }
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
  else if (message.type === "manual-start" || message.type === "manual-discard" || message.type === "manual-end" || message.type === "lane-terminal") void handleLaneRequest(message);
  else void machinesReady.promise.then((admin) => admin.handle(message.request)).then((reply) => { post({ type: "machines", id: message.id, reply }); });
});

const heartbeat = setInterval(() => { post({ type: "heartbeat" }); }, HEARTBEAT_INTERVAL_MS);

// toodo.service puts no secret in its environment: the Worker reads the Toodo root's env file (GH_TOKEN, ...) into
// its own process.env, which the main thread never sees. The commands it starts get them through `env: process.env`.
const envFile = envFilePath(process.env.HOME || homedir());
console.log(`SUPERVISOR_ENV ${loadEnvFile(process.env, envFile).length} entries from ${envFile}`);

const config = await configured;
await convertJsonState(config.stateDir);
setDefaultRunTimeout(config.runTimeoutMs);
const registry = new Registry(config.stateDir);
const context = leadContext(config, registry, "supervise", [], { values: {}, positionals: [] });
const deps: Parameters<typeof endManualLane>[0] = {
  ...context.deps,
  manualLaneEnded: ({ task, laneKey }, cause) => {
    terminals.endLane(laneKey);
    post({ type: "manual-lane-ended", task, laneKey, cause });
  },
};
const terminalsConfig: unknown = await Bun.file(join(config.stateDir, "web-terminal.json")).json().catch(() => undefined);
const hcMachines = new Map<string, string>();
if (terminalsConfig && typeof terminalsConfig === "object" && "hcMachines" in terminalsConfig &&
    terminalsConfig.hcMachines && typeof terminalsConfig.hcMachines === "object" && !Array.isArray(terminalsConfig.hcMachines)) {
  for (const [runner, machine] of Object.entries(terminalsConfig.hcMachines)) {
    if (typeof machine === "string") hcMachines.set(runner, machine);
  }
}
const terminals = new WebTerminals({
  registry, ops: deps.ops, hcMachine: (runner) => hcMachines.get(runner),
  // hc routes remote attachments through this same local core using machine/tN.
  connect: () => HcTerminalConnection.open({ hcPath: hcExecutable(), env: process.env }),
  laneEnded: async (laneKey, task) => (await endManualLane(deps, { task, laneKey }, "exited")).outcome === "ended",
  post: (output) => { post({ type: "lane-terminal-output", output }); }, now: realClock.now,
});
if (controller.signal.aborted) terminals.closeAll();
lanesReady.resolve({ deps, terminals });
machinesReady.resolve(new MachineAdmin({
  stateDir: config.stateDir, guardMachines: config.guardMachines, runnerDir: defaultRunnerDir(), home: process.env.HOME || homedir(),
  env: process.env, run, now: realClock.now, agentCommand: config.agentCommand,
  runners: deps.ops,
  openLanes: () => registry.open(),
  publish: (job) => { post({ type: "machine-job", job }); },
}));
post({ type: "ready" });
try { await runSupervisor(deps, controller.signal); }
finally { terminals.closeAll(); }
clearInterval(heartbeat);
console.log("SUPERVISOR_STOPPED");
post({ type: "stopped" });
// Shutdown is done: leftover timers, sockets or child pipes must not keep the Worker alive.
process.exit(0);
