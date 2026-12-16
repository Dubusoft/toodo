import { COMMANDS } from "./commands/index.ts";
import { REPORTED_OPTIONS } from "./message-cli.ts";
import { LANE_REPORT_OPTIONS } from "./runner/lane-cli.ts";

/**
 * Which `--flags` each dori command takes, for checking text that tells someone to run one (the lead's memory, the
 * supervisor's hint strings): a flag that was removed or renamed keeps working as an instruction long after the CLI
 * refuses it. Read-only; nothing here runs a command.
 */

export type StaleFlags = { readonly line: number; readonly command: string; readonly flags: readonly string[] };

const withHelp = (names: Iterable<string>): ReadonlySet<string> => new Set([...names, "help"]);

/**
 * Per command, the flags it takes (plus `help`): every lead command whose options cli.ts checks, `launch` (it parses its
 * own flags, but from its declared options), `reported` (REPORTED_OPTIONS) and `report` / `claim-done` with the lane
 * mode's flags too (LANE_REPORT_OPTIONS), since a lane runs them under the same name. Commands that check their own
 * flags elsewhere (decision, autopilot, merge, inbox, event, heavy, send, ack, handled, typing) and the ones routed
 * before config loads (setup, doctor, status, runner, toodo, host) are absent, so a mention of them is not checked.
 */
export const doriCommandFlags = (): ReadonlyMap<string, ReadonlySet<string>> => {
  const lane = Object.keys(LANE_REPORT_OPTIONS);
  const map = new Map<string, ReadonlySet<string>>();
  for (const [name, command] of Object.entries(COMMANDS)) {
    if (!command.ownFlags || name === "launch") map.set(name, withHelp(Object.keys(command.options)));
  }
  map.set("reported", withHelp(REPORTED_OPTIONS));
  map.set("report", withHelp([...(map.get("report") ?? []), ...lane]));
  map.set("claim-done", withHelp([...(map.get("claim-done") ?? []), ...lane]));
  return map;
};

/** Where a mention's arguments end outside a code span: a sentence, a command list or pipe, or the next dori command. */
const ENDS = [". ", "; ", " | ", " && ", " -- ", "dori "];

/** The `)` closing a parenthesis left open before `from`, or -1 when none is open. */
const closingParen = (line: string, from: number): number => {
  let open = 0;
  for (const c of line.slice(0, from)) open += c === "(" ? 1 : c === ")" && open > 0 ? -1 : 0;
  if (!open) return -1;
  for (let at = from, depth = 0; at < line.length; at += 1) {
    if (line[at] === "(") depth += 1;
    else if (line[at] === ")" && depth-- === 0) return at;
  }
  return -1;
};

/**
 * Each `dori <command>` mention whose command is in `known` and whose arguments name flags it does not take. A mention
 * that starts inside an inline code span runs to the closing backtick, so prose after it (`dori reported` no longer has
 * --final) is not its arguments; otherwise it runs to the first of ENDS or the end of the line. Either way it also ends
 * at the `)` closing a parenthesis it starts in ("(or dori reported <key>), or ... --handles").
 */
export const staleDoriFlags = (text: string, known: ReadonlyMap<string, ReadonlySet<string>>): StaleFlags[] =>
  text.split("\n").flatMap((line, i) => [...line.matchAll(/(?<![\w$./-])dori\s+([a-z][\w-]*)/g)].flatMap((m): StaleFlags[] => {
    const command = m[1] ?? "";
    const flags = known.get(command);
    if (!flags) return [];
    const from = m.index + m[0].length;
    const inCode = (line.slice(0, m.index).split("`").length - 1) % 2 === 1;
    const ends = [...(inCode ? [line.indexOf("`", from)] : ENDS.map((end) => line.indexOf(end, from))), closingParen(line, m.index)];
    const to = Math.min(...ends.filter((at) => at >= 0), line.length);
    const unknown = [...new Set([...line.slice(from, to).matchAll(/(?<![\w-])--([a-z][\w-]*)/g)].map((f) => f[1] ?? ""))].filter((f) => !flags.has(f));
    return unknown.length ? [{ line: i + 1, command, flags: unknown }] : [];
  }));
