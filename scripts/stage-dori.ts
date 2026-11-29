// Stages Dori's source as the `dori-src/` of a release bundle (scripts/package-release.sh):
//   bun scripts/stage-dori.ts OUT_DIR
// OUT_DIR gets the tree of the repository the supervisor Worker loads from disk: dori/ with the dori-mode skill (its
// SKILL.md, references, assets, templates, scripts' sources and package files, without node_modules or tests) and
// every file outside dori/ those sources import at run time, at its path from the repository root. `toodo init
// --with-dori` installs the dependencies into it (host/src/dori-install.ts).
import { cpSync, existsSync, mkdirSync, readFileSync, statSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";

const out = process.argv[2];
if (!out || process.argv.length !== 3) {
  console.error("Usage: bun scripts/stage-dori.ts OUT_DIR");
  process.exit(2);
}
const root = resolve(import.meta.dir, "..");
const dori = join(root, "dori");
const skill = join(dori, "skills", "dori-mode");
const scripts = join(skill, "scripts");

const copy = (path: string): void => {
  mkdirSync(dirname(join(out, path)), { recursive: true });
  cpSync(join(root, path), join(out, path), { recursive: true });
};

for (const path of ["SKILL.md", "references", "assets"]) copy(relative(root, join(skill, path)));
for (const path of ["src", "templates", "package.json", "bun.lock", "bunfig.toml", "tsconfig.json"]) {
  if (existsSync(join(scripts, path))) copy(relative(root, join(scripts, path)));
}
copy("dori/NOTICE.md");

// The run-time imports that leave dori/, followed through the files they reach (type-only imports are erased).
const transpiler = new Bun.Transpiler({ loader: "ts" });
const queue = [...new Bun.Glob("**/*.ts").scanSync(join(scripts, "src"))]
  .filter((file) => !file.includes(".test."))
  .map((file) => join(scripts, "src", file));
const seen = new Set<string>();
const outside = new Set<string>();
for (let file = queue.pop(); file !== undefined; file = queue.pop()) {
  if (seen.has(file)) continue;
  seen.add(file);
  const source = readFileSync(file, "utf8").replace(/^#!.*/, "");
  for (const { path } of transpiler.scanImports(source)) {
    if (!path.startsWith(".")) continue;
    const target = resolve(dirname(file), path);
    if (target.startsWith(`${dori}/`)) continue;
    if (!existsSync(target) || !statSync(target).isFile()) throw new Error(`${relative(root, file)} imports ${path}, which is no file`);
    outside.add(relative(root, target));
    queue.push(target);
  }
}
for (const path of [...outside].sort()) copy(path);
console.log(`staged Dori in ${out} with ${[...outside].sort().join(", ") || "no file"} from outside dori/`);
