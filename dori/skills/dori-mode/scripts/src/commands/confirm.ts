import { realClock } from "../run.ts";
import { type CliCommand, die } from "./context.ts";

/** `dori confirm <token>`: the lead read the whole skill (skill-<hex>) or handled a printed inbox take (take-<hex>). */
export const confirmCommand: CliCommand = {
  options: {},
  run: async ({ config, flags }) => {
    const { confirm, ConfirmError } = await import("../read-receipts.ts");
    const [token, ...extra] = flags.positionals;
    if (!token || extra.length) die("usage: dori confirm <token>: the skill-<hex> token on the last line of the dori-mode SKILL.md, or the take-<hex> token on the last line of dori inbox take");
    try {
      console.log(confirm(config.stateDir, token ?? "", { session: process.env.PI_SESSION_ID, now: realClock.now() }));
    } catch (e) {
      if (e instanceof ConfirmError) die(e.message);
      throw e;
    }
  },
};
