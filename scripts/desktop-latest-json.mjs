// Builds the static latest.json that tauri-plugin-updater reads from the release
// (https://v2.tauri.app/plugin/updater/), from the updater artifacts and the .sig files
// Tauri writes next to them when TAURI_SIGNING_PRIVATE_KEY is set.
//
// Usage: node scripts/desktop-latest-json.mjs --version <v> [--notes-file <md>]
//   [--base-url <url>] --out <latest.json> <platform>=<artifact-path> ...

import { readFileSync, writeFileSync } from "node:fs";
import { basename } from "node:path";
import { fileURLToPath } from "node:url";

export const usage =
  "Usage: node scripts/desktop-latest-json.mjs --version <v> [--notes-file <md>] [--base-url <url>] --out <latest.json> <platform>=<artifact-path> ...";

const semverPattern =
  /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(-[0-9A-Za-z-]+(\.[0-9A-Za-z-]+)*)?(\+[0-9A-Za-z-]+(\.[0-9A-Za-z-]+)*)?$/;

// Tauri's updater keys: <os>-<arch>, optionally followed by the installer kind.
const platformPattern = /^(darwin|linux|windows)-(x86_64|aarch64|i686|armv7)(-[a-z]+)?$/;

// The release that holds the server assets also holds the desktop updater artifacts.
export function defaultBaseUrl(version) {
  return `https://github.com/Dubusoft/toodo/releases/download/v${version}`;
}

// `artifacts` maps a platform key to the path of its updater artifact; each needs a
// `<path>.sig` beside it. `now` is the publication time.
export function buildLatestJson({ version, notes = "", baseUrl, artifacts, now = new Date() }) {
  if (!semverPattern.test(version)) throw new Error(`Version ${version} is not semver`);
  const base = (baseUrl ?? defaultBaseUrl(version)).replace(/\/+$/, "");
  const entries = Object.entries(artifacts);
  if (entries.length === 0) throw new Error("No <platform>=<artifact-path> given");
  const platforms = {};
  for (const [key, path] of entries) {
    if (!platformPattern.test(key)) throw new Error(`Unknown platform ${key}`);
    let signature;
    try {
      signature = readFileSync(`${path}.sig`, "utf8").trim();
    } catch (error) {
      if (error.code !== "ENOENT") throw error;
      throw new Error(`${key}: signature file ${path}.sig is missing`);
    }
    if (!signature) throw new Error(`${key}: signature file ${path}.sig is empty`);
    platforms[key] = { signature, url: `${base}/${encodeURIComponent(basename(path))}` };
  }
  return { version, notes, pub_date: now.toISOString(), platforms };
}

export function parseArgs(argv) {
  const options = {};
  const artifacts = {};
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--version" || arg === "--notes-file" || arg === "--base-url" || arg === "--out") {
      const value = argv[++i];
      if (value === undefined) throw new Error(`${arg} needs a value\n${usage}`);
      options[arg.slice(2)] = value;
    } else if (arg.startsWith("--")) {
      throw new Error(`Unknown option ${arg}\n${usage}`);
    } else {
      const split = arg.indexOf("=");
      if (split <= 0) throw new Error(`Expected <platform>=<artifact-path>, got ${arg}\n${usage}`);
      artifacts[arg.slice(0, split)] = arg.slice(split + 1);
    }
  }
  if (!options.version || !options.out) throw new Error(usage);
  return { options, artifacts };
}

function main() {
  try {
    const { options, artifacts } = parseArgs(process.argv.slice(2));
    const notes = options["notes-file"] ? readFileSync(options["notes-file"], "utf8").trim() : "";
    const manifest = buildLatestJson({
      version: options.version,
      notes,
      baseUrl: options["base-url"],
      artifacts,
    });
    writeFileSync(options.out, `${JSON.stringify(manifest, null, 2)}\n`);
  } catch (error) {
    console.error(error.message);
    process.exit(1);
  }
}

if (process.argv[1] === fileURLToPath(import.meta.url)) main();
