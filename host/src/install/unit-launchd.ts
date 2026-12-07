// The launchd agent `toodo init` writes on macOS.
import { join } from "node:path";

import { homeOf, type Install } from "./paths.ts";
import type { Env } from "../util.ts";
import { environment, MARKER } from "./unit-systemd.ts";

export const LAUNCHD_LABEL = "dev.toodo.server";

export const xml = (value: string): string => value.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");

/**
 * The home `toodo init` resolved, and TOODO_HOME / DORI_HOME when set: launchd gives an agent the account's home, not
 * the one init ran under, so without these the server (and its supervisor) would resolve another user's or the real home.
 */
const homeEnvironment = (env: Env): [string, string][] => [
  ["HOME", homeOf(env)],
  ...(["TOODO_HOME", "DORI_HOME"] as const).flatMap((name): [string, string][] => (env[name] ? [[name, env[name]]] : [])),
];

export const renderPlist = (install: Install, env: Env): string => {
  const log = xml(join(install.dataDir, "server.log"));
  return [
    `<?xml version="1.0" encoding="UTF-8"?>`,
    `<!-- ${MARKER.slice(2)} -->`,
    `<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">`,
    `<plist version="1.0">`,
    `<dict>`,
    `  <key>Label</key><string>${LAUNCHD_LABEL}</string>`,
    `  <key>ProgramArguments</key><array><string>${xml(join(install.lib, "bin", "toodo"))}</string><string>serve</string></array>`,
    `  <key>EnvironmentVariables</key><dict>`,
    ...[...homeEnvironment(env), ...environment(install)].map(([name, value]) => `    <key>${name}</key><string>${xml(value)}</string>`),
    `  </dict>`,
    `  <key>RunAtLoad</key><true/>`,
    `  <key>KeepAlive</key><dict><key>SuccessfulExit</key><false/></dict>`,
    `  <key>StandardOutPath</key><string>${log}</string>`,
    `  <key>StandardErrorPath</key><string>${log}</string>`,
    `</dict>`,
    `</plist>`,
    ``,
  ].join("\n");
};
