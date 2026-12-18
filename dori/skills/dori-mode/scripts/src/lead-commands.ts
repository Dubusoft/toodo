import { readdirSync, statSync } from "node:fs";
import { join } from "node:path";

import { SESSION_TAIL_BYTES, sessionTail } from "./supervise-lead-lifecycle.ts";

/**
 * The lead's own host commands (design: the lead runs host work through a lane, `dori host <op>` or
 * `dori secret run <op>`, never directly; `dori update` is the one exception). Lanes run in other directories, so only
 * the lead's session directory is scanned and a lane running the same command is never warned.
 */

/** Commands forbidden by their name alone. */
const PLAIN = /^(?:\S*\/)?(ssh|scp|rm|kill|pkill|killall|chmod|chown|systemctl|launchctl)(?=$|[\s"'`),;\]])/;
/** Read-only service queries: the first non-option argument of `systemctl` or `launchctl`. */
const READ_ONLY: Readonly<Record<string, ReadonlySet<string>>> = {
  systemctl: new Set(["status", "show", "cat", "is-active", "is-enabled", "is-failed", "list-units", "list-unit-files", "list-timers", "list-sockets", "list-dependencies"]),
  launchctl: new Set(["list", "print"]),
};
const isReadOnlyQuery = (command: string, segment: string): boolean => {
  const verb = segment.split(/\s+/).slice(1).find((word) => !word.startsWith("-"));
  return verb !== undefined && READ_ONLY[command]?.has(verb) === true;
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
const SEPARATOR = /\n|;|&|\||\$\(|\(|(?<!\\)`/;

/** The distinct forbidden commands at a command position in shell or eval source. */
export const leadHostCommands = (text: string): string[] => {
  const cleaned = text
    .replace(COMMENT, "$1")
    .replace(DORI, "dori")
    .replace(ARGV, (_m, _q, first: string, rest: string) =>
      `\n${[first, ...[...rest.matchAll(/(["'])([^"'\n]*)\1/g)].map((m) => m[2])].join(" ")}\n`)
    .replace(COMMAND_KEY, "\n");
  const found = new Set<string>();
  for (const raw of cleaned.split(SEPARATOR)) {
    const segment = raw.trimStart().replace(PREFIX, "");
    const plain = PLAIN.exec(segment)?.[1];
    if (plain) { if (!isReadOnlyQuery(plain, segment)) found.add(plain); }
    else if (NPM.test(segment) && NPM_GLOBAL.test(segment)) found.add("npm -g");
    else if (GIT_MERGE.test(segment)) found.add("git merge");
    else if (GH_PR_MERGE.test(segment)) found.add("gh pr merge");
  }
  return [...found];
};

/** One lead tool call that ran forbidden host commands. */
export type LeadCommandHit = { readonly id: string; readonly at: string; readonly tool: "bash" | "eval"; readonly commands: readonly string[] };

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
  `LEAD_HOST_COMMAND ${hit.commands.join(",")} by the lead (${hit.tool} call ${hit.id} at ${hit.at}): run host work through a lane (dori launch), dori host <op> or dori secret run <op> instead of directly; dori update is the exception`;
