import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, readlinkSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

import { PLAIN_HTTP_WARNING } from "../../server/src/http/config.ts";
import { SETUP_CODE_FILE } from "../../server/src/http/setup.ts";
import { VERSION } from "../../server/src/surface/version.ts";
import { DATABASE_FILE } from "../../server/src/home/data-files.ts";
import { localUrl } from "../../server/src/home/install-record.ts";
import { createDatabase, openWriter } from "../../server/src/storage/database.ts";
import { HC_VERSION, OMO_VERSION } from "./dori-install.ts";
import { init, installCommand, uninstall, update } from "./install.ts";
import type { Deps } from "./install/lifecycle.ts";
import { type Install, paths, readInstall } from "./install/paths.ts";
import { renderTaskScript, renderTaskXml, taskName } from "./install/task-windows.ts";
import { renderPlist } from "./install/unit-launchd.ts";
import { MARKER, renderUnit } from "./install/unit-systemd.ts";
import { JOURNAL_FILE } from "./migrate-home.ts";

const INSTALL: Install = { manager: "systemd", listen: "127.0.0.1:47616", dataDir: "/home/me/data dir", lib: "/home/me/.local/lib/toodo" };

let home = "";
afterEach(() => { rmSync(home, { recursive: true, force: true }); });

/** Deps over a scratch HOME whose bundle, with Dori's source, is `home/bundle`; the address answers while `answers()` holds. */
const deps = (answers: () => boolean, lines: string[] = []): Deps => {
  home = mkdtempSync(join(tmpdir(), "toodo-install-"));
  mkdirSync(join(home, "bundle", "bin"), { recursive: true });
  mkdirSync(join(home, "bundle", "web"), { recursive: true });
  writeFileSync(join(home, "bundle", "bin", "toodo"), "#!/bin/sh\n", { mode: 0o755 });
  writeFileSync(join(home, "bundle", "web", "index.html"), "<div id=\"root\"></div>");
  const scripts = join(home, "bundle", "dori-src", "dori", "skills", "dori-mode", "scripts");
  mkdirSync(join(scripts, "src"), { recursive: true });
  writeFileSync(join(scripts, "package.json"), "{}");
  writeFileSync(join(scripts, "src", "cli.ts"), "");
  return {
    env: { HOME: home },
    run: async () => ({ code: 1, out: "" }),
    attach: async () => 1,
    platform: "linux",
    exe: join(home, "bundle", "bin", "toodo"),
    log: (line) => { lines.push(line); },
    fetch: async (input) => {
      if (!answers()) throw new Error("ECONNREFUSED");
      return new Response("", { status: String(input).includes("/api/") ? 401 : 200 });
    },
    sleep: async () => {},
    uid: 501,
    confirm: async () => undefined,
  };
};

/** `deps` with an MCP token in `home/data` and a `run` that answers `answer`, else as Dori's tools and installers do. */
const doriDeps = (answer: (argv: readonly string[]) => { code: number; out: string } | undefined, lines: string[], ran: string[][]): Deps => {
  const d = deps(() => existsSync(join(home, "data", "server.pid")), lines);
  mkdirSync(join(home, "data"), { recursive: true });
  writeFileSync(join(home, "data", "mcp-token"), "mcp-secret\n");
  mkdirSync(join(home, ".omo", "agent"), { recursive: true });
  writeFileSync(join(home, ".omo", "agent", "mcp.json"), JSON.stringify({ mcpServers: { figma: { type: "http", url: "https://figma.example/mcp" } } }));
  const bun = join(home, ".local", "lib", "toodo-bun", "bin", "bun");
  return {
    ...d,
    env: { HOME: home, PATH: "/usr/bin:/bin" },
    run: async (argv, env) => {
      ran.push([...argv]);
      if (env?.PATH !== undefined) ran.push([`PATH=${env.PATH}`]);
      const answered = answer(argv);
      if (answered) return answered;
      if (argv[0] === "git") return { code: 0, out: "git version 2.50.0" };
      if (argv[0] === bun && argv[1] === "--version") return { code: 0, out: `${Bun.version}\n` };
      if (argv[0] === bun && argv[1] === "install") return { code: 0, out: "" };
      if (argv[0] === bun && argv.at(-2) === "setup") return { code: 0, out: "OK   bun: 1.4.4\nFAIL hc-session: no hc server answers\n     fix: hc server start\nWARN memory: 1 stale entry\n     fix: dori memory prune\nDOCTOR ok=40 warn=2 fail=1\n" };
      if (argv[0] === join(home, ".local", "bin", "hc")) return { code: 0, out: `hc ${HC_VERSION}\n` };
      if (argv[0] === join(home, ".local", "bin", "omo")) return { code: 0, out: `omo ${OMO_VERSION} (engine: senpi)\n` };
      return { code: 1, out: `unexpected ${argv.join(" ")}` };
    },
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
    expect(unit).not.toContain("DORI_BUN");
  });

  test("with Dori the service runs with Dori's bun and the PATH of its tools", () => {
    const unit = renderUnit({ ...INSTALL, dori: { bun: "/home/me/.local/lib/toodo-bun/bin/bun", path: "/home/me/.local/lib/toodo-bun/bin:/home/me/.local/bin:/usr/bin" } });
    expect(unit).toContain("Environment=DORI_BUN=/home/me/.local/lib/toodo-bun/bin/bun");
    expect(unit).toContain("Environment=PATH=/home/me/.local/lib/toodo-bun/bin:/home/me/.local/bin:/usr/bin");
  });

  test("the plist carries TOODO_HOME and DORI_HOME when init ran with them", () => {
    const plist = renderPlist({ ...INSTALL, manager: "launchd" }, { HOME: "/Users/me", TOODO_HOME: "/Users/me/root", DORI_HOME: "/Users/me/old" });
    expect(plist).toContain("<key>TOODO_HOME</key><string>/Users/me/root</string>");
    expect(plist).toContain("<key>DORI_HOME</key><string>/Users/me/old</string>");
  });

  test("the plist runs the same command and logs to the data directory", () => {
    const plist = renderPlist({ ...INSTALL, manager: "launchd" }, { HOME: "/tmp/t<2307>" });
    expect(plist).toContain("<key>HOME</key><string>/tmp/t&lt;2307&gt;</string>");
    expect(plist).not.toContain("TOODO_HOME");
    expect(plist).not.toContain("DORI_HOME");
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

  test("refuses while a standalone Dori supervisor unit is installed", async () => {
    const d = deps(() => false);
    mkdirSync(join(home, ".config", "systemd", "user"), { recursive: true });
    writeFileSync(join(home, ".config", "systemd", "user", "dori-supervisor.service"), "[Service]\nExecStart=dori supervise\n");
    await expect(init(d, ["--no-service"])).rejects.toThrow("runs a standalone Dori supervisor");
  });

  test("refuses an address another server already answers on", async () => {
    const d = deps(() => true);
    await expect(init(d, ["--no-service", "--port", "47999"])).rejects.toThrow("a server already answers on http://127.0.0.1:47999");
  });

  test("installs the bundle, records the install, and reports the server once it answers", async () => {
    const lines: string[] = [];
    const data = () => join(home, "data");
    const d = doriDeps(() => undefined, lines, []);
    expect(await init(d, ["--no-service", "--no-mcp", "--listen", "127.0.0.1:47998", "--data-dir", data()])).toBe(0);
    const p = paths(d.env);
    expect(readFileSync(join(p.lib, "web", "index.html"), "utf8")).toContain("root");
    expect(JSON.parse(readFileSync(join(p.config, "install.json"), "utf8"))).toEqual({
      manager: "process", listen: "127.0.0.1:47998", dataDir: data(), lib: p.lib, dori: readInstall(p)?.dori,
    });
    expect(readFileSync(join(p.config, "data-dir"), "utf8")).toBe(`${data()}\n`);
    expect(lines).toContain(`Toodo ${VERSION} is running on http://127.0.0.1:47998`);
    expect(lines.some((line) => line.includes(PLAIN_HTTP_WARNING))).toBe(false);
  });

  test("a new install listens on every interface; an update keeps its address, and --port changes only the port", async () => {
    const d = doriDeps(() => undefined, [], []);
    const p = paths(d.env);
    // The scratch server (bin/toodo is an empty script) has exited; its pid file is what makes the address answer.
    const pidFile = join(home, "data", "server.pid");
    expect(await init(d, ["--no-service", "--no-mcp", "--data-dir", join(home, "data")])).toBe(0);
    expect(readInstall(p)?.listen).toBe("0.0.0.0:47616");
    rmSync(pidFile);
    expect(await init(d, ["--no-service", "--no-mcp", "--listen", "127.0.0.1:47616"])).toBe(0);
    rmSync(pidFile);
    expect(await init(d, ["--no-service", "--no-mcp"])).toBe(0);
    expect(readInstall(p)?.listen).toBe("127.0.0.1:47616");
    rmSync(pidFile);
    expect(await init(d, ["--no-service", "--no-mcp", "--port", "47990"])).toBe(0);
    expect(readInstall(p)?.listen).toBe("127.0.0.1:47990");
  });

  test("warns about plain HTTP when it listens beyond loopback", async () => {
    const lines: string[] = [];
    const d = doriDeps(() => undefined, lines, []);
    expect(await init(d, ["--no-service", "--no-mcp", "--listen", "0.0.0.0:47997", "--data-dir", join(home, "data")])).toBe(0);
    expect(lines.some((line) => line.includes(PLAIN_HTTP_WARNING))).toBe(true);
  });

  test("a fresh server's setup code heads the numbered next steps, and the MCP commands follow under their own heading", async () => {
    const lines: string[] = [];
    const d = doriDeps(() => undefined, lines, []);
    writeFileSync(join(home, "data", SETUP_CODE_FILE), "482913\n");
    const fetch = d.fetch;
    const fresh: Deps = { ...d, fetch: async (input, init) => (String(input).endsWith("/api/setup") ? Response.json({ needed: true }) : fetch(input, init)) };
    expect(await init(fresh, ["--no-service", "--listen", "0.0.0.0:47993", "--data-dir", join(home, "data")])).toBe(0);
    const steps = lines.indexOf("Next steps");
    expect(steps).toBeGreaterThan(lines.indexOf(`Toodo ${VERSION} is running on http://127.0.0.1:47993`));
    expect(lines[steps + 1]).toMatch(/^ {2}1\. Link this server to your toodo.dev account: open .* on another device, enter the setup code 482913, and choose "Link to your toodo.dev account"$/);
    expect(lines.indexOf(`Connect coding agents over MCP (the token is in ${join(home, "data", "mcp-token")})`)).toBeGreaterThan(steps);
    expect(lines.some((line) => line.includes("\x1b["))).toBe(false);
  });
});

describe("init with Dori", () => {
  test("a first install sets Dori up from the bundle with no flag, records its bun, and connects omo over MCP", async () => {
    const lines: string[] = [];
    const ran: string[][] = [];
    const d = doriDeps(() => undefined, lines, ran);
    expect(await init(d, ["--no-service", "--no-mcp", "--port", "47997", "--data-dir", join(home, "data")])).toBe(0);
    const p = paths(d.env);
    const bun = join(home, ".local", "lib", "toodo-bun", "bin", "bun");
    const scripts = join(p.lib, "dori-src", "dori", "skills", "dori-mode", "scripts");
    expect(readInstall(p)?.dori).toEqual({ bun, path: `${join(home, ".local", "lib", "toodo-bun", "bin")}:${join(home, ".local", "bin")}:/usr/bin:/bin` });
    expect(ran).toContainEqual([bun, "install", "--cwd", scripts, "--frozen-lockfile", "--production"]);
    expect(ran.some((argv) => argv[0] === "sh")).toBe(false);
    const setup = ran.findIndex((argv) => argv.join(" ") === [bun, join(scripts, "src", "cli.ts"), "setup", "--yes"].join(" "));
    expect(ran[setup + 1]).toEqual([`PATH=${readInstall(p)?.dori?.path}`]);
    expect(lines).toContain("Dori's checks: ok=40 warn=2 fail=1 (run dori doctor for each one and its fix)");
    const checks = lines.indexOf("Dori's checks: ok=40 warn=2 fail=1 (run dori doctor for each one and its fix)");
    expect(lines.slice(checks + 1, checks + 3)).toEqual(["  FAIL hc-session: no hc server answers", "       fix: hc server start"]);
    expect(lines.some((line) => line.includes("memory: 1 stale entry"))).toBe(false);
    expect(readFileSync(join(home, ".local", "bin", "dori"), "utf8")).toContain(`exec '${bun}' '${join(scripts, "src", "cli.ts")}' "$@"`);
    expect(readlinkSync(join(home, ".agents", "skills", "dori-mode"))).toBe(join(p.lib, "dori-src", "dori", "skills", "dori-mode"));
    expect(JSON.parse(readFileSync(join(home, ".omo", "agent", "mcp.json"), "utf8"))).toEqual({
      mcpServers: {
        figma: { type: "http", url: "https://figma.example/mcp" },
        toodo: { type: "http", url: "http://127.0.0.1:47997/mcp", headers: { Authorization: "Bearer mcp-secret" } },
      },
    });
    expect(lines.some((line) => /^ {2}Dori: +on; omo reaches this server over MCP/.test(line))).toBe(true);

    // The scratch server (bin/toodo is an empty script) has exited; its pid file is what makes the address answer.
    const pidFile = join(home, "data", "server.pid");
    rmSync(pidFile);
    expect(await init(d, ["--no-service", "--no-mcp", "--port", "47997"])).toBe(0);
    expect(readInstall(p)?.dori?.bun).toBe(bun);
    rmSync(pidFile);
    await expect(init(d, ["--no-service", "--no-mcp", "--port", "47997", "--without-dori"])).rejects.toThrow("--without-dori");
    expect(readInstall(p)?.dori?.bun).toBe(bun);
  });

  test("removes the dori a checkout linked with bun link and leaves the checkout", async () => {
    const lines: string[] = [];
    const d = doriDeps(() => undefined, lines, []);
    const checkout = join(home, ".dori", "src", "skills", "dori-mode", "scripts");
    mkdirSync(join(checkout, "src"), { recursive: true });
    writeFileSync(join(checkout, "src", "cli.ts"), "");
    const registered = join(home, ".bun", "install", "global", "node_modules", "dori-mode-scripts");
    mkdirSync(dirname(registered), { recursive: true });
    symlinkSync(checkout, registered);
    const linked = join(home, ".bun", "bin", "dori");
    mkdirSync(dirname(linked), { recursive: true });
    symlinkSync("../install/global/node_modules/dori-mode-scripts/src/cli.ts", linked);
    expect(await init(d, ["--no-service", "--no-mcp", "--port", "47994", "--data-dir", join(home, "data")])).toBe(0);
    expect(lstatSync(linked, { throwIfNoEntry: false }) ?? lstatSync(registered, { throwIfNoEntry: false })).toBeUndefined();
    expect(existsSync(join(checkout, "src", "cli.ts"))).toBe(true);
    expect(lines).toContain(`Removed ${linked}, the dori a checkout linked with bun link; ${join(home, ".local", "bin", "dori")} is Dori's command now`);
  });

  test("installs a missing omo at the pinned version with its own installer", async () => {
    const ran: string[][] = [];
    let installed = false;
    const omo = (argv: readonly string[]) => {
      if (argv[0] === "sh" && argv[2]?.includes("get.omo.dev")) { installed = true; return { code: 0, out: "" }; }
      if (argv[0]?.endsWith("/.local/bin/omo") && !installed) return { code: 127, out: "" };
      return undefined;
    };
    const d = doriDeps(omo, [], ran);
    expect(await init(d, ["--no-service", "--no-mcp", "--port", "47996", "--data-dir", join(home, "data"), "--with-dori"])).toBe(0);
    expect(ran).toContainEqual(["sh", "-c", `curl -fsSL https://get.omo.dev/install.sh | bash -s -- ${OMO_VERSION}`]);
  });

  test("starts Toodo alone and exits 1 when Dori cannot be set up", async () => {
    const lines: string[] = [];
    const d = doriDeps((argv) => (argv[0] === "git" ? { code: 127, out: "" } : undefined), lines, []);
    expect(await init(d, ["--no-service", "--no-mcp", "--port", "47995", "--data-dir", join(home, "data")])).toBe(1);
    expect(readInstall(paths(d.env))?.dori).toBeUndefined();
    expect(lines).toContain(`Toodo ${VERSION} is running on http://127.0.0.1:47995`);
    expect(lines.some((line) => /^ {2}Dori: +could not be set up \(Dori needs git on PATH/.test(line))).toBe(true);
  });

  test("refuses a bundle without Dori's source", async () => {
    const d = deps(() => false);
    rmSync(join(home, "bundle", "dori-src"), { recursive: true });
    await expect(init(d, ["--no-service"])).rejects.toThrow("this release carries no Dori");
  });
});

describe("server only", () => {
  test("--no-dori installs a release without Dori's source and exits 0 once the server answers", async () => {
    const lines: string[] = [];
    const d = deps(() => existsSync(join(home, "data", "server.pid")), lines);
    rmSync(join(home, "bundle", "dori-src"), { recursive: true });
    await expect(init(d, ["--no-service", "--no-mcp", "--data-dir", join(home, "data")])).rejects.toThrow("this release carries no Dori");
    expect(await init(d, ["--no-service", "--no-mcp", "--no-dori", "--data-dir", join(home, "data")])).toBe(0);
    expect(readInstall(paths(d.env))?.dori).toBeUndefined();
    expect(lines.some((line) => line.includes("not installed (--no-dori)"))).toBe(true);
  });
});

describe("Windows", () => {
  /** The script a `powershell.exe -EncodedCommand` call ran, or "" for any other command. */
  const script = (argv: readonly string[]): string =>
    argv[0] === "powershell.exe" && argv.at(-2) === "-EncodedCommand" ? Buffer.from(argv.at(-1) ?? "", "base64").toString("utf16le") : "";

  /**
   * Deps of the Windows user `me` (SID S-1-5-21-1-1001) whose server answers once the logon task was run, and stops when
   * it is ended; `legacyOwner` is the SID the legacy task \toodo\toodo-server is registered for, when it exists.
   */
  const windowsDeps = (scripts: string[], lines: string[] = [], legacyOwner?: string): Deps => {
    const started = () => join(home, "task-running");
    const d = deps(() => existsSync(started()), lines);
    writeFileSync(join(home, "bundle", "bin", "toodo.exe"), "MZ");
    return {
      ...d,
      platform: "win32",
      exe: join(home, "bundle", "bin", "toodo.exe"),
      env: { USERNAME: "me", USERPROFILE: home, LOCALAPPDATA: join(home, "AppData", "Local"), APPDATA: join(home, "AppData", "Roaming") },
      run: async (argv) => {
        const text = script(argv);
        if (text !== "") scripts.push(text);
        if (text.includes("TOODO_LEGACY_OWNER") && legacyOwner !== undefined) {
          return { code: 0, out: `TOODO_LEGACY_OWNER ${legacyOwner}\r\nTOODO_CURRENT_USER S-1-5-21-1-1001\r\n` };
        }
        if (text.includes("schtasks.exe /End")) rmSync(started(), { force: true });
        if (text.includes("schtasks.exe /Run")) writeFileSync(started(), "");
        return { code: 0, out: "" };
      },
    };
  };

  test("the release and its records go to the user's AppData", () => {
    const p = paths({ USERPROFILE: "C:\\Users\\me", LOCALAPPDATA: "/l", APPDATA: "/r" }, "win32");
    expect(p.lib).toBe(join("/l", "Programs", "toodo"));
    expect(p.config).toBe(join("/r", "toodo"));
  });

  test("the logon task runs the wrapper hidden, only in the user's session, and the wrapper runs toodo.exe serve with the install's settings", () => {
    const install: Install = { manager: "task", listen: "127.0.0.1:47716", dataDir: "C:\\Users\\me\\it's data", lib: "C:\\Users\\me\\AppData\\Local\\Programs\\toodo" };
    const xml = renderTaskXml(install, "C:\\Users\\me\\AppData\\Roaming\\toodo\\toodo-task.ps1", "toodo-server-me");
    expect(xml).toContain("<URI>\\toodo\\toodo-server-me</URI>");
    expect(xml).toContain("<LogonTrigger><Enabled>true</Enabled><UserId>@USER@</UserId></LogonTrigger>");
    expect(xml).toContain("<LogonType>InteractiveToken</LogonType><RunLevel>LeastPrivilege</RunLevel>");
    expect(xml).toContain("<Command>conhost.exe</Command>");
    expect(xml).toContain("--headless powershell.exe -NoLogo -NoProfile -NonInteractive -ExecutionPolicy Bypass -File \"C:\\Users\\me\\AppData\\Roaming\\toodo\\toodo-task.ps1\"");
    const wrapper = renderTaskScript(install);
    expect(wrapper).toContain("$env:TOODO_LISTEN = '127.0.0.1:47716'");
    expect(wrapper).toContain("$env:TOODO_DATA_DIR = 'C:\\Users\\me\\it''s data'");
    expect(wrapper).toContain("toodo.exe'");
    expect(/^[\x00-\x7f]*$/.test(wrapper)).toBe(true);
  });

  test("the logon task is named per Windows user, with the characters a task name cannot hold replaced", () => {
    expect(taskName({ USERNAME: "alice" })).toBe("toodo-server-alice");
    expect(taskName({ USERNAME: "Jane Doe" })).toBe("toodo-server-Jane_Doe");
    expect(taskName({ USERNAME: "élève.k-1" })).toBe("toodo-server-_l_ve.k-1");
    expect(taskName({ USERNAME: "Ζωή" })).toBe("toodo-server-___");
    expect(taskName({ USERNAME: "a😀b" })).toBe("toodo-server-a_b");
    expect(taskName({})).toMatch(/^toodo-server-[A-Za-z0-9._-]+$/);
  });

  test("init registers the task under the user's name", async () => {
    const scripts: string[] = [];
    const d = windowsDeps(scripts);
    expect(await init(d, ["--no-mcp", "--no-dori"])).toBe(0);
    expect(scripts.some((text) => text.includes("schtasks.exe /Create /TN '\\toodo\\toodo-server-me' /XML $File /F"))).toBe(true);
    expect(scripts.some((text) => text.includes("schtasks.exe /Run /TN '\\toodo\\toodo-server-me'"))).toBe(true);
  });

  test("a refused registration reports schtasks' own error and leaves no task definition behind", async () => {
    const scripts: string[] = [];
    const d = windowsDeps(scripts);
    const run = d.run;
    const refusing: Deps = {
      ...d,
      run: async (argv) => {
        if (!script(argv).includes("schtasks.exe /Create")) return run(argv);
        scripts.push(script(argv));
        return { code: 1, out: "schtasks /Create exited with 1: ERROR: Access is denied." };
      },
    };
    const failed = await init(refusing, ["--no-mcp", "--no-dori"]).then(String, (e: unknown) => (e instanceof Error ? e.message : String(e)));
    expect(failed).toContain("schtasks /Create exited with 1: ERROR: Access is denied.");
    const register = scripts.find((text) => text.includes("schtasks.exe /Create")) ?? "";
    expect(register.lastIndexOf("$ErrorActionPreference = 'Continue'", register.indexOf("schtasks.exe /Create"))).toBeGreaterThan(register.indexOf("$ErrorActionPreference = 'Stop'"));
    expect(existsSync(join(paths(d.env, "win32").config, "toodo-task.xml"))).toBe(false);
  });

  test("init and uninstall leave the legacy task of another Windows user alone", async () => {
    const scripts: string[] = [];
    const d = windowsDeps(scripts, [], "S-1-5-21-1-1002");
    expect(await init(d, ["--no-mcp", "--no-dori"])).toBe(0);
    expect(await uninstall(d, [])).toBe(0);
    expect(scripts.some((text) => text.includes("TOODO_LEGACY_OWNER"))).toBe(true);
    expect(scripts.filter((text) => /\/(End|Delete) \/TN '\\toodo\\toodo-server'/.test(text))).toEqual([]);
  });

  test("init replaces the user's own legacy task with the per-user one, and stop ends it", async () => {
    const scripts: string[] = [];
    const d = windowsDeps(scripts, [], "S-1-5-21-1-1001");
    expect(await init(d, ["--no-mcp", "--no-dori"])).toBe(0);
    const register = scripts.find((text) => text.includes("schtasks.exe /Create")) ?? "";
    expect(register.indexOf("schtasks.exe /Create /TN '\\toodo\\toodo-server-me'")).toBeLessThan(register.indexOf("schtasks.exe /Delete /TN '\\toodo\\toodo-server' /F"));
    expect(scripts.some((text) => text.includes("schtasks.exe /End /TN '\\toodo\\toodo-server' 2>&1"))).toBe(true);
  });

  test("init installs the server alone as the logon task on loopback, protecting the data directory before the task runs", async () => {
    const scripts: string[] = [];
    const lines: string[] = [];
    const d = windowsDeps(scripts, lines);
    expect(await init(d, ["--no-mcp", "--no-dori"])).toBe(0);
    const p = paths(d.env, "win32");
    const install = readInstall(p);
    expect(install).toEqual({ manager: "task", listen: "127.0.0.1:47616", dataDir: join(home, "AppData", "Local", "toodo-server"), lib: p.lib });
    expect(existsSync(join(p.lib, "bin", "toodo.exe"))).toBe(true);
    expect(readFileSync(join(p.config, "toodo-task.ps1"), "utf8")).toContain("$env:TOODO_LISTEN = '127.0.0.1:47616'");
    const at = (needle: string) => scripts.findIndex((text) => text.includes(needle));
    expect(at("icacls.exe")).toBeGreaterThanOrEqual(0);
    expect(at("icacls.exe")).toBeLessThan(at("schtasks.exe /Create"));
    expect(at("schtasks.exe /Create")).toBeLessThan(at("schtasks.exe /Run"));
    expect(lines).toContain(`Toodo ${VERSION} is running on http://127.0.0.1:47616`);
  });

  test("a PowerShell start Windows refuses (EPERM) is tried again", async () => {
    const scripts: string[] = [];
    const d = windowsDeps(scripts);
    let refused = 0;
    const run = d.run;
    const flaky: Deps = {
      ...d,
      run: async (argv) => {
        if (script(argv).includes("schtasks.exe /Create") && refused < 2) {
          refused++;
          return { code: 127, out: "EPERM: operation not permitted, uv_spawn 'powershell.exe'" };
        }
        return run(argv);
      },
    };
    expect(await init(flaky, ["--no-mcp", "--no-dori"])).toBe(0);
    expect(refused).toBe(2);
    expect(scripts.some((text) => text.includes("schtasks.exe /Create"))).toBe(true);
  });

  test("uninstall run by the installed toodo.exe moves it out of the release, which it then deletes", async () => {
    const d = windowsDeps([]);
    expect(await init(d, ["--no-mcp", "--no-dori"])).toBe(0);
    const p = paths(d.env, "win32");
    const moved = join(tmpdir(), `toodo-uninstall-${process.pid}.exe`);
    try {
      expect(await uninstall({ ...d, exe: join(p.lib, "bin", "toodo.exe") }, [])).toBe(0);
      expect(existsSync(p.lib)).toBe(false);
      expect(readFileSync(moved, "utf8")).toBe("MZ");
    } finally {
      rmSync(moved, { force: true });
    }
  });

  test("uninstall ends and unregisters the task and takes the release off the PATH", async () => {
    const scripts: string[] = [];
    const d = windowsDeps(scripts);
    expect(await init(d, ["--no-mcp", "--no-dori"])).toBe(0);
    const p = paths(d.env, "win32");
    expect(await uninstall(d, [])).toBe(0);
    expect(scripts.some((text) => text.includes("schtasks.exe /Delete"))).toBe(true);
    expect(scripts.some((text) => text.includes("[Environment]::SetEnvironmentVariable('Path'") && text.includes(join(p.lib, "bin")))).toBe(true);
    expect(existsSync(p.lib)).toBe(false);
    expect(existsSync(join(p.config, "toodo-task.ps1"))).toBe(false);
    expect(readInstall(p)).toBeUndefined();
  });
});

describe("release migrate-home", () => {
  const fixture = (manager: Install["manager"] = "systemd") => {
    const lines: string[] = [];
    const d = deps(() => false, lines);
    const env = { HOME: home, XDG_CONFIG_HOME: join(home, "custom-config") };
    const p = paths(env);
    const bun = join(home, ".local", "lib", "toodo-bun", "bin", "bun");
    const install: Install = {
      manager, listen: "0.0.0.0:47995", dataDir: join(home, ".local", "share", "toodo-server"),
      lib: p.lib, dori: { bun, path: "/usr/bin" },
    };
    mkdirSync(p.config, { recursive: true });
    mkdirSync(dirname(p.unit), { recursive: true });
    writeFileSync(join(p.config, "install.json"), JSON.stringify(install));
    writeFileSync(p.unit, renderUnit(install));
    return { d: { ...d, env }, lines, p, install, bun };
  };

  test("exports from the installed address and data directory, and stops the active release unit", async () => {
    const { d, lines, p, install } = fixture();
    const journal = join(home, ".dori", JOURNAL_FILE);
    const lanes = join(home, ".dori", "state", "lanes");
    mkdirSync(lanes, { recursive: true });
    for (const key of ["operator", "observer"]) writeFileSync(join(lanes, `${key}.json`), "{}");
    writeFileSync(join(home, ".dori", "state", "autopilot-pause.json"), "{}");
    mkdirSync(install.dataDir, { recursive: true });
    writeFileSync(join(install.dataDir, "web-token"), "release-secret\n");
    const db = join(install.dataDir, DATABASE_FILE);
    createDatabase(db);
    openWriter(db).close();
    const requests: [string, string | null][] = [];
    const ran: string[] = [];
    let stopFailed = false;
    const result = await installCommand({
      ...d,
      fetch: async (input, init) => {
        requests.push([input, new Headers(init?.headers).get("Authorization")]);
        return new Response(new Uint8Array(readFileSync(db)));
      },
      run: async (argv) => {
        const cmd = argv.join(" ");
        ran.push(cmd);
        if (cmd === "crontab -l") return { code: 1, out: "no crontab\n" };
        if (cmd === "systemctl --user is-active toodo.service") return { code: 0, out: "active\n" };
        // Stop at the service boundary before touching the real legacy /data paths.
        if (cmd === "systemctl --user stop toodo.service" && !stopFailed) {
          stopFailed = true;
          return { code: 1, out: "test stop failure\n" };
        }
        return { code: 0, out: "" };
      },
    }, "migrate-home", ["--allow-lane", "operator", "--allow-lane", "observer"]);
    expect(result).toBe(1);
    expect(requests).toEqual([["http://127.0.0.1:47995/api/backups/export", "Bearer release-secret"]]);
    expect(ran).toContain("systemctl --user stop toodo.service");
    expect(lines.some((line) => line.includes("MIGRATE_FAILED at stop") && line.includes("test stop failure"))).toBe(true);
    const backup = join(home, ".dori", "backup");
    const [snapshot] = readdirSync(backup);
    expect(readFileSync(join(backup, snapshot!, "prev", "units", "toodo.service"), "utf8")).toBe(readFileSync(p.unit, "utf8"));
    expect(JSON.parse(readFileSync(join(backup, snapshot!, JOURNAL_FILE), "utf8")).allowedLaneKeys).toEqual(["operator", "observer"]);
    expect(existsSync(journal)).toBe(false);
  });

  test("rolls back from the journal and rebuilds a missing wrapper with the installed Bun", async () => {
    const { d, lines, p, install, bun } = fixture();
    const root = join(home, ".toodo");
    const legacy = join(home, ".dori");
    const snapshot = "backup/pre-migrate-test";
    mkdirSync(join(root, "runner", "bin"), { recursive: true });
    mkdirSync(join(root, "state", "lanes"), { recursive: true });
    writeFileSync(join(root, "state", "lanes", "other.json"), "{}");
    symlinkSync(".toodo", legacy);
    writeFileSync(join(p.config, "install.json"), JSON.stringify({ ...install, dataDir: join(root, "data") }));
    writeFileSync(join(root, JOURNAL_FILE), JSON.stringify({
      version: 1, snapshot, configs: [], units: [], crontab: false, restic: [], stopped: [],
      steps: [{ name: "move-root", state: "done" }],
    }));
    expect(await installCommand(d, "migrate-home", ["--rollback", "--allow-lane", "operator"])).toBe(0);
    expect(lines).toContain("toodo: rolled back to ~/.dori");
    expect(existsSync(root)).toBe(false);
    expect(existsSync(join(legacy, snapshot, JOURNAL_FILE))).toBe(true);
    expect(readFileSync(join(legacy, "runner", "bin", "dori"), "utf8")).toBe(
      `#!/bin/sh\nexec "${bun}" "$HOME/.dori/runner/bin/dori.js" "$@"\n`,
    );
  });

  test("reports refusal from the migration without changing the host", async () => {
    const { d, lines } = fixture();
    const lanes = join(home, ".dori", "state", "lanes");
    mkdirSync(lanes, { recursive: true });
    writeFileSync(join(lanes, "release-lane.json"), "{}");
    expect(await installCommand(d, "migrate-home", [])).toBe(1);
    expect(lines).toEqual(["toodo: MIGRATE_REFUSED open lanes: release-lane"]);
    expect(existsSync(join(home, ".dori", JOURNAL_FILE))).toBe(false);
  });

  test("refuses with only the open lane whose key was not allowed", async () => {
    const { d, lines } = fixture();
    const lanes = join(home, ".dori", "state", "lanes");
    mkdirSync(lanes, { recursive: true });
    for (const key of ["operator", "operator-other"]) writeFileSync(join(lanes, `${key}.json`), "{}");
    expect(await installCommand(d, "migrate-home", ["--allow-lane", "operator"])).toBe(1);
    expect(lines).toEqual(["toodo: MIGRATE_REFUSED open lanes: operator-other"]);
    expect(existsSync(join(home, ".dori", JOURNAL_FILE))).toBe(false);
  });

  test("rejects non-Linux and non-systemd release installs", async () => {
    const { d, lines } = fixture("process");
    expect(await installCommand({ ...d, platform: "darwin" }, "migrate-home", [])).toBe(1);
    expect(await installCommand(d, "migrate-home", ["--rollback"])).toBe(1);
    expect(lines).toEqual([
      "toodo: migrate-home works on toodo.service, a systemd user service on a Linux host",
      "toodo: MIGRATE_REFUSED migrate-home requires an installed toodo.service systemd user service",
    ]);
  });

  test("lists migrate-home in release help", async () => {
    const lines: string[] = [];
    expect(await installCommand(deps(() => false, lines), "--help", [])).toBe(0);
    expect(lines.join("\n")).toContain("toodo migrate-home [--rollback] [--allow-lane KEY]...");
  });
});

describe("uninstall", () => {
  /**
   * `deps` over a HOME with everything toodo init and install.sh leave for an install run by `manager`, with a database
   * in `home/data`; the server answers until a command in `stops` runs. With `signedIn` the data directory holds a
   * toodo.dev sign-in; toodo.dev answers each sign-out with `forget`, and `ps` lists `processes()`. After a launchd bootout the job still
   * shows in `launchctl print` for `lingers` more polls.
   */
  const installedDeps = (
    manager: Install["manager"], ran: string[][], lines: string[], signedIn = false,
    forget: () => Response = () => Response.json({ ok: true }), processes: () => string = () => "", lingers = 0,
  ): Deps => {
    let running = true;
    let bootedOut = false;
    let lingering = lingers;
    const d = deps(() => running, lines);
    const p = paths(d.env);
    const data = join(home, "data");
    const install: Install = { manager, listen: "127.0.0.1:47616", dataDir: data, lib: p.lib, dori: { bun: join(home, ".local", "lib", "toodo-bun", "bin", "bun"), path: "/usr/bin" } };
    const files: [string, string][] = [
      [join(p.config, "install.json"), JSON.stringify(install)],
      [join(p.config, "data-dir"), `${data}\n`],
      [join(p.lib, "bin", "toodo"), ""],
      [join(p.lib, "dori-src", "dori", "skills", "dori-mode", "SKILL.md"), ""],
      [join(home, ".local", "lib", "toodo-bun", "bin", "bun"), ""],
      [join(home, ".local", "bin", "dori"), `#!/bin/sh\n${MARKER}\n`],
      [join(home, ".local", "bin", "hc"), ""],
      [join(home, ".omo", "agent", "mcp.json"), JSON.stringify({ mcpServers: { figma: { url: "https://figma.example/mcp" }, toodo: { url: "http://127.0.0.1:47616/mcp" } } })],
      [join(data, "web-token"), "web-secret\n"],
      ...(signedIn ? [[join(data, "remote-access.json"), JSON.stringify({ service: "https://toodo.dev", machineToken: "server-token", handle: "me", enabled: true, turnedOff: false })]] as [string, string][] : []),
      [join(home, ".dori", "config.json"), "{}"],
      ...(manager === "systemd" ? [[p.unit, renderUnit(install)], [join(`${p.unit}.d`, "notify.conf"), "[Unit]\n"], [join(dirname(p.unit), "dori-failure-notify@.service"), "[Service]\n"]] as [string, string][] : []),
      ...(manager === "launchd" ? [[p.plist, renderPlist(install, d.env)]] as [string, string][] : []),
    ];
    for (const [file, text] of files) {
      mkdirSync(dirname(file), { recursive: true });
      writeFileSync(file, text);
    }
    // The writer turns on write-ahead logging, as the server's does.
    createDatabase(join(data, DATABASE_FILE));
    openWriter(join(data, DATABASE_FILE)).close();
    mkdirSync(join(dirname(p.unit), "default.target.wants"), { recursive: true });
    mkdirSync(join(home, ".agents", "skills"), { recursive: true });
    if (manager === "systemd") symlinkSync(p.unit, join(dirname(p.unit), "default.target.wants", "toodo.service"));
    symlinkSync(join(p.lib, "dori-src", "dori", "skills", "dori-mode"), join(home, ".agents", "skills", "dori-mode"), "dir");
    symlinkSync(join(p.lib, "bin", "toodo"), join(home, ".local", "bin", "toodo"));
    const stops = ["systemctl --user stop toodo.service", "launchctl bootout gui/501/dev.toodo.server"];
    return {
      ...d,
      run: async (argv) => {
        ran.push([...argv]);
        if (stops.includes(argv.join(" "))) running = false;
        if (argv.join(" ") === "launchctl bootout gui/501/dev.toodo.server") bootedOut = true;
        if (argv.join(" ") === "launchctl print gui/501/dev.toodo.server") return { code: bootedOut && lingering-- <= 0 ? 113 : 0, out: "" };
        return { code: 0, out: argv[0] === "ps" ? processes() : "" };
      },
      fetch: async (input, init) => {
        const url = String(input);
        if (url.startsWith("https://toodo.dev/")) {
          ran.push([`POST ${url}`, new Headers(init?.headers).get("authorization") ?? ""]);
          return forget();
        }
        if (!running) throw new Error("ECONNREFUSED");
        return new Response("", { status: url.includes("/api/") ? 401 : 200 });
      },
    };
  };

  /** The files under `home`, relative to it, without the scratch bundle. */
  const tree = (): string[] => [...new Bun.Glob("**").scanSync({ cwd: home, dot: true, onlyFiles: false, followSymlinks: false })]
    .filter((path) => !path.startsWith("bundle")).sort();

  test("removes a systemd service and the release, signs the machine out of toodo.dev, and keeps the data and Dori's state", async () => {
    const ran: string[][] = [];
    const lines: string[] = [];
    const d = installedDeps("systemd", ran, lines, true);
    expect(await uninstall(d, [])).toBe(0);
    expect(ran.slice(0, 2)).toEqual([["systemctl", "--user", "stop", "toodo.service"], ["POST https://toodo.dev/api/v1/remote/forget", "Bearer server-token"]]);
    expect(ran).toContainEqual(["systemctl", "--user", "disable", "toodo.service"]);
    expect(tree().filter((path) => !/-(shm|wal)$/.test(path))).toEqual([
      ".config", ".config/systemd", ".config/systemd/user", ".config/systemd/user/dori-failure-notify@.service", ".config/toodo", ".config/toodo/data-dir",
      ".dori", ".dori/config.json", ".local", ".local/bin", ".local/bin/hc", ".omo", ".omo/agent", ".omo/agent/mcp.json",
      "data", `data/${DATABASE_FILE}`, "data/web-token",
    ]);
    expect(JSON.parse(readFileSync(join(home, ".omo", "agent", "mcp.json"), "utf8"))).toEqual({ mcpServers: { figma: { url: "https://figma.example/mcp" } } });
    expect(lines.some((line) => line.startsWith(`  Kept the data: ${join(home, "data")} and ${join(home, ".dori")}.`))).toBe(true);
  });

  test("boots a launchd agent out and removes its plist", async () => {
    const ran: string[][] = [];
    const d = installedDeps("launchd", ran, []);
    expect(await uninstall(d, [])).toBe(0);
    expect(ran[0]).toEqual(["launchctl", "bootout", "gui/501/dev.toodo.server"]);
    expect(existsSync(paths(d.env).plist)).toBe(false);
    expect(existsSync(join(home, "data", DATABASE_FILE))).toBe(true);
  });

  test("waits for a launchd agent that stays loaded after bootout before it removes the plist", async () => {
    const ran: string[][] = [];
    const d = installedDeps("launchd", ran, [], false, undefined, undefined, 3);
    expect(await uninstall(d, [])).toBe(0);
    expect(ran.filter((argv) => argv[1] === "print")).toHaveLength(4);
    expect(existsSync(paths(d.env).plist)).toBe(false);
  });

  test("names the launchd job when it is still loaded 30 s after bootout", async () => {
    const ran: string[][] = [];
    const lines: string[] = [];
    const d = installedDeps("launchd", ran, lines, false, undefined, undefined, Infinity);
    await uninstall(d, []);
    expect(lines.some((line) => line.startsWith("toodo: stopping the server:") && line.includes("dev.toodo.server"))).toBe(true);
    expect(ran.filter((argv) => argv[1] === "print")).toHaveLength(60);
  });

  test("--purge changes nothing without a terminal to ask on or --yes, or when the answer is no", async () => {
    const ran: string[][] = [];
    const lines: string[] = [];
    const d = installedDeps("systemd", ran, lines);
    const before = tree();
    await expect(uninstall(d, ["--purge"])).rejects.toThrow("add --yes to confirm");
    expect(await uninstall({ ...d, confirm: async () => false }, ["--purge"])).toBe(1);
    expect(tree()).toEqual(before);
    expect(ran).toEqual([]);
    expect(lines).toEqual(["Nothing was changed."]);
  });

  test("--purge also deletes the data and Dori's state after saving a copy of the database", async () => {
    const lines: string[] = [];
    const d = installedDeps("systemd", [], lines, true);
    let asked = "";
    expect(await uninstall({ ...d, confirm: async (question) => { asked = question; return true; } }, ["--purge"])).toBe(0);
    expect(asked).toContain(join(home, ".dori"));
    expect(tree()).toEqual([".local", ".local/bin", ".local/bin/hc", ".omo", ".omo/agent", ".omo/agent/mcp.json"]);
    const copy = lines.map((line) => /^ {2}A copy of the database is in (\S+);/.exec(line)?.[1]).find(Boolean);
    expect(copy).toBeDefined();
    try {
      expect(statSync(copy!).mode & 0o777).toBe(0o600);
    } finally {
      rmSync(dirname(copy!), { recursive: true, force: true });
    }
  });

  /** Runs `uninstall --purge` on `d`, answering yes, and returns the question asked. */
  const purged = async (d: Deps): Promise<string> => {
    let asked = "";
    expect(await uninstall({ ...d, confirm: async (question) => { asked = question; return true; } }, ["--purge"])).toBe(0);
    return asked;
  };
  /** Replaces the legacy ~/.dori that `installedDeps` leaves with a ~/.toodo root holding the layout marker. */
  const unifiedRoot = (): string => {
    rmSync(join(home, ".dori"), { recursive: true });
    const root = join(home, ".toodo");
    mkdirSync(root);
    writeFileSync(join(root, ".layout"), "");
    writeFileSync(join(root, "config.json"), "{}");
    return root;
  };

  test("--purge deletes a ~/.toodo root and names it", async () => {
    const d = installedDeps("systemd", [], []);
    const root = unifiedRoot();
    expect(await purged(d)).toContain(`  ${root}: Dori's settings, secrets, state, and the lead's folder, with the clones and worktrees`);
    expect(existsSync(root)).toBe(false);
    expect(tree()).toEqual([".local", ".local/bin", ".local/bin/hc", ".omo", ".omo/agent", ".omo/agent/mcp.json"]);
  });

  test("--purge deletes a ~/.toodo root and the ~/.dori link to it, naming both", async () => {
    const d = installedDeps("systemd", [], []);
    const root = unifiedRoot();
    symlinkSync(root, join(home, ".dori"));
    const asked = await purged(d);
    expect(asked).toContain(`  ${root}: Dori's settings`);
    expect(asked).toContain(`  ${join(home, ".dori")}: a link to `);
    expect(lstatSync(root, { throwIfNoEntry: false })).toBeUndefined();
    expect(lstatSync(join(home, ".dori"), { throwIfNoEntry: false })).toBeUndefined();
  });

  test("--purge deletes the root TOODO_HOME names", async () => {
    const installed = installedDeps("systemd", [], []);
    const root = join(home, "custom-root");
    mkdirSync(root);
    writeFileSync(join(root, "config.json"), "{}");
    expect(await purged({ ...installed, env: { ...installed.env, TOODO_HOME: root } })).toContain(`  ${root}: Dori's settings`);
    expect(existsSync(root)).toBe(false);
  });

  test("removes the Dori runner installed here with its toodo.dev link and those on other machines, naming one it cannot reach and going on", async () => {
    const ran: string[][] = [];
    const lines: string[] = [];
    const installed = installedDeps("launchd", ran, lines);
    const cli = join(paths(installed.env).lib, "dori-src", "dori", "skills", "dori-mode", "scripts", "src", "cli.ts");
    // Dori's source has to be there when its command runs: the release goes after the runners.
    const releaseThere: boolean[] = [];
    const d: Deps = {
      ...installed,
      platform: "darwin",
      run: async (argv) => {
        if (argv[3] !== cli) return installed.run(argv);
        ran.push([...argv]);
        releaseThere.push(existsSync(join(paths(installed.env).lib, "dori-src")));
        return argv.at(-1) === "vps"
          ? { code: 0, out: "RUNNER_STEP runner=vps step=uninstall status=done\nRUNNER_REMOVED runner=vps\n" }
          : { code: 1, out: "RUNNER_STEP runner=pi step=uninstall status=failed\nRUNNER_REMOVE_UNREACHABLE runner=pi hc exec: machine pi is offline\n" };
      },
    };
    const runner = join(home, ".dori", "runner");
    const plist = join(home, "Library", "LaunchAgents", "com.dori.runner.plist");
    const state = join(home, ".dori", "state");
    for (const [file, text] of [
      [plist, "<plist/>"],
      [join(runner, "launchd-domain"), "user/501\n"],
      [join(runner, "bin", "dori.js"), ""],
      [join(runner, "relay", "link.json"), JSON.stringify({ service: "https://toodo.dev", machineToken: "runner-token", handle: "me" })],
      [join(state, "runner-machines.json"), JSON.stringify({ vps: "me@vps" })],
      [join(state, "runner-endpoints.json"), JSON.stringify({ local: "192.168.0.2:7411", pi: "relay:abc" })],
    ]) {
      mkdirSync(dirname(file!), { recursive: true });
      writeFileSync(file!, text!);
    }
    expect(await uninstall(d, [])).toBe(1);
    const bun = join(home, ".local", "lib", "toodo-bun", "bin", "bun");
    expect(ran).toContainEqual(["env", "PATH=/usr/bin", bun, cli, "runner", "remove", "--force", "pi"]);
    expect(ran).toContainEqual(["env", "PATH=/usr/bin", bun, cli, "runner", "remove", "--force", "vps"]);
    expect(releaseThere).toEqual([true, true]);
    expect(existsSync(paths(d.env).lib)).toBe(false);
    expect(ran).toContainEqual(["launchctl", "bootout", "user/501/com.dori.runner"]);
    expect(ran).toContainEqual(["POST https://toodo.dev/api/v1/remote/forget", "Bearer runner-token"]);
    expect(ran).toContainEqual(["launchctl", "bootout", "gui/501/dori-auto-update"]);
    expect(existsSync(plist)).toBe(false);
    expect(existsSync(runner)).toBe(false);
    expect(existsSync(join(state, "runner-machines.json"))).toBe(true);
    expect(lines).toContain("  Removed Dori's runners on other machines: vps");
    const left = lines.find((line) => line.startsWith("toodo: the Dori runner on pi was not removed"));
    expect(left).toStartWith("toodo: the Dori runner on pi was not removed (RUNNER_REMOVE_UNREACHABLE runner=pi hc exec: machine pi is offline). Left there:");
    expect(left).toContain("hc kill pi/dori-runner");
    expect(left).toContain("systemctl --user disable --now dori-runner.service");
  });

  test("keeps the sign-in and exits 1 when toodo.dev cannot sign the machine out", async () => {
    const lines: string[] = [];
    const d = installedDeps("systemd", [], lines, true, () => Response.json({ error: "upstream" }, { status: 502 }));
    expect(await uninstall(d, [])).toBe(1);
    expect(existsSync(join(home, "data", "remote-access.json"))).toBe(true);
    expect(lines.at(-1)).toStartWith("toodo: this machine was not signed out of https://toodo.dev (https://toodo.dev answered HTTP 502); remove it on your account page there (me)");
  });

  test("stops a process of the release that outlived its service", async () => {
    const lines: string[] = [];
    const orphan = Bun.spawn(["sleep", "60"]);
    let listed = 0;
    const d = installedDeps("systemd", [], lines, false, undefined, () => (listed++ === 0 ? `${orphan.pid} bun ${join(home, ".local", "lib", "toodo", "dori-src", "cli.ts")} runner serve\n` : ""));
    expect(await uninstall(d, [])).toBe(0);
    await orphan.exited;
    expect(orphan.signalCode === "SIGTERM" || orphan.signalCode === "SIGKILL").toBe(true);
    expect(lines.some((line) => line.startsWith("Stopping bun ") && line.endsWith(`(pid ${orphan.pid})`))).toBe(true);
  });
});

describe("update", () => {
  const dev = VERSION.includes("-");

  /** `deps` with an install recorded as `install` and every attached command kept in `attached`, answering `code`. */
  const updateDeps = (install: Partial<Install>, attached: { argv: string[]; env?: Readonly<Record<string, string | undefined>> }[], lines: string[] = []): Deps => {
    const d = deps(() => true, lines);
    const p = paths(d.env);
    mkdirSync(p.config, { recursive: true });
    writeFileSync(join(p.config, "install.json"), JSON.stringify({ ...INSTALL, lib: p.lib, ...install }));
    return { ...d, attach: async (argv, env) => { attached.push({ argv: [...argv], ...(env ? { env } : {}) }); return 0; } };
  };

  /** Makes `d` an npm install: its binary in @dubusoft/toodo's vendor/, whose dist-tags `npm view` reads as `tags`. */
  const npmInstall = (d: Deps, tags: Record<string, string>, prefix: string): Deps => {
    const pkg = join(prefix, "lib", "node_modules", "@dubusoft", "toodo");
    mkdirSync(join(pkg, "vendor", "bin"), { recursive: true });
    writeFileSync(join(pkg, "package.json"), JSON.stringify({ name: "@dubusoft/toodo" }));
    return {
      ...d,
      exe: join(pkg, "vendor", "bin", "toodo"),
      run: async (argv) => {
        const line = argv.join(" ");
        if (line === "npm prefix -g") return { code: 0, out: `${prefix}\n` };
        const tag = /^npm view @dubusoft\/toodo@(\w+) version$/.exec(line)?.[1];
        return tag !== undefined && tags[tag] !== undefined ? { code: 0, out: `${tags[tag]}\n` } : { code: 1, out: "" };
      },
    };
  };

  test("an install.sh install hands over to dori update of the installed bundle", async () => {
    const attached: { argv: string[]; env?: Readonly<Record<string, string | undefined>> }[] = [];
    const d = updateDeps({ dori: { bun: "/opt/bun", path: "/opt:/usr/bin" } }, attached);
    expect(await update(d, ["--force"])).toBe(0);
    const cli = join(paths(d.env).lib, "dori-src", "dori", "skills", "dori-mode", "scripts", "src", "cli.ts");
    expect(attached).toEqual([{ argv: ["/opt/bun", cli, "update", ...(dev ? ["--dev"] : []), "--force"], env: { PATH: "/opt:/usr/bin", DORI_BUN: "/opt/bun" } }]);
  });

  test("an npm install with Dori set up hands over to dori update and installs nothing with npm", async () => {
    const attached: { argv: string[]; env?: Readonly<Record<string, string | undefined>> }[] = [];
    const base = updateDeps({ dori: { bun: "/opt/bun", path: "/opt:/usr/bin" } }, attached);
    const d = npmInstall(base, { latest: VERSION, dev: VERSION }, join(home, "npm"));
    expect(await update(d, ["--force"])).toBe(0);
    const cli = join(paths(d.env).lib, "dori-src", "dori", "skills", "dori-mode", "scripts", "src", "cli.ts");
    expect(attached).toEqual([{ argv: ["/opt/bun", cli, "update", ...(dev ? ["--dev"] : []), "--force"], env: { PATH: "/opt:/usr/bin", DORI_BUN: "/opt/bun" } }]);
  });

  /** Runs `body` with the temporary directory redirected into `home`, so a test never touches the real one. */
  const inScratchTmp = async (body: (tmp: string) => Promise<void>): Promise<void> => {
    const tmp = join(home, "tmp");
    mkdirSync(tmp, { recursive: true });
    const saved = process.env.TMPDIR;
    process.env.TMPDIR = tmp;
    try {
      await body(tmp);
    } finally {
      if (saved === undefined) delete process.env.TMPDIR;
      else process.env.TMPDIR = saved;
    }
  };

  /** A win32 npm install with Dori set up whose attach runs `onAttach` and answers `code`. */
  const windowsNpmWithDori = (lines: string[], onAttach: (exe: string) => void, code: number): Deps => {
    const base = updateDeps({ dori: { bun: "/opt/bun", path: "/opt:/usr/bin" } }, [], lines);
    const d = npmInstall(base, { latest: VERSION, dev: VERSION }, join(home, "npm"));
    writeFileSync(d.exe, "old");
    // A win32 install keeps its record where paths() puts it for win32.
    const record = paths(d.env, "win32");
    mkdirSync(record.config, { recursive: true });
    writeFileSync(join(record.config, "install.json"), JSON.stringify({ ...INSTALL, lib: record.lib, dori: { bun: "/opt/bun", path: "/opt:/usr/bin" } }));
    return { ...d, platform: "win32", attach: async () => { onAttach(d.exe); return code; } };
  };

  test("a Windows npm install with Dori moves its running toodo.exe out of the package during dori update and puts it back", async () => {
    await inScratchTmp(async (tmp) => {
      const parked = join(tmp, `toodo-update-${process.pid}.exe`);
      const seen: boolean[] = [];
      const lines: string[] = [];
      const d = windowsNpmWithDori(lines, (exe) => { seen.push(existsSync(exe), existsSync(parked)); }, 7);
      expect(await update(d, [])).toBe(7);
      expect(seen).toEqual([false, true]);
      expect(readFileSync(d.exe, "utf8")).toBe("old");
      expect(existsSync(parked)).toBe(false);
      expect(lines.some((line) => line.startsWith("Moved the running toodo.exe"))).toBe(false);
    });
  });

  test("a Windows npm install keeps the new toodo.exe when dori update replaced the package, and says where the running one went", async () => {
    await inScratchTmp(async (tmp) => {
      const parked = join(tmp, `toodo-update-${process.pid}.exe`);
      const lines: string[] = [];
      const d = windowsNpmWithDori(lines, (exe) => { writeFileSync(exe, "new"); }, 0);
      const leftover = join(tmp, "toodo-update-1.exe");
      writeFileSync(leftover, "earlier");
      expect(await update(d, [])).toBe(0);
      expect(readFileSync(d.exe, "utf8")).toBe("new");
      expect(readFileSync(parked, "utf8")).toBe("old");
      expect(existsSync(leftover)).toBe(false);
      expect(lines).toContain(`Moved the running toodo.exe to ${parked}; delete it once this command has exited: Remove-Item '${parked}'`);
    });
  });

  test("an install.sh install without Dori is told to run install.sh again", async () => {
    const d = updateDeps({}, []);
    await expect(update(d, [])).rejects.toThrow("run install.sh again to update");
  });

  test("an npm install installs the newer version of its channel globally and runs its toodo init", async () => {
    const attached: { argv: string[] }[] = [];
    const d = npmInstall(updateDeps({ manager: "process" }, attached), { latest: "99.0.0", dev: "99.0.0-dev.1" }, join(home, "npm"));
    expect(await update(d, [])).toBe(0);
    const spec = `@dubusoft/toodo@${dev ? "99.0.0-dev.1" : "99.0.0"}`;
    expect(attached).toEqual([{ argv: ["npm", "install", "-g", spec] }, { argv: [join(home, "npm", "bin", "toodo"), "init", "--no-service"] }]);
  });

  test("a Windows npm install without Dori runs the toodo.cmd npm put in the global prefix", async () => {
    const attached: { argv: string[] }[] = [];
    const d = npmInstall(updateDeps({ manager: "process" }, attached), { latest: "99.0.0", dev: "99.0.0-dev.1" }, join(home, "npm"));
    const record = paths(d.env, "win32");
    mkdirSync(record.config, { recursive: true });
    writeFileSync(join(record.config, "install.json"), JSON.stringify({ ...INSTALL, manager: "process", lib: record.lib }));
    const spec = `@dubusoft/toodo@${dev ? "99.0.0-dev.1" : "99.0.0"}`;
    expect(await update({ ...d, platform: "win32" }, [])).toBe(0);
    expect(attached).toEqual([{ argv: ["npm", "install", "-g", spec] }, { argv: [join(home, "npm", "toodo.cmd"), "init", "--no-service"] }]);
  });

  test("an npm install on the newest version installs nothing", async () => {
    const attached: { argv: string[] }[] = [];
    const lines: string[] = [];
    const d = npmInstall(updateDeps({}, attached, lines), { latest: VERSION, dev: VERSION }, join(home, "npm"));
    expect(await update(d, [])).toBe(0);
    expect(attached).toEqual([]);
    expect(lines).toEqual([`Toodo ${VERSION} is the newest ${dev ? "dev" : "latest"} version of @dubusoft/toodo`]);
  });
});
