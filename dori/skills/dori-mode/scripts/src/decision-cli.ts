import { homedir } from "node:os";
import { parseArgs } from "node:util";

import type { FlowDeps } from "./done-flow.ts";
import { toodoChat } from "./messenger/toodo-chat.ts";
import { realClock } from "./run.ts";
import { ToodoClient, ToodoWriter } from "./toodo-client.ts";

export type DecisionCliDeps = {
  readonly flow: FlowDeps;
  readonly die: (message: string, code?: number) => never;
};

/**
 * `dori decision close|interview --answer|list` for the lead (open is refused); a refusal or failure ends the process
 * through die.
 */
export const decisionMain = async (rest: string[], { flow: deps, die }: DecisionCliDeps): Promise<number> => {
  const { config } = deps;
  // `dori decision close|interview|list`: owner decisions (owner-decisions.ts), lead-only.
  const { callerLane, laneDecisionRefusal } = await import("./lane-perms.ts");
  const refusal = laneDecisionRefusal(callerLane());
  if (refusal) die(refusal);
  const od = await import("./owner-decisions.ts");
  const ds = await import("./decision-store.ts");
  const { toodoAnswerReceipts } = await import("./decision-toodo-cards.ts");
  const [sub, ...subArgs] = rest;
  const chat = () => toodoChat(deps.tunables.toodoWriter);
  const context: import("./owner-decisions.ts").DecisionContext = { config, now: realClock.now, home: homedir(), toodo: chat, taskNotes: new ToodoWriter(deps.tunables.toodoWriter),
    taskInfo: (task) => new ToodoClient(deps.tunables.toodoEvents).task(task),
  };
  if (sub === "open") {
    console.error(`DECISION_REFUSED the lead no longer opens owner questions or forms: ask the owner in a plain chat message with dori send (for example "How should I proceed: A or B?"), and record the open question (what you asked, where, and what work waits on it) in memory or the registry so a fresh lead picks it up when the owner's answer arrives as an ordinary INBOUND message`);
    return die("usage: dori decision close|interview --answer|list (dori decision open was removed)", 2);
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
    const usage = "usage: dori decision interview --doc PATH (--task N | --lane KEY) --answer dN=@TOKEN";
    const parsed = (() => {
      try {
        return parseArgs({ args: subArgs, allowPositionals: false, strict: true, options: { doc: { type: "string" }, task: { type: "string" }, lane: { type: "string" }, answer: { type: "string" } } });
      } catch (e) { return die(`${e instanceof Error ? e.message : String(e)}\n${usage}`, 2); }
    })();
    const { doc, answer } = parsed.values;
    if (answer === undefined) {
      console.error(`INTERVIEW_REFUSED opening an interview was removed: the lead no longer opens owner questions or forms: ask the owner in a plain chat message with dori send (for example "How should I proceed: A or B?"), and record the open question (what you asked, where, and what work waits on it) in memory or the registry so a fresh lead picks it up when the owner's answer arrives as an ordinary INBOUND message`);
      return die(usage, 2);
    }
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
        ?? die(`--answer takes dN=@TOKEN from the submitted form\n${usage}`, 2);
      const { decision: id } = parsedAnswer;
      const applied = dd.applyInterviewAnswer(text, parsedAnswer);
      if ("problem" in applied) return die(`INTERVIEW_REFUSED ${applied.problem}; nothing written to ${path}`, 2);
      // A form's document is written before closing its card, so a failed write cannot lock the owner's answers.
      writeFileSync(path, applied.text);
      if (ds.readDecisions(config.stateDir).decisions.some((d) => d.id === id && d.state !== "closed")) {
        const receipts = toodoAnswerReceipts(config.stateDir, chat);
        await od.closeOwnerDecision({ ...context, receipts: { ack: (_channel, message) => receipts.ack(message), handled: receipts.handled } }, id, {
          text: `${basename(path)}에 기록했습니다.`,
        }).catch((e: unknown) => { if (e instanceof ds.OwnerDecisionError) die(e.message, 1); throw e; });
        console.log(`DECISION_CLOSED ${id}`);
      }
      text = applied.text;
      console.log(`INTERVIEW_RECORDED ${id} ${applied.closed.map((i) => i.id).join(",")} in ${path}`);
    }
    const items = dd.parseDecisionDoc(text);
    if (items.problems.length) die(`INTERVIEW_REFUSED ${path}: ${items.problems.join("; ")}. Fix the decision section (its form: references/scripts.md, dori report <key> interview)`, 2);
    const name = basename(path);
    if (dd.interviewForm(items, path)) {
      console.log(`INTERVIEW_RECORDED_ONLY ${path} still has unanswered items: ask the owner for them in a plain chat message with dori send`);
      return 0;
    }
    const summary = dd.interviewSummary(items, name) ?? "";
    const read = await od.readTask(context, task);
    const problem = read && od.unstartedTaskProblem(task, read, {
      instead: "pass --lane KEY of a running lane",
      started: `Start it first (dori launch <key> --task ${task}) and run the interview again, or pass --lane KEY of a running lane`,
    });
    if (problem) die(`INTERVIEW_REFUSED ${problem}`, 1);
    const place = await chat().taskThread(task, read?.info?.title ?? "");
    await chat().reply(place, summary);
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
  die("usage: dori decision close|interview --answer|list", 2);
  return 0;
};
