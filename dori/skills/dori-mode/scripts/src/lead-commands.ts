import { readdirSync, statSync } from "node:fs";
import { join } from "node:path";

import { SESSION_TAIL_BYTES, sessionTail } from "./supervise-lead-lifecycle.ts";

/**
 * The lead's own host commands. The rule: the lead runs short, easily undone commands itself; code, investigations and
 * long work go to a lane (`dori host <op>`, `dori secret run <op>`); anything hard to undo needs the owner's go first;
 * `dori update` is routine. Lanes run in other directories, so only the lead's session directory is scanned.
 */

/** Commands judged by their name and arguments; a bare name with no argument is text, not a command. */
const PLAIN = /^(?:\S*\/)?(ssh|scp|rm|kill|pkill|killall|chmod|chown|systemctl|launchctl|nohup|setsid)(?=\s|$)/;
const HAS_ARGUMENT = /^\s+[^\s)\]`,;]/;
/** The words that follow a command, up to the quote or parenthesis that closes the string or call around it. */
const WORDS = /\s+("[^"\n]*"|'[^'\n]*'|[^\s"'`)]+)/gy;
const CLOSING = /^(?:["'](?:\s*[,})\]].*)?|\))?\s*$/;
const REDIRECT = /(?<=\s)\d*(?:>>?|<<?)\s*(?:"[^"\n]*"|'[^'\n]*'|[^\s"'`)]*)/g;
const unquoted = (word: string): string => word.replace(/^(["'])(.*)\1$/, "$2");

/** The `systemctl` and `launchctl` verbs that only read, or that a later start or restart undoes. */
const EASY: Readonly<Record<string, ReadonlySet<string>>> = {
  systemctl: new Set(["status", "show", "cat", "is-active", "is-enabled", "is-failed", "list-units", "list-unit-files", "list-timers", "list-sockets", "list-dependencies",
    "start", "restart", "try-restart", "reload", "reload-or-restart", "daemon-reload", "reset-failed"]),
  launchctl: new Set(["list", "print", "kickstart", "start"]),
};
/** Units that hold lanes or the whole login, so restarting one (or a glob that may name one) is not easily undone. */
const HOLDING_UNIT = /[*?[]|^(?:hc-serve-|hc-hold-|user@|user-|session-)/;
const isEasyVerb = (command: string, words: readonly string[]): boolean => {
  const [verb, ...units] = words.map(unquoted).filter((word) => !word.startsWith("-"));
  if (verb === undefined || EASY[command]?.has(verb) !== true) return false;
  return !(command === "systemctl" && verb.includes("start") && units.some((unit) => HOLDING_UNIT.test(unit)));
};

/** A literal path strictly under a temporary directory: nothing a shell expands, no way back out. */
const TEMPORARY = /^\/(?:var\/)?tmp\/+(?!\.?\/*$)(?!.*\.\.)[^*?[$`]+$/;
const isEasyRemove = (words: readonly string[]): boolean => {
  const targets = words.filter((word) => !word.startsWith("-"));
  return !words.some((word) => /^(?:--recursive$|-[A-Za-z]*[rR])/.test(word)) && targets.length > 0 && targets.every((word) => TEMPORARY.test(unquoted(word)));
};

/** An ssh option whose value is the next word. */
const SSH_VALUE_OPTION = /^-[^-piolJFLRDWESbcmweIOQB]*[piolJFLRDWESbcmweIOQB]$/;
/** What follows the host in `ssh [options] host <remote command>`; undefined for a session or tunnel with no command. */
const remoteCommand = (rest: string): string | undefined => {
  let end = 0;
  let isValue = false;
  for (const match of rest.matchAll(WORDS)) {
    end += match[0].length;
    const word = match[1]!;
    if (isValue) isValue = false;
    else if (word.startsWith("-")) isValue = SSH_VALUE_OPTION.test(word);
    else {
      const remote = rest.slice(end);
      return /^\s+\S/.test(remote) ? remote.trimStart().replace(/^(?:--\s+)?["']?/, "") : undefined;
    }
  }
  return undefined;
};

/** npm subcommands that change packages; a global query such as `npm ls -g` is not host work. */
const NPM = /^(?:\S*\/)?npm\s+(?:-\S+\s+)*(?:install|i|add|uninstall|remove|rm|un|update|up|upgrade|link|ln)(?=$|[\s"'`])/;
const NPM_GLOBAL = /(?:^|\s)(?:-g|--global)(?=$|[\s"'`])/;
const GIT_MERGE = /^(?:\S*\/)?git\s+(?:-C\s+\S+\s+)?merge(?=$|[\s"'`])/;
const GH_PR_MERGE = /^(?:\S*\/)?gh\s+pr\s+merge(?=$|[\s"'`])/;
/** `sudo [flags]`, `env`, and `VAR=value` assignments before the command itself. */
const PREFIX = /^(?:sudo\s+(?:-\S+\s+)*|env\s+|[A-Za-z_]\w*=\S*\s+)*/;
/** A shell or Python comment (`#` at a line start or after a space, then a space or the line end) and a JS line comment. */
const COMMENT = /(^|\s)(?:#(?=\s|$)|\/\/)[^\n]*/gm;
/** A dori command with its arguments (quoted strings kept whole), up to the next unquoted separator. */
const DORI = /(?<![\w./-])dori(?:[ \t]+(?:"(?:\\.|[^"\\\n])*"|'[^'\n]*'|\$\{[^}\n]*\}|[^\s;&|`)'"]+))*/g;
/** An argv array literal whose first element is a string: its strings become one command line. */
const ARGV = /\[\s*(["'])([^"'\n]+)\1([^\]\n]*)\]/g;
/** A string passed as `command:` (tool.bash({ command: "..." })). */
const COMMAND_KEY = /\bcommand\s*:\s*["'`]/g;
/** Command positions: line starts, ; & | ( $( and backticks (a Bun.$ template starts at its backtick; an escaped backtick is Markdown text in a template literal). */
const SEPARATOR = /(\n|;|&|\||\$\(|\(|(?<!\\)`)/;
/** Calls whose arguments reach no shell: every tool but the shell ones, `mcp`, and file reads and writes. */
const DATA_CALL = /\b(?:tool\.(?!(?:bash|bash_input|powershell|monitor)\()\w+|mcp|write|read)\(/g;
/** Code inside such a call that does run a command, which keeps its arguments under the scan. */
const RUNNER = /\$`|\btool\.(?:bash|bash_input|monitor|powershell)\b|\b(?:spawn(?:Sync)?|subprocess|exec(?:Sync|File|FileSync)?)\b|\bcommand["']?\s*:/;
/** Quoted strings whole, parentheses, and the lone quote of an unterminated string. */
const NESTING = /"(?:\\[^]|[^"\\])*"|'(?:\\[^]|[^'\\])*'|`(?:\\[^]|[^`\\])*`|[()"'`]/g;

const closingParen = (text: string, from: number): number | undefined => {
  let depth = 1;
  for (const { 0: token, index } of text.slice(from).matchAll(NESTING)) {
    if (token === '"' || token === "'" || token === "`") return undefined;
    if (token === "(") depth += 1;
    else if (token === ")" && --depth === 0) return from + index;
  }
  return undefined;
};

const withoutDataArguments = (text: string): string => {
  let kept = "";
  let done = 0;
  for (const match of text.matchAll(DATA_CALL)) {
    const open = match.index + match[0].length;
    if (open < done) continue;
    const close = closingParen(text, open);
    if (close === undefined || RUNNER.test(text.slice(open, close))) continue;
    kept += text.slice(done, open);
    done = close;
  }
  return kept + text.slice(done);
};

/** The forbidden command `raw` runs, if any; `separator` and `next` are what the split cut off after it. */
const forbiddenIn = (raw: string, separator: string, next: string): string | undefined => {
  const trimmed = raw.trimStart().replace(REDIRECT, "");
  const prefix = PREFIX.exec(trimmed)![0];
  const segment = trimmed.slice(prefix.length);
  if (NPM.test(segment) && NPM_GLOBAL.test(segment)) return "npm -g";
  if (GIT_MERGE.test(segment)) return "git merge";
  if (GH_PR_MERGE.test(segment)) return "gh pr merge";
  const match = PLAIN.exec(segment);
  if (!match) return undefined;
  const command = match[1]!;
  const rest = segment.slice(match[0].length);
  // A substitution is an argument the split cut off; a backtick before a word opens one, any other closes a template.
  const substituted = separator === "$(" || (separator === "`" && /^\w/.test(next));
  if (!HAS_ARGUMENT.test(rest) && !(substituted && /^\s+$/.test(rest))) return undefined;
  const matches = [...rest.matchAll(WORDS)];
  const words = matches.map((word) => word[1]!);
  switch (command) {
    case "systemctl":
    case "launchctl":
      return isEasyVerb(command, words) ? undefined : command;
    case "chmod":
      return /(?:^|\s)sudo\s/.test(prefix) || words.some((word) => /^(?:--recursive$|-[A-Za-z]*R)/.test(word)) ? command : undefined;
    case "rm": {
      const tail = rest.slice(matches.map((word) => word[0]).join("").length);
      return !substituted && CLOSING.test(tail) && isEasyRemove(words) ? undefined : command;
    }
    case "ssh": {
      const remote = remoteCommand(rest);
      return remote === undefined ? command : forbiddenIn(remote, separator, next);
    }
    default:
      return command;
  }
};

/** The distinct forbidden commands at a command position in shell or eval source. */
export const leadHostCommands = (text: string): string[] => {
  const cleaned = withoutDataArguments(text)
    .replace(COMMENT, "$1")
    .replace(DORI, "dori")
    .replace(ARGV, (_m, _q, first: string, rest: string) =>
      `\n${[first, ...[...rest.matchAll(/(["'])([^"'\n]*)\1/g)].map((m) => m[2])].join(" ")}\n`)
    .replace(COMMAND_KEY, "\n");
  const parts = cleaned.split(SEPARATOR);
  const found = new Set<string>();
  for (let i = 0; i < parts.length; i += 2) {
    const command = forbiddenIn(parts[i]!, parts[i + 1] ?? "", parts[i + 2] ?? "");
    if (command) found.add(command);
  }
  return [...found];
};

/** One lead tool call that ran forbidden host commands. */
type LeadCommandHit = { readonly id: string; readonly at: string; readonly tool: "bash" | "eval"; readonly commands: readonly string[] };

const sourceOf = (call: Record<string, unknown>): { tool: "bash" | "eval"; text: string } | undefined => {
  const args = call["arguments"];
  if (typeof args !== "object" || args === null) return undefined;
  const value = call["name"] === "bash" ? (args as Record<string, unknown>)["command"] : call["name"] === "eval" ? (args as Record<string, unknown>)["code"] : undefined;
  return typeof value === "string" ? { tool: call["name"] as "bash" | "eval", text: value } : undefined;
};

const hitsIn = (file: string, since: number): LeadCommandHit[] => {
  const text = sessionTail(file);
  if (text === undefined) return [];
  const lines = text.split("\n");
  // A tail cut mid-file starts inside a line; that fragment is not a parse failure.
  if (statSync(file).size > SESSION_TAIL_BYTES) lines.shift();
  const hits: LeadCommandHit[] = [];
  for (const line of lines) {
    if (!line.includes('"toolCall"')) continue;
    let entry: { type?: unknown; timestamp?: unknown; message?: { role?: unknown; content?: unknown } };
    try { entry = JSON.parse(line); }
    catch (e) {
      if (!(e instanceof SyntaxError)) throw e;
      console.error(`LEAD_SESSION_LINE_UNREADABLE ${file}: ${e.message}`);
      continue;
    }
    if (entry.type !== "message" || entry.message?.role !== "assistant" || !Array.isArray(entry.message.content)) continue;
    const at = typeof entry.timestamp === "string" ? Date.parse(entry.timestamp) : Number.NaN;
    if (!(at >= since)) continue;
    for (const call of entry.message.content as unknown[]) {
      if (typeof call !== "object" || call === null || (call as Record<string, unknown>)["type"] !== "toolCall") continue;
      const id = (call as Record<string, unknown>)["id"];
      const source = sourceOf(call as Record<string, unknown>);
      if (typeof id !== "string" || !source) continue;
      const commands = leadHostCommands(source.text);
      if (commands.length) hits.push({ id, at: new Date(at).toISOString(), tool: source.tool, commands });
    }
  }
  return hits;
};

/**
 * The lead's bash and eval calls made at or after `since` that ran forbidden host commands, from the tail of every
 * session file in `dir` written to since then. A missing directory has none; unreadable files and lines are logged.
 */
export const scanLeadCommands = (dir: string, since: number): LeadCommandHit[] => {
  let names: string[];
  try { names = readdirSync(dir); }
  catch (e) {
    if (!(e instanceof Error)) throw e;
    if (!("code" in e && e.code === "ENOENT")) console.error(`LEAD_SESSION_DIR_UNREADABLE ${dir}: ${e.message}`);
    return [];
  }
  return names.filter((name) => name.endsWith(".jsonl")).flatMap((name) => {
    const file = join(dir, name);
    try {
      const stat = statSync(file);
      return stat.isFile() && stat.mtimeMs >= since ? hitsIn(file, since) : [];
    } catch (e) {
      if (!(e instanceof Error)) throw e;
      console.error(`LEAD_SESSION_UNREADABLE ${file}: ${e.message}`);
      return [];
    }
  });
};

/** The urgent line that warns the lead about one of its calls. */
export const leadCommandLine = (hit: LeadCommandHit): string =>
  `LEAD_HOST_COMMAND ${hit.commands.join(",")} by the lead (${hit.tool} call ${hit.id} at ${hit.at}): not a short, easily undone command: hand it to a lane (dori launch), which runs registered host ops with dori host <op> or dori secret run <op>; get the owner's go first for anything hard to undo; the supervisor merges lane PRs, so merge one by hand only when its event line says to`;
