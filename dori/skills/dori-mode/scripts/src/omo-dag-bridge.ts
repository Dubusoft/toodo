// The DAG bridge: an omo extension a runner starts each omo lane with (`omo --extension <runnerDir>/bin/omo-dag-bridge.js`).
// omo publishes each change of a session's workflow runs as the `omo.dag.updated` extension event, which a TUI session's
// control socket does not forward but its own extensions hear on the in-process bus (`senpi:extension-rpc-event`). The
// bridge keeps the lane session's runs, projected as the app draws them (lane-dag.ts) and without prompts, in the file
// `DORI_LANE_DAG` names, which the runner reads for `q.lane.dag`. Each node also carries its creation time and, from the
// `omo.task.updated` event, its current task's category, agent, model, last assistant line, and turn, tool call and cost
// totals. The same event's tasks that no workflow node runs, the subagents the session spawned with the task tool itself,
// are written beside the runs as `tasks`, each with its state, times, error, category, agent, model, last assistant line,
// and turn, tool call and cost totals. The output is never omo's composite activity line, which repeats the other
// fields. The bridge also adds a line to the lane's sessions file (lane-sessions.ts) for each session the lane opens,
// and lists and runs the session's commands for the runner (lane-commands.ts).
// omo loads the extension in workflow child sessions too; those write nothing. The extension never throws into omo and
// never prints: output would garble the lane's TUI.
import { readFileSync } from "node:fs";
import { join } from "node:path";
import {
  LANE_DAG_ENV,
  LANE_DAG_ERROR_CHARS,
  LANE_DAG_MAX_NODES,
  LANE_DAG_MAX_RUNS,
  LANE_DAG_MAX_TASKS,
  LANE_DAG_OUTPUT_CHARS,
  LANE_DAG_VERSION,
} from "./lane-dag.ts";
import { LANE_COMMAND_DESCRIPTION_MAX, LANE_COMMAND_NAME_MAX, LANE_COMMAND_OUTPUT_MAX, LANE_COMMANDS_MAX } from "../../../../../src/lib/lane-conversation.ts";
import { LANE_CALLS_SUFFIX } from "./lane-commands.ts";
import { LANE_SESSIONS_SUFFIX } from "./lane-sessions.ts";
import { ensureRunnerSubdir, RUNNER_PATHS, writeRunnerFile } from "./runner/fs-safety.ts";

/** The bridge's file name in the runner's `bin` directory. */
const OMO_DAG_BRIDGE_FILE = "omo-dag-bridge.js";

/** The extension's source: a plain ES module that imports only node built-ins, with lane-dag.ts's limits inlined. */
export const OMO_DAG_BRIDGE_SOURCE = `// Written by dori (omo-dag-bridge.ts); rewritten when it changes. Writes this omo session's workflow runs to $${LANE_DAG_ENV}.
import { AsyncLocalStorage } from "node:async_hooks";
import { appendFileSync, existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, watch, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";

const VERSION = ${LANE_DAG_VERSION};
const MAX_RUNS = ${LANE_DAG_MAX_RUNS};
const MAX_NODES = ${LANE_DAG_MAX_NODES};
const MAX_TASKS = ${LANE_DAG_MAX_TASKS};
const ERROR_CHARS = ${LANE_DAG_ERROR_CHARS};
const OUTPUT_CHARS = ${LANE_DAG_OUTPUT_CHARS};
const LABEL_CHARS = 100;
const CHILD_SESSION = "/senpi-task/children/";
// The task states that have not settled; a task in any other state last changed when it settled.
const UNSETTLED = new Set(["pending", "running", "paused"]);

const isText = (v) => typeof v === "string";
const isCount = (v) => Number.isSafeInteger(v);
// A turn or tool call total, or a cost in dollars: undefined for anything else, so an absent number is left out of the file.
const total = (v) => (isCount(v) && v >= 0 ? v : undefined);
const cost = (v) => (typeof v === "number" && Number.isFinite(v) && v >= 0 ? v : undefined);
const TOTALS = ["turns", "toolCalls", "costUsd"];

// One line of text, cut to \`max\` characters; "" for anything else.
const line = (v, max) => (isText(v) ? v.replace(/\\s+/g, " ").trim().slice(0, max) : "");

// What the bridge keeps of an \`omo.task.updated\` task, "" for what it lacks; \`prev\` is what it kept of the task before,
// whose output, start time and totals a task without live progress keeps. Nodes take only its category, agent, model,
// output and totals. A total comes from the live progress while the task has it, else from omo's run stats, else from \`prev\`.
// The output is the task's latest assistant line, else its current tool: never omo's composite activity line.
const projectTask = (t, prev) => {
  const live = t.live_progress && typeof t.live_progress === "object" ? t.live_progress : undefined;
  const effective = t.effective_model && typeof t.effective_model === "object" ? t.effective_model : undefined;
  const stats = t.run_stats && typeof t.run_stats === "object" ? t.run_stats : undefined;
  const state = isText(t.status) ? t.status : "";
  return {
    state,
    label: line(t.task_summary, LABEL_CHARS) || line(t.name, LABEL_CHARS),
    createdAt: isText(t.created_at) ? t.created_at : "",
    startedAt: live && isText(live.started_at) ? live.started_at : prev ? prev.startedAt : "",
    completedAt: state && !UNSETTLED.has(state) && isText(t.updated_at) ? t.updated_at : "",
    error: isText(t.error_message) ? t.error_message.slice(0, ERROR_CHARS) : "",
    category: line(t.category, LABEL_CHARS),
    agent: line(t.agent_type, LABEL_CHARS),
    model: line(effective && isText(effective.display) ? effective.display : t.model, LABEL_CHARS),
    output: live ? line(live.last_assistant_line, OUTPUT_CHARS) || line(live.current_tool, OUTPUT_CHARS) : prev ? prev.output : "",
    turns: total(live && live.turns) ?? total(stats && stats.turns) ?? (prev ? prev.turns : undefined),
    toolCalls: total(live && live.tool_calls) ?? total(stats && stats.tool_calls) ?? (prev ? prev.toolCalls : undefined),
    costUsd: cost(stats && stats.cost_usd) ?? (prev ? prev.costUsd : undefined),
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
  if (task) {
    for (const key of ["category", "agent", "model", "output"]) if (task[key]) node[key] = task[key];
    for (const key of TOTALS) if (task[key] !== undefined) node[key] = task[key];
  }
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

// Adds session \`id\` to the lane's sessions file as open from now on. A lane whose omo began with a bridge that kept no
// such file has none yet at a later event: the session that was open until then counts from the start.
const visit = (file, id, event) => {
  const now = Date.now();
  const visits = [{ session: id, at: now }];
  if (event && event.reason !== "startup" && !existsSync(file)) {
    if (event.reason === "reload") visits[0].at = 0;
    const before = isText(event.previousSessionFile) ? /_([0-9a-f-]{36})\\.jsonl$/.exec(event.previousSessionFile) : null;
    if (before) visits.unshift({ session: before[1], at: 0 });
  }
  mkdirSync(dirname(file), { recursive: true });
  appendFileSync(file, visits.map((v) => JSON.stringify(v) + "\\n").join(""));
};

// How long a command that said something may stay quiet, one that said nothing may take, and any may take in all,
// before it is answered as run. omo does not say when a command's handler ends.
const QUIET_MS = 300;
const SILENT_MS = 3000;
const LONGEST_MS = 4000;
// How often the runner's calls are looked for besides when the file system tells of one.
const LOOK_MS = 500;
// What a command gets for each menu it would open in the terminal, where nobody sits: what cancelling it answers.
const MENUS = { select: undefined, input: undefined, editor: undefined, custom: undefined, confirm: false };

const THINKING_LEVELS = ["off", "minimal", "low", "medium", "high", "xhigh", "max"];
const ran = (output) => ({ outcome: "ran", output });

// omo's own commands that need no terminal, by name. omo runs none of them for an extension, so each does here what the
// terminal's does, through omo's functions for extensions; one whose functions this omo lacks is left out. \`run\`
// gives what became of the command once it is over, and \`choices\` the arguments the owner picks from.
const ownCommands = (pi, ctx) => {
  const commands = new Map();
  const nameOf = (model) => model.provider + "/" + model.id;
  if (typeof ctx.compact === "function") {
    commands.set("compact", {
      description: "Compact the conversation to free up context; words after it say what to keep",
      run: (words) => new Promise((resolve) => {
        // Compacting ends the turn under way, and omo does not take that turn up again.
        if (!ctx.isIdle() || (typeof ctx.isCompacting === "function" && ctx.isCompacting())) {
          resolve({ outcome: "busy" });
          return;
        }
        ctx.compact({
          ...(words ? { customInstructions: words } : {}),
          onComplete: (result) => {
            const before = result && isCount(result.tokensBefore) ? " It held " + result.tokensBefore.toLocaleString("en-US") + " tokens before." : "";
            resolve(ran("Compacted the conversation." + before));
          },
          onError: (error) => resolve(ran("Not compacted: " + (error && error.message ? error.message : String(error)))),
        });
      }),
    });
  }
  // setModel would also change the model that new sessions on this machine start with.
  if (typeof pi.setSessionModel === "function" && ctx.modelRegistry) {
    const models = () => {
      const scoped = Array.isArray(ctx.scopedModels) ? ctx.scopedModels.map((entry) => entry.model) : [];
      return scoped.length > 0 ? scoped : ctx.modelRegistry.getAvailable();
    };
    commands.set("model", {
      description: "Change this session's model; pick one after it",
      choices: () => {
        const now = ctx.model ? nameOf(ctx.model) : undefined;
        const all = models().map((model) => ({
          name: nameOf(model), description: (model.name || model.id) + (nameOf(model) === now ? " (current)" : ""),
        }));
        return [...all.filter((choice) => choice.name === now), ...all.filter((choice) => choice.name !== now)];
      },
      run: async (words) => {
        const now = () => (ctx.model ? nameOf(ctx.model) : "none");
        if (!words) return ran("The model is " + now() + ". Name another after /model to change it.");
        const wanted = words.toLowerCase();
        const all = models();
        const named = all.filter((model) => nameOf(model).toLowerCase() === wanted);
        const found = named.length > 0 ? named : all.filter((model) => model.id.toLowerCase() === wanted);
        if (found.length === 0) return ran("Not changed: no usable model is named " + words + ".");
        if (found.length > 1) return ran("Not changed: name one of " + found.map(nameOf).join(", ") + ".");
        const chosen = nameOf(found[0]);
        if ((await pi.setSessionModel(found[0])) === false) return ran("Not changed: " + found[0].provider + " is not signed in on this machine.");
        return ran(now() === chosen ? "The model is now " + chosen + "." : "The model changes to " + chosen + " once the conversation fits it.");
      },
    });
  }
  if (typeof pi.setSessionThinkingLevel === "function" && typeof pi.getThinkingLevel === "function") {
    commands.set("thinking", {
      description: "Change this session's thinking level; pick one after it",
      choices: () => THINKING_LEVELS.map((name) => (name === pi.getThinkingLevel() ? { name, description: "Current level" } : { name })),
      run: async (words) => {
        if (!words) return ran("The thinking level is " + pi.getThinkingLevel() + ".");
        const level = words.toLowerCase();
        if (!THINKING_LEVELS.includes(level)) return ran("Not changed: the levels are " + THINKING_LEVELS.join(", ") + ".");
        await pi.setSessionThinkingLevel(level);
        const now = pi.getThinkingLevel();
        return ran("The thinking level is now " + now + "." + (now === level ? "" : " This model has no " + level + "."));
      },
    });
  }
  if (typeof pi.setSessionName === "function") {
    const rename = {
      description: "Rename this session",
      run: async (words) => {
        if (!words) return ran("Not renamed: write the name after the command.");
        await pi.setSessionName(words);
        return ran("The session is now named " + words + ".");
      },
    };
    commands.set("rename", rename);
    // omo's other name for it, which the list leaves out.
    commands.set("name", { ...rename, alias: true });
  }
  return commands;
};

// The command each piece of omo's work belongs to, so that only the menus and notices of a command run here are caught.
const running = new AsyncLocalStorage();

// Answers the runner's calls in \`dir\` for the session of \`ctx\` until the function it returns is called.
const serveCalls = (pi, dir, ctx) => {
  mkdirSync(dir, { recursive: true });
  for (const name of readdirSync(dir)) rmSync(join(dir, name), { force: true });
  const own = ownCommands(pi, ctx);
  // omo's own commands; those not in \`own\` only its terminal runs. An omo that does not export them leaves such a
  // text a message.
  let terminalOnly = new Set();
  import("@code-yeongyu/senpi/extension-host").then((host) => {
    terminalOnly = new Set(host.BUILTIN_SLASH_COMMANDS.map((command) => command.name));
  }).catch(() => {});

  const ui = ctx.ui;
  const caught = new Map();
  // Catches the menus and notices from the first command run here on; until then omo's own functions stay in place.
  const catchUi = () => {
    if (!ui || caught.size > 0) return;
    const put = (name, make) => {
      const was = ui[name];
      if (typeof was !== "function") return;
      const now = make(was);
      ui[name] = now;
      caught.set(name, { was, now });
    };
    put("notify", (was) => function (text, ...rest) {
      const call = running.getStore();
      if (call && !call.turned && isText(text)) call.say(text);
      return was.call(this, text, ...rest);
    });
    for (const name of Object.keys(MENUS)) {
      put(name, (was) => function (...args) {
        const call = running.getStore();
        // The agent's own turn may ask in the terminal as ever, one a command started too.
        if (!call || call.turned) return was.apply(this, args);
        call.end("terminal");
        return Promise.resolve(MENUS[name]);
      });
    }
  };
  const turned = () => {
    const call = running.getStore();
    if (!call) return;
    call.turned = true;
    call.end("started");
  };
  pi.on("input", turned);
  pi.on("agent_start", turned);

  // omo's own come first, then its extensions' and skills', then each choice of its own, named with its command.
  const list = () => {
    const listed = [...own].filter(([, command]) => !command.alias);
    const all = [
      ...listed.map(([name, { description }]) => ({ name, description })),
      ...pi.getCommands().filter((command) => !own.has(command.name)),
      ...listed.flatMap(([name, { choices }]) => (choices ? choices() : [])
        .filter((choice) => !/\\s/.test(choice.name)).map((choice) => ({ ...choice, name: name + " " + choice.name }))),
    ];
    return {
      commands: all.filter((command) => command.name.length <= ${LANE_COMMAND_NAME_MAX}).slice(0, ${LANE_COMMANDS_MAX}).map((command) => {
        const description = line(command.description, ${LANE_COMMAND_DESCRIPTION_MAX});
        return description ? { name: command.name, description } : { name: command.name };
      }),
    };
  };

  // What became of each of omo's own commands run here, by its call's id, once it is over.
  const over = new Map();
  const runOwn = (id, command, words, reply) => {
    const slow = setTimeout(() => reply({ run: { outcome: "running" } }), LONGEST_MS);
    const end = (result) => {
      clearTimeout(slow);
      const body = { run: result.output ? { ...result, output: result.output.slice(0, ${LANE_COMMAND_OUTPUT_MAX}) } : result };
      over.set(id, body);
      reply(body);
    };
    command.run(words).then(end, (error) => end(ran(error && error.message ? error.message : String(error))));
  };

  const run = (id, text, reply) => {
    const [, name, words] = /^\\/(\\S+)\\s*([^]*)$/.exec(text) ?? [];
    if (own.has(name)) {
      runOwn(id, own.get(name), words.trim(), reply);
      return;
    }
    if (!pi.getCommands().some((command) => command.name === name)) {
      reply(terminalOnly.has(name) ? { run: { outcome: "terminal" } } : { text: true });
      return;
    }
    let said = "";
    let ended = false;
    let quiet;
    const call = {
      turned: false,
      say: (more) => {
        said += (said ? "\\n" : "") + more.replace(/\\x1b\\[[0-9;?]*[ -/]*[@-~]/g, "");
        clearTimeout(quiet);
        quiet = setTimeout(() => call.end("ran"), QUIET_MS);
      },
      end: (outcome) => {
        if (ended) return;
        ended = true;
        clearTimeout(quiet);
        clearTimeout(longest);
        const output = said.trim().slice(0, ${LANE_COMMAND_OUTPUT_MAX});
        reply({ run: output ? { outcome, output } : { outcome } });
      },
    };
    quiet = setTimeout(() => call.end("ran"), SILENT_MS);
    const longest = setTimeout(() => call.end("ran"), LONGEST_MS);
    catchUi();
    try {
      running.run(call, () => pi.sendUserMessage(text, { expandPromptTemplates: true, ...(ctx.isIdle() ? {} : { deliverAs: "steer" }) }));
    } catch (error) {
      ended = true;
      clearTimeout(quiet);
      clearTimeout(longest);
      throw error;
    }
  };

  // The answer of each command run here by its call's id: a call the runner repeats gets it again and runs nothing.
  const answered = new Map();
  const answer = (id, reply) => {
    const temp = join(dir, id + ".tmp");
    writeFileSync(temp, JSON.stringify(reply));
    renameSync(temp, join(dir, id + ".reply"));
  };
  const take = (name) => {
    const id = name.slice(0, -".json".length);
    const taken = join(dir, id + ".taken");
    try {
      renameSync(join(dir, name), taken);
    } catch {
      return;
    }
    const reply = (body) => {
      try {
        answer(id, body);
      } catch {
        // The runner then says that it is not known what became of the call.
      }
    };
    try {
      const call = JSON.parse(readFileSync(taken, "utf8"));
      rmSync(taken, { force: true });
      if (isText(call.ended)) {
        reply(over.get(call.ended) ?? (answered.has(call.ended) ? { run: { outcome: "running" } } : { error: "omo no longer knows of the command" }));
      } else if (answered.has(id)) answered.get(id).then(reply);
      else if (isText(call.run)) {
        const done = Promise.withResolvers();
        answered.set(id, done.promise);
        done.promise.then(reply);
        try {
          run(id, call.run, done.resolve);
        } catch (error) {
          done.resolve({ error: String(error) });
        }
      } else reply(list());
    } catch (error) {
      reply({ error: String(error) });
    }
  };
  const takeAll = () => {
    try {
      for (const name of readdirSync(dir)) if (name.endsWith(".json")) take(name);
    } catch {
      // A directory that is gone holds no calls.
    }
  };
  const watcher = watch(dir, takeAll);
  watcher.on("error", () => {});
  // A busy machine may tell of a new file only seconds later, when the runner has given the call up.
  const looking = setInterval(takeAll, LOOK_MS);
  looking.unref?.();
  takeAll();
  return () => {
    watcher.close();
    clearInterval(looking);
    for (const [name, { was, now }] of caught) if (ui[name] === now) ui[name] = was;
  };
};

export default function doriDagBridge(pi) {
  const file = process.env[${JSON.stringify(LANE_DAG_ENV)}];
  if (!file) return;
  let stopCalls;
  const endCalls = () => {
    try {
      if (stopCalls) stopCalls();
    } catch {
      // The session it served is over anyway.
    }
    stopCalls = undefined;
  };
  let session;
  let runs = new Map();
  let tasks = new Map();
  // The ids of the tasks a node of any of the session's runs runs, kept or not: every other task is a plain subagent.
  let workflowTasks = new Set();
  // Whether an update of the session has been heard, so the file is written even before its first workflow run.
  let heard = false;
  let written = "";
  const byCreation = (a, b) => (a.createdAt < b.createdAt ? -1 : a.createdAt > b.createdAt ? 1 : 0);
  const write = () => {
    const kept = [...runs.values()].sort(byCreation).slice(-MAX_RUNS);
    const subagents = [];
    for (const [id, t] of tasks) {
      if (workflowTasks.has(id) || !t.state) continue;
      const task = { id };
      for (const key of ["label", "state", "createdAt", "startedAt", "completedAt", "error", "category", "agent", "model", "output"]) if (t[key]) task[key] = t[key];
      for (const key of TOTALS) if (t[key] !== undefined) task[key] = t[key];
      subagents.push(task);
    }
    const shownTasks = subagents.sort(byCreation).slice(-MAX_TASKS);
    const shown = JSON.stringify([session, kept, shownTasks]);
    if (shown === written) return;
    mkdirSync(dirname(file), { recursive: true });
    const temp = file + "." + process.pid + ".tmp";
    const body = { v: VERSION, session, at: Date.now(), runs: kept };
    if (shownTasks.length > 0) body.tasks = shownTasks;
    writeFileSync(temp, JSON.stringify(body));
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
      heard = true;
    }
    if (latest && latest.parent_session_id === session && Array.isArray(latest.runs)) {
      // Each update carries every run of the session, so it replaces the last one whole.
      workflowTasks = new Set();
      for (const r of latest.runs) if (r && Array.isArray(r.nodes)) for (const n of r.nodes) if (n && isText(n.task_id)) workflowTasks.add(n.task_id);
      runs = new Map(latest.runs.map((r) => projectRun(r, tasks)).filter(Boolean).map((run) => [run.runId, run]));
      heard = true;
    }
    if (heard) write();
  };
  try {
    pi.on("session_start", (event, ctx) => {
      let path;
      try {
        const manager = ctx && ctx.sessionManager;
        path = manager && typeof manager.getSessionFile === "function" ? manager.getSessionFile() : undefined;
        const id = manager ? manager.getSessionId() : undefined;
        const child = isText(path) && path.replaceAll("\\\\", "/").includes(CHILD_SESSION);
        const next = !child && isText(id) && id !== "" ? id : undefined;
        if (next !== session) {
          runs = new Map();
          tasks = new Map();
          workflowTasks = new Set();
          heard = false;
        }
        session = next;
      } catch {
        session = undefined;
      }
      try {
        if (session && isText(path)) visit(file + ${JSON.stringify(LANE_SESSIONS_SUFFIX)}, session, event);
      } catch {
        // omo goes on without the line; the lane's record then leaves this session out.
      }
      endCalls();
      try {
        if (session && typeof pi.getCommands === "function") stopCalls = serveCalls(pi, file + ${JSON.stringify(LANE_CALLS_SUFFIX)}, ctx);
      } catch {
        // The runner then says that the lane cannot list its commands, and the owner's texts go as messages.
      }
      try {
        apply();
      } catch {
        // A failed write keeps the last file; the next update tries again.
      }
    });
    pi.on("session_shutdown", endCalls);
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
