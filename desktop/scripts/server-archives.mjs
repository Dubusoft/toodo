/**
 * Stages the server release archives a macOS build bundles as its `server/` resource
 * (`beforeBuildCommand`, see tauri.macos.conf.json), so the app can install the local
 * server offline. It fetches `toodo-v<version>-<platform>.tar.gz` from the GitHub release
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
const hostTriples = { arm64: "aarch64-apple-darwin", x64: "x86_64-apple-darwin" };
const platformsByTriple = {
  "aarch64-apple-darwin": ["darwin-aarch64"],
  "x86_64-apple-darwin": ["darwin-x86_64"],
  "universal-apple-darwin": ["darwin-aarch64", "darwin-x86_64"],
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
const triple = process.env.TAURI_ENV_TARGET_TRIPLE || hostTriples[process.arch];
const platforms = platformsByTriple[triple];
if (!platforms) fail(`unsupported target ${triple ?? process.arch}; expected a macOS target`);

mkdirSync(outDir, { recursive: true });
for (const name of readdirSync(outDir)) {
  if (name.startsWith("toodo-v")) rmSync(path.join(outDir, name));
}

for (const platform of platforms) {
  const name = `toodo-v${version}-${platform}.tar.gz`;
  const url = `${releases}/v${version}/${name}`;
  const archive = await download(url).catch((error) => fail(`${url}: ${error.message}`));
  const expected = (await download(`${url}.sha256`).catch((error) => fail(`${url}.sha256: ${error.message}`)))
    .toString("utf8")
    .trim()
    .split(/\s+/)[0]
    .toLowerCase();
  const actual = createHash("sha256").update(archive).digest("hex");
  if (actual !== expected) fail(`${name} has SHA-256 ${actual}, expected ${expected}`);
  const target = path.join(outDir, name);
  writeFileSync(target, archive);
  console.log(target);
}
