/**
 * Runs the repository's web app scripts for the Tauri CLI (`beforeDevCommand` and
 * `beforeBuildCommand`), from the repository root and with the environment set here, so
 * tauri.conf.json needs no shell-specific `cd` or `VAR=value` syntax on Windows.
 * `build` makes the shell bundle the app always loads, reaching hosts through the relay.
 */
import { spawnSync } from "node:child_process";
import path from "node:path";

const root = path.resolve(import.meta.dirname, "../..");
const modes = {
  dev: { script: "dev", env: {} },
  build: { script: "build:shell", env: { VITE_TOODO_RELAY: "wss://relay.toodo.dev" } },
};

const mode = modes[process.argv[2]];
if (!mode) {
  console.error(`usage: node scripts/web.mjs <${Object.keys(modes).join("|")}>`);
  process.exit(2);
}

const result = spawnSync("npm", ["run", mode.script], {
  cwd: root,
  env: { ...process.env, ...mode.env },
  stdio: "inherit",
  // npm is npm.cmd on Windows, which only a shell runs.
  shell: process.platform === "win32",
});
process.exit(result.status ?? 1);
