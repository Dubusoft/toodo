// @vitest-environment node
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import ts from "typescript";
import { describe, expect, it } from "vitest";

// Files in src/lib are compiled into the server, host, site, relay, push, and dori, which have no browser modules.
// So a src/lib file that those packages reach must not import src/web, src/components, or src/platform, and must
// not use the `@/` alias, which only the web app's bundler resolves. This walks the imports from those packages'
// sources into src/lib and on through it, and fails on any such import, type-only ones included.
const ROOT = resolve(import.meta.dirname, "..");
const SRC = join(ROOT, "src");
const LIB = join(SRC, "lib");
const BROWSER_DIRS = ["web", "components", "platform"].map((name) => join(SRC, name));
const PACKAGE_DIRS = [
  "server/src",
  "host/src",
  "site/src",
  "relay/src",
  "push/src",
  "dori/skills/dori-mode/scripts",
].map((dir) => join(ROOT, dir));
const EXTENSIONS = [".ts", ".tsx"];

const sourceFiles = (dir: string): string[] => {
  if (!existsSync(dir)) return [];
  return readdirSync(dir).flatMap((name) => {
    if (name === "node_modules" || name === "dist") return [];
    const path = join(dir, name);
    if (statSync(path).isDirectory()) return sourceFiles(path);
    return EXTENSIONS.some((extension) => name.endsWith(extension)) ? [path] : [];
  });
};

const isFile = (path: string): boolean => existsSync(path) && statSync(path).isFile();

// The file a relative or `@/` specifier names, or undefined for a package or a path that is not a source file.
const resolveImport = (from: string, specifier: string): string | undefined => {
  let base: string;
  if (specifier.startsWith("@/")) base = join(SRC, specifier.slice(2));
  else if (specifier.startsWith(".")) base = resolve(dirname(from), specifier);
  else return undefined;
  const candidates = [
    base,
    ...EXTENSIONS.map((extension) => base + extension),
    ...EXTENSIONS.map((extension) => join(base, `index${extension}`)),
  ];
  return candidates.find(isFile);
};

// Specifiers come from the original text, so `import type` and `export type ... from` count.
const specifiersOf = (file: string): string[] =>
  ts.preProcessFile(readFileSync(file, "utf8"), true, true).importedFiles.map((imported) => imported.fileName);

const inDir = (file: string, dir: string): boolean => file.startsWith(`${dir}/`);

const reachedLibFiles = (): Set<string> => {
  const reached = new Set<string>();
  const visit = (file: string): void => {
    if (reached.has(file)) return;
    reached.add(file);
    for (const specifier of specifiersOf(file)) {
      const target = resolveImport(file, specifier);
      if (target && inDir(target, LIB)) visit(target);
    }
  };
  for (const root of PACKAGE_DIRS.flatMap(sourceFiles)) {
    for (const specifier of specifiersOf(root)) {
      const target = resolveImport(root, specifier);
      if (target && inDir(target, LIB)) visit(target);
    }
  }
  return reached;
};

const browserImports = (files: Iterable<string>): string[] => {
  const found: string[] = [];
  for (const file of files) {
    for (const specifier of specifiersOf(file)) {
      const target = resolveImport(file, specifier);
      if (specifier.startsWith("@/") || BROWSER_DIRS.some((dir) => target !== undefined && inDir(target, dir))) {
        found.push(`${relative(ROOT, file)} imports "${specifier}"`);
      }
    }
  }
  return found;
};

describe("src/lib shared with the non-web packages", () => {
  const reached = reachedLibFiles();

  it("reaches src/lib files, api.ts among them", () => {
    expect(reached.size).toBeGreaterThan(0);
    expect(reached).toContain(join(LIB, "api.ts"));
  });

  it("imports nothing browser-side", () => {
    expect(browserImports(reached)).toEqual([]);
  });
});
