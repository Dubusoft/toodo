// Whether a newer Toodo is released: the web app shows it in its settings. Each install kind reads the source its
// update installs from: an npm install reads the npm registry (npm publishes a version only after its GitHub
// release, so GitHub may name one npm does not have yet), any other install reads GitHub's releases, and Dori's
// supervisor updates a release install from them.

import { readFileSync } from "node:fs";
import { STATUS_CODES } from "node:http";
import { basename, dirname, join, resolve } from "node:path";

// The reply type straight from the shared API, which imports nothing: Dori's update imports this module too.
import type { UpdateCheck } from "../../../src/lib/api.ts";

/** The npm package Toodo is published as; Dori's pending release updates are named `<PACKAGE>@<version>`. */
export const PACKAGE = "@dubusoft/toodo";
/** The GitHub REST API of the repository the server asks, unless `TOODO_RELEASES_API` names another one. */
const DEFAULT_RELEASES_API = "https://api.github.com/repos/Dubusoft/toodo";
/** Where people see every release. */
const RELEASES_PAGE = "https://github.com/Dubusoft/toodo/releases";
/** How many of the newest releases the dev channel looks through: the npm workflow keeps the newest 10 dev
 * prereleases (plus the v1.x ones), and a newer stable release is newer than all of them. */
const RELEASES_PAGE_SIZE = 100;
const TIMEOUT_MS = 10_000;

/** The channel an installed `version` follows: prereleases follow `dev`, releases `latest`. */
export function channelOf(version: string): "dev" | "latest" {
  return version.includes("-") ? "dev" : "latest";
}

const NUMBER = "(0|[1-9]\\d*)";
const IDENTIFIER = "(?:0|[1-9]\\d*|\\d*[A-Za-z-][0-9A-Za-z-]*)";
const SEMVER = new RegExp(
  `^${NUMBER}\\.${NUMBER}\\.${NUMBER}(?:-(${IDENTIFIER}(?:\\.${IDENTIFIER})*))?(?:\\+[0-9A-Za-z-]+(?:\\.[0-9A-Za-z-]+)*)?$`,
);

interface Version {
  core: [bigint, bigint, bigint];
  pre: string[];
}

function parseVersion(version: string): Version | null {
  const match = SEMVER.exec(version);
  if (match === null) return null;
  const [, major, minor, patch, pre] = match;
  return {
    core: [BigInt(major as string), BigInt(minor as string), BigInt(patch as string)],
    pre: pre === undefined ? [] : pre.split("."),
  };
}

function sign(a: bigint | string, b: bigint | string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

/** Prerelease precedence: a release outranks its prereleases, whose identifiers compare in
 * order, numbers by value and below words. */
function comparePre(a: string[], b: string[]): number {
  if (a.length === 0 || b.length === 0) return sign(BigInt(b.length), BigInt(a.length));
  for (let i = 0; i < Math.min(a.length, b.length); i += 1) {
    const x = a[i] as string;
    const y = b[i] as string;
    const xNumeric = /^\d+$/.test(x);
    const yNumeric = /^\d+$/.test(y);
    const order = xNumeric && yNumeric
      ? sign(BigInt(x), BigInt(y))
      : xNumeric !== yNumeric ? (xNumeric ? -1 : 1) : sign(x, y);
    if (order !== 0) return order;
  }
  return sign(BigInt(a.length), BigInt(b.length));
}

/** How `version` compares with `installed` by semver precedence (build metadata is
 * ignored): negative, zero, or positive, or `null` when either is not a semver version. */
export function compareVersions(version: string, installed: string): number | null {
  const a = parseVersion(version);
  const b = parseVersion(installed);
  if (a === null || b === null) return null;
  for (let i = 0; i < 3; i += 1) {
    const order = sign(a.core[i] as bigint, b.core[i] as bigint);
    if (order !== 0) return order;
  }
  return comparePre(a.pre, b.pre);
}

/**
 * The version of a GitHub release a channel can update to, else `null`: the release's tag is `v<semver>` (which
 * leaves out `updater-dev`, the desktop updater feed) and it is not a draft. The npm workflow
 * (.github/workflows/npm.yml, job release) creates each release as a draft, uploads every platform's archive and
 * checksum and then install.sh and install.ps1, and only then publishes it (`gh release edit --draft=false`), so a
 * release that is not a draft has its install assets; a run that fails halfway leaves a draft, which a re-run
 * finishes. Drafts are only listed to a token that can push, hence the check. No asset is required by name: the
 * v1.x releases, still the newest stable ones, predate install.sh.
 */
function releaseVersion(release: unknown, channel: "dev" | "latest"): string | null {
  if (typeof release !== "object" || release === null) return null;
  const { tag_name: tag, draft, prerelease } = release as Record<string, unknown>;
  if (draft !== false || typeof tag !== "string" || !tag.startsWith("v")) return null;
  const version = tag.slice(1);
  const parsed = parseVersion(version);
  if (parsed === null) return null;
  // The latest channel takes only releases; the dev channel takes prereleases and releases alike.
  if (channel === "latest" && (prerelease !== false || parsed.pre.length > 0)) return null;
  return version;
}

/** The check of `current` against `releases`, GitHub release objects (`tag_name`, `draft`, `prerelease`):
 * the newest version among those its channel can update to. */
export function fromReleases(current: string, releases: readonly unknown[]): UpdateCheck {
  const channel = channelOf(current);
  let latest: string | null = null;
  for (const release of releases) {
    const version = releaseVersion(release, channel);
    if (version !== null && (latest === null || (compareVersions(version, latest) ?? 0) > 0)) latest = version;
  }
  return {
    current,
    channel,
    latest,
    newer: latest !== null && (compareVersions(latest, current) ?? 0) > 0,
    error: latest === null ? `GitHub has no complete ${channel} release of Toodo; see the releases at ${RELEASES_PAGE}` : null,
  };
}

/** The releases the channel picks from: the latest release (GitHub skips prereleases and drafts there; none
 * when it answers 404) for `latest`, the newest releases for `dev`. */
async function releases(api: string, channel: "dev" | "latest"): Promise<unknown[]> {
  const base = api.replace(/\/+$/, "");
  const url = new URL(channel === "latest" ? `${base}/releases/latest` : `${base}/releases?per_page=${RELEASES_PAGE_SIZE}`).href;
  const token = process.env.GH_TOKEN || process.env.GITHUB_TOKEN;
  let response: Response;
  try {
    response = await fetch(url, {
      signal: AbortSignal.timeout(TIMEOUT_MS),
      redirect: "follow",
      headers: {
        Accept: "application/vnd.github+json",
        "User-Agent": "toodo",
        ...(token ? { Authorization: `Bearer ${token}` } : {}),
      },
    });
  } catch {
    throw new Error(`error sending request for url (${url})`);
  }
  if (channel === "latest" && response.status === 404) return [];
  if (!response.ok) {
    throw new Error(`GET ${url} answered ${response.status} ${STATUS_CODES[response.status] ?? "<unknown status code>"}`);
  }
  let body: string;
  try {
    body = await response.text();
  } catch {
    throw new Error(`request or response body error for url (${url})`);
  }
  let json: unknown;
  try {
    json = JSON.parse(body);
  } catch (error) {
    throw new Error(`GET ${url} sent no JSON: ${error instanceof Error ? error.message : String(error)}`);
  }
  if (channel === "latest") return [json];
  if (!Array.isArray(json)) throw new Error(`GET ${url} sent no list of releases`);
  return json;
}

/** Asks GitHub's releases (`TOODO_RELEASES_API`, else Dubusoft/toodo's; `GH_TOKEN` or `GITHUB_TOKEN`, when set,
 * raises the rate limit) for the newest version on the channel of `current`, the version the server runs. */
export async function checkUpdate(
  current: string,
  api = process.env.TOODO_RELEASES_API || DEFAULT_RELEASES_API,
): Promise<UpdateCheck> {
  const channel = channelOf(current);
  try {
    return fromReleases(current, await releases(api, channel));
  } catch (cause) {
    return {
      current,
      channel,
      latest: null,
      newer: false,
      error: `cannot reach GitHub releases ${api}: ${cause instanceof Error ? cause.message : String(cause)}; check the server's network`,
    };
  }
}

/** The check of an npm install running `current` against npm's dist-tag `channel` (the channel of `current` unless
 * given), read with `npm view <PACKAGE>@<channel> version` through `run`. An npm install updates from npm, which
 * publishes a version only after its GitHub release (.github/workflows/npm.yml, job publish), so GitHub's releases may
 * name a version npm does not have yet. */
export async function checkNpm(
  current: string,
  run: (argv: readonly string[]) => Promise<{ readonly code: number; readonly out: string; readonly err?: string }>,
  channel: "dev" | "latest" = channelOf(current),
): Promise<UpdateCheck> {
  const spec = `${PACKAGE}@${channel}`;
  const viewed = await run(["npm", "view", spec, "version"]);
  // The version is the first line: a caller's `out` may be stdout followed by stderr, where npm prints its warnings.
  const latest = viewed.code === 0 ? (viewed.out.trim().split("\n")[0] ?? "") : "";
  const order = compareVersions(latest, current);
  if (order === null) {
    const why = (viewed.err || viewed.out).trim().split("\n")[0] || "no version";
    return { current, channel, latest: null, newer: false, error: `npm view ${spec} version: ${why}` };
  }
  return { current, channel, latest, newer: order > 0, error: null };
}

/** The root of the npm package `@dubusoft/toodo` when `exe` is the binary its launcher fetched (vendor/bin/toodo), else undefined. */
export function npmPackageOf(exe: string): string | undefined {
  const vendor = resolve(dirname(exe), "..");
  let manifest: string;
  try {
    manifest = readFileSync(join(vendor, "..", "package.json"), "utf8");
  } catch {
    return undefined;
  }
  if (basename(vendor) !== "vendor") return undefined;
  return (JSON.parse(manifest) as { name?: unknown }).name === PACKAGE ? resolve(vendor, "..") : undefined;
}

/** Asks the npm registry (`TOODO_NPM_REGISTRY`, else registry.npmjs.org) over HTTP for the dist-tag of the channel of
 * `current`, the same version `dori update` installs for an npm install (the server runs no npm). */
export async function checkNpmRegistry(
  current: string,
  registry = process.env.TOODO_NPM_REGISTRY || "https://registry.npmjs.org",
): Promise<UpdateCheck> {
  const channel = channelOf(current);
  const url = `${registry.replace(/\/+$/, "")}/-/package/${PACKAGE.replace("/", "%2f")}/dist-tags`;
  const failed = (error: string): UpdateCheck => ({ current, channel, latest: null, newer: false, error });
  let body: string;
  try {
    const response = await fetch(url, {
      signal: AbortSignal.timeout(TIMEOUT_MS),
      redirect: "follow",
      headers: { Accept: "application/json", "User-Agent": "toodo" },
    });
    if (!response.ok) {
      return failed(`cannot reach the npm registry ${registry}: GET ${url} answered ${response.status} ${STATUS_CODES[response.status] ?? "<unknown status code>"}; check the server's network`);
    }
    body = await response.text();
  } catch (cause) {
    return failed(`cannot reach the npm registry ${registry}: ${cause instanceof Error ? cause.message : String(cause)}; check the server's network`);
  }
  let tags: unknown;
  try {
    tags = JSON.parse(body);
  } catch (error) {
    return failed(`cannot reach the npm registry ${registry}: GET ${url} sent no JSON: ${error instanceof Error ? error.message : String(error)}; check the server's network`);
  }
  const latest = typeof tags === "object" && tags !== null ? (tags as Record<string, unknown>)[channel] : undefined;
  const order = typeof latest === "string" ? compareVersions(latest, current) : null;
  if (typeof latest !== "string" || order === null) return failed(`npm has no ${channel} version of ${PACKAGE}; see ${url}`);
  return { current, channel, latest, newer: order > 0, error: null };
}

/** The update check the web app shows for `current`, from the source the update button installs from. A dev
 * checkout's version carries its commit as build metadata (`2.0.1-dev+2dc7be1`, server/src/surface/version.ts), which no
 * release is built from, so there is nothing released to compare it with: git updates it. An npm install (`exe` is
 * the binary its launcher fetched) reads the npm registry: npm publishes a version only after its GitHub release, so
 * GitHub may announce one npm cannot install yet. Any other install reads GitHub's releases. */
export async function appUpdateCheck(current: string, exe = process.execPath): Promise<UpdateCheck> {
  if (!current.includes("+")) return npmPackageOf(exe) !== undefined ? checkNpmRegistry(current) : checkUpdate(current);
  return {
    current,
    channel: channelOf(current),
    latest: null,
    newer: false,
    error: `Toodo ${current} runs from a source checkout, which toodo update updates from git; no release is built from it to compare it with`,
  };
}
