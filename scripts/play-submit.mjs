#!/usr/bin/env node
// Sends the Android app's version (mobile/package.json's) to Google Play's production track for review. Play releases
// it to every user as soon as it is approved.
//
// Usage: node scripts/play-submit.mjs <file.aab>                  uploads the AAB and submits it
//        node scripts/play-submit.mjs <file.aab> --validate-only  has Play check the same release, then discards it
// Environment: PLAY_SERVICE_ACCOUNT_JSON (the service account's key file).
//
// Running it again is safe: a version that is already in review or released is left alone. An older version still in
// review is replaced by this one. The dev test app (versionName "<version>-dev") is refused.
import { execFileSync } from "node:child_process";
import { createSign } from "node:crypto";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { mobileVersion } from "./mobile-version.mjs";
import { readReleaseNotes, releaseNote } from "./release-notes.mjs";

const HOST = "https://androidpublisher.googleapis.com";
const APP = "androidpublisher/v3/applications/com.dubusoft.toodo";
const TRACK = "production";

const SUBMITTED = new Set([
  "RELEASE_LIFECYCLE_STATE_IN_REVIEW",
  "RELEASE_LIFECYCLE_STATE_APPROVED_NOT_PUBLISHED",
  "RELEASE_LIFECYCLE_STATE_PUBLISHED",
]);

const log = (message) => process.stderr.write(`play-submit: ${message}\n`);

// Play's own default name for a release, by which a later run finds the version.
const releaseName = (versionCode, version) => `${versionCode} (${version})`;

async function accessToken(serviceAccount) {
  const encode = (value) => Buffer.from(JSON.stringify(value)).toString("base64url");
  const now = Math.floor(Date.now() / 1000);
  const claims = `${encode({ alg: "RS256", typ: "JWT" })}.${encode({
    iss: serviceAccount.client_email,
    scope: "https://www.googleapis.com/auth/androidpublisher",
    aud: "https://oauth2.googleapis.com/token",
    iat: now,
    exp: now + 60 * 60,
  })}`;
  const signature = createSign("RSA-SHA256").update(claims).sign(serviceAccount.private_key, "base64url");
  const response = await fetch("https://oauth2.googleapis.com/token", {
    method: "POST",
    body: new URLSearchParams({
      grant_type: "urn:ietf:params:oauth:grant-type:jwt-bearer",
      assertion: `${claims}.${signature}`,
    }),
  });
  if (!response.ok) throw new Error(`Google refused the service account: ${response.status}`);
  return (await response.json()).access_token;
}

function createClient(token) {
  return async function request(method, path, { json, bytes } = {}) {
    const response = await fetch(`${HOST}/${path}`, {
      method,
      headers: {
        Authorization: `Bearer ${token}`,
        ...(json ? { "Content-Type": "application/json" } : {}),
        ...(bytes ? { "Content-Type": "application/octet-stream" } : {}),
      },
      body: json ? JSON.stringify(json) : bytes,
    });
    const text = await response.text();
    if (!response.ok) {
      let reason = response.statusText;
      try {
        reason = JSON.parse(text).error?.message ?? reason;
      } catch {
        // Not a JSON error document; the status text stands.
      }
      throw new Error(`Google Play ${method} ${path} failed: ${response.status} ${reason}`);
    }
    return text ? JSON.parse(text) : null;
  };
}

// The compiled manifest holds the versionName as plain text.
export function checkManifestVersion(manifest, version) {
  if (manifest.includes(`${version}-`)) throw new Error("the AAB is a test build, which must never reach production");
  if (!manifest.includes(version)) throw new Error(`the AAB is not version ${version}`);
}

export async function submitToProduction(request, { version, aab, notes, validateOnly }) {
  const { releases = [] } = await request("GET", `${APP}/tracks/${TRACK}/releases`);
  const submitted = releases.find(
    (release) => release.releaseName?.endsWith(` (${version})`) && SUBMITTED.has(release.releaseLifecycleState),
  );
  if (submitted && !validateOnly) {
    log(`${submitted.releaseName} is already submitted (${submitted.releaseLifecycleState}): nothing to do`);
    return;
  }

  const edit = `${APP}/edits/${(await request("POST", `${APP}/edits`, { json: {} })).id}`;
  const { versionCode } = await request("POST", `upload/${edit}/bundles?uploadType=media`, { bytes: aab });
  const newer = releases.flatMap((release) => release.activeArtifacts ?? []).find((a) => a.versionCode > versionCode);
  if (newer) throw new Error(`production already has the newer versionCode ${newer.versionCode}`);
  const { listings } = await request("GET", `${edit}/listings`);
  const release = {
    name: releaseName(versionCode, version),
    versionCodes: [String(versionCode)],
    status: "completed",
    releaseNotes: listings.map(({ language }) => ({ language, text: releaseNote(notes, language) })),
  };
  await request("PUT", `${edit}/tracks/${TRACK}`, { json: { track: TRACK, releases: [release] } });
  await request("POST", `${edit}:validate`);
  if (validateOnly) {
    await request("DELETE", edit);
    log(`Play accepts ${release.name} for ${TRACK}; nothing was submitted`);
    return;
  }
  await request("POST", `${edit}:commit`);
  log(`submitted ${release.name} to ${TRACK}`);
}

async function main() {
  const { values, positionals } = parseArgs({
    options: { "validate-only": { type: "boolean", default: false } },
    allowPositionals: true,
  });
  const [file] = positionals;
  if (!file) throw new Error("Usage: node scripts/play-submit.mjs <file.aab> [--validate-only]");
  if (!process.env.PLAY_SERVICE_ACCOUNT_JSON) throw new Error("PLAY_SERVICE_ACCOUNT_JSON is not set");
  const root = join(dirname(fileURLToPath(import.meta.url)), "..");
  const version = mobileVersion(root);
  checkManifestVersion(execFileSync("unzip", ["-p", file, "base/manifest/AndroidManifest.xml"]), version);
  const request = createClient(await accessToken(JSON.parse(process.env.PLAY_SERVICE_ACCOUNT_JSON)));
  await submitToProduction(request, {
    version,
    aab: readFileSync(file),
    notes: readReleaseNotes(root, version),
    validateOnly: values["validate-only"],
  });
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  main().catch((error) => {
    // The message only, never the request headers.
    log(error.message);
    process.exit(1);
  });
}
