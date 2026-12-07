import { randomUUID } from "node:crypto";
import { chmodSync, closeSync, existsSync, fsyncSync, mkdirSync, openSync, readFileSync, renameSync, rmSync, writeFileSync, writeSync } from "node:fs";
import { dirname } from "node:path";

import { isRecord } from "./guards.ts";
import { withStateLockSync } from "./state-lock.ts";

const textOf = (path: string): string | undefined => (existsSync(path) ? readFileSync(path, "utf8") : undefined);

/**
 * Reads a JSON state file that a sweep reads every pass: undefined when it is missing. One that does not parse or fails
 * `valid` is renamed to `<path>.corrupt-<ms>-<uuid>`, logged as `<tag>_CORRUPT ... continuing with <empty>`, and read
 * as undefined, so the next pass starts from the empty state instead of failing on the same file again.
 * `lock` is the file's store lock when the caller does not hold it: the file is read again under it before the move.
 * Without one the file moves only while it still holds the text that failed, so a writer's replacement is read instead.
 */
export const readJsonState = <T>(path: string, tag: string, valid: (v: unknown) => v is T, empty: string, lock?: string): T | undefined => {
  const text = textOf(path);
  if (text === undefined) return undefined;
  let problem = "unexpected shape";
  try {
    const value: unknown = JSON.parse(text);
    if (valid(value)) return value;
  } catch (e) { problem = e instanceof Error ? e.message : String(e); }
  if (lock !== undefined) return withStateLockSync(lock, () => readJsonState(path, tag, valid, empty));
  if (textOf(path) !== text) return readJsonState(path, tag, valid, empty);
  const aside = `${path}.corrupt-${Date.now()}-${randomUUID()}`;
  renameSync(path, aside);
  console.error(`${tag}_CORRUPT moved ${path} to ${aside}: ${problem}; continuing with ${empty}`);
  return undefined;
};

/** Runs `write` against `tmp` and removes `tmp` when it throws, so a failed replace leaves no partial copy behind. */
const throughTmp = (tmp: string, write: () => void): void => {
  try { write(); } catch (e) {
    rmSync(tmp, { force: true });
    throw e;
  }
};

/**
 * Replaces `path` atomically through a unique tmp file and rename; nothing is fsynced, so a crash may lose the update but never tears it.
 * Concurrent writers of one path never share a tmp file: the last rename wins whole.
 */
export const replaceFileAtomic = (path: string, data: string, mode: number): void => {
  const tmp = `${path}.${randomUUID()}.tmp`;
  throughTmp(tmp, () => {
    writeFileSync(tmp, data, { mode });
    renameSync(tmp, path);
  });
};

/**
 * fsyncs the directory `path`, so a rename or a new entry in it survives a crash. Windows refuses an fsync of a directory
 * handle (EPERM) and journals NTFS metadata itself, so there it does nothing.
 */
export const syncDir = (path: string): void => {
  if (process.platform === "win32") return;
  const fd = openSync(path, "r");
  try { fsyncSync(fd); } finally { closeSync(fd); }
};

/** Replaces `path` durably: tmp file (unique unless the caller names one), fsync, rename, then fsync of the directory so the rename survives a crash. */
export const replaceFileDurable = (path: string, data: string, mode: number, tmp = `${path}.${randomUUID()}.tmp`): void => {
  throughTmp(tmp, () => {
    const fd = openSync(tmp, "w", mode);
    try {
      writeFileSync(fd, data);
      fsyncSync(fd);
    } finally { closeSync(fd); }
    renameSync(tmp, path);
  });
  syncDir(dirname(path));
};

/** Appends `data` to `path` (created with `mode`, even when `data` is empty) and fsyncs it before returning. */
export const appendFileDurable = (path: string, data: string, mode: number): void => {
  const fd = openSync(path, "a", mode);
  try {
    const bytes = Buffer.from(data);
    let at = 0;
    while (at < bytes.length) at += writeSync(fd, bytes, at);
    fsyncSync(fd);
  } finally { closeSync(fd); }
};

/** Seams for `renameWithRetry`: the platform (default `process.platform`), the rename itself, and the pause between tries. */
export type RenameDeps = {
  readonly platform?: NodeJS.Platform;
  readonly rename?: (from: string, to: string) => void;
  readonly sleep?: (ms: number) => void;
};

/** Retries after the first failed rename on Windows, where antivirus and the indexer briefly hold files open. */
export const RENAME_RETRIES = 5;
export const RENAME_RETRY_MS = 50;
const RENAME_BUSY: ReadonlySet<string> = new Set(["EPERM", "EACCES", "EBUSY"]);

/**
 * `renameSync(from, to)`. On win32 an `EPERM`, `EACCES` or `EBUSY` failure is retried up to `RENAME_RETRIES` times,
 * `RENAME_RETRY_MS` apart; any other error, or the last one, is thrown. Elsewhere it is a plain rename.
 */
export const renameWithRetry = (from: string, to: string, deps: RenameDeps = {}): void => {
  const rename = deps.rename ?? renameSync;
  if ((deps.platform ?? process.platform) !== "win32") {
    rename(from, to);
    return;
  }
  const sleep = deps.sleep ?? Bun.sleepSync;
  for (let attempt = 0; ; attempt++) {
    try {
      rename(from, to);
      return;
    } catch (error) {
      const code = (error as NodeJS.ErrnoException | undefined)?.code;
      if (attempt >= RENAME_RETRIES || !code || !RENAME_BUSY.has(code)) throw error;
      sleep(RENAME_RETRY_MS);
    }
  }
};

export const writeFileAtomic = (path: string, content: string, mode: number, deps: RenameDeps = {}): void => {
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  const tmp = `${path}.tmp-${process.pid}-${Date.now()}`;
  const fd = openSync(tmp, "w", mode);
  try { writeFileSync(fd, content); fsyncSync(fd); } finally { closeSync(fd); }
  chmodSync(tmp, mode);
  renameWithRetry(tmp, path, deps);
};
