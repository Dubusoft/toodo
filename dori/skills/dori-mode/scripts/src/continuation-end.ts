/**
 * How a lane that continues a closed one for the owner (lane-continue.ts) ends. After its done claim it stays open for
 * a while for the owner's next message (heldUntil). When its last claim bound no pull request, its answer is the
 * message it wrote in its conversation, where the owner reads it, so the lead owes no report of it: its claim and close
 * are not announced and open no report obligation (lane-outcomes.ts). Only an answer that is not there reaches the
 * lead, once, as LANE_ANSWER_MISSING. One that merged a pull request is announced as any lane is, and the supervisor
 * posts its result in its conversation (conversation-posts.ts), which is its report.
 */
import { existsSync } from "node:fs";
import { readFile } from "node:fs/promises";

import { conversationPosts, postsInConversation } from "./conversation-posts.ts";
import { cancellationOf, laneMeta, receiptPath } from "./done-close.ts";
import { finishClosedTask } from "./done-finish.ts";
import type { FlowDeps } from "./done-flow.ts";
import { laneReportFile } from "./lane-files.ts";
import { pendingReported, publishedUnreported, recordReported } from "./lane-outcomes.ts";
import { errLine } from "./line-text.ts";
import { type Lane, ownerDriven, statusOf } from "./registry.ts";
import { laneTranscript } from "./session-transcript.ts";
import { doneRepos } from "./signals.ts";
import type { EventMeta } from "./supervise-journal.ts";

type Push = (line: string, id: string, meta: EventMeta) => Promise<unknown>;

/** How long an open obligation waits for the lane's machine to connect before the lead is told without a check. */
const MACHINE_WAIT_MS = 24 * 60 * 60_000;

/**
 * The share of its report's words a lane must have used in the conversation for the answer to be there. An answer in
 * the lane's own words shares about a third or more; the notes it writes while it works share under a tenth.
 */
const ANSWER_SHARE = 0.2;

/** How long after its close the app is told to wait for a lane's result, which the close's follow-up posts in seconds. */
const RESULT_WAIT_MS = 5 * 60_000;

/**
 * Until when (epoch ms) claimed lane `lane` stays open for the owner's next message, counted from its done claim: only
 * a lane that continues a closed one does. It closes later when its pull request is still to merge then, and sooner
 * when its machine has no free slot, its terminal is gone, or its owner ends it.
 */
export const heldUntil = (deps: Pick<FlowDeps, "tunables">, lane: Lane): number | undefined =>
  lane.continues !== undefined && lane.claim && statusOf(lane) === "done-claimed" && !ownerDriven(lane)
    ? Date.parse(lane.claim.at) + deps.tunables.continueHoldMin * 60_000 : undefined;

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
    await push(`LANE_ANSWER_MISSING ${lane.key} closed on an answer with no pull request and ${why}: read ${file} and tell the owner the answer; no dori reported is owed`,
      `answer-missing:${lane.key}`, laneMeta(lane));
  }
  return true;
};

/** Whether `lane` closed on a pull request, whose result the supervisor posts in its conversation. */
const endsInConversation = (lane: Lane): boolean =>
  postsInConversation(lane) && statusOf(lane) === "closed" && !cancellationOf(lane) && Boolean(lane.claim?.pulls?.length);

/** Whether the result of `lane`, closed a moment ago, is still to come in its conversation. */
export const resultPending = (stateDir: string, lane: Lane, now: number): boolean => {
  const closed = Date.parse(lane.closedAt ?? lane.openedAt);
  return endsInConversation(lane) && now - closed < RESULT_WAIT_MS && !conversationPosts(stateDir, lane.key).some(({ at }) => at >= closed);
};

/**
 * Settles the report obligations still open for lanes `endContinuation` covers, which a claim announced before the lane
 * was known to need no pull request, or an older dori, opened. While the lane's machine is not `admitted` (its runner
 * has no admitted connection) the obligation stays open for a later pass, up to MACHINE_WAIT_MS after the close.
 * One open for a lane that merged its pull request is settled by posting the merge in its conversation, as its close does.
 */
export const settleContinuations = async (
  deps: FlowDeps, push: Push, admitted: (machine?: string) => Promise<boolean>,
): Promise<void> => {
  const { stateDir } = deps.config;
  const settled = new Set(pendingReported(stateDir).map((receipt) => receipt.lane));
  for (const { lane: key } of publishedUnreported(stateDir)) {
    if (settled.has(key)) continue;
    const lane = await deps.registry.read(key);
    if (!lane) continue;
    if (endsInConversation(lane)) await finishClosedTask(deps, lane);
    if (endedOn(deps, lane) === undefined) continue;
    if (!(await admitted(lane.machine)) && deps.clock.now() - Date.parse(lane.closedAt ?? lane.openedAt) < MACHINE_WAIT_MS) continue;
    if (await endContinuation(deps, lane, push)) recordReported(stateDir, key, deps.clock.now(), "a continuing lane with no pull request owes no report");
  }
};
