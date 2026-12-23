#!/usr/bin/env node
// Guards the mobile app's native version. Live-update bundles (scripts/mobile-bundle.mjs) are offered only to an
// app whose native version equals mobile/package.json's version, so a change to the native side (mobile/android,
// mobile/ios, the Capacitor config, or the app's dependencies) that ships in a store build without a new version
// would let an older store app take bundles built for the newer native code.
// mobile/native-version.json records the version and a fingerprint of the native side; --check fails when either no
// longer matches, which stops the live-update publish and the store builds until the version is raised.
// Usage: node scripts/mobile-version.mjs <major|minor|patch|X.Y.Z>  raises the version and records the native side
//        node scripts/mobile-version.mjs --check                    checks the record
//        node scripts/mobile-version.mjs --record                   records the native side for the current version
// --record is a deliberate decision: use it for the first baseline, or for a native change the owner decides needs
// no new store build (the app built before it keeps taking the same bundles).
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { nextVersion, replaceVersion, usage as versionUsage } from "./version.mjs";

export const usage =
  "Usage: npm run bump:mobile <major|minor|patch|X.Y.Z>, npm run check-mobile-version, " +
  "or node scripts/mobile-version.mjs --record";

export const recordPath = "mobile/native-version.json";

const nativePaths = [
  "mobile/android",
  "mobile/ios",
  "mobile/capacitor.config.json",
  "mobile/package.json",
  "mobile/package-lock.json",
];

// Each file keeps its own formatting, so the version is replaced in place; the lockfile holds it in its root entry
// and in packages[""].
const versionFiles = [
  { path: "mobile/package.json", pattern: /("version": ")([^"]+)(")/, count: 1 },
  { path: "mobile/package-lock.json", pattern: /("version": ")([^"]+)(")/, count: 2 },
];

// The content a file contributes to the fingerprint: the manifests without the app's own version, so raising the
// version alone leaves the fingerprint as it was, and every other file as it is on disk.
function fingerprintContent(path, bytes) {
  if (path !== "mobile/package.json" && path !== "mobile/package-lock.json") return bytes;
  const json = JSON.parse(bytes.toString("utf8"));
  delete json.version;
  if (path === "mobile/package-lock.json" && json.packages?.[""]) delete json.packages[""].version;
  return Buffer.from(JSON.stringify(json));
}

// SHA-256 over the native files git tracks under `root`, each by its path and content. A tracked file missing on
// disk contributes a marker, so deleting one counts as a change.
export function nativeFingerprint(root) {
  const listed = execFileSync("git", ["ls-files", "-z", "--", ...nativePaths], { cwd: root, encoding: "utf8" });
  const files = listed.split("\0").filter(Boolean).sort();
  const hash = createHash("sha256");
  for (const path of files) {
    const file = join(root, path);
    const content = existsSync(file)
      ? createHash("sha256").update(fingerprintContent(path, readFileSync(file))).digest("hex")
      : "missing";
    hash.update(`${path}\0${content}\n`);
  }
  return hash.digest("hex");
}

export function mobileVersion(root) {
  return JSON.parse(readFileSync(join(root, "mobile/package.json"), "utf8")).version;
}

export function writeRecord(root) {
  const record = { version: mobileVersion(root), fingerprint: nativeFingerprint(root) };
  writeFileSync(join(root, recordPath), `${JSON.stringify(record, null, 2)}\n`);
  return record;
}

// Returns why the record no longer matches the native side, or null when it does.
export function checkNativeVersion(root) {
  const file = join(root, recordPath);
  if (!existsSync(file)) {
    return `${recordPath} is missing. Record the native side with: node scripts/mobile-version.mjs --record`;
  }
  const record = JSON.parse(readFileSync(file, "utf8"));
  const version = mobileVersion(root);
  const problems = [];
  if (record.version !== version) {
    problems.push(`version mismatch: ${recordPath} records ${record.version}, mobile/package.json has ${version}`);
  }
  if (record.fingerprint !== nativeFingerprint(root)) {
    problems.push(
      "fingerprint mismatch: mobile/android, mobile/ios, mobile/capacitor.config.json, or the mobile dependencies " +
        `changed since ${recordPath} was written`,
    );
  }
  if (problems.length === 0) return null;
  return [
    "The mobile app's native side changed without a new mobile version:",
    ...problems.map((problem) => `  - ${problem}`),
    "Live-update bundles are matched to the native version (mobile/package.json's version), so a store build with",
    "this change must carry a new version or older store apps would take bundles built for it. Once the change needs",
    'a new store build, run "npm run bump:mobile <major|minor|patch|X.Y.Z>" and commit the result.',
  ].join("\n");
}

function main() {
  const root = join(dirname(fileURLToPath(import.meta.url)), "..");
  const request = process.argv[2];
  if (!request || process.argv.length > 3) throw new Error(usage);

  if (request === "--check") {
    const problem = checkNativeVersion(root);
    if (problem) throw new Error(problem);
    console.log(`Mobile version ${mobileVersion(root)} matches the native side recorded in ${recordPath}.`);
    return;
  }
  if (request === "--record") {
    const { version } = writeRecord(root);
    console.log(`Recorded the native side for mobile version ${version} in ${recordPath}.`);
    return;
  }

  const current = mobileVersion(root);
  let next;
  try {
    next = nextVersion(current, request);
  } catch (error) {
    // version.mjs names the server's bump command; a bad request here is about the mobile one.
    throw error.message === versionUsage ? new Error(usage) : error;
  }
  if (next === current) throw new Error(`Mobile version is already ${current}`);
  const updates = versionFiles.map((file) => ({
    path: file.path,
    text: replaceVersion(readFileSync(join(root, file.path), "utf8"), file, current, next),
  }));
  for (const { path, text } of updates) writeFileSync(join(root, path), text);
  writeRecord(root);
  console.log(
    `Bumped mobile version ${current} -> ${next} in ${versionFiles.map((file) => file.path).join(", ")} ` +
      `and recorded the native side in ${recordPath}.`,
  );
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  try {
    main();
  } catch (error) {
    console.error(error.message);
    process.exit(1);
  }
}
