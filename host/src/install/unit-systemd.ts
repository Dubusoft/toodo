// The systemd user unit `toodo init` writes on Linux, the marker of every file init writes, and the environment the
// service runs `toodo serve` with.
import { join } from "node:path";

import type { Install } from "./paths.ts";

/** The first line of the files `toodo init` writes, so it never replaces a unit of a checkout (host/toodo.service). */
export const MARKER = "# Written by toodo init; run toodo init again to change it.";

export const environment = (install: Install): [string, string][] => [
  ["TOODO_DATA_DIR", install.dataDir],
  ["TOODO_LISTEN", install.listen],
  ["TOODO_WEB_DIR", join(install.lib, "web")],
  ...(install.dori ? [["DORI_BUN", install.dori.bun], ["PATH", install.dori.path]] as [string, string][] : []),
];

const quoteUnit = (value: string): string => (/[\s"\\]/.test(value) ? `"${value.replace(/["\\]/g, "\\$&")}"` : value);

export const renderUnit = (install: Install): string =>
  [
    MARKER,
    "[Unit]",
    "Description=Toodo",
    "Wants=network-online.target",
    "After=network-online.target",
    "",
    "[Service]",
    ...environment(install).map(([name, value]) => `Environment=${quoteUnit(`${name}=${value}`)}`),
    `ExecStart=${quoteUnit(join(install.lib, "bin", "toodo"))} serve`,
    "Restart=on-failure",
    "RestartSec=5",
    "",
    "[Install]",
    "WantedBy=default.target",
    "",
  ].join("\n");
