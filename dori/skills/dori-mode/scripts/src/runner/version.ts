import { existsSync } from "node:fs";
import { dirname, join } from "node:path";

import type { Runner } from "../run.ts";

/** The global `buildBundle` defines (`bun build --define`) with the version of the source it was built from. */
export const RUNNER_VERSION_DEFINE = "DORI_RUNNER_VERSION";

declare const DORI_RUNNER_VERSION: string | undefined;

/** The short git SHA of the checkout at `dir`, or undefined when `dir` is not in one or git fails. */
export const gitVersion = async (run: Runner, dir: string): Promise<string | undefined> => {
  const head = await run(["git", "-C", dir, "rev-parse", "--short", "HEAD"], { timeoutMs: 5_000 }).catch(() => undefined);
  return head?.code === 0 ? head.out.trim() || undefined : undefined;
};

/** The toodo binary of the Toodo release bundle at `bundle`: bin/toodo, bin\toodo.exe on Windows. */
export const releaseBinary = (bundle: string, platform: string = process.platform): string =>
  join(bundle, "bin", platform === "win32" ? "toodo.exe" : "toodo");

/** The version the Toodo release bundle at `bundle` prints (`bin/toodo --version`: `toodo <version>`), undefined when it prints none. */
export const toodoVersion = async (run: Runner, bundle: string, platform: string = process.platform): Promise<string | undefined> =>
  /^toodo (\S+)$/.exec((await run([releaseBinary(bundle, platform), "--version"], { timeoutMs: 10_000 })).out.trim())?.[1];

/** The Toodo release bundle (the nearest directory above `dir` holding its toodo binary) whose dori-src/ holds `dir`, else undefined. */
const releaseBundleOf = (dir: string): string | undefined => {
  for (let at = dir; at !== dirname(at); at = dirname(at)) if (existsSync(releaseBinary(at))) return at;
  return undefined;
};

/**
 * The version of the Dori source at `dir`: its checkout's short git SHA, else, for the dori-src/ of a Toodo release
 * (an npm or install.sh install, which has no checkout), that release's version. Undefined when neither is known.
 */
export const sourceVersion = async (run: Runner, dir: string): Promise<string | undefined> => {
  const sha = await gitVersion(run, dir);
  if (sha !== undefined) return sha;
  const bundle = releaseBundleOf(dir);
  return bundle === undefined ? undefined : toodoVersion(run, bundle).catch(() => undefined);
};

/**
 * The version a runner reports in its hello. An installed runner is a bundle under `<root>/runner/bin` with no source
 * around it, so the bundle carries the version it was built from; a runner started from the source asks it.
 */
export const runnerVersion = async (run: Runner, dir: string): Promise<string | undefined> =>
  (typeof DORI_RUNNER_VERSION === "string" && DORI_RUNNER_VERSION) || sourceVersion(run, dir);
