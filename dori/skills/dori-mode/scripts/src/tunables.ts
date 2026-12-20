import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

import { type RecordedServer, recordedServer } from "../../../../../server/src/home/install-record.ts";
import { resolveToodoHome } from "../../../../../server/src/home/root.ts";
import { type DeliveryConfig, omoSessionsDir } from "./config.ts";
import { DEFAULT_RESOLVE_KINDS } from "./decision-obligations.ts";
import { DEFAULT_EVENT_POLICY, type EventPolicy } from "./event-policy.ts";
import type { ToodoClientConfig } from "./toodo-client.ts";
import type { ToodoEventsConfig } from "./toodo-events.ts";

/**
 * Built-in tunables: timings, limits, notices and policies that config.json does not set (they are not in
 * CONFIG_FILE_KEYS). Production always runs with BUILT_IN; code that reads them takes them as `deps.tunables`, so a test
 * can run the same code with other values.
 */
export type Tunables = {
  /** Start the lead with a slimmer omo context (no skills list, LEAD_DIET_EXCLUDED_TOOLS removed, chat prompt surface). Lanes are unaffected. */
  readonly leadDiet: boolean;
  readonly cacheTtlMin: number;
  readonly leadContextCapTokens: number;
  readonly githubPollSeconds: number;
  /**
   * Seconds between full polls of a repo the GitHub event queue covers (github-signals.ts): its events re-read the PRs
   * they name at once, so the full poll only reconciles what an event missed.
   */
  readonly githubReconcileSeconds: number;
  readonly githubTimeoutMs: number;
  /** The toodo-server event stream the supervisor follows for task status changes and readiness (toodo-events.ts). */
  readonly toodoEvents: ToodoEventsConfig;
  /** toodo-server's MCP endpoint and its `mcp-token`, which the supervisor writes a closed lane's task with (task-finish.ts). */
  readonly toodoWriter: ToodoClientConfig;
  /** Opening keywords of a `--mode ulw` lane (the default): clear, contained work. */
  readonly launchKeywords: string;
  /** Opening keywords of a `--mode mass-ulw` lane: wide changes or vague instructions that need investigation first. */
  readonly massLaunchKeywords: string;
  /** `--thinking` level for lanes; absent or blank keeps whatever `agentCommand` carries. The lead never reads it. */
  readonly laneThinking: string;
  readonly sessionsDir: string;
  /** Minutes of silence before an idle lane's first freshness nudge; a working lane is never nudged. Must be positive. */
  readonly nudgeAfterMin: number;
  /**
   * Period of an idle silent lane's repeated nudges: after the first one at nudgeAfterMin, it is nudged again each time
   * its silence reaches a multiple of nudgeEveryMin past nudgeAfterMin (defaults: 10, 20, 40, 60, 80, ... minutes;
   * freshness.ts nextNudgeMin). A report or reply restarts the schedule. Must be positive.
   */
  readonly nudgeEveryMin: number;
  /**
   * Minutes after an idle lane's first freshness nudge of a silence before the lead hears urgent IDLE-ESCALATE; each
   * further one for the same silence waits twice as long, while the lane keeps getting nudged. Must be positive.
   */
  readonly idleEscalateMin: number;
  readonly closeAfterMin: number;
  /**
   * Minutes after a claim's window starts that the claim keeps waiting for the supervisor's merge, when its only failing
   * Done signals are `merged` PRs it bound at their still-current head with no failed check and no conflict.
   */
  readonly mergeWaitMaxMin: number;
  /**
   * Minutes an open lane PR may stay unmergeable for a reason only a person fixes (claimed but no checks, review or
   * draft; green and clean but its lane never claimed at that head) before the lead hears urgent MERGE_STALLED once.
   */
  readonly mergeStallMin: number;
  /** Digest events wait for an urgent one, but never longer than this. */
  readonly digestMaxDelayMin: number;
  /** Minutes after a lane claimed done or finished (LANE_DONE_CLAIMED, LANE_CLOSED, CI_MERGED) for the lead to tell the owner and run dori reported before UNREPORTED. */
  readonly reportTimeoutMin: number;
  /** Event kinds (eventPolicy syntax) that open a decision obligation, closed by dori resolved <eventId> (decision-obligations.ts). */
  readonly resolveKinds: readonly string[];
  /** Minutes after a decision event for the lead to run dori resolved <eventId> before UNRESOLVED. */
  readonly resolveTimeoutMin: number;
  /**
   * Minutes an owner decision card waits unanswered before the owner is reminded of it in its chat place; each later
   * reminder waits twice as long, up to 7 days (decision-toodo-cards.ts remindOwnerDecisions). 0 sends no reminders.
   */
  readonly ownerRemindAfterMin: number;
  readonly deadPanePatterns: readonly string[];
  /** A wait without --timeout whose check errors or times out this many times in a row ends as WAIT_FAILED. */
  readonly waitMaxFailures: number;
  /** Per machine, no runtime call of a sweep round starts later than this many ms after the round began. */
  readonly sweepMachineDeadlineMs: number;
  /** How each event kind is delivered (event-policy.ts); a config's `kinds` are laid over the default table. */
  readonly eventPolicy: EventPolicy;
  /** Minutes a lane message may stay unconfirmed (queued or delivered without an ack) before the lead hears of it. */
  readonly ciConfirmMin: number;
  /** How events reach the lead: pushed pointers with take receipts. */
  readonly delivery: DeliveryConfig;
};

/** Where toodo-server answers when no release install records another address. */
const DEFAULT_SERVER_URL = "http://127.0.0.1:47616";

/**
 * A toodo-server token file (`web-token`, `mcp-token`): in the data directory of the server a release install records
 * (`server`, install.json), else in `data`, the data/ of a Toodo root with the layout marker, unless the file is missing
 * there and still present in the server's old default directory, ~/.local/share/toodo-server (the fallback goes once
 * the move has had a release). A root without the marker (`data` null) reads the old directory, as before.
 */
const serverTokenFile = (home: string, data: string | null, server: RecordedServer | undefined, name: string): string => {
  if (server) return join(server.dataDir, name);
  const legacy = join(home, ".local", "share", "toodo-server", name);
  if (data === null) return legacy;
  const file = join(data, name);
  return !existsSync(file) && existsSync(legacy) ? legacy : file;
};

/**
 * The built-in tunables for the user with home `home`. Dori reaches the server its release install records (`server`,
 * install.json: address and data directory, so an install on another port or data directory works too), else the
 * default address with the tokens of the Toodo root (`data`).
 */
export const builtInTunables = (home = homedir(), data = resolveToodoHome(home).data, server = recordedServer(home)): Tunables => ({
  leadDiet: true,
  cacheTtlMin: 5,
  leadContextCapTokens: 250_000,
  githubPollSeconds: 90,
  githubReconcileSeconds: 1_200,
  githubTimeoutMs: 30_000,
  toodoEvents: { enabled: true, url: server?.url ?? DEFAULT_SERVER_URL, tokenFile: serverTokenFile(home, data, server, "web-token") },
  toodoWriter: { url: server?.url ?? DEFAULT_SERVER_URL, tokenFile: serverTokenFile(home, data, server, "mcp-token") },
  launchKeywords: "ulw set goal and work",
  massLaunchKeywords: "/mass-ulw set goal and work",
  laneThinking: "medium",
  sessionsDir: omoSessionsDir(home),
  nudgeAfterMin: 10,
  nudgeEveryMin: 20,
  idleEscalateMin: 30,
  closeAfterMin: 5,
  mergeWaitMaxMin: 60,
  mergeStallMin: 15,
  digestMaxDelayMin: 60,
  reportTimeoutMin: 5,
  resolveKinds: DEFAULT_RESOLVE_KINDS,
  resolveTimeoutMin: 15,
  ownerRemindAfterMin: 1440,
  deadPanePatterns: ["has stopped", "no suitable jobs"],
  waitMaxFailures: 30,
  sweepMachineDeadlineMs: 20_000,
  eventPolicy: DEFAULT_EVENT_POLICY,
  ciConfirmMin: 20,
  delivery: {
    tailMonitor: true, restartMaxPerHour: 3,
    push: { ackSec: 45, retries: 2, escalateMin: 5, maxChars: 200, pasteCheckMs: 3_000, toWorking: true, takeMaxBytes: 16_384 },
  },
});

export const BUILT_IN: Tunables = builtInTunables();
