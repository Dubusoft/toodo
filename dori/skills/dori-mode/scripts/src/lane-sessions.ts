import { appendFileSync, existsSync } from "node:fs";

import { laneDagFile } from "./lane-dag.ts";

/*
 * Which omo sessions a lane's agent had open and since when. The owner can start, resume or fork sessions inside one
 * lane, and other agents may leave sessions in the same folder, so neither the folder nor the newest file says what is
 * the lane's. The bridge extension of the lane's own omo process (omo-dag-bridge.ts) does: it adds one line per session
 * it opens to a file beside the lane's DAG file. A session is the lane's from its line's time to the next line's.
 */

/** Session `session` was open in the lane from `at` (epoch ms, the lane host's clock); "" once the lane had none. */
export type LaneSessionVisit = { readonly session: string; readonly at: number };

/** What the file's name adds to that of the lane's DAG file. */
export const LANE_SESSIONS_SUFFIX = ".sessions";
/** The largest file the runner reads, in bytes: some thousands of visits. */
export const LANE_SESSIONS_MAX_BYTES = 256 * 1024;

export const laneSessionsFile = (key: string, home?: string): string => `${laneDagFile(key, home)}${LANE_SESSIONS_SUFFIX}`;

export const isLaneSessionVisit = (v: unknown): v is LaneSessionVisit => {
  if (typeof v !== "object" || v === null || Object.keys(v).some((key) => key !== "session" && key !== "at")) return false;
  const { session, at } = v as Record<string, unknown>;
  return typeof session === "string" && /^[0-9a-f-]*$/.test(session) && Number.isSafeInteger(at) && (at as number) >= 0;
};

/** The visits a file holds, oldest first; a line cut short by a crash is left out. */
export const parseLaneSessions = (text: string): LaneSessionVisit[] => text.split("\n").flatMap((line) => {
  try {
    const visit: unknown = JSON.parse(line);
    return isLaneSessionVisit(visit) ? [visit] : [];
  } catch { return []; }
});

/** Notes that lane `key` ended at `at`: what its last session gains later, opened elsewhere, is not the lane's. */
export const endLaneSessions = (key: string, at: number, home?: string): void => {
  const file = laneSessionsFile(key, home);
  if (existsSync(file)) appendFileSync(file, `${JSON.stringify({ session: "", at } satisfies LaneSessionVisit)}\n`);
};
