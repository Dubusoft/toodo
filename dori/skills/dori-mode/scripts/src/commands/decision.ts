import { type CliCommand, die } from "./context.ts";

/** `dori decision close|interview --answer|list` (open is refused): decision-cli.ts reads its own flags. */
export const decisionCommand: CliCommand = {
  options: {},
  ownFlags: true,
  run: async ({ deps, rest }) => {
    const { decisionMain } = await import("../decision-cli.ts");
    const code = await decisionMain(rest, { flow: deps, die });
    if (code !== 0) process.exit(code);
  },
};
