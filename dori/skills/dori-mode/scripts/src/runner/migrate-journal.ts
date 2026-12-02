import { join } from "node:path";
import { MigrationRefused, migrationObject, type MigrationPaths } from "./migrate-config.ts";
import type { MigrationFs } from "./migrate-fs.ts";

const STEPS = ["root", "root-link", "repos", "repos-link", "worktree", "new-worktree", "marker", "rewrite"] as const;
export type MigrationStep = typeof STEPS[number];
type StepStatus = "before" | "after" | "undone";
export type Journal = {
  readonly version: 1;
  readonly backup: string;
  readonly outboxCursor: number;
  readonly emptyWorktreesMode: number | null;
  readonly changedKeys: readonly string[];
  readonly status: "migrating" | "complete" | "rolling-back" | "rolled-back";
  readonly steps: Readonly<Partial<Record<MigrationStep, StepStatus>>>;
};

const FILE = "migrate-journal.json";
const isStep = (name: string): name is MigrationStep => STEPS.some((step) => step === name);
const isStepStatus = (s: unknown): s is StepStatus => s === "before" || s === "after" || s === "undone";

export const openJournal = (fs: MigrationFs, paths: MigrationPaths) => {
  const locations = () => [paths.unified, paths.legacy].flatMap((root) => {
    // Looking through the compatibility symlink would count the same journal twice.
    if (!fs.stat(root)?.isDirectory()) return [];
    const file = join(root, FILE);
    const stat = fs.stat(file);
    if (!stat) return [];
    if (!stat.isFile()) throw new MigrationRefused(`${file} is not a regular journal`);
    return [{ root, file }];
  });
  return {
    read: () => {
      const [location, other] = locations();
      if (other) throw new MigrationRefused("two journals");
      if (!location) return undefined;
      const { version, backup, outboxCursor, emptyWorktreesMode, changedKeys, status, steps } =
        migrationObject(fs.read(location.file), FILE);
      if (version !== 1 || typeof backup !== "string" || !/^pre-runner-migrate-[0-9TZ.-]+$/.test(backup)
        || typeof outboxCursor !== "number" || !Number.isSafeInteger(outboxCursor) || outboxCursor < 1
        || !(emptyWorktreesMode === null || (typeof emptyWorktreesMode === "number"
          && Number.isInteger(emptyWorktreesMode) && emptyWorktreesMode >= 0 && emptyWorktreesMode <= 0o777))
        || !Array.isArray(changedKeys) || !changedKeys.every((key: unknown): key is string => typeof key === "string")
        || (status !== "migrating" && status !== "complete" && status !== "rolling-back" && status !== "rolled-back")
        || !steps || typeof steps !== "object" || Array.isArray(steps)) throw new MigrationRefused("invalid migration journal");
      const parsed: Partial<Record<MigrationStep, StepStatus>> = {};
      for (const [key, value] of Object.entries(steps)) {
        if (!isStep(key) || !isStepStatus(value)) throw new MigrationRefused("invalid migration journal step");
        parsed[key] = value;
      }
      const journal: Journal = { version, backup, outboxCursor, emptyWorktreesMode, changedKeys, status, steps: parsed };
      return { ...location, journal };
    },
    write: (journal: Journal) => {
      const [location, other] = locations();
      if (other) throw new MigrationRefused("two journals");
      fs.write(location?.file ?? join(paths.legacy, FILE), `${JSON.stringify(journal, null, 2)}\n`, 0o600);
    },
  };
};
