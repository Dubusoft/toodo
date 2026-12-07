// Where a release install keeps its files (the bundle, the unit or plist, the config directory) and its install record,
// ~/.config/toodo/install.json (%APPDATA%\toodo on Windows).
import { mkdirSync, renameSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";

import { toodoConfigDir } from "../../../server/src/home/install-record.ts";
import type { DoriSetup } from "../dori-install.ts";
import { readText } from "../fs-sync.ts";
import { type Env, UNIT } from "../util.ts";
import type { Manager } from "./lifecycle.ts";
import { LAUNCHD_LABEL } from "./unit-launchd.ts";

type Paths = {
  readonly config: string;
  readonly lib: string;
  readonly unit: string;
  readonly plist: string;
};

/** The user's home directory: HOME, else USERPROFILE (Windows sets no HOME), else the account's. */
export const homeOf = (env: Env): string => env.HOME || env.USERPROFILE || homedir();

/** %LOCALAPPDATA%, from the profile when the variable is missing. */
export const localAppData = (env: Env): string => env.LOCALAPPDATA || join(homeOf(env), "AppData", "Local");

export const paths = (env: Env, platform: string = process.platform): Paths => {
  const home = homeOf(env);
  const config = env.XDG_CONFIG_HOME || join(home, ".config");
  const windows = platform === "win32";
  return {
    config: toodoConfigDir(home, (name) => env[name], platform),
    lib: windows ? join(localAppData(env), "Programs", "toodo") : join(home, ".local", "lib", "toodo"),
    unit: join(config, "systemd", "user", UNIT),
    plist: join(home, "Library", "LaunchAgents", `${LAUNCHD_LABEL}.plist`),
  };
};

/** The `toodo` binary of a bundle in `lib`. */
export const binaryOf = (lib: string, platform: string): string => join(lib, "bin", platform === "win32" ? "toodo.exe" : "toodo");

export type Install = {
  readonly manager: Manager;
  readonly listen: string;
  readonly dataDir: string;
  readonly lib: string;
  /** Set once Dori is set up with this release; the service then runs the supervisor (host/src/main.ts). */
  readonly dori?: DoriSetup;
};

export const writeAtomic = (path: string, text: string, mode = 0o644): void => {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(`${path}.tmp`, text, { mode });
  renameSync(`${path}.tmp`, path);
};

export const readInstall = (p: Paths): Install | undefined => {
  const text = readText(join(p.config, "install.json"));
  return text === undefined ? undefined : (JSON.parse(text) as Install);
};
