// omo's per-category models in a machine's ~/.omo/omo.jsonc, as Settings > Dori's work computers show and change them
// (src/lib/machines.ts OmoModelsView). The file is JSONC the owner edits by hand, so a change rewrites only the span of
// `categories.<category>.models` (a small tokenizer finds it) and keeps every other byte, comments and formatting
// included; runner/omo-profile.ts rewrites the whole file and is no model for this. The file is read and written on the
// host itself, by a runner on its own host (runner/omo-config.ts, `q.omo.config` and `omo.config.set`), or over ssh on
// a runner the host reaches that way (POSIX sh, or PowerShell on Windows), with the previous text kept beside it as
// omo.jsonc.bak.dori-settings.

import { copyFileSync, existsSync, readFileSync, realpathSync, statSync } from "node:fs";
import { dirname } from "node:path";

import { DORI_THINKING_LEVELS } from "../../../../../src/lib/dori-config.ts";
import type { DoriModelList } from "../../../../../src/lib/dori-config.ts";
import { OMO_BUILT_IN_CATEGORIES, OMO_CATEGORY_PATTERN, type OmoCategoryModel, type OmoModelsView } from "../../../../../src/lib/machines.ts";
import type { CommandRunner } from "./omo-models.ts";
import { writeFileAtomic } from "./durable-write.ts";
import { shellQuote } from "./line-text.ts";
import { encodedPowerShell, type GuardMachine, sshArgv } from "./remote-guard.ts";
import { omoUserConfig } from "./runner/omo-profile.ts";
import type { Ran, Runner } from "./run.ts";

/** The name of the copy of the previous text a change keeps beside omo.jsonc. */
export const OMO_CONFIG_BACKUP = "omo.jsonc.bak.dori-settings";
/** A model id: `provider/model`, no whitespace. */
export const OMO_MODEL_PATTERN = /^[^\s/]+\/\S+$/;

const isObject = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);


type Token = { readonly kind: "{" | "}" | "[" | "]" | ":" | "," | "string" | "literal"; readonly start: number; readonly end: number };

/** The tokens of `text`, comments and whitespace skipped; throws at the first character JSONC does not allow. */
const tokenize = (text: string): Token[] => {
  const tokens: Token[] = [];
  let i = 0;
  while (i < text.length) {
    const c = text[i]!;
    if (c === " " || c === "\t" || c === "\n" || c === "\r" || c === "\uFEFF") { i++; continue; }
    if (c === "/" && text[i + 1] === "/") {
      while (i < text.length && text[i] !== "\n") i++;
      continue;
    }
    if (c === "/" && text[i + 1] === "*") {
      const close = text.indexOf("*/", i + 2);
      if (close < 0) throw new Error(`an unterminated comment at offset ${i}`);
      i = close + 2;
      continue;
    }
    if ("{}[]:,".includes(c)) {
      tokens.push({ kind: c as Token["kind"], start: i, end: i + 1 });
      i++;
      continue;
    }
    if (c === '"') {
      const start = i++;
      while (i < text.length && text[i] !== '"') {
        if (text[i] === "\n") throw new Error(`a line break inside a string at offset ${i}`);
        i += text[i] === "\\" ? 2 : 1;
      }
      if (i >= text.length) throw new Error(`an unterminated string at offset ${start}`);
      tokens.push({ kind: "string", start, end: ++i });
      continue;
    }
    const literal = /^(?:-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?|true|false|null)/.exec(text.slice(i, i + 64));
    if (literal === null) throw new Error(`an unexpected character ${JSON.stringify(c)} at offset ${i}`);
    tokens.push({ kind: "literal", start: i, end: i + literal[0].length });
    i += literal[0].length;
  }
  return tokens;
};

type Value = ObjectNode | ArrayNode | { readonly type: "scalar"; readonly start: number; readonly end: number };
type ObjectNode = { readonly type: "object"; readonly start: number; readonly end: number; readonly members: readonly Member[] };
type ArrayNode = { readonly type: "array"; readonly start: number; readonly end: number };
/** `start`: the key's first quote; `end`: after the value; `commaEnd`: after the comma that follows it, if one does. */
type Member = { readonly key: string; readonly start: number; readonly end: number; readonly value: Value; commaEnd?: number };

/** The tree of `text`'s one value: objects with their members' spans, arrays and scalars as spans. */
const parseTree = (text: string): Value => {
  const tokens = tokenize(text);
  let at = 0;
  const next = (): Token => {
    const token = tokens[at++];
    if (token === undefined) throw new Error("the text ends early");
    return token;
  };
  const value = (): Value => {
    const token = next();
    if (token.kind === "string" || token.kind === "literal") return { type: "scalar", start: token.start, end: token.end };
    if (token.kind === "[") {
      for (;;) {
        if (tokens[at]?.kind === "]") return { type: "array", start: token.start, end: next().end };
        value();
        const after = next();
        if (after.kind === "]") return { type: "array", start: token.start, end: after.end };
        if (after.kind !== ",") throw new Error(`a ${after.kind} where a , or ] belongs at offset ${after.start}`);
      }
    }
    if (token.kind === "{") {
      const members: Member[] = [];
      for (;;) {
        if (tokens[at]?.kind === "}") return { type: "object", start: token.start, end: next().end, members };
        const key = next();
        if (key.kind !== "string") throw new Error(`a ${key.kind} where a key belongs at offset ${key.start}`);
        const colon = next();
        if (colon.kind !== ":") throw new Error(`a ${colon.kind} where a : belongs at offset ${colon.start}`);
        const member: Member = { key: JSON.parse(text.slice(key.start, key.end)) as string, start: key.start, end: 0, value: value() };
        (member as { end: number }).end = member.value.end;
        members.push(member);
        const after = next();
        if (after.kind === "}") return { type: "object", start: token.start, end: after.end, members };
        if (after.kind !== ",") throw new Error(`a ${after.kind} where a , or } belongs at offset ${after.start}`);
        member.commaEnd = after.end;
      }
    }
    throw new Error(`a ${token.kind} where a value belongs at offset ${token.start}`);
  };
  const root = value();
  if (at < tokens.length) throw new Error(`more text after the value at offset ${tokens[at]!.start}`);
  return root;
};

/** The member `key` names (the last one when a key repeats, as JSON parsers read it). */
const memberOf = (node: ObjectNode, key: string): Member | undefined => node.members.findLast((m) => m.key === key);


type Edit = { readonly start: number; readonly end: number; readonly text: string };

/** Applied from the end; at one offset a replacement goes before an insertion, which then lands in front of it. */
const applyEdits = (text: string, edits: readonly Edit[]): string =>
  [...edits].sort((a, b) => b.start - a.start || (b.end - b.start) - (a.end - a.start)).reduce((out, e) => out.slice(0, e.start) + e.text + out.slice(e.end), text);

/** The whitespace that opens the line `offset` is on. */
const lineIndent = (text: string, offset: number): string => {
  const lineStart = text.lastIndexOf("\n", offset - 1) + 1;
  return /^[ \t]*/.exec(text.slice(lineStart))![0];
};

/** One indentation step of the file: the root's first member's indent, else two spaces. */
const indentUnit = (text: string, root: ObjectNode): string => {
  const first = root.members[0];
  if (first === undefined) return "  ";
  const indent = lineIndent(text, first.start);
  return indent !== "" && text.slice(text.lastIndexOf("\n", first.start - 1) + 1, first.start) === indent ? indent : "  ";
};

/** `value` as JSON at `indent` (the indent of the line it starts on), its nested lines a `unit` deeper each. */
const render = (value: unknown, indent: string, unit: string): string => JSON.stringify(value, null, unit).replaceAll("\n", `\n${indent}`);

/** The indent of `node`'s members: an existing member's own line indent, else one `unit` past `indent`. */
const memberIndent = (text: string, node: ObjectNode, indent: string, unit: string): string => {
  const first = node.members[0];
  if (first !== undefined) {
    const lineStart = text.lastIndexOf("\n", first.start - 1) + 1;
    if (lineStart > node.start && /^[ \t]*$/.test(text.slice(lineStart, first.start))) return text.slice(lineStart, first.start);
  }
  return indent + unit;
};

/** The edits that add member `key: value` at the end of `node`, whose own line is indented `indent`. */
const insertMember = (text: string, node: ObjectNode, indent: string, unit: string, key: string, value: unknown): Edit[] => {
  const inner = memberIndent(text, node, indent, unit);
  const close = node.end - 1;
  // After the last comment or member before the closing brace, so a trailing comment stays with what it follows.
  let at = close;
  while (at > node.start + 1 && /\s/.test(text[at - 1]!)) at--;
  const last = node.members.at(-1);
  const trailingComma = last?.commaEnd !== undefined;
  const edits: Edit[] = [];
  if (last !== undefined && !trailingComma) edits.push({ start: last.end, end: last.end, text: "," });
  const entry = `\n${inner}${JSON.stringify(key)}: ${render(value, inner, unit)}${trailingComma ? "," : ""}`;
  const rest = text.slice(at, close);
  edits.push({ start: at, end: close, text: `${entry}${rest.includes("\n") ? rest : `\n${indent}`}` });
  return edits;
};

/** The edit that removes `member` from `node`, its comma and the space it leaves. */
const removeMember = (text: string, node: ObjectNode, member: Member): Edit => {
  const index = node.members.indexOf(member);
  const following = node.members[index + 1];
  if (following !== undefined) return { start: member.start, end: following.start, text: "" };
  const previous = node.members[index - 1];
  if (previous !== undefined) {
    return member.commaEnd !== undefined
      ? { start: previous.commaEnd!, end: member.commaEnd, text: "" }
      : { start: previous.end, end: member.end, text: "" };
  }
  // The only member: what is left between the braces goes too unless it holds a comment.
  const end = member.commaEnd ?? member.end;
  const before = text.slice(node.start + 1, member.start);
  const after = text.slice(end, node.end - 1);
  return /^\s*$/.test(before) && /^\s*$/.test(after)
    ? { start: node.start + 1, end: node.end - 1, text: "" }
    : { start: member.start, end, text: "" };
};


/** `text` read as a JSONC object; an absent or blank file is the empty object. Throws when it is anything else. */
const parseObject = (text: string | undefined): Record<string, unknown> => {
  const parsed: unknown = text === undefined || text.trim() === "" ? {} : Bun.JSONC.parse(text);
  if (!isObject(parsed)) throw new Error("omo.jsonc is not a JSONC object");
  return parsed;
};

/**
 * The categories of omo.jsonc `text` (undefined: no file): the built-in ones in OMO_BUILT_IN_CATEGORIES order, set or
 * not, then the file's other categories in file order. Throws when the text is not a JSONC object.
 */
export const readOmoCategories = (text: string | undefined): OmoCategoryModel[] => {
  const raw = parseObject(text).categories;
  const categories = isObject(raw) ? raw : {};
  const builtIn: readonly string[] = OMO_BUILT_IN_CATEGORIES;
  const names = [...builtIn, ...Object.keys(categories).filter((name) => !builtIn.includes(name))];
  return names.map((category): OmoCategoryModel => {
    const entry = categories[category];
    const models = isObject(entry) && Array.isArray(entry.models) ? entry.models : [];
    const first: unknown = models[0];
    return {
      category,
      model: isObject(first) && typeof first.model === "string" ? first.model : null,
      reasoning: isObject(first) && typeof first.reasoning === "string" ? first.reasoning : null,
      extraModels: Math.max(0, models.length - 1),
      builtIn: builtIn.includes(category),
    };
  });
};

/** The object at `key` of `node`, refused when it holds anything but an object. */
const objectAt = (node: ObjectNode, key: string, where: string): { member: Member; object: ObjectNode } | undefined => {
  const member = memberOf(node, key);
  if (member === undefined) return undefined;
  if (member.value.type !== "object") throw new Error(`${where} is not an object`);
  return { member, object: member.value };
};

/**
 * omo.jsonc `text` (undefined: no file) with `categories.<category>.models` set to the one model `model` with
 * `reasoning` (left out when null), or, for a null `model`, without that `models` member and without the category once
 * it is empty. Only that span changes: every other byte, comments included, stays as it was. `categories` and the
 * category are added when missing, indented like the file. Throws on an invalid category, model or reasoning, on a
 * text that is not a JSONC object or holds a non-object `categories` or category, and when the result would differ
 * from the old one anywhere but that path.
 */
export const setCategoryModel = (text: string | undefined, category: string, model: string | null, reasoning: string | null): string => {
  if (!OMO_CATEGORY_PATTERN.test(category)) throw new Error(`${JSON.stringify(category)} is not an omo category name`);
  if (model !== null && !OMO_MODEL_PATTERN.test(model)) throw new Error(`${JSON.stringify(model)} is not a provider/model id`);
  if (reasoning !== null && !(DORI_THINKING_LEVELS as readonly string[]).includes(reasoning)) {
    throw new Error(`${JSON.stringify(reasoning)} is not a reasoning level (${DORI_THINKING_LEVELS.join(", ")})`);
  }
  if (model === null && reasoning !== null) throw new Error("a reasoning level needs a model");
  const before = parseObject(text);
  const source = text === undefined || text.trim() === "" ? "{}\n" : text;
  const root = parseTree(source);
  if (root.type !== "object") throw new Error("omo.jsonc is not a JSONC object");
  const unit = indentUnit(source, root);
  const models = model === null ? undefined : [reasoning === null ? { model } : { model, reasoning }];

  const edits: Edit[] = [];
  const categories = objectAt(root, "categories", "categories");
  const entry = categories && objectAt(categories.object, category, `categories.${category}`);
  const current = entry && memberOf(entry.object, "models");
  if (models !== undefined) {
    if (categories === undefined) edits.push(...insertMember(source, root, lineIndent(source, root.start), unit, "categories", { [category]: { models } }));
    else if (entry === undefined) {
      edits.push(...insertMember(source, categories.object, lineIndent(source, categories.member.start), unit, category, { models }));
    } else if (current === undefined) edits.push(...insertMember(source, entry.object, lineIndent(source, entry.member.start), unit, "models", models));
    else {
      const oneLine = !source.slice(current.value.start, current.value.end).includes("\n");
      edits.push({ start: current.value.start, end: current.value.end, text: oneLine ? JSON.stringify(models) : render(models, lineIndent(source, current.start), unit) });
    }
  } else if (categories !== undefined && entry !== undefined && current !== undefined) {
    const emptied = entry.object.members.every((m) => m.key === "models");
    edits.push(emptied ? removeMember(source, categories.object, entry.member) : removeMember(source, entry.object, current));
  }
  if (edits.length === 0) return text ?? "";
  const next = applyEdits(source, edits);

  // The edit must change that path alone; anything else is a bug here, and the file is not written.
  const expected = structuredClone(before);
  const wanted = isObject(expected.categories) ? expected.categories : (expected.categories = {});
  if (models === undefined) {
    const kept = wanted[category] as Record<string, unknown>;
    delete kept.models;
    if (Object.keys(kept).length === 0) delete wanted[category];
  } else {
    wanted[category] = { ...(isObject(wanted[category]) ? wanted[category] : {}), models };
  }
  if (!Bun.deepEquals(parseObject(next), expected, true)) throw new Error(`changing categories.${category}.models would change omo.jsonc elsewhere`);
  return next;
};


/** One machine's ~/.omo/omo.jsonc. `read`: undefined when it is absent. `write`: keeps the previous text as OMO_CONFIG_BACKUP first. */
export type OmoConfigIO = {
  readonly where: string;
  readonly read: () => Promise<string | undefined>;
  readonly write: (text: string) => Promise<void>;
};

/** A machine's OmoModelsView without the machine: what is read through one OmoConfigIO, and what a runner answers. */
export type OmoConfigView = Omit<OmoModelsView, "machine">;

/**
 * The categories of the omo.jsonc `io` reads, with `models`' listing. A file that is not a JSONC object is reported in
 * `error`, its categories then the built-in ones unset; a file that cannot be read at all throws.
 */
export const readOmoView = async (io: OmoConfigIO, models: Promise<DoriModelList>): Promise<OmoConfigView> => {
  const text = await io.read();
  let error: string | null = null;
  let categories = readOmoCategories(undefined);
  try { categories = readOmoCategories(text); } catch (e) { error = `${io.where}: ${e instanceof Error ? e.message : String(e)}`; }
  const listed = await models;
  return { where: io.where, present: text !== undefined, error, categories, models: listed.models, modelsError: listed.error };
};

/**
 * Sets `category`'s model ("" unsets its models) with `reasoning` ("" for none) in the omo.jsonc behind `io`, that span
 * alone (setCategoryModel), and writes it only when it changed. A refusal names the file.
 */
export const writeCategoryModel = async (io: OmoConfigIO, category: string, model: string, reasoning: string): Promise<void> => {
  const old = await io.read();
  let next: string;
  try {
    next = setCategoryModel(old, category, model.trim() || null, reasoning.trim() || null);
  } catch (e) {
    throw new Error(`${io.where}: ${e instanceof Error ? e.message : String(e)}`);
  }
  if (next !== (old ?? "")) await io.write(next);
};

/** The host's ~/.omo/omo.jsonc under `home`: a symlink's target is the file changed, with its mode kept. */
export const localOmoConfigIO = (home: string): OmoConfigIO => {
  const link = omoUserConfig(home);
  const file = (): string => (existsSync(link) ? realpathSync(link) : link);
  return {
    where: link,
    read: async () => {
      try {
        return readFileSync(file(), "utf8");
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
        throw error;
      }
    },
    write: async (text) => {
      const path = file();
      const present = existsSync(path);
      const mode = present ? statSync(path).mode & 0o777 : 0o644;
      if (present) copyFileSync(path, `${dirname(path)}/${OMO_CONFIG_BACKUP}`);
      writeFileAtomic(path, text, mode);
    },
  };
};

/** The line a remote read prints instead of the file when omo.jsonc is missing. */
export const OMO_REMOTE_ABSENT = "DORI_OMO_CONFIG_ABSENT";
const OMO_REMOTE_TAG = "DORI_OMO_CONFIG";
const REMOTE_TIMEOUT_MS = 30_000;
/** How long a remote `omo` call of the model listing may take. */
const REMOTE_OMO_TIMEOUT_MS = 30_000;

const b64 = (text: string): string => Buffer.from(text, "utf8").toString("base64");

/** POSIX sh: `$HOME/.omo/omo.jsonc` (a symlink's target) into `$f`. */
const POSIX_FILE = [
  'f="$HOME/.omo/omo.jsonc"',
  'if [ -L "$f" ]; then l=$(readlink "$f"); case "$l" in /*) f="$l" ;; *) f="$(dirname "$f")/$l" ;; esac; fi',
];

/** POSIX sh: `DORI_OMO_CONFIG <base64>` (the text exactly, final newline or not), or the absent sentinel. */
export const posixOmoReadScript = (): string => [
  ...POSIX_FILE,
  `if [ -f "$f" ]; then printf '${OMO_REMOTE_TAG} '; base64 < "$f" | tr -d '\\n'; echo; else echo ${OMO_REMOTE_ABSENT}; fi`,
  "",
].join("\n");

/** POSIX sh: keeps the old file as the backup, then writes `text` through a tmp file with the old mode (new: 0644) and mv. */
export const posixOmoWriteScript = (text: string): string => [
  "set -e",
  ...POSIX_FILE,
  'd=$(dirname "$f")',
  '[ -d "$d" ] || (umask 077 && mkdir -p "$d")',
  "m=644",
  `if [ -f "$f" ]; then cp -p "$f" "$d/${OMO_CONFIG_BACKUP}"; m=$(stat -c %a "$f" 2>/dev/null || stat -f %Lp "$f"); fi`,
  't="$f.tmp.$$"',
  `b='${b64(text)}'`,
  // GNU/busybox decode with -d; an older macOS base64 only takes -D.
  `(umask 077 && { printf '%s\\n' "$b" | base64 -d > "$t" 2>/dev/null || printf '%s\\n' "$b" | base64 -D > "$t"; })`,
  'chmod "$m" "$t"',
  'mv -f "$t" "$f"',
  "",
].join("\n");

const WIN_FILE = "$f = Join-Path $HOME '.omo\\omo.jsonc'";

/** PowerShell: `DORI_OMO_CONFIG <base64>`, or the absent sentinel. */
export const windowsOmoReadScript = (): string => [
  "$ErrorActionPreference = 'Stop'",
  WIN_FILE,
  `if (Test-Path -LiteralPath $f) { Write-Output ('${OMO_REMOTE_TAG} ' + [Convert]::ToBase64String([IO.File]::ReadAllBytes($f))) } else { Write-Output '${OMO_REMOTE_ABSENT}' }`,
].join("\n");

/** PowerShell: keeps the old file as the backup, then writes `text` through a tmp file and Move-Item. */
export const windowsOmoWriteScript = (text: string): string => [
  "$ErrorActionPreference = 'Stop'",
  WIN_FILE,
  "$d = Split-Path -Parent $f",
  "New-Item -ItemType Directory -Force -Path $d | Out-Null",
  `if (Test-Path -LiteralPath $f) { Copy-Item -LiteralPath $f -Destination (Join-Path $d '${OMO_CONFIG_BACKUP}') -Force }`,
  `[IO.File]::WriteAllBytes($f + '.tmp', [Convert]::FromBase64String('${b64(text)}'))`,
  "Move-Item -LiteralPath ($f + '.tmp') -Destination $f -Force",
].join("\n");

const remoteDetail = (r: Ran): string =>
  r.err.trim().split("\n").filter((line) => line.trim() && !/^(#< CLIXML|<Objs )/.test(line.trim())).at(-1)?.trim() || `exit ${r.code}`;

/** `machine`'s ~/.omo/omo.jsonc over ssh; the runner directory is never touched. */
export const remoteOmoConfigIO = (run: Runner, machine: GuardMachine, kind: "posix" | "windows"): OmoConfigIO => {
  const windows = kind === "windows";
  const exec = async (script: string): Promise<string> => {
    const r = windows
      ? await run(sshArgv(machine.target, encodedPowerShell(script)), { timeoutMs: REMOTE_TIMEOUT_MS })
      : await run(sshArgv(machine.target, "sh -s"), { stdin: script, timeoutMs: REMOTE_TIMEOUT_MS });
    if (r.code !== 0) throw new Error(`${machine.label}: ${remoteDetail(r)}`);
    return r.out;
  };
  return {
    where: `${machine.label}:~${windows ? "\\.omo\\" : "/.omo/"}omo.jsonc`,
    read: async () => {
      const out = await exec(windows ? windowsOmoReadScript() : posixOmoReadScript());
      if (out.split("\n").some((line) => line.trim() === OMO_REMOTE_ABSENT)) return undefined;
      const encoded = new RegExp(`^${OMO_REMOTE_TAG} (\\S*)\\s*$`, "m").exec(out)?.[1];
      if (encoded === undefined) throw new Error(`${machine.label}: unexpected output reading ~/.omo/omo.jsonc`);
      return Buffer.from(encoded, "base64").toString("utf8");
    },
    write: async (text) => { await exec(windows ? windowsOmoWriteScript(text) : posixOmoWriteScript(text)); },
  };
};

/**
 * A CommandRunner that runs each argv on POSIX `machine` over ssh, with ~/.local/bin (where omo installs) first on
 * its PATH, so listModels can ask that machine's omo.
 */
export const sshCommandRunner = (run: Runner, machine: GuardMachine): CommandRunner => async (argv) => {
  const command = `PATH="$HOME/.local/bin:$PATH" ${argv.map(shellQuote).join(" ")}`;
  const r = await run(sshArgv(machine.target, command), { timeoutMs: REMOTE_OMO_TIMEOUT_MS });
  return r.timedOut ? { code: null, stdout: r.out, stderr: r.err, error: `timed out after ${REMOTE_OMO_TIMEOUT_MS / 1000}s` } : { code: r.code, stdout: r.out, stderr: r.err };
};
