import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { isRecord } from "./guards.ts";
import { readJsonState, replaceFileDurable } from "./durable-write.ts";
import type { FlowDeps } from "./done-flow.ts";
import type { Runner } from "./run.ts";

/**
 * Keeps omo's agreement-event receipts from growing system/ without bound. omo appends one
 * `<!-- agreement-event: <sha256> -->` line per agreement event to system/agreements.md as a dedupe guard and never
 * projects them, but its advisory sizes every committed system/**\/*.md, so the receipts alone push a repo over it.
 * Old receipts are safe to move: omo's extraction cursor never revisits old messages, and omo reads receipts only from
 * that file. This sweep moves all but the newest ones to reference/agreement-receipts-archive.md (not projected) and
 * commits the move as a plain git commit, which omo keeps committing on top of.
 */

export class MemoryReceiptsError extends Error {}

/** A repo is trimmed once it holds more receipts than this... */
export const RECEIPTS_ARCHIVE_AT = 400;
/** ...down to this many, the newest by the commit that first added them. */
export const RECEIPTS_KEEP = 200;
export const RECEIPTS_EVERY_MS = 60 * 60_000;

export const AGREEMENTS_FILE = join("system", "agreements.md");
export const RECEIPTS_ARCHIVE_FILE = join("reference", "agreement-receipts-archive.md");
export const RECEIPTS_COMMIT_MESSAGE = "chore(memory): archive old agreement receipts out of system/";
const ARCHIVE_HEADER = "---\ndescription: Archived agreement-event receipts moved out of system/agreements.md, which omo only appends to\n---\n";

/** omo's own receipt line, exactly; anything else in agreements.md is not a receipt. */
const RECEIPT = /^<!-- agreement-event: ([0-9a-f]{64}) -->$/;
const receiptLine = (hash: string): string => `<!-- agreement-event: ${hash} -->`;

/** The receipt hashes of a file's lines, in file order. */
export const receiptsIn = (text: string): string[] =>
  text.split("\n").flatMap((line) => { const m = RECEIPT.exec(line); return m?.[1] ? [m[1]] : []; });

export type ReceiptSplit = {
  /** agreements.md without the moved receipt lines; every other line is kept byte for byte. */
  readonly text: string;
  /** The moved hashes, sorted. */
  readonly moved: readonly string[];
  readonly total: number;
};

/**
 * Keeps the `keep` newest receipts of `text` by `addedAt` (commit time in seconds of the commit that first added each
 * one; a receipt git never saw added counts as oldest) and drops the other receipt lines. Equal times break by hash,
 * so the split is the same on every run.
 */
export const splitReceipts = (text: string, addedAt: ReadonlyMap<string, number>, keep: number): ReceiptSplit => {
  const hashes = [...new Set(receiptsIn(text))];
  const age = (hash: string): number => addedAt.get(hash) ?? -Infinity;
  const oldestFirst = [...hashes].sort((a, b) => age(a) - age(b) || (a < b ? -1 : a > b ? 1 : 0));
  const moved = new Set(oldestFirst.slice(0, Math.max(0, oldestFirst.length - keep)));
  const kept = text.split("\n").filter((line) => { const m = RECEIPT.exec(line); return !(m?.[1] && moved.has(m[1])); });
  return { text: kept.join("\n"), moved: [...moved].sort(), total: hashes.length };
};

/** The archive with `moved` appended after what it already holds; receipts it already has are not written twice. */
export const appendToArchive = (archive: string | undefined, moved: readonly string[]): string => {
  const base = archive ?? ARCHIVE_HEADER;
  const have = new Set(receiptsIn(base));
  const fresh = moved.filter((hash) => !have.has(hash)).map(receiptLine);
  if (!fresh.length) return base;
  return `${base}${base.endsWith("\n") ? "" : "\n"}${fresh.join("\n")}\n`;
};

/**
 * When each receipt was first added: one `git log -p` over agreements.md's history, oldest commit first, so the first
 * `+` line naming a hash is the commit that added it. omo rewrites the file sorted, so line order says nothing.
 */
export const receiptAges = async (run: Runner, repo: string): Promise<Map<string, number>> => {
  const r = await run(["git", "-C", repo, "log", "--reverse", "--format=%x00%ct", "-p", "--unified=0", "--no-color", "--no-ext-diff", "--", AGREEMENTS_FILE], { timeoutMs: 60_000 });
  if (r.code !== 0) throw gitError("log", r);
  const ages = new Map<string, number>();
  for (const chunk of r.out.split("\0")) {
    const [head = "", ...lines] = chunk.split("\n");
    const at = Number(head.trim());
    if (!Number.isFinite(at)) continue;
    for (const line of lines) {
      const m = line.startsWith("+") ? RECEIPT.exec(line.slice(1)) : null;
      if (m?.[1] && !ages.has(m[1])) ages.set(m[1], at);
    }
  }
  return ages;
};

const T = { timeoutMs: 20_000 };
const gitError = (what: string, r: { readonly code: number; readonly out: string; readonly err: string }): MemoryReceiptsError =>
  new MemoryReceiptsError(`git ${what}: ${(r.err || r.out).trim().split("\n")[0]?.slice(0, 120) || `exit ${r.code}`}`);

const fsStep = <V>(what: string, step: () => V): V => {
  try { return step(); }
  catch (e) { throw new MemoryReceiptsError(`${what}: ${e instanceof Error ? e.message : String(e)}`); }
};

export type RepoOutcome =
  | { readonly kind: "under"; readonly total: number }
  /** omo is mid-write (an index lock or uncommitted changes); tried again next round. */
  | { readonly kind: "busy"; readonly reason: string }
  | { readonly kind: "archived"; readonly moved: number; readonly total: number; readonly kept: number };

/**
 * Archives one repo's old receipts and commits both files, only from a clean worktree with no index lock. A failed
 * add or commit restores both paths to HEAD, so the worktree is left as it was found; the error is then thrown.
 */
export const archiveRepoReceipts = async (run: Runner, repo: string): Promise<RepoOutcome> => {
  const agreementsPath = join(repo, AGREEMENTS_FILE);
  const text = fsStep(`read ${AGREEMENTS_FILE}`, () => readFileSync(agreementsPath, "utf8"));
  const total = new Set(receiptsIn(text)).size;
  if (total <= RECEIPTS_ARCHIVE_AT) return { kind: "under", total };
  if (existsSync(join(repo, ".git", "index.lock"))) return { kind: "busy", reason: "index.lock exists" };
  const status = await run(["git", "-C", repo, "status", "--porcelain"], T);
  if (status.code !== 0) throw gitError("status", status);
  if (status.out.trim()) return { kind: "busy", reason: "uncommitted changes" };
  const split = splitReceipts(text, await receiptAges(run, repo), RECEIPTS_KEEP);
  const archivePath = join(repo, RECEIPTS_ARCHIVE_FILE);
  const archiveExisted = existsSync(archivePath);
  const archive = archiveExisted ? fsStep(`read ${RECEIPTS_ARCHIVE_FILE}`, () => readFileSync(archivePath, "utf8")) : undefined;
  const restore = async (): Promise<void> => {
    await run(["git", "-C", repo, "reset", "-q", "HEAD", "--", AGREEMENTS_FILE, RECEIPTS_ARCHIVE_FILE], T);
    await run(["git", "-C", repo, "checkout", "-q", "HEAD", "--", AGREEMENTS_FILE, ...(archiveExisted ? [RECEIPTS_ARCHIVE_FILE] : [])], T);
    if (!archiveExisted) rmSync(archivePath, { force: true });
  };
  try {
    fsStep(`write ${RECEIPTS_ARCHIVE_FILE}`, () => {
      mkdirSync(join(repo, "reference"), { recursive: true });
      writeFileSync(archivePath, appendToArchive(archive, split.moved));
    });
    fsStep(`write ${AGREEMENTS_FILE}`, () => writeFileSync(agreementsPath, split.text));
    const add = await run(["git", "-C", repo, "add", "--", AGREEMENTS_FILE, RECEIPTS_ARCHIVE_FILE], T);
    if (add.code !== 0) throw gitError("add", add);
    // Memory repos carry no user config, so the identity is given here; hooks are omo's business, not this commit's.
    const commit = await run(["git", "-C", repo, "-c", "user.name=Dori", "-c", "user.email=dori@omo.local", "commit", "-q", "--no-verify", "-m", RECEIPTS_COMMIT_MESSAGE], T);
    if (commit.code !== 0) throw gitError("commit", commit);
  } catch (e) {
    await restore();
    throw e;
  }
  return { kind: "archived", moved: split.moved.length, total, kept: total - split.moved.length };
};

/** Agent repos holding system/agreements.md, by agent dir name. */
const agentRepos = (home: string): (readonly [name: string, repo: string])[] => {
  const agents = join(home, ".omo", "memory", "agents");
  let names: string[];
  try { names = readdirSync(agents); } catch { return []; }
  return names.sort().map((name) => [name, join(agents, name, "repo")] as const).filter(([, repo]) => existsSync(join(repo, AGREEMENTS_FILE)));
};

type SweepState = { readonly at?: number };
const isSweepState = (v: unknown): v is SweepState => isRecord(v) && (v.at === undefined || typeof v.at === "number");

/**
 * The supervisor's receipt sweep, at most once every RECEIPTS_EVERY_MS over every omo agent repo under
 * <home>/.omo/memory/agents. A repo archived is logged (MEMORY_RECEIPTS) with no lead line; a busy repo waits for the
 * next run; a failing repo is one digest MEMORY_RECEIPTS_WARN line and never stops the others. The run is recorded in
 * <stateDir>/memory-receipts.json before the work, so a failure waits for the next hourly turn.
 */
export const receiptSweep = async (deps: Pick<FlowDeps, "run" | "clock" | "config">, home: string): Promise<string[]> => {
  const path = join(deps.config.stateDir, "memory-receipts.json");
  const now = deps.clock.now();
  // A corrupt state is moved aside and read as empty: the sweep runs now.
  const state = readJsonState(path, "MEMORY_RECEIPTS", isSweepState, "no receipt sweep baseline") ?? {};
  if (now - (state.at ?? -Infinity) < RECEIPTS_EVERY_MS) return [];
  mkdirSync(deps.config.stateDir, { recursive: true });
  replaceFileDurable(path, JSON.stringify({ at: now }), 0o600, `${path}.${process.pid}.tmp`);
  const warnings: string[] = [];
  for (const [name, repo] of agentRepos(home)) {
    let outcome: RepoOutcome;
    try { outcome = await archiveRepoReceipts(deps.run, repo); }
    catch (e) {
      if (!(e instanceof MemoryReceiptsError)) throw e;
      warnings.push(`MEMORY_RECEIPTS_WARN ${name}: ${e.message}`);
      continue;
    }
    switch (outcome.kind) {
      case "under": break;
      case "busy": console.log(`MEMORY_RECEIPTS skipped ${name} this round (${outcome.reason})`); break;
      case "archived": console.log(`MEMORY_RECEIPTS archived ${outcome.moved} of ${outcome.total} agreement receipts in ${name} (kept ${outcome.kept})`); break;
      default: { const never: never = outcome; throw new Error(`unknown outcome ${String(never)}`); }
    }
  }
  return warnings;
};
