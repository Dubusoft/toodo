import { appendFileSync, existsSync, readFileSync, statSync } from "node:fs";

import { laneDagFile } from "./lane-dag.ts";
import { resolvePaneSession, type Proc, type SessionDeps, type SessionHit } from "./session-id.ts";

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

/** The session lane `key`'s agent launched at `since` has open by the lane's list; undefined when it listed none. */
const listedSession = (key: string, since: number, home?: string): string | undefined => {
  const file = laneSessionsFile(key, home);
  try {
    if (statSync(file).size > LANE_SESSIONS_MAX_BYTES) return undefined;
    const last = parseLaneSessions(readFileSync(file, "utf8")).at(-1);
    return last !== undefined && last.at >= since && last.session !== "" ? last.session : undefined;
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw e;
  }
};

/**
 * The omo session a lane has open now. Its processes and their start time only tell the session its agent began with,
 * so once they show that the agent runs in the pane, the lane's own list says which one it switched to since
 * (`/new`, `/resume`, `/fork`). A lane without a list, whose omo has no bridge, keeps the first answer.
 */
export const resolveLaneSession = async (
  lane: { readonly key: string; readonly pane: string; readonly cwd: string; readonly startedAt?: number },
  table: readonly Proc[], deps: SessionDeps & { readonly home?: string },
): Promise<SessionHit> => {
  const hit = await resolvePaneSession(lane.pane, lane.cwd, table, deps, lane.startedAt);
  if (lane.startedAt === undefined || (hit.id === "" && hit.pid === undefined)) return hit;
  const id = listedSession(lane.key, lane.startedAt, deps.home);
  return id === undefined || id === hit.id ? hit : { ...hit, id, via: "lane-list" };
};

/** Notes that lane `key` ended at `at`: what its last session gains later, opened elsewhere, is not the lane's. */
export const endLaneSessions = (key: string, at: number, home?: string): void => {
  const file = laneSessionsFile(key, home);
  if (existsSync(file)) appendFileSync(file, `${JSON.stringify({ session: "", at } satisfies LaneSessionVisit)}\n`);
};
