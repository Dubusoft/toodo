import { expect, test } from "bun:test";
import type { Ran } from "../src/run.ts";
import { migrationFs } from "../src/runner/migrate-fs.ts";
import { systemMigrationService } from "../src/runner/migrate-service.ts";

const domain = "gui/501";
const ok = (out = ""): Ran => ({ code: 0, out, err: "" });
const launchd = (state: string) => ok(`gui/501/com.dori.x = {\n\tactive count = 0\n\tstate = ${state}\n}\n`);
const inventory = (...states: string[]) => ok(JSON.stringify({ terminals: states.map((state, i) => ({ address: `t${i}`, state })) }));

/** A Mac where hc's own launchd job runs the core: `com.dori.hc` exited 0 and waits, the runner is as given. */
const mac = (runner: Ran, hc: Ran) => {
  const calls: string[] = [];
  const service = systemMigrationService("darwin", "/Users/u", migrationFs, async (argv) => {
    const line = argv.join(" ");
    calls.push(line);
    if (line === `launchctl print ${domain}`) return ok();
    if (line === `launchctl print ${domain}/com.dori.runner`) return runner;
    if (line === `launchctl print ${domain}/com.dori.hc`) return launchd("not running");
    if (line === "hc --json ls") return hc;
    throw new Error(`unexpected command: ${line}`);
  }, 0);
  return { service, calls };
};

test("macOS is online when the runner agent runs and hc answers, whatever com.dori.hc's state", async () => {
  const { service, calls } = mac(launchd("running"), inventory("exited"));
  await service.verifyOnline(domain);
  expect(calls).toEqual([`launchctl print ${domain}/com.dori.runner`, "hc --json ls"]);
});

test("macOS is not online while the runner agent is loaded but not running", async () => {
  const { service } = mac(launchd("spawn scheduled"), inventory());
  await expect(service.verifyOnline(domain)).rejects.toThrow("com.dori.runner did not come online");
});

test("macOS is not online while hc does not answer", async () => {
  const { service } = mac(launchd("running"), { code: 1, out: "", err: "cannot start core" });
  await expect(service.verifyOnline(domain)).rejects.toThrow("hc did not answer `hc --json ls`");
});

test("preflight asks hc for live terminals even when com.dori.hc is not running", async () => {
  await expect(mac(launchd("running"), inventory("exited", "live")).service.preflight(domain)).rejects.toThrow("hc still has live terminals");
  await mac(launchd("running"), inventory("exited")).service.preflight(domain);
  await expect(mac(launchd("running"), ok("not json")).service.preflight(domain)).rejects.toThrow("cannot read hc terminals");
});
