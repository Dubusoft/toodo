import { existsSync } from "node:fs";

/**
 * A bash that can run the Linux lane-sandbox template, or undefined when this host has none. The template is installed
 * only on Linux, where bash is 4.1 or later, and it opens the files it hides and re-provides with `exec {fd}<`, a
 * redirection bash 3.2 (the one macOS ships) refuses. Tests that run the Linux wrapper as far as those redirections use
 * this bash and are skipped on a host without one, such as a stock Mac; a Mac with a newer bash (e.g. Homebrew's) runs
 * them too.
 */
export const LINUX_TEMPLATE_BASH: string | undefined = [Bun.which("bash"), "/opt/homebrew/bin/bash", "/usr/local/bin/bash"]
  .find((bash): bash is string => bash !== null && existsSync(bash)
    && Bun.spawnSync([bash, "-c", "exec {fd}</dev/null"], { stdout: "ignore", stderr: "ignore" }).exitCode === 0);
