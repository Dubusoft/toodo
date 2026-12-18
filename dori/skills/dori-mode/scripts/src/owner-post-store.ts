import { existsSync, mkdirSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";

import { replaceFileAtomic } from "./durable-write.ts";

/**
 * The publication record of one owner post effect key (lane-toodo.ts publishOwnerPost), under
 * `<stateDir>/owner-posts/<sha256 of the key>.json`: what is being posted, what the server posted, which texts the server
 * refused as another content for the same key, and whether the post's report receipt is written. A retry only ever sends
 * what the record holds, so a crash never posts a second text or uploads the files again.
 */
export type OwnerPostRecord = {
  readonly key: string;
  readonly lane: string;
  readonly pending?: { readonly digest: string; readonly body: string; readonly attachments: readonly number[] };
  readonly posted?: {
    readonly id: number; readonly digest: string; readonly target: string; readonly result: boolean;
    /** The lane's claim (its `at`) when posted, null without one: the report obligation the post answers. */
    readonly claimAt: string | null;
    readonly receipt: boolean | "superseded";
  };
  readonly rejected: readonly string[];
  readonly existing?: number;
};

export const OWNER_POSTS_DIR = "owner-posts";

export const digestOf = (text: string): string => new Bun.CryptoHasher("sha256").update(text).digest("hex");

const recordPath = (stateDir: string, key: string): string => join(stateDir, OWNER_POSTS_DIR, `${digestOf(key)}.json`);

export const readOwnerPost = (stateDir: string, key: string, lane: string): OwnerPostRecord => {
  try {
    const raw = JSON.parse(readFileSync(recordPath(stateDir, key), "utf8")) as OwnerPostRecord;
    if (raw.key === key) return raw;
  } catch { /* no record yet */ }
  return { key, lane, rejected: [] };
};

export const writeOwnerPost = (stateDir: string, record: OwnerPostRecord): void => {
  mkdirSync(join(stateDir, OWNER_POSTS_DIR), { recursive: true });
  replaceFileAtomic(recordPath(stateDir, record.key), JSON.stringify(record), 0o600);
};

/** Every record whose result post has no receipt yet: a crash between the post and its receipt. */
export const unreceipted = (stateDir: string): OwnerPostRecord[] => {
  const dir = join(stateDir, OWNER_POSTS_DIR);
  if (!existsSync(dir)) return [];
  return readdirSync(dir).filter((f) => f.endsWith(".json")).flatMap((f) => {
    try {
      const record = JSON.parse(readFileSync(join(dir, f), "utf8")) as OwnerPostRecord;
      return record.posted?.result && record.posted.receipt === false ? [record] : [];
    } catch { return []; }
  });
};

/** The fact a merge is: its merge commits, in any order. Shared by the supervisor's follow-up and the lead's report, so both are one fact. */
export const mergeAnchor = (shas: readonly string[]): string => `merge-${digestOf([...shas].sort().join(",")).slice(0, 16)}`;
