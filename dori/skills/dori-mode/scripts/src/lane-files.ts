import { randomUUID } from "node:crypto";
import { execFileSync } from "node:child_process";
import { closeSync, constants, existsSync, fstatSync, fsyncSync, linkSync, lstatSync, mkdirSync, openSync, readFileSync, readdirSync, readSync, realpathSync, renameSync, rmSync, unlinkSync, writeFileSync, type Stats } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, extname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { bytes, checkLaneFilesBody, compare, FILE_LIMITS, hash, invalidFiles, LaneFileError, limit, MARKER, portableComponent, portablePath, treeDigest, validateFileKey, validateLaneTree } from "./lane-file-contract.ts";
import type { ToodoTask } from "./autopilot.ts";
import { type Lane, LANE_KEY } from "./registry.ts";
import { acquireStateLock, StateLockError } from "./state-lock.ts";
import { syncDir } from "./durable-write.ts";
import { RECORDED_SECTION } from "./task-context.ts";
import { saveJsonFile } from "./store.ts";
import type { LaneBriefFiles, LaneFile, LaneFileReceipt, LaneFileRun, LaneFileTree, LaneOutputFiles } from "./runner/protocol.ts";
import { currentUserSid, evaluateSddl, readSddl } from "./runner/win-acl.ts";

export const LEAD_ATTACHMENT_ROOTS = (stateDir: string): readonly string[] => [
  join(dirname(stateDir), "research"), join(stateDir, "briefs"),
];
/**
 * The attachment sources a fresh launch shipped, pinned beside the research root rather than under stateDir: the lane
 * sandboxes hide stateDir (briefs and registry included) from a lane and keep lane-attachments read-only, so
 * a lane can read its pin but never change it. Recovery ships only references inside this set, so a lane that rewrites its own brief gains no new reads.
 */
const attachmentPinPath = (stateDir: string, key: string): string => join(dirname(resolve(stateDir)), "lane-attachments", `${key}.json`);
export const writeLaneAttachmentPin = (stateDir: string, key: string, sources: readonly string[]): void => {
  validateFileKey(key);
  const path = attachmentPinPath(stateDir, key);
  if (sources.length === 0) { rmSync(path, { force: true }); return; }
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  saveJsonFile(path, { key, sources });
};
/** A lane launched without a pin (no attachments, or before pins existed) ships nothing on recovery. */
export const readLaneAttachmentPin = (stateDir: string, key: string): readonly string[] => {
  validateFileKey(key);
  let text: string;
  try { text = readFileSync(attachmentPinPath(stateDir, key), "utf8"); } catch (e) { if (codeOf(e) === "ENOENT") return []; throw e; }
  let pin: { key?: unknown; sources?: unknown };
  try { pin = JSON.parse(text) as typeof pin; } catch { return []; }
  if (pin.key !== key || !Array.isArray(pin.sources) || !pin.sources.every((s) => typeof s === "string" && isAbsolute(s))) return [];
  return pin.sources as string[];
};
export const FILE_FOOTER_HEADING = "\n## Lane footer (written by dori launch)";
const inside = (root: string, path: string): boolean => {
  const r = relative(root, path);
  return r === "" || (!isAbsolute(r) && r !== ".." && !r.startsWith(`..${sep}`));
};
const codeOf = (e: unknown): string | undefined => (e as NodeJS.ErrnoException).code;
const absent = (path: string): Stats | undefined => {
  try { return lstatSync(path); } catch (e) { if (codeOf(e) === "ENOENT") return undefined; throw e; }
};

const runValid = (run: LaneFileRun): boolean =>
  typeof run?.id === "string" && /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(run.id) && typeof run.requiredReport === "boolean";

const obj = (x: unknown): x is Record<string, unknown> => typeof x === "object" && x !== null && !Array.isArray(x);
const keys = (x: Record<string, unknown>, names: string[]): boolean => Object.keys(x).length === names.length && names.every((n) => n in x);
export const isLaneFile = (f: unknown): f is LaneFile => obj(f) && keys(f, ["path", "bytes", "sha256", "base64"]) && typeof f.path === "string"
  && Number.isSafeInteger(f.bytes) && (f.bytes as number) >= 0 && typeof f.sha256 === "string" && typeof f.base64 === "string";
/** Structural q.result guard; semantic errors remain permanent event refusals at the consumer. */
export const isLaneOutputFiles = (v: unknown): v is LaneOutputFiles => {
  if (!obj(v) || !keys(v, ["run", "revision", "sha256", "tree"]) || !obj(v.run) || !keys(v.run, ["id", "requiredReport"])
    || typeof v.run.id !== "string" || typeof v.run.requiredReport !== "boolean" || !Number.isSafeInteger(v.revision) || (v.revision as number) < 0 || typeof v.sha256 !== "string"
    || !obj(v.tree) || !keys(v.tree, ["directories", "files"]) || !Array.isArray(v.tree.directories) || !v.tree.directories.every((p) => typeof p === "string")
    || !Array.isArray(v.tree.files)) return false;
  return v.tree.files.every(isLaneFile);
};
export const validateLaneOutput = (key: string, files: LaneOutputFiles, expected: LaneFileRun): void => {
  if (!isLaneOutputFiles(files) || !runValid(files.run)) throw invalidFiles(key, "run-id");
  if (files.run.id !== expected.id) throw new LaneFileError("LANE_REPORT_STALE", key, "the report belongs to an older lane run; claim done again from the current lane");
  if (files.run.requiredReport !== expected.requiredReport) throw invalidFiles(key, "run-requirement");
  if (!Number.isSafeInteger(files.revision) || files.revision < 1) throw invalidFiles(key, "revision");
  validateLaneTree(key, files.tree, true);
  if (treeDigest(files.tree) !== files.sha256) throw invalidFiles(key, "digest");
  // The lead cannot reproduce the runner's lane CLI path, so an empty required snapshot is an invalid payload here.
  if (expected.requiredReport && files.tree.files.length === 0) throw invalidFiles(key, "run-requirement");
};

export const checkLaneReportText = (key: string, text: string, evidence?: string): void => {
  limit(key, "reportTextBytes", bytes(text), true);
  limit(key, "evidenceBytes", bytes(evidence ?? ""), true);
};

/** `home`: the reference was written `~/...`; `path` is its expansion against the lead's home, the range covers the `~/` text. */
type BriefPath = { readonly start: number; readonly end: number; readonly path: string; readonly home?: true };
export const briefBody = (text: string): string => text.split(FILE_FOOTER_HEADING, 1)[0]!;
const globComponent = (component: string): boolean => /[*?]|\[[^\]]+\]/.test(component);
const slashPath = (path: string): string => sep === "\\" ? path.replaceAll("\\", "/") : path;
/** A glob names optional lane inputs rather than a required literal path. */
const isGlobPath = (path: string): boolean => slashPath(path).split("/").some(globComponent);
/**
 * Ranges are UTF-16 indices, deliberately independent of Markdown rendering. A `~/` path is the lead's home as a lead
 * writes it (`~/.dori/research/<key>/report.md`), so it is expanded here; on a remote lane it would name another machine.
 * The section of what prerequisites recorded (RECORDED_SECTION) names no lane file.
 */
export const scanBriefPaths = (text: string, platform: NodeJS.Platform = process.platform, home: string = homedir()): BriefPath[] => {
  const body = briefBody(text).replace(RECORDED_SECTION, (section) => " ".repeat(section.length));
  const native = (s: string): boolean => platform === "win32" ? /^[A-Za-z]:[\\/]/.test(s) : s.startsWith("/") && !s.startsWith("//");
  const found = (start: number, source: string): BriefPath => source.startsWith("~/")
    ? { start, end: start + source.length, path: join(home, source.slice(2)), home: true }
    : { start, end: start + source.length, path: source };
  const out: BriefPath[] = [];
  const suffix = /(?::\d+(?::\d+)?|#L\d+(?:-L\d+)?)$/;
  const terminator = /[\s'"`<>()\[\]{};]/;
  const characterClass = /^\[[^\s'"`<>()\[\]{};/]+\]/;
  for (let i = 0; i < body.length;) {
    const c = body[i]!;
    const endQuote = c === "<" ? ">" : c;
    // An apostrophe inside a word (don't, lane's) never opens a delimited token.
    if (["'", '"', "`", "<"].includes(c) && !(c === "'" && /\p{L}/u.test(body[i - 1] ?? ""))) {
      const end = body.indexOf(endQuote, i + 1);
      if (end !== -1) {
        const s = body.slice(i + 1, end);
        const path = s.replace(suffix, "");
        const prefix = /\S*$/.exec(body.slice(0, i))?.[0] ?? "";
        const inUrl = /(?:^|[([{])[A-Za-z][A-Za-z0-9+.-]*:/.test(prefix);
        if (!inUrl && (native(path) || path.startsWith("~/")) && !/[\r\n]/.test(path)) {
          out.push(found(i + 1, path));
          i = end + 1;
          continue;
        }
        // Not a whole-path token: scan its interior as ordinary unquoted text.
        if (!inUrl) { i++; continue; }
        i = end + 1;
        continue;
      }
    }
    const prev = body[i - 1];
    const boundary = i === 0 || /[\s([{=]/.test(prev!) || (prev === ":" && !/[A-Za-z][A-Za-z0-9+.-]*:$/.test(body.slice(0, i)));
    if (boundary && (native(body.slice(i)) || body.startsWith("~/", i))) {
      let end = i;
      while (end < body.length) {
        const ch = body[end]!;
        if (!terminator.test(ch)) { end++; continue; }
        // A complete class belongs to the path; a bare bracket still delimits Markdown text.
        const match = ch === "[" ? characterClass.exec(body.slice(end)) : null;
        if (!match) break;
        end += match[0].length;
      }
      const path = body.slice(i, end).replace(/[.,!?]+$/, "").replace(suffix, "");
      // A path cut by a placeholder (`~/.dori/research/<key>/report.md`, `/x/{name}`) is a template, not its parent directory.
      if (path && !"<{".includes(body[end] ?? " ")) out.push(found(i, path));
      i = end;
    } else i++;
  }
  return out;
};

/**
 * Missing literal references under attachment roots can hold an autopilot launch; optional globs never do. With
 * `reportFile`, paths in its directory (the lane's own output, a repo-less lane's Done report) are left out: the lane
 * writes them, nothing ships them to it.
 */
export const missingLaneFiles = (stateDir: string, briefText: string, reportFile?: string): string[] => {
  const roots = LEAD_ATTACHMENT_ROOTS(stateDir).map((root) => resolve(root));
  const output = reportFile === undefined ? undefined : dirname(resolve(reportFile));
  return [...new Set(scanBriefPaths(briefText)
    .filter((o) => !isGlobPath(briefText.slice(o.start, o.end))).map((o) => resolve(o.path)))]
    .filter((path) => roots.some((root) => inside(root, path)) && !existsSync(path) && (output === undefined || !inside(output, path)));
};

export type FileReaders = {
  readonly lstat?: typeof lstatSync;
  readonly readdir?: (path: string) => string[];
  readonly read?: (path: string, size: number) => Buffer;
  readonly security?: (path: string) => "reparse-point" | "owner-or-acl" | undefined;
};
const unchanged = (a: Stats, b: Stats): boolean =>
  a.dev === b.dev && a.ino === b.ino && a.size === b.size && a.mtimeMs === b.mtimeMs && a.ctimeMs === b.ctimeMs;
const boundedRead = (path: string, size: number): Buffer => {
  const fd = openSync(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
  try {
    const before = fstatSync(fd), expected = lstatSync(path);
    if (!unchanged(before, expected)) throw new Error("changed");
    const buf = Buffer.alloc(size + 1);
    let n = 0, read = 0;
    do { read = readSync(fd, buf, n, buf.length - n, null); n += read; } while (read && n < buf.length);
    if (n !== size || !unchanged(before, fstatSync(fd)) || !unchanged(before, lstatSync(path))) throw new Error("changed");
    return buf.subarray(0, n);
  } finally { closeSync(fd); }
};
/** The caps one attachment can exceed without failing the launch: that reference stays literal with a note instead. */
const SOFT_LIMITS: ReadonlySet<string> = new Set(["LANE_FILES_LIMIT", "LANE_FILE_TOO_LARGE", "LANE_FILES_TOO_LARGE"]);
export const prepareLaneBrief = (input: {
  readonly key: string; readonly stateDir: string; readonly briefText: string; readonly requiredReport: boolean;
  readonly rawBriefText?: string;
  readonly runId?: string; readonly readers?: FileReaders;
  /** The home a `~/` reference expands against; the lead's own by default. */
  readonly home?: string;
  /** Real source paths a recovery may ship (the launch pin); unset on a fresh launch, which may ship any in-root path. */
  readonly allowed?: readonly string[];
}): {
  readonly files: LaneBriefFiles; readonly notes: readonly string[]; readonly sources: readonly string[];
  /** References, as the brief spells them, left literal because their attachment exceeded a cap. */
  readonly skipped: readonly string[];
} => {
  const { key, stateDir, briefText, requiredReport } = input;
  validateFileKey(key);
  limit(key, "briefBytes", bytes(input.rawBriefText ?? briefBody(briefText)));
  // A root that does not exist still claims its paths, so a reference under it is reported missing rather than outside.
  const roots = LEAD_ATTACHMENT_ROOTS(stateDir).map((path): { path: string; real?: string } => {
    try { return { path: resolve(path), real: realpathSync(path) }; } catch (e) { if (codeOf(e) === "ENOENT") return { path: resolve(path) }; throw e; }
  });
  const research = resolve(LEAD_ATTACHMENT_ROOTS(stateDir)[0]!);
  const unsafe = (path: string, reason: string): never => { throw new LaneFileError("LANE_FILE_UNSAFE", key,
    `attachment ${JSON.stringify(path)} is unsafe (${reason}); copy a regular file or directory without links into ${JSON.stringify(research)} and update the brief`); };
  const stat = input.readers?.lstat ?? lstatSync;
  const security = input.readers?.security ?? ((path: string) => {
    if (process.platform !== "win32") return undefined;
    const info = readSddl(path);
    return info.reparseTag !== undefined ? "reparse-point" : evaluateSddl(info.sddl, currentUserSid()) ? "owner-or-acl" : undefined;
  });
  const inspect = (base: string, path: string, glob = false): string | undefined => {
    let cursor = base;
    for (const component of relative(base, path).split(sep).filter(Boolean)) {
      cursor = join(cursor, component);
      try {
        if (stat(cursor).isSymbolicLink()) unsafe(cursor, "symlink");
        const reason = security(cursor); if (reason) unsafe(cursor, reason);
      } catch (e) {
        if (codeOf(e) === "ENOENT" || (glob && codeOf(e) === "ENOTDIR")) return cursor;
        if (e instanceof LaneFileError) throw e;
        throw new LaneFileError("LANE_FILE_READ_FAILED", key,
          `cannot read attachment ${JSON.stringify(path)}; make it readable or remove its reference and launch again`);
      }
    }
  };
  const source = new Map<string, string>();
  const globs = new Map<BriefPath, { base: string; root: string; spelling: string; end: number; matches: Map<string, string> }>();
  const pinned = (real: string): boolean => !input.allowed || input.allowed.some((a) => inside(a, real));
  const notes: string[] = [], noted = new Set<string>();
  const note = (path: string, why: string): void => {
    if (noted.has(path)) return;
    noted.add(path);
    notes.push(`LANE_FILE_NOT_SHIPPED ${key}: ${JSON.stringify(path)} ${why} and stays literal`);
  };
  const occurrences = scanBriefPaths(briefText, process.platform, input.home);
  for (const occurrence of occurrences) {
    const spelling = briefText.slice(occurrence.start, occurrence.end);
    const components = slashPath(spelling).split("/");
    const first = components.findIndex(globComponent);
    const prefix = first > 0 ? components.slice(0, first).join("/") : "";
    const glob = first !== -1;
    const path = !glob ? resolve(occurrence.path) : occurrence.home
      ? resolve(input.home ?? homedir(), prefix.slice(2)) : resolve(`${prefix}/`);
    const root = roots.find((r) => inside(r.path, path) || (r.real !== undefined && inside(r.real, path)));
    if (!root) {
      // A `~/` path outside the roots may mean the lane machine's own home (`~/.zshrc`): ordinary text, never a note.
      if (occurrence.home || glob) continue;
      // Metadata only: do not resolve, open, enumerate, or charge outside-root paths.
      try { stat(path); if (!noted.has(occurrence.path)) { noted.add(occurrence.path); notes.push(`LANE_FILE_NOT_SHIPPED ${key}: ${JSON.stringify(occurrence.path)} is outside the attachment roots and stays literal`); } } catch {}
      continue;
    }
    if (glob) {
      const noMatch = (): void => note(spelling, "matches no file");
      const pattern = components.slice(first);
      // Do not let a pattern climb above its staged group or enumerate above its static base.
      if (!root.real || !prefix || pattern.includes("..")) { noMatch(); continue; }
      const anchor = inside(root.path, path) ? root.path : root.real;
      const canScan = (base: string): boolean => pinned(base) || !!input.allowed?.some((a) => inside(base, a));
      if (!canScan(join(root.real, relative(anchor, path)))) { noMatch(); continue; }
      if (bytes(spelling) > FILE_LIMITS.sourcePathBytes) {
        note(spelling, `was not attached (sourcePathBytes is ${bytes(spelling)}, above ${FILE_LIMITS.sourcePathBytes})`);
        continue;
      }
      if (inspect(anchor, path, true)) { noMatch(); continue; }
      const base = realpathSync(path);
      if (!inside(root.real, base)) unsafe(path, "outside-root");
      if (!canScan(base)) { noMatch(); continue; }
      let paths: string[];
      try {
        paths = [...new Bun.Glob(pattern.join("/")).scanSync({
          cwd: base, absolute: true, dot: false, onlyFiles: false, followSymlinks: false,
        })];
      } catch { noMatch(); continue; }
      const matches = new Map<string, string>();
      for (const match of paths) {
        const candidate = resolve(match);
        if (candidate === base || !inside(base, candidate)) continue;
        let real: string;
        try { real = realpathSync(candidate); }
        catch (e) { if (codeOf(e) === "ENOENT" || codeOf(e) === "ENOTDIR") continue; throw e; }
        if (inside(root.real, real) && pinned(real) && !inspect(base, candidate, true)) matches.set(candidate, real);
      }
      if (matches.size === 0) { noMatch(); continue; }
      // Only the static prefix is replaced; the runner keeps the glob against the staged directory layout.
      globs.set(occurrence, { base, root: root.real, spelling, end: occurrence.start + prefix.length, matches });
      continue;
    }
    const notPinned = (): void => note(occurrence.path, "was not attached at launch");
    const missingNote = (why: string): void => note(occurrence.path, why);
    const rootReal = root.real;
    if (rootReal === undefined) {
      if (input.allowed && !input.allowed.some((a) => inside(a, path))) notPinned();
      else missingNote(`does not exist (the attachment root ${JSON.stringify(root.path)} is missing)`);
      continue;
    }
    // Checked before any stat, so a reference the launch never attached can neither ship nor refuse the recovery.
    if (!pinned(inside(root.path, path) ? join(rootReal, relative(root.path, path)) : path)) { notPinned(); continue; }
    // The root holds every lane's research or brief: naming it is never a request to ship all of it.
    if (path === root.path || path === rootReal) { missingNote("is an attachment root itself, not a file or directory under it"); continue; }
    if (bytes(occurrence.path) > FILE_LIMITS.sourcePathBytes) { missingNote(`was not attached (sourcePathBytes is ${bytes(occurrence.path)}, above ${FILE_LIMITS.sourcePathBytes})`); continue; }
    const base = inside(root.path, path) ? root.path : rootReal;
    const missing = inspect(base, path);
    if (missing) { missingNote(`does not exist (no ${JSON.stringify(missing)})`); continue; }
    const real = realpathSync(path);
    if (!inside(rootReal, real)) unsafe(path, "outside-root");
    if (!pinned(real)) { notPinned(); continue; }
    source.set(occurrence.path, real);
  }
  const unique = [...new Set(source.values())].sort(compare);
  const top = unique.filter((p) => !unique.some((parent) => p !== parent && inside(parent, p)));
  const directories = new Set<string>(), files: LaneFile[] = [], targets = new Map<string, string>();
  let total = 0, current = top[0];
  const walk = (path: string, target: string, root: string): void => {
    current = path;
    if (!inside(root, realpathSync(path))) unsafe(path, "outside-root");
    const before = stat(path);
    if (before.isSymbolicLink()) unsafe(path, "symlink");
    const reason = security(path); if (reason) unsafe(path, reason);
    if (!portableComponent(basename(path))) unsafe(path, "unsafe-name");
    portablePath(key, target, false);
    if (before.isDirectory()) {
      directories.add(target); limit(key, "directories", directories.size);
      const list = (input.readers?.readdir ?? readdirSync)(path).sort(compare);
      for (const name of list) walk(join(path, name), `${target}/${name}`, root);
      current = path;
      const after = stat(path), again = (input.readers?.readdir ?? readdirSync)(path).sort(compare);
      if (!unchanged(before, after) || JSON.stringify(list) !== JSON.stringify(again)) throw new Error("changed");
    } else if (before.isFile()) {
      if (before.nlink !== 1) unsafe(path, "hard-link");
      if (before.size > FILE_LIMITS.fileBytes) throw new LaneFileError("LANE_FILE_TOO_LARGE", key, `attachment ${JSON.stringify(path)} is ${before.size} bytes; the limit is 262144 bytes; split or reduce it and launch again`);
      total += before.size;
      if (total > FILE_LIMITS.totalBytes) throw new LaneFileError("LANE_FILES_TOO_LARGE", key, `attachments total ${total} bytes; the limit is 393216 bytes; remove or reduce attachments and launch again`);
      limit(key, "files", files.length + 1);
      const data = (input.readers?.read ?? boundedRead)(path, before.size);
      if (data.length !== before.size || !unchanged(before, stat(path))) throw new Error("changed");
      files.push({ path: target, bytes: data.length, sha256: hash(data), base64: data.toString("base64") });
    } else unsafe(path, "special-file");
  };
  const shipped: string[] = [], skipped: string[] = [];
  const globTargets = new Map<BriefPath, { start: number; end: number; target: string }>();
  const shipGroup = (ship: () => void): string | undefined => {
    const before = { directories: [...directories], files: files.length, total };
    try { ship(); }
    catch (e) {
      // Over a cap, this group stays literal; safety and read failures still refuse the launch.
      if (!(e instanceof LaneFileError) || !SOFT_LIMITS.has(e.code)) throw e;
      directories.clear(); for (const d of before.directories) directories.add(d);
      files.length = before.files; total = before.total;
      return `was not attached (${e.message.slice(e.message.indexOf(": ") + 2).split("; ")[0]})`;
    }
  };
  try {
    top.forEach((path, i) => {
      const group = `r${String(i).padStart(4, "0")}`, target = `${group}/${basename(path)}`;
      const why = shipGroup(() => {
        directories.add(group);
        walk(path, target, path);
      });
      if (why) {
        for (const o of occurrences) { const real = source.get(o.path); if (real && inside(path, real) && !skipped.includes(o.path)) { skipped.push(o.path); note(o.path, why); } }
        return;
      }
      shipped.push(path);
      for (const child of unique.filter((p) => inside(path, p))) targets.set(child, [target, relative(path, child).split(sep).join("/")].filter(Boolean).join("/"));
    });
    let nextGroup = top.length;
    for (const [occurrence, { base, root, spelling, end, matches }] of globs) {
      const group = `r${String(nextGroup++).padStart(4, "0")}`;
      const paths = [...matches.keys()].sort(compare).filter((path) => {
        for (let parent = dirname(path); parent !== base; parent = dirname(parent)) {
          if (matches.has(parent)) return false;
        }
        return true;
      });
      const sources: string[] = [];
      const why = shipGroup(() => {
        for (const path of paths) {
          const parts = relative(base, path).split(sep);
          let parent = group;
          for (const component of ["", ...parts.slice(0, -1)]) {
            if (component) parent += `/${component}`;
            directories.add(parent); limit(key, "directories", directories.size);
          }
          const real = matches.get(path)!;
          walk(real, `${group}/${parts.join("/")}`, root);
          sources.push(real);
        }
      });
      if (why) {
        if (!skipped.includes(spelling)) skipped.push(spelling);
        note(spelling, why);
        continue;
      }
      shipped.push(...sources);
      globTargets.set(occurrence, { start: occurrence.start, end, target: group });
    }
  } catch (e) {
    if (e instanceof LaneFileError) throw e;
    if (e instanceof Error && e.message === "changed") throw new LaneFileError("LANE_FILE_CHANGED", key, `attachment ${JSON.stringify(current)} changed while being read; finish writing it and launch again`);
    throw new LaneFileError("LANE_FILE_READ_FAILED", key, `cannot read attachment ${JSON.stringify(current)}; make it readable or remove its reference and launch again`);
  }
  const references = occurrences.flatMap((o) => {
    const glob = globTargets.get(o);
    if (glob) return [glob];
    const real = source.get(o.path), target = real && targets.get(real);
    return target ? [{ start: o.start, end: o.end, target }] : [];
  });
  limit(key, "references", references.length);
  const tree = { directories: [...directories].sort(compare), files: files.sort((a, b) => compare(a.path, b.path)) };
  validateLaneTree(key, tree);
  const run = { id: input.runId ?? randomUUID(), requiredReport };
  if (!runValid(run)) throw invalidFiles(key, "run-id");
  const result = { files: { run, tree, references }, notes, sources: shipped, skipped };
  checkLaneFilesBody(key, { briefText, files: result.files });
  return result;
};

/**
 * The tree `dori attach` adds to a running lane: the named lead paths under the same roots, safety checks and caps as a
 * launch. A path that would stay literal in a brief (missing, outside the roots) refuses the whole attachment.
 */
export const prepareLaneAttachment = (input: {
  readonly key: string; readonly stateDir: string; readonly paths: readonly string[]; readonly readers?: FileReaders;
}): { readonly tree: LaneFileTree; readonly targets: readonly { readonly source: string; readonly target: string }[] } => {
  const { key, paths } = input;
  validateFileKey(key);
  if (paths.length === 0) throw new LaneFileError("LANE_ATTACH_INVALID", key, "name at least one file or directory under the attachment roots");
  for (const p of paths) {
    if (!isAbsolute(p) || /[`\r\n]/.test(p)) throw new LaneFileError("LANE_ATTACH_INVALID", key, `${JSON.stringify(p)} must be an absolute path without backticks or line breaks`);
  }
  // Each path as one delimited brief token, so the launch scanner, roots and caps decide exactly as for a brief.
  const briefText = paths.map((p) => `\`${p}\``).join("\n");
  const prepared = prepareLaneBrief({ key, stateDir: input.stateDir, briefText, requiredReport: false, ...(input.readers ? { readers: input.readers } : {}) });
  const targets = prepared.files.references.map((ref) => ({ source: briefText.slice(ref.start, ref.end), target: ref.target }));
  const skipped = paths.filter((p) => !targets.some((t) => t.source === p));
  if (prepared.notes.length || skipped.length) {
    const roots = LEAD_ATTACHMENT_ROOTS(input.stateDir).map((r) => JSON.stringify(resolve(r))).join(" or ");
    throw new LaneFileError("LANE_ATTACH_REFUSED", key, [...prepared.notes,
      ...skipped.filter((p) => !prepared.notes.some((n) => n.includes(JSON.stringify(p)))).map((p) => `${JSON.stringify(p)} is not a file or directory under ${roots}`),
    ].join("; "));
  }
  return { tree: prepared.files.tree, targets };
};

type CollectionNote = { readonly id: string; readonly line: string };
type InstallOptions = {
  readonly now?: () => number;
  readonly emit?: (id: string, line: string) => void;
  readonly checkCurrent: () => Promise<Lane | null | undefined>;
  readonly step?: (name: string) => void;
  /** Injectable per-key lock acquisition (tests); defaults to the state lock. */
  readonly lock?: (path: string) => Promise<() => void>;
};
type Placement = { path: string; installed: string; sha256: string; owned: boolean };
type Receipt = LaneFileReceipt & { readonly key: string; readonly files?: Placement[]; privateMarker?: boolean };
type Identity = { readonly dev: number; readonly ino: number };
type Intent = {
  readonly key: string; readonly target: string; readonly oldReceipt: Receipt | null; readonly newReceipt: Receipt;
  readonly migration?: { readonly backup: string; readonly identity: Identity; readonly note: CollectionNote };
};
const sameReceipt = (a: Receipt | undefined | null, b: Receipt | undefined | null): boolean =>
  Boolean(a && b && a.key === b.key && a.run.id === b.run.id && a.run.requiredReport === b.run.requiredReport && a.revision === b.revision && a.sha256 === b.sha256);
/** Where lane `key`'s DORI_LANE_OUT files are installed on the lead host once its claim's files are collected. */
export const laneOutputDir = (stateDir: string, key: string): string => join(dirname(resolve(stateDir)), "research", key);
/** The report file a repo-less autopilot lane writes in DORI_LANE_OUT (autopilot-plan.ts). */
export const LANE_REPORT_NAME = "report.md";
/** Where a lane's `report.md` lands on the lead host once its claim's files are installed: the Done of a repo-less lane. */
export const laneReportFile = (stateDir: string, key: string): string => installedLaneFile(laneOutputDir(stateDir, key), key, LANE_REPORT_NAME);
/** The conclusion an autopilot lane writes in DORI_LANE_OUT when its investigation finds no change to make (autopilot-plan.ts). */
export const LANE_NOT_ADOPTED_NAME = "not-adopted.md";
/** Where a lane's `not-adopted.md` lands on the lead host: it closes the lane not adopted instead of on its PR (done-flow.ts). */
export const laneNotAdoptedFile = (stateDir: string, key: string): string => installedLaneFile(laneOutputDir(stateDir, key), key, LANE_NOT_ADOPTED_NAME);
/** The plan a planning lane writes in DORI_LANE_OUT for the tasks that depend on its task. */
const LANE_PLAN_NAME = "plan.md";
/**
 * The plan file each of `prerequisites` left on the lead host, by task id: the `plan.md` of its newest lane (the last
 * `lane:` ref) that wrote one. Only that name counts, so a prerequisite's report and other outputs never reach the next
 * lane. A prerequisite that is open or was not adopted has no plan to follow.
 */
export const prerequisitePlans = (stateDir: string, prerequisites: readonly ToodoTask[]): ReadonlyMap<number, string> =>
  new Map(prerequisites.filter((t) => t.status === "done" && t.resolution !== "not_adopted").flatMap((t) => {
    const path = t.refs.filter((ref) => ref.startsWith("lane:")).map((ref) => ref.slice("lane:".length).trim()).reverse()
      .filter((key) => LANE_KEY.test(key)).map((key) => installedLaneFile(laneOutputDir(stateDir, key), key, LANE_PLAN_NAME)).find(existsSync);
    return path === undefined ? [] : [[t.id, path] as const];
  }));
/**
 * The three summary lines a lane writes in DORI_LANE_OUT for the owner (`what:`, `how:`, `result:`), shown in every
 * result post about it once they pass the owner post checks (lane-toodo.ts laneSummary).
 */
export const LANE_SUMMARY_NAME = "summary.md";
const unsafeDestination = (key: string, path: string): LaneFileError => new LaneFileError("LANE_REPORT_DESTINATION_UNSAFE", key,
  `collection destination ${JSON.stringify(path)} is not a safe dori-managed directory; move the conflicting path aside and retry the claim`);
const ownerSafe = (path: string, st: Stats): boolean => {
  if (process.platform === "win32") {
    const info = readSddl(path);
    return info.reparseTag === undefined && !evaluateSddl(info.sddl, currentUserSid(), { root: false });
  }
  return typeof process.getuid !== "function" || st.uid === process.getuid();
};
export const protectLaneCollectionDirectory = (path: string, options: {
  readonly platform?: NodeJS.Platform; readonly sid?: () => string;
  readonly run?: (exe: string, args: readonly string[]) => unknown;
} = {}): void => {
  if ((options.platform ?? process.platform) !== "win32") return;
  const args = [path, "/inheritance:r", "/grant:r", `*${(options.sid ?? currentUserSid)()}:(OI)(CI)F`];
  (options.run ?? ((exe, argv) => execFileSync(exe, argv, { windowsHide: true })))("icacls.exe", args);
};
const safeDirectory = (path: string, key: string, create = false): void => {
  const parent = dirname(path);
  if (parent !== path) safeDirectory(parent, key, create);
  let st = absent(path);
  if (!st && create) { mkdirSync(path, { mode: 0o700 }); st = lstatSync(path); }
  // System ancestors may belong to root; writable destination parents must belong to this user.
  if (!st || !st.isDirectory() || st.isSymbolicLink() || (process.platform === "win32" && readSddl(path).reparseTag !== undefined)) throw unsafeDestination(key, path);
};
const privateDirectory = (path: string, key: string): void => {
  const existed = absent(path);
  safeDirectory(path, key, true);
  if (!existed) protectLaneCollectionDirectory(path);
  if (!ownerSafe(path, lstatSync(path))) throw unsafeDestination(key, path);
};
const safeRelative = (path: string): boolean => typeof path === "string" && path.split("/").every(portableComponent)
  && path.split("/")[0]!.toLowerCase() !== MARKER;
const validReceipt = (r: Receipt | null, key: string): boolean => Boolean(r && r.key === key && runValid(r.run)
  && Number.isSafeInteger(r.revision) && r.revision > 0 && /^[a-f0-9]{64}$/.test(r.sha256)
  && (r.files === undefined || (Array.isArray(r.files) && r.files.length <= FILE_LIMITS.files && r.files.every((f) =>
    f && safeRelative(f.path) && safeRelative(f.installed) && typeof f.owned === "boolean" && /^[a-f0-9]{64}$/.test(f.sha256)))));

/** Never descend through a lead link, including when replaying an old placement or pruning a revision. */
const safeParents = (root: string, rel: string): boolean => {
  let dir = root;
  for (const part of rel.split("/").slice(0, -1)) {
    dir = join(dir, part);
    const st = absent(dir);
    if (!st?.isDirectory() || st.isSymbolicLink() || !ownerSafe(dir, st)) return false;
  }
  return true;
};
const fileHash = (path: string, st = absent(path)): string | undefined =>
  st?.isFile() && st.size <= FILE_LIMITS.fileBytes && ownerSafe(path, st) ? hash(boundedRead(path, st.size)) : undefined;
const matches = (root: string, f: Placement): boolean =>
  safeParents(root, f.installed) && fileHash(join(root, f.installed)) === f.sha256;

const readMarker = (marker: string, key: string): Receipt | undefined => {
  const m = absent(marker);
  if (!m?.isFile() || m.nlink !== 1 || m.size > FILE_LIMITS.wireBodyBytes || !ownerSafe(marker, m)) return undefined;
  let receipt: Receipt;
  try { receipt = JSON.parse(boundedRead(marker, m.size).toString("utf8")); } catch { return undefined; }
  return validReceipt(receipt, key) ? receipt : undefined;
};
const receiptAt = (path: string, key: string, verify = true): Receipt | undefined => {
  const st = absent(path);
  if (!st) return undefined;
  if (!st.isDirectory() || st.isSymbolicLink() || !ownerSafe(path, st)) throw unsafeDestination(key, path);
  let receipt = readMarker(join(path, MARKER), key);
  // A lead file occupying the reserved marker name stays put. Use the private journal in that case.
  if (!receipt && basename(path) === key) {
    const tx = join(dirname(path), ".dori-lane-files", key);
    if (safeParents(dirname(path), `.dori-lane-files/${key}/complete.json`)) {
      const saved = readMarker(join(tx, "complete.json"), key);
      if (saved?.privateMarker) receipt = saved;
    }
  }
  if (!receipt) return undefined;
  if (receipt.files) return !verify || receipt.files.every((f) => matches(path, f)) ? receipt : undefined;
  // Legacy snapshots have no per-file hashes. Only infer ownership from a fully verified old tree.
  const tree: { directories: string[]; files: LaneFile[] } = { directories: [], files: [] };
  let total = 0;
  const walk = (dir: string, prefix: string): void => {
    for (const name of readdirSync(dir).sort(compare)) {
      if (!prefix && name === MARKER) continue;
      const file = join(dir, name), rel = prefix ? `${prefix}/${name}` : name, s = lstatSync(file);
      if (s.isSymbolicLink() || !ownerSafe(file, s)) throw unsafeDestination(key, path);
      portablePath(key, rel, true);
      if (s.isDirectory()) {
        tree.directories.push(rel); limit(key, "directories", tree.directories.length, true); walk(file, rel);
      }
      else if (s.isFile() && s.nlink === 1 && s.size <= FILE_LIMITS.fileBytes) {
        limit(key, "files", tree.files.length + 1, true);
        total += s.size;
        if (total > FILE_LIMITS.totalBytes) throw unsafeDestination(key, path);
        const data = boundedRead(file, s.size);
        tree.files.push({ path: rel, bytes: data.length, sha256: hash(data), base64: data.toString("base64") });
      } else throw unsafeDestination(key, path);
    }
  };
  try {
    walk(path, "");
    tree.directories.sort(compare); tree.files.sort((a, b) => compare(a.path, b.path));
    validateLaneTree(key, tree, true);
    return treeDigest(tree) === receipt.sha256 ? { ...receipt, files: tree.files.map(({ path, sha256 }) => ({ path, installed: path, sha256, owned: true })) } : undefined;
  } catch (e) { if (e instanceof LaneFileError) return undefined; throw e; }
};
/** Undefined denotes a legacy output directory without a mapping. Never enumerate a merged directory. */
export const installedLaneFiles = (root: string, key: string): readonly Placement[] | undefined =>
  receiptAt(root, key, false)?.files?.filter((f) => matches(root, f));

/** Callers probe the returned path for existence. A missing mapped file must not resolve to a lead file. */
export const installedLaneFile = (root: string, key: string, path: string): string => {
  const files = installedLaneFiles(root, key);
  if (!files) return join(root, path);
  const file = files.find((f) => f.path === path);
  return file ? join(root, file.installed) : join(dirname(root), ".dori-lane-files", key, "missing", path);
};

const sibling = (path: string, n: number): string => {
  const ext = extname(path);
  return `${path.slice(0, path.length - ext.length)}.lane${n === 1 ? "" : `-${n}`}${ext}`;
};
const planMerge = (root: string, key: string, tree: LaneFileTree, previous: readonly Placement[]): Placement[] => {
  privateDirectory(root, key);
  const reserved = new Set([...tree.directories, ...tree.files.map((f) => f.path)]);
  const parents = new Map<string, string>();
  const underParent = (path: string): string => {
    const parent = parents.get(dirname(path));
    return parent ? `${parent}/${basename(path)}` : path;
  };
  // When a file blocks a parent, put its entire subtree under one sibling instead of following or moving it.
  for (const dir of tree.directories) {
    const base = underParent(dir);
    for (let n = 0; ; n++) {
      const rel = n ? sibling(base, n) : base;
      if (n && reserved.has(rel)) continue;
      const path = join(root, rel);
      try { mkdirSync(path, { mode: 0o700 }); syncDir(dirname(path)); }
      catch (e) { if (codeOf(e) !== "EEXIST") throw e; }
      const st = lstatSync(path);
      if (!st.isDirectory() || st.isSymbolicLink() || !ownerSafe(path, st)) continue;
      parents.set(dir, rel); reserved.add(rel); break;
    }
  }
  return tree.files.map(({ path, sha256 }) => {
    const base = underParent(path);
    for (let n = 0; ; n++) {
      const installed = n ? sibling(base, n) : base;
      if (n && reserved.has(installed)) continue;
      const dest = join(root, installed), st = absent(dest);
      const old = previous.find((f) => f.installed === installed && f.owned);
      const digest = st && fileHash(dest, st);
      const owned = !st || Boolean(old && old.sha256 === digest && st.nlink === 1);
      if (!owned && (n || digest !== sha256)) continue;
      reserved.add(installed);
      return { path, installed, sha256, owned };
    }
  });
};
const removePrivate = (path: string, key: string): void => {
  const st = absent(path);
  if (!st) return;
  if (!st.isDirectory() || st.isSymbolicLink() || !ownerSafe(path, st)) throw unsafeDestination(key, path);
  rmSync(path, { recursive: true });
};
const receiptOf = (key: string, files: LaneOutputFiles): Receipt => ({ key, run: files.run, revision: files.revision, sha256: files.sha256 });
const revalidate = async (key: string, run: LaneFileRun, options: InstallOptions): Promise<void> => {
  const lane = await options.checkCurrent();
  if (!lane || lane.closedAt || lane.fileRun?.id !== run.id || lane.fileRun.requiredReport !== run.requiredReport)
    throw new LaneFileError("LANE_REPORT_STALE", key, "the report belongs to an older lane run; claim done again from the current lane");
};
/** The lock covers transaction replay, active-run checks, and publication. */
const collection = async <T>(stateDir: string, key: string, options: InstallOptions, action: (paths: { target: string; tx: string; next: string; previous: string; intent: string }) => Promise<T>): Promise<T> => {
  validateFileKey(key);
  const target = laneOutputDir(stateDir, key), research = dirname(target), lockDir = join(stateDir, "lane-files");
  try {
    privateDirectory(dirname(resolve(stateDir)), key);
    privateDirectory(lockDir, key);
    const lockPath = join(lockDir, `${key}.lock.sqlite`), lock = absent(lockPath);
    if (lock && (!lock.isFile() || lock.isSymbolicLink() || lock.nlink !== 1 || !ownerSafe(lockPath, lock))) throw unsafeDestination(key, lockPath);
    const unlock = await (options.lock ?? acquireStateLock)(lockPath);
    try {
      privateDirectory(research, key);
      const tx = join(research, ".dori-lane-files", key);
      privateDirectory(dirname(tx), key); privateDirectory(tx, key);
      return await action({ target, tx, next: join(tx, "next"), previous: join(tx, "previous"), intent: join(tx, "intent.json") });
    } finally { unlock(); }
  } catch (e) {
    if (e instanceof LaneFileError) throw e;
    // A busy per-key lock (e.g. a concurrent direct claim) is contention, not an unsafe destination.
    if (e instanceof StateLockError || ["ENOSPC", "EIO", "EBUSY", "EAGAIN"].includes(codeOf(e) ?? "")) {
      // Accepted head-of-line stall: durable journal bytes are retained until this install succeeds.
      throw new LaneFileError("LANE_REPORT_COLLECT_FAILED", key, `cannot install report files in ${JSON.stringify(target)}; fix lead disk space and permissions; the saved report will retry`, true);
    }
    if (["EACCES", "EPERM", "ENOTDIR", "EEXIST"].includes(codeOf(e) ?? "")) throw unsafeDestination(key, target);
    // Anything else is unexpected: propagate unrelabeled so callers retry it as transient.
    throw e;
  }
};

const collectLaneReports = async (stateDir: string, key: string, options: InstallOptions,
  files?: LaneOutputFiles, receipt?: LaneFileReceipt, admit?: () => Promise<void>): Promise<LaneFileReceipt> => {
  if (files) validateLaneOutput(key, files, files.run);
  if (receipt && (!runValid(receipt.run) || !Number.isSafeInteger(receipt.revision) || receipt.revision < 1 || !/^[a-f0-9]{64}$/.test(receipt.sha256))) throw invalidFiles(key, "revision");
  return collection(stateDir, key, options, async (p) => {
    await revalidate(key, (files ?? receipt)!.run, options);
    const step = (s: string): void => options.step?.(s);
    const readControl = <T>(path: string, initial: T): T => {
      const st = absent(path);
      if (!st) return initial;
      if (!st.isFile() || st.isSymbolicLink() || st.nlink !== 1 || !ownerSafe(path, st) || st.size > FILE_LIMITS.wireBodyBytes) throw unsafeDestination(key, path);
      return JSON.parse(boundedRead(path, st.size).toString("utf8")) as T;
    };
    const notesPath = join(p.tx, "migration-notes.json");
    const notes = readControl<CollectionNote[]>(notesPath, []);
    const deliveredPath = join(p.tx, "migration-delivered.json");
    const delivered = readControl<string[]>(deliveredPath, []);
    const deliver = (): void => {
      if (!options.emit) return;
      for (const note of notes) {
        if (delivered.includes(note.id)) continue;
        options.emit(note.id, note.line); step("note-emitted");
        delivered.push(note.id); saveJsonFile(deliveredPath, delivered); step("note-delivered");
      }
    };
    const recordNote = (note: CollectionNote): void => {
      if (!notes.some((n) => n.id === note.id)) { notes.push(note); saveJsonFile(notesPath, notes); step("note-persisted"); }
      deliver();
    };
    const stage = (receipt: Receipt): void => {
      if (!files || !sameReceipt(receipt, receiptOf(key, files))) throw new LaneFileError("LANE_REPORT_RECEIPT_MISSING", key, "the collected report is missing or changed; claim done again through the runner");
      removePrivate(p.next, key);
      mkdirSync(p.next, { mode: 0o700 });
      for (const dir of files.tree.directories) mkdirSync(join(p.next, dir), { mode: 0o700 });
      for (const file of files.tree.files) {
        const path = join(p.next, file.path), fd = openSync(path, "wx", 0o600);
        try { writeFileSync(fd, Buffer.from(file.base64, "base64")); fsyncSync(fd); } finally { closeSync(fd); }
      }
      saveJsonFile(join(p.next, MARKER), receipt);
      for (const dir of [...files.tree.directories].reverse()) syncDir(join(p.next, dir));
      syncDir(p.next); step("staged");
    };
    const loadIntent = (): Intent | undefined => {
      if (!absent(p.intent)) return undefined;
      const st = lstatSync(p.intent);
      if (!st.isFile() || st.isSymbolicLink() || !ownerSafe(p.intent, st)) throw unsafeDestination(key, p.target);
      const i: Intent = JSON.parse(readFileSync(p.intent, "utf8"));
      if (i.key !== key || i.target !== p.target || !validReceipt(i.newReceipt, key) || (i.oldReceipt !== null && !validReceipt(i.oldReceipt, key))
        || (i.migration && (!i.migration.backup.startsWith(`${p.target}.pre-dori-`) || dirname(i.migration.backup) !== dirname(p.target)))) throw unsafeDestination(key, p.target);
      return i;
    };
    const complete = (intent: Intent): void => {
      if (absent(p.previous) && !sameReceipt(receiptAt(p.previous, key), intent.oldReceipt)) throw unsafeDestination(key, p.previous);
      saveJsonFile(join(p.tx, "complete.json"), intent.newReceipt); step("completed");
      removePrivate(p.next, key); removePrivate(p.previous, key);
      unlinkSync(p.intent); syncDir(p.tx);
    };
    const merge = (i: Intent, placements: Placement[]): void => {
      privateDirectory(p.target, key);
      if (absent(p.next)) privateDirectory(p.next, key);
      const previous = i.oldReceipt?.run.id === i.newReceipt.run.id ? i.oldReceipt.files ?? [] : [];
      const persist = (): void => saveJsonFile(p.intent, i);
      const remove = (old: Placement): void => {
        if (!old.owned || !matches(p.target, old)) return;
        const dest = join(p.target, old.installed);
        if (lstatSync(dest).nlink !== 1) return;
        unlinkSync(dest); syncDir(dirname(dest));
      };
      for (const old of previous) if (!placements.some((f) => f.installed === old.installed)) remove(old);
      step("previous-renamed"); // Legacy hook: obsolete files are retired, never the directory.
      step("before-snapshot-rename");
      for (const f of placements) {
        const source = join(p.next, f.path);
        for (;;) {
          if (!safeParents(p.target, f.installed)) throw unsafeDestination(key, p.target);
          const dest = join(p.target, f.installed), st = absent(dest);
          const old = previous.find((o) => o.installed === f.installed && o.owned);
          if (st && fileHash(dest, st) === f.sha256) {
            // A link to the staged inode is our own interrupted publication. Identical lead files stay unowned.
            const staged = absent(source);
            if (f.owned && old?.sha256 !== f.sha256 && staged && (st.dev !== staged.dev || st.ino !== staged.ino)) {
              f.owned = false; persist();
            }
            break;
          }
          if (!safeParents(p.next, f.path) || fileHash(source) !== f.sha256) {
            // A lost stage, or an edit through a still-linked output, needs the original runner payload.
            stage(i.newReceipt);
            if (fileHash(source) !== f.sha256) throw unsafeDestination(key, p.next);
          }
          if (st && old) remove(old);
          if (!f.owned) { f.owned = true; persist(); }
          try {
            linkSync(source, dest);
            syncDir(dirname(dest)); step("file-installed"); break;
          } catch (e) {
            if (codeOf(e) !== "EEXIST") throw e;
            if (fileHash(dest) === f.sha256) continue;
            // A writer won the race. Commit a new free name before publishing any bytes there.
            const base = slashPath(join(dirname(f.installed), basename(f.path)));
            let n = 1;
            do { f.installed = sibling(base, n++); }
            while (placements.some((other) => other !== f && other.installed === f.installed) || absent(join(p.target, f.installed)));
            persist(); step("replanned");
          }
        }
        if (f.installed !== f.path) recordNote({
          id: `lane-report-renamed:${key}:${i.newReceipt.run.id}:${i.newReceipt.revision}:${f.path}`,
          line: `LANE_REPORT_RENAMED ${key}: kept existing ${f.path}; installed the lane's file as ${f.installed}`,
        });
      }
      if (!placements.every((f) => matches(p.target, f))) throw unsafeDestination(key, p.target);
      const marker = join(p.target, MARKER);
      if (!absent(marker) || readMarker(marker, key)) saveJsonFile(marker, i.newReceipt);
      else i.newReceipt.privateMarker = true;
      step("snapshot-renamed"); // The mapped receipt is now published.
      complete(i);
    };
    const resume = (i: Intent): void => {
      if (i.newReceipt.files) { merge(i, i.newReceipt.files); return; }
      // Only pre-merge journals can reach the legacy directory swap and migration recovery below.
      // A marker is never enough: every candidate receipt is checked against its actual bytes.
      const final = receiptAt(p.target, key), next = receiptAt(p.next, key), previous = receiptAt(p.previous, key);
      const migration = i.migration;
      if (migration) {
        const original = absent(p.target), backup = absent(migration.backup);
        const identity = (st: Stats | undefined): boolean => Boolean(st && st.isDirectory() && !st.isSymbolicLink() && st.dev === migration.identity.dev && st.ino === migration.identity.ino);
        if (backup && (!identity(backup) || !ownerSafe(migration.backup, backup))) throw unsafeDestination(key, migration.backup);
        if (sameReceipt(final, i.newReceipt) && identity(backup)) { recordNote(migration.note); complete(i); return; }
        if (!sameReceipt(next, i.newReceipt)) {
          if (!identity(backup) || original) throw unsafeDestination(key, p.target);
          stage(i.newReceipt);
        }
        if (original) {
          if (!identity(original) || backup) throw unsafeDestination(key, p.target);
          step("before-migration-rename");
          if (absent(migration.backup)) throw unsafeDestination(key, migration.backup);
          renameSync(p.target, migration.backup); syncDir(dirname(p.target)); step("migration-renamed");
        } else if (!identity(backup)) throw unsafeDestination(key, p.target);
        recordNote(migration.note);
      } else {
        if (sameReceipt(final, i.newReceipt)) { complete(i); return; }
        if (sameReceipt(final, i.oldReceipt) && sameReceipt(next, i.newReceipt) && !absent(p.previous)) {
          renameSync(p.target, p.previous); syncDir(dirname(p.target)); step("previous-renamed");
        } else if (!absent(p.target) && sameReceipt(previous, i.oldReceipt) && !next) {
          renameSync(p.previous, p.target); removePrivate(p.next, key); unlinkSync(p.intent); return;
        } else if (absent(p.target) || !sameReceipt(next, i.newReceipt)
          || (i.oldReceipt ? !sameReceipt(previous, i.oldReceipt) : Boolean(absent(p.previous)))) throw unsafeDestination(key, p.target);
      }
      step("before-snapshot-rename");
      renameSync(p.next, p.target); syncDir(dirname(p.target)); step("snapshot-renamed");
      complete(i);
    };
    const intent = loadIntent();
    if (intent) resume(intent);
    else if (absent(p.previous)) throw unsafeDestination(key, p.previous);
    if (!files) {
      const installed = receiptAt(p.target, key);
      if (!installed || installed.run.id !== receipt!.run.id || installed.run.requiredReport !== receipt!.run.requiredReport
        || installed.revision < receipt!.revision || (installed.revision === receipt!.revision && installed.sha256 !== receipt!.sha256))
        throw new LaneFileError("LANE_REPORT_RECEIPT_MISSING", key, "the collected report is missing or changed; claim done again through the runner");
      deliver();
      await revalidate(key, receipt!.run, options);
      await admit?.();
      return { run: installed.run, revision: installed.revision, sha256: installed.sha256 };
    }
    await revalidate(key, files.run, options);
    const existing = receiptAt(p.target, key, false), proposed = receiptOf(key, files);
    if (existing?.run.id === files.run.id) {
      if (existing.revision === files.revision && existing.sha256 !== files.sha256) throw invalidFiles(key, "digest");
      if (existing.revision > files.revision || (existing.revision === files.revision && receiptAt(p.target, key))) {
        deliver(); return { run: existing.run, revision: existing.revision, sha256: existing.sha256 };
      }
    }
    stage(proposed);
    // A target marker alone must not give us permission to remove a lead file.
    const saved = readMarker(join(p.tx, "complete.json"), key);
    const previous = existing && saved && sameReceipt(existing, saved) ? saved.files ?? existing.files : undefined;
    const oldReceipt = existing && previous ? { ...existing, files: previous } : null;
    const placements = planMerge(p.target, key, files.tree, oldReceipt?.run.id === files.run.id ? previous ?? [] : []);
    const nextIntent: Intent = { key, target: p.target, oldReceipt, newReceipt: { ...proposed, files: placements } };
    saveJsonFile(p.intent, nextIntent); step("intent-written");
    resume(nextIntent);
    deliver();
    return { run: files.run, revision: files.revision, sha256: files.sha256 };
  });
};

export const installLaneReports = (stateDir: string, key: string, files: LaneOutputFiles, options: InstallOptions): Promise<LaneFileReceipt> =>
  collectLaneReports(stateDir, key, options, files);

/** Admission runs under the same per-key lock as receipt verification and transaction recovery. */
export const verifyLaneFileReceipt = async (stateDir: string, key: string, receipt: LaneFileReceipt, options: InstallOptions,
  admit?: () => Promise<void>): Promise<void> => {
  await collectLaneReports(stateDir, key, options, undefined, receipt, admit);
};
