import { statusOf } from "../registry.ts";
import { answerLane } from "../lane-answer.ts";
import { sendToLane } from "../lane-send.ts";
import { retrySessionRecord } from "../session-record.ts";
import { type CliCommand, die } from "./context.ts";

const ANSWER_USAGE = "usage: dori lane answer <key> --option N | --text TEXT | --text - (reads stdin) [--question KEY]";
const USAGE = `usage: dori lane status <key> | dori lane send <key> --text TEXT | dori lane answer <key> --option N | --text TEXT | dori lane record <key> (inside a lane: dori lane status)`;

/**
 * `dori lane status <key> | dori lane send <key> --text TEXT | dori lane answer <key> (--option N | --text TEXT)
 * [--question KEY]` (`--text -` reads the text from stdin). `answer` picks the prompt's option N (from 1) or types TEXT
 * as its own answer; `--question` names the prompt by its key, so another prompt is never answered. `dori lane record
 * <key>` has the supervisor record a closed lane its owner opened, once its record was given up or never asked for.
 */
export const laneCommand: CliCommand = {
  options: {
    text: { type: "string" },
    option: { type: "string" },
    question: { type: "string" },
  },
  run: async ({ deps, flags, need, needSupervisor, lane }) => {
    const [action, laneKey, ...extra] = flags.positionals;
    if (action === "answer") {
      const { option, text, question } = flags.values as { option?: string; text?: string; question?: string };
      if (!laneKey || extra.length || Object.keys(flags.values).some((name) => !["option", "text", "question"].includes(name))
        || (option === undefined) === (text === undefined)) die(ANSWER_USAGE);
      const picked = option === undefined ? undefined : Number(option);
      if (picked !== undefined && (!Number.isInteger(picked) || picked < 1)) die(`--option takes the option's number, from 1; ${ANSWER_USAGE}`);
      const typed = text === "-" ? await Bun.stdin.text() : text;
      if (typed !== undefined && !typed.trim()) die("--text is empty; give the answer's text, or pipe it in with --text -");
      const target = await lane(laneKey ?? "");
      await needSupervisor();
      const asked = question !== undefined ? { question } : {};
      const answered = await answerLane(deps, target, picked !== undefined ? { ...asked, option: picked - 1 } : { ...asked, text: typed ?? "" });
      console.log(answered.line);
      if (!answered.ok) process.exit(1);
      return;
    }
    if (action === "send") {
      if (!laneKey || extra.length || Object.keys(flags.values).some((name) => name !== "text")) die("usage: dori lane send <key> --text TEXT | --text - (reads stdin)");
      const given = need("text");
      // `-` reads the text from stdin, so a text with backticks, quotes, $ or line breaks never passes through a shell.
      const text = given === "-" ? await Bun.stdin.text() : given;
      if (!text.trim()) die("--text - read nothing from stdin; pipe the message in: dori lane send <key> --text - <<'EOF' (the text, then EOF on its own line)");
      const target = await lane(laneKey ?? "");
      await needSupervisor();
      const sent = await sendToLane(deps, target, text);
      console.log(sent.line);
      if (!sent.ok) process.exit(1);
      return;
    }
    if (action === "record") {
      if (!laneKey || extra.length || Object.keys(flags.values).length) die("usage: dori lane record <key>");
      const target = (await deps.registry.read(laneKey ?? "")) ?? die(`no registered lane "${laneKey}"`);
      const queued = retrySessionRecord(deps, target);
      console.log(queued.line);
      if (!queued.ok) process.exit(1);
      return;
    }
    if (action !== "status" || !laneKey || extra.length || Object.keys(flags.values).length) die(USAGE);
    const found = (await deps.registry.read(laneKey ?? "")) ?? die(`no registered lane "${laneKey}"`);
    console.log(JSON.stringify({ key: found.key, status: statusOf(found), objection: found.objection ?? null, claim: found.claim ?? null }, null, 2));
  },
};
