import { pauseLane, resumeBlocked, resumeLane } from "../pause.ts";
import { type CliCommand, die } from "./context.ts";

/** `dori pause|resume <key> [--note TEXT]`: pause a lane on the owner's word, or undo it; `resume --blocker TEXT` resumes every lane whose newest report is that blocker. */
export const pauseCommand: CliCommand = {
  options: {
    note: { type: "string" },
    blocker: { type: "string" },
  },
  run: async ({ deps, key, command, opt, needSupervisor, lane }) => {
    const blocker = opt("blocker");
    if (blocker !== undefined) {
      if (command !== "resume") return die("--blocker belongs to resume: dori resume --blocker TEXT [--note TEXT]; pause takes a lane key: dori pause <key>", 2);
      if (key !== undefined) return die("resume takes a lane key or --blocker, not both: dori resume <key> or dori resume --blocker TEXT", 2);
      await needSupervisor();
      const r = await resumeBlocked(deps, blocker, opt("note") ?? "resumed by the lead: the shared blocker cleared");
      for (const line of r.lines) console.log(line);
      process.exit(r.code);
    }
    const act = command === "pause" ? pauseLane : resumeLane;
    const target = await lane(key ?? die(`${command} needs a lane key`));
    await needSupervisor();
    const r = await act(deps, target, opt("note") ?? `${command}d by the lead`);
    for (const line of r.lines) console.log(line);
    process.exit(r.code);
  },
};
