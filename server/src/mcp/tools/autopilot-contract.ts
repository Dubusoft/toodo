// The parts of an autopilot task's contract the Dori executor refuses at launch, checked when
// the task is written so the agent writing it can fix them at once rather than when Dori
// launches it, often much later. Toodo stores refs without interpreting them: these warnings
// are advisory reply text and never reject a write. The rules mirror Dori's (cited per rule)
// without importing Dori code into the server; keep them in step when Dori's change.

import type * as B from "../../../../src/lib/api.ts";
import { chatMessageId, chatThreadId } from "../../domain/chat.ts";
import { findMessage, threadHasPersonMessage } from "../../storage/chat-messages.ts";
import type { Storage } from "../../storage/storage.ts";

/** dori/skills/dori-mode/scripts/src/autopilot.ts:34 (OWNER_REF), refused at :556 (missing) and
 * :557 (unverified). */
const OWNER_REF = /^owner:\S+$/;
/** dori/skills/dori-mode/scripts/src/autopilot-plan.ts:62 (CONTRACT_REF_KEYS). */
const CONTRACT_REF_KEYS = ["repo", "base", "branch", "mode", "model", "machine", "oracle", "blog", "issue", "done", "autoClose", "deliverable"];
/** dori/skills/dori-mode/scripts/src/autopilot-plan.ts:186 (REPO), tested on the lowercased value at :284. */
const REPO = /^[a-z0-9](?:[a-z0-9-]{0,37}[a-z0-9])?\/[a-z0-9._-]{1,100}$/;
/** dori/skills/dori-mode/scripts/src/runner/protocol.ts:72 (LABEL_PATTERN), tested at autopilot-plan.ts:302. */
const LABEL = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;

/** Placeholders a brief must not carry: `<...>`, a `<word>` or `<two words>` inside a path, a
 * range such as `1..5`, and `PR #0`. Inline code and fenced blocks are checked too, since
 * paths are usually written there; HTML such as `<details>` outside a path is not flagged. */
const PLACEHOLDERS = [
  /<(?:\.\.\.|\u2026)>/g,
  /[/.]<[A-Za-z][\w-]*(?: [\w-]+)?>|<[A-Za-z][\w-]*(?: [\w-]+)?>[/.]/g,
  /\b\d+\.\.\d+\b/g,
  /\bPR #0\b/g,
];
const SNIPPET_MAX = 60;

/** The forms of an owner ref's value that name a Toodo chat message or thread; ids are positive
 * integers. The same grammar as Dori's owner ref check (owner-ref-unverified) in
 * dori/skills/dori-mode/scripts/src/autopilot.ts; keep the two in step. */
const ID = "([1-9][0-9]*)";
const IN_CHANNEL = new RegExp(`^toodo:channel/${ID}/${ID}$`);
const IN_THREAD = new RegExp(`^toodo:thread/${ID}/${ID}$`);
const ANYWHERE = new RegExp(`^toodo[:/]${ID}$`);
const THREAD = new RegExp(`^toodo:thread/${ID}$`);

/** Why the owner ref value `value` names no owner's message in the Toodo chat: null when it
 * does, or when it is not a Toodo ref (such as `discord:1/2`) and cannot be checked here. */
function ownerRefFailure(storage: Storage, value: string): string | null {
  if (value !== "toodo" && !value.startsWith("toodo:") && !value.startsWith("toodo/")) return null;
  const thread = THREAD.exec(value);
  if (thread !== null) {
    return threadHasPersonMessage(storage.db, chatThreadId(Number(thread[1])))
      ? null
      : `thread ${thread[1]} has no owner message`;
  }
  const inChannel = IN_CHANNEL.exec(value);
  const inThread = IN_THREAD.exec(value);
  const anywhere = ANYWHERE.exec(value);
  const id = inChannel?.[2] ?? inThread?.[2] ?? anywhere?.[1];
  if (id === undefined) return "not a Toodo chat message ref";
  const message = findMessage(storage.db, chatMessageId(Number(id)));
  if (message === null) return `message ${id} does not exist`;
  if (message.author !== "user") return `message ${id} is not the owner's but the ${message.author}'s`;
  if (inChannel !== null && message.channelId !== Number(inChannel[1])) {
    return `message ${id} is in channel ${message.channelId}, not channel ${inChannel[1]}`;
  }
  if (inThread !== null && message.threadId !== Number(inThread[1])) {
    return message.threadId === null
      ? `message ${id} is in no thread, not thread ${inThread[1]}`
      : `message ${id} is in thread ${message.threadId}, not thread ${inThread[1]}`;
  }
  return null;
}

/** The task's contract refs by key, with trimmed values, as Dori reads them
 * (autopilot-plan.ts:205). */
function contractRefs(refs: readonly string[]): Map<string, string[]> {
  const out = new Map<string, string[]>();
  for (const ref of refs) {
    const colon = ref.indexOf(":");
    const key = colon < 0 ? "" : ref.slice(0, colon);
    if (!CONTRACT_REF_KEYS.includes(key)) continue;
    out.set(key, [...(out.get(key) ?? []), ref.slice(colon + 1).trim()]);
  }
  return out;
}

/** The whitespace- and backtick-delimited token of `text` around the match at `index`. */
function snippet(text: string, index: number, length: number): string {
  let start = index;
  let end = index + length;
  while (start > 0 && !/[\s`]/.test(text[start - 1])) start--;
  while (end < text.length && !/[\s`]/.test(text[end])) end++;
  const token = text.slice(start, end).trim();
  return token.length > SNIPPET_MAX ? `${token.slice(0, SNIPPET_MAX - 3)}...` : token;
}

/** What the Dori executor will refuse in `task` when it launches it, each with its fix; empty
 * unless the task is marked autopilot and not done. */
export function contractWarnings(storage: Storage, task: B.Task): string[] {
  if (!task.autopilot || task.status === "done") return [];
  const warnings: string[] = [];
  const ownerRefs = task.refs.filter((ref) => OWNER_REF.test(ref));
  if (ownerRefs.length === 0) {
    warnings.push(
      `no owner: ref, so the executor refuses the task (owner-ref-missing); add one naming where the owner asked for autopilot with update_task refs, e.g. "owner:toodo:channel/<id>/<messageId>" or "owner:discord:<channel>/<message>"`,
    );
  }
  // The owner's word is unverified when every owner ref is a Toodo ref that fails; one that
  // checks out, or one that cannot be checked here, is enough.
  const failures = ownerRefs.map((ref) => ({ ref, why: ownerRefFailure(storage, ref.slice("owner:".length)) }));
  const unverified = failures.every((failure) => failure.why !== null);
  for (const { ref, why } of failures) {
    if (why === null) continue;
    const outcome = unverified
      ? "so the executor refuses the task (owner-ref-unverified), since no owner: ref names the owner's message"
      : "the executor takes the task on another owner: ref, but this one names no owner's message";
    warnings.push(
      `${ref} does not name the owner's message in the Toodo chat (${why}), ${outcome}; point it at the message where the owner asked for this work with update_task remove_refs ["${ref}"] and refs ["owner:toodo:channel/<id>/<messageId>"], taking the ids from list_chat or search_chat`,
    );
  }
  if (task.criteria.length === 0) {
    warnings.push("no criteria, so the executor refuses the task (criteria-missing); add one with add_criterion or update_task criteria");
  }
  const refs = contractRefs(task.refs);
  for (const value of refs.get("repo") ?? []) {
    if (!REPO.test(value.toLowerCase())) {
      warnings.push(
        `repo:${value} is not a GitHub owner/name, so the executor refuses the task (ref-invalid); remove it with update_task remove_refs ["repo:${value}"], since the lane works in the workspace's repository`,
      );
    }
  }
  for (const value of refs.get("machine") ?? []) {
    if (!LABEL.test(value)) {
      warnings.push(
        `machine:${value} is not a machine label (letters, digits, ".", "_", "-", up to 64), so the executor refuses the task (ref-invalid); replace it with update_task remove_refs ["machine:${value}"] and refs ["machine:<label>"]`,
      );
    }
  }
  // The repo: refs are checked one by one above; every other key takes one value
  // (autopilot-plan.ts:241, :289).
  for (const [key, values] of refs) {
    const distinct = [...new Set(values)];
    if (key === "repo" || distinct.length < 2) continue;
    warnings.push(
      `${key}: is given ${distinct.length} different values (${distinct.join(", ")}), so the executor refuses the task (ref-conflict); keep one and drop the others with update_task remove_refs`,
    );
  }
  const found = new Set<string>();
  for (const pattern of PLACEHOLDERS) {
    for (const match of task.description.matchAll(pattern)) found.add(snippet(task.description, match.index, match[0].length));
  }
  for (const text of found) {
    warnings.push(
      `the description still has the placeholder "${text}", which the executor's lane would follow literally; replace it with the real value with update_task description`,
    );
  }
  return warnings;
}

/** The reply key that carries `task`'s contract warnings; omitted when there are none. */
export function autopilotWarnings(storage: Storage, task: B.Task): { autopilotWarnings?: string[] } {
  const warnings = contractWarnings(storage, task);
  return warnings.length === 0 ? {} : { autopilotWarnings: warnings };
}
