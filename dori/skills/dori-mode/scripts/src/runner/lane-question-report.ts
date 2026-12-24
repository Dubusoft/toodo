import { oneLine } from "../line-text.ts";
import { ASK_SCREEN_LINES, askingLine, questionKey, REPORTED_QUESTION, sandboxOutsidePrompt, screenQuestion } from "../ask-user.ts";
import type { ChatFormItem } from "../../../../../../src/lib/api.ts";
import { readScreen, type Pane } from "../panes.ts";
import { sessionRuntime } from "../runtime/index.ts";
import type { RunnerClient } from "./client.ts";
import {
  DECISION_OPTIONS_MIN, LANE_QUESTION_TOOL_DOC, serializeDecisionText, serializeQuestionsText, toolQuestionChoices, toolQuestionItems,
} from "./decision-text.ts";
import type { LaneRecord, RunnerLanes, RunnerLanesDeps } from "./lanes.ts";
import type { OmoQuestion, OmoWatch } from "./omo-watch.ts";

/**
 * How a runner reports its lanes' questions (runner/lanes.ts `RunnerLanes`): the omo question tool calls the activity
 * pass samples go out as `lane.report` question reports, and the on-screen prompts `askTick` reads go out as
 * `lane.asking`. The lane records and the samples are the lanes' own state; these functions read and write them only
 * through the context `RunnerLanes` passes in.
 */

/** The QUESTIONS v1 report of a question tool call's form items. */
const formReport = (items: readonly ChatFormItem[]): string => serializeQuestionsText({ doc: LANE_QUESTION_TOOL_DOC, items });

/**
 * One question's report: DECISION v2 from the lane question tool, or, when it has too few options to choose from, a
 * QUESTIONS v1 form of that one question for the owner to answer in his own words. Only a question no form can hold
 * (toolQuestionItems) is reported as its bare text, which supervision journals for the lead.
 */
const questionReport = (question: OmoQuestion): string => {
  if (question.options.length >= DECISION_OPTIONS_MIN) return serializeDecisionText(toolQuestionChoices(question));
  const items = toolQuestionItems([question]);
  return items ? formReport(items) : question.question;
};

/**
 * The one report of a question tool call (QUESTIONS v1): several questions, or one with too few options to choose from,
 * as one form. Undefined when the call is one question with options (DECISION v2) or cannot be one form
 * (toolQuestionItems): then each question is reported on its own.
 */
const callReport = (questions: readonly OmoQuestion[]): string | undefined => {
  const items = toolQuestionItems(questions);
  return items && formReport(items);
};

/** How much of a never-shown call's first question its blocked report quotes. */
const UNPOSTED_QUESTION_MAX = 120;

/**
 * The blocked report of question call `questions` of lane `key` that omo never showed as an open question, as another
 * question call was open at the same time: it got no owner form, so the lead must have it asked again.
 */
const unpostedReport = (key: string, questions: readonly OmoQuestion[]): string => {
  const first = oneLine(questions[0]?.question ?? "", UNPOSTED_QUESTION_MAX);
  return `LANE_QUESTION_NOT_SHOWN a question tool call of the lane (${questions.length} question(s), first: "${first}") `
    + "started but omo never showed it as an open question, because another question call was open at the same time; "
    + "it got no owner form and times out unanswered. Next: tell the lane with "
    + `dori lane send ${key} to ask those questions again in one ask_user_question call after the open one is answered, `
    + "or ask the owner yourself.";
};

/**
 * Pin the sessions of live lanes for questions even without an activity subscriber. A lane is live while the lead's
 * notice is "working" or "not-done" (back at work after an objection); a paused, done-claimed, verified or closed
 * lane is not watched. Only sending lines needs hub opt-in. Each session id newly resolved for a lane goes out once
 * as a journaled `lane.progress` `omoSession`, so the supervisor's registry names the session the lane runs.
 */
export const laneActivityPass = (deps: {
  readonly watch: Pick<OmoWatch, "activity" | "release" | "questions" | "takeClosed" | "takeUnposted">;
  readonly client: Pick<RunnerClient, "activity" | "connected">;
  readonly lanes: Pick<RunnerLanes, "records" | "activitySessions" | "sampleQuestions">;
  readonly publish: RunnerLanesDeps["publish"];
  readonly now: () => number;
  readonly signal: AbortSignal;
}) => {
  const sessions = new Map<string, { readonly id: string; readonly tokenHash: string }>();
  const sent = new Map<string, string>();
  /** The session id last published per lane: a lane paused and resumed on the same session is not published again. */
  const published = new Map<string, string>();
  let sender: RunnerClient["activity"];
  let checkAt = -Infinity;
  let resolving = false;
  const drop = (key: string, id: string) => {
    sessions.delete(key);
    sent.delete(key);
    deps.lanes.sampleQuestions(key);
    deps.watch.release(id);
  };
  const sample = (record: LaneRecord, id: string) => {
    const item = deps.watch.activity(id);
    deps.lanes.sampleQuestions(record.key, {
      id, record, calls: deps.watch.questions(id), closed: deps.watch.takeClosed(id), unposted: deps.watch.takeUnposted(id),
    });
    return item;
  };
  return async () => {
    const send = deps.client.activity;
    if (send !== sender) sent.clear();
    sender = send;
    const records = deps.lanes.records();
    const live = (record: LaneRecord) => {
      const status = record.notice?.status ?? "working";
      return status === "working" || status === "not-done";
    };
    for (const [key, { id, tokenHash }] of sessions) {
      const record = records[key];
      if (!record || !live(record) || record.tokenHash !== tokenHash) {
        drop(key, id);
        continue;
      }
      const item = sample(record, id);
      if (!send || !item) continue;
      const line = JSON.stringify([item.doing, item.text, item.step]);
      if (sent.get(key) !== line && send({ key, ...item })) sent.set(key, line);
    }
    if (resolving) return;
    const active = Object.values(records).filter(live);
    if (!active.length || (deps.now() < checkAt && active.every(({ key }) => sessions.has(key)))) return;
    resolving = true;
    try {
      const found = await deps.lanes.activitySessions(active);
      if (deps.signal.aborted) return;
      checkAt = deps.now() + 10_000;
      const current = deps.lanes.records();
      for (const key of published.keys()) if (!current[key]) published.delete(key);
      for (const { key, tokenHash } of active) {
        const record = current[key];
        if (!record || record.tokenHash !== tokenHash || !live(record)) continue;
        const id = found.get(key);
        const previous = sessions.get(key)?.id;
        if (previous === id) continue;
        if (previous) drop(key, previous);
        if (id) {
          sessions.set(key, { id, tokenHash });
          sample(record, id);
          if (published.get(key) !== id) {
            deps.publish("lane.progress", { key, omoSession: id });
            published.set(key, id);
          }
        }
      }
    } finally {
      resolving = false;
    }
  };
};

export type QuestionSample = {
  readonly id: string;
  readonly record: LaneRecord;
  readonly calls: ReturnType<OmoWatch["questions"]>;
  /** The question calls that closed since the last sample of this session (`OmoWatch.takeClosed`). */
  readonly closed?: ReturnType<OmoWatch["takeClosed"]>;
  /** The question calls omo never showed as open since the last sample of this session (`OmoWatch.takeUnposted`). */
  readonly unposted?: ReturnType<OmoWatch["takeUnposted"]>;
};

/**
 * What the question reporting reads and writes of the lanes: the runner's deps, the question samples by lane key (kept
 * by `RunnerLanes` between activity ticks), the lane records with their write-back, and the fingerprint hash.
 */
export type LaneQuestionContext = {
  readonly deps: Pick<RunnerLanesDeps, "run" | "publish">;
  readonly samples: Map<string, QuestionSample>;
  readonly records: () => Record<string, LaneRecord>;
  readonly update: (key: string, change: (record: LaneRecord) => LaneRecord) => void;
  readonly hash: (text: string) => string;
};

/** What `askTick` needs beyond the question context: the lanes' pane lookup, their turn notes and the sandbox test. */
export type AskTickContext = LaneQuestionContext & {
  readonly currentPane: (record: LaneRecord, panes?: readonly Pane[], knownInstance?: string) => Promise<Pane | undefined>;
  readonly noteTurn: (record: LaneRecord, pane: Pane, screen?: string) => Promise<void>;
  readonly sandboxed: (record: LaneRecord) => boolean;
};

/**
 * Keep the live map between samples: a screen read or a send can race the next activity tick. Each call omo never
 * showed (`unposted`) goes out once as a `blocked` report for the lead, which no restart or later sample repeats.
 */
export function sampleQuestions(ctx: LaneQuestionContext, key: string, sample?: QuestionSample): void {
  if (!sample) {
    ctx.samples.delete(key);
    return;
  }
  ctx.samples.set(key, sample);
  const { record, calls, id } = sample;
  const reported = new Set(record.reportedQuestions);
  // A reported call that closed in omo (Esc, an answer in the terminal or over RPC) closes the owner's form too; the
  // supervisor leaves a form alone once the owner answered it.
  for (const [call, questions] of sample.closed ?? []) {
    if (questions.some((_, index) => reported.has(ctx.hash(JSON.stringify([id, call, index]))))) {
      ctx.deps.publish("lane.progress", { key, questionClosed: questions.map((q) => q.question) });
    }
  }
  if (record.webManual) return;
  const publish = (text: string, fingerprints: readonly string[], kind: "question" | "blocked" = "question") => {
    ctx.deps.publish("lane.report", { key, kind, text });
    for (const fingerprint of fingerprints) reported.add(fingerprint);
    ctx.update(key, (r) => ({ ...r, reportedQuestions: [...reported] }));
  };
  for (const [call, questions] of sample.unposted ?? []) {
    const fingerprint = ctx.hash(JSON.stringify([id, call, "unposted"]));
    if (!reported.has(fingerprint)) publish(unpostedReport(key, questions), [fingerprint], "blocked");
  }
  if (!calls.size) return;
  for (const [call, questions] of calls) {
    // Fingerprints stay per question, so a call an older runner reported question by question is not reported again.
    const fingerprints = questions.map((_, index) => ctx.hash(JSON.stringify([id, call, index])));
    const whole = callReport(questions);
    if (whole !== undefined) {
      if (!fingerprints.some((f) => reported.has(f))) publish(whole, fingerprints);
      continue;
    }
    for (const [index, question] of questions.entries()) {
      const fingerprint = fingerprints[index] as string;
      if (!reported.has(fingerprint)) publish(questionReport(question), [fingerprint]);
    }
  }
  if (!record.lastAsk) markToolAsk(ctx, key);
}

export function markToolAsk(ctx: Pick<LaneQuestionContext, "deps" | "update">, key: string, seen = ""): void {
  ctx.deps.publish("lane.asking", { key, text: REPORTED_QUESTION });
  ctx.update(key, (r) => ({ ...r, lastAsk: `tool:${seen}` }));
}

export function toolAsking(samples: ReadonlyMap<string, QuestionSample>, record: LaneRecord): boolean {
  const sample = samples.get(record.key);
  return !record.webManual && sample !== undefined && sample.record.tokenHash === record.tokenHash && sample.calls.size > 0;
}

/** The body of `RunnerLanes.askTick` (its doc comment says what a pass does). */
export async function askTick(ctx: AskTickContext, panes?: readonly Pane[], instance?: string): Promise<string[]> {
  const asked: string[] = [];
  for (const initial of Object.values(ctx.records())) {
    const pane = await ctx.currentPane(initial, panes, instance);
    if (!pane) continue;
    const screen = await readScreen(ctx.deps.run, initial.pane, ASK_SCREEN_LINES).catch(() => "");
    await ctx.noteTurn(initial, pane, screen);
    if (!screen.trim()) continue;
    const record = ctx.records()[initial.key];
    if (!record || record.tokenHash !== initial.tokenHash) continue;
    const q = screenQuestion(screen);
    const seen = q ? questionKey(q) : undefined;
    // The mirror has no replay. Keep a reported dialog or widget quiet across a restart until it leaves the
    // screen. Selection lists (including permission prompts) still need their usual answer.
    const tool = record.lastAsk?.startsWith("tool:");
    if (q?.selected === undefined && (toolAsking(ctx.samples, record)
      || (seen && (record.lastAsk === "tool:" || record.lastAsk === `tool:${seen}`)))) {
      if (!tool) markToolAsk(ctx, record.key, seen);
      else if (seen && record.lastAsk !== `tool:${seen}`) {
        ctx.update(record.key, (r) => ({ ...r, lastAsk: `tool:${seen}` }));
      }
      continue;
    }
    if (seen === record.lastAsk) continue;
    const published = record.lastAsk && !record.lastAsk.startsWith("auto:");
    if (q && seen && !record.webManual && record.lastAsk !== `auto:${seen}` && ctx.sandboxed(record) && sandboxOutsidePrompt(q)
      && await sessionRuntime(ctx.deps.run).key(record.pane, "enter").catch(() => false)) {
      if (published) ctx.deps.publish("lane.progress", { key: record.key, askingCleared: true });
      ctx.update(record.key, (r) => ({ ...r, lastAsk: `auto:${seen}` }));
      continue;
    }
    if (q) { ctx.deps.publish("lane.asking", { key: record.key, text: askingLine(record.key, q) }); asked.push(record.key); }
    else if (published) ctx.deps.publish("lane.progress", { key: record.key, askingCleared: true });
    ctx.update(record.key, ({ lastAsk: _was, ...rest }) => (seen ? { ...rest, lastAsk: seen } : rest));
  }
  return asked;
}
