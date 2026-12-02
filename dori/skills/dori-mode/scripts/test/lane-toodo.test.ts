import { afterEach, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { MARKER } from "../src/lane-file-contract.ts";
import { laneOutputDir } from "../src/lane-files.ts";
import { laneOutputFiles, laneTaskFiles } from "../src/lane-toodo.ts";

const dirs: string[] = [];
afterEach(() => { for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }); });

test("a lane's output attaches its images, GIFs and videos to the thread and its report too to the task, never secrets, data or dot files", () => {
  const root = mkdtempSync(join(tmpdir(), "lane-toodo-"));
  dirs.push(root);
  const stateDir = join(root, "state"), out = laneOutputDir(stateDir, "ap-1-1");
  mkdirSync(join(out, "shots"), { recursive: true });
  mkdirSync(join(out, ".cache"), { recursive: true });
  writeFileSync(join(out, MARKER), "{}");
  writeFileSync(join(out, ".DS_Store"), "x");
  writeFileSync(join(out, ".cache", "blob"), "x");
  writeFileSync(join(out, "report.md"), "# report");
  writeFileSync(join(out, "not-adopted.md"), "# not adopted");
  writeFileSync(join(out, "app-password"), "secret");
  writeFileSync(join(out, "data.json"), "{}");
  writeFileSync(join(out, "notes.txt"), "x");
  writeFileSync(join(out, "demo.mp4"), "mp4");
  writeFileSync(join(out, "shots", "a.png"), "png");
  writeFileSync(join(out, "shots", "b.gif"), "gif");
  expect(laneOutputFiles(stateDir, "ap-1-1").map((f) => [f.name, f.contentType])).toEqual([
    ["demo.mp4", "video/mp4"], ["a.png", "image/png"], ["b.gif", "image/gif"],
  ]);
  expect(laneTaskFiles(stateDir, "ap-1-1").map((f) => [f.name, f.contentType])).toEqual([
    ["demo.mp4", "video/mp4"], ["not-adopted.md", "text/markdown"], ["report.md", "text/markdown"], ["a.png", "image/png"],
    ["b.gif", "image/gif"],
  ]);
});
