import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";

import { writeFileAtomic } from "./durable-write.ts";
import type { OutputsMissing, RecordOutput } from "./session-record-files.ts";
import type { TopicWrite } from "./session-record-write.ts";
import { withStateLockSync } from "./state-lock.ts";

/*
 * Which closed web-manual lanes still have to be recorded in Toodo (session-record.ts), one file per lane under
 * `<stateDir>/session-records/`. The close writes the request before it ends the lane, so a crash loses none.
 */

export type SessionRecord = {
  /**
   * `waiting` for a recording lane, `running` in lane `recorder`, `writing` its checked `topics` to Toodo,
   * `attaching` the lane's `outputs` to the tasks of those topics, or settled: `recorded` on `tasks`,
   * `empty` when the session held nothing to record, `failed` when every try failed. A try that failed is made again at
   * `nextAt`.
   */
  readonly state: "waiting" | "running" | "writing" | "attaching" | "recorded" | "empty" | "failed";
  /** The failed tries of the state it is in. */
  readonly attempts: number;
  readonly nextAt: number;
  readonly recorder?: string;
  /** How many recording lanes were started, which numbers their keys. */
  readonly launches?: number;
  /** How often the recorder's result was sent back to it. */
  readonly returned?: number;
  /** The session it was read from, the first of several; the refs of its topics name it. */
  readonly session?: string;
  /** Every session the lane had open, when it kept a list of them (lane-sessions.ts). */
  readonly visited?: readonly string[];
  readonly topics?: readonly TopicWrite[];
  /** The tasks of the topics that are written whole, in the topics' order. */
  readonly tasks?: readonly number[];
  /** The result files of the lane's output folder, and why some may not be among them. */
  readonly outputs?: readonly RecordOutput[];
  readonly missing?: OutputsMissing;
  readonly error?: string;
  /** An event line that the next sweep still has to hand over. */
  readonly line?: string;
};

const directory = (stateDir: string): string => join(stateDir, "session-records");
const path = (stateDir: string, key: string): string => join(directory(stateDir), `${key}.json`);

export const readSessionRecord = (stateDir: string, key: string): SessionRecord | undefined =>
  existsSync(path(stateDir, key)) ? JSON.parse(readFileSync(path(stateDir, key), "utf8")) as SessionRecord : undefined;

export const sessionRecordKeys = (stateDir: string): string[] =>
  existsSync(directory(stateDir)) ? readdirSync(directory(stateDir)).filter((name) => name.endsWith(".json")).map((name) => name.slice(0, -".json".length)) : [];

/** Changes the record of lane `key` in one transaction; `next` returning undefined leaves it as it is. */
export const changeSessionRecord = (
  stateDir: string, key: string, next: (current: SessionRecord | undefined) => SessionRecord | undefined,
): SessionRecord | undefined =>
  withStateLockSync(join(directory(stateDir), "records.lock.sqlite"), () => {
    const current = readSessionRecord(stateDir, key);
    const changed = next(current);
    if (changed) writeFileAtomic(path(stateDir, key), JSON.stringify(changed), 0o600);
    return changed ?? current;
  });

/** Asks for the record of web-manual lane `key`, once however often its close runs. */
export const requestSessionRecord = (stateDir: string, key: string, now: number): void => {
  changeSessionRecord(stateDir, key, (current) => (current ? undefined : { state: "waiting", attempts: 0, nextAt: now }));
};
