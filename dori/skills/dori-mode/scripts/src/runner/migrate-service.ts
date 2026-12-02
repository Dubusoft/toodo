import { join } from "node:path";
import type { Runner } from "../run.ts";
import { realClock, run } from "../run.ts";
import { HC_LAUNCHD_LABEL } from "../runtime/hc.ts";
import { LAUNCHD_LABEL, RUNNER_UNIT } from "./service.ts";
import { isRecord } from "../durable-write.ts";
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

const labels = [HC_LAUNCHD_LABEL, LAUNCHD_LABEL] as const;
export const serviceFiles = (platform: ServicePlatform, home: string): readonly string[] =>
  platform === "darwin" ? labels.map((label) => join(home, "Library/LaunchAgents", `${label}.plist`))
    : [join(home, ".config/systemd/user", RUNNER_UNIT)];

class MigrationServiceError extends Error {}

const awaitReady = async (check: () => Promise<boolean>, reason: string): Promise<void> => {
  const deadline = performance.now() + 30_000;
  do {
    if (await check()) return;
    await realClock.sleep(250);
  } while (performance.now() < deadline);
  throw new MigrationServiceError(reason);
};

export const systemMigrationService = (platform: ServicePlatform, home: string, fs: MigrationFs): MigrationService => {
  const files = serviceFiles(platform, home);
  const invoke: Runner = (argv) => run(argv, { timeoutMs: 10_000 });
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
  return {
    platform,
    preflight: async (domain) => {
      if (platform !== "darwin") return;
      await checked(["launchctl", "print", domain]);
      if (!await loaded(`${domain}/${HC_LAUNCHD_LABEL}`)) return;
      const inventory: unknown = JSON.parse(await checked(["hc", "--json", "ls"]));
      if (!isRecord(inventory) || !Array.isArray(inventory.terminals)) throw new MigrationRefused("cannot read hc terminals");
      if (inventory.terminals.some((row: unknown) => !isRecord(row) || row.state === "live")) {
        throw new MigrationRefused("hc still has live terminals");
      }
    },
    stop: async (domain) => {
      if (platform === "linux") { await checked(systemctl("stop")); return; }
      for (const label of [LAUNCHD_LABEL, HC_LAUNCHD_LABEL]) {
        const target = `${domain}/${label}`;
        if (!await loaded(target)) continue;
        await checked(["launchctl", "bootout", target]);
        await awaitReady(async () => !await loaded(target), `${target} did not unload`);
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
      `runner probe failed via ${wrapper}`),
    verifyOnline: (domain) => awaitReady(async () => {
      if (platform === "linux") return (await invoke(systemctl("is-active"))).code === 0;
      for (const label of labels) {
        const result = await invoke(["launchctl", "print", `${domain}/${label}`]);
        if (result.code !== 0 || !/^\s*state = running\s*$/m.test(result.out)) return false;
      }
      return true;
    }, "runner service did not come online"),
    readDefinition: async (path) => {
      const text = fs.read(path);
      return platform === "darwin" && text.startsWith("bplist")
        ? checked(["plutil", "-convert", "xml1", "-o", "-", path]) : text;
    },
  };
};
