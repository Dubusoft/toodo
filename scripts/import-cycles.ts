// Measurement tool: prints the strongly connected components (import cycles) of the runtime import graph under a directory.
// Type-only imports are excluded (Bun.Transpiler.scanImports drops them). Not a gate and not wired into CI.
// Usage: bun scripts/import-cycles.ts [--dirs] <dir>
import { existsSync } from "node:fs";
import { dirname, relative, resolve, sep } from "node:path";

const USAGE = "usage: bun scripts/import-cycles.ts [--dirs] <dir>";
const REPO_ROOT = resolve(import.meta.dir, "..");
const TEST_OR_DECLARATION = /\.(test|spec)\.tsx?$|\.d\.ts$/;

const args = process.argv.slice(2);
const byDirs = args.includes("--dirs");
const positional = args.filter((arg) => arg !== "--dirs");
if (positional.length !== 1 || positional[0].startsWith("-") || args.length - positional.length > 1) {
  console.error(USAGE);
  process.exit(2);
}
const root = resolve(positional[0]);
if (!existsSync(root)) {
  console.error(`${USAGE}\ndirectory not found: ${positional[0]}`);
  process.exit(2);
}

const transpilers = { ts: new Bun.Transpiler({ loader: "ts" }), tsx: new Bun.Transpiler({ loader: "tsx" }) };
const files = new Set<string>();
for (const path of new Bun.Glob("**/*.{ts,tsx}").scanSync({ cwd: root, absolute: true })) {
  if (!TEST_OR_DECLARATION.test(path)) files.add(path);
}

function resolveImport(from: string, specifier: string): string | undefined {
  let base: string;
  if (specifier.startsWith("@/")) base = resolve(REPO_ROOT, "src", specifier.slice(2));
  else if (specifier.startsWith(".")) base = resolve(dirname(from), specifier);
  else return undefined;
  return [base, `${base}.ts`, `${base}.tsx`, `${base}/index.ts`, `${base}/index.tsx`].find((candidate) => files.has(candidate));
}

function groupOf(path: string): string {
  return byDirs ? resolve(root, relative(root, path).split(sep)[0]) : path;
}

const graph = new Map<string, Set<string>>();
for (const file of files) {
  const node = groupOf(file);
  if (!graph.has(node)) graph.set(node, new Set());
}
for (const file of files) {
  const edges = graph.get(groupOf(file))!;
  const source = await Bun.file(file).text();
  const transpiler = file.endsWith(".tsx") ? transpilers.tsx : transpilers.ts;
  for (const { path: specifier } of transpiler.scanImports(source)) {
    const target = resolveImport(file, specifier);
    if (target === undefined) continue;
    const to = groupOf(target);
    if (to !== groupOf(file)) edges.add(to);
  }
}

// Tarjan's algorithm, recursive: import graphs here are shallow enough.
function stronglyConnectedComponents(nodes: Map<string, Set<string>>): string[][] {
  const index = new Map<string, number>();
  const low = new Map<string, number>();
  const onStack = new Set<string>();
  const stack: string[] = [];
  const components: string[][] = [];
  let counter = 0;

  function visit(node: string): void {
    index.set(node, counter);
    low.set(node, counter);
    counter++;
    stack.push(node);
    onStack.add(node);
    for (const next of nodes.get(node)!) {
      if (!index.has(next)) {
        visit(next);
        low.set(node, Math.min(low.get(node)!, low.get(next)!));
      } else if (onStack.has(next)) {
        low.set(node, Math.min(low.get(node)!, index.get(next)!));
      }
    }
    if (low.get(node) === index.get(node)) {
      const component: string[] = [];
      let member: string;
      do {
        member = stack.pop()!;
        onStack.delete(member);
        component.push(member);
      } while (member !== node);
      components.push(component);
    }
  }

  for (const node of nodes.keys()) if (!index.has(node)) visit(node);
  return components;
}

const cycles = stronglyConnectedComponents(graph)
  .filter((component) => component.length >= 2)
  .map((component) => component.map((path) => relative(REPO_ROOT, path)).sort())
  .sort((a, b) => b.length - a.length || a[0].localeCompare(b[0]));

if (cycles.length === 0) {
  console.log(`No import cycles found under ${positional[0]}.`);
} else {
  const unit = byDirs ? "directories" : "files";
  cycles.forEach((members, i) => {
    console.log(`${i > 0 ? "\n" : ""}SCC ${i + 1}: ${members.length} ${unit}`);
    for (const member of members) console.log(`  ${member}`);
  });
}
