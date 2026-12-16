import type { ToodoTask } from "./autopilot.ts";
import { descriptionSection } from "./autopilot-oracle.ts";

/**
 * Autopilot blog slot: a blog post is written from what the owner actually went through, or the lane writes one from
 * search keywords and fresh reproductions instead. A task that writes a blog post must attach the owner's experience
 * record, either as an `experience:<link>` ref or as a section of the task description headed `## 겪은 일`,
 * `## 경험 기록` or `## Experience` (any level ## to ####, case-insensitive, ending at the next heading of its level or
 * higher) whose body links the record: an http(s) URL, a task id (`#123`), a Toodo ref (`toodo:channel/1/7646`,
 * `toodo:thread/9`) or a file path with a directory and an extension (`notes/history/2026-11-24.md:24`). A section with
 * no link does not count. Pure: autopilot.ts judge and the executor refuse a blog task with no record
 * (`experience-missing`); autopilot-plan.ts asks the brief for a narrative built on it.
 *
 * Whether the slot applies: a `blog:post` or `blog:none` ref decides; else the title alone is matched against BLOG_ASK.
 * The description is not read: tasks about blog policy mention blog posts there without writing one.
 */

export type BlogCheck = { readonly applies: boolean; readonly reason: string; readonly recorded: boolean };

/** Title wording that asks for a blog post. */
const BLOG_ASK = /블로그\s*(?:글|포스트|게시글|게시물|원고|초안)|blog\s*(?:posts?|articles?|drafts?)/i;
const EXPERIENCE_HEADING = /^(?:겪은 일|경험 기록|experience)$/i;
/** A link to the record: an http(s) URL, a task id, a Toodo ref, or a file path with a directory and an extension. */
const LINK = /https?:\/\/\S+|(?<![\w&])#\d+\b|\btoodo:\S+|[\w.~-]*\/(?:[\w.-]+\/)*[\w-][\w.-]*\.[A-Za-z0-9]+\b/;

/** Whether the task writes a blog post, why, and whether the owner's experience record is attached (true when it does not apply). */
export const blogCheck = (task: Pick<ToodoTask, "title" | "description" | "refs">): BlogCheck => {
  const refs = new Set(task.refs.filter((r) => r.startsWith("blog:")).map((r) => r.slice("blog:".length).trim()));
  let reason: string;
  if (refs.has("post")) reason = "blog:post ref";
  else if (refs.has("none")) return { applies: false, reason: "blog:none ref", recorded: true };
  else {
    const ask = BLOG_ASK.exec(task.title);
    if (!ask) return { applies: false, reason: "no blog-post signal", recorded: true };
    reason = `judged from the title: "${ask[0]}"`;
  }
  const recorded = task.refs.some((r) => r.startsWith("experience:") && r.slice("experience:".length).trim() !== "")
    || (descriptionSection(task.description, EXPERIENCE_HEADING) ?? []).some((line) => LINK.test(line));
  return { applies: true, reason, recorded };
};
