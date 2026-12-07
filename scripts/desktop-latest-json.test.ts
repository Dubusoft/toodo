// @vitest-environment node
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { buildLatestJson } from "./desktop-latest-json.mjs";

let dir: string;
let mac: string;
let win: string;
const now = new Date("2026-12-03T01:02:03.000Z");

beforeAll(() => {
  dir = mkdtempSync(join(tmpdir(), "latest-json-"));
  mac = join(dir, "Toodo.app.tar.gz");
  win = join(dir, "Toodo_1.2.3_x64-setup.exe");
  writeFileSync(`${mac}.sig`, "mac-signature\n");
  writeFileSync(`${win}.sig`, "win-signature\n");
});

afterAll(() => rmSync(dir, { recursive: true, force: true }));

describe("buildLatestJson", () => {
  it("builds a two-platform manifest with the default base URL", () => {
    expect(
      buildLatestJson({
        version: "1.2.3",
        notes: "Fixes.",
        artifacts: { "darwin-aarch64": mac, "windows-x86_64": win },
        now,
      }),
    ).toEqual({
      version: "1.2.3",
      notes: "Fixes.",
      pub_date: "2026-12-03T01:02:03.000Z",
      platforms: {
        "darwin-aarch64": {
          signature: "mac-signature",
          url: "https://github.com/Dubusoft/toodo/releases/download/v1.2.3/Toodo.app.tar.gz",
        },
        "windows-x86_64": {
          signature: "win-signature",
          url: "https://github.com/Dubusoft/toodo/releases/download/v1.2.3/Toodo_1.2.3_x64-setup.exe",
        },
      },
    });
  });

  it("uses a given base URL without its trailing slash", () => {
    const manifest = buildLatestJson({
      version: "1.2.3",
      baseUrl: "https://example.test/dl/",
      artifacts: { "darwin-aarch64": mac },
      now,
    });
    expect(manifest.platforms["darwin-aarch64"].url).toBe("https://example.test/dl/Toodo.app.tar.gz");
  });

  it("fails when a .sig file is missing", () => {
    const bare = join(dir, "Toodo.AppImage");
    expect(() => buildLatestJson({ version: "1.2.3", artifacts: { "linux-x86_64": bare } })).toThrow(
      `linux-x86_64: signature file ${bare}.sig is missing`,
    );
  });

  it("fails on an unknown platform", () => {
    expect(() => buildLatestJson({ version: "1.2.3", artifacts: { "plan9-x86_64": mac } })).toThrow(
      "Unknown platform plan9-x86_64",
    );
  });

  it("fails when the version is not semver", () => {
    expect(() => buildLatestJson({ version: "1.2", artifacts: { "darwin-aarch64": mac } })).toThrow(
      "Version 1.2 is not semver",
    );
  });
});
