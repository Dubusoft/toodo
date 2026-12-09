// The DAG bridge: an omo extension a runner starts each omo lane with (`omo --extension <runnerDir>/bin/omo-dag-bridge.js`).
// omo publishes each change of a session's workflow runs as the `omo.dag.updated` extension event, which a TUI session's
// control socket does not forward but its own extensions hear on the in-process bus (`senpi:extension-rpc-event`). The
// bridge keeps the lane session's runs, projected as the app draws them (lane-dag.ts) and without prompts, in the file
// `DORI_LANE_DAG` names, which the runner reads for `q.lane.dag`. Each node also carries its creation time and, from the
// `omo.task.updated` event, its current task's category, agent, model, and last output line. omo loads the extension in
// workflow child sessions too; those write nothing. The extension never throws into omo and never prints: output would garble the lane's TUI.
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { LANE_DAG_ENV, LANE_DAG_ERROR_CHARS, LANE_DAG_MAX_NODES, LANE_DAG_MAX_RUNS, LANE_DAG_OUTPUT_CHARS, LANE_DAG_VERSION } from "./lane-dag.ts";
import { ensureRunnerSubdir, RUNNER_PATHS, writeRunnerFile } from "./runner/fs-safety.ts";

/** The bridge's file name in the runner's `bin` directory. */
export const OMO_DAG_BRIDGE_FILE = "omo-dag-bridge.js";

/** The extension's source: a plain ES module that imports only node built-ins, with lane-dag.ts's limits inlined. */
export const OMO_DAG_BRIDGE_SOURCE = `// Written by dori (omo-dag-bridge.ts); rewritten when it changes. Writes this omo session's workflow runs to $${LANE_DAG_ENV}.
import { mkdirSync, renameSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";

const VERSION = ${LANE_DAG_VERSION};
const MAX_RUNS = ${LANE_DAG_MAX_RUNS};
const MAX_NODES = ${LANE_DAG_MAX_NODES};
const ERROR_CHARS = ${LANE_DAG_ERROR_CHARS};
const OUTPUT_CHARS = ${LANE_DAG_OUTPUT_CHARS};
const LABEL_CHARS = 100;
const CHILD_SESSION = "/senpi-task/children/";

const isText = (v) => typeof v === "string";
const isCount = (v) => Number.isSafeInteger(v);

// One line of text, cut to \`max\` characters; "" for anything else.
const line = (v, max) => (isText(v) ? v.replace(/\\s+/g, " ").trim().slice(0, max) : "");

// What the bridge keeps of an \`omo.task.updated\` task; \`prev\` is what it kept of the task before, whose output a settled task keeps.
const projectTask = (t, prev) => {
  const live = t.live_progress && typeof t.live_progress === "object" ? t.live_progress : undefined;
  const effective = t.effective_model && typeof t.effective_model === "object" ? t.effective_model : undefined;
  return {
    category: line(t.category, LABEL_CHARS),
    agent: line(t.agent_type, LABEL_CHARS),
    model: line(effective && isText(effective.display) ? effective.display : t.model, LABEL_CHARS),
    output: live ? line(live.last_assistant_line, OUTPUT_CHARS) || line(live.activity, OUTPUT_CHARS) : prev ? prev.output : "",
  };
};

const projectNode = (n, tasks) => {
  if (!n || !isText(n.id) || !isText(n.state)) return undefined;
  const node = {
    id: n.id,
    state: n.state,
    dependsOn: Array.isArray(n.depends_on) ? n.depends_on.filter(isText) : [],
    attempt: isCount(n.attempt) ? n.attempt : 0,
  };
  if (isText(n.label)) node.label = n.label;
  if (isText(n.created_at)) node.createdAt = n.created_at;
  const task = isText(n.task_id) ? tasks.get(n.task_id) : undefined;
  if (task) for (const key of ["category", "agent", "model", "output"]) if (task[key]) node[key] = task[key];
  if (n.paused === true) node.paused = true;
  if (isText(n.started_at)) node.startedAt = n.started_at;
  if (isText(n.completed_at)) node.completedAt = n.completed_at;
  if (n.last_error && isText(n.last_error.message)) node.error = n.last_error.message.slice(0, ERROR_CHARS);
  return node;
};

const projectRun = (r, tasks) => {
  if (!r || !isText(r.run_id) || !isText(r.status) || !isText(r.created_at)) return undefined;
  const nodes = (Array.isArray(r.nodes) ? r.nodes : []).map((n) => projectNode(n, tasks)).filter(Boolean).slice(0, MAX_NODES);
  const kept = new Set(nodes.map((n) => n.id));
  const counts = {};
  for (const [state, count] of Object.entries(r.counts && typeof r.counts === "object" ? r.counts : {})) if (isCount(count)) counts[state] = count;
  const waves = (Array.isArray(r.waves) ? r.waves : [])
    .map((w) => (w && Array.isArray(w.node_ids) ? w.node_ids.filter((id) => isText(id) && kept.has(id)) : []))
    .filter((w) => w.length > 0);
  const run = {
    runId: r.run_id,
    name: isText(r.name) ? r.name : null,
    status: r.status,
    createdAt: r.created_at,
    updatedAt: isText(r.updated_at) ? r.updated_at : r.created_at,
    counts,
    nodes,
    waves,
  };
  if (isText(r.completed_at)) run.completedAt = r.completed_at;
  return run;
};

export default function doriDagBridge(pi) {
  const file = process.env[${JSON.stringify(LANE_DAG_ENV)}];
  if (!file) return;
  let session;
  let runs = new Map();
  let tasks = new Map();
  let written = "";
  const write = () => {
    const kept = [...runs.values()].sort((a, b) => (a.createdAt < b.createdAt ? -1 : a.createdAt > b.createdAt ? 1 : 0)).slice(-MAX_RUNS);
    const shown = JSON.stringify([session, kept]);
    if (shown === written) return;
    mkdirSync(dirname(file), { recursive: true });
    const temp = file + "." + process.pid + ".tmp";
    writeFileSync(temp, JSON.stringify({ v: VERSION, session, at: Date.now(), runs: kept }));
    renameSync(temp, file);
    written = shown;
  };
  // The last update heard: a resumed session publishes its recovered runs before session_start names the session.
  let latest;
  // The last task update heard and not yet folded into \`tasks\`, held the same way.
  let pendingTasks;
  const apply = () => {
    if (!session) return;
    if (pendingTasks && pendingTasks.parent_session_id === session && Array.isArray(pendingTasks.tasks)) {
      // Each update lists every child task, so it replaces the last one whole; a task without live progress keeps its output.
      const next = new Map();
      for (const t of pendingTasks.tasks) if (t && isText(t.task_id)) next.set(t.task_id, projectTask(t, tasks.get(t.task_id)));
      tasks = next;
      pendingTasks = undefined;
    }
    if (!latest || latest.parent_session_id !== session || !Array.isArray(latest.runs)) return;
    // Each update carries every run of the session, so it replaces the last one whole.
    runs = new Map(latest.runs.map((r) => projectRun(r, tasks)).filter(Boolean).map((run) => [run.runId, run]));
    write();
  };
  try {
    pi.on("session_start", (_event, ctx) => {
      try {
        const manager = ctx && ctx.sessionManager;
        const path = manager && typeof manager.getSessionFile === "function" ? manager.getSessionFile() : undefined;
        const id = manager ? manager.getSessionId() : undefined;
        const child = isText(path) && path.replaceAll("\\\\", "/").includes(CHILD_SESSION);
        const next = !child && isText(id) && id !== "" ? id : undefined;
        if (next !== session) {
          runs = new Map();
          tasks = new Map();
        }
        session = next;
      } catch {
        session = undefined;
      }
      try {
        apply();
      } catch {
        // A failed write keeps the last file; the next update tries again.
      }
    });
    pi.events.on("senpi:extension-rpc-event", (event) => {
      try {
        if (!event || !event.data) return;
        if (event.name === "omo.dag.updated") latest = event.data;
        else if (event.name === "omo.task.updated") pendingTasks = event.data;
        else return;
        apply();
      } catch {
        // A failed write keeps the last file; the next update tries again.
      }
    });
  } catch {
    // An omo without these hooks runs the lane without the bridge.
  }
}
`;

/**
 * Writes the bridge to `<runnerDir>/bin/omo-dag-bridge.js` (atomically, and only when its content differs) and returns
 * that path.
 */
export const installOmoDagBridge = (runnerDir: string): string => {
  const path = join(ensureRunnerSubdir(runnerDir, RUNNER_PATHS.bin), OMO_DAG_BRIDGE_FILE);
  let current: string | undefined;
  try { current = readFileSync(path, "utf8"); } catch { current = undefined; }
  if (current !== OMO_DAG_BRIDGE_SOURCE) writeRunnerFile(path, OMO_DAG_BRIDGE_SOURCE);
  return path;
};
