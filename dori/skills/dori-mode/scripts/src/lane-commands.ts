import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { readFile, rename, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";

import {
  LANE_COMMAND_DESCRIPTION_MAX, LANE_COMMAND_NAME_MAX, LANE_COMMAND_OUTPUT_MAX, LANE_COMMANDS_MAX,
  type LaneCommand, type LaneCommandRun,
} from "../../../../../src/lib/lane-conversation.ts";
import { errText } from "./line-text.ts";
import { laneDagFile } from "./lane-dag.ts";
import type { Clock } from "./run.ts";

/*
 * How a runner asks the omo process of a lane about its commands. omo's control socket lists none and delivers a text
 * that starts with `/` as a plain message, but an extension in the process can list and run them, so the bridge
 * extension every omo lane loads (omo-dag-bridge.ts) does. They talk through files in a directory beside the lane's DAG
 * file: the runner writes `<id>.json`, the bridge takes it by renaming it and answers with `<id>.reply`. A call the
 * bridge did not take in time is withdrawn, so it never runs later.
 */

/** What the directory's name adds to that of the lane's DAG file. */
export const LANE_CALLS_SUFFIX = ".calls";
const laneCallsDir = (key: string, home?: string): string => `${laneDagFile(key, home)}${LANE_CALLS_SUFFIX}`;

/** List the commands, run the text `run` if it names one, or tell what became of the call `ended` that ran one. */
export type LaneCall = { readonly list: true } | { readonly run: string } | { readonly ended: string };

/** `text`: the text names no command, so it is a message. `error`: omo refused the call. */
export type LaneCallReply =
  | { readonly commands: readonly LaneCommand[] }
  | { readonly run: LaneCommandRun }
  | { readonly text: true }
  | { readonly error: string };

/**
 * `absent`: the lane's agent has no bridge that takes calls. `unanswered`: the bridge did not take the call, which was
 * withdrawn. `lost`: it took the call and gave no readable answer, so whether a command ran is not known.
 */
export type LaneCallResult =
  | { readonly kind: "reply"; readonly reply: LaneCallReply }
  | { readonly kind: "absent" | "unanswered" | "lost" };

/** How long a bridge has to take a call and answer it: more than a command's longest wait there (omo-dag-bridge.ts). */
const LANE_CALL_TIMEOUT_MS = 7_000;
const LANE_CALL_POLL_MS = 50;

const isObj = (v: unknown): v is Readonly<Record<string, unknown>> => typeof v === "object" && v !== null && !Array.isArray(v);
const onlyKeys = (v: object, keys: readonly string[]): boolean => Object.keys(v).every((key) => keys.includes(key));
const isText = (v: unknown, max: number): v is string => typeof v === "string" && v.length <= max;

export const isLaneCommands = (v: unknown): v is readonly LaneCommand[] => Array.isArray(v) && v.length <= LANE_COMMANDS_MAX
  && v.every((c) => isObj(c) && onlyKeys(c, ["name", "description"]) && isText(c.name, LANE_COMMAND_NAME_MAX) && c.name !== ""
    && (c.description === undefined || isText(c.description, LANE_COMMAND_DESCRIPTION_MAX)));

export const isLaneCommandRun = (v: unknown): v is LaneCommandRun => isObj(v) && onlyKeys(v, ["outcome", "output"])
  && (v.outcome === "started" || v.outcome === "ran" || v.outcome === "terminal" || v.outcome === "running" || v.outcome === "busy")
  && (v.output === undefined || isText(v.output, LANE_COMMAND_OUTPUT_MAX));

const isReply = (v: unknown): v is LaneCallReply => isObj(v) && Object.keys(v).length === 1
  && (isLaneCommands(v.commands) || isLaneCommandRun(v.run) || v.text === true || typeof v.error === "string");

/**
 * Hands `call` to the bridge of lane `key`. A command repeated under its `id` gets the first one's answer and does not
 * run again.
 */
export const callLane = async (
  deps: { readonly clock: Clock; readonly home?: string }, key: string, id: string, call: LaneCall,
): Promise<LaneCallResult> => {
  const dir = laneCallsDir(key, deps.home);
  if (!existsSync(dir)) return { kind: "absent" };
  const request = join(dir, `${id}.json`);
  const answer = join(dir, `${id}.reply`);
  await writeFile(`${request}.tmp`, JSON.stringify(call), { mode: 0o600 });
  await rename(`${request}.tmp`, request);
  const until = deps.clock.now() + LANE_CALL_TIMEOUT_MS;
  while (!existsSync(answer)) {
    if (deps.clock.now() >= until) {
      // Removing the request fails when the bridge took it meanwhile.
      return rm(request).then(() => ({ kind: "unanswered" as const }), () => ({ kind: "lost" as const }));
    }
    await deps.clock.sleep(LANE_CALL_POLL_MS);
  }
  try {
    const reply: unknown = JSON.parse(await readFile(answer, "utf8"));
    return isReply(reply) ? { kind: "reply", reply } : { kind: "lost" };
  } catch {
    return { kind: "lost" };
  } finally {
    await rm(answer, { force: true });
  }
};

/** The id of the call that runs lane message `messageId` as a command, which repeated under it does not run again. */
export const commandCallId = (messageId: string): string => createHash("sha256").update(messageId).digest("hex").slice(0, 32);

/**
 * What became of the command that lane message `messageId` ran, asked under call id `id`. An omo that answers without
 * knowing of it (it started again, or opened another session) can no longer say; one that does not answer now is still
 * `running`.
 */
export const readLaneCommandRun = async (
  deps: { readonly clock: Clock; readonly home?: string }, key: string, id: string, messageId: string,
): Promise<LaneCommandRun> => {
  const result = await callLane(deps, key, id, { ended: commandCallId(messageId) });
  if (result.kind === "unanswered" || result.kind === "lost") return { outcome: "running" };
  if (result.kind === "reply" && "run" in result.reply) return result.reply.run;
  return { outcome: "ran", output: "It is not known how the command ended: the lane's omo has moved on since." };
};

/** The commands lane `key`'s omo offers now; an error says why it gave none, `RUNNER_LANE_NO_BRIDGE` for `absent`. */
export const readLaneCommands = async (
  deps: { readonly clock: Clock; readonly home?: string }, key: string, id: string,
): Promise<readonly LaneCommand[]> => {
  let result: LaneCallResult;
  try { result = await callLane(deps, key, id, { list: true }); }
  catch (e) { throw new Error(`RUNNER_LANE_COMMANDS ${key} could not be asked: ${errText(e)}`); }
  if (result.kind === "absent") throw new Error(`RUNNER_LANE_NO_BRIDGE ${key} runs no agent that lists its commands`);
  if (result.kind === "reply" && "commands" in result.reply) return result.reply.commands;
  const why = result.kind === "reply" && "error" in result.reply ? result.reply.error : "the lane's omo did not answer";
  throw new Error(`RUNNER_LANE_COMMANDS ${key}: ${why}`);
};
