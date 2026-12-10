// A lane's workflow (DAG) runs, as the app draws them. omo publishes each change of a session's workflow runs as the
// `omo.dag.updated` extension event (`pi.rpc.emit`), which a TUI session's control socket does not forward but its own
// extensions hear on the in-process bus (`senpi:extension-rpc-event`). A runner therefore starts each omo lane with the
// DAG bridge extension (omo-dag-bridge.ts), which writes the lane session's runs, without prompts, to the lane's DAG file,
// each node with its creation time and, from the `omo.task.updated` event, its task's category, agent, model, last
// assistant line, and turn, tool call and cost totals (optional numbers, so the file's version stays 1), and beside them
// the subagents the session spawned outside its runs (`tasks`, from the same event); the runner reads that file for
// `q.lane.dag`, and the status panel sends it with the lane's screen.
import { homedir } from "node:os";
import { join } from "node:path";
import type { SupervisorDagNode, SupervisorDagRun, SupervisorLaneDag, SupervisorLaneTask } from "../../../../../src/lib/supervisor-status.ts";

/** The environment variable naming the file the bridge writes. */
export const LANE_DAG_ENV = "DORI_LANE_DAG";
/** The version of the file's shape; a file of another version is not read. */
export const LANE_DAG_VERSION = 1;
/** The newest runs the bridge keeps. */
export const LANE_DAG_MAX_RUNS = 5;
/** The nodes of one run the bridge keeps. */
export const LANE_DAG_MAX_NODES = 128;
/** The newest subagents outside the runs the bridge keeps. */
export const LANE_DAG_MAX_TASKS = 12;
/** The longest error message the bridge keeps for a node or subagent. */
export const LANE_DAG_ERROR_CHARS = 300;
/** The longest output line the bridge keeps for a node. */
export const LANE_DAG_OUTPUT_CHARS = 160;
/** The largest DAG file the runner reads, in bytes. */
export const LANE_DAG_MAX_BYTES = 256 * 1024;

/**
 * The file the bridge writes: `session`, the omo session the runs belong to; `at`, the epoch milliseconds it wrote them;
 * `runs`, its newest runs (at most LANE_DAG_MAX_RUNS), oldest first; `tasks`, the newest subagents it spawned outside its
 * runs (at most LANE_DAG_MAX_TASKS), oldest first, absent when there are none or from an older bridge.
 */
export type LaneDagFile = {
  readonly v: typeof LANE_DAG_VERSION;
  readonly session: string;
  readonly at: number;
  readonly runs: readonly SupervisorDagRun[];
  readonly tasks?: readonly SupervisorLaneTask[];
};

/**
 * Lane `key`'s DAG file on its host: under `~/.cache`, which the lane sandbox lets the lane write and the runner reads.
 * Keyed by lane, so a recovered lane's new omo process writes over its predecessor's file.
 */
export const laneDagFile = (key: string, home: string = homedir()): string => join(home, ".cache", "dori", "lane-dag", `${key}.json`);

const isObject = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
const isText = (v: unknown): v is string => typeof v === "string";
const optText = (v: unknown): boolean => v === undefined || isText(v);
const optTotal = (v: unknown): boolean => v === undefined || (Number.isSafeInteger(v) && (v as number) >= 0);
const optCost = (v: unknown): boolean => v === undefined || (typeof v === "number" && Number.isFinite(v) && v >= 0);

const isNode = (v: unknown): v is SupervisorDagNode =>
  isObject(v) && isText(v.id) && optText(v.label) && isText(v.state) &&
  Array.isArray(v.dependsOn) && v.dependsOn.every(isText) && Number.isSafeInteger(v.attempt) &&
  (v.paused === undefined || v.paused === true) && optText(v.startedAt) && optText(v.completedAt) && optText(v.error) &&
  optText(v.createdAt) && optText(v.category) && optText(v.agent) && optText(v.model) && optText(v.output) &&
  optTotal(v.turns) && optTotal(v.toolCalls) && optCost(v.costUsd);

const isRun = (v: unknown): v is SupervisorDagRun =>
  isObject(v) && isText(v.runId) && (v.name === null || isText(v.name)) && isText(v.status) &&
  isText(v.createdAt) && isText(v.updatedAt) && optText(v.completedAt) &&
  isObject(v.counts) && Object.values(v.counts).every((n) => Number.isSafeInteger(n)) &&
  Array.isArray(v.nodes) && v.nodes.length <= LANE_DAG_MAX_NODES && v.nodes.every(isNode) &&
  Array.isArray(v.waves) && v.waves.every((wave) => Array.isArray(wave) && wave.every(isText));

const isTask = (v: unknown): v is SupervisorLaneTask =>
  isObject(v) && isText(v.id) && isText(v.state) && optText(v.label) && optText(v.createdAt) && optText(v.startedAt) &&
  optText(v.completedAt) && optText(v.error) && optText(v.category) && optText(v.agent) && optText(v.model) && optText(v.output) &&
  optTotal(v.turns) && optTotal(v.toolCalls) && optCost(v.costUsd);

/** The runs and subagents a DAG file holds, as the panel sends them; undefined for a file of another version or shape. */
export const parseLaneDag = (text: string): SupervisorLaneDag | undefined => {
  let value: unknown;
  try { value = JSON.parse(text); } catch { return undefined; }
  if (!isObject(value) || value.v !== LANE_DAG_VERSION || !isText(value.session) || !Number.isFinite(value.at)) return undefined;
  if (!Array.isArray(value.runs) || value.runs.length > LANE_DAG_MAX_RUNS || !value.runs.every(isRun)) return undefined;
  const tasks = value.tasks;
  if (tasks === undefined) return { at: value.at as number, runs: value.runs };
  if (!Array.isArray(tasks) || tasks.length > LANE_DAG_MAX_TASKS || !tasks.every(isTask)) return undefined;
  return { at: value.at as number, runs: value.runs, tasks };
};
