import { afterEach, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { OMO_BUILT_IN_CATEGORIES } from "../../../../../src/lib/machines.ts";
import { localOmoConfigIO, readOmoCategories, setCategoryModel } from "../src/omo-config.ts";

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

const COMMENTED = `// omo settings, edited by hand
{
  /* models per category */
  "categories": {
    "quick": {
      // the cheap one
      "models": [
        { "model": "a/b", "reasoning": "low" },
        { "model": "c/d" }
      ],
      "note": "keep"
    },
    "deep-high": { "models": [{ "model": "e/f" }] }, // inline
  },
  "agents": { "plan-reviewer": { "models": [{ "model": "x/y" }] } },
  "_migrations": ["2026-08-reasoning-unification"],
}
`;

/** `next` must equal `before` outside [start, start + removed) of `before`, where `inserted` replaced it. */
const onlySpanChanged = (before: string, next: string, removed: string, inserted: string): void => {
  const start = before.indexOf(removed);
  expect(start).toBeGreaterThanOrEqual(0);
  expect(next).toBe(before.slice(0, start) + inserted + before.slice(start + removed.length));
};

test("setting a model replaces that category's models span alone, comments and other keys kept byte for byte", () => {
  const span = `[
        { "model": "a/b", "reasoning": "low" },
        { "model": "c/d" }
      ]`;
  const next = setCategoryModel(COMMENTED, "quick", "p/q", "high");
  onlySpanChanged(COMMENTED, next, span, `[
        {
          "model": "p/q",
          "reasoning": "high"
        }
      ]`);
  const oneLine = setCategoryModel(COMMENTED, "deep-high", "p/q", null);
  onlySpanChanged(COMMENTED, oneLine, `[{ "model": "e/f" }]`, `[{"model":"p/q"}]`);
});

test("adds the category, or categories itself, indented like the file", () => {
  const added = setCategoryModel(COMMENTED, "writing", "p/q", "max");
  expect(added).toContain(`    "deep-high": { "models": [{ "model": "e/f" }] }, // inline
    "writing": {
      "models": [
        {
          "model": "p/q",
          "reasoning": "max"
        }
      ]
    },
  },`);
  expect(added.replace(/\n {4}"writing": \{[\s\S]*?\n {4}\},/, "")).toBe(COMMENTED);

  const tabs = '{\n\t"task": 1 // concurrency\n}\n';
  expect(setCategoryModel(tabs, "quick", "p/q", null)).toBe(
    '{\n\t"task": 1, // concurrency\n\t"categories": {\n\t\t"quick": {\n\t\t\t"models": [\n\t\t\t\t{\n\t\t\t\t\t"model": "p/q"\n\t\t\t\t}\n\t\t\t]\n\t\t}\n\t}\n}\n',
  );
  expect(setCategoryModel(undefined, "quick", "p/q", "low")).toBe(
    '{\n  "categories": {\n    "quick": {\n      "models": [\n        {\n          "model": "p/q",\n          "reasoning": "low"\n        }\n      ]\n    }\n  }\n}\n',
  );
  expect(setCategoryModel('{ "categories": {} }', "quick", "p/q", null)).toBe(
    '{ "categories": {\n  "quick": {\n    "models": [\n      {\n        "model": "p/q"\n      }\n    ]\n  }\n} }',
  );
});

test("unsetting removes the models member, and the category once it is empty", () => {
  const kept = setCategoryModel(COMMENTED, "quick", null, null);
  expect(Bun.JSONC.parse(kept)).toMatchObject({ categories: { quick: { note: "keep" }, "deep-high": { models: [{ model: "e/f" }] } } });
  expect(kept).toContain('// the cheap one\n      "note": "keep"');

  const emptied = setCategoryModel(COMMENTED, "deep-high", null, null);
  onlySpanChanged(COMMENTED, emptied, `,
    "deep-high": { "models": [{ "model": "e/f" }] }`, "");
  expect(Object.keys((Bun.JSONC.parse(emptied) as { categories: object }).categories)).toEqual(["quick"]);

  const only = '{\n  "categories": {\n    "quick": { "models": [] }\n  }\n}\n';
  expect(setCategoryModel(only, "quick", null, null)).toBe('{\n  "categories": {}\n}\n');
  expect(setCategoryModel(only, "writing", null, null)).toBe(only);
  expect(setCategoryModel(undefined, "writing", null, null)).toBe("");
});

test("handles trailing commas and strings holding braces, slashes and escapes", () => {
  const tricky = '{\n  "x": "a } // \\" /* [",\n  "categories": { "quick": { "models": [1,], }, },\n}\n';
  const next = setCategoryModel(tricky, "quick", "p/q", null);
  expect(next).toBe('{\n  "x": "a } // \\" /* [",\n  "categories": { "quick": { "models": [{"model":"p/q"}], }, },\n}\n');
  const added = setCategoryModel(tricky, "writing", "p/q", null);
  expect(Bun.JSONC.parse(added)).toEqual({ x: 'a } // " /* [', categories: { quick: { models: [1] }, writing: { models: [{ model: "p/q" }] } } });
  expect(added).toContain('"models": [1,], },\n    "writing": {');
});

test("refuses invalid input and files it cannot edit safely", () => {
  expect(() => setCategoryModel(COMMENTED, "Quick", "p/q", null)).toThrow("is not an omo category name");
  expect(() => setCategoryModel(COMMENTED, "../x", "p/q", null)).toThrow("is not an omo category name");
  expect(() => setCategoryModel(COMMENTED, "quick", "no-provider", null)).toThrow("is not a provider/model id");
  expect(() => setCategoryModel(COMMENTED, "quick", "p/q r", null)).toThrow("is not a provider/model id");
  expect(() => setCategoryModel(COMMENTED, "quick", "p/q", "extreme")).toThrow("is not a reasoning level");
  expect(() => setCategoryModel(COMMENTED, "quick", null, "high")).toThrow("a reasoning level needs a model");
  expect(() => setCategoryModel("[1]", "quick", "p/q", null)).toThrow("omo.jsonc is not a JSONC object");
  expect(() => setCategoryModel('{ "categories": [] }', "quick", "p/q", null)).toThrow("categories is not an object");
  expect(() => setCategoryModel('{ "categories": { "quick": "a/b" } }', "quick", "p/q", null)).toThrow("categories.quick is not an object");
  expect(() => setCategoryModel('{ "categories": ', "quick", "p/q", null)).toThrow();
});

test("reads every built-in category, then the file's own ones, with fallback counts", () => {
  const view = readOmoCategories(COMMENTED);
  expect(view.map((c) => c.category)).toEqual([...OMO_BUILT_IN_CATEGORIES]);
  expect(view.find((c) => c.category === "quick")).toEqual({ category: "quick", model: "a/b", reasoning: "low", extraModels: 1, builtIn: true });
  expect(view.find((c) => c.category === "writing")).toEqual({ category: "writing", model: null, reasoning: null, extraModels: 0, builtIn: true });
  const custom = readOmoCategories('{ "categories": { "mine": { "models": [{ "model": "p/q", "reasoning": "high" }] } } }');
  expect(custom.at(-1)).toEqual({ category: "mine", model: "p/q", reasoning: "high", extraModels: 0, builtIn: false });
  expect(readOmoCategories(undefined)).toHaveLength(OMO_BUILT_IN_CATEGORIES.length);
  expect(() => readOmoCategories("[]")).toThrow("omo.jsonc is not a JSONC object");
});

test("the host's file is written through a symlink to its target, mode kept, the old text backed up", async () => {
  const home = mkdtempSync(join(tmpdir(), "omo-config-"));
  dirs.push(home);
  const real = join(home, "dotfiles");
  mkdirSync(real);
  mkdirSync(join(home, ".omo"));
  writeFileSync(join(real, "omo.jsonc"), COMMENTED, { mode: 0o640 });
  symlinkSync(join(real, "omo.jsonc"), join(home, ".omo", "omo.jsonc"));
  const io = localOmoConfigIO(home);
  expect(await io.read()).toBe(COMMENTED);
  await io.write("{}\n");
  expect(readFileSync(join(real, "omo.jsonc"), "utf8")).toBe("{}\n");
  expect(statSync(join(real, "omo.jsonc")).mode & 0o777).toBe(0o640);
  expect(readFileSync(join(real, "omo.jsonc.bak.dori-settings"), "utf8")).toBe(COMMENTED);

  const fresh = mkdtempSync(join(tmpdir(), "omo-config-"));
  dirs.push(fresh);
  const created = localOmoConfigIO(fresh);
  expect(await created.read()).toBeUndefined();
  await created.write("{}\n");
  expect(readFileSync(join(fresh, ".omo", "omo.jsonc"), "utf8")).toBe("{}\n");
});
