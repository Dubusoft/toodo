// @vitest-environment node
import fs from "node:fs";
import { afterEach, describe, expect, it, vi } from "vitest";
import platform from "./lib/platform.js";

const { assetName, platformSuffix } = platform;
const original = {
  platform: Object.getOwnPropertyDescriptor(process, "platform")!,
  arch: Object.getOwnPropertyDescriptor(process, "arch")!,
};

function runOn(os: string, arch: string) {
  Object.defineProperty(process, "platform", { ...original.platform, value: os });
  Object.defineProperty(process, "arch", { ...original.arch, value: arch });
}

function libc(glibcVersionRuntime: string | undefined) {
  vi.spyOn(process.report, "getReport").mockReturnValue({ header: { glibcVersionRuntime } } as never);
}

afterEach(() => {
  Object.defineProperty(process, "platform", original.platform);
  Object.defineProperty(process, "arch", original.arch);
  vi.restoreAllMocks();
});

describe("platformSuffix", () => {
  it("names the macOS asset by architecture", () => {
    runOn("darwin", "arm64");
    expect(platformSuffix()).toBe("darwin-aarch64");
    runOn("darwin", "x64");
    expect(platformSuffix()).toBe("darwin-x86_64");
  });

  it("names the glibc and musl Linux assets from the process report", () => {
    runOn("linux", "x64");
    libc("2.39");
    expect(platformSuffix()).toBe("linux-x86_64");
    runOn("linux", "arm64");
    libc(undefined);
    expect(platformSuffix()).toBe("linux-aarch64-musl");
  });

  it("falls back to ldd when the process report fails", () => {
    runOn("linux", "x64");
    vi.spyOn(process.report, "getReport").mockImplementation(() => {
      throw new Error("no report");
    });
    const readFileSync = vi.spyOn(fs, "readFileSync").mockReturnValue("musl libc (x86_64)");
    expect(platformSuffix()).toBe("linux-x86_64-musl");
    expect(readFileSync).toHaveBeenCalledWith("/usr/bin/ldd", "utf8");
    readFileSync.mockReturnValue("ldd (GNU libc) 2.39");
    expect(platformSuffix()).toBe("linux-x86_64");
  });

  it("names the Windows asset for x64 only", () => {
    runOn("win32", "x64");
    expect(platformSuffix()).toBe("windows-x86_64");
    runOn("win32", "arm64");
    expect(platformSuffix()).toBeNull();
  });

  it("has no asset for other systems or architectures", () => {
    for (const [os, arch] of [["freebsd", "x64"], ["linux", "ia32"], ["darwin", "ppc64"]]) {
      runOn(os, arch);
      expect(platformSuffix(), `${os}/${arch}`).toBeNull();
    }
  });
});

describe("assetName", () => {
  it("is a zip on Windows and a gzipped tarball elsewhere", () => {
    expect(assetName("2.1.0-dev.5", "windows-x86_64")).toBe("toodo-v2.1.0-dev.5-windows-x86_64.zip");
    expect(assetName("2.1.0", "linux-x86_64-musl")).toBe("toodo-v2.1.0-linux-x86_64-musl.tar.gz");
  });
});
