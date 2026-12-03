/**
 * Stages the server release archives a desktop build bundles as its `server/` resource
 * (`beforeBuildCommand`, see tauri.macos.conf.json and tauri.windows.conf.json), so the app
 * can install the local server offline. It fetches the platform archive from the GitHub release
 * for each architecture of the build target (`TAURI_ENV_TARGET_TRIPLE`, else the host's),
 * verifies it against the release's `.sha256`, and writes it to desktop/server/. The
 * version is `TOODO_VERSION`, else the one the app carries (the root package.json).
 */
import { createHash } from "node:crypto";
import { mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";

const root = path.resolve(import.meta.dirname, "../..");
const outDir = path.resolve(import.meta.dirname, "../server");
const releases = "https://github.com/Dubusoft/toodo/releases/download";
const hostTriples = {
  darwin: { arm64: "aarch64-apple-darwin", x64: "x86_64-apple-darwin" },
  win32: { x64: "x86_64-pc-windows-msvc" },
};
const platformsByTriple = {
  "aarch64-apple-darwin": { platforms: ["darwin-aarch64"], extension: ".tar.gz" },
  "x86_64-apple-darwin": { platforms: ["darwin-x86_64"], extension: ".tar.gz" },
  "universal-apple-darwin": { platforms: ["darwin-aarch64", "darwin-x86_64"], extension: ".tar.gz" },
  "x86_64-pc-windows-msvc": { platforms: ["windows-x86_64"], extension: ".zip" },
};

/** Prints `message` and exits non-zero. */
function fail(message) {
  console.error(`server-archives: ${message}`);
  process.exit(1);
}

/** Fetches `url` (following redirects) and returns its body. */
async function download(url) {
  const response = await fetch(url, { redirect: "follow" });
  if (!response.ok) fail(`${url} returned HTTP ${response.status}`);
  return Buffer.from(await response.arrayBuffer());
}

const version =
  process.env.TOODO_VERSION || JSON.parse(readFileSync(path.join(root, "package.json"), "utf8")).version;
const triple = process.env.TAURI_ENV_TARGET_TRIPLE || hostTriples[process.platform]?.[process.arch];
const target = platformsByTriple[triple];
if (!target) fail(`unsupported target ${triple ?? `${process.platform} ${process.arch}`}; expected a macOS or Windows x64 target`);

mkdirSync(outDir, { recursive: true });
for (const name of readdirSync(outDir)) {
  if (name.startsWith("toodo-v")) rmSync(path.join(outDir, name));
}

for (const platform of target.platforms) {
  const name = `toodo-v${version}-${platform}${target.extension}`;
  const url = `${releases}/v${version}/${name}`;
  const archive = await download(url).catch((error) => fail(`${url}: ${error.message}`));
  const expected = (await download(`${url}.sha256`).catch((error) => fail(`${url}.sha256: ${error.message}`)))
    .toString("utf8")
    .trim()
    .split(/\s+/)[0]
    .toLowerCase();
  const actual = createHash("sha256").update(archive).digest("hex");
  if (actual !== expected) fail(`${name} has SHA-256 ${actual}, expected ${expected}`);
  const staged = path.join(outDir, name);
  writeFileSync(staged, archive);
  console.log(staged);
}
