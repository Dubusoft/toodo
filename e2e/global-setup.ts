import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import path from "node:path";
import process from "node:process";

const root = path.resolve(import.meta.dirname, "..");

/**
 * Builds the web app into `dist-web/` before the suite, so the tests never serve a missing or
 * stale build. `TOODO_E2E_WEB_DIR` skips the build and must point at an existing one.
 */
export default function globalSetup(): void {
  const webDir = process.env.TOODO_E2E_WEB_DIR;
  if (webDir) {
    if (!existsSync(path.join(webDir, "index.html"))) {
      throw new Error(`TOODO_E2E_WEB_DIR=${webDir} has no index.html; point it at an existing web build.`);
    }
    return;
  }
  const build = spawnSync("npx", ["vite", "build"], { cwd: root, stdio: "inherit" });
  if (build.status !== 0) {
    throw new Error(`"npx vite build" failed (${build.error?.message ?? `exit code ${build.status}`}); the e2e suite needs dist-web/.`);
  }
}
