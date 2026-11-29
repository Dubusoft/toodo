import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { VERSION } from "../../server/src/http/version.ts";
import { type Deps, init, type Install, localUrl, MARKER, paths, renderPlist, renderUnit } from "./install.ts";

const INSTALL: Install = { manager: "systemd", listen: "127.0.0.1:47616", dataDir: "/home/me/data dir", lib: "/home/me/.local/lib/toodo" };

let home = "";
afterEach(() => { rmSync(home, { recursive: true, force: true }); });

/** Deps over a scratch HOME whose bundle is `home/bundle`; the address answers while `answers()` holds. */
const deps = (answers: () => boolean, lines: string[] = []): Deps => {
  home = mkdtempSync(join(tmpdir(), "toodo-install-"));
  mkdirSync(join(home, "bundle", "bin"), { recursive: true });
  mkdirSync(join(home, "bundle", "web"), { recursive: true });
  writeFileSync(join(home, "bundle", "bin", "toodo"), "#!/bin/sh\n", { mode: 0o755 });
  writeFileSync(join(home, "bundle", "web", "index.html"), "<div id=\"root\"></div>");
  return {
    env: { HOME: home },
    run: async () => ({ code: 1, out: "" }),
    platform: "linux",
    exe: join(home, "bundle", "bin", "toodo"),
    log: (line) => { lines.push(line); },
    fetch: async (input) => {
      if (!answers()) throw new Error("ECONNREFUSED");
      return new Response("", { status: String(input).includes("/api/") ? 401 : 200 });
    },
    sleep: async () => {},
    uid: 501,
  };
};

describe("address", () => {
  test("a wildcard address is checked through loopback", () => {
    expect(localUrl("127.0.0.1:47616")).toBe("http://127.0.0.1:47616");
    expect(localUrl("0.0.0.0:8080")).toBe("http://127.0.0.1:8080");
    expect(localUrl("[::]:8080")).toBe("http://[::1]:8080");
  });
});

describe("service files", () => {
  test("the unit runs toodo serve from the bundle with the install's settings", () => {
    const unit = renderUnit(INSTALL);
    expect(unit.startsWith(MARKER)).toBe(true);
    expect(unit).toContain("ExecStart=/home/me/.local/lib/toodo/bin/toodo serve");
    expect(unit).toContain('Environment="TOODO_DATA_DIR=/home/me/data dir"');
    expect(unit).toContain("Environment=TOODO_WEB_DIR=/home/me/.local/lib/toodo/web");
  });

  test("the plist runs the same command and logs to the data directory", () => {
    const plist = renderPlist({ ...INSTALL, manager: "launchd" });
    expect(plist).toContain("<string>/home/me/.local/lib/toodo/bin/toodo</string><string>serve</string>");
    expect(plist).toContain("<key>TOODO_LISTEN</key><string>127.0.0.1:47616</string>");
    expect(plist).toContain("<string>/home/me/data dir/server.log</string>");
  });
});

describe("init", () => {
  test("refuses a unit it did not write", async () => {
    const d = deps(() => false);
    mkdirSync(join(home, ".config", "systemd", "user"), { recursive: true });
    writeFileSync(paths(d.env).unit, "[Service]\nExecStart=bun host/src/main.ts\n");
    await expect(init(d, ["--no-service"])).rejects.toThrow("was not written by toodo init");
  });

  test("refuses while a 1.x service is installed", async () => {
    const d = deps(() => false);
    mkdirSync(join(home, ".config", "systemd", "user"), { recursive: true });
    writeFileSync(join(home, ".config", "systemd", "user", "toodo-server.service"), "[Service]\n");
    await expect(init(d, ["--no-service"])).rejects.toThrow("runs Toodo 1.x");
  });

  test("refuses an address another server already answers on", async () => {
    const d = deps(() => true);
    await expect(init(d, ["--no-service", "--port", "47999"])).rejects.toThrow("a server already answers on http://127.0.0.1:47999");
  });

  test("installs the bundle, records the install, and reports the server once it answers", async () => {
    const lines: string[] = [];
    const data = () => join(home, "data");
    const d = deps(() => existsSync(join(data(), "server.pid")), lines);
    expect(await init(d, ["--no-service", "--no-mcp", "--port", "47998", "--data-dir", data()])).toBe(0);
    const p = paths(d.env);
    expect(readFileSync(join(p.lib, "web", "index.html"), "utf8")).toContain("root");
    expect(JSON.parse(readFileSync(join(p.config, "install.json"), "utf8"))).toEqual({
      manager: "process", listen: "127.0.0.1:47998", dataDir: data(), lib: p.lib,
    });
    expect(readFileSync(join(p.config, "data-dir"), "utf8")).toBe(`${data()}\n`);
    expect(lines).toContain(`Toodo ${VERSION} is running on http://127.0.0.1:47998`);
  });
});
