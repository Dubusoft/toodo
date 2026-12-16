import { realClock } from "../run.ts";
import { type CliCommand, die } from "./context.ts";

const USAGE = "usage: dori summary [--workspace ID] [--days N] [--json]";

/**
 * `dori summary [--workspace ID] [--days N] [--json]`: each project's in-progress, in-review, recently done and blocked
 * tasks and its owner to-dos, one block per workspace separated by a blank line (project-summary.ts), or the collected
 * summary as JSON.
 */
export const summaryCommand: CliCommand = {
  options: {
    workspace: { type: "string" },
    days: { type: "string" },
    json: { type: "boolean" },
  },
  run: async ({ config, deps, flags, opt }) => {
    const { collectProjectSummary, renderProjectSummary, SUMMARY_DAYS } = await import("../project-summary.ts");
    const { ToodoClient, ToodoUnreadable } = await import("../toodo-client.ts");
    const count = (name: string, min: number): number | undefined => {
      const value = opt(name);
      if (value === undefined) return undefined;
      if (!/^\d+$/.test(value) || Number(value) < min) return die(`${USAGE}: --${name} takes a whole number of at least ${min}, got ${JSON.stringify(value)}`, 2);
      return Number(value);
    };
    const workspace = count("workspace", 0);
    const days = count("days", 1) ?? SUMMARY_DAYS;
    try {
      const list = await collectProjectSummary(new ToodoClient(deps.tunables.toodoEvents), config.stateDir, realClock.now(), {
        days, ...(workspace !== undefined ? { workspace } : {}),
      });
      if (flags.values.json) console.log(JSON.stringify(list, null, 2));
      else console.log(renderProjectSummary(list, config.ownerLanguage, days).join("\n\n"));
    } catch (e) {
      if (e instanceof ToodoUnreadable) die(`SUMMARY_UNREADABLE ${e.message}`);
      throw e;
    }
  },
};
