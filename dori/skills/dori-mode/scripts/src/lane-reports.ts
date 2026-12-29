import { mkdirSync } from "node:fs";
import { join } from "node:path";

import { replaceFileAtomic } from "./durable-write.ts";
import { claimDone, type Emit, type FlowDeps, laneMeta, withdrawClaim } from "./done-flow.ts";
import { type Claim, type Lane, statusOf } from "./registry.ts";
import type { EventMeta } from "./supervise-journal.ts";
import { REPORT_KINDS, type ReportKind } from "./runner/report-kinds.ts";
import { LaneFileError } from "./lane-file-contract.ts";
import { type OpenResult, openedLine } from "./owner-decisions.ts";
import { LANE_QUESTION_TOOL_DOC, parseDecisionText, parseRequestText, retiredSecretRequestName } from "./runner/decision-text.ts";
import { type LaneReport, type LaneReportStore, laneGeneration, reportOrder, type ReportRoute, UNFENCED_GENERATION } from "./lane-report-store.ts";
import { oneLine } from "./line-text.ts";
import { type LaneStatusKind, recordLaneMilestone, setPublicStatus } from "./lane-toodo.ts";
import { checkNote, kindStatusText, leakProblems, problemText } from "./owner-post.ts";
import { openLaneMessages } from "./lane-messages.ts";
import { toodoChat, toodoErrorText } from "./messenger/toodo-chat.ts";
import { lifecycleReason, OwnerQuestionRefused, OwnerQuestions, questionServer } from "./owner-questions.ts";
export { REPORT_KINDS, isReportKind, type ReportKind } from "./runner/report-kinds.ts";

/**
 * Structured lane reports (design 3.3): `dori report <key> <kind> --text T [--evidence E]` writes one
 * row, and the supervisor routes each row once and marks it consumed. Nothing is typed into the lead's pane.
 */
/** Longest text or evidence an event carries inline; a longer one, or one of more than INLINE_REPORT_LINES lines, is saved to a file the event points at. */
export const INLINE_REPORT_MAX = 200;
const INLINE_REPORT_LINES = 3;
/** Where full report bodies are saved, under the state directory. */
const REPORT_BODIES_DIR = "reports";
/** Report kinds that set the lane's public status (its task thread's status line and the status panel) to a fixed text. */
const STATUS_KINDS: ReadonlySet<ReportKind> = new Set<ReportKind>(["progress", "milestone", "blocked", "done"]);
/** Report kinds of a conversation lane whose event is engine-only (event-policy.ts `LANE_REPORT * <kind> (c)`). */
const ENGINE_ONLY_C_KINDS: ReadonlySet<ReportKind> = new Set<ReportKind>(["progress", "milestone"]);
/** The word a conversation lane's engine-only report event carries after its kind. */
export const CONVERSATION_TAG = "(c)";

/** Report kinds that say the lane is at work again: one written after its done claim withdraws it (withdrawClaim). */
const WORKING_KINDS: ReadonlySet<ReportKind> = new Set<ReportKind>(["progress", "milestone", "blocked"]);

/**
 * Whether `report` was written after the done claim `claim`: after the done row that made it (rows are routed oldest
 * first, so one routed in the same pass as the claim still counts), else, for a claim made with `dori claim-done`,
 * after the claim's time.
 */
const writtenAfterClaim = (store: LaneReportStore, report: LaneReport, claim: Claim): boolean => {
  // done-flow.ts claimEventId's format, spelled here as at the claim's routing below.
  const event = `done-claim:${report.lane}:${claim.id ?? claim.at}`;
  const done = store.list({ lane: report.lane }).find((r) => r.kind === "done" && r.eventId === event);
  return done ? reportOrder(done, report) < 0 : report.at > Date.parse(claim.at);
};

/**
 * Whether the same words were already routed after `claim`: that row is the one that withdrew it, so `report` is a
 * later repeat and never stands for that withdrawal (withdrawClaim finishes one saved for the same reason).
 */
const routedBefore = (store: LaneReportStore, report: LaneReport, claim: Claim): boolean =>
  store.list({ lane: report.lane }).some((r) => r.id !== report.id && r.consumedAt !== undefined
    && r.kind === report.kind && summary(r.text) === summary(report.text) && writtenAfterClaim(store, r, claim));

const inline = (text: string): boolean => text.trim().split("\n").length <= INLINE_REPORT_LINES && oneLine(text).length <= INLINE_REPORT_MAX;

/**
 * Saves a row whose text or evidence is long or has many lines to `<stateDir>/reports/<row id>.txt`, as written (already
 * redacted), and returns that path; a short one-line row saves nothing and returns undefined. Rewriting is harmless.
 */
const saveReportBody = (stateDir: string, report: LaneReport, always = false): string | undefined => {
  if (!always && inline(report.text) && (!report.evidence || inline(report.evidence))) return undefined;
  const dir = join(stateDir, REPORT_BODIES_DIR);
  mkdirSync(dir, { recursive: true });
  const path = join(dir, `${report.id.replace(/[^\w.-]/g, "_")}.txt`);
  replaceFileAtomic(path, `lane: ${report.lane}\nkind: ${report.kind}\nreport: ${report.id}\nat: ${new Date(report.at).toISOString()}\n\n${report.text}\n${report.evidence ? `\nevidence:\n${report.evidence}\n` : ""}`, 0o600);
  return path;
};

const summary = (text: string): string => { const flat = oneLine(text); return flat.length <= INLINE_REPORT_MAX ? flat : `${flat.slice(0, INLINE_REPORT_MAX)}...`; };

/**
 * The event a routed row becomes: `LANE_REPORT <key> <kind> <text>`, with ` (evidence: E)` when given. With `body` (the
 * file saveReportBody wrote) the text and evidence are cut to INLINE_REPORT_MAX and the event ends ` (full report: <path>)`.
 */
export const reportLine = (report: LaneReport, body?: string, kind = "LANE_REPORT", tag?: string): string =>
  `${kind} ${report.lane} ${report.kind}${tag ? ` ${tag}` : ""} ${summary(report.text)}${report.evidence ? ` (evidence: ${summary(report.evidence)})` : ""}${body ? ` (full report: ${body})` : ""}`;

/** Failed routing passes in a row after which a pending row raises one urgent event (it stays pending and is retried). */
export const POISON_ALERT_AFTER = 3;
const failures = new WeakMap<LaneReportStore, Map<string, number>>();

/** The newest status each lane still owes its public status, by lane key: written after the pass, retried until it lands. */
type PendingStatus = {
  readonly lane: Lane; readonly kind: LaneStatusKind; readonly version: number;
  readonly blockedEventId?: string; readonly resumeVersion?: number;
};
const statuses = new WeakMap<LaneReportStore, Map<string, PendingStatus>>();

/** Queues the status routed row `report` of lane `lane` sets; an older row than the one queued is dropped. */
const queueStatus = (pending: Map<string, PendingStatus>, lane: Lane, report: LaneReport, eventId?: string): void => {
  if (!STATUS_KINDS.has(report.kind)) return;
  if ((pending.get(lane.key)?.version ?? 0) >= report.seq) return;
  const blockedEventId = report.kind === "blocked" ? eventId : undefined;
  pending.set(lane.key, { lane, kind: report.kind as LaneStatusKind, version: report.seq, blockedEventId });
};

type WorkSignals = {
  readonly resolved: (eventId: string) => boolean;
  readonly snapshot: (open: readonly Lane[]) => ReadonlyMap<string, { readonly at: number }>;
};

/** A parked lane may still finish the report tool call and write a closing message. */
const BLOCKED_ACTIVITY_GRACE_MS = 3 * 60_000;

/**
 * Restore Working only for the blocker still on display. A real report in this pass always takes precedence:
 * the synthetic update has sequence zero so even the first report can replace it on a retry.
 */
const queueResumedLanes = async (deps: FlowDeps, store: LaneReportStore, signals: WorkSignals): Promise<void> => {
  const pending = statuses.get(store);
  if (!pending) return;
  const open = await deps.registry.open();
  const activities = signals.snapshot(open);
  for (const lane of open) {
    const held = lane.publicStatus;
    if (statusOf(lane) !== "working" || held?.kind !== "blocked" || pending.has(lane.key)) continue;
    const seen = activities.get(lane.key)?.at;
    // A status set before blockers carried their event id falls back to the newest blocked row routed to the journal by
    // the time the status was written (statuses are written after the pass that consumed their row).
    const eventId = held.blockedEventId ?? store.list({ lane: lane.key }).findLast((row) =>
      row.kind === "blocked" && row.route === "journal" && row.consumedAt !== undefined && row.consumedAt <= held.at)?.eventId;
    if ((eventId && signals.resolved(eventId)) || (seen !== undefined && seen > held.at + BLOCKED_ACTIVITY_GRACE_MS)) {
      pending.set(lane.key, { lane, kind: "progress", version: 0, resumeVersion: held.version });
    }
  }
};

/** Writes every queued status line; a failure is logged as TOODO_STATUS_LINE_FAILED and stays queued for the next pass. */
const writeStatuses = async (deps: FlowDeps, pending: Map<string, PendingStatus>): Promise<void> => {
  for (const [key, status] of pending) {
    try {
      await setPublicStatus(deps, status.lane, kindStatusText(status.kind, deps.config.ownerLanguage), status);
      if (pending.get(key) === status) pending.delete(key);
    } catch (e) {
      console.error(`TOODO_STATUS_LINE_FAILED ${key} ${status.version}: ${toodoErrorText(e)}`);
    }
  }
};

/**
 * Opens the owner decision a lane question carries (owner-decisions.ts openLaneDecision); undefined for a free-text
 * question, which is routed to the journal as before.
 */
type DecisionOpener = (lane: Lane, report: LaneReport) => Promise<OpenResult | undefined>;

/** Journals one line under a stable id; the supervisor dedupes a repeat of the same id. */
type ReportEnqueue = (id: string, line: string, meta?: EventMeta) => unknown;

const targetedReport = async (
  deps: FlowDeps, report: LaneReport, lane: Lane | undefined, stale: boolean | undefined, enqueue: ReportEnqueue, questions: OwnerQuestions,
): Promise<{ route: ReportRoute; eventId?: string } | undefined> => {
  const id = Number(report.replyTo);
  const server = questionServer(deps.tunables.toodoWriter.url);
  const q = questions.get(server, id);
  const now = deps.clock.now();
  const formerPublisher = q?.actor === "lane" && report.kind === "reply" && q.lane === report.lane && q.token === report.token;
  const actor = { kind: "lane" as const, lane: report.lane, run: formerPublisher ? q.run : lane?.fileRun?.id ?? "", token: report.token ?? "" };
  const handover = q?.state === "assigned" && q.lane === report.lane ? lifecycleReason(q, lane) : undefined;
  if (q && handover) questions.handover(q, handover, now);
  try {
    if (!q || ((!lane || stale) && !formerPublisher)) throw new OwnerQuestionRefused("question not owned by this run; run dori take for the current owner message");
    if (report.kind === "blocked") {
      if (!questions.handover(q, `lane requested handover: ${oneLine(report.text)}`, now, actor))
        throw new OwnerQuestionRefused("question is not assigned to this lane, run and token; run dori take for the current owner message");
      await questions.reconcileHandovers(enqueue);
      return { route: "journal", eventId: `owner-question-handover:${id}` };
    }
    // An answer is free text, but one with a literal escape is unreadable: it goes to the lead like a late answer.
    // Other leaks are posted and measured for the lead (owner-post.ts leakProblems).
    const leaks = leakProblems(report.text, { laneKeys: [report.lane] });
    if (leaks.some((p) => p.code === "ESCAPED")) throw new OwnerQuestionRefused("the answer holds a literal escape; write the characters themselves");
    if (leaks.some((p) => p.code === "SECRET")) throw new OwnerQuestionRefused("the answer holds a secret; resend it without the secret value");
    if (leaks.length) await enqueue(`owner-reply-leak:${report.id}`, `OWNER_REPLY_LEAK ${report.lane} ${id} ${problemText(leaks)}`, lane ? laneMeta(lane) : { lane: report.lane });
    const reserved = questions.reserve(server, id, actor, report.text, [], now);
    const receipt = await questions.publish(reserved, toodoChat(deps.tunables.toodoWriter), deps.clock.now, enqueue);
    return receipt ? { route: "thread" } : undefined;
  } catch (e) {
    if (!(e instanceof OwnerQuestionRefused)) throw e;
    const eventId = `owner-question-late-answer:${report.id}`;
    const body = saveReportBody(deps.config.stateDir, report, true);
    await enqueue(eventId, `OWNER_QUESTION_LATE_ANSWER ${report.lane} ${report.replyTo ?? "-"} ${oneLine(e.message)} (full report: ${body})`,
      lane ? laneMeta(lane) : { lane: report.lane });
    return { route: "late", eventId };
  }
};

/**
 * Routes every pending row once, oldest first, and marks it consumed after its effect. question, blocked and milestone
 * become a `LANE_REPORT` event under the id `lane-report:<row id>` (its class comes from eventPolicy: question and
 * blocked wake the lead, milestone is digest by default).
 * No lane relays its log to the owner: a progress, milestone or done row posts nothing to the thread (no
 * threadReply hook, no task thread post). Each routed progress, milestone, blocked and done row sets the lane's public
 * status (lane-toodo.ts setPublicStatus: the task thread's status line and the status panel) to a fixed text in the
 * owner's language (owner-post.ts kindStatusText), only the newest per lane, after the rows are routed; a late or stale
 * row sets none, and one that fails is logged as TOODO_STATUS_LINE_FAILED and retried on the next pass. A conversation
 * lane's progress and milestone events carry CONVERSATION_TAG after the kind and are engine-only. progress is a digest
 * LANE_REPORT. done is the lane's done claim, as `dori claim-done`. A row whose lane is closed or unregistered is not
 * lost: it becomes a `LANE_REPORT_LATE <key> <kind> <text>` event under `lane-report-late:<row id>` (route `late`). A
 * crash between the effect and the mark repeats the effect: the journal dedupes the event by id.
 * A row stamped with an older non-zero generation than its lane's (laneGeneration: a session recovery replaced) is
 * routed late too, with ` (from a replaced session)`, so it never acts as the lane. A long or multi-line row's body is
 * saved to a file and its event carries the path (reportLine). The consumed row records the
 * event it became (eventId), the done claim's `done-claim:<key>:<claim version>` included. A routed milestone also becomes a
 * progress note on the lane's Toodo task when the task can show it (owner-post.ts checkNote).
 * With `openDecision`, a question of an open lane is first offered to it: a question with choices opens (or finds, the
 * row id being its sourceRef) one owner decision thread and becomes an `OWNER_DECISION_OPENED` event (digest, for a question and a request alike) under
 * `owner-decision-opened:<decision id>` (route `decision`); a free-text question (undefined) is journaled as above, and
 * a throw is a failed routing pass like any other. Each question row opens its own decision on the pass that routes it:
 * one question tool call is one row (a call with several questions travels as one QUESTIONS v1 row), so one call is one
 * owner form, never merged with another call's questions. A question in DECISION v1/v2 text whose doc is not
 * LANE_QUESTION_TOOL_DOC (an older runner or lane CLI's `dori report <key> question`) is never offered to the opener: it
 * becomes urgent `LANE_QUESTION_NOT_POSTED <key> <question>: ...` under `lane-question-not-posted:<row id>` (route
 * `journal`), naming the runner upgrade and the lane's own question tool as the next step.
 * A row whose routing throws is logged and left pending (retried next pass); the rest are still routed. After
 * POISON_ALERT_AFTER failed passes in a row it raises one urgent `LANE_REPORT <key> blocked REPORT_STUCK ...` event
 * under `lane-report-stuck:<row id>`. Returns one log line per routed row.
 */
export const routeReports = async (
  deps: FlowDeps, store: LaneReportStore, enqueue: ReportEnqueue, home = process.env.HOME ?? "",
  openDecision?: DecisionOpener, ownerQuestions?: OwnerQuestions, signals?: WorkSignals,
): Promise<string[]> => {
  const out: string[] = [];
  const failed = failures.get(store) ?? new Map<string, number>();
  failures.set(store, failed);
  const pendingStatuses = statuses.get(store) ?? new Map<string, PendingStatus>();
  statuses.set(store, pendingStatuses);
  for (const report of store.pending()) {
    try {
      const lane = await deps.registry.read(report.lane);
      let route: ReportRoute;
      let eventId: string | undefined;
      let notClaimed = false;
      const stale = lane && report.generation !== UNFENCED_GENERATION && report.generation < laneGeneration(lane);
      const late = !lane || statusOf(lane) === "closed" || stale;
      const conversation = lane?.conversation === "c";
      if (report.kind === "reply" || (report.kind === "blocked" && report.replyTo !== undefined)) {
        const messages = ownerQuestions ? undefined : openLaneMessages(deps.config);
        try {
          const result = await targetedReport(deps, report, lane ?? undefined, stale || undefined, enqueue, ownerQuestions ?? new OwnerQuestions(messages!));
          if (!result) continue; // Capability unavailable. Keep the original report and its reservation for the retry.
          store.consume(report.id, deps.clock.now(), result.route, result.eventId);
          failed.delete(report.id);
          // A handed-over question is the lead's now.
          if (lane && report.kind === "blocked" && result.route === "journal") queueStatus(pendingStatuses, lane, report, result.eventId);
          out.push(`LANE_REPORT_ROUTED ${report.id} ${report.kind} ${result.route}`);
        } finally { messages?.close(); }
        continue;
      }
      // A nonblocking input request (the lane goes ahead without it) is news for the lead, never an owner thread.
      const request = !late && report.kind === "question" ? parseRequestText(report.text) : undefined;
      const deferred = request && !request.blocking ? request : undefined;
      // A DECISION text not from the lane's question tool came from an older runner or lane CLI (the removed
      // `dori report <key> question`): it is not posted to the owner, the lane asks again with its question tool.
      const decision = !late && !request && report.kind === "question" ? parseDecisionText(report.text) : undefined;
      const legacy = decision && decision.doc !== LANE_QUESTION_TOOL_DOC ? decision : undefined;
      // A secret request from an older runner (`SEND: secret <NAME>`): no owner request asks for a secret, so only
      // the lead hears it.
      const secretAsked = !late && !request && report.kind === "question" ? retiredSecretRequestName(report.text) : undefined;
      const opened = !late && !deferred && !legacy && !secretAsked && report.kind === "question" && openDecision ? await openDecision(lane, report) : undefined;
      if (late || !lane) {
        eventId = `lane-report-late:${report.id}`;
        const line = reportLine(report, saveReportBody(deps.config.stateDir, report), "LANE_REPORT_LATE");
        await enqueue(eventId, stale ? `${line} (from a replaced session)` : line, lane ? laneMeta(lane) : { lane: report.lane });
        route = "late";
      } else if (deferred) {
        eventId = `lane-request:${report.id}`;
        await enqueue(eventId, `LANE_REQUEST_NONBLOCKING ${lane.key} ${summary(deferred.need)} (why: ${summary(deferred.reason)}; going ahead: ${summary(deferred.waiting)}${deferred.file ? `; file ${deferred.file}` : ""}): not posted to the owner; ask the owner yourself in a plain chat message with dori send only when it is really needed`, laneMeta(lane));
        route = "journal";
      } else if (legacy) {
        eventId = `lane-question-not-posted:${report.id}`;
        await enqueue(eventId, `LANE_QUESTION_NOT_POSTED ${lane.key} ${summary(legacy.question)}: not posted to the owner; it came from a dori older than the question tool path (dori report question). Next: update the runner of machine ${lane.runner ?? "local"} with dori runner upgrade, then tell the lane with dori lane send ${lane.key} to ask again with ask_user_question; if that lane cannot use the question tool, ask the owner yourself in a plain chat message with dori send and record the open question in memory or the registry`, laneMeta(lane));
        route = "journal";
      } else if (secretAsked) {
        eventId = `lane-request-not-posted:${report.id}`;
        await enqueue(eventId, `LANE_REQUEST_NOT_POSTED ${lane.key} secret ${secretAsked}: not posted to the owner; it came from a dori older than the removal of secret requests, and no secret is ever requested from the owner. Next: update the runner of machine ${lane.runner ?? "local"} with dori runner upgrade; if the owner already stored ${secretAsked} (dori secret names), tell the lane with dori lane send ${lane.key} to use it through dori secret exec, else tell the owner it is missing so he stores it himself in Toodo Settings > Dori > Details > Work secret keys`, laneMeta(lane));
        route = "journal";
      } else if (opened) {
        eventId = `owner-decision-opened:${opened.decision.id}`;
        await enqueue(eventId, openedLine(opened.decision, opened.duplicateOf), laneMeta(lane));
        route = "decision";
      } else if (report.kind === "done") {
        if (lane.fileRun && !report.fileReceipt) throw new LaneFileError("LANE_REPORT_FILES_MISSING", lane.key, "this managed lane's done report has no file snapshot; claim done again through its runner");
        const result = await claimDone(deps, lane, oneLine(report.evidence ?? report.text), report.fileReceipt, report.text, report.at, report.seq);
        notClaimed = result.startsWith("LANE_DONE_NOT_CLAIMED ");
        if (result.startsWith(`LANE_DONE_NOT_CLAIMED ${lane.key}: GitHub access failed:`)
          || result.startsWith(`LANE_DONE_NOT_CLAIMED ${lane.key}: fix result.json`)) {
          eventId = `lane-report-refused:${report.id}`;
          await enqueue(eventId, result, laneMeta(lane));
        }
        const claim = notClaimed ? undefined : (await deps.registry.read(report.lane))?.claim;
        // done-flow.ts claimEventId's format, spelled here: test/cli-sync-watch.test.ts mocks done-flow with a fixed export list.
        if (claim) eventId = `done-claim:${report.lane}:${claim.id ?? claim.at}`;
        route = notClaimed && eventId ? "journal" : "claim";
      } else {
        // A lane that reports work after its done claim is at work again: the claim is withdrawn, never closed on.
        const claim = lane.claim;
        if (WORKING_KINDS.has(report.kind) && claim && writtenAfterClaim(store, report, claim)
          && !routedBefore(store, report, claim)) {
          const withdrawn = await withdrawClaim(deps, lane, claim, `it reported ${report.kind} after it (${summary(report.text)})`);
          if (withdrawn) await enqueue(`claim-withdrawn:${report.id}`, withdrawn, laneMeta(lane));
        }
        eventId = `lane-report:${report.id}`;
        const tag = conversation && ENGINE_ONLY_C_KINDS.has(report.kind) ? CONVERSATION_TAG : undefined;
        // A milestone becomes a task note only when the task can show it (owner-post.ts checkNote); the lead hears why not.
        const skipped = report.kind === "milestone" && lane.task !== undefined ? checkNote(report.text, { laneKeys: [lane.key] }) : [];
        const line = reportLine(report, saveReportBody(deps.config.stateDir, report), "LANE_REPORT", tag);
        await enqueue(eventId, skipped.length ? `${line} (task note skipped: ${[...new Set(skipped.map((p) => p.code))].join(",")})` : line, laneMeta(lane));
        route = "journal";
      }
      // A lane's progress, milestones, blockers and done claim set its public status to a fixed text: never its words.
      if (lane && route !== "late" && !notClaimed) queueStatus(pendingStatuses, lane, report, eventId);
      // A milestone also lands on the task as a progress note, when the task can show it.
      if (lane && route !== "late" && report.kind === "milestone" && !checkNote(report.text, { laneKeys: [lane.key] }).length) await recordLaneMilestone(deps, lane, report.text);
      // A routed report is the lane being heard, like a thread reply: it restarts freshness's IDLE-ESCALATE count.
      if (route !== "late") await deps.registry.patch(report.lane, { lastReplyAt: deps.clock.now() });
      store.consume(report.id, deps.clock.now(), route, eventId);
      failed.delete(report.id);
      out.push(`LANE_REPORT_ROUTED ${report.id} ${report.kind} ${route}`);
    } catch (e) {
      if (e instanceof LaneFileError && !e.transient) {
        // A permanent file refusal never retries: a stale report is routed late, any other refusal journals its exact leaf line.
        try {
          const lane = await deps.registry.read(report.lane);
          const meta = lane ? laneMeta(lane) : { lane: report.lane };
          let route: ReportRoute = "journal";
          let eventId = `lane-report-refused:${report.id}`;
          if (e.code === "LANE_REPORT_STALE") {
            eventId = `lane-report-late:${report.id}`;
            route = "late";
            await enqueue(eventId, `${reportLine(report, saveReportBody(deps.config.stateDir, report), "LANE_REPORT_LATE")} (from a replaced session)`, meta);
          } else await enqueue(eventId, e.message, meta);
          store.consume(report.id, deps.clock.now(), route, eventId);
          failed.delete(report.id);
          out.push(`LANE_REPORT_ROUTED ${report.id} ${report.kind} ${route}`);
          continue;
        } catch (refuse) {
          console.error(`LANE_REPORT_REFUSE_ERROR ${report.id} ${refuse instanceof Error ? refuse.message : String(refuse)}`);
        }
      }
      // Poison isolation: the row stays pending and is retried on the next supervisor pass, never in a hot loop.
      const message = e instanceof Error ? e.message : String(e);
      console.error(`LANE_REPORT_ERROR ${report.id} ${message}`);
      const n = (failed.get(report.id) ?? 0) + 1;
      failed.set(report.id, n);
      if (n !== POISON_ALERT_AFTER) continue;
      try {
        // LANE_REPORT ... blocked is urgent in the default event policy; the journal dedupes the id across restarts.
        await enqueue(`lane-report-stuck:${report.id}`, `LANE_REPORT ${report.lane} blocked REPORT_STUCK ${report.id} (${report.kind}) failed to route ${n} times: ${oneLine(message, 160)}; it stays pending and is retried every pass`, { lane: report.lane });
      } catch (alert) {
        console.error(`LANE_REPORT_STUCK_ERROR ${report.id} ${alert instanceof Error ? alert.message : String(alert)}`);
      }
    }
  }
  if (signals) await queueResumedLanes(deps, store, signals);
  await writeStatuses(deps, pendingStatuses);
  return out;
};
