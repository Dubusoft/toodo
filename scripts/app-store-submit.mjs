#!/usr/bin/env node
// Submits the iOS app's version (mobile/package.json's) to App Review with the build the iOS workflow uploaded, and
// has Apple release it as soon as it is approved. The app's listing (description, screenshots, review information)
// carries over from the version before; only the "What's new" text is written (scripts/release-notes.mjs).
//
// Usage: node scripts/app-store-submit.mjs plan --build <number>    reads the state only; prints upload=true|false,
//                                                                   whether that build still has to be uploaded
//        node scripts/app-store-submit.mjs submit --build <number>  waits for the build to be processed and submits it
// Environment: ASC_KEY_ID, ASC_ISSUER_ID, ASC_API_KEY_P8 (PEM text of the .p8 key).
//
// Running it again is safe: a version that is already submitted or released is left alone, and a half-done submission
// is completed. An older version still in review is withdrawn and becomes this one, because App Store Connect holds
// one unreleased version at a time.
import { dirname, join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { AscError, ascCredentials, createClient } from "./asc-client.mjs";
import { mobileVersion } from "./mobile-version.mjs";
import { readReleaseNotes, releaseNote } from "./release-notes.mjs";
import { compareVersions } from "./version.mjs";

const BUNDLE_ID = "com.dubusoft.toodo";
const POLL_MS = 30_000;
// Apple usually processes a build within minutes; the workflow job's own limit is longer than this.
const MAX_POLLS = 90;

// The states of a version that can still be changed and submitted. Every other state is under review, approved, or
// released.
const EDITABLE = new Set([
  "PREPARE_FOR_SUBMISSION",
  "READY_FOR_REVIEW",
  "DEVELOPER_REJECTED",
  "REJECTED",
  "METADATA_REJECTED",
  "INVALID_BINARY",
]);

const log = (message) => process.stderr.write(`app-store-submit: ${message}\n`);

async function findApp(api) {
  const { data } = await api.list(`/v1/apps?filter[bundleId]=${BUNDLE_ID}`);
  // The filter also matches longer ids; keep the exact one.
  const app = data.find((candidate) => candidate.attributes.bundleId === BUNDLE_ID);
  if (!app) throw new AscError(`no app with bundle id ${BUNDLE_ID}`);
  return app.id;
}

async function listVersions(api, appId) {
  const { data } = await api.list(`/v1/apps/${appId}/appStoreVersions?filter[platform]=IOS&limit=200`);
  return data;
}

async function findBuild(api, appId, version, build) {
  const { data } = await api.list(
    `/v1/builds?filter[app]=${appId}&filter[version]=${build}&filter[preReleaseVersion.version]=${version}`,
  );
  return data[0];
}

// What is left to do for `version`. Refuses when App Store Connect has a newer version, so a re-run of an old release
// never replaces the one after it.
export async function planRelease(api, { version, build }) {
  const appId = await findApp(api);
  const versions = await listVersions(api, appId);
  const newer = versions.find(({ attributes }) => compareVersions(attributes.versionString, version) > 0);
  if (newer) throw new AscError(`App Store Connect already has the newer version ${newer.attributes.versionString}`);
  const record = versions.find(({ attributes }) => compareVersions(attributes.versionString, version) === 0);
  const state = record?.attributes.appVersionState;
  const submitted = record !== undefined && !EDITABLE.has(state);
  const upload = !submitted && !(await findBuild(api, appId, version, build));
  return { appId, state, submitted, upload };
}

async function poll(what, wait, probe) {
  for (let i = 0; i < MAX_POLLS; i++) {
    const result = await probe();
    if (result) return result;
    await wait(POLL_MS);
  }
  throw new AscError(`gave up waiting for ${what}`);
}

async function processedBuild(api, appId, version, build, wait) {
  log(`waiting for build ${build} to be processed`);
  return poll(`build ${build} of ${version}`, wait, async () => {
    const found = await findBuild(api, appId, version, build);
    const state = found?.attributes.processingState;
    if (state === "FAILED" || state === "INVALID") {
      throw new AscError(`App Store Connect refused build ${build}: ${state}`);
    }
    return state === "VALID" ? found : undefined;
  });
}

const submissionsPath = (appId, states) =>
  `/v1/reviewSubmissions?filter[app]=${appId}&filter[platform]=IOS&filter[state]=${states}`;

async function updateSubmission(api, id, attributes) {
  const { data } = await api.request("PATCH", `/v1/reviewSubmissions/${id}`, {
    data: { type: "reviewSubmissions", id, attributes },
  });
  return data;
}

// Withdraws an app version that is still in review or was rejected: it blocks both a new version and a new submission.
async function withdrawOpenSubmissions(api, appId, wait) {
  const path = submissionsPath(appId, "WAITING_FOR_REVIEW,IN_REVIEW,UNRESOLVED_ISSUES");
  const { data } = await api.list(`${path}&include=appStoreVersionForReview`);
  for (const { id, relationships } of data) {
    if (!relationships?.appStoreVersionForReview?.data) continue;
    log(`withdrawing review submission ${id}`);
    await updateSubmission(api, id, { canceled: true });
    await poll(`review submission ${id} to be withdrawn`, wait, async () => {
      const submission = await api.request("GET", `/v1/reviewSubmissions/${id}`);
      return submission.data.attributes.state === "COMPLETE";
    });
  }
}

async function ensureVersion(api, appId, version) {
  const attributes = { versionString: version, releaseType: "AFTER_APPROVAL" };
  const open = (await listVersions(api, appId)).find((record) => EDITABLE.has(record.attributes.appVersionState));
  if (open) {
    log(`using the open version ${open.attributes.versionString}`);
    await api.request("PATCH", `/v1/appStoreVersions/${open.id}`, {
      data: { type: "appStoreVersions", id: open.id, attributes },
    });
    return open.id;
  }
  log(`creating version ${version}`);
  const created = await api.request("POST", "/v1/appStoreVersions", {
    data: {
      type: "appStoreVersions",
      attributes: { platform: "IOS", ...attributes },
      relationships: { app: { data: { type: "apps", id: appId } } },
    },
  });
  return created.data.id;
}

async function writeReleaseNotes(api, versionId, notes) {
  const { data } = await api.list(`/v1/appStoreVersions/${versionId}/appStoreVersionLocalizations`);
  for (const { id, attributes } of data) {
    await api.request("PATCH", `/v1/appStoreVersionLocalizations/${id}`, {
      data: {
        type: "appStoreVersionLocalizations",
        id,
        attributes: { whatsNew: releaseNote(notes, attributes.locale) },
      },
    });
  }
}

// Reuses the draft submission an interrupted run left, with its item.
async function draftSubmission(api, appId, versionId) {
  const drafts = await api.list(submissionsPath(appId, "READY_FOR_REVIEW"));
  let submission = drafts.data[0];
  if (!submission) {
    const created = await api.request("POST", "/v1/reviewSubmissions", {
      data: {
        type: "reviewSubmissions",
        attributes: { platform: "IOS" },
        relationships: { app: { data: { type: "apps", id: appId } } },
      },
    });
    submission = created.data;
  }
  const items = await api.list(`/v1/reviewSubmissions/${submission.id}/items?include=appStoreVersion`);
  if (!items.data.some((item) => item.relationships?.appStoreVersion?.data?.id === versionId)) {
    await api.request("POST", "/v1/reviewSubmissionItems", {
      data: {
        type: "reviewSubmissionItems",
        relationships: {
          reviewSubmission: { data: { type: "reviewSubmissions", id: submission.id } },
          appStoreVersion: { data: { type: "appStoreVersions", id: versionId } },
        },
      },
    });
  }
  return submission.id;
}

export async function submitForReview(api, { version, build, notes, wait = sleep }) {
  const { appId, state, submitted } = await planRelease(api, { version, build });
  if (submitted) {
    log(`${version} is already submitted (${state}): nothing to do`);
    return;
  }
  const { id: buildId } = await processedBuild(api, appId, version, build, wait);
  await withdrawOpenSubmissions(api, appId, wait);
  const versionId = await ensureVersion(api, appId, version);
  await writeReleaseNotes(api, versionId, notes);
  await api.request("PATCH", `/v1/appStoreVersions/${versionId}/relationships/build`, {
    data: { type: "builds", id: buildId },
  });
  const submissionId = await draftSubmission(api, appId, versionId);
  const submission = await updateSubmission(api, submissionId, { submitted: true });
  log(`submitted ${version} (build ${build}) for review: ${submission.attributes.state}`);
}

async function main() {
  const usage = "Usage: node scripts/app-store-submit.mjs <plan|submit> --build <number>";
  const { values, positionals } = parseArgs({ options: { build: { type: "string" } }, allowPositionals: true });
  const [mode] = positionals;
  if (!["plan", "submit"].includes(mode) || !/^[1-9]\d*$/.test(values.build ?? "")) throw new AscError(usage);
  const root = join(dirname(fileURLToPath(import.meta.url)), "..");
  const version = mobileVersion(root);
  const notes = readReleaseNotes(root, version);
  const api = createClient(ascCredentials(process.env));
  if (mode === "submit") {
    await submitForReview(api, { version, build: values.build, notes });
    return;
  }
  const { state, submitted, upload } = await planRelease(api, { version, build: values.build });
  log(`${version}: ${submitted ? "already submitted" : "to be submitted"} (${state ?? "no such version yet"})`);
  process.stdout.write(`upload=${upload}\n`);
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  main().catch((error) => {
    // The message only, never the request headers.
    log(error.message);
    process.exit(1);
  });
}
