import { basename, join } from "node:path";
import { doriBun } from "../run.ts";
import { RUNNER_PATHS } from "./fs-safety.ts";
import { migrateConfig, MigrationRefused, type MigrationPaths } from "./migrate-config.ts";
import type { MigrationFs } from "./migrate-fs.ts";
import { serviceFiles, type MigrationService } from "./migrate-service.ts";
import { POLICY_FILE } from "./policy.ts";

const WRAPPER = "runner/bin/dori";
const SANDBOX = "runner/bin/lane-sandbox";
const POLICY = `runner/${POLICY_FILE}`;
export const DOMAIN = "runner/launchd-domain";

const shellEscape = (text: string) => text.replace(/["\\`$]/g, "\\$&");
const wrapper = (root: string, bun: string) =>
  `#!/bin/sh\nexec "${shellEscape(bun)}" "${root}/runner/bin/dori.js" "$@"\n`;
const xmlEscape = (text: string) => text.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");

type RewritePlan = {
  readonly config: ReturnType<typeof migrateConfig> | undefined;
  readonly definitions: readonly { readonly path: string; readonly text: string; readonly mode: number }[];
};

const updateDefinition = (platform: MigrationService["platform"], text: string, paths: MigrationPaths): string => {
  const old = `${paths.legacy}/runner`;
  const next = `${paths.unified}/runner`;
  if (platform === "linux") {
    return text.replace(/^(?:ExecStart|WorkingDirectory)=.*$/gm, (line) =>
      line.replaceAll(/%h\/\.dori\/runner(?=\/|[\s"]|$)/g, "%h/.toodo/runner").replaceAll(old, () => next));
  }
  return text.replace(/(<key>(?:ProgramArguments|WorkingDirectory|StandardOutPath|StandardErrorPath)<\/key>\s*)(<array>[\s\S]*?<\/array>|<string>[^<]*<\/string>)/g,
    (_field, key: string, value: string) => key + value.replaceAll(xmlEscape(old), () => xmlEscape(next)));
};

export const migrationArtifacts = (adapter: { readonly fs: MigrationFs; readonly service: MigrationService; readonly bun?: string }, paths: MigrationPaths) => {
  const { fs, service } = adapter;
  const bun = adapter.bun ?? doriBun();
  const plistOrUnit = serviceFiles(service.platform, paths.home);
  const files: readonly { readonly name: string; readonly path: string; readonly external?: true }[] = [
    { name: "dori", path: WRAPPER }, { name: "lane-sandbox", path: SANDBOX }, { name: POLICY_FILE, path: POLICY },
    { name: RUNNER_PATHS.identity, path: `runner/${RUNNER_PATHS.identity}` },
    { name: "launchd-domain", path: DOMAIN }, { name: "lane-sandbox-hide", path: "lane-sandbox-hide" },
    ...plistOrUnit.map((path) => ({ name: basename(path), path, external: true as const })),
  ];
  const targets = (root: string) => files.map((file) => ({
    name: file.name,
    path: file.external ? file.path : join(root, file.path),
    required: file.external !== undefined || file.path === `runner/${RUNNER_PATHS.identity}`
      || (service.platform === "darwin" && file.path === DOMAIN),
  }));
  const backupDir = (root: string, backup: string) => join(root, "backup", backup);
  const checkFiles = (root: string) => {
    for (const { path, required } of targets(root)) {
      const stat = fs.stat(path);
      if ((required || stat !== undefined) && !stat?.isFile()) throw new MigrationRefused(`${path} is not a regular file`);
    }
  };
  return {
    plan: async (): Promise<RewritePlan> => {
      checkFiles(paths.legacy);
      const policy = join(paths.legacy, POLICY);
      const config = fs.stat(policy) ? migrateConfig(fs.read(policy), paths) : undefined;
      const definitions = await Promise.all(plistOrUnit.map(async (path) => {
        const stat = fs.stat(path);
        if (!stat?.isFile()) throw new MigrationRefused(`${path} is not a regular service definition`);
        const text = await service.readDefinition(path);
        const rewritten = updateDefinition(service.platform, text, paths);
        if (rewritten === text) throw new MigrationRefused(`${path} has no legacy runner path`);
        return { path, text: rewritten, mode: stat.mode & 0o777 };
      }));
      return { config, definitions };
    },
    backup: (root: string, backup: string) => {
      const parent = join(root, "backup");
      if (!fs.stat(parent)) fs.mkdir(parent, { mode: 0o700 });
      if (!fs.stat(parent)?.isDirectory()) throw new MigrationRefused(`${parent} is not a real directory`);
      const dir = backupDir(root, backup);
      fs.mkdir(dir, { mode: 0o700 });
      for (const { name, path } of targets(root)) {
        if (fs.stat(path)?.isFile()) fs.copy(path, join(dir, name));
      }
    },
    rewrite: (plan: RewritePlan, sandbox: string) => {
      const root = paths.unified;
      if (plan.config?.changed.length) fs.write(join(root, POLICY), plan.config.text, 0o600);
      fs.write(join(root, WRAPPER), wrapper(shellEscape(root), bun), 0o700);
      fs.write(join(root, SANDBOX), sandbox, 0o700);
      for (const file of plan.definitions) fs.write(file.path, file.text, file.mode);
    },
    restore: (root: string, backup: string, rewritten: boolean) => {
      const dir = backupDir(root, backup);
      if (!fs.stat(dir)?.isDirectory()) throw new MigrationRefused(`missing backup ${dir}`);
      for (const { name, path, required } of targets(root)) {
        const saved = join(dir, name);
        const stat = fs.stat(saved);
        if ((required || stat !== undefined) && !stat?.isFile()) throw new MigrationRefused(`missing or unsafe backup ${saved}`);
        if (name === POLICY_FILE && rewritten && fs.stat(path)?.isFile()) {
          const current = fs.read(path);
          const original = stat ? fs.read(saved) : undefined;
          if (current !== original && (original === undefined || current !== migrateConfig(original, paths).text)) {
            const aside = `${path}.rolled-back-${backup.slice("pre-runner-migrate-".length)}`;
            if (!fs.stat(aside)) fs.create(aside, current);
          }
        }
        if (stat) {
          if (rewritten && (name === POLICY_FILE || name === "dori" || name === "lane-sandbox" || required)) {
            fs.copy(saved, path);
          }
        } else if (name === "dori") {
          fs.write(path, wrapper("$HOME/.dori", bun), 0o700);
        } else if (rewritten && (name === "lane-sandbox" || name === POLICY_FILE) && fs.stat(path)?.isFile()) {
          fs.unlink(path);
        }
      }
    },
  };
};
