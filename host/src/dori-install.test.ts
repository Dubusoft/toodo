import { describe, expect, test } from "bun:test";

import { atLeast, bunAsset, reportedVersion } from "./dori-install.ts";

describe("bun's release asset", () => {
  test("is named per platform, musl, and the baseline build on x64", () => {
    expect(bunAsset("darwin", "arm64", false)).toBe("bun-darwin-aarch64");
    expect(bunAsset("darwin", "x64", false)).toBe("bun-darwin-x64-baseline");
    expect(bunAsset("linux", "arm64", false)).toBe("bun-linux-aarch64");
    expect(bunAsset("linux", "x64", false)).toBe("bun-linux-x64-baseline");
    expect(bunAsset("linux", "arm64", true)).toBe("bun-linux-aarch64-musl");
    expect(bunAsset("linux", "x64", true)).toBe("bun-linux-x64-musl-baseline");
    expect(bunAsset("win32", "x64", false)).toBe("bun-windows-x64-baseline");
    expect(() => bunAsset("win32", "arm64", false)).toThrow("Dori runs on Windows on x64 only");
  });
});

describe("tool versions", () => {
  test("are read from the first line --version prints", () => {
    expect(reportedVersion("hc 0.1.22\n", "hc")).toBe("0.1.22");
    expect(reportedVersion("omo 5.1.84 (engine: senpi 2026.11.23; scheme nodef)", "omo")).toBe("5.1.84");
    expect(reportedVersion("command not found", "omo")).toBeUndefined();
  });

  test("compare by number, not by text", () => {
    expect(atLeast("0.1.22", "0.1.22")).toBe(true);
    expect(atLeast("0.1.100", "0.1.22")).toBe(true);
    expect(atLeast("0.1.9", "0.1.22")).toBe(false);
    expect(atLeast("6.0.0", "5.1.84")).toBe(true);
  });
});
