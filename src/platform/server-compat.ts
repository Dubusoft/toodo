/**
 * Whether the `toodo-server` the app talks to is one this build can use. The app checks it once signed in, since the
 * check needs the stored token, and again after each reconnect: `ServerCompatBanner`, which `src/App.tsx` renders,
 * runs `checkServer()` and warns while the server is older than `MIN_SERVER_VERSION`. Nothing waits for the check, and
 * the native shells (Tauri, Capacitor) load the same app, so they show the same warning.
 *
 * The check runs the `app_info` command through `invoke` (`POST /api/rpc/app_info`, answering `{ name: "toodo",
 * version }`), so it reaches the active server the way every command does: relative URLs, or the relay session, with
 * the stored token. The server has no endpoint that answers without a token, and `AppInfo` carries no feature list.
 */
import { invoke } from "@/web/core";

/** The oldest server version this build works with: the version of `package.json` when the native shells were added. */
export const MIN_SERVER_VERSION = "2.0.0";

/**
 * The features a server has, by the first version that has them. The server reports no feature list, so a client
 * infers them from the version it reports. Keep it to features a client must gate on.
 */
const FEATURE_SINCE: Readonly<Record<string, string>> = {
  /** The device list and per-device tokens (`/api/devices/...`). */
  devices: "2.0.0",
  /** Web Push subscriptions (`/api/push/...`). */
  push: "2.0.0",
  /** The end-to-end relay session (`docs/relay.md`). */
  relay: "2.0.0",
};

type ServerStatus = "compatible" | "too-old" | "unreachable" | "not-toodo";

interface ServerCheck {
  readonly status: ServerStatus;
  /** The version the server reported, null when it did not answer as a toodo server. */
  readonly version: string | null;
  /** The features the server has: empty unless it answered as a toodo server. */
  readonly features: ReadonlySet<string>;
}

interface Parsed {
  readonly core: readonly [number, number, number];
  readonly pre: readonly string[];
}

/** `major.minor.patch` with an optional `-prerelease` and `+build`; null when `version` is not of that shape. */
function parse(version: string): Parsed | null {
  const match = /^v?(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?(?:\+[0-9A-Za-z.-]+)?$/.exec(version.trim());
  if (match === null) return null;
  return {
    core: [Number(match[1]), Number(match[2]), Number(match[3])],
    pre: match[4] === undefined ? [] : match[4].split("."),
  };
}

function compareIdentifier(a: string, b: string): number {
  const numeric = /^\d+$/;
  if (numeric.test(a) && numeric.test(b)) return Math.sign(Number(a) - Number(b));
  // A numeric identifier is lower than an alphanumeric one.
  if (numeric.test(a)) return -1;
  if (numeric.test(b)) return 1;
  return a < b ? -1 : a > b ? 1 : 0;
}

/**
 * Orders two versions as semver does, ignoring build metadata: a prerelease (`2.0.1-dev.389`) is below its release
 * (`2.0.1`) and above the previous one. Returns a negative number, zero, or a positive number. A string that is not a
 * version sorts below every version.
 */
export function compareVersions(a: string, b: string): number {
  const left = parse(a);
  const right = parse(b);
  if (left === null || right === null) return left === right ? 0 : left === null ? -1 : 1;
  for (let i = 0; i < 3; i++) {
    const diff = left.core[i]! - right.core[i]!;
    if (diff !== 0) return Math.sign(diff);
  }
  if (left.pre.length === 0 || right.pre.length === 0) return Math.sign(right.pre.length - left.pre.length);
  for (let i = 0; i < Math.min(left.pre.length, right.pre.length); i++) {
    const diff = compareIdentifier(left.pre[i]!, right.pre[i]!);
    if (diff !== 0) return diff;
  }
  return Math.sign(left.pre.length - right.pre.length);
}

/** The features of a server at `version`, from `FEATURE_SINCE`. */
export function featuresOf(version: string): ReadonlySet<string> {
  return new Set(Object.entries(FEATURE_SINCE).filter(([, since]) => compareVersions(version, since) >= 0).map(([name]) => name));
}

const NONE: ReadonlySet<string> = new Set();

/**
 * Asks the active server for its version. `unreachable`: the request failed, was refused (no or rejected token) or
 * timed out. `not-toodo`: something answered, but not as a toodo server. `too-old`: a toodo server below
 * `MIN_SERVER_VERSION`, with the features its version has. Never rejects.
 */
export async function checkServer(): Promise<ServerCheck> {
  let info: unknown;
  try {
    info = await invoke<unknown>("app_info");
  } catch (error) {
    // A body that is not JSON (a proxy's page, another server) is not a toodo server's answer.
    const status = error instanceof SyntaxError ? "not-toodo" : "unreachable";
    return { status, version: null, features: NONE };
  }
  const { name, version } = (typeof info === "object" && info !== null ? info : {}) as { name?: unknown; version?: unknown };
  if (name !== "toodo" || typeof version !== "string" || parse(version) === null) {
    return { status: "not-toodo", version: null, features: NONE };
  }
  const status = compareVersions(version, MIN_SERVER_VERSION) >= 0 ? "compatible" : "too-old";
  return { status, version, features: featuresOf(version) };
}
