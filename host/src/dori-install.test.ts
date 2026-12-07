import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

import type { Deps } from "./install/lifecycle.ts";
import { atLeast, bunAsset, installBun, reportedVersion } from "./dori-install.ts";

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

describe("installing bun", () => {
  const ASSET = "bun-windows-x64-baseline";
  const homes: string[] = [];
  afterEach(() => {
    for (const home of homes.splice(0)) rmSync(home, { recursive: true, force: true });
  });

  /** A home whose bin directory holds `files`; each file's content is the version its fake bun reports. */
  const homeWith = (files: Record<string, string>): { home: string; bin: string } => {
    const home = mkdtempSync(join(tmpdir(), "dori-install-"));
    homes.push(home);
    const bin = join(home, ".local", "lib", "toodo-bun", "bin");
    mkdirSync(bin, { recursive: true });
    for (const [name, content] of Object.entries(files)) writeFileSync(join(bin, name), content);
    return { home, bin };
  };

  /** Fakes curl and tar to write a release holding a bun that reports `NEW`; any other command reads the version from the file it runs. */
  const depsFor = (platform: string): Deps => {
    const exe = platform === "win32" ? "bun.exe" : "bun";
    const run = async (argv: readonly string[]) => {
      if (argv[0] === "curl") {
        const target = argv[argv.indexOf("-o") + 1]!;
        if (target.endsWith(".zip")) writeFileSync(target, "zip");
        else writeFileSync(target, `${new Bun.CryptoHasher("sha256").update("zip").digest("hex")}  ${ASSET}.zip\n`);
        return { code: 0, out: "" };
      }
      if (argv[0] === "tar" || argv[0] === "unzip") {
        const work = argv[argv.indexOf(argv[0] === "tar" ? "-C" : "-d") + 1]!;
        mkdirSync(join(work, ASSET), { recursive: true });
        writeFileSync(join(work, ASSET, exe), "NEW");
        return { code: 0, out: "" };
      }
      return existsSync(argv[0]!) ? { code: 0, out: readFileSync(argv[0]!, "utf8") } : { code: 127, out: "" };
    };
    return { platform, run, log: () => {}, env: {} } as unknown as Deps;
  };

  test("on Windows moves a running bun.exe aside and puts the new one at the same path", async () => {
    const { home, bin } = homeWith({ "bun.exe": "OLD" });
    const bun = await installBun(depsFor("win32"), home, "NEW", ASSET);
    expect(bun).toBe(join(bin, "bun.exe"));
    expect(readFileSync(bun, "utf8")).toBe("NEW");
    const aside = readdirSync(bin).filter((name) => name.startsWith("bun.exe.old-"));
    expect(aside).toHaveLength(1);
    expect(readFileSync(join(bin, aside[0]!), "utf8")).toBe("OLD");
  });

  test("on Windows removes a bun.exe.old-* left by an earlier install", async () => {
    const { home, bin } = homeWith({ "bun.exe": "OLD", "bun.exe.old-123": "STALE" });
    await installBun(depsFor("win32"), home, "NEW", ASSET);
    expect(existsSync(join(bin, "bun.exe.old-123"))).toBe(false);
  });

  test("on POSIX replaces bun in place and leaves nothing aside", async () => {
    const { home, bin } = homeWith({ bun: "OLD" });
    const bun = await installBun(depsFor("linux"), home, "NEW", ASSET);
    expect(bun).toBe(join(bin, "bun"));
    expect(readFileSync(bun, "utf8")).toBe("NEW");
    expect(readdirSync(dirname(bun))).toEqual(["bun"]);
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
