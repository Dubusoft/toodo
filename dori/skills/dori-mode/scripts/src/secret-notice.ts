// What the supervisor tells running lanes when the secret store changes: the names that were added, replaced or
// deleted, never a value, and the command that runs with the current values (`dori secret exec`).

import { laneCli } from "./launch-footer.ts";
import type { Lane } from "./registry.ts";

export type SecretChange = { readonly name: string; readonly change: "added" | "replaced" | "deleted" };

/**
 * The names whose value changed between two scans of the store, sorted. `next` holds null for a name it lists but could
 * not read: that is no change, and never a deletion.
 */
export const diffSecrets = (prev: ReadonlyMap<string, string>, next: ReadonlyMap<string, string | null>): SecretChange[] => {
  const changes: SecretChange[] = [];
  for (const [name, value] of next) {
    if (value === null) continue;
    const before = prev.get(name);
    if (before === undefined) changes.push({ name, change: "added" });
    else if (before !== value) changes.push({ name, change: "replaced" });
  }
  for (const name of prev.keys()) if (!next.has(name)) changes.push({ name, change: "deleted" });
  return changes.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
};

/** The lane notice of `changes`, with the `dori` the lane runs. */
export const secretNoticeText = (changes: readonly SecretChange[], lane: Pick<Lane, "machine">): string =>
  `Secrets changed: ${changes.map(({ name, change }) => `${name} (${change})`).join(", ")}. Run commands that need them as: ${laneCli(lane)} secret exec -- <command>`;
