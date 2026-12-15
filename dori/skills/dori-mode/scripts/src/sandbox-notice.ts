import { fillHook } from "./config.ts";
import type { FlowDeps } from "./done-flow.ts";
import { errLine, oneLine } from "./line-text.ts";
import { TOODO_DEFAULT_ROOM, type ToodoChat, toodoChat } from "./messenger/toodo-chat.ts";
import { sandboxNoticeText } from "./owner-post.ts";

const failure = (prefix: string, error: unknown): string => `${prefix}: ${errLine(error, 160)}`;

/** The lane a sandbox notice is about: its Toodo task (whose thread gets the notice) and, for a lane without one, its thread. */
export type NoticeLane = { readonly key: string; readonly thread?: string; readonly task?: number; readonly title?: string };

/**
 * Posts a sandbox refusal or an allowed unsandboxed run to the owner and returns the event lines to log. Into the lane's
 * task thread on the Toodo chat when the lane has a task (as lane reports go, lane-toodo.ts); else, or when that post
 * fails, into its thread through hooks.threadReply when it has one; else, or when those posts fail, into the Toodo chat's default room. When
 * that fails too, like a lane report that has no thread, it falls back to the lead's journal: the returned
 * SANDBOX_NOTICE_ERROR line carries the text. Never throws. `chat` is for tests; absent it is the supervisor's Toodo writer.
 */
export const postSandboxNotice = async (
  deps: FlowDeps, lane: NoticeLane, text: string,
  chat: Pick<ToodoChat, "taskThread" | "reply"> = toodoChat(deps.tunables.toodoWriter),
): Promise<string[]> => {
  // The owner reads the fact in fixed words (owner-post.ts sandboxNoticeText); the event line `text` stays the lead's.
  const body = sandboxNoticeText(text.startsWith("SANDBOX_SKIPPED") ? "unsandboxed" : "refused", deps.config.ownerLanguage);
  const failures: string[] = [];
  if (lane.task !== undefined) {
    try {
      await chat.reply(await chat.taskThread(lane.task, lane.title ?? ""), body);
      return [];
    } catch (error) { failures.push(failure(`task #${lane.task} thread post failed`, error)); }
  }
  const hook = deps.config.hooks.threadReply;
  if (hook && lane.thread && lane.thread !== "none") {
    try {
      const posted = await deps.run(fillHook(hook, { thread: lane.thread, key: lane.key, text: body }));
      if (posted.code === 0) return [];
      failures.push(`thread post failed: ${oneLine(posted.err || posted.out || `exit ${posted.code}`, 160)}`);
    } catch (error) { failures.push(failure("thread post failed", error)); }
  }
  try {
    await chat.reply(TOODO_DEFAULT_ROOM, body);
    return failures.length ? [`SANDBOX_NOTICE_FALLBACK ${lane.key} posted to the Toodo chat's default room (${failures.join("; ")})`] : [];
  } catch (error) { failures.push(failure("Toodo chat post failed", error)); }
  return [`SANDBOX_NOTICE_ERROR ${lane.key} (${failures.join("; ")}): ${text}`];
};

/** Posts each SANDBOX_SKIPPED note of a launch (an allowed unsandboxed run) as a sandbox notice; returns the notices' event lines. */
export const postSkippedNotices = async (deps: FlowDeps, lane: NoticeLane, notes: readonly string[]): Promise<string[]> => {
  const lines: string[] = [];
  for (const note of notes) if (note.startsWith("SANDBOX_SKIPPED")) lines.push(...await postSandboxNotice(deps, lane, note));
  return lines;
};
