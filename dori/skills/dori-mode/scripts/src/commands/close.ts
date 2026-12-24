import { closeLane } from "../done-flow.ts";
import { type CliCommand, die } from "./context.ts";

/**
 * `dori close <key> --cancelled --reason TEXT [--force]`: the owner-ordered cancel of a lane. Every other close
 * belongs to the supervisor, so a plain `dori close <key>` is refused, whether or not the lane is already closed.
 */
export const closeCommand: CliCommand = {
  options: {
    cancelled: { type: "boolean" },
    reason: { type: "string", multiple: true },
    force: { type: "boolean" },
  },
  run: async ({ config, deps, flags, key, needSupervisor, lane }) => {
    if (!flags.values.cancelled && flags.values.reason !== undefined) {
      die("--reason goes with --cancelled: dori close <key> --cancelled --reason TEXT");
    }
    if (!flags.values.cancelled) {
      console.log(`CLOSE_BY_SUPERVISOR ${key ?? die("close needs a lane key")}: the supervisor closes lanes: a done claim closes once its Done signals read back live (after the merge of a bound PR), and a lane whose work is finished closes on the supervisor's recovery pass; to give the lane up on the owner's word: dori close ${key} --cancelled --reason TEXT`);
      process.exit(2);
    }
    const reasons = (Array.isArray(flags.values.reason) ? flags.values.reason : []).filter((r): r is string => typeof r === "string" && r.trim() !== "");
    if (!reasons.length) die("usage: dori close <key> --cancelled --reason TEXT [--force]");
    const cancelled = { reason: reasons.map((r) => r.trim()).join("; ") };
    const note = `cancelled: ${cancelled.reason}`;
    const target = await lane(key ?? die("close needs a lane key"));
    await needSupervisor();
    // A cancelled autopilot lane's task gets its blocker note here (task-finish.ts taskBlocker), as in the supervisor.
    const { taskBlocker } = await import("../task-finish.ts");
    const { ToodoWriter } = await import("../toodo-client.ts");
    const blockTask = taskBlocker(new ToodoWriter(deps.tunables.toodoWriter));
    const r = await closeLane({ ...deps, blockTask }, target, note, { force: Boolean(flags.values.force), cancelled });
    for (const line of r.lines) console.log(line);
    // Owner decisions still open for this lane never block the close; the supervisor closes the ones still waiting on
    // the owner next round (closeStaleDecisions), and the lead closes any it holds an answer for.
    const { openOwnerDecisions } = await import("../owner-decisions.ts");
    const pending = openOwnerDecisions(config.stateDir).filter((d) => d.lane === target.key).map((d) => d.id);
    if (pending.length) console.log(`CLOSE_NOTE open decisions: ${pending.join(" ")} (the supervisor closes those still waiting on the owner next round)`);
    process.exit(r.closed ? 0 : 2);
  },
};
