import { Database } from "bun:sqlite";
import { randomUUID } from "node:crypto";
import { copyFileSync, lstatSync, mkdirSync, readFileSync, readdirSync, readlinkSync, renameSync, rmSync, rmdirSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { resolveToodoHome } from "../../../../../../server/src/home/root.ts";
import { replaceFileDurable } from "../durable-write.ts";
import { OUTBOX_FILE } from "./outbox.ts";
import { STATE_FILE } from "./state.ts";

class MigrationDatabaseError extends Error {}

export const migrationFs = {
  stat: (path: string) => lstatSync(path, { throwIfNoEntry: false }),
  read: (path: string) => readFileSync(path, "utf8"),
  entries: (path: string) => readdirSync(path),
  readlink: readlinkSync,
  mkdir: mkdirSync,
  rmdir: (path: string) => rmdirSync(path),
  rename: (from: string, to: string) => renameSync(from, to),
  symlink: (target: string, path: string) => symlinkSync(target, path),
  unlink: unlinkSync,
  copy: (from: string, to: string) => {
    const temporary = `${to}.${randomUUID()}.tmp`;
    try {
      copyFileSync(from, temporary);
      renameSync(temporary, to);
    } catch (error) {
      rmSync(temporary, { force: true });
      throw error;
    }
  },
  write: replaceFileDurable,
  create: (path: string, contents: string) => writeFileSync(path, contents, { mode: 0o600, flag: "wx" }),
  resolveHome: resolveToodoHome,
  outboxCursor: (runnerDir: string): number => {
    using state = new Database(join(runnerDir, STATE_FILE), { readonly: true });
    state.query("SELECT key, value FROM meta").all();
    using outbox = new Database(join(runnerDir, OUTBOX_FILE), { readonly: true });
    const row = outbox.query<{ readonly v: number }, []>("SELECT v FROM meta WHERE k = 'next_seq'").get();
    if (!row || !Number.isSafeInteger(row.v) || row.v < 1) throw new MigrationDatabaseError("runner outbox cursor is unreadable");
    return row.v;
  },
};

export type MigrationFs = typeof migrationFs;
