// The version the server reports: `$TOODO_VERSION` when the build sets it (the npm workflow
// passes the version it publishes), else, run from a git checkout, the version of its branch
// (`checkoutVersion`), else the version of `package.json`, as the Rust server picked it.

import { readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import pkg from "../../../package.json" with { type: "json" };

/** The branch a checkout is on (undefined when its HEAD is detached) and the commit it has checked out. */
export type CheckoutHead = { readonly branch: string | undefined; readonly commit: string };

/** A file's text, or undefined when it is missing or unreadable: then there is no checkout to read. */
const readText = (path: string): string | undefined => {
  try {
    return readFileSync(path, "utf8");
  } catch {
    return undefined;
  }
};

/**
 * The HEAD of the git checkout at `root`, read from its files (the server runs no git): a clone's `.git` directory or a
 * worktree's `.git` file, with refs loose or packed. Undefined when `root` is not a checkout.
 */
export function checkoutHead(root: string): CheckoutHead | undefined {
  const dotGit = join(root, ".git");
  const link = /^gitdir: (.+)$/m.exec(readText(dotGit) ?? "")?.[1];
  const gitDir = link === undefined ? dotGit : resolve(root, link.trim());
  const common = readText(join(gitDir, "commondir"));
  const commonDir = common === undefined ? gitDir : resolve(gitDir, common.trim());
  const head = readText(join(gitDir, "HEAD"))?.trim();
  if (head === undefined) return undefined;
  const ref = /^ref: (.+)$/.exec(head)?.[1];
  const commit = ref === undefined
    ? head
    : (readText(join(gitDir, ref)) ?? readText(join(commonDir, ref))
      ?? readText(join(commonDir, "packed-refs"))?.split("\n").find((line) => line.endsWith(` ${ref}`))?.split(" ")[0])?.trim();
  if (commit === undefined || !/^[0-9a-f]{40}([0-9a-f]{24})?$/.test(commit)) return undefined;
  return { branch: ref?.replace(/^refs\/heads\//, ""), commit };
}

/**
 * The version of a checkout whose `package.json` has `base`: the base itself on main, which releases publish, and on any
 * other branch (dev, which the owner host's checkout tracks) the dev channel's `<next patch>-dev` that the npm workflow
 * publishes, with the commit as build metadata in place of the workflow's run number, e.g. `2.0.1-dev+2dc7be1`.
 */
export function checkoutVersion(base: string, head: CheckoutHead | undefined): string {
  if (head === undefined || head.branch === "main") return base;
  const [major, minor, patch] = (base.split(/[-+]/)[0] ?? base).split(".");
  return `${major}.${minor}.${Number(patch) + 1}-dev+${head.commit.slice(0, 7)}`;
}

/**
 * Whether a module at `url` runs inside a binary `bun build --compile` made: its modules live in Bun's embedded file
 * system, `/$bunfs/root/` on Linux and macOS and `B:\~BUN\root\` on Windows (`file:///B:/%7EBUN/root/` as a URL).
 */
export const inCompiledBinary = (url: string): boolean => /^file:\/\/\/(\$bunfs\/|B:\/(~|%7E)BUN\/)/i.test(url);

/** The repository root this file runs from, or undefined in the binary `bun build --compile` made, which has none. */
const ROOT = inCompiledBinary(import.meta.url) ? undefined : fileURLToPath(new URL("../../../", import.meta.url));

export const VERSION: string = process.env.TOODO_VERSION
  || (ROOT === undefined ? pkg.version : checkoutVersion(pkg.version, checkoutHead(ROOT)));

/** `toodo-server <version>`, as `toodo-server --version` prints it. */
export function programVersion(): string {
  return `toodo-server ${VERSION}`;
}
