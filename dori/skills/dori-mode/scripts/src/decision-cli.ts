import { homedir } from "node:os";
import { parseArgs } from "node:util";

import type { FlowDeps } from "./done-flow.ts";
import { TOODO_THREAD_REF, toodoChat } from "./messenger/toodo-chat.ts";
import { realClock } from "./run.ts";
import { oneLine } from "./line-text.ts";
import { ToodoClient, ToodoWriter } from "./toodo-client.ts";

export type DecisionCliDeps = {
  readonly flow: FlowDeps;
  readonly die: (message: string, code?: number) => never;
};

/** `dori decision open|close|interview|list` for the lead; a refusal or failure ends the process through die. */
export const decisionMain = async (rest: string[], { flow: deps, die }: DecisionCliDeps): Promise<number> => {
  const { config } = deps;
  // `dori decision open|close|list`: owner decisions (owner-decisions.ts), lead-only.
  const { callerLane, laneDecisionRefusal } = await import("./lane-perms.ts");
  const refusal = laneDecisionRefusal(callerLane());
  if (refusal) die(refusal);
  const od = await import("./owner-decisions.ts");
  const ds = await import("./decision-store.ts");
  const { decisionChoicesProblem, inputRequestProblem, ownerDecisionKindProblem } = await import("./runner/decision-text.ts");
  const { toodoAnswerReceipts } = await import("./decision-toodo-cards.ts");
  const [sub, ...subArgs] = rest;
  const chat = () => toodoChat(deps.tunables.toodoWriter);
  const context: import("./owner-decisions.ts").DecisionContext = { config, now: realClock.now, home: homedir(), toodo: chat, taskNotes: new ToodoWriter(deps.tunables.toodoWriter),
    taskTitle: async (task) => (await new ToodoClient(deps.tunables.toodoEvents).task(task))?.title,
  };
  if (sub === "open") {
    const usage = "usage: dori decision open --question TEXT --option TEXT --option TEXT [...] --recommend N --reason TEXT --waiting TEXT --kind 2fa|cost|product|secret|irreversible [--doc \"<document and item>\"] [--task N] [--lane KEY | --relay-to KEY] [--thread REF | --no-origin] [--nonblocking [--follow-up]] [--remind-at WHEN] [--from-event EVENT_ID]\n       dori decision open --request --question \"<what is needed>\" --reason TEXT --waiting TEXT --kind 2fa|cost|product|secret|irreversible [--secret NAME | --file PATH] [--task N] [--lane KEY | --relay-to KEY] [--thread REF | --no-origin] [--nonblocking] [--remind-at WHEN] [--from-event EVENT_ID]\n       --remind-at: no owner reminder before WHEN, an ISO-8601 date or date and time in displayTimeZone (2026-12-20, 2026-12-20T10:00) or with an offset (2026-12-20T10:00+09:00)";
    const refuse = (reason: string): never => {
      console.error(`DECISION_REFUSED ${reason}`);
      return die(usage, 2);
    };
    const { unansweredOwnerMessages } = await import("./inbox.ts");
    const unanswered = unansweredOwnerMessages(config.stateDir);
    if (unanswered) refuse(`${unanswered}, then open the decision again`);
    const parsed = (() => {
      try {
        return parseArgs({
          args: subArgs, allowPositionals: false, strict: true,
          options: {
            question: { type: "string" }, option: { type: "string", multiple: true }, recommend: { type: "string" }, reason: { type: "string" },
            waiting: { type: "string" }, task: { type: "string" }, lane: { type: "string" }, thread: { type: "string" },
            nonblocking: { type: "boolean" }, "follow-up": { type: "boolean" }, "from-event": { type: "string" }, request: { type: "boolean" }, file: { type: "string" }, secret: { type: "string" },
            "no-origin": { type: "boolean" }, "relay-to": { type: "string" }, doc: { type: "string" }, kind: { type: "string" }, "remind-at": { type: "string" },
          },
        });
      } catch (e) { return refuse(e instanceof Error ? e.message : String(e)); }
    })();
    const v = parsed.values;
    const request = v.request === true;
    if (request && (v.option !== undefined || v.recommend !== undefined)) refuse("a --request takes no --option or --recommend");
    if (!request && v.file !== undefined) refuse("--file goes only with --request");
    if (!request && v.secret !== undefined) refuse("--secret goes only with --request");
    if (request && v.doc !== undefined) refuse("--doc goes only with a decision (--option), not with --request");
    if (v["follow-up"] === true && request) refuse("--follow-up goes only with a decision (--option), not with --request");
    if (v["follow-up"] === true && v.nonblocking !== true) refuse("a --follow-up card is nonblocking: add --nonblocking");
    const secret = v.secret?.trim();
    const problem = request
      ? inputRequestProblem({ need: v.question, reason: v.reason, waiting: v.waiting, ...(v.file !== undefined ? { file: v.file } : {}), ...(secret !== undefined ? { secret } : {}) })
      : decisionChoicesProblem({ question: v.question, options: v.option, recommend: v.recommend, reason: v.reason, waiting: v.waiting, ...(v.doc !== undefined ? { doc: v.doc } : {}) });
    if (problem) refuse(problem);
    const kindProblem = ownerDecisionKindProblem({ kind: v.kind?.trim(), question: v.question });
    if (kindProblem) refuse(kindProblem);
    let remindAt: number | undefined;
    if (v["remind-at"] !== undefined) {
      const { isoInstant } = await import("./display-time.ts");
      remindAt = isoInstant(v["remind-at"].trim(), config.displayTimeZone)
        ?? refuse(`--remind-at "${v["remind-at"]}" is not an ISO-8601 date or date and time: pass a day such as 2026-12-20, a time such as 2026-12-20T10:00 (both in displayTimeZone), or one with an offset such as 2026-12-20T10:00+09:00`);
    }
    let task: number | undefined;
    if (v.task !== undefined) {
      if (!/^[1-9]\d*$/.test(v.task.trim())) refuse(`--task must be a positive integer, got "${v.task}"`);
      task = Number(v.task.trim());
    }
    // --relay-to names the lane as --lane does and also types the close text into it (decision-relay.ts).
    const relayTo = v["relay-to"]?.trim() || undefined;
    if (v["relay-to"] !== undefined && !relayTo) refuse("--relay-to needs a lane key");
    if (relayTo && v.lane?.trim() && v.lane.trim() !== relayTo) refuse(`--lane ${v.lane.trim()} and --relay-to ${relayTo} name different lanes`);
    const laneKey = relayTo ?? (v.lane?.trim() || undefined);
    const found = laneKey === undefined ? undefined : await deps.registry.read(laneKey);
    if (laneKey !== undefined && !found) refuse(`unknown ${relayTo ? "--relay-to" : "--lane"} ${laneKey}: no registered lane has this key`);
    task ??= found?.task ?? found?.parentTask;
    const thread = v.thread?.trim();
    // A Toodo thread origin puts the card in that thread when the decision has no task (decision-toodo.ts toodoDecisionPlace).
    if (thread !== undefined && !TOODO_THREAD_REF.test(thread)) refuse(`--thread ${thread} is not a thread ref such as toodo:thread/<id>`);
    const laneThread = found?.thread && TOODO_THREAD_REF.test(found.thread) ? found.thread : undefined;
    const noOrigin = v["no-origin"] === true;
    if (noOrigin && thread !== undefined) refuse("--no-origin cannot go with --thread");
    const origin = noOrigin ? undefined : thread ?? laneThread;
    const fromEvent = v["from-event"]?.trim();
    const { recordResolved, validEventId } = await import("./decision-obligations.ts");
    if (fromEvent !== undefined && !validEventId(fromEvent)) refuse(`--from-event ${fromEvent} is not an event id`);
    const asked = request
      ? od.requestSpec({ need: oneLine(v.question ?? ""), reason: oneLine(v.reason ?? ""), waiting: oneLine(v.waiting ?? ""), blocking: v.nonblocking !== true, ...(v.file !== undefined ? { file: oneLine(v.file) } : {}), ...(secret !== undefined ? { secret } : {}) })
      : { question: oneLine(v.question ?? ""), options: (v.option ?? []).map((text) => oneLine(text)), recommend: Number((v.recommend ?? "").trim()),
        reason: oneLine(v.reason ?? ""), waiting: oneLine(v.waiting ?? ""), blocking: v.nonblocking !== true, ...(v.doc !== undefined ? { doc: oneLine(v.doc) } : {}) };
    const opened = await od.openOwnerDecision(context, {
      ...asked, source: "lead",
      ...(task !== undefined ? { task } : {}), ...(laneKey ? { lane: laneKey } : {}), ...(relayTo ? { relayTo } : {}), ...(origin ? { origin } : {}),
      ...(remindAt !== undefined ? { remindAt } : {}), ...(v["follow-up"] === true ? { followUp: true as const } : {}),
    }).catch((e: unknown) => {
      if (e instanceof ds.OwnerDecisionError) die(e.message, 1);
      throw e;
    });
    const d = opened.decision;
    console.log(`DECISION_OPENED ${d.id} ${od.decisionRef(d)}${d.kind === "request" ? " request" : ""}`);
    if (opened.pointerError) console.error(`DECISION_POINTER_NOT_POSTED ${d.id} ${opened.pointerError}`);
    if (fromEvent !== undefined) {
      recordResolved(config.stateDir, fromEvent, realClock.now(), `decision ${d.id}`);
      console.log(`DECISION_SOURCE_RESOLVED ${d.id} ${fromEvent}`);
    }
    return 0;
  }
  if (sub === "close") {
    const usage = "usage: dori decision close <id> --text TEXT [--owner-text TEXT] [--choice N] [--from CHANNEL/MESSAGE] [--cancel] [--tasks N]\n"
      + "       --text - (or --owner-text -) reads that text from stdin; pass it through a quoted heredoc (--text - <<'EOF' ... EOF) so backticks, quotes, $ and line breaks arrive as written";
    const parsed = (() => {
      try {
        return parseArgs({
          args: subArgs, allowPositionals: true, strict: true,
          options: {
            text: { type: "string" }, "owner-text": { type: "string" }, choice: { type: "string" }, from: { type: "string" }, cancel: { type: "boolean" },
            tasks: { type: "string" },
          },
        });
      } catch (e) { return die(`${e instanceof Error ? e.message : String(e)}\n${usage}`, 2); }
    })();
    const [id, ...extra] = parsed.positionals;
    const { choice, from, cancel, tasks } = parsed.values;
    // `-` reads the text from stdin, so a text with backticks, quotes, $ or line breaks never passes through a shell.
    if (parsed.values.text === "-" && parsed.values["owner-text"] === "-") {
      die(`--text - and --owner-text - cannot both read stdin; pass one of them inline (a quoted heredoc goes to only one)\n${usage}`, 2);
    }
    const fromStdin = async (value: string | undefined): Promise<string | undefined> => value === "-" ? await Bun.stdin.text() : value;
    const text = await fromStdin(parsed.values.text);
    const ownerText = await fromStdin(parsed.values["owner-text"]);
    if (!id || extra.length || !text?.trim() || (ownerText !== undefined && !ownerText.trim()) || (choice !== undefined && !/^\d+$/.test(choice.trim()))
      || (from !== undefined && !od.isAnswerRef(from.trim())) || (cancel && choice !== undefined)
      || (tasks !== undefined && !/^[1-9]\d*$/.test(tasks.trim()))) die(usage, 2);
    const receipts = toodoAnswerReceipts(config.stateDir, chat);
    const closed = await od.closeOwnerDecision({ ...context, receipts: {
      ack: (_channel, message) => receipts.ack(message),
      handled: receipts.handled,
    } }, id ?? "", {
      text: (text ?? "").trim(), ...(ownerText !== undefined ? { ownerText: ownerText.trim() } : {}), ...(choice !== undefined ? { choice: Number(choice.trim()) } : {}),
      ...(from !== undefined ? { from: from.trim() } : {}), ...(cancel ? { cancel: true } : {}),
      ...(tasks !== undefined ? { tasks: Number(tasks.trim()) } : {}),
    }).catch((e: unknown) => {
      if (!(e instanceof ds.OwnerDecisionError)) throw e;
      for (const line of e.lines) console.log(line);
      return die(e.message, e.code === "DECISION_NOT_CLOSED" ? 1 : 2);
    });
    const did = closed.decision.id;
    console.log(`DECISION_CLOSED ${did}`);
    if (closed.review) console.log(`DECISION_REVIEW_RECORDED ${did} job=${closed.review.jobId} outcome=${closed.review.outcome}`);
    const { relayDecisionClose, relayLine } = await import("./decision-relay.ts");
    const relayed = relayLine(await relayDecisionClose(deps, closed.decision));
    if (relayed) console.log(relayed);
    for (const line of closed.answers ? od.answerOutcomeLines(closed.answers) : []) console.log(line);
    if (closed.resolved) console.log(`DECISION_RESOLVED_EVENT ${did} ${closed.resolved}`);
    return 0;
  }
  if (sub === "interview") {
    const usage = "usage: dori decision interview --doc PATH (--task N | --lane KEY) [--answer dN=K|dN=@TOKEN]";
    const parsed = (() => {
      try {
        return parseArgs({ args: subArgs, allowPositionals: false, strict: true, options: { doc: { type: "string" }, task: { type: "string" }, lane: { type: "string" }, answer: { type: "string" } } });
      } catch (e) { return die(`${e instanceof Error ? e.message : String(e)}\n${usage}`, 2); }
    })();
    const { doc, answer } = parsed.values;
    const laneKey = parsed.values.lane?.trim() || undefined;
    if (!doc?.trim() || (parsed.values.task !== undefined && !/^[1-9]\d*$/.test(parsed.values.task.trim()))) die(usage, 2);
    const found = laneKey === undefined ? undefined : await deps.registry.read(laneKey);
    if (laneKey !== undefined && !found) die(`INTERVIEW_REFUSED unknown --lane ${laneKey}: no registered lane has this key`, 2);
    const task = (parsed.values.task !== undefined ? Number(parsed.values.task.trim()) : found?.task ?? found?.parentTask)
      ?? die(`INTERVIEW_REFUSED the interview needs its task: --task N (or --lane KEY of a lane with a task)\n${usage}`, 2);
    const { readFileSync, writeFileSync } = await import("node:fs");
    const { basename } = await import("node:path");
    const dd = await import("./runner/decision-doc.ts");
    const path = (doc ?? "").trim();
    let text = (() => {
      try { return readFileSync(path, "utf8"); }
      catch (e) { return die(`INTERVIEW_REFUSED cannot read ${path} (${e instanceof Error ? e.message : String(e)}); pass the document's path with --doc`, 2); }
    })();
    if (answer !== undefined) {
      const parsedAnswer = dd.parseInterviewAnswer(answer, realClock.now())
        ?? die(`--answer takes dN=K for a card or dN=@TOKEN for a form\n${usage}`, 2);
      const { decision: id, choice } = parsedAnswer;
      const applied = dd.applyInterviewAnswer(text, parsedAnswer);
      if ("problem" in applied) return die(`INTERVIEW_REFUSED ${applied.problem}; nothing written to ${path}`, 2);
      // A form's document is written before closing its card, so a failed write cannot lock the owner's answers.
      if (parsedAnswer.form) writeFileSync(path, applied.text);
      if (ds.readDecisions(config.stateDir).decisions.some((d) => d.id === id && d.state !== "closed")) {
        const receipts = toodoAnswerReceipts(config.stateDir, chat);
        await od.closeOwnerDecision({ ...context, receipts: { ack: (_channel, message) => receipts.ack(message), handled: receipts.handled } }, id, {
          text: `${basename(path)}에 기록하고 다음 항목으로 넘어갑니다.`, ...(choice === undefined ? {} : { choice }),
        }).catch((e: unknown) => { if (e instanceof ds.OwnerDecisionError) die(e.message, 1); throw e; });
        console.log(`DECISION_CLOSED ${id}`);
      }
      if (!parsedAnswer.form) writeFileSync(path, applied.text);
      text = applied.text;
      console.log(`INTERVIEW_RECORDED ${id} ${applied.closed.map((i) => i.id).join(",")} in ${path}`);
    }
    const items = dd.parseDecisionDoc(text);
    if (items.problems.length) die(`INTERVIEW_REFUSED ${path}: ${items.problems.join("; ")}. Fix the decision section (its form: references/scripts.md, dori report <key> interview), or ask a single decision with dori decision open --doc`, 2);
    const name = basename(path);
    const form = dd.interviewForm(items, path);
    if (form) {
      if ("problem" in form) return die(`INTERVIEW_REFUSED ${path}: ${form.problem}`, 2);
      const opened = await od.openOwnerDecision(context, { ...form, source: "lead", task, ...(laneKey ? { lane: laneKey } : {}) })
        .catch((e: unknown) => { if (e instanceof ds.OwnerDecisionError) die(e.message, 1); throw e; });
      console.log(`DECISION_OPENED ${opened.decision.id} ${od.decisionRef(opened.decision)}`);
      if (opened.pointerError) console.error(`DECISION_POINTER_NOT_POSTED ${opened.decision.id} ${opened.pointerError}`);
      console.log(`INTERVIEW_ASKED form ${form.form.items.length} items: once the owner submits, run the recording command in the answer`);
      return 0;
    }
    const next = dd.interviewQuestion(items, name);
    if (next) {
      const opened = await od.openOwnerDecision(context, { ...next.choices, source: "lead", task, ...(laneKey ? { lane: laneKey } : {}) })
        .catch((e: unknown) => { if (e instanceof ds.OwnerDecisionError) die(e.message, 1); throw e; });
      const step = next.choices.interview;
      console.log(`DECISION_OPENED ${opened.decision.id} ${od.decisionRef(opened.decision)}`);
      if (opened.pointerError) console.error(`DECISION_POINTER_NOT_POSTED ${opened.decision.id} ${opened.pointerError}`);
      console.log(`INTERVIEW_ASKED ${next.item.id} ${step?.step ?? 0}/${step?.total ?? 0}: once the owner answers, run dori decision interview --doc ${path} --task ${task} --answer ${opened.decision.id}=K`);
      return 0;
    }
    const summary = dd.interviewSummary(items, name) ?? "";
    const title = await context.taskTitle?.(task).catch(() => undefined);
    const place = await chat().taskThread(task, title ?? "");
    await chat().reply(place, summary);
    for (const note of dd.interviewRestNotes(summary)) {
      await context.taskNotes?.addProgressNote(task, note, "decision").catch((e: unknown) => { console.error(`TOODO_TASK_NOTE_FAILED #${task} interview decision: ${e instanceof Error ? e.message : String(e)}`); });
    }
    console.log(`INTERVIEW_DONE ${name} ${items.items.length} items: the summary is posted in task #${task}'s thread`);
    return 0;
  }
  if (sub === "list") {
    const usage = "usage: dori decision list [--all] [--json]";
    const parsed = (() => {
      try {
        return parseArgs({ args: subArgs, allowPositionals: false, strict: true, options: { all: { type: "boolean" }, json: { type: "boolean" } } });
      } catch (e) { return die(`${e instanceof Error ? e.message : String(e)}\n${usage}`, 2); }
    })();
    const now = realClock.now();
    const listed = ds.readDecisions(config.stateDir).decisions
      .filter((d) => d.state !== "closed" || (parsed.values.all === true && d.closedAt !== undefined && now - d.closedAt <= ds.DECISION_LIST_CLOSED_MS))
      .sort((a, b) => a.openedAt - b.openedAt);
    if (parsed.values.json) console.log(JSON.stringify(listed, null, 2));
    else if (!listed.length) console.log("DECISION_NONE");
    else for (const d of listed) console.log(od.decisionListLine(d, now));
    return 0;
  }
  die("usage: dori decision open|close|interview|list (dori decision open --help)", 2);
  return 0;
};
