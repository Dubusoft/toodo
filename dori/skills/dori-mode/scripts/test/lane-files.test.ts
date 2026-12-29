import { afterEach, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { existsSync, linkSync, lstatSync, mkdirSync, readFileSync, readdirSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { prepareLeadLaneBrief } from "../src/launch.ts";
import { laneNotAdoptedFile, laneReportFile } from "../src/lane-files.ts";
import { laneFollowUps, laneOutputFiles, laneTaskFiles } from "../src/lane-toodo.ts";
import { checkLaneReportText, installLaneReports, LEAD_ATTACHMENT_ROOTS, missingLaneFiles, prepareLaneAttachment, prepareLaneBrief, protectLaneCollectionDirectory, scanBriefPaths, validateLaneOutput, verifyLaneFileReceipt, writeLaneAttachmentPin } from "../src/lane-files.ts";
import { checkLaneFilesBody, FILE_LIMITS, LaneFileError, treeDigest, validateLaneTree } from "../src/lane-file-contract.ts";
import { rewriteBrief, validateBriefFiles } from "../src/runner/lane-files.ts";
import { StateLockError, tryStateLock } from "../src/state-lock.ts";
import type { Lane } from "../src/registry.ts";
import type { LaneFile, LaneOutputFiles } from "../src/runner/protocol.ts";
import { depsFor, fakeClock, newWorld, withState } from "./fakes.ts";

const cleanup: (() => void)[] = [];
afterEach(() => { for (const f of cleanup.splice(0).reverse()) f(); });
const run = { id: "00000000-0000-4000-8000-000000000001", requiredReport: false };
const file = (path: string, data: Buffer | string = "report"): LaneFile => {
  const b = Buffer.from(data);
  return { path, bytes: b.length, base64: b.toString("base64"), sha256: createHash("sha256").update(b).digest("hex") };
};
const output = (files = [file("report.md")], revision = 1, directories: string[] = []): LaneOutputFiles => {
  const tree = { directories, files };
  return { run, revision, tree, sha256: treeDigest(tree) };
};
const fixture = () => {
  const s = withState(); cleanup.push(s.done);
  const stateDir = join(s.dir, "state"), research = join(s.dir, "research");
  mkdirSync(stateDir, { mode: 0o700 }); mkdirSync(research, { mode: 0o700 });
  const lane: Lane = { key: "lane-a", title: "a", thread: "none", brief: join(stateDir, "brief.md"), done: 'command ["true"]', openedAt: "2026-11-09T00:00:00Z", fileRun: run };
  const notes = new Map<string, string>();
  const options = { now: () => Date.parse("2026-11-09T05:54:37Z"), checkCurrent: async () => lane,
    emit: (id: string, line: string) => { notes.set(id, line); } };
  return { ...s, stateDir, research, lane, notes, options, target: join(research, lane.key) };
};

test("scanner pins delimiters, spaces, citations, UTF-16 and foreign/URI exclusions", () => {
  const text = '😀 /a:12 /ab#L2-L4, "/space path:4" `/back tick#L3` </angle space> (/p) [/b] {/c}; x=/d x: /e https://host/no file:/url C:\\foreign \\\\server\\share ~/no $HOME/no relative/no';
  const found = scanBriefPaths(text, "linux", "/home/lead");
  expect(found.map((x) => x.path)).toEqual(["/a", "/ab", "/space path", "/back tick", "/angle space", "/p", "/b", "/c", "/d", "/e", "/home/lead/no"]);
  for (const x of found) expect(text.slice(x.start, x.end)).toBe(x.home ? "~/no" : x.path);
  expect(scanBriefPaths("`~/.dori/research/k/report.md` (~/x:3)", "linux", "/h")).toEqual([
    { start: 1, end: 29, path: "/h/.dori/research/k/report.md", home: true }, { start: 32, end: 35, path: "/h/x", home: true }]);
  expect(found[0]!.start).toBe(3);
  expect(scanBriefPaths("C:\\a:12 C:/b#L3 /foreign //server/share", "win32").map((x) => x.path)).toEqual(["C:\\a", "C:/b"]);
  expect(scanBriefPaths('/yes\n## Lane footer (written by dori launch)\n/no')).toEqual([{ path: "/yes", start: 0, end: 4 }]);
  expect(scanBriefPaths("(/x), /y.!? '/z.!?'")).toHaveLength(3);
  expect(scanBriefPaths('https://host?q="/inside" file:"/also-inside" (https://host< /no >)')).toEqual([]);
  for (const delimiter of ["", " ", "\n", "(", "[", "{", "=", ": "]) {
    expect(scanBriefPaths(`${delimiter}/a:12:9;`)).toEqual([{ start: delimiter.length, end: delimiter.length + 2, path: "/a" }]);
  }
});

test("word apostrophes and non-path quote/code spans do not hide in-root paths", () => {
  const p = "/data/dori/research/k/a.md";
  for (const text of [`Don't skip ${p} and don't forget.`, `Run \`cat ${p}\` first.`, `the lane's notes are in ${p}, it's fine`, `See ${p}`]) {
    const found = scanBriefPaths(text, "linux");
    expect(found.map((x) => x.path)).toEqual([p]);
    expect(text.slice(found[0]!.start, found[0]!.end)).toBe(p);
  }
  expect(scanBriefPaths(`"a" "/p q" 'x ${p}'`, "linux").map((x) => x.path)).toEqual(["/p q", p]);
});

test("an unquoted bracket class stays in the path without consuming its closing Markdown delimiter", () => {
  const path = "/x/ap-[12]/r.md", brief = `Read [${path}]`;
  expect(scanBriefPaths(brief, "linux")).toEqual([{ path, start: 6, end: 6 + path.length }]);
});

test("a ~/ reference under an attachment root ships like an absolute one; any other ~/ path stays ordinary text", () => {
  const f = fixture(), home = dirname(f.stateDir);
  mkdirSync(join(f.research, "prior"));
  writeFileSync(join(f.research, "prior", "report.md"), "evidence");
  const briefText = "Basis: `~/research/prior/report.md`; also ~/research/gone.md and ~/.zshrc on the lane machine.";
  const prepared = prepareLaneBrief({ key: "lane-a", stateDir: f.stateDir, briefText, requiredReport: false, runId: run.id, home });
  expect(prepared.files.tree.files).toEqual([file("r0000/report.md", "evidence")]);
  expect(prepared.files.references.map((r) => [briefText.slice(r.start, r.end), r.target])).toEqual([["~/research/prior/report.md", "r0000/report.md"]]);
  expect(prepared.notes).toEqual([`LANE_FILE_NOT_SHIPPED lane-a: ${JSON.stringify(join(f.research, "gone.md"))} does not exist (no ${JSON.stringify(join(f.research, "gone.md"))}) and stays literal`]);
  expect(missingLaneFiles(f.stateDir, briefText.replaceAll("~/", `${home}/`))).toEqual([join(f.research, "gone.md")]);
});

const notAttached = (path: string): string => `LANE_FILE_NOT_SHIPPED lane-a: ${JSON.stringify(path)} was not attached at launch and stays literal`;

test("only missing literal paths hold a launch, even when a glob has no matches", () => {
  const f = fixture(), missing = join(f.research, "missing.md");
  writeFileSync(join(f.research, "ap-937-1"), "evidence");
  const briefText = `Read ${join(f.research, "ap-937-*")} and ${join(f.research, "ap-99?-x")} and ${missing}`;
  expect(missingLaneFiles(f.stateDir, briefText)).toEqual([missing]);
});

test("glob attachments preserve the pattern and stage matching files and directories in one runner group", () => {
  const f = fixture(), home = dirname(f.stateDir);
  const dir = join(f.research, "ap-937-1"), single = join(f.research, "ap-937-2.md"), literal = join(f.research, "literal.md");
  mkdirSync(dir); writeFileSync(join(dir, "report.md"), "report"); writeFileSync(single, "single"); writeFileSync(literal, "literal");
  const briefText = `Read \`~/research/ap-937-*\`, then ${literal}, then ~/research/ap-937-[12]/report.md.`;
  const prepared = prepareLaneBrief({ key: f.lane.key, stateDir: f.stateDir, briefText, requiredReport: false, home });
  expect(prepared.files.tree).toEqual({
    directories: ["r0000", "r0001", "r0001/ap-937-1", "r0002", "r0002/ap-937-1"],
    files: [file("r0000/literal.md", "literal"), file("r0001/ap-937-1/report.md"),
      file("r0001/ap-937-2.md", "single"), file("r0002/ap-937-1/report.md")],
  });
  expect(prepared.notes).toEqual([]);
  expect(prepared.sources).toEqual([literal, dir, single, join(dir, "report.md")].map((p) => realpathSync(p)));
  expect(() => validateBriefFiles(f.lane.key, briefText, prepared.files)).not.toThrow();
  const input = join(f.dir, "input");
  expect(rewriteBrief(briefText, prepared.files, input)).toBe(
    `Read \`${join(input, "r0001", "ap-937-*")}\`, then ${join(input, "r0000", "literal.md")}, ` +
    `then ${join(input, "r0002", "ap-937-[12]", "report.md")}.`,
  );
});

test("a glob without matches warns with its original spelling and leaves no reference", () => {
  const f = fixture(), path = "~/research/ap-999-*", briefText = `Read \`${path}\`.`;
  const prepared = prepareLaneBrief({ key: f.lane.key, stateDir: f.stateDir, briefText, requiredReport: false, home: f.dir });
  expect(prepared.notes).toEqual([`LANE_FILE_NOT_SHIPPED lane-a: "${path}" matches no file and stays literal`]);
  expect(prepared.files.tree).toEqual({ directories: [], files: [] });
  expect(prepared.files.references).toEqual([]);
});

test("a glob rolls back its whole group on a soft cap and recovery ships only pinned matches", () => {
  const f = fixture(), path = join(f.research, "part-*");
  const small = join(f.research, "part-1"), big = join(f.research, "part-2");
  writeFileSync(small, "small"); writeFileSync(big, Buffer.alloc(FILE_LIMITS.fileBytes + 1));
  const options = { key: f.lane.key, stateDir: f.stateDir, briefText: path, requiredReport: false };
  const fresh = prepareLaneBrief(options);
  expect(fresh.files.tree).toEqual({ directories: [], files: [] });
  expect(fresh.files.references).toEqual([]);
  expect(fresh.sources).toEqual([]);
  expect(fresh.skipped).toEqual([path]);
  expect(fresh.notes[0]).toContain("was not attached");
  const recovered = prepareLaneBrief({ ...options, allowed: [realpathSync(small)] });
  expect(recovered.files.tree.files).toEqual([file("r0000/part-1", "small")]);
  expect(recovered.notes).toEqual([]);
});

test("recovery ships only what the launch pinned, whatever the lane later writes into its own brief", async () => {
  const f = fixture(), deps = depsFor(newWorld(), fakeClock(0), f.stateDir);
  const mine = join(f.research, "mine"), other = join(f.research, "other");
  mkdirSync(mine); mkdirSync(other);
  writeFileSync(join(mine, "a.md"), "mine"); writeFileSync(join(other, "secret.md"), "secret");
  writeFileSync(f.lane.brief, `read ${join(mine, "a.md")}`);
  const launched = await prepareLeadLaneBrief(deps, f.lane, run.id);
  expect(launched.sources).toEqual([realpathSync(join(mine, "a.md"))]);
  writeLaneAttachmentPin(f.stateDir, f.lane.key, launched.sources);
  // stateDir is read-write inside a local sandbox: the lane names another lane's research and the whole root.
  writeFileSync(f.lane.brief, `read ${join(mine, "a.md")} and ${join(other, "secret.md")} and ${f.research}`);
  const recovered = await prepareLeadLaneBrief(deps, f.lane, run.id, true);
  expect(recovered.files.tree.files).toEqual([file("r0000/a.md", "mine")]);
  expect(recovered.notes).toEqual([notAttached(join(other, "secret.md")), notAttached(f.research)]);
});

test("the lead brief's footer names the worktree root its machine's runner reported, and none when it reported none", async () => {
  const f = fixture(), deps = depsFor(newWorld(), fakeClock(0), f.stateDir, { worktreeRoot: "" });
  writeFileSync(f.lane.brief, "do it");
  const labels: string[] = [];
  const reported = await prepareLeadLaneBrief({ ...deps, runnerWorktreeRoot: (label) => { labels.push(label); return "/srv/wt"; } }, f.lane, run.id);
  expect(labels).toEqual(["local"]);
  expect(reported.briefText).toContain(`- Create every git worktree this lane needs under /srv/wt, as /srv/wt/<repo name>-${f.lane.key} `);
  expect((await prepareLeadLaneBrief(deps, f.lane, run.id)).briefText).not.toContain("Create every git worktree");
});

test("a lane with no launch pin recovers without attachments and without re-reading its declarations", async () => {
  const f = fixture(), deps = depsFor(newWorld(), fakeClock(0), f.stateDir), briefs = join(f.stateDir, "briefs");
  mkdirSync(briefs); writeFileSync(join(briefs, "big"), Buffer.alloc(FILE_LIMITS.fileBytes + 1)); symlinkSync("/etc", join(briefs, "link"));
  writeFileSync(f.lane.brief, `see ${briefs}\n- Deliverable:\ndeliverable: report`);
  const legacy = await prepareLeadLaneBrief(deps, { ...f.lane, fileRun: undefined }, run.id, true);
  expect(legacy.files.tree).toEqual({ directories: [], files: [] });
  expect(legacy.files.run.requiredReport).toBe(false);
  expect(legacy.notes).toEqual([notAttached(briefs)]);
  expect((await prepareLeadLaneBrief(deps, { ...f.lane, fileRun: { ...run, requiredReport: true } }, run.id, true)).files.run.requiredReport).toBe(true);
});

test("an attachment over a cap stays literal with a note to the lead and the lane, at launch and on recovery, and the rest still ships", async () => {
  const f = fixture(), deps = depsFor(newWorld(), fakeClock(0), f.stateDir), data = join(f.research, "data.md"), kept = join(f.research, "kept.md");
  writeFileSync(data, "small"); writeFileSync(kept, "kept"); writeFileSync(f.lane.brief, `use ${data} and ${kept}`);
  writeLaneAttachmentPin(f.stateDir, f.lane.key, [realpathSync(data), realpathSync(kept)]);
  writeFileSync(data, Buffer.alloc(FILE_LIMITS.fileBytes + 1));
  const skipped = `LANE_FILE_NOT_SHIPPED lane-a: ${JSON.stringify(data)} was not attached (attachment ${JSON.stringify(realpathSync(data))} is ${FILE_LIMITS.fileBytes + 1} bytes) and stays literal`;
  for (const existing of [true, false]) {
    const prepared = await prepareLeadLaneBrief(deps, f.lane, run.id, existing);
    expect(prepared.files.tree.files).toEqual([file("r0001/kept.md", "kept")]);
    expect(prepared.notes).toEqual([skipped]);
    expect(prepared.sources).toEqual([realpathSync(kept)]);
    expect(prepared.briefText).toEndWith(`- Not attached at launch because they exceed the lane file caps, so they stay literal: ${JSON.stringify(data)}. Ask the lead to attach the parts you need (\`dori attach\`) instead of working without them.\n`);
  }
});

test("a directory over the file count cap stays literal instead of failing the launch, and a root or placeholder path never ships a directory", () => {
  const f = fixture(), home = dirname(f.stateDir), many = join(f.research, "many"), small = join(f.research, "small.md");
  mkdirSync(many); for (let i = 0; i <= FILE_LIMITS.files; i++) writeFileSync(join(many, `f${String(i).padStart(3, "0")}`), "x");
  writeFileSync(small, "small");
  const prepared = prepareLaneBrief({ key: "lane-a", stateDir: f.stateDir, briefText: `${many} ${small}`, requiredReport: false, runId: run.id });
  expect(prepared.files.tree).toEqual({ directories: ["r0001"], files: [file("r0001/small.md", "small")] });
  expect(prepared.skipped).toEqual([many]);
  expect(prepared.notes).toEqual([`LANE_FILE_NOT_SHIPPED lane-a: ${JSON.stringify(many)} was not attached (files is ${FILE_LIMITS.files + 1}, above ${FILE_LIMITS.files}) and stays literal`]);
  // The Toodo #1857 brief: a `<key>` placeholder once cut the reference down to the research root, every lane's output.
  const briefText = `Hand-offs stay in ~/research/<key>/ for the lead; see ${f.research} and ${join(f.stateDir, "briefs")}/{key}.md.`;
  mkdirSync(join(f.stateDir, "briefs"));
  const root = prepareLaneBrief({ key: "lane-a", stateDir: f.stateDir, briefText, requiredReport: false, runId: run.id, home });
  expect(root.files.tree).toEqual({ directories: [], files: [] });
  expect(root.notes).toEqual([`LANE_FILE_NOT_SHIPPED lane-a: ${JSON.stringify(f.research)} is an attachment root itself, not a file or directory under it and stays literal`]);
});

test("preparation ships binary and empty directories, deduplicates overlapping references, and preserves lead spelling", () => {
  const f = fixture(), dir = join(f.research, "x"), notes = join(dir, "notes.md");
  mkdirSync(dir); mkdirSync(join(dir, "empty")); writeFileSync(notes, Buffer.from([0, 255, 10]));
  const body = `update ${notes}:12\n"${dir}"\n${notes}`;
  const p = prepareLaneBrief({ key: f.lane.key, stateDir: f.stateDir, briefText: body, requiredReport: false, runId: run.id });
  expect(p.files.tree.directories).toEqual(["r0000", "r0000/x", "r0000/x/empty"]);
  expect(p.files.tree.files).toEqual([file("r0000/x/notes.md", Buffer.from([0, 255, 10]))]);
  expect(p.files.references.map((r) => r.target)).toEqual(["r0000/x/notes.md", "r0000/x", "r0000/x/notes.md"]);
  expect(body.slice(p.files.references[0]!.start, p.files.references[0]!.end)).toBe(notes);
  expect(body.slice(p.files.references[0]!.end)).toStartWith(":12");
});

test("outside-root references remain literal, have one metadata-only note, and missing paths have none", () => {
  const f = fixture(), outside = join(f.dir, "repo");
  mkdirSync(outside); writeFileSync(join(outside, "huge"), Buffer.alloc(FILE_LIMITS.fileBytes + 1));
  let reads = 0;
  const briefText = `${outside} ${outside} ${join(f.dir, "missing")}`;
  const prepared = prepareLaneBrief({ key: f.lane.key, stateDir: f.stateDir, briefText, requiredReport: false,
    readers: { readdir: () => { reads++; throw new Error("outside enumeration"); }, read: () => { reads++; throw new Error("outside read"); } } });
  expect(reads).toBe(0);
  expect(prepared.files.tree).toEqual({ directories: [], files: [] });
  expect(prepared.files.references).toEqual([]);
  expect(prepared.notes).toEqual([`LANE_FILE_NOT_SHIPPED lane-a: ${JSON.stringify(outside)} is outside the attachment roots and stays literal`]);
  const boundary = join(f.dir, "research-other"); mkdirSync(boundary);
  expect(prepareLaneBrief({ key: f.lane.key, stateDir: f.stateDir, briefText: boundary, requiredReport: false }).files.tree.files).toEqual([]);
  const outsideFile = join(f.dir, "file"); writeFileSync(outsideFile, "not read");
  expect(prepareLaneBrief({ key: f.lane.key, stateDir: f.stateDir, briefText: `${outsideFile} ${outsideFile}`, requiredReport: false,
    readers: { read: () => { throw new Error("outside file opened"); } },
  }).notes).toEqual([`LANE_FILE_NOT_SHIPPED lane-a: ${JSON.stringify(outsideFile)} is outside the attachment roots and stays literal`]);
});

test("in-root escaping/dangling links and hard links refuse before reading", () => {
  const f = fixture(), outside = join(f.dir, "outside"), source = join(f.research, "link");
  writeFileSync(outside, "secret"); symlinkSync(outside, source);
  const prepare = () => prepareLaneBrief({ key: f.lane.key, stateDir: f.stateDir, briefText: source, requiredReport: false });
  expect(prepare).toThrow("(symlink)");
  rmSync(source); symlinkSync(join(f.dir, "missing"), source); expect(prepare).toThrow("(symlink)");
  rmSync(source); linkSync(outside, source); expect(prepare).toThrow("(hard-link)");
});

test("bounded readers deterministically detect mutation and enforce exact file/total limits", () => {
  const f = fixture(), source = join(f.research, "data");
  writeFileSync(source, Buffer.alloc(FILE_LIMITS.fileBytes));
  const prepare = (read?: (path: string, n: number) => Buffer) => prepareLaneBrief({ key: f.lane.key, stateDir: f.stateDir, briefText: source, requiredReport: false, ...(read ? { readers: { read } } : {}) });
  expect(prepare().files.tree.files[0]!.bytes).toBe(FILE_LIMITS.fileBytes);
  expect(() => prepare(() => Buffer.alloc(0))).toThrow("LANE_FILE_CHANGED");
  // Diagnostics name the attachment that failed, not the first group.
  const second = join(f.research, "second"); writeFileSync(second, "two");
  const real = realpathSync(second);
  const two = (read: (path: string, n: number) => Buffer) => prepareLaneBrief({ key: f.lane.key, stateDir: f.stateDir, briefText: `${source} ${second}`, requiredReport: false, readers: { read } });
  expect(() => two((path, n) => path === real ? Buffer.alloc(0) : readFileSync(path).subarray(0, n)))
    .toThrow(`LANE_FILE_CHANGED lane-a: attachment ${JSON.stringify(real)} changed while being read; finish writing it and launch again`);
  expect(() => two((path, n) => { if (path === real) throw new Error("EIO"); return readFileSync(path).subarray(0, n); }))
    .toThrow(`LANE_FILE_READ_FAILED lane-a: cannot read attachment ${JSON.stringify(real)}; make it readable or remove its reference and launch again`);
  writeFileSync(source, Buffer.alloc(FILE_LIMITS.fileBytes + 1)); expect(prepare().files.tree.files).toEqual([]);
  validateLaneTree("lane-a", { directories: [], files: [file("a", Buffer.alloc(FILE_LIMITS.fileBytes)), file("b", Buffer.alloc(FILE_LIMITS.totalBytes - FILE_LIMITS.fileBytes))] });
  expect(() => validateLaneTree("lane-a", { directories: [], files: [file("a", Buffer.alloc(FILE_LIMITS.fileBytes)), file("b", Buffer.alloc(FILE_LIMITS.totalBytes - FILE_LIMITS.fileBytes + 1))] })).toThrow("LANE_FILES_TOO_LARGE");
});

test("portable manifest validation rejects names, collision, order, parents, base64, lengths and digests", () => {
  for (const path of ["../x", "/absolute", "C:/drive", "a\\b", "CON.txt", "COM¹", "a.", "a ", "e\u0301", ".dori-lane-files.json"]) {
    expect(() => validateLaneTree("lane-a", { directories: [], files: [file(path)] })).toThrow();
  }
  const bad = [
    { directories: [], files: [file("a"), file("A")] },
    { directories: [], files: [file("b"), file("a")] },
    { directories: [], files: [file("dir/a")] },
    { directories: ["a"], files: [file("a")] },
    { directories: [], files: [{ ...file("a"), base64: "cg" }] },
    { directories: [], files: [{ ...file("a"), bytes: 0 }] },
    { directories: [], files: [{ ...file("a"), sha256: "0".repeat(64) }] },
  ];
  for (const tree of bad) expect(() => validateLaneTree("lane-a", tree)).toThrow();
  for (const n of [64, 65]) {
    const tree = { directories: [], files: Array.from({ length: n }, (_, i) => file(`f${String(i).padStart(3, "0")}`, "")) };
    if (n === 64) validateLaneTree("lane-a", tree); else expect(() => validateLaneTree("lane-a", tree)).toThrow("files is 65");
  }
  expect(() => validateLaneOutput("lane-a", { ...output(), revision: 0 }, run)).toThrow("(revision)");
  expect(() => validateLaneOutput("lane-a", { ...output(), run: { ...run, requiredReport: true } }, run)).toThrow("(run-requirement)");
});

test("research destination derives from both custom and default state roots", () => {
  expect(LEAD_ATTACHMENT_ROOTS("/home/test/.dori/state")).toEqual(["/home/test/.dori/research", "/home/test/.dori/state/briefs"]);
  expect(LEAD_ATTACHMENT_ROOTS("/data/dori/state")).toEqual(["/data/dori/research", "/data/dori/state/briefs"]);
});

test("installation preserves binary identity and prunes prior outputs with monotonic same-run receipts", async () => {
  const f = fixture(), first = output([file("a", Buffer.from([0, 255])), file("b", "")]);
  const receipt = await installLaneReports(f.stateDir, f.lane.key, first, f.options);
  expect(readFileSync(join(f.target, "a"))).toEqual(Buffer.from([0, 255]));
  expect(lstatSync(join(f.target, "a")).mode & 0o777).toBe(0o600);
  await installLaneReports(f.stateDir, f.lane.key, output([file("c")], 2), f.options);
  expect(readdirSync(f.target).sort()).toEqual([".dori-lane-files.json", "c"]);
  await installLaneReports(f.stateDir, f.lane.key, first, f.options);
  expect(existsSync(join(f.target, "c"))).toBe(true);
  await verifyLaneFileReceipt(f.stateDir, f.lane.key, receipt, f.options);
  expect(() => validateLaneOutput(f.lane.key, { ...first, run: { ...run, id: "00000000-0000-4000-8000-000000000002" } }, run)).toThrow("LANE_REPORT_STALE");
  await expect(installLaneReports(f.stateDir, f.lane.key, output([file("different")], 2), f.options)).rejects.toThrow("(digest)");
  writeFileSync(join(f.target, "c"), "modified");
  await expect(verifyLaneFileReceipt(f.stateDir, f.lane.key, receipt, f.options)).rejects.toThrow("LANE_REPORT_RECEIPT_MISSING");
});

test("merges into the existing directory, sharing subfolders without moving lead files or following links", async () => {
  const f = fixture(), folder = join(f.target, "data");
  mkdirSync(folder, { recursive: true });
  const inode = lstatSync(f.target).ino;
  writeFileSync(join(f.target, "prior"), "old");
  writeFileSync(join(folder, "keep"), "original");
  symlinkSync(f.stateDir, join(f.target, "link"));
  const files = output([file("data/new"), file("link/new"), file("prior/new")], 1, ["data", "link", "prior"]);
  await installLaneReports(f.stateDir, f.lane.key, files, f.options);
  expect(lstatSync(f.target).ino).toBe(inode);
  expect(readFileSync(join(f.target, "prior"), "utf8")).toBe("old");
  expect(readFileSync(join(folder, "keep"), "utf8")).toBe("original");
  expect(existsSync(join(f.stateDir, "new"))).toBe(false);
  for (const dir of ["data", "link.lane", "prior.lane"]) expect(readFileSync(join(f.target, dir, "new"), "utf8")).toBe("report");
  expect(f.notes.size).toBe(2);
  expect(readdirSync(f.research).some((x) => x.includes(".pre-dori-"))).toBe(false);
});

test("a late lead write wins and occupied suffixes advance without overwriting", async () => {
  const f = fixture(); mkdirSync(f.target);
  writeFileSync(join(f.target, "report.lane.md"), "prior");
  await installLaneReports(f.stateDir, f.lane.key, output(), { ...f.options, step: (s) => {
    if (s === "intent-written") writeFileSync(join(f.target, "report.md"), "late");
  } });
  expect(readFileSync(join(f.target, "report.md"), "utf8")).toBe("late");
  expect(readFileSync(join(f.target, "report.lane.md"), "utf8")).toBe("prior");
  expect(readFileSync(join(f.target, "report.lane-2.md"), "utf8")).toBe("report");
  expect([...f.notes.values()]).toEqual(["LANE_REPORT_RENAMED lane-a: kept existing report.md; installed the lane's file as report.lane-2.md"]);
});

test("identical lead bytes are reused but never claimed for deletion, even with a conflicting marker", async () => {
  const f = fixture(); mkdirSync(f.target);
  const report = join(f.target, "report.md"), marker = join(f.target, ".dori-lane-files.json");
  writeFileSync(marker, "lead"); writeFileSync(report, "report");
  const inode = lstatSync(report).ino;
  await installLaneReports(f.stateDir, f.lane.key, output(), f.options);
  await verifyLaneFileReceipt(f.stateDir, f.lane.key, output(), f.options);
  await installLaneReports(f.stateDir, f.lane.key, output([], 2), f.options);
  expect(lstatSync(report).ino).toBe(inode);
  expect(readFileSync(marker, "utf8")).toBe("lead");
  expect(f.notes.size).toBe(0);
});

test("revisions replace and prune only unchanged outputs; unrelated lead files never invalidate receipts", async () => {
  const f = fixture(), path = (name: string) => join(f.target, name);
  const first = output(["changed", "edited", "gone", "keep"].map((name) => file(name)));
  await installLaneReports(f.stateDir, f.lane.key, first, f.options);
  writeFileSync(path("lead"), "unrelated");
  await verifyLaneFileReceipt(f.stateDir, f.lane.key, first, f.options);
  for (const name of ["edited", "keep"]) writeFileSync(path(name), "lead edit");
  const next = output([file("changed", "new"), file("edited", "lane")], 2);
  await installLaneReports(f.stateDir, f.lane.key, next, f.options);
  expect(readFileSync(path("changed"), "utf8")).toBe("new");
  expect(readFileSync(path("edited.lane"), "utf8")).toBe("lane");
  expect(existsSync(path("gone"))).toBe(false);
  for (const name of ["edited", "keep"]) expect(readFileSync(path(name), "utf8")).toBe("lead edit");
  writeFileSync(path("edited"), "another lead edit");
  await verifyLaneFileReceipt(f.stateDir, f.lane.key, next, f.options);
  writeFileSync(path("edited.lane"), "tampered");
  await expect(verifyLaneFileReceipt(f.stateDir, f.lane.key, next, f.options)).rejects.toThrow("LANE_REPORT_RECEIPT_MISSING");
  await expect(installLaneReports(f.stateDir, f.lane.key, output([], 2), f.options)).rejects.toThrow("(digest)");
});

for (const point of ["staged", "intent-written", "file-installed", "note-persisted", "note-emitted", "note-delivered", "before-snapshot-rename", "snapshot-renamed", "completed"]) test(`collision resumes after ${point} without a second rename`, async () => {
  const f = fixture(); mkdirSync(f.target); writeFileSync(join(f.target, "report.md"), "old");
  let failed = false;
  await expect(installLaneReports(f.stateDir, f.lane.key, output(), { ...f.options, step: (name) => { if (!failed && name === point) { failed = true; throw new Error("injected crash"); } } })).rejects.toThrow();
  expect(failed).toBe(true);
  await installLaneReports(f.stateDir, f.lane.key, output(), f.options);
  expect(readFileSync(join(f.target, "report.md"), "utf8")).toBe("old");
  expect(readFileSync(join(f.target, "report.lane.md"), "utf8")).toBe("report");
  expect(readdirSync(f.target).sort()).toEqual([".dori-lane-files.json", "report.lane.md", "report.md"]);
  expect(f.notes.size).toBe(1);
});

for (const point of ["staged", "intent-written", "previous-renamed", "before-snapshot-rename", "snapshot-renamed", "completed"]) test(`managed replacement resumes after ${point}`, async () => {
  const f = fixture(); await installLaneReports(f.stateDir, f.lane.key, output(), f.options);
  let failed = false;
  const replacement = output([file("new", "replacement")], 2);
  await expect(installLaneReports(f.stateDir, f.lane.key, replacement, { ...f.options, step: (s) => { if (!failed && s === point) { failed = true; throw new Error("crash"); } } })).rejects.toThrow();
  await installLaneReports(f.stateDir, f.lane.key, replacement, f.options);
  expect(readFileSync(join(f.target, "new"), "utf8")).toBe("replacement");
  expect(existsSync(join(f.target, "report.md"))).toBe(false);
});

test("unsafe destination and ancestry links are permanent and active-run fencing writes nothing", async () => {
  const f = fixture(); symlinkSync(f.stateDir, f.target);
  await expect(installLaneReports(f.stateDir, f.lane.key, output(), f.options)).rejects.toThrow("LANE_REPORT_DESTINATION_UNSAFE");
  rmSync(f.target);
  await expect(installLaneReports(f.stateDir, f.lane.key, output(), { ...f.options, checkCurrent: async () => ({ ...f.lane, closedAt: "closed" }) })).rejects.toThrow("LANE_REPORT_STALE");
  expect(existsSync(f.target)).toBe(false);
});

test("a held per-key lock is transient contention and unexpected failures are not relabeled unsafe", async () => {
  const f = fixture();
  const held = await installLaneReports(f.stateDir, f.lane.key, output(), { ...f.options, lock: async (path) => { throw new StateLockError(`state lock timed out: ${path}`); } })
    .then(() => undefined, (e: unknown) => e);
  expect(held).toBeInstanceOf(LaneFileError);
  expect((held as LaneFileError).code).toBe("LANE_REPORT_COLLECT_FAILED");
  expect((held as LaneFileError).transient).toBe(true);
  expect((held as LaneFileError).message).toBe(`LANE_REPORT_COLLECT_FAILED lane-a: cannot install report files in ${JSON.stringify(f.target)}; fix lead disk space and permissions; the saved report will retry`);
  expect(existsSync(f.target)).toBe(false);
  const boom = new Error("boom");
  await expect(installLaneReports(f.stateDir, f.lane.key, output(), { ...f.options, lock: async () => { throw boom; } })).rejects.toBe(boom);
  const denied = Object.assign(new Error("denied"), { code: "EACCES" });
  await expect(installLaneReports(f.stateDir, f.lane.key, output(), { ...f.options, lock: async () => { throw denied; } })).rejects.toThrow("LANE_REPORT_DESTINATION_UNSAFE");
  await installLaneReports(f.stateDir, f.lane.key, output(), f.options);
  expect(readFileSync(join(f.target, "report.md"), "utf8")).toBe("report");
});

test("lead footer regeneration keeps both shared sentences once and scans only the user body", async () => {
  const f = fixture(), w = newWorld(), deps = depsFor(w, fakeClock(0), f.stateDir);
  const reporting = { ...f.lane, fileRun: { ...run, requiredReport: true } };
  writeFileSync(f.lane.brief, "body");
  const first = await prepareLeadLaneBrief(deps, reporting, run.id, true);
  writeFileSync(f.lane.brief, first.briefText);
  const second = await prepareLeadLaneBrief(deps, reporting, run.id, true);
  expect(second.briefText).toBe(first.briefText);
  expect(second.files.references).toEqual([]);
  expect(second.briefText.match(/Rewritten paths under briefs\/<key>.files/g)).toHaveLength(1);
  expect(second.briefText).toContain('Write report files in DORI_LANE_OUT (POSIX: "$DORI_LANE_OUT"; PowerShell: "$env:DORI_LANE_OUT"). Finish writing before claiming done.');
  expect(second.briefText).toContain("This lane declares deliverable: report.");
});

test("every manifest count, path and text boundary accepts equality and refuses one above", () => {
  const tree = (directories: string[], files: LaneFile[] = []) => ({ directories, files });
  for (const n of [128, 129]) {
    const dirs = Array.from({ length: n }, (_, i) => `d${String(i).padStart(3, "0")}`);
    if (n === 128) validateLaneTree("lane-a", tree(dirs));
    else expect(() => validateLaneTree("lane-a", tree(dirs))).toThrow("directories is 129");
  }
  for (const depth of [16, 17]) {
    const dirs = Array.from({ length: depth - 1 }, (_, i) => Array(i + 1).fill("a").join("/"));
    const t = tree(dirs, [file(Array(depth).fill("a").join("/"), "")]);
    if (depth === 16) validateLaneTree("lane-a", t);
    else expect(() => validateLaneTree("lane-a", t)).toThrow("depth is 17");
  }
  for (const n of [120, 121]) {
    const t = tree([], [file("é".repeat(60) + (n === 121 ? "a" : ""), "")]);
    if (n === 120) validateLaneTree("lane-a", t);
    else expect(() => validateLaneTree("lane-a", t)).toThrow("componentBytes is 121");
  }
  const parent = "a".repeat(120);
  validateLaneTree("lane-a", tree([parent], [file(`${parent}/${"b".repeat(119)}`, "")]));
  expect(() => validateLaneTree("lane-a", tree([parent], [file(`${parent}/${"b".repeat(120)}`, "")]))).toThrow("relativePathBytes is 241");
  checkLaneReportText("lane-a", "é".repeat(32768), "x".repeat(16384));
  expect(() => checkLaneReportText("lane-a", "x".repeat(65537))).toThrow("reportTextBytes is 65537");
  expect(() => checkLaneReportText("lane-a", "", "x".repeat(16385))).toThrow("evidenceBytes is 16385");
  checkLaneFilesBody("lane-a", "x".repeat(786430));
  expect(() => checkLaneFilesBody("lane-a", "x".repeat(786431))).toThrow("786433");
});

test("raw brief, references, and source spelling limits are measured before footer and filesystem reads", () => {
  const f = fixture(), source = join(f.research, "a"); writeFileSync(source, "");
  const prepare = (briefText: string) => prepareLaneBrief({ key: f.lane.key, stateDir: f.stateDir, briefText, requiredReport: false, runId: run.id });
  expect(prepare("x".repeat(65536)).files.references).toEqual([]);
  expect(() => prepare("x".repeat(65537))).toThrow("briefBytes is 65537");
  expect(prepare(Array(256).fill(source).join(" ")).files.references).toHaveLength(256);
  expect(() => prepare(Array(257).fill(source).join(" "))).toThrow("references is 257");
  const path = f.research + "/" + "x".repeat(4096 - f.research.length - 1);
  const missing = Object.assign(new Error("missing"), { code: "ENOENT" });
  const options = { key: f.lane.key, stateDir: f.stateDir, requiredReport: false, readers: { lstat: () => { throw missing; } } };
  expect(prepareLaneBrief({ ...options, briefText: path }).files.references).toEqual([]);
  expect(prepareLaneBrief({ ...options, briefText: path + "x" }).notes)
    .toEqual([`LANE_FILE_NOT_SHIPPED lane-a: ${JSON.stringify(path + "x")} was not attached (sourcePathBytes is 4097, above 4096) and stays literal`]);
});

test("required report checks recorded requirements and counts zero-byte regular files", () => {
  const required = { ...run, requiredReport: true };
  for (const tree of [{ directories: [], files: [] }, { directories: ["empty"], files: [] }]) {
    expect(() => validateLaneOutput("lane-a", { run: required, revision: 1, tree, sha256: treeDigest(tree) }, required))
      .toThrow("LANE_FILES_INVALID lane-a: invalid file payload (run-requirement); regenerate the brief or report and retry");
  }
  validateLaneOutput("lane-a", { ...output([file("zero", "")]), run: required }, required);
});

for (const merge of [false, true]) for (const point of ["intent-written", "before-snapshot-rename", "snapshot-renamed", "completed"]) {
  test(`receipt verification resumes ${merge ? "merge" : "replacement"} at ${point} and holds the lock through admission`, async () => {
    const f = fixture();
    if (merge) { mkdirSync(f.target); writeFileSync(join(f.target, "old"), "old"); }
    else await installLaneReports(f.stateDir, f.lane.key, output(), f.options);
    const next = output([file("new")], 2);
    await expect(installLaneReports(f.stateDir, f.lane.key, next, { ...f.options, step: (s) => { if (s === point) throw new Error("crash"); } })).rejects.toThrow();
    let admitted = false;
    await verifyLaneFileReceipt(f.stateDir, f.lane.key, next, f.options, async () => {
      admitted = true;
      expect(tryStateLock(join(f.stateDir, "lane-files", `${f.lane.key}.lock.sqlite`))).toBeUndefined();
      expect(readFileSync(join(f.target, "new"), "utf8")).toBe("report");
    });
    expect(admitted).toBe(true);
  });
}

test("renaming records delivery separately and retries only an undelivered stable note", async () => {
  const f = fixture(); mkdirSync(f.target);
  writeFileSync(join(f.target, "report.md"), "lead");
  const ids: string[] = [];
  const options = { ...f.options, emit: (id: string) => { ids.push(id); } };
  await expect(installLaneReports(f.stateDir, f.lane.key, output(), { ...options,
    step: (s) => { if (s === "note-persisted") throw new Error("crash before delivery"); },
  })).rejects.toThrow();
  expect(ids).toEqual([]);
  await installLaneReports(f.stateDir, f.lane.key, output(), options);
  await installLaneReports(f.stateDir, f.lane.key, output(), options);
  expect(ids).toEqual([`lane-report-renamed:lane-a:${run.id}:1:report.md`]);
});

test("a lost stage rebuilds from the matching payload without moving lead files", async () => {
  for (const merge of [false, true]) {
    const f = fixture();
    if (merge) { mkdirSync(f.target); writeFileSync(join(f.target, "old"), "preserved"); }
    else await installLaneReports(f.stateDir, f.lane.key, output(), f.options);
    const next = output([file("new")], 2);
    await expect(installLaneReports(f.stateDir, f.lane.key, next, { ...f.options, step: (s) => {
      if (s === "previous-renamed") throw new Error("crash");
    } })).rejects.toThrow();
    rmSync(join(f.research, ".dori-lane-files", f.lane.key, "next"), { recursive: true });
    await installLaneReports(f.stateDir, f.lane.key, next, f.options);
    expect(readFileSync(join(f.target, "new"), "utf8")).toBe("report");
    if (merge) expect(readFileSync(join(f.target, "old"), "utf8")).toBe("preserved");
  }
});

test("a legacy migration journal still finishes its recorded directory swap", async () => {
  const f = fixture(), key = f.lane.key, tx = join(f.research, ".dori-lane-files", key);
  mkdirSync(f.target); writeFileSync(join(f.target, "old"), "preserved");
  const { dev, ino } = lstatSync(f.target), backup = `${f.target}.pre-dori-20261109T055437Z`;
  const newReceipt = { key, run, revision: 1, sha256: output().sha256 };
  mkdirSync(join(tx, "next"), { recursive: true });
  writeFileSync(join(tx, "next", "report.md"), "report");
  writeFileSync(join(tx, "next", ".dori-lane-files.json"), JSON.stringify(newReceipt));
  writeFileSync(join(tx, "intent.json"), JSON.stringify({ key, target: f.target, oldReceipt: null, newReceipt,
    migration: { backup, identity: { dev, ino }, note: { id: "legacy", line: "legacy migration" } } }));
  await verifyLaneFileReceipt(f.stateDir, key, newReceipt, f.options);
  expect(readFileSync(join(backup, "old"), "utf8")).toBe("preserved");
  expect(readFileSync(join(f.target, "report.md"), "utf8")).toBe("report");
  expect(f.notes.get("legacy")).toBe("legacy migration");
});

test("readers use mapped lane bytes and exclude lead reports and media", async () => {
  const f = fixture(), key = f.lane.key;
  mkdirSync(f.target);
  for (const name of ["lead.gif", "not-adopted.md", "report.md", "shot.png", "summary.md"]) writeFileSync(join(f.target, name), "lead");
  await installLaneReports(f.stateDir, key, output([file("report.md"), file("shot.png", "image"),
    file("summary.md", "follow-up: Add paging to the results | The list gets long")]), f.options);
  expect(laneReportFile(f.stateDir, key)).toBe(join(f.target, "report.lane.md"));
  expect(existsSync(laneNotAdoptedFile(f.stateDir, key))).toBe(false);
  expect(laneFollowUps(f.stateDir, { key }, "English")).toEqual([{ what: "Add paging to the results", why: "The list gets long" }]);
  expect(laneOutputFiles(f.stateDir, key).map((f) => Buffer.from(f.data).toString())).toEqual(["image"]);
  expect(laneTaskFiles(f.stateDir, key).map((f) => f.name)).toEqual(["report.md", "shot.png"]);
  await installLaneReports(f.stateDir, key, output([file("not-adopted.md")], 2), f.options);
  expect(laneNotAdoptedFile(f.stateDir, key)).toBe(join(f.target, "not-adopted.lane.md"));
  expect(existsSync(laneReportFile(f.stateDir, key))).toBe(false);
});

test("raw brief equality remains valid after footer regeneration and does not charge generated rules", async () => {
  const f = fixture(), deps = depsFor(newWorld(), fakeClock(0), f.stateDir);
  writeFileSync(f.lane.brief, "x".repeat(65536));
  const first = await prepareLeadLaneBrief(deps, f.lane, run.id);
  expect(Buffer.byteLength(first.briefText)).toBeGreaterThan(65536);
  writeFileSync(f.lane.brief, first.briefText);
  expect((await prepareLeadLaneBrief(deps, f.lane, run.id)).briefText).toBe(first.briefText);
});

test("Windows creation protects the private directory with inheritable owner-only ACLs", () => {
  const calls: [string, readonly string[]][] = [];
  const run = (exe: string, args: readonly string[]) => { calls.push([exe, args]); };
  protectLaneCollectionDirectory("C:\\collection", { platform: "win32", sid: () => "S-1-5-21-42", run });
  expect(calls).toEqual([["icacls.exe", ["C:\\collection", "/inheritance:r", "/grant:r", "*S-1-5-21-42:(OI)(CI)F"]]]);
  protectLaneCollectionDirectory("/collection", { platform: "linux", run });
  expect(calls).toHaveLength(1);
});

test.each(["reparse-point", "owner-or-acl"] as const)("input security readers refuse %s before opening bytes", (reason) => {
  const f = fixture(), source = join(f.research, "input"); writeFileSync(source, "bytes");
  let reads = 0;
  expect(() => prepareLaneBrief({ key: f.lane.key, stateDir: f.stateDir, briefText: source, requiredReport: false,
    readers: { security: () => reason, read: () => { reads++; return Buffer.alloc(0); } },
  })).toThrow(`(${reason})`);
  expect(reads).toBe(0);
});

for (const point of ["staged", "intent-written", "before-snapshot-rename", "snapshot-renamed", "completed"]) test(`first install resumes at ${point}`, async () => {
  const f = fixture();
  await expect(installLaneReports(f.stateDir, f.lane.key, output(), { ...f.options, step: (s) => { if (s === point) throw new Error("crash"); } })).rejects.toThrow();
  await installLaneReports(f.stateDir, f.lane.key, output(), f.options);
  expect(readFileSync(join(f.target, "report.md"), "utf8")).toBe("report");
  expect(f.notes.size).toBe(0);
});

test("unsafe ancestry and lock links refuse without following or modifying their targets", async () => {
  const f = fixture();
  rmSync(f.research, { recursive: true }); symlinkSync(f.stateDir, f.research);
  await expect(installLaneReports(f.stateDir, f.lane.key, output(), f.options)).rejects.toThrow("LANE_REPORT_DESTINATION_UNSAFE");
  rmSync(f.research); mkdirSync(f.research);
  const outside = join(f.dir, "outside"); writeFileSync(outside, "preserved");
  mkdirSync(join(f.stateDir, "lane-files"), { recursive: true });
  rmSync(join(f.stateDir, "lane-files", `${f.lane.key}.lock.sqlite`));
  symlinkSync(outside, join(f.stateDir, "lane-files", `${f.lane.key}.lock.sqlite`));
  await expect(installLaneReports(f.stateDir, f.lane.key, output(), f.options)).rejects.toThrow("LANE_REPORT_DESTINATION_UNSAFE");
  expect(readFileSync(outside, "utf8")).toBe("preserved");
});

test("a brief path under the attachment roots that did not ship says why, even when the research root is missing", () => {
  const f = fixture(), gone = join(f.research, "k", "report.md"), briefs = join(f.stateDir, "briefs", "x.md");
  mkdirSync(join(f.research, "k"));
  const p = prepareLaneBrief({ key: f.lane.key, stateDir: f.stateDir, briefText: `read ${gone} and ${gone} and ${briefs}`, requiredReport: false });
  expect(p.files.tree.files).toEqual([]);
  expect(p.notes).toEqual([
    `LANE_FILE_NOT_SHIPPED lane-a: ${JSON.stringify(gone)} does not exist (no ${JSON.stringify(gone)}) and stays literal`,
    `LANE_FILE_NOT_SHIPPED lane-a: ${JSON.stringify(briefs)} does not exist (the attachment root ${JSON.stringify(join(f.stateDir, "briefs"))} is missing) and stays literal`,
  ]);
  rmSync(f.research, { recursive: true });
  expect(prepareLaneBrief({ key: f.lane.key, stateDir: f.stateDir, briefText: gone, requiredReport: false }).notes)
    .toEqual([`LANE_FILE_NOT_SHIPPED lane-a: ${JSON.stringify(gone)} does not exist (the attachment root ${JSON.stringify(f.research)} is missing) and stays literal`]);
});

test("attach ships named in-root paths and refuses anything a brief would leave literal", () => {
  const f = fixture(), dir = join(f.research, "more"), spaced = join(dir, "a b.md");
  mkdirSync(dir); writeFileSync(spaced, "added");
  const p = prepareLaneAttachment({ key: f.lane.key, stateDir: f.stateDir, paths: [spaced] });
  expect(p.tree.files).toEqual([file("r0000/a b.md", "added")]);
  expect(p.targets).toEqual([{ source: spaced, target: "r0000/a b.md" }]);
  const outside = join(f.dir, "outside.md"); writeFileSync(outside, "x");
  for (const paths of [[outside], [join(dir, "missing.md")], [join(f.dir, "nowhere")], ["more/a b.md"], [`${dir}/x\`y`], []]) {
    expect(() => prepareLaneAttachment({ key: f.lane.key, stateDir: f.stateDir, paths })).toThrow(/LANE_ATTACH_(REFUSED|INVALID) lane-a/);
  }
  const link = join(dir, "link"); symlinkSync(outside, link);
  expect(() => prepareLaneAttachment({ key: f.lane.key, stateDir: f.stateDir, paths: [link] })).toThrow("LANE_FILE_UNSAFE");
});
