import { randomUUID } from "node:crypto";

import { eventClass, eventKind } from "./event-policy.ts";
import { completeLines, parseLogLine } from "./inbox.ts";
import type { OutcomeTracking } from "./lane-outcomes.ts";
import { LeadQuestions } from "./lead-questions.ts";
import { dueDecisions, markDecisionsPushed } from "./decision-obligations.ts";
import { type InputState, inputState as boxState, paneRow, type Pane, PASTE_PLACEHOLDER, readScreen, sendVerified, squash } from "./panes.ts";
import { sessionRuntime } from "./runtime/index.ts";
import { omoSendKey, type OmoSendResult, omoThreadSend } from "./runner/omo-send.ts";
import { procTable, resolveSession } from "./session-id.ts";
import { type Event, type InboxPush, type Journal, type JournalCore, type LaneOutcome, type Obligation, TransientSuperviseError } from "./supervise-journal.ts";
import { type LeadLifecycle, PAUSED } from "./supervise-lead-lifecycle.ts";

/**
 * Push delivery. Every delivery pass ends here: events appended to lead-events.log but
 * not yet taken by the lead (`dori inbox take` receipts) get one short
 * `[dori]` pointer, sent to the lead's omo session over omo thread RPC and typed into the lead pane only when RPC
 * surely did not deliver it (no omo session, or an omo error; a timed-out send may have arrived and is not typed). Untaken past push.ackSec it is pushed again, later with backoff; an idle lead
 * that keeps ignoring it is cold-restarted after push.escalateMin, within the restart cap. A finished lane not reported
 * to the owner (`dori reported`) past reportTimeoutMin and a decision event not resolved (`dori resolved`) past
 * resolveTimeoutMin, count like an untaken urgent event, taken or not. Event bodies are never typed: the lead reads them with `dori inbox take`.
 */

export const POINTER_PREFIX = "[dori] supervisor:";
export const POINTER_TAIL = "Not an owner message. Run dori inbox take, then continue your task.";
export const OWNER_POINTER_TAIL = "Owner message waiting. Run dori inbox take and answer it before lane events.";
export const REPUSH_MAX_MS = 10 * 60_000;

type Untaken = { readonly id: string; readonly line: string; readonly meta?: { readonly lane?: string } };

/**
 * What the lead's input box holds: nothing, only our own pointer (or omo's paste placeholder for it), or anything else,
 * which may be the owner's text and is never typed into or submitted.
 */
export const inputState = (screen: string): InputState => boxState(screen, (text) =>
  (text.startsWith(squash(POINTER_PREFIX)) && (text.endsWith(squash(POINTER_TAIL)) || text.endsWith(squash(OWNER_POINTER_TAIL)))) || PASTE_PLACEHOLDER.test(text));

/**
 * One ASCII line of at most `maxChars`: how many events wait, their kinds and the lanes they concern (each list cut to
 * `+N more` when too long, lanes first).
 */
export const pointerText = (total: number, urgent: boolean, kinds: readonly string[], maxChars: number, lanes: readonly string[] = []): string => {
  const counts = new Map<string, number>();
  for (const kind of kinds) {
    const clean = kind.replace(/[^\w*.:/ -]/g, "").trim() || "event";
    counts.set(clean, (counts.get(clean) ?? 0) + 1);
  }
  const parts = [...counts].map(([kind, n]) => (n > 1 ? `${kind} x${n}` : kind));
  const ownerKinds = parts.filter((part) => /^(?:INBOUND|STICKY_NOTE)(?: x\d+)?$/.test(part));
  const ownerWaiting = ownerKinds.length > 0;
  if (ownerWaiting) parts.splice(0, parts.length, ...ownerKinds, ...parts.filter((part) => !ownerKinds.includes(part)));
  const tail = ownerWaiting ? OWNER_POINTER_TAIL : POINTER_TAIL;
  const keys = [...new Set(lanes.map((lane) => lane.replace(/[^\w.:/-]/g, "")).filter(Boolean))];
  const cut = (items: readonly string[], shown: number): string =>
    [...items.slice(0, shown), ...(shown < items.length ? [`+${items.length - shown} more`] : [])].join(", ");
  const head = `${POINTER_PREFIX} ${total} new event${total === 1 ? "" : "s"}`;
  for (let shown = parts.length; shown >= 0; shown--) {
    for (let named = keys.length; named >= 0; named--) {
      const lanePart = keys.length ? `; lanes: ${cut(keys, named)}` : "";
      const text = `${head} (${urgent ? "urgent" : "digest"}: ${cut(parts, shown)}${lanePart}). ${tail}`;
      if (text.length <= maxChars) return text;
    }
  }
  return `${head}. ${tail}`.slice(0, maxChars);
};

export class PushDelivery {
  readonly questions = new LeadQuestions(async (text, key, current) =>
    (await this.sendRpc(undefined, text, key, current)).kind === "delivered");
  private scan?: { readonly from: number; scannedTo: number; readonly events: Untaken[] };
  private readonly logged = new Set<string>();
  /** Since when a working lead has had events due at this take cursor (in memory: a supervisor restart only delays it). */
  private working?: { readonly offset: number; readonly since: number };

  constructor(private readonly core: JournalCore, private readonly lead: LeadLifecycle, private readonly outcomes: OutcomeTracking) {}

  private get journal(): Journal { return this.core.journal; }
  private set journal(journal: Journal) { this.core.journal = journal; }

  private once(key: string, line: string): void {
    const id = `${this.journal.inbox?.takenOffset}:${key}`;
    if (this.logged.has(id)) return;
    this.logged.add(id);
    console.log(line);
  }

  /** Delivered lines past the take cursor; the log is read incrementally, from scratch only when the cursor moves. */
  private logPastCursor(from: number): readonly Untaken[] {
    if (this.scan?.from !== from) {
      this.scan = { from, scannedTo: from, events: [] };
      this.logged.clear();
    }
    const scan = this.scan;
    for (const line of completeLines(this.core.eventLog, scan.scannedTo)) {
      scan.events.push(parseLogLine(line.text));
      scan.scannedTo = line.end;
    }
    return scan.events;
  }

  /** Re-push interval after `attempts` pushes: ackSec for the first retries + 1, then doubling up to REPUSH_MAX_MS (N7). */
  private interval(attempts: number): number {
    const { ackSec, retries } = this.core.deps.tunables.delivery.push;
    return Math.min(ackSec * 1000 * 2 ** Math.max(0, attempts - retries), Math.max(REPUSH_MAX_MS, ackSec * 1000));
  }

  private savePush(push: InboxPush | undefined): void {
    const inbox = this.journal.inbox;
    if (!inbox) return;
    this.journal = { ...this.journal, inbox: { ...inbox, push } };
    this.core.persist();
  }

  /**
   * The push step of one delivery pass. Returns true when it set a restart (the caller's loop carries it out). Makes no
   * runtime call while nothing untaken is due. A pointer that starts an idle lead's turn is a lead wake, unless this pass
   * already `woke` the lead (the pointer then belongs to that turn).
   */
  async tick(pending: readonly Event[], readPane = async (): Promise<Pane | undefined> =>
    paneRow(this.core.deps.run, this.core.deps.config.leadPane), woke = false): Promise<boolean> {
    const { config, tunables, clock, run } = this.core.deps;
    const { delivery } = tunables;
    if (this.journal.restart) return false;
    // A take receipt written since the last pass moves the cursor before anything is decided.
    this.core.consumeTakes();
    const inbox = this.journal.inbox;
    if (!inbox) return false;
    const now = clock.now();
    const past = this.logPastCursor(inbox.takenOffset);
    const want = new Set(past.map((event) => event.id));
    const at = new Map<string, number>();
    for (const event of this.journal.events) if (want.has(event.id) && event.at !== undefined) at.set(event.id, event.at);
    const push = inbox.push;
    const ageOf = (id: string): number => at.get(id) ?? push?.first ?? now;
    // A report receipt also covers its already-journaled reminders: they must not keep pushing a settled report.
    const reported = new Set(this.journal.outcomes?.filter((outcome) => outcome.reportedAt !== undefined).map((outcome) => outcome.lane));
    const untaken = past.filter((event) => !this.core.store.tombstoned(event.id) && !reported.has(/^UNREPORTED (\S+)/.exec(event.line)?.[1] ?? ""));
    const policy = tunables.eventPolicy;
    const urgent = untaken.filter((event) => eventClass(event.line, policy) === "lead-urgent");
    const overdue = untaken.filter((event) => eventClass(event.line, policy) !== "lead-urgent" &&
      now - ageOf(event.id) >= tunables.digestMaxDelayMin * 60_000 && !/^\S*_WARN\b/.test(event.line));
    // A finished lane the owner was not told about keeps the lead pushed until dori reported; its UNREPORTED line,
    // when still untaken, already stands for it in the pointer.
    const due = this.outcomes.due(now);
    const listed = new Set(untaken.flatMap((event) => /^UNREPORTED (\S+)/.exec(event.line)?.[1] ?? []));
    const owed = due.filter((outcome) => !listed.has(outcome.lane));
    // Likewise an open decision keeps it pushed until dori resolved; its own event or an UNRESOLVED line, when still
    // untaken, already stands for it.
    const decisions = dueDecisions(this.core, now);
    const named = new Set(untaken.flatMap((event) => [event.id, /^UNRESOLVED (\S+)/.exec(event.line)?.[1] ?? event.id]));
    const open = decisions.filter((item) => !named.has(item.id));
    if (!urgent.length && !overdue.length && !due.length && !decisions.length) return false;
    const pane = await readPane();
    if (!pane) throw new TransientSuperviseError(`lead pane ${config.leadPane} does not exist`);
    if (!pane.agent) return false;
    const status = pane.agent_status;
    const asking = this.questions.asking;
    // A fresh call needs its card id before a pointer can safely settle it. Never touch the question dialog.
    if (asking && !this.questions.pending) return false;
    const idle = !asking && (status === "idle" || status === "done");
    const batch = push?.batch ?? randomUUID().slice(0, 8);
    if (idle && push) {
      const reason = this.escalation(urgent, push.first, now, ageOf, due, decisions);
      if (reason) {
        if (!this.lead.capRefuses("push ladder")) {
          console.log(`LEAD_PUSH_ESCALATE ${config.leadPane} ${reason}`);
          await this.lead.noteRestart("push-escalate", reason, pane.cwd ?? config.leadCwd);
          this.lead.setRestart({
            session: randomUUID(), events: pending.map(({ id, line }) => ({ id, line })), offset: this.core.logSize(),
            phase: "stopping", force: true, reason: `it did not take pushed events (${reason}), so the supervisor restarted it`,
          });
          return true;
        }
      }
    }
    // Blocked or unclassified: Enter could answer an approval dialog. A working lead gets the pointer only with toWorking,
    // once its due events waited ackSec at this take cursor (a lead about to finish its turn gets it idle), and only
    // into an empty input box (the input check below never types over other text).
    const working = !asking && status === "working" && delivery.push.toWorking;
    if (!working) this.working = undefined;
    if (!idle && !working && !asking) return false;
    if (working) {
      if (this.working?.offset !== inbox.takenOffset) this.working = { offset: inbox.takenOffset, since: now };
      if (now - this.working.since < delivery.push.ackSec * 1000) return false;
    }
    // A noise-only batch (overdue digest events, nothing urgent or owed) keeps the one pointer it got at this take cursor
    // and lead session (a take or a new session clears the push): it is never typed again, idle or working.
    if (push && push.attempts > 0 && !urgent.length && !due.length && !decisions.length) {
      this.once("noise", `LEAD_PUSH_NOISE_HELD ${batch} ${untaken.length} digest event(s): one pointer already sent, not re-pushing`);
      return false;
    }
    if (push && now - push.at < this.interval(push.attempts) && !(inbox.takenOffset >= push.upto && urgent.length)) return false;
    if (push && push.attempts > delivery.push.retries && !push.untakenLogged) {
      console.log(`LEAD_PUSH_UNTAKEN ${batch} ${untaken.length + owed.length + open.length} event(s) after ${push.attempts} pushes`);
      this.savePush({ ...push, untakenLogged: true });
    }
    const first = push?.first ?? now;
    const attempts = push?.attempts ?? 0;
    const upto = this.core.logSize();
    this.outcomes.markPushed(due.map((outcome) => outcome.lane), now);
    markDecisionsPushed(this.core, decisions.map((item) => item.id), now);
    const screen = asking ? "" : await readScreen(run, config.leadPane);
    if (this.questions.asking !== asking) return false;
    const input = inputState(screen);
    // omo binds text typed into an empty input box to a question the lead asked the owner, and Enter sends it as that
    // question's answer: while omo waits on one (its session file says so, whether or not the watch saw the call),
    // nothing is typed or pressed.
    const owner = asking || Boolean((await this.lead.childWorkOf(pane.cwd ?? config.leadCwd))?.questions);
    const total = untaken.length + owed.length + open.length;
    const pressing = urgent.length || owed.length || open.length;
    const kinds = pressing
      ? [...urgent.map((event) => eventKind(event.line, policy)), ...owed.map(() => "UNREPORTED"), ...open.map(() => "UNRESOLVED")]
      : overdue.map((event) => eventKind(event.line, policy));
    // The lanes the pointed-at events concern, so the lead knows whose results to read before it takes them.
    const lanes = [...(pressing ? urgent : overdue).flatMap((event) => event.meta?.lane ?? /^UNREPORTED (\S+)/.exec(event.line)?.[1] ?? []),
      ...owed.map((outcome) => outcome.lane)];
    const pointer = pointerText(total, urgent.length > 0 || owed.length > 0 || open.length > 0, kinds, delivery.push.maxChars, lanes);
    const next: InboxPush = { at: now, upto, attempts: attempts + 1, batch, first, ...(this.journal.inbox?.push?.untakenLogged ? { untakenLogged: true as const } : {}) };
    if (!owner && input === "ours") {
      // Our own pointer still sits unsubmitted: one Enter submits it, nothing is typed again.
      this.savePush(next);
      await sessionRuntime(run).key(config.leadPane, "enter");
      console.log(`LEAD_PUSH_ENTER_RETRY ${config.leadPane} ${batch}`);
      return false;
    }
    // A TUI command, typed only into an empty input box.
    if (!asking && input === "empty" && PAUSED.test(screen)) console.log(`LEAD_RESUMED ${config.leadPane} ${await sendVerified(run, clock, config.leadPane, "/resume")}`);
    // Persisted before the send: a crash mid-send re-pushes at most once, and a take is idempotent.
    this.savePush(next);
    // RPC never touches the input box, so the owner's text there does not block it.
    const decision = this.questions.pending;
    const prefix = decision ? `[dori] Not an answer to your open question; it stays open as decision ${decision} `
      + "in the Dori chat and the owner's answer will arrive as a [dori] Owner answered line. " : "";
    const rpc = await this.sendRpc(pane, prefix + pointer, `lead-push:${batch}:${next.attempts}`,
      (session) => this.questions.matches(session, decision));
    if (rpc.kind === "delivered") {
      console.log(`LEAD_PUSH ${batch} ${total} ${kinds.join(",")} rpc ${rpc.delivery}${rpc.deduplicated ? " deduplicated" : ""} attempt=${next.attempts}`);
      if (idle && !woke) this.core.wakes.recordKinds(this.lead.warmSession, kinds);
      await this.outcomes.tick(this.core.deps.registry, async () => "working");
      return false;
    }
    if (rpc.reason.startsWith("omo thread send timed out")) {
      // omo may have taken it: typing it too could deliver it twice; the re-push ladder retries.
      console.log(`LEAD_PUSH_RPC_UNCERTAIN ${batch} ${rpc.reason}`);
      return false;
    }
    this.once("rpc", `LEAD_PUSH_RPC_UNAVAILABLE ${batch} ${rpc.reason}`);
    if (asking || this.questions.asking) return false;
    if (owner) {
      this.once("question", `LEAD_PUSH_QUESTION_OPEN ${config.leadPane} ${batch}: omo waits on the owner's answer to a lead question; not typing`);
      return false;
    }
    if (input === "busy") {
      // Not typed into (it may be the owner's text); the escalation clock still starts.
      this.once("busy", `LEAD_PUSH_INPUT_BUSY ${config.leadPane} ${batch}: its input line holds other text; not typing`);
      this.savePush({ ...next, attempts });
      return false;
    }
    // The pointer's input line is read back below, after pasteCheckMs.
    const sent = await sendVerified(run, clock, config.leadPane, pointer, false);
    console.log(`LEAD_PUSH ${batch} ${total} ${kinds.join(",")} ${sent} attempt=${next.attempts}`);
    if (sent === "delivered") {
      if (idle && !woke) this.core.wakes.recordKinds(this.lead.warmSession, kinds);
      // sendVerified already observed the post-handoff transition to working; do not poll the pane again.
      await this.outcomes.tick(this.core.deps.registry, async () => "working");
      return false;
    }
    await clock.sleep(delivery.push.pasteCheckMs);
    const after = inputState(await readScreen(run, config.leadPane));
    if (after === "ours" && !this.questions.asking) {
      await sessionRuntime(run).key(config.leadPane, "enter");
      console.log(`LEAD_PUSH_ENTER_RETRY ${config.leadPane} ${batch}`);
    } else if (after === "busy") this.once("busy", `LEAD_PUSH_INPUT_BUSY ${config.leadPane} ${batch}: its input line holds other text after the push`);
    return false;
  }

  /** `text` to the lead's omo session over omo thread RPC, keyed by `messageId`; unavailable when the lead runs no omo session. */
  private async sendRpc(
    pane: Pane | undefined, text: string, messageId: string, current?: (session: string) => boolean,
  ): Promise<OmoSendResult> {
    const { config, run, tunables } = this.core.deps;
    let cwd;
    let hit;
    try {
      cwd = (pane ?? await paneRow(run, config.leadPane))?.cwd ?? config.leadCwd;
      hit = await resolveSession(config.leadPane, cwd, await procTable(run), { run, sessionsDir: tunables.sessionsDir });
    } catch (e) {
      return { kind: "unavailable", reason: `lead session not resolved: ${e instanceof Error ? e.message : String(e)}` };
    }
    if (!hit.id) return { kind: "unavailable", reason: "no omo session in the lead pane" };
    if (current && !current(hit.id)) return { kind: "unavailable", reason: "lead question changed" };
    return omoThreadSend(run, { session: hit.id, cwd, text, key: omoSendKey("lead", text, messageId) });
  }

  /**
   * With the tail monitor on, reading the log needs no take. Without it, any untaken urgent event counts,
   * clocked from the latest of its enqueue time, the lead's start and the first push attempt (N1): a new lead is never
   * escalated before it got a pointer and escalateMin passed. So does a due unreported lane outcome, clocked from the
   * latest of its due time, the lead's start and the first pointer that carried it; and a due open decision, alike.
   */
  private escalation(
    urgent: readonly Untaken[], first: number, now: number, ageOf: (id: string) => number, owed: readonly LaneOutcome[], decisions: readonly Obligation[],
  ): string | undefined {
    const { delivery } = this.core.deps.tunables;
    const limit = delivery.push.escalateMin * 60_000;
    const minutes = (since: number): number => Math.round((now - since) / 60_000);
    if (delivery.tailMonitor) return undefined;
    const start = (id: string): number => Math.max(ageOf(id), this.journal.inbox?.sessionSince ?? 0, first);
    const stale = urgent.filter((event) => now - start(event.id) >= limit);
    const window = this.core.deps.tunables.reportTimeoutMin * 60_000;
    const owedSince = (outcome: LaneOutcome): number =>
      Math.max(outcome.since + window, this.journal.inbox?.sessionSince ?? 0, outcome.pushedAt ?? Infinity);
    const late = owed.filter((outcome) => now - owedSince(outcome) >= limit);
    const resolveWindow = this.core.deps.tunables.resolveTimeoutMin * 60_000;
    const openSince = (item: Obligation): number =>
      Math.max(item.since + resolveWindow, this.journal.inbox?.sessionSince ?? 0, item.pushedAt ?? Infinity);
    const undecided = decisions.filter((item) => now - openSince(item) >= limit);
    const reasons = [
      ...(stale.length ? [`${stale.length} urgent event(s) untaken for ${minutes(Math.min(...stale.map((event) => start(event.id))))} min`] : []),
      ...(late.length ? [`${late.length} finished lane(s) not reported to the owner for ${minutes(Math.min(...late.map(owedSince)))} min`] : []),
      ...(undecided.length ? [`${undecided.length} decision(s) not resolved for ${minutes(Math.min(...undecided.map(openSince)))} min`] : []),
    ];
    return reasons.length ? reasons.join(", ") : undefined;
  }
}
