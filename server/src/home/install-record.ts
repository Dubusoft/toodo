// The record a release install keeps of the server it runs (`toodo init`, host/src/install.ts): install.json in
// toodo's config directory, ~/.config/toodo on Linux and macOS and %APPDATA%\toodo on Windows. It lives in server/ so
// the host and Dori (which follows that server's events and writes its tasks) read the same file.
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";

import type { Variable } from "./root.ts";

const processVariable: Variable = (name) => process.env[name];

/** toodo's config directory, which holds install.json and data-dir. */
export const toodoConfigDir = (home: string, variable: Variable = processVariable, platform: string = process.platform): string =>
  platform === "win32"
    ? join(variable("APPDATA") || join(home, "AppData", "Roaming"), "toodo")
    : join(variable("XDG_CONFIG_HOME") || join(home, ".config"), "toodo");

/** The loopback URL a server listening on `listen` (`HOST:PORT`) answers on: a wildcard address is reached through loopback. */
export const localUrl = (listen: string): string => {
  const at = listen.lastIndexOf(":");
  const host = listen.slice(0, at);
  const local = host === "0.0.0.0" ? "127.0.0.1" : host === "[::]" ? "[::1]" : host;
  return `http://${local}:${listen.slice(at + 1)}`;
};

export type RecordedServer = {
  /** How the install runs the server: "systemd", "launchd", "task" or "process". */
  readonly manager?: string;
  readonly url: string;
  /** The server's data directory, which holds its token files. */
  readonly dataDir: string;
};

/** The server the release install of the user with home `home` runs, or undefined without a readable install.json. */
export const recordedServer = (home: string, variable: Variable = processVariable, platform: string = process.platform): RecordedServer | undefined => {
  const file = join(toodoConfigDir(home, variable, platform), "install.json");
  if (!existsSync(file)) return undefined;
  let raw: { manager?: unknown; listen?: unknown; dataDir?: unknown };
  try { raw = JSON.parse(readFileSync(file, "utf8")) as typeof raw; } catch { return undefined; }
  if (typeof raw.listen !== "string" || typeof raw.dataDir !== "string" || !raw.listen.includes(":")) return undefined;
  return { ...(typeof raw.manager === "string" ? { manager: raw.manager } : {}), url: localUrl(raw.listen), dataDir: raw.dataDir };
};
