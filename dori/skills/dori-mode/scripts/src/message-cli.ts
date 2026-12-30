import { TOODO_DEFAULT_ROOM_REF } from "./config.ts";
import type { FlowDeps } from "./done-flow.ts";
import { isToodoRef, ToodoChatError } from "./messenger/toodo-chat.ts";

type MessageCliDeps = {
  readonly flow: FlowDeps;
  readonly die: (message: string, code?: number) => never;
  /** Readers of the CLI's shared flags (parsed from the arguments after the command), and its first positional. */
  readonly opt: (name: string) => string | undefined;
  readonly need: (name: string) => string;
  readonly key: string | undefined;
};

/**
 * The owner message commands, `args` starting with the command: `dori send|ack|handled|typing` on the Toodo chat
 * (toodo-chat-cli.ts). `--to alerts` is the Toodo chat's default room.
 */
export const messageMain = async (args: string[], { flow: deps, die, opt, need, key }: MessageCliDeps): Promise<number> => {
  const [command = ""] = args;
  const { toodoChatMain } = await import("./toodo-chat-cli.ts");
  const to = opt("to") === "alerts" ? TOODO_DEFAULT_ROOM_REF : opt("to");
  if (command === "send" && key !== undefined && key !== "toodo") die(`unknown platform ${key}`);
  if (command === "send" && to !== undefined && !isToodoRef(to)) die(`SEND_NOT_POSTED --to ${to}: not a Toodo chat ref (alerts, toodo, toodo:channel/<id> or toodo:thread/<id>)`);
  try {
    return await toodoChatMain(args, { flow: deps, die, opt: (name) => (name === "to" ? to : opt(name)), need });
  } catch (e) {
    // A flag the command's own parser does not take, or a target that is no Toodo chat ref, is a usage error, not a
    // crash.
    if (e instanceof TypeError && "code" in e && String(e.code).startsWith("ERR_PARSE_ARGS_")) return die(e.message);
    if (e instanceof ToodoChatError) return die(e.message);
    throw e;
  }
};
