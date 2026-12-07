// @vitest-environment node
import { describe, expect, it } from "vitest";
import { parseArgs, SEMVER } from "./npm-args.mjs";

describe("SEMVER", () => {
  it("accepts releases, prereleases, and build metadata", () => {
    for (const version of ["0.0.0", "1.3.2", "10.20.30", "1.3.2-dev.7", "1.0.0-rc-1", "1.0.0+build.5", "1.0.0-beta.2+sha.abc"]) {
      expect(SEMVER.test(version), version).toBe(true);
    }
  });

  it("rejects partial, prefixed, and leading-zero versions", () => {
    for (const version of ["1.3", "v1.3.2", "01.3.2", "1.03.2", "1.3.2-", "1.3.2-dev..7", "1.3.2+", " 1.3.2", "1.3.2.4", ""]) {
      expect(SEMVER.test(version), version).toBe(false);
    }
  });
});

describe("parseArgs", () => {
  it("reads flag and value pairs", () => {
    expect(parseArgs(["--version", "1.0.0", "--assets", "dist-release", "--out", "dist-npm"])).toEqual({
      version: "1.0.0",
      assets: "dist-release",
      out: "dist-npm",
    });
  });

  it("rejects an unknown flag, a flag without a value, and missing flags", () => {
    expect(() => parseArgs(["--bogus", "x"])).toThrow('unknown argument "--bogus"');
    expect(() => parseArgs(["--version", "--assets", "a"])).toThrow("--version needs a value");
    expect(() => parseArgs(["--version", "1.0.0", "--out"])).toThrow("--out needs a value");
    expect(() => parseArgs(["--assets", "a", "--out", "o"])).toThrow("missing --version");
    expect(() => parseArgs(["--version", "1.0.0", "--out", "o"])).toThrow("missing --assets");
  });
});
