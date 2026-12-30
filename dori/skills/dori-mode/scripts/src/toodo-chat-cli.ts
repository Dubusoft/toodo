import { existsSync, readFileSync, statSync } from "node:fs";
import { basename } from "node:path";
import { parseArgs } from "node:util";

import type { FlowDeps } from "./done-flow.ts";
import { clearAwaitingReply, recordAcked, recordAwaitingReply, recordSeen, sendToodoUnread, staleOwnerMessages } from "./inbox.ts";
import { isToodoRef, parseToodoRef, TOODO_FILES_MAX, toodoChat, toodoChatEventId, toodoRef } from "./messenger/toodo-chat.ts";
import { openLaneMessages } from "./lane-messages.ts";
import { launchPromise, recordLaunchPromise } from "./launch-promise.ts";
import { answerCommand, OwnerQuestionRefused, OwnerQuestions, questionServer } from "./owner-questions.ts";
import { banmalEndings, claimProblems, fileSecretProblems, labelFormProblems, leakProblems, problemText, toneProblems } from "./owner-post.ts";
import type { Lane } from "./registry.ts";
import { unreadTaskClaims } from "./task-claims.ts";
import { threadRefusal } from "./thread-guard.ts";
import type { ToodoChat, ToodoPlace } from "./messenger/toodo-chat.ts";

const ids = (values: readonly string[], die: (message: string) => never, usage: string): number[] =>
  values.map((v) => (/^[1-9]\d*$/.test(v) ? Number(v) : die(usage)));

/** One SEND_TONE_WARNING stderr line when `text` has Korean sentences in informal speech; the send still posts. */
const warnTone = (text: string): void => {
  const informal = banmalEndings(text);
  if (informal.length) console.error(`SEND_TONE_WARNING ${informal.join(", ")}: end these sentences in polite speech (…요 or …니다); posted anyway`);
};

/** A posted text that promises a launch leaves a receipt the next `dori launch` or `dori wait` settles (launch-promise.ts). */
const notePromise = (flow: FlowDeps, text: string, place: string, message: number): void => {
  const phrase = launchPromise(text);
  if (phrase) recordLaunchPromise(flow.config.stateDir, flow.clock.now(), place, String(message), phrase);
};

/**
 * The read receipt on owner messages (`dori ack`, and `dori inbox take` for the ones it prints): acks them in Toodo,
 * records them seen, acked and awaiting a reply, shows the typing dots once per place, and prints `ACKED <ref> <id>`
 * for each. Throws when Toodo refuses the ack; then nothing is recorded.
 */
export const ackOwnerMessages = async (
  flow: Pick<FlowDeps, "config" | "clock">, chat: ToodoChat, pairs: readonly { readonly ref: string; readonly id: number }[],
): Promise<void> => {
  // The dots show where the acked messages are, once per place.
  const places = new Map(pairs.map((p) => {
    const place = parseToodoRef(p.ref);
    return [toodoRef(place), place] as const;
  }));
  await chat.ack(pairs.map((p) => p.id));
  recordSeen(flow.config.stateDir, pairs.map((p) => toodoChatEventId(p.id)));
  recordAcked(flow.config.stateDir, pairs.map((p) => toodoChatEventId(p.id)), flow.clock.now());
  recordAwaitingReply(flow.config.stateDir, pairs.map((p) => ({ ref: toodoRef(parseToodoRef(p.ref)), id: p.id })), flow.clock.now());
  try {
    for (const place of places.values()) await chat.typing(place, true);
  } catch { console.error("ACK_TYPING_FAILED toodo: the typing dots could not be set; the messages are acked"); }
  for (const p of pairs) console.log(`ACKED ${p.ref} ${p.id}`);
};

/**
 * `dori send|ack|handled|typing` on the Toodo chat, through toodo-server's MCP chat tools with the `mcp-token`:
 *   send toodo --to REF --text TEXT [--handles ID,...] [--file PATH ...] [--force]
 *                                                        Dori's message at REF with the files attached (up to 10; then
 *                                                        --text may be left out); it marks the listed messages handled.
 *                                                        Refused with SEND_STALE (exit 3) while REF holds owner
 *                                                        messages the lead has not seen; --force skips that check.
 *                                                        With --handles, warns SEND_TOODO_UNREAD (stderr, still
 *                                                        posted) when a reply naming a task (#N) went out and the
 *                                                        lead session read no Toodo task since those messages
 *                                                        arrived. A text that claims work landed or
 *                                                        was resolved without a task number or PR, or that holds a
 *                                                        banned term (config ownerBannedTerms) or puts off an approved
 *                                                        decision, is refused (SEND_REFUSED); a Korean sentence in
 *                                                        informal speech warns SEND_TONE_WARNING (stderr, still posted).
 *                                                        A closed thread, or a done task's thread without --handles,
 *                                                        is refused with its follow-up threads (SEND_THREAD_CLOSED).
 *                                                        A text or file that holds a secret is refused (SEND_REFUSED)
 *   ack REF ID [REF ID ...]                              read receipts on the owner's messages, and the typing dots on
 *                                                        at each REF; until a send at REF (or handled) answers them,
 *                                                        launch is refused
 *   handled REF ID (--reply ID | --task ID)              the owner's message handled by Dori's reply or a task
 *   typing REF [--off]                                   the typing dots at REF, where the reply goes
 * REF is `toodo:channel/<id>`, `toodo:thread/<id>` or `toodo` (the default room), as INBOUND lines name it.
 */
export const toodoChatMain = async (
  [command = "", ...rest]: readonly string[],
  d: {
    readonly flow: FlowDeps; readonly die: (message: string, code?: number) => never; readonly opt: (name: string) => string | undefined;
    readonly need: (name: string) => string; readonly values?: { readonly [name: string]: unknown };
  },
): Promise<number> => {
  const { flow, die } = d;
  const chat = toodoChat(flow.tunables.toodoWriter);
  switch (command) {
    case "send": {
      // A lead session that has not confirmed reading the current skill posts nothing (SKILL_UNREAD, exit 3).
      const { requireSkillRead } = await import("./read-receipts.ts");
      requireSkillRead(flow.config.stateDir, die);
      const usage = "usage: dori send [toodo] --to REF --text TEXT [--handles ID,...] [--file PATH ...] | dori send --to <a lane's task thread> --text SUBJECT --owner TEXT|none --next TEXT|none [--lane KEY] [--next-by lead|lane|auto] [--reason TEXT] [--link URL]...";
      const place = parseToodoRef(d.opt("to") ?? "toodo");
      const handles = d.opt("handles");
      const answered = handles === undefined ? [] : ids(handles.split(",").map((v) => v.trim()), die, "--handles takes Toodo message ids separated by commas");
      // --file repeats, which the shared flags (one --file for decision) do not read: take every one from the arguments.
      const own = parseArgs({ args: [...rest], allowPositionals: true, strict: false, options: { file: { type: "string", multiple: true }, force: { type: "boolean" } } }).values;
      const paths = own.file;
      const files = (Array.isArray(paths) ? paths : []).map((p) => (typeof p === "string" ? p.trim() : ""));
      if (files.some((p) => !p)) die("--file takes a file path");
      if (files.length > TOODO_FILES_MAX) die(`a Toodo chat message takes at most ${TOODO_FILES_MAX} files`);
      for (const p of files) if (!existsSync(p) || !statSync(p).isFile()) die(`SEND_NOT_POSTED --file ${p}: not a readable file`);
      const text = d.opt("text") ?? "";
      if (!text && !files.length) die(usage);
      const read = files.map((p) => ({ name: basename(p), data: new Uint8Array(readFileSync(p)), contentType: Bun.file(p).type }));
      const fileSecrets = fileSecretProblems(read);
      const messages = openLaneMessages(flow.config);
      try {
        const questions = new OwnerQuestions(messages);
        const server = questionServer(flow.tunables.toodoWriter.url);
        const q = questions.leadTarget(server, place, answered);
        if (q) {
          const claims = [
            ...leakProblems(text).filter((p) => p.code === "SECRET"), ...labelFormProblems(text), ...fileSecrets, ...claimProblems(text), ...toneProblems(text, { bannedTerms: flow.config.ownerBannedTerms }),
          ];
          if (claims.length) return die(`SEND_REFUSED ${problemText(claims)}; rewrite the text and send again`);
          warnTone(text);
          const reserved = questions.reserve(server, q.message_id, { kind: "lead" }, text,
            read.map((f) => ({ name: f.name, contentType: f.contentType, base64: Buffer.from(f.data).toString("base64") })), flow.clock.now());
          let sent;
          try { sent = await questions.publish(reserved, chat, flow.clock.now); }
          catch (e) {
            if (e instanceof OwnerQuestionRefused) throw e;
            throw new Error(`${e instanceof Error ? e.message : String(e)}; retry the exact original text and files: ${answerCommand(q)}`, { cause: e });
          }
          if (!sent) return die(`question ${q.message_id}: keyed reply is unavailable; restore effect_key, then repeat the exact original text and files: ${answerCommand(q)}`);
          clearAwaitingReply(flow.config.stateDir, toodoRef(place), answered);
          notePromise(flow, text, toodoRef(sent.place), sent.id);
          console.log(`SENT toodo:${sent.id} ${toodoRef(sent.place)}${sent.attachments.length ? ` files=${sent.attachments.join(",")}` : ""}${sent.replayed ? " replayed" : ""}`);
          return 0;
        }
      } catch (e) {
        if (e instanceof OwnerQuestionRefused) return die(`SEND_REFUSED ${e.message}`);
        throw e;
      } finally { messages.close(); }
      // A lane's task thread holds its results: a result goes through the owner post contract, free text only answers an owner message.
      const work = place.kind === "thread" ? await workThreadLanes(flow, chat, place) : [];
      if (work.length && (d.opt("owner") !== undefined || d.opt("next") !== undefined)) {
        const code = await sendResult(flow, chat, place, work, text, d);
        clearAwaitingReply(flow.config.stateDir, toodoRef(place), answered);
        return code;
      }
      const refused = await threadRefusal(chat, place, { answering: answered.length > 0 });
      if (refused) return die(`SEND_THREAD_CLOSED ${refused}`);
      if (work.length && !answered.length) {
        return die(`SEND_WORK_THREAD ${toodoRef(place)} is the task thread of lane ${work.map((l) => l.key).join(", ")}: post a result there with dori send --to ${toodoRef(place)} --text SUBJECT --owner TEXT|none --next TEXT|none (or dori reported <key>), or answer an owner message with --handles <id>`);
      }
      const leaks = [
        ...leakProblems(text, { laneKeys: work.map((l) => l.key) }), ...labelFormProblems(text), ...fileSecrets, ...claimProblems(text), ...toneProblems(text, { bannedTerms: flow.config.ownerBannedTerms }),
      ];
      if (leaks.length) return die(`SEND_REFUSED ${problemText(leaks)}; rewrite the text and send again`);
      // A follow-up the owner sent while this reply was written is shown instead of posting, so the reply can merge it.
      if (own.force !== true) {
        const stale = staleOwnerMessages(flow.config.stateDir, toodoRef(place), answered);
        if (stale.count) {
          console.log(`SEND_STALE ${stale.count}`);
          for (const line of stale.lines) console.log(line);
          return 3;
        }
      }
      // The lead's own session file (inherited from omo) tells which tasks it read, and whether it read Toodo since the
      // handled messages arrived.
      const unreadTasks = unreadTaskClaims(text, process.env.PI_SESSION_FILE);
      if (unreadTasks) {
        console.log(unreadTasks);
        return 3;
      }
      const unread = sendToodoUnread(flow.config.stateDir, toodoRef(place), answered, text, process.env.PI_SESSION_FILE);
      const attachments: number[] = [];
      for (const f of read) attachments.push((await chat.upload(f)).id);
      if (files.length && !answered.length && place.kind === "thread") {
        // An assignment may have landed while awaiting an upload.
        const current = openLaneMessages(flow.config);
        try { new OwnerQuestions(current).leadTarget(questionServer(flow.tunables.toodoWriter.url), place, answered); }
        catch (e) {
          if (e instanceof OwnerQuestionRefused) return die(`SEND_REFUSED ${e.message}`);
          throw e;
        } finally { current.close(); }
      }
      warnTone(text);
      const sent = await chat.reply(place, text, answered, attachments);
      clearAwaitingReply(flow.config.stateDir, toodoRef(place), answered);
      notePromise(flow, text, toodoRef(sent.place), sent.id);
      console.log(`SENT toodo:${sent.id} ${toodoRef(sent.place)}${attachments.length ? ` files=${sent.attachments.map((a) => a.id).join(",")}` : ""}`);
      if (unread) console.error(unread);
      return 0;
    }
    case "ack": {
      const usage = "usage: dori ack REF ID [REF ID ...] (REF a Toodo chat ref, ID its message id)";
      if (!rest.length || rest.length % 2) die(usage);
      const pairs: { ref: string; id: number }[] = [];
      for (let i = 0; i < rest.length; i += 2) {
        const ref = rest[i] ?? "";
        if (!isToodoRef(ref)) die(usage);
        pairs.push({ ref, id: ids([rest[i + 1] ?? ""], die, usage)[0] ?? die(usage) });
      }
      await ackOwnerMessages(flow, chat, pairs);
      return 0;
    }
    case "handled": {
      const parsed = parseArgs({ args: [...rest], allowPositionals: true, options: { reply: { type: "string" }, task: { type: "string" } } });
      const usage = "usage: dori handled REF ID (--reply ID | --task ID) (REF a Toodo chat ref)";
      const [ref, message, ...extra] = parsed.positionals;
      if (!ref || !message || extra.length || (parsed.values.reply === undefined) === (parsed.values.task === undefined)) die(usage);
      const [id = 0, link = 0] = ids([message ?? "", parsed.values.reply ?? parsed.values.task ?? ""], die, usage);
      await chat.markHandled(id, parsed.values.reply !== undefined ? { replyId: link } : { taskId: link });
      clearAwaitingReply(flow.config.stateDir, undefined, [id]);
      console.log(`HANDLED ${ref} ${id} ${parsed.values.reply !== undefined ? `reply ${link}` : `task #${link}`}`);
      return 0;
    }
    case "typing": {
      const parsed = parseArgs({ args: [...rest], allowPositionals: true, options: { off: { type: "boolean" } } });
      const [ref, ...extra] = parsed.positionals;
      if (ref === undefined || extra.length) return die("usage: dori typing REF [--off] (REF a Toodo chat ref)");
      const place = parseToodoRef(ref);
      const on = parsed.values.off !== true;
      await chat.typing(place, on);
      console.log(`TYPING ${toodoRef(place)} ${on ? "on" : "off"}`);
      return 0;
    }
  }
  return die(`unknown Toodo chat command ${command}`);
};

/**
 * The lanes whose task thread `place` is, open or closed: one bound to it by ref, or one whose task the thread follows
 * (both task ids known and equal).
 */
const workThreadLanes = async (flow: FlowDeps, chat: ToodoChat, place: ToodoPlace): Promise<Lane[]> => {
  const ref = toodoRef(place);
  const taskId = (await chat.threads()).find((t) => t.id === place.id)?.taskId;
  const lanes = await flow.registry.list();
  return lanes.filter((lane) => lane.thread === ref || (taskId !== undefined && lane.task !== undefined && lane.task === taskId));
};

/**
 * A result posted into a lane's task thread with `dori send`: the same owner post as `dori reported` (lane-state.ts
 * publishPersonPost), for the lane `--lane` names or the thread's only lane, and only when `place` is that lane's task thread.
 */
const sendResult = async (
  flow: FlowDeps, chat: ToodoChat, place: ToodoPlace, work: readonly Lane[], text: string,
  d: { readonly die: (message: string, code?: number) => never; readonly opt: (name: string) => string | undefined; readonly values?: { readonly [name: string]: unknown } },
): Promise<number> => {
  const { die } = d;
  const keys = [...new Set(work.map((l) => l.key))];
  const named = d.opt("lane");
  if (named === undefined && keys.length > 1) return die(`SEND_REFUSED ${toodoRef(place)} is the task thread of lanes ${keys.join(", ")}: name one with --lane KEY`);
  const lane = named === undefined ? work[0] : work.find((l) => l.key === named);
  if (!lane) return die(`SEND_REFUSED lane ${named} is not one of this thread's lanes (${keys.join(", ")}); name one with --lane KEY`);
  if (lane.task === undefined || (await chat.taskThread(lane.task, lane.title)).id !== place.id) {
    return die(`SEND_REFUSED ${toodoRef(place)} is not lane ${lane.key}'s task thread; send its result there`);
  }
  const { personPost, REPORTED_USAGE } = await import("./message-cli.ts");
  const { publishPersonPost } = await import("./lane-state.ts");
  const { OwnerPostRefused } = await import("./lane-toodo.ts");
  if (d.opt("owner") === undefined || d.opt("next") === undefined || !text.trim()) return die("a result needs --text SUBJECT, --owner TEXT|none and --next TEXT|none");
  try {
    const published = await publishPersonPost(flow, lane, { ...personPost(d.values ?? {}, d.opt, die, REPORTED_USAGE), subject: text });
    if (published.kind !== "posted") return die(`SEND_DUPLICATE_FACT ${lane.key}: this result is already posted; add only what it left out with dori reported ${lane.key} --append SUBJECT --owner TEXT|none --next TEXT|none`);
    console.log(`SENT ${published.message} ${published.target}`);
    return 0;
  } catch (e) {
    if (e instanceof OwnerPostRefused) return die(`SEND_REFUSED ${lane.key}: ${e.message}; nothing posted`);
    throw e;
  }
};
