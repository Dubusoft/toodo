/**
 * How long a claimed lane stays open for its owner's next message (heldUntil), and how a lane that continues a closed
 * one for the owner (lane-continue.ts) ends. When its last claim bound no pull request, its answer is the message it
 * wrote in its conversation, where the owner reads it: its claim and close are not announced, and only an answer that
 * is not there reaches the lead, once, as LANE_ANSWER_MISSING. One that merged a pull request is announced as any lane
 * is, and the supervisor posts its result in its conversation (conversation-posts.ts).
 */
import { existsSync } from "node:fs";
import { readFile } from "node:fs/promises";

import { conversationPosts, postsInConversation } from "./conversation-posts.ts";
import { cancellationOf, laneMeta, receiptPath } from "./done-close.ts";
import { finishClosedTask } from "./done-finish.ts";
import type { FlowDeps } from "./done-flow.ts";
import { laneReportFile } from "./lane-files.ts";
import { errLine } from "./line-text.ts";
import { awaitsOwner, handedOver, type Lane, statusOf, staysForOwner } from "./registry.ts";
import { laneTranscript } from "./session-transcript.ts";
import { resultNotPostedId, resultNotPostedLine } from "./task-finish.ts";
import { doneRepos } from "./signals.ts";
import type { EventMeta } from "./supervise-journal.ts";

type Push = (line: string, id: string, meta: EventMeta) => Promise<unknown>;

/**
 * The share of its report's words a lane must have used in the conversation for the answer to be there. An answer in
 * the lane's own words shares about a third or more; the notes it writes while it works share under a tenth.
 */
const ANSWER_SHARE = 0.2;

/** How long after its close the app is told to wait for a lane's result, which the close's follow-up posts in seconds. */
const RESULT_WAIT_MS = 5 * 60_000;

/** How long after a lane's close the merge of its pull request is still looked for. */
const LATE_MERGE_MS = 7 * 24 * 60 * 60_000;

/**
 * Until when (epoch ms) claimed lane `lane` stays open for the owner's next message, counted from its done claim
 * (registry.ts staysForOwner). It closes later when its pull request is still to merge then, and sooner when a new lane
 * needs its slot, its terminal is gone, or its owner ends it.
 */
export const heldUntil = (deps: Pick<FlowDeps, "tunables">, lane: Lane): number | undefined =>
  lane.claim && statusOf(lane) === "done-claimed" && staysForOwner(lane)
    ? Date.parse(lane.claim.at) + deps.tunables.continueHoldMin * 60_000 : undefined;

/** When (epoch ms) open lane `lane`, whose work is done and which waits for its owner's next message, closes. */
export const closesAt = (deps: Pick<FlowDeps, "tunables">, lane: Lane): number | undefined =>
  awaitsOwner(lane) ? heldUntil(deps, lane) : undefined;

const wordsOf = (text: string): Set<string> => new Set(text.toLowerCase().match(/[\p{L}\p{N}]{2,}/gu));

/**
 * The file closed lane `lane` ended on, when it continued a lane and its last claim bound no pull request; else
 * undefined. A lane that answered again after its pull request merged ended on the report of that answer.
 */
const endedOn = (deps: Pick<FlowDeps, "config">, lane: Lane): string | undefined => {
  if (lane.continues === undefined || statusOf(lane) !== "closed" || cancellationOf(lane) || lane.claim?.pulls?.length) return undefined;
  const report = laneReportFile(deps.config.stateDir, lane.key);
  return receiptPath(lane, "notAdopted", "conclusion") ?? receiptPath(lane, "reported", "report")
    ?? (existsSync(report) || !doneRepos(lane.done).length ? report : undefined);
};

/** Why the answer in `file` is not in `lane`'s conversation, else undefined. Throws when either cannot be read. */
const answerMissing = async (deps: Pick<FlowDeps, "ops">, lane: Lane, file: string): Promise<string | undefined> => {
  const visits = await deps.ops.sessions(lane);
  const transcript = await laneTranscript(deps.ops, lane, visits);
  // A lane with no list of its sessions may be a fork, which begins with what the lane it continues said.
  const opened = visits.length ? -Infinity : Date.parse(lane.openedAt);
  const entries = transcript.entries.filter((entry) => (entry.at ?? -Infinity) >= opened);
  const asked = entries.findLastIndex(({ kind }) => kind === "U" || kind === "Q");
  if (!entries.slice(asked + 1).some(({ kind }) => kind === "A")) return "it wrote nothing there after the owner's last message";
  const said = wordsOf(entries.flatMap(({ kind, text }) => (kind === "A" ? [text] : [])).join("\n"));
  const answer = [...wordsOf(await readFile(file, "utf8"))];
  return answer.filter((word) => said.has(word)).length < answer.length * ANSWER_SHARE ? "what it wrote there does not hold the answer" : undefined;
};

/**
 * Takes the place of closed lane `lane`'s LANE_CLOSED when it continued a lane and opened no pull request: tells the
 * lead only of an answer that is missing, or that cannot be read. False for any other lane, whose close is announced.
 */
export const endContinuation = async (deps: Pick<FlowDeps, "config" | "ops">, lane: Lane, push: Push): Promise<boolean> => {
  const file = endedOn(deps, lane);
  if (file === undefined) return false;
  let why: string | undefined;
  try { why = await answerMissing(deps, lane, file); } catch (e) { why = `its answer could not be checked (${errLine(e)})`; }
  if (why === undefined) console.log(`LANE_CONTINUATION_ENDED ${lane.key} answered in its conversation`);
  else {
    await push(`LANE_ANSWER_MISSING ${lane.key} closed on an answer with no pull request and ${why}: read ${file} and tell the owner the answer`,
      `answer-missing:${lane.key}`, laneMeta(lane));
  }
  return true;
};

/** Whether `lane` closed on a pull request whose result the supervisor posts in its conversation, not on its task. */
const endsInConversation = (lane: Lane): boolean =>
  postsInConversation(lane) && !handedOver(lane) && statusOf(lane) === "closed" && !cancellationOf(lane) && Boolean(lane.claim?.pulls?.length);

/** Whether the result of `lane`, closed a moment ago, is still to come in its conversation. */
export const resultPending = (stateDir: string, lane: Lane, now: number): boolean => {
  const closed = Date.parse(lane.closedAt ?? lane.openedAt);
  return endsInConversation(lane) && now - closed < RESULT_WAIT_MS && !conversationPosts(stateDir, lane.key).some(({ at }) => at >= closed);
};

/**
 * Posts the results their lanes' closes could not: a pull request the supervisor does not merge may merge after the
 * lane closed, and a merge or a conversation may have been unreadable then. Looks at the lanes closed within
 * LATE_MERGE_MS whose last claim has no merge posted since; a post that fails again is told to the lead once.
 */
export const postLateResults = async (deps: FlowDeps, push: Push): Promise<void> => {
  const { stateDir } = deps.config;
  for (const lane of await deps.registry.list()) {
    if (!endsInConversation(lane) || deps.clock.now() - Date.parse(lane.closedAt ?? lane.openedAt) >= LATE_MERGE_MS) continue;
    const claimed = Date.parse(lane.claim?.at ?? lane.openedAt);
    let lines: readonly string[];
    try {
      if (conversationPosts(stateDir, lane.key).some(({ fact, at }) => fact.startsWith("merged:") && at >= claimed)) continue;
      lines = (await finishClosedTask(deps, lane))?.lines ?? [];
    } catch (e) { lines = [resultNotPostedLine(lane, errLine(e))]; }
    for (const line of lines) {
      const id = resultNotPostedId(lane, line);
      if (id) await push(line, id, laneMeta(lane));
    }
  }
};
