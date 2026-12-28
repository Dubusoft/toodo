// @vitest-environment node
import { describe, expect, it } from "vitest";
import { planRelease, submitForReview } from "./app-store-submit.mjs";

const notes = { en: "Better.", ko: "Improved." };
type Version = { versionString: string; appVersionState: string; build?: string; releaseType?: string };
type Submission = { state: string; version?: string };

// App Store Connect in memory, with the rules the script relies on: one unreleased version at a time, and a version
// is submitted only with a processed build.
function appStore(versions: Record<string, Version>, processing = ["VALID"]) {
  const submissions: Record<string, Submission> = {};
  const whatsNew: Record<string, string> = {};
  const writes: string[] = [];
  const editable = ["PREPARE_FOR_SUBMISSION", "DEVELOPER_REJECTED", "REJECTED"];
  const link = (id?: string) => ({ data: id ? { id } : null });

  async function list(path: string) {
    const url = new URL(path, "https://asc.test");
    const parts = url.pathname.split("/").slice(2);
    if (parts[0] === "apps" && parts.length === 1) {
      return { data: [{ id: "app", attributes: { bundleId: "com.dubusoft.toodo" } }] };
    }
    if (parts[2] === "appStoreVersions") {
      return { data: Object.entries(versions).map(([id, attributes]) => ({ id, attributes })) };
    }
    if (parts[0] === "builds") {
      const processingState = processing.length > 1 ? processing.shift() : processing[0];
      return { data: processingState ? [{ id: "build", attributes: { processingState } }] : [] };
    }
    if (parts[2] === "appStoreVersionLocalizations") {
      return { data: ["en-US", "ko"].map((locale) => ({ id: locale, attributes: { locale } })) };
    }
    if (parts[2] === "items") {
      const { version } = submissions[parts[1]];
      return { data: version ? [{ relationships: { appStoreVersion: link(version) } }] : [] };
    }
    const states = url.searchParams.get("filter[state]")?.split(",") ?? [];
    return {
      data: Object.entries(submissions)
        .filter(([, { state }]) => states.includes(state))
        .map(([id, { version }]) => ({ id, relationships: { appStoreVersionForReview: link(version) } })),
    };
  }

  async function request(method: string, path: string, body?: { data: any }) {
    const [type, id, , relation] = path.split("/").slice(2);
    if (method === "GET") return { data: { attributes: submissions[id] } };
    writes.push(`${method} ${path}`);
    const { attributes, relationships } = body!.data;
    if (type === "appStoreVersions" && relation === "build") {
      versions[id].build = body!.data.id;
    } else if (type === "appStoreVersions" && method === "POST") {
      if (Object.values(versions).some((v) => v.appVersionState !== "READY_FOR_DISTRIBUTION")) throw new Error("409");
      versions.created = { ...attributes, appVersionState: "PREPARE_FOR_SUBMISSION" };
      return { data: { id: "created" } };
    } else if (type === "appStoreVersions") {
      if (!editable.includes(versions[id].appVersionState)) throw new Error("409");
      Object.assign(versions[id], attributes);
    } else if (type === "appStoreVersionLocalizations") {
      whatsNew[id] = attributes.whatsNew;
    } else if (type === "reviewSubmissionItems") {
      submissions[relationships.reviewSubmission.data.id].version = relationships.appStoreVersion.data.id;
    } else if (method === "POST") {
      submissions.draft = { state: "READY_FOR_REVIEW" };
      return { data: { id: "draft" } };
    } else if (attributes.canceled) {
      submissions[id].state = "COMPLETE";
      versions[submissions[id].version!].appVersionState = "DEVELOPER_REJECTED";
    } else {
      const version = versions[submissions[id].version!];
      if (!version.build) throw new Error("409");
      version.appVersionState = submissions[id].state = "WAITING_FOR_REVIEW";
    }
    return { data: { attributes: submissions[id] } };
  }

  return { api: { list, request }, versions, submissions, whatsNew, writes };
}

const live = { versionString: "1.0.1", appVersionState: "READY_FOR_DISTRIBUTION" };
const release = { version: "1.0.4", build: "105", notes, wait: async () => {} };

describe("submitForReview", () => {
  it("submits a new version with its processed build and notes, to be released on approval", async () => {
    const store = appStore({ live: { ...live } }, ["PROCESSING", "PROCESSING", "VALID"]);
    await submitForReview(store.api, release);
    expect(store.versions.created).toMatchObject({
      versionString: "1.0.4",
      releaseType: "AFTER_APPROVAL",
      build: "build",
      appVersionState: "WAITING_FOR_REVIEW",
    });
    expect(store.whatsNew).toEqual({ "en-US": "Better.", ko: "Improved." });
  });

  it("changes nothing when the version is already in review or released", async () => {
    for (const appVersionState of ["WAITING_FOR_REVIEW", "IN_REVIEW", "READY_FOR_DISTRIBUTION"]) {
      const store = appStore({ live: { ...live }, same: { versionString: "1.0.4", appVersionState } });
      await submitForReview(store.api, { ...release, build: "106" });
      expect(store.writes).toEqual([]);
    }
  });

  it("completes a run that stopped before the submission", async () => {
    const store = appStore({
      live: { ...live },
      open: { versionString: "1.0.4", appVersionState: "PREPARE_FOR_SUBMISSION" },
    });
    store.submissions.draft = { state: "READY_FOR_REVIEW", version: "open" };
    await submitForReview(store.api, release);
    expect(store.versions.open.appVersionState).toBe("WAITING_FOR_REVIEW");
    expect(store.writes.filter((write) => write.startsWith("POST"))).toEqual([]);
  });

  it("turns an older version still in review into the new one", async () => {
    const store = appStore({
      live: { ...live },
      old: { versionString: "1.0.3", appVersionState: "WAITING_FOR_REVIEW", build: "old" },
    });
    store.submissions.old = { state: "WAITING_FOR_REVIEW", version: "old" };
    await submitForReview(store.api, release);
    expect(store.submissions.old.state).toBe("COMPLETE");
    expect(store.versions.old).toMatchObject({
      versionString: "1.0.4",
      build: "build",
      appVersionState: "WAITING_FOR_REVIEW",
    });
  });

  it("fails without submitting when the build is refused or never processed", async () => {
    for (const state of ["INVALID", "PROCESSING"]) {
      const store = appStore({ live: { ...live } }, [state]);
      await expect(submitForReview(store.api, release)).rejects.toThrow("105");
      expect(store.writes).toEqual([]);
    }
  });
});

describe("planRelease", () => {
  it("asks for an upload only while the version is open and lacks the build", async () => {
    const open = { live: { ...live } };
    expect(await planRelease(appStore(open, []).api, release)).toMatchObject({ submitted: false, upload: true });
    expect(await planRelease(appStore(open).api, release)).toMatchObject({ submitted: false, upload: false });
    const submitted = await planRelease(appStore(open, []).api, { version: "1.0.1", build: "105" });
    expect(submitted).toMatchObject({ submitted: true, upload: false });
  });

  it("refuses a version older than one App Store Connect has", async () => {
    const store = appStore({ live: { ...live, versionString: "1.0.10" } });
    await expect(planRelease(store.api, release)).rejects.toThrow("newer version 1.0.10");
  });
});
