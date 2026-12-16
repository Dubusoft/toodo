// The parts of an autopilot task's contract the Dori executor refuses at launch, checked when
// the task is written so the agent writing it can fix them at once rather than when Dori
// launches it, often much later. Toodo stores refs without interpreting them: these warnings
// are advisory reply text and never reject a write. The rules mirror Dori's (cited per rule)
// without importing Dori code into the server; keep them in step when Dori's change.

import type * as B from "../../../../src/lib/api.ts";

/** dori/skills/dori-mode/scripts/src/autopilot.ts:34 (OWNER_REF), refused at :482. */
const OWNER_REF = /^owner:\S+$/;
/** dori/skills/dori-mode/scripts/src/autopilot-plan.ts:62 (CONTRACT_REF_KEYS). */
const CONTRACT_REF_KEYS = ["repo", "base", "branch", "mode", "model", "machine", "oracle", "issue", "done", "autoClose", "deliverable"];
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
export function contractWarnings(task: B.Task): string[] {
  if (!task.autopilot || task.status === "done") return [];
  const warnings: string[] = [];
  if (!task.refs.some((ref) => OWNER_REF.test(ref))) {
    warnings.push(
      `no owner: ref, so the executor refuses the task (owner-ref-missing); add one naming where the owner asked for autopilot with update_task refs, e.g. "owner:discord:<channel>/<message>"`,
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
export function autopilotWarnings(task: B.Task): { autopilotWarnings?: string[] } {
  const warnings = contractWarnings(task);
  return warnings.length === 0 ? {} : { autopilotWarnings: warnings };
}
