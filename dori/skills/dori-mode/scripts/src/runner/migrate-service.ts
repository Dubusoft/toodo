import { join } from "node:path";
import type { Runner } from "../run.ts";
import { realClock, run } from "../run.ts";
import { HC_LAUNCHD_LABEL } from "../runtime/hc.ts";
import { RUNNER_LAUNCHD_LABEL, RUNNER_UNIT } from "./unit-names.ts";
import { isRecord } from "../guards.ts";
import { MigrationRefused } from "./migrate-config.ts";
import type { MigrationFs } from "./migrate-fs.ts";

export type ServicePlatform = "darwin" | "linux";
export type MigrationService = {
  readonly platform: ServicePlatform;
  preflight(domain: string): Promise<void>;
  stop(domain: string): Promise<void>;
  start(domain: string): Promise<void>;
  probe(wrapper: string): Promise<void>;
  verifyOnline(domain: string): Promise<void>;
  readDefinition(path: string): Promise<string>;
};

const labels = [HC_LAUNCHD_LABEL, RUNNER_LAUNCHD_LABEL] as const;
export const serviceFiles = (platform: ServicePlatform, home: string): readonly string[] =>
  platform === "darwin" ? labels.map((label) => join(home, "Library/LaunchAgents", `${label}.plist`))
    : [join(home, ".config/systemd/user", RUNNER_UNIT)];

class MigrationServiceError extends Error {}

const awaitReady = async (check: () => Promise<boolean>, reason: string, timeoutMs: number): Promise<void> => {
  const deadline = performance.now() + timeoutMs;
  do {
    if (await check()) return;
    await realClock.sleep(250);
  } while (performance.now() < deadline);
  throw new MigrationServiceError(reason);
};

/**
 * launchd (macOS) or systemd (Linux) around a migration. The runner service must be running. hc's core is not a dori
 * service on macOS: hc starts it as its own launchd job and `com.dori.hc` only asks for one at login, so hc is online when
 * it answers `hc --json ls`, whatever the state of that agent. `invoke` and `timeoutMs` are for tests.
 */
export const systemMigrationService = (
  platform: ServicePlatform, home: string, fs: MigrationFs,
  invoke: Runner = (argv) => run(argv, { timeoutMs: 10_000 }), timeoutMs = 30_000,
): MigrationService => {
  const files = serviceFiles(platform, home);
  const checked = async (argv: readonly string[]) => {
    const result = await invoke(argv);
    if (result.code !== 0) throw new MigrationServiceError(`${argv.join(" ")}: ${result.err || result.out || `exit ${result.code}`}`);
    return result.out;
  };
  const systemctl = (verb: string) => ["systemctl", "--user", verb, RUNNER_UNIT];
  const loaded = async (target: string) => {
    const result = await invoke(["launchctl", "print", target]);
    if (result.code === 0) return true;
    if (/could not find service/i.test(result.err)) return false;
    throw new MigrationServiceError(`launchctl print ${target}: ${result.err || `exit ${result.code}`}`);
  };
  const terminals = (out: string): unknown[] | undefined => {
    try {
      const inventory: unknown = JSON.parse(out);
      return isRecord(inventory) && Array.isArray(inventory.terminals) ? inventory.terminals : undefined;
    } catch {
      return undefined;
    }
  };
  const hcAnswers = async () => {
    const result = await invoke(["hc", "--json", "ls"]);
    return result.code === 0 && terminals(result.out) !== undefined;
  };
  return {
    platform,
    preflight: async (domain) => {
      if (platform !== "darwin") return;
      await checked(["launchctl", "print", domain]);
      const rows = terminals(await checked(["hc", "--json", "ls"]));
      if (!rows) throw new MigrationRefused("cannot read hc terminals");
      if (rows.some((row: unknown) => !isRecord(row) || row.state === "live")) {
        throw new MigrationRefused("hc still has live terminals");
      }
    },
    stop: async (domain) => {
      if (platform === "linux") { await checked(systemctl("stop")); return; }
      for (const label of [RUNNER_LAUNCHD_LABEL, HC_LAUNCHD_LABEL]) {
        const target = `${domain}/${label}`;
        if (!await loaded(target)) continue;
        await checked(["launchctl", "bootout", target]);
        await awaitReady(async () => !await loaded(target), `${target} did not unload`, timeoutMs);
      }
    },
    start: async (domain) => {
      if (platform === "linux") {
        await checked(["systemctl", "--user", "daemon-reload"]);
        await checked(systemctl("restart"));
        return;
      }
      for (const [index, file] of files.entries()) {
        if (!await loaded(`${domain}/${labels[index]}`)) await checked(["launchctl", "bootstrap", domain, file]);
      }
    },
    probe: (wrapper) => awaitReady(async () => (await invoke([wrapper, "runner", "probe"])).code === 0,
      `runner probe failed via ${wrapper}`, timeoutMs),
    verifyOnline: async (domain) => {
      if (platform === "linux") {
        await awaitReady(async () => (await invoke(systemctl("is-active"))).code === 0, "runner service did not come online", timeoutMs);
        return;
      }
      await awaitReady(async () => {
        const result = await invoke(["launchctl", "print", `${domain}/${RUNNER_LAUNCHD_LABEL}`]);
        return result.code === 0 && /^\s*state = running\s*$/m.test(result.out);
      }, `${RUNNER_LAUNCHD_LABEL} did not come online`, timeoutMs);
      await awaitReady(hcAnswers, "hc did not answer `hc --json ls`", timeoutMs);
    },
    readDefinition: async (path) => {
      const text = fs.read(path);
      return platform === "darwin" && text.startsWith("bplist")
        ? checked(["plutil", "-convert", "xml1", "-o", "-", path]) : text;
    },
  };
};
