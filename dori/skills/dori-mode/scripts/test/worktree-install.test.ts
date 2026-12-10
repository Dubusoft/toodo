import { afterEach, expect, test } from "bun:test";
import { existsSync, mkdirSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { installWorktree } from "../src/worktree-install.ts";
import { run } from "../src/run.ts";
import { depsFor, fakeClock, newWorld, withState } from "./fakes.ts";

const cleanups: (() => void)[] = [];
afterEach(() => { for (const done of cleanups.splice(0)) done(); });

// The fixture's only package managers require the frozen argv and leave a receipt in their cwd.
const fixture = () => {
  const state = withState();
  cleanups.push(state.done);
  const base = depsFor(newWorld(), fakeClock(0), state.dir);
  const cwd = join(state.dir, "project"), bin = join(state.dir, "bin");
  mkdirSync(bin);
  mkdirSync(cwd);
  writeFileSync(join(cwd, ".git"), "gitdir: fixture");
  symlinkSync(process.execPath, join(bin, "runtime"));
  for (const [program, args] of [["npm", "ci"], ["bun", "install --frozen-lockfile"]] as const) {
    const runtime = program === "bun" ? '[ "$1" != -e ] || exec "${0%/*}/runtime" "$@"\n' : "";
    writeFileSync(join(bin, program), `#!/bin/sh\n${runtime}[ "$*" = "${args}" ] && [ -z "$FIXTURE_SECRET" ] || exit 4\nmkdir -p node_modules && echo ready >node_modules/receipt\n`, { mode: 0o700 });
  }
  const wrapper = join(bin, "sandbox");
  writeFileSync(wrapper, '#!/bin/sh\n[ "$DORI_LANE_KEY" = fixture ] && [ "$LANE_SANDBOX_INPUT" = optional ] || exit 3\nexport FIXTURE_SECRET=private\nexport PATH="$(dirname "$0"):$PATH"\nexec "$@"\n', { mode: 0o700 });
  const deps = { ...base, config: { ...base.config, laneSandbox: { command: [wrapper] } }, ops: {
    ...base.ops, exists: async (_m: string | undefined, paths: readonly string[]) => paths.map((p) => existsSync(p)), worktreeJob: () => run,
  } };
  return { cwd, bin, wrapper, deps, stateDir: state.dir, prepare: () => installWorktree(deps, { key: "fixture" }, cwd) };
};

test("prepares the root and declared packages but not an undeclared subproject", async () => {
  const { cwd, prepare } = fixture();
  for (const dir of ["tools", "mobile"]) {
    mkdirSync(join(cwd, dir));
    writeFileSync(join(cwd, dir, "bun.lock"), "");
  }
  writeFileSync(join(cwd, "package-lock.json"), "{}");
  writeFileSync(join(cwd, ".dori-lane-install"), "# extra tooling\r\ntools\r\n");
  await prepare();
  for (const dir of [".", "tools"]) expect(readFileSync(join(cwd, dir, "node_modules/receipt"), "utf8")).toBe("ready\n");
  expect(existsSync(join(cwd, "mobile/node_modules"))).toBe(false);
});

test("a reused partial node_modules does not hide a frozen install failure", async () => {
  const { cwd, bin, prepare } = fixture();
  mkdirSync(join(cwd, "node_modules"));
  writeFileSync(join(cwd, "package-lock.json"), "{}");
  writeFileSync(join(bin, "npm"), "#!/bin/sh\necho 'lock and manifest disagree' >&2\nexit 7\n");
  await expect(prepare()).rejects.toThrow("npm ci (exit 7): lock and manifest disagree");
});

test("a declaration cannot select a symlinked directory outside the worktree", async () => {
  const { cwd, bin, prepare } = fixture();
  writeFileSync(join(bin, "bun.lock"), "");
  symlinkSync(bin, join(cwd, "outside"));
  writeFileSync(join(cwd, ".dori-lane-install"), "outside");
  await expect(prepare()).rejects.toThrow("outside: symlinked install directory");
  expect(existsSync(join(bin, "node_modules"))).toBe(false);
});

test.each(["node", "bun-only"])("a %s runner prepares Bun packages in the worktree through its configured wrapper", async (runtime) => {
  const { cwd, bin, wrapper, deps, stateDir } = fixture();
  mkdirSync(join(stateDir, "runner"));
  writeFileSync(join(stateDir, "runner/runner-config.json"), JSON.stringify({ sandboxCheck: [wrapper, "--check"] }));
  writeFileSync(join(cwd, "bun.lock"), "");
  symlinkSync("/usr/bin/dirname", join(bin, "dirname"));
  symlinkSync("/bin/mkdir", join(bin, "mkdir"));
  const path = runtime === "bun-only" ? bin : `${bin}:${process.env.PATH}`;
  await installWorktree({ ...deps, ops: { ...deps.ops, worktreeJob: () => (argv, opts) => run(["/usr/bin/env", `PATH=${path}`, `TOODO_HOME=${stateDir}`, ...argv], opts) } }, { key: "fixture", machine: "worker" }, cwd);
  expect(readFileSync(join(cwd, "node_modules/receipt"), "utf8")).toBe("ready\n");
});
