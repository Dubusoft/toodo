import { readFileSync } from "node:fs";
import { join } from "node:path";

import { confirmTake, InboxError, TAKE_TOKEN, TAKE_UNKNOWN_NEXT } from "./inbox.ts";
import { writeDurable } from "./receipts.ts";
import { LEAD_SKILL } from "./supervise-lead-lifecycle.ts";

/**
 * Read confirmations for `dori confirm <token>`. A lead session proves it read the whole dori-mode skill by running the
 * `dori confirm skill-<hex>` command its last line names; until it has, for the token the file ends with now, `dori send`
 * and `dori launch` are refused (SKILL_UNREAD). A `take-<hex>` token publishes a pending inbox take (inbox.ts).
 */

export const SKILL_READ_FILE = "skill-read.json";
/** The token on the skill's last non-empty line; a token anywhere else does not count. */
export const SKILL_TOKEN_LINE = /`dori confirm (skill-[0-9a-f]{8})`/;
const SKILL_TOKEN = /^skill-[0-9a-f]{8}$/;
/** Sessions kept in skill-read.json, newest last. */
const SESSIONS_MAX = 20;

export class ConfirmError extends Error {}

/** The skill token `path` ends with, or undefined when its last non-empty line names none (or it cannot be read). */
export const skillToken = (path: string = LEAD_SKILL): string | undefined => {
  let text: string;
  try { text = readFileSync(path, "utf8"); } catch { return undefined; }
  const last = text.split("\n").map((line) => line.trim()).filter(Boolean).at(-1) ?? "";
  return SKILL_TOKEN_LINE.exec(last)?.[1];
};

type SkillRead = { readonly session: string; readonly token: string; readonly at: number };

const readSkillReads = (stateDir: string): SkillRead[] => {
  try {
    const list: unknown = JSON.parse(readFileSync(join(stateDir, SKILL_READ_FILE), "utf8"));
    return Array.isArray(list)
      ? list.filter((r: Partial<SkillRead>) => typeof r?.session === "string" && typeof r.token === "string" && typeof r.at === "number")
      : [];
  } catch { return []; }
};

const readNext = (path: string): string =>
  `read ${path} in full with the Read tool (when Read stops before the file's last line, read on with offset until you reach it) and run the dori confirm command its last line names`;

export type SkillGate = { readonly refusal?: string; readonly warning?: string };

/**
 * Whether `session` may run `dori send` and `dori launch`: open with no session (the owner's shell, the supervisor,
 * tests), and open with a SKILL_TOKEN_MISSING warning when the skill names no token; else refused until skill-read.json
 * holds the session with the token the skill ends with now, so a changed skill must be read again.
 */
export const skillGate = (stateDir: string, session: string | undefined, path: string = LEAD_SKILL): SkillGate => {
  if (!session) return {};
  const token = skillToken(path);
  if (!token) return { warning: `SKILL_TOKEN_MISSING ${path}: its last line names no dori confirm skill-<hex> command; the read check is off` };
  if (readSkillReads(stateDir).some((r) => r.session === session && r.token === token)) return {};
  return { refusal: `SKILL_UNREAD this session has not confirmed reading the current dori-mode skill: ${readNext(path)}, then retry this command` };
};

/** Applies `skillGate` for a CLI command: prints the warning, and dies with exit 3 on a refusal. */
export const requireSkillRead = (stateDir: string, die: (message: string, code?: number) => never, path: string = LEAD_SKILL): void => {
  const gate = skillGate(stateDir, process.env.PI_SESSION_ID, path);
  if (gate.warning) console.error(gate.warning);
  if (gate.refusal) die(gate.refusal, 3);
};

/** `dori confirm <token>`: records a skill read or publishes a pending take; returns the CONFIRMED line, else throws. */
export const confirm = (stateDir: string, token: string, options: { readonly session?: string; readonly now: number; readonly skill?: string }): string => {
  const path = options.skill ?? LEAD_SKILL;
  if (TAKE_TOKEN.test(token)) {
    try { confirmTake(stateDir, token); } catch (e) {
      if (e instanceof InboxError) throw new ConfirmError(e.message);
      throw e;
    }
    return `CONFIRMED take ${token}`;
  }
  if (SKILL_TOKEN.test(token)) {
    if (token !== skillToken(path)) throw new ConfirmError(`CONFIRM_SKILL_WRONG ${token} is not the token ${path} ends with now: ${readNext(path)}`);
    const session = options.session ?? "";
    const kept = readSkillReads(stateDir).filter((r) => r.session !== session);
    writeDurable(join(stateDir, SKILL_READ_FILE), JSON.stringify([...kept, { session, token, at: options.now }].slice(-SESSIONS_MAX)));
    return `CONFIRMED skill ${token}`;
  }
  throw new ConfirmError(`CONFIRM_UNKNOWN ${JSON.stringify(token)} is neither a skill-<hex> nor a take-<hex> token: for the skill, ${readNext(path)}; for events, ${TAKE_UNKNOWN_NEXT}`);
};
