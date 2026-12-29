import { chmodSync, closeSync, constants, existsSync, fstatSync, lstatSync, mkdirSync, openSync, readdirSync, readSync, realpathSync, renameSync, rmSync, writeFileSync, type Stats } from "node:fs";
import { isAbsolute, join, relative, resolve, sep, win32 } from "node:path";
import { bytes, checkLaneFilesBody, compare, fileSize, hash, invalidFiles, LaneFileError, limit, portableComponent, portablePath, totalSize, treeDigest, validateFileKey, validateLaneTree } from "../lane-file-contract.ts";
import { LANE_SKILL_FILE, LANE_SKILL_PATH, laneSkillText } from "../lane-skill.ts";
import { RUNNER_LANE_CLI } from "../launch-footer.ts";
import { ensureRunnerSubdir, writeRunnerFile } from "./fs-safety.ts";
import { currentUserSid, evaluateSddl, readSddl } from "./win-acl.ts";
import type { LaneBriefFiles, LaneFile, LaneFileRun, LaneFileTree, LaneOutputEntry, LaneOutputFiles, LaneOutputList, RunnerEventBodies } from "./protocol.ts";

/** Where the generated footer starts in a brief (launch-footer.ts). */
const FOOTER_MARK = "\n## Lane footer (written by dori launch)";
const validRun = (run: LaneFileRun): boolean =>
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(run.id) && typeof run.requiredReport === "boolean";
export const validateBriefFiles = (key: string, brief: string, files: LaneBriefFiles): void => {
  validateFileKey(key);
  if (!validRun(files.run)) throw invalidFiles(key, "run-id");
  // The generated footer is not part of the raw user-brief budget.
  limit(key, "briefBytes", bytes(brief.split(FOOTER_MARK)[0]!));
  validateLaneTree(key, files.tree, false, true);
  limit(key, "references", files.references.length);
  let end = 0;
  const footer = brief.indexOf(FOOTER_MARK);
  const bodyEnd = footer < 0 ? brief.length : footer;
  const targets = new Set([...files.tree.directories, ...files.tree.files.map((f) => f.path)]);
  for (const ref of files.references) {
    if (!Number.isSafeInteger(ref.start) || !Number.isSafeInteger(ref.end) || ref.start < end || ref.end <= ref.start || ref.end > bodyEnd
      || /[\uDC00-\uDFFF]/.test(brief[ref.start] ?? "") || /[\uD800-\uDBFF]/.test(brief[ref.end - 1] ?? "")) throw invalidFiles(key, "reference-range");
    limit(key, "sourcePathBytes", bytes(brief.slice(ref.start, ref.end)));
    if (!targets.has(ref.target)) throw invalidFiles(key, "reference-target");
    end = ref.end;
  }
};
export const checkManagedReport = (body: RunnerEventBodies["lane.report"]): void => {
  if (!body.files) return;
  const { key, files } = body;
  if (body.kind !== "done") throw invalidFiles(key, "report-kind");
  validateFileKey(key);
  if (!validRun(files.run)) throw invalidFiles(key, "run-id");
  if (!Number.isSafeInteger(files.revision) || files.revision < 1) throw invalidFiles(key, "revision");
  validateLaneTree(key, files.tree, true, true);
  if (treeDigest(files.tree) !== files.sha256) throw invalidFiles(key, "digest");
  limit(key, "reportTextBytes", bytes(body.text), true);
  limit(key, "evidenceBytes", bytes(body.evidence ?? ""), true);
  checkLaneFilesBody(key, body);
};
export const laneFilePaths = (runnerDir: string, key: string) => {
  validateFileKey(key);
  return { input: join(runnerDir, "briefs", `${key}.files`), output: join(runnerDir, "briefs", `${key}.out`), stage: join(runnerDir, "briefs", `${key}.files.next`) };
};
const inside = (root: string, path: string): boolean => {
  const rel = relative(resolve(root), resolve(path));
  return rel === "" || (!isAbsolute(rel) && rel !== ".." && !rel.startsWith(`..${sep}`));
};
/** Remove only a derived child of the real briefs directory; rm unlinks child links rather than following them. */
export const removeLaneTree = (runnerDir: string, path: string): void => {
  const briefs = join(runnerDir, "briefs");
  let st: Stats;
  try { st = lstatSync(briefs); } catch (e) { if ((e as NodeJS.ErrnoException).code === "ENOENT") return; throw e; }
  if (!inside(briefs, path) || resolve(path) === resolve(briefs) || st.isSymbolicLink()
    || realpathSync(briefs) !== resolve(briefs)) throw new Error("unsafe lane cleanup ancestry");
  rmSync(path, { recursive: true, force: true });
};
export const rewriteBrief = (brief: string, files: LaneBriefFiles, input: string, windows = false): string => {
  for (const ref of [...files.references].reverse()) {
    const path = windows ? win32.join(input, ...ref.target.split("/")) : join(input, ...ref.target.split("/"));
    brief = brief.slice(0, ref.start) + path + brief.slice(ref.end);
  }
  return brief;
};
/**
 * Writes the lane skill from this runner's own bundle at `<runnerDir>/lane-skill.md` (0600, atomic; every lane may read
 * it, so it holds nothing secret) and returns the brief with the footer's LANE_SKILL_PATH replaced by that path. Only the
 * footer is rewritten: every file reference sits before it.
 */
const withLaneSkill = (runnerDir: string, brief: string): string => {
  const path = join(runnerDir, LANE_SKILL_FILE);
  writeRunnerFile(path, laneSkillText());
  const footer = brief.indexOf(FOOTER_MARK);
  return footer < 0 ? brief : brief.slice(0, footer) + brief.slice(footer).replace(LANE_SKILL_PATH, path);
};
/**
 * Validate completely, stage privately, install all inputs, and publish the rewritten brief last. A conversation lane
 * (`conversation` "c") also gets the lane skill its footer points at, written before the brief and the lane's sandbox.
 */
export const prepareInput = (runnerDir: string, key: string, brief: string, files: LaneBriefFiles, retainOutput: boolean, conversation?: "c"): void => {
  validateBriefFiles(key, brief, files);
  const paths = laneFilePaths(runnerDir, key);
  ensureRunnerSubdir(runnerDir, "briefs");
  try {
    removeLaneTree(runnerDir, paths.stage);
    mkdirSync(paths.stage, { mode: 0o700 });
    for (const dir of files.tree.directories) mkdirSync(join(paths.stage, dir), { mode: 0o700 });
    for (const f of files.tree.files) writeFileSync(join(paths.stage, f.path), Buffer.from(f.base64, "base64"), { flag: "wx", mode: 0o600 });
    removeLaneTree(runnerDir, paths.input);
    renameSync(paths.stage, paths.input);
    if (!retainOutput) removeLaneTree(runnerDir, paths.output);
    ensureRunnerSubdir(runnerDir, join("briefs", `${key}.out`));
    const rewritten = rewriteBrief(brief, files, paths.input);
    writeRunnerFile(join(runnerDir, "briefs", `${key}.md`), conversation === "c" ? withLaneSkill(runnerDir, rewritten) : rewritten);
  } catch (error) {
    removeLaneTree(runnerDir, paths.stage);
    throw new LaneFileError("LANE_FILES_WRITE_FAILED", key, "cannot prepare the runner brief and attachment directories; fix runner disk space and permissions, then retry");
  }
};

/**
 * Adds a lead's tree to a running lane's input directory under the next free `a<NNNN>` group and returns that group's
 * path. The directory is written in place, never replaced: a Linux lane sandbox binds it by inode at start, so a renamed
 * replacement would stay invisible to the lane. The combined input keeps the launch caps, except for the files its
 * owner attaches over the lane's life (`owner`), where each tree keeps them alone.
 */
export const addInput = (runnerDir: string, key: string, tree: LaneFileTree, owner = false): string => {
  validateFileKey(key);
  validateLaneTree(key, tree, false, true);
  const paths = laneFilePaths(runnerDir, key);
  let st: Stats;
  try { st = lstatSync(paths.input); } catch {
    throw new LaneFileError("LANE_ATTACH_NO_INPUT", key, `the lane has no attachment directory ${JSON.stringify(paths.input)}; relaunch it from the lead`);
  }
  if (!st.isDirectory() || st.isSymbolicLink() || realpathSync(paths.input) !== resolve(paths.input)) {
    throw new LaneFileError("LANE_ATTACH_NO_INPUT", key, `the attachment directory ${JSON.stringify(paths.input)} is not a plain directory; relaunch the lane from the lead`);
  }
  let files = 0, directories = 0, total = 0;
  const count = (dir: string): void => {
    for (const name of readdirSync(dir)) {
      const path = join(dir, name), s = lstatSync(path);
      if (s.isDirectory() && !s.isSymbolicLink()) { directories++; count(path); } else { files++; total += s.size; }
    }
  };
  if (!owner) count(paths.input);
  limit(key, "files", files + tree.files.length);
  limit(key, "directories", directories + tree.directories.length + 1);
  totalSize(key, tree.files.reduce((n, f) => n + f.bytes, total), false);
  const taken = new Set(readdirSync(paths.input).map((name) => name.toLowerCase()));
  let n = 1;
  while (taken.has(`a${String(n).padStart(4, "0")}`)) n++;
  const group = join(paths.input, `a${String(n).padStart(4, "0")}`);
  try {
    removeLaneTree(runnerDir, paths.stage);
    mkdirSync(paths.stage, { mode: 0o700 });
    for (const dir of tree.directories) mkdirSync(join(paths.stage, dir), { mode: 0o700 });
    for (const f of tree.files) writeFileSync(join(paths.stage, f.path), Buffer.from(f.base64, "base64"), { flag: "wx", mode: 0o600 });
    renameSync(paths.stage, group);
  } catch {
    removeLaneTree(runnerDir, paths.stage);
    throw new LaneFileError("LANE_FILES_WRITE_FAILED", key, "cannot add the files to the lane's attachment directory; fix runner disk space and permissions, then retry");
  }
  return group;
};

export type FileReaders = {
  lstat: typeof lstatSync; readdir: (path: string) => string[]; realpath: (path: string) => string;
  open: (path: string, flags: number) => number; stat: (fd: number) => Stats;
  read: (fd: number, buffer: Buffer, offset: number, length: number, position: number) => number;
  close: (fd: number) => void; acl: typeof readSddl; userSid: () => string;
};
const readers: FileReaders = { lstat: lstatSync, readdir: (p) => readdirSync(p), realpath: realpathSync, open: openSync, stat: fstatSync, read: readSync, close: closeSync, acl: readSddl, userSid: currentUserSid };
const same = (a: Stats, b: Stats): boolean => a.dev === b.dev && a.ino === b.ino && a.size === b.size && a.mtimeMs === b.mtimeMs && a.ctimeMs === b.ctimeMs && a.mode === b.mode && a.nlink === b.nlink;
/** The checked reads of lane `key`'s output folder `root`: only the lane's own plain files are followed or opened. */
const outputAccess = (root: string, key: string, io: FileReaders, platform: NodeJS.Platform) => {
  const changed = (): never => { throw new LaneFileError("LANE_REPORT_CHANGED", key, "DORI_LANE_OUT changed while being read; finish writing report files and claim done again"); };
  const unsafe = (path: string, reason: string): never => { throw new LaneFileError("LANE_REPORT_UNSAFE", key, `output ${JSON.stringify(path)} is unsafe (${reason}); replace it with a regular file or directory without links and claim done again`); };
  const inspect = (path: string): Stats => {
    const st = io.lstat(path);
    if (st.isSymbolicLink()) unsafe(path, "symlink");
    if (platform === "win32") {
      const acl = io.acl(path);
      if (acl.reparseTag !== undefined) unsafe(path, "reparse-point");
      if (evaluateSddl(acl.sddl, io.userSid())) unsafe(path, "owner-or-acl");
    } else if (typeof process.getuid === "function" && st.uid !== process.getuid()) unsafe(path, "owner-or-acl");
    if (!st.isDirectory() && !st.isFile()) unsafe(path, "special-file");
    if (st.isFile() && st.nlink > 1) unsafe(path, "hard-link");
    if (!inside(root, io.realpath(path))) unsafe(path, "outside-root");
    return st;
  };
  /** The bytes of the regular file `path`, which `inspect` answered `st` for. */
  const read = (path: string, st: Stats): Buffer => {
    const fd = io.open(path, constants.O_RDONLY | (platform === "win32" ? 0 : constants.O_NOFOLLOW));
    try {
      if (!same(st, io.stat(fd))) changed();
      const buf = Buffer.alloc(st.size + 1);
      let n = 0, count: number;
      while (n < buf.length && (count = io.read(fd, buf, n, buf.length - n, n)) > 0) n += count;
      if (n !== st.size || !same(st, io.stat(fd)) || !same(st, inspect(path))) changed();
      return buf.subarray(0, n);
    } finally { io.close(fd); }
  };
  return { changed, unsafe, inspect, read };
};
const laneFile = (path: string, data: Buffer): LaneFile => ({ path, bytes: data.length, sha256: hash(data), base64: data.toString("base64") });

/** The most files one listing of an output folder names, and the most entries it looks at. */
export const OUTPUT_LIST_MAX = 500;
const OUTPUT_ENTRIES_MAX = 5_000;
/**
 * Lists the files of lane `key`'s output folder, those at its top first, without dot files and dot folders. Unlike a
 * snapshot it needs no record of the lane, so it answers for a closed one, and a file that cannot be taken holds up no
 * other: it is listed with its size, or as `unsafe` when it is a link or not the lane's own. `more` says that files
 * were left out of the list. A lane without the folder has no files.
 */
export const listOutput = (runnerDir: string, key: string): LaneOutputList => {
  const root = laneFilePaths(runnerDir, key).output;
  if (!existsSync(root)) return { files: [], more: false };
  const { inspect } = outputAccess(root, key, readers, process.platform);
  inspect(root);
  const files: LaneOutputEntry[] = [];
  const folders = [""];
  let seen = 0;
  for (const folder of folders) {
    for (const name of readdirSync(join(root, folder)).filter((n) => !n.startsWith(".")).sort(compare)) {
      if (files.length >= OUTPUT_LIST_MAX || ++seen > OUTPUT_ENTRIES_MAX) return { files, more: true };
      const path = folder ? `${folder}/${name}` : name;
      let st: Stats;
      try { st = inspect(join(root, path)); } catch (e) {
        if (!(e instanceof LaneFileError)) throw e;
        files.push({ path, bytes: 0, unsafe: true });
        continue;
      }
      if (st.isDirectory()) folders.push(path);
      else files.push({ path, bytes: st.size });
    }
  }
  return { files, more: false };
};
/** Reads file `path` of lane `key`'s output folder, as `listOutput` named it. */
export const readOutput = (runnerDir: string, key: string, path: string): LaneFile => {
  const root = laneFilePaths(runnerDir, key).output;
  const { inspect, read, unsafe } = outputAccess(root, key, readers, process.platform);
  const parts = path.split("/");
  if (parts.some((part) => part === "" || part.startsWith("."))) unsafe(path, "unsafe-name");
  // Every folder on the way is checked too, so no link among them leads elsewhere.
  for (let i = 0; i < parts.length; i++) inspect(join(root, ...parts.slice(0, i)));
  const file = join(root, ...parts), st = inspect(file);
  if (!st.isFile()) unsafe(path, "special-file");
  fileSize(key, path, st.size, true);
  return laneFile(path, read(file, st));
};
/** A bounded synchronous snapshot; capture/revision persistence and enqueue share the socket's critical section. */
export const captureOutput = (runnerDir: string, key: string, run: LaneFileRun, remote = false, injected: Partial<FileReaders> = {}, platform: NodeJS.Platform = process.platform): LaneFileTree => {
  const io = { ...readers, ...injected };
  const root = laneFilePaths(runnerDir, key).output;
  const { changed, unsafe, inspect, read } = outputAccess(root, key, io, platform);
  const directories: string[] = [];
  const files: LaneFile[] = [];
  const folded = new Set<string>();
  let total = 0;
  const walk = (dir: string, rel: string): void => {
    const before = inspect(dir);
    if (!before.isDirectory()) unsafe(dir, "special-file");
    const names = io.readdir(dir).sort(compare);
    for (const name of names) {
      const path = join(dir, name), target = rel ? `${rel}/${name}` : name;
      if (!portableComponent(name) || (!rel && name.toLowerCase() === ".dori-lane-files.json")) unsafe(path, "unsafe-name");
      portablePath(key, target, true);
      const nameKey = target.toUpperCase().toLowerCase();
      if (folded.has(nameKey)) unsafe(path, "case-collision");
      folded.add(nameKey);
      const st = inspect(path);
      if (st.isDirectory()) {
        directories.push(target); limit(key, "directories", directories.length, true);
        walk(path, target);
      } else {
        limit(key, "files", files.length + 1, true);
        fileSize(key, path, st.size, true);
        totalSize(key, total + st.size, true);
        const data = read(path, st);
        total += data.length;
        files.push(laneFile(target, data));
      }
    }
    if (!same(before, inspect(dir)) || JSON.stringify(names) !== JSON.stringify(io.readdir(dir).sort(compare))) changed();
  };
  try {
    // Check the private control ancestry without auditing untrusted output children.
    for (const path of [runnerDir, join(runnerDir, "briefs")]) {
      const st = io.lstat(path);
      if (!st.isDirectory() || st.isSymbolicLink() || platform === "win32" && io.acl(path).reparseTag !== undefined) unsafe(path, "symlink");
    }
    let rootStat = inspect(root);
    if (!rootStat.isDirectory()) unsafe(root, "special-file");
    if (platform !== "win32" && (rootStat.mode & 0o777) !== 0o700) {
      // The lane owns its output root and may have loosened it; inspect() verified it is ours and not a link.
      chmodSync(root, 0o700);
      rootStat = io.lstat(root);
      if ((rootStat.mode & 0o777) !== 0o700) unsafe(root, "owner-or-acl");
    }
    walk(root, "");
    directories.sort(compare); files.sort((a, b) => compare(a.path, b.path));
    const tree = { directories, files };
    validateLaneTree(key, tree, true, true);
    if (run.requiredReport && files.length === 0) throw new LaneFileError("LANE_REPORT_REQUIRED", key,
      `DORI_LANE_OUT is empty; write your report to ${JSON.stringify(join(root, "report.md"))}, then run ${remote ? RUNNER_LANE_CLI : "dori"} report ${key} done --text "<one line>" --evidence "<summary>"`);
    return tree;
  } catch (error) {
    if (error instanceof LaneFileError) throw error;
    throw new LaneFileError("LANE_REPORT_READ_FAILED", key, `cannot read output ${JSON.stringify(root)}; make it readable in DORI_LANE_OUT and claim done again`);
  }
};
