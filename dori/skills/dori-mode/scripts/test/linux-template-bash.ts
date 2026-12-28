import { existsSync, readFileSync, writeFileSync } from "node:fs";

/** Prefer the same dynamic file descriptor redirections as Linux, including on Macs with a recent bash. */
export const LINUX_TEMPLATE_BASH: string | undefined = [Bun.which("bash"), "/opt/homebrew/bin/bash", "/usr/local/bin/bash"]
  .find((bash): bash is string => bash !== null && existsSync(bash)
    && Bun.spawnSync([bash, "-c", "exec {fd}</dev/null"], { stdout: "ignore", stderr: "ignore" }).exitCode === 0);

/**
 * Recording bwrap only inspects argv. On stock macOS, bash 3.2 cannot allocate a descriptor with {fd}, so open
 * the same inputs on a fixed descriptor in the test copy. A real bwrap needs distinct descriptors on Linux.
 */
export const recordingWrapper = (source: string, target: string): void => {
  const script = readFileSync(source, "utf8");
  writeFileSync(target, LINUX_TEMPLATE_BASH === undefined && process.platform === "darwin"
    ? script.replaceAll("exec {fd}<", "fd=9; exec 9<") : script);
};
