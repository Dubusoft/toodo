import { readFileSync } from "node:fs";
import { basename, join } from "node:path";

import { dropFile, publishReceipt, receiptPaths } from "./receipts.ts";
import type { JournalCore } from "./supervise-journal.ts";

/**
 * Launch promises made only in prose: a lead owner message (`dori send`) that says a lane is about to be launched or
 * started writes a lane-free receipt under `<stateDir>/launch-promises/`. `dori launch` (once admitted or queued) and
 * `dori wait` (once registered) settle every receipt written up to then. A receipt still open when the lead's turn has
 * ended (lead pane idle or done, LAUNCH_PROMISE_GRACE_MS after the message) becomes one urgent `LAUNCH_PROMISE_UNKEPT`
 * event, and the receipt is dropped.
 */

export const LAUNCH_PROMISE_DIR = "launch-promises";
/** A pane sampled right after the send can still read the ending turn as idle; the event waits this long after the message. */
export const LAUNCH_PROMISE_GRACE_MS = 20_000;
const PHRASE_MAX = 80;

// A negation right before the verb ("not", "cannot") is no promise, nor is a question.
const KO_NOT = String.raw`(?<!(?:안|못)\s*)`;
const KO_NO_QUESTION = String.raw`(?!습니까|나요|을까|ㄹ까)`;
const KO_PROMISE = new RegExp([
  // "to launch a lane": the future, volitional and will-do-for-you forms
  String.raw`${KO_NOT}띄우겠${KO_NO_QUESTION}`, String.raw`${KO_NOT}띄울[게께]`, String.raw`${KO_NOT}띄워\s*드리겠${KO_NO_QUESTION}`, String.raw`${KO_NOT}띄워\s*드릴[게께]`,
  String.raw`${KO_NOT}띄우도록\s*하겠`, String.raw`${KO_NOT}띄웁니다`,
  // "to start", "to set about", "to launch" (loanword): the same forms
  String.raw`${KO_NOT}(?:시작|착수|런치|launch)\s*하겠${KO_NO_QUESTION}`, String.raw`${KO_NOT}(?:시작|착수|런치|launch)\s*할[게께]`,
  String.raw`${KO_NOT}(?:시작|착수|런치|launch)해\s*드리겠${KO_NO_QUESTION}`, String.raw`${KO_NOT}(?:시작|착수|런치|launch)해\s*드릴[게께]`,
  // "to open a lane"
  String.raw`레인[을를]?\s*${KO_NOT}(?:열겠${KO_NO_QUESTION}|열[게께]|열어\s*드리겠|열어\s*드릴[게께])`,
].join("|"));

const EN_WILL = String.raw`\b(?:I['’]ll|I\s+will|we['’]ll|we\s+will|I['’]m\s+going\s+to|will)\s+(?:now\s+|then\s+|go\s+ahead\s+and\s+|right\s+away\s+)?`;
const EN_PROMISE = new RegExp([
  String.raw`${EN_WILL}launch\b`,
  String.raw`${EN_WILL}(?:start|open|spin\s+up|kick\s+off)\s+(?:the|a|an|another|one|new)\s+(?:new\s+)?lanes?\b`,
  String.raw`(?<!\bnot\s+)\blaunching\b[^.!?\n]{0,60}?\bnow\b`,
].join("|"), "i");

/** A launch that waits on the owner's answer is no promise kept or broken by this turn: the owner's reply wakes the lead. */
const OWNER_CONDITION = /\b(?:if|once|when|after)\s+you\b|(?:주시면|하시면|원하시면|괜찮으시면|승인되면|확인되면)/i;

/** The promise wording in `text` (one sentence of it, as written), or undefined. */
export const launchPromise = (text: string): string | undefined => {
  for (const sentence of text.split(/(?<=[.!?。])\s+|\n+/)) {
    const match = KO_PROMISE.exec(sentence) ?? EN_PROMISE.exec(sentence);
    if (!match || OWNER_CONDITION.test(sentence.slice(0, match.index))) continue;
    return match[0].replace(/\s+/g, " ").trim().slice(0, PHRASE_MAX);
  }
  return undefined;
};

export type LaunchPromiseReceipt = { readonly path: string; readonly at: number; readonly place: string; readonly message: string; readonly phrase: string };

/** `dori send`'s receipt that its posted message `message` at `place` promised a launch. */
export const recordLaunchPromise = (stateDir: string, at: number, place: string, message: string, phrase: string): string =>
  publishReceipt(stateDir, LAUNCH_PROMISE_DIR, at, { at, place, message, phrase });

/** Open receipts; unreadable or malformed files are skipped (and never dropped). */
export const pendingLaunchPromises = (stateDir: string): LaunchPromiseReceipt[] =>
  receiptPaths(join(stateDir, LAUNCH_PROMISE_DIR)).flatMap((path) => {
    try {
      const { at, place, message, phrase } = JSON.parse(readFileSync(path, "utf8")) as { at?: unknown; place?: unknown; message?: unknown; phrase?: unknown };
      if (typeof at !== "number" || !Number.isFinite(at) || typeof place !== "string" || typeof message !== "string" || typeof phrase !== "string") return [];
      return [{ path, at, place, message, phrase }];
    } catch { return []; }
  });

/** `dori launch` and `dori wait` keep every promise written up to `now`. */
export const settleLaunchPromises = (stateDir: string, now: number): void => {
  for (const receipt of pendingLaunchPromises(stateDir)) if (receipt.at <= now) dropFile(receipt.path);
};

export const launchPromiseLine = (r: Pick<LaunchPromiseReceipt, "place" | "message" | "phrase">): string =>
  `LAUNCH_PROMISE_UNKEPT ${r.place} msg=${r.message} "${r.phrase.replace(/"/g, "'")}": your message promised to launch work, ` +
  `but your turn ended with no dori launch or dori wait since; run dori launch <key> --task <id> for the promised work now, ` +
  `or register dori wait <key> --until SIGNAL --note TEXT if it waits on something, or tell the owner in ${r.place} that it was not started and why`;

/** The supervisor side: one pass per lead delivery pass, with that pass's lead status (supervise-delivery.ts). */
export class LaunchPromiseTracking {
  constructor(private readonly core: JournalCore, private readonly enqueue: (id: string, line: string) => void) {}

  /**
   * Enqueues one urgent LAUNCH_PROMISE_UNKEPT per receipt at least LAUNCH_PROMISE_GRACE_MS old once the lead is idle or
   * done, then drops it. The event id comes from the receipt's file, so a replay after a crash before the drop dedupes.
   * The lead is not looked at with no ripe receipt, and nothing fires while it works or a lead restart runs.
   */
  async tick(leadStatus: () => Promise<string | undefined>): Promise<void> {
    const { stateDir } = this.core.deps.config;
    const ripe = (now: number) => pendingLaunchPromises(stateDir).filter((r) => now - r.at >= LAUNCH_PROMISE_GRACE_MS);
    if (this.core.journal.restart || !ripe(this.core.deps.clock.now()).length) return;
    const status = await leadStatus();
    if (status !== "idle" && status !== "done") return;
    if (this.core.journal.restart) return;
    // A launch or wait that settled a receipt during the pane read wins.
    for (const receipt of ripe(this.core.deps.clock.now())) {
      this.enqueue(`launch-promise:${basename(receipt.path, ".json")}`, launchPromiseLine(receipt));
      dropFile(receipt.path);
    }
  }
}
