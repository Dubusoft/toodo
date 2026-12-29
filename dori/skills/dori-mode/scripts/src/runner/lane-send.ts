import { createHash } from "node:crypto";

import { answerSteps, ASK_SCREEN_LINES, questionKey, reviewShown, screenQuestion, type ScreenAnswer } from "../ask-user.ts";
import { omoSessionsDir } from "../config.ts";
import { callLane } from "../lane-commands.ts";
import { readScreen, sendGuarded, sendVerified } from "../panes.ts";
import type { Runner } from "../run.ts";
import { sessionRuntime } from "../runtime/index.ts";
import { resolveLaneSession } from "../lane-sessions.ts";
import { procTable, type Proc as PsProc } from "../session-id.ts";
import { omoCommandIndex } from "./lane-launch.ts";
import { markToolAsk, toolAsking, type LaneQuestionContext } from "./lane-question-report.ts";
import type { Effect, LaneRecord, RunnerLanesDeps } from "./lanes.ts";
import { omoSendKey, omoThreadSend } from "./omo-send.ts";
import type { OmoAnswer } from "./omo-watch.ts";

/**
 * How a runner delivers text to its lanes (runner/lanes.ts `RunnerLanes`): `lane.send` over omo thread RPC (on win32,
 * through the session's terminal endpoint) or typed into the lane's pane, an owner's answer closed in omo's question
 * call, and `lane.answer`'s keys for the prompt the lane's screen shows. The lane records and the question samples stay the lanes' own state, read and written only
 * through the context `RunnerLanes` passes in.
 */

/**
 * The owner's answer to a lane's question tool call that a `lane.send` carries: the call's questions and the labels,
 * or with `cancelled` the owner's dismissal of the call, which settles it unanswered as Esc does in the terminal.
 */
export type LaneQuestionAnswer = {
  readonly questions: readonly string[]; readonly answers: OmoAnswer["answers"]; readonly cancelled?: true;
};

/** Whether omo lane sends go through omo (thread RPC, or the endpoint on win32): on unless `DORI_LANE_SEND_RPC` is off. */
export const laneSendRpc = (env: Readonly<Record<string, string | undefined>>): boolean => env.DORI_LANE_SEND_RPC !== "off";

/**
 * The waits of `answer`: before each step after the first (omo drew what a key opened within 200 ms in every measured
 * case), and before each read-back of the screen until the prompt is gone; about four seconds in all.
 */
const ANSWER_STEP_MS = 250;
const ANSWER_CHECK_MS = [250, 250, 500, 1000, 2000] as const;

/** `RUNNER_WEB_MANUAL <key> ...`: what the runner answers an automated `send`, `pause` or `resume` of a web-manual lane. */
export const webManualRefusal = (key: string, what: string): string => `RUNNER_WEB_MANUAL ${key} is driven by its owner from the web app; ${what} refused`;

/**
 * What delivery reads and writes of the lanes: the runner's deps, the question context (samples, records and their
 * write-back), the lane record by key (throwing `RUNNER_LANE_UNKNOWN`) and the pane check (throwing
 * `RUNNER_LANE_ABSENT`).
 */
export type LaneSendContext = LaneQuestionContext & {
  readonly deps: Pick<RunnerLanesDeps, "run" | "clock" | "callLane" | "policy" | "publish" | "sendRpc" | "sessionsDir" | "platform" | "respond" | "steer" | "log" | "home">;
  readonly record: (key: string) => LaneRecord;
  readonly requirePane: (record: LaneRecord) => Promise<void>;
};

/** The options of `RunnerLanes.send`. */
export type LaneSendOptions = {
  readonly mode?: "verified" | "guarded"; readonly refuseWhileAsking?: boolean; readonly messageId?: string;
  readonly answer?: LaneQuestionAnswer;
  /** The owner wrote the text in the lane's conversation: a web-manual lane takes it. */
  readonly owner?: true;
  /** The text may name a command of the lane's omo, which then runs instead of a message going. */
  readonly command?: true;
};

/**
 * Runs `text` as a command of the lane's omo, through the bridge in its process (lane-commands.ts). Undefined when it
 * names none there, or when the lane has no such bridge: the text then goes as a message.
 */
async function runCommand(ctx: LaneSendContext, key: string, text: string, messageId: string): Promise<Effect<"lane.send"> | undefined> {
  // Repeated under the same id, the command does not run again.
  const id = createHash("sha256").update(messageId).digest("hex").slice(0, 32);
  const result = await (ctx.deps.callLane ?? callLane)(ctx.deps, key, id, { run: text });
  const refuse = (why: string): Effect<"lane.send"> =>
    ({ detail: `command refused: ${why}`, result: { delivery: "failed", refusal: `RUNNER_LANE_COMMAND ${key} not run: ${why}` } });
  switch (result.kind) {
    case "absent": return undefined;
    case "unanswered": return refuse("the lane's omo did not take the command");
    case "lost": return { detail: "command unconfirmed", result: { delivery: "unconfirmed" } };
    case "reply": {
      const { reply } = result;
      if ("run" in reply) return { detail: `command ${reply.run.outcome}`, result: { delivery: "delivered", command: reply.run } };
      return "error" in reply ? refuse(reply.error) : undefined;
    }
  }
}

export function requiresRpc(deps: Pick<RunnerLanesDeps, "policy" | "sendRpc">, record: LaneRecord): boolean {
  const argv = deps.policy.agents[record.profile];
  // An adopted lane or a removed profile cannot prove that typing is safe.
  return deps.sendRpc !== false && (!argv?.length || omoCommandIndex(argv) >= 0);
}

/**
 * The omo session of a lane whose pane is current: the one the agent below the pane's shell has open now, also after
 * its terminal switched sessions (lane-sessions.ts resolveLaneSession). On Windows, which has no `ps`, that tree comes
 * from Win32_Process, and the session file written since this launch is the fallback when the agent's command line
 * names no session (session-id.ts resolvePaneSession). "" when none is found.
 */
export async function laneSession(
  deps: Pick<RunnerLanesDeps, "sessionsDir" | "platform" | "home">, record: LaneRecord, run: Runner, table: readonly PsProc[],
): Promise<string> {
  const { home } = deps;
  const paneDeps = { run, sessionsDir: deps.sessionsDir ?? omoSessionsDir(), platform: deps.platform ?? process.platform, ...(home ? { home } : {}) };
  return (await resolveLaneSession(record, table, paneDeps)).id;
}

/**
 * Delivers `text` to the lane's omo session. omo refuses `omo thread` on win32, so there the OmoWatch's endpoint steer
 * takes it (`deps.steer`), under the same key so a retry deduplicates; elsewhere it is `omo thread send`.
 */
export async function sendRpc(ctx: LaneSendContext, record: LaneRecord, text: string, messageId?: string, refuseWhileAsking?: boolean) {
  const { run } = ctx.deps;
  const platform = ctx.deps.platform ?? process.platform;
  const session = await laneSession(ctx.deps, record, run, await procTable(run, platform));
  // A question can start while the process table and session files are being read.
  if (refuseWhileAsking && toolAsking(ctx.samples, record)) return { kind: "asking" as const };
  if (!session) return { kind: "unavailable" as const, reason: "no omo session" };
  const key = omoSendKey(record.key, text, messageId);
  if (platform !== "win32") return omoThreadSend(run, { session, cwd: record.cwd, text, key });
  return ctx.deps.steer ? ctx.deps.steer(session, text, key) : { kind: "unavailable" as const, reason: "no omo watch" };
}

/** The body of `RunnerLanes.send` (its doc comment says how a message is delivered). */
export async function send(ctx: LaneSendContext, key: string, text: string, verify: boolean, opts: LaneSendOptions): Promise<Effect<"lane.send">> {
  const record = ctx.record(key);
  if (record.webManual && !opts.owner) return { detail: "refused web-manual", result: { delivery: "failed", refusal: webManualRefusal(key, "typing") } };
  const asking = (): Effect<"lane.send"> => ({
    detail: "refused asking", result: { delivery: "failed", refusal: `RUNNER_LANE_ASKING ${key} shows a question prompt; not typed` },
  });
  if (opts.refuseWhileAsking && (record.lastAsk || toolAsking(ctx.samples, record))) return asking();
  // A dismissal settles the call unanswered and carries no words, so the text still follows it: the lane learns why the
  // question closed and confirms it.
  if (opts.answer && await answerQuestion(ctx, record, text, opts.answer) && !opts.answer.cancelled) {
    return { detail: "answered in omo", result: { delivery: "delivered" } };
  }
  await ctx.requirePane(record);
  if (opts.answer && !opts.answer.cancelled && await answerOnScreen(ctx, record, opts.answer)) {
    return { detail: "answered on screen", result: { delivery: "delivered", answeredOnScreen: true } };
  }
  if (opts.command && opts.messageId !== undefined) {
    const ran = await runCommand(ctx, key, text, opts.messageId);
    if (ran) return ran;
  }
  if (requiresRpc(ctx.deps, record)) {
    const sent = ctx.deps.sendRpc === false ? undefined : await sendRpc(ctx, record, text, opts.messageId, opts.refuseWhileAsking);
    if (sent?.kind === "asking") return asking();
    if (sent?.kind === "delivered") return { detail: `sent rpc ${sent.delivery}${sent.deduplicated ? " deduplicated" : ""}`, result: { delivery: "delivered" } };
    const why = sent ? `rpc unavailable: ${sent.reason}` : "rpc off on this runner";
    const next = sent ? "check the lane's omo session and retry over RPC" : "enable DORI_LANE_SEND_RPC on the runner and retry";
    return { detail: `refused rpc-only; ${why}`, result: { delivery: "failed", refusal: `RUNNER_LANE_RPC_ONLY ${key} not typed: ${why}; ${next}` } };
  }
  if (opts.refuseWhileAsking && toolAsking(ctx.samples, record)) return asking();
  let refusal: string | undefined;
  const delivery = opts.mode === "guarded"
    ? await sendGuarded(ctx.deps.run, record.pane, text)
    : await sendVerified(ctx.deps.run, ctx.deps.clock, record.pane, text, verify, (why) => { refusal = why; });
  if (delivery === "failed") throw new Error(`RUNNER_LANE_SEND_FAILED ${key}${refusal ? `: ${refusal}` : ""}`);
  return { detail: `sent ${delivery}`, result: { delivery } };
}

/**
 * The lane's open question call that asks exactly `questions` (same texts, same order), in the session the activity
 * pass last sampled for this launch.
 */
export function openQuestionCall(
  samples: LaneSendContext["samples"], record: LaneRecord, questions: readonly string[],
): { readonly session: string; readonly call: string } | undefined {
  const sample = samples.get(record.key);
  if (sample?.record.tokenHash !== record.tokenHash) return undefined;
  for (const [call, asked] of sample.calls) {
    if (asked.length === questions.length && asked.every((q, i) => q.question === questions[i])) {
      return { session: sample.id, call };
    }
  }
  return undefined;
}

/**
 * Closes the lane's open question call that asks `answer.questions` (`openQuestionCall`), with the chosen labels and
 * `text` as the comment, or dismisses it for an answer that is `cancelled`. False, logged, when no call matches, there
 * is no omo watch, or omo refused the answer or could not be reached: the caller steers.
 */
async function answerQuestion(ctx: LaneSendContext, record: LaneRecord, text: string, answer: LaneQuestionAnswer): Promise<boolean> {
  const log = ctx.deps.log ?? console.log;
  const open = openQuestionCall(ctx.samples, record, answer.questions);
  if (!open || !ctx.deps.respond) {
    log(`LANE_QUESTION_ANSWER_STEERED ${record.key} -: ${ctx.deps.respond ? "no open question call matches" : "no omo watch"}`);
    return false;
  }
  const { session, call } = open;
  const response = answer.cancelled ? { cancelled: true as const } : { answers: answer.answers, comment: text };
  const result = await ctx.deps.respond(session, call, response);
  if (result.ok) log(`LANE_QUESTION_ANSWERED ${record.key} ${call}: ${answer.cancelled ? "dismissed" : "closed"} in omo`);
  else log(`LANE_QUESTION_ANSWER_STEERED ${record.key} ${call}: omo answer failed (${result.reason})`);
  return result.ok;
}

/** Whitespace runs folded to one space and trimmed, as the screen parser cleans what it reads. */
const normalized = (s: string): string => s.replace(/\s+/g, " ").trim();

/** How many times a question's screen is read while it comes back empty, and how long apart. */
const SCREEN_READ_TRIES = 3;
const SCREEN_READ_RETRY_MS = 1_000;

/**
 * The bottom of the lane's screen for a question prompt. A live pane always shows something (omo's editor and status
 * bar), so an empty read is a failed one: hc timed out or errored, as it does while its core is busy. That read is
 * tried again, up to SCREEN_READ_TRIES times, so a slow hc is never taken for a screen with no prompt; a read that stays
 * empty returns "".
 */
async function readQuestionScreen(ctx: LaneSendContext, record: LaneRecord): Promise<string> {
  for (let tries = 1; ; tries++) {
    const screen = await readScreen(ctx.deps.run, record.pane, ASK_SCREEN_LINES).catch(() => "");
    if (screen.trim() || tries >= SCREEN_READ_TRIES) return screen;
    await ctx.deps.clock.sleep(SCREEN_READ_RETRY_MS);
  }
}

/**
 * Keys the owner's answer into the lane's on-screen question when omo's question call did not take it: each question
 * in order, by its option's digit through `answer`, only while the screen shows that same question (its text, the
 * chosen label among its options, and for the first the number of questions pending). omo refuses to answer a
 * waiting question over its endpoint on every platform; the text the caller steers next does close it, but as a typed
 * message rather than the chosen options, so the screen is the one path that gives the question the owner's choice.
 * Only a single label per question is keyed: an answer in the owner's own words, several labels or a missing item is
 * never typed on screen. False when nothing was pressed because the screen does not show the question (logged unless
 * it shows no prompt at all, the usual case of an answer whose question already closed) or could not be read
 * (readQuestionScreen, logged), or, logged, when it stopped after pressing (a partial answer); the caller then
 * delivers the text as before.
 */
async function answerOnScreen(ctx: LaneSendContext, record: LaneRecord, reply: LaneQuestionAnswer): Promise<boolean> {
  const log = ctx.deps.log ?? console.log;
  const skip = (why: string): false => { log(`LANE_QUESTION_SCREEN_SKIPPED ${record.key}: ${why}`); return false; };
  const labels: string[] = [];
  for (const [i] of reply.questions.entries()) {
    const selected = reply.answers[`q${i + 1}`]?.selected;
    const label = selected?.length === 1 ? selected[0] : undefined;
    if (label === undefined) return skip(`the answer has no single label for question ${i + 1}`);
    labels.push(normalized(label));
  }
  if (!labels.length) return skip("the answer has no questions");
  for (const [i, asked] of reply.questions.entries()) {
    const why = (detail: string): false => i === 0
      ? skip(detail)
      : (log(`LANE_QUESTION_SCREEN_PARTIAL ${record.key}: ${detail} after ${i} question(s) keyed`), false);
    const screen = await readQuestionScreen(ctx, record);
    if (!screen.trim()) return why("the lane's screen could not be read");
    const q = screenQuestion(screen);
    if (!q) return i === 0 ? false : why("the lane's screen shows no prompt");
    // A selection list (permission, select, confirm) is no question call, whatever its title says.
    if (q.selected !== undefined) return why("the lane's screen shows a selection list, no question");
    const option = q.options.map(normalized).indexOf(labels[i] ?? "");
    if (normalized(q.question) !== normalized(asked) || option < 0 || (i === 0 && q.pending !== reply.questions.length)) {
      return why("the lane's screen shows another prompt");
    }
    const keyed = await answer(ctx, record.key, { question: questionKey(q), option });
    if (keyed.result.outcome !== "answered") return why(`question ${i + 1} not keyed: ${keyed.detail}`);
  }
  log(`LANE_QUESTION_ANSWERED_ON_SCREEN ${record.key}: ${labels.length} question(s) keyed`);
  return true;
}

/** The body of `RunnerLanes.answer` (its doc comment says how a prompt is answered). */
export async function answer(
  ctx: LaneSendContext, key: string, body: { readonly question?: string; readonly option?: number; readonly text?: string; readonly owner?: true },
): Promise<Effect<"lane.answer">> {
  const record = ctx.record(key);
  const refuse = (outcome: "stale" | "invalid" | "failed", detail: string): Effect<"lane.answer"> =>
    ({ detail: `answer ${outcome}: ${detail}`, result: { outcome, detail } });
  if (record.webManual && !body.owner) return refuse("invalid", webManualRefusal(key, "answering"));
  if ((body.option === undefined) === (body.text === undefined)) return refuse("invalid", "give exactly one of an option and a text");
  // A text is typed into the prompt's one-line field, where a line break would submit it early.
  const text = body.text?.replace(/\s+/g, " ").trim();
  if (text === "") return refuse("invalid", "the text is empty");
  const answer: ScreenAnswer = text === undefined ? { option: body.option ?? 0 } : { text };
  await ctx.requirePane(record);
  const { run, clock } = ctx.deps;
  const read = () => readScreen(run, record.pane, ASK_SCREEN_LINES).catch(() => "");
  const screen = await readQuestionScreen(ctx, record);
  if (!screen.trim()) return refuse("failed", "the lane's screen could not be read");
  const q = screenQuestion(screen);
  if (!q) return refuse("stale", "the lane's screen shows no prompt");
  const asked = questionKey(q);
  if (body.question !== undefined && body.question !== asked) return refuse("stale", "the lane's screen shows another prompt");
  const steps = answerSteps(q, answer);
  if (typeof steps === "string") return refuse("invalid", steps);
  const runtime = sessionRuntime(run);
  for (const [i, step] of steps.entries()) {
    if (i > 0) await clock.sleep(ANSWER_STEP_MS);
    if ("keys" in step) {
      const [first, ...more] = step.keys;
      if (first !== undefined && !(await runtime.key(record.pane, first, ...more))) return refuse("failed", `the pane refused the keys ${step.keys.join(" ")}`);
    } else if (!(await runtime.sendText(record.pane, step.text, { force: true }))) {
      // hc refuses a plain send while the terminal is blocked on the prompt; `force` types into its own-answer field.
      return refuse("failed", "the pane refused the text");
    }
  }
  let submitted = false;
  for (const wait of ANSWER_CHECK_MS) {
    await clock.sleep(wait);
    const screen = await read();
    if (!screen.trim()) continue;
    // A batch's last answer and an own answer stop on the review page, which Enter submits; pressed once only.
    if (reviewShown(screen)) {
      if (!submitted && await runtime.key(record.pane, "enter")) submitted = true;
      continue;
    }
    const now = screenQuestion(screen);
    if (now && questionKey(now) === asked) continue;
    // As askTick forgets a prompt that left the screen: a published one is cleared for the supervisor too.
    if (toolAsking(ctx.samples, record)) {
      markToolAsk(ctx, key);
      return { detail: "answered prompt", result: { outcome: "answered" } };
    }
    const lastAsk = ctx.record(key).lastAsk;
    if (lastAsk && !lastAsk.startsWith("auto:")) ctx.deps.publish("lane.progress", { key, askingCleared: true });
    ctx.update(key, ({ lastAsk: _was, ...rest }) => rest);
    return { detail: `answered ${"option" in answer ? `option ${answer.option + 1}` : "with text"}`, result: { outcome: "answered" } };
  }
  return refuse("failed", "the prompt still shows after the keys");
}
