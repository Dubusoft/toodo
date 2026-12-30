import { type CliCommand, die } from "./context.ts";

/**
 * `dori send|ack|handled|typing`: they go to the Toodo chat (toodo-chat-cli.ts), which parses the flags not shared here
 * itself.
 */
export const messageCommand: CliCommand = {
  options: {
    text: { type: "string" },
    to: { type: "string" },
    handles: { type: "string" },
  },
  ownFlags: true,
  run: async ({ deps, key, opt, need }) => {
    const { messageMain } = await import("../message-cli.ts");
    const code = await messageMain(process.argv.slice(2), { flow: deps, die, opt, need, key });
    if (code !== 0) process.exit(code);
  },
};
