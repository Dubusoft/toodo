import { chmodSync, existsSync, readFileSync, realpathSync, statSync, mkdirSync, copyFileSync } from "node:fs";
import { dirname, join } from "node:path";

import { replaceFileAtomic } from "../durable-write.ts";

/**
 * The omo profile lanes run under (lanes.ts sets OMO_PROFILE to it); the lead and the owner's own sessions do not. It turns
 * off omo's fact extraction, which reads the instructions a lane gives its workers as the owner's words: it turned them
 * into standing agreements that contradict each other, and only ever added to its monthly fact files.
 *
 * On macOS it also turns off the sandbox-exec omo wraps its memory reflection child in, which macOS refuses to apply inside
 * the lane's Seatbelt profile ("sandbox_apply: Operation not permitted"); the child still runs inside the lane's sandbox.
 */
export const OMO_LANE_PROFILE = "dori-lane";

export const omoUserConfig = (home: string): string => join(home, ".omo", "omo.jsonc");

const isObject = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);

/**
 * `text` (a user omo.jsonc, undefined when there is none) with the lane profile's memory settings, every other key kept;
 * undefined when it has them already. Throws when the text is not a JSONC object or a key on their paths holds something
 * other than an object.
 */
const withLaneProfile = (text: string | undefined, os: string): string | undefined => {
  const parsed: unknown = text === undefined || text.trim() === "" ? {} : Bun.JSONC.parse(text);
  if (!isObject(parsed)) throw new Error("not a JSONC object");
  let changed = false;
  const set = (section: string, key: string, value: unknown): void => {
    let node = parsed;
    for (const name of ["profiles", OMO_LANE_PROFILE, "memory", section]) {
      const next = node[name] ?? {};
      if (!isObject(next)) throw new Error(`${name} is not an object`);
      node[name] = next;
      node = next;
    }
    changed ||= node[key] !== value;
    node[key] = value;
  };
  set("facts", "enabled", false);
  if (os === "darwin") set("reflection", "sandbox", "off");
  if (!changed) return undefined;
  return `${JSON.stringify(parsed, null, 2)}\n`;
};

/**
 * Adds the dori-lane profile to `home`'s ~/.omo/omo.jsonc when it lacks any of it; every runner does so when it starts.
 * The file (a symlink's target) is rewritten through a renamed temporary copy with its mode kept, and the previous text
 * stays beside it as omo.jsonc.bak.dori-lane, since the rewrite drops JSONC comments. Returns the line to print, or
 * undefined when nothing changed.
 */
export const ensureOmoLaneProfile = (home: string, os: string = process.platform): string | undefined => {
  const link = omoUserConfig(home);
  const file = existsSync(link) ? realpathSync(link) : link;
  const old = existsSync(file) ? readFileSync(file, "utf8") : undefined;
  const next = withLaneProfile(old, os);
  if (next === undefined) return undefined;
  mkdirSync(dirname(file), { recursive: true });
  const mode = old === undefined ? 0o644 : statSync(file).mode & 0o777;
  if (old !== undefined) copyFileSync(file, `${file}.bak.${OMO_LANE_PROFILE}`);
  replaceFileAtomic(file, next, mode);
  // The umask may have narrowed the created mode; put back exactly the mode the file had.
  chmodSync(file, mode);
  return `OMO_LANE_PROFILE_ADDED ${file}: profiles.${OMO_LANE_PROFILE}`;
};
