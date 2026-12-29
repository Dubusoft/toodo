// Sent as job.run argv, not loaded from the checkout. Only fixed manager commands are executable.
const fs = require("node:fs");
const path = require("node:path");
const { spawnSync } = require("node:child_process");

function setup() {
  const root = fs.realpathSync(".");
  const declaration = ".dori-lane-install";
  const regular = (file) => {
    const stat = fs.lstatSync(file, { throwIfNoEntry: false });
    if (!stat) return false;
    if (!stat.isFile()) throw new Error(`${file} must be a regular file`);
    return true;
  };
  const dirs = new Set(["."]);
  if (regular(declaration)) {
    for (const line of fs.readFileSync(declaration, "utf8").split(/\r?\n/)) {
      const dir = line.trim();
      if (!dir || dir.startsWith("#")) continue;
      if (dir.split("/").some((part) => !/^[\w@-][\w@. -]*$/.test(part))) {
        throw new Error(`${declaration}: expected a relative directory, got ${JSON.stringify(dir)}`);
      }
      dirs.add(dir);
    }
  }
  for (const dir of dirs) {
    const cwd = path.resolve(root, dir);
    if (fs.realpathSync(cwd) !== cwd) throw new Error(`${dir}: symlinked install directory`);
    const npm = regular(path.join(cwd, "package-lock.json"));
    const bun = regular(path.join(cwd, "bun.lock")) || regular(path.join(cwd, "bun.lockb"));
    if (!npm && !bun && dir === ".") continue;
    if (npm === bun) throw new Error(`${dir}: expected exactly one npm or Bun lockfile`);
    const command = npm ? "npm ci" : "bun install --frozen-lockfile";
    const argv = command.split(" ");
    // Keep the reason, not pages of progress that would fill job.run's bounded reply.
    const result = spawnSync(argv[0], argv.slice(1), { cwd, encoding: "utf8", maxBuffer: 16 * 1024 * 1024 });
    if (result.status !== 0) {
      // npm says why first and closes with its usage text; bun says why last.
      const output = (result.stderr || result.stdout || "").trim();
      const why = result.error?.message || (output.length > 2400 ? `${output.slice(0, 1200)}\n...\n${output.slice(-1200)}` : output);
      throw new Error(`${dir}: ${command} (${result.signal || `exit ${result.status}`}): ${why || "no output"}`);
    }
  }
}

try { setup(); } catch (error) {
  console.error(error.message);
  process.exitCode = 1;
}
