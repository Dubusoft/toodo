// The launchd agent `toodo init` writes on macOS.
import { join } from "node:path";

import type { Install } from "./paths.ts";
import { environment, MARKER } from "./unit-systemd.ts";

export const LAUNCHD_LABEL = "dev.toodo.server";

export const xml = (value: string): string => value.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");

export const renderPlist = (install: Install): string => {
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
    ...environment(install).map(([name, value]) => `    <key>${name}</key><string>${xml(value)}</string>`),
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
