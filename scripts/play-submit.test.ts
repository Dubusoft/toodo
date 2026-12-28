// @vitest-environment node
import { describe, expect, it } from "vitest";
import { checkManifestVersion, submitToProduction } from "./play-submit.mjs";

// Google Play in memory: an edit's changes count only once it is committed.
function play(production: { releaseName: string; versionCode: number; state: string }[]) {
  const calls: string[] = [];
  let track: any;
  async function request(method: string, path: string, { json }: { json?: any } = {}) {
    const call = `${method} ${path.replace(/^.*com\.dubusoft\.toodo\//, "")}`;
    calls.push(call);
    if (call === "GET tracks/production/releases") {
      return {
        releases: production.map(({ releaseName, versionCode, state }) => ({
          releaseName,
          activeArtifacts: [{ versionCode }],
          releaseLifecycleState: `RELEASE_LIFECYCLE_STATE_${state}`,
        })),
      };
    }
    if (call === "POST edits") return { id: "1" };
    if (call === "POST edits/1/bundles?uploadType=media") return { versionCode: 1200 };
    if (call === "GET edits/1/listings") return { listings: [{ language: "en-US" }, { language: "ko-KR" }] };
    if (call === "PUT edits/1/tracks/production") track = json;
    return null;
  }
  return { request, calls, track: () => track };
}

const notes = { en: "Better.", ko: "Improved." };
const release = { version: "1.0.4", aab: "aab", notes, validateOnly: false };
const live = { releaseName: "962 (1.0.1)", versionCode: 962, state: "PUBLISHED" };
const committed = "POST edits/1:commit";

describe("submitToProduction", () => {
  it("commits a full release of the version with notes for every store language", async () => {
    const store = play([live]);
    await submitToProduction(store.request, release);
    expect(store.track()).toEqual({
      track: "production",
      releases: [
        {
          name: "1200 (1.0.4)",
          versionCodes: ["1200"],
          status: "completed",
          releaseNotes: [
            { language: "en-US", text: "Better." },
            { language: "ko-KR", text: "Improved." },
          ],
        },
      ],
    });
    expect(store.calls.at(-1)).toBe(committed);
  });

  it("leaves a version alone that is in review or released, and submits a rejected one again", async () => {
    for (const state of ["IN_REVIEW", "APPROVED_NOT_PUBLISHED", "PUBLISHED"]) {
      const store = play([live, { releaseName: "1150 (1.0.4)", versionCode: 1150, state }]);
      await submitToProduction(store.request, release);
      expect(store.calls).toEqual(["GET tracks/production/releases"]);
    }
    const rejected = play([live, { releaseName: "1150 (1.0.4)", versionCode: 1150, state: "NOT_APPROVED" }]);
    await submitToProduction(rejected.request, release);
    expect(rejected.calls).toContain(committed);
  });

  it("never commits over a newer build or when only validating", async () => {
    const newer = play([{ releaseName: "1300 (1.0.5)", versionCode: 1300, state: "IN_REVIEW" }]);
    await expect(submitToProduction(newer.request, release)).rejects.toThrow("newer versionCode 1300");
    expect(newer.calls).not.toContain(committed);
    const checked = play([live]);
    await submitToProduction(checked.request, { ...release, validateOnly: true });
    expect(checked.calls.slice(-2)).toEqual(["POST edits/1:validate", "DELETE edits/1"]);
  });
});

describe("checkManifestVersion", () => {
  it("accepts only the production build of the version", () => {
    expect(() => checkManifestVersion("versionName\x121.0.4\x18", "1.0.4")).not.toThrow();
    expect(() => checkManifestVersion("versionName\x121.0.4-dev\x18", "1.0.4")).toThrow("test build");
    expect(() => checkManifestVersion("versionName\x121.0.3\x18", "1.0.4")).toThrow("not version 1.0.4");
  });
});
