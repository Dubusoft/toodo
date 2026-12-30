/**
 * The worker runner's systemd user unit and launchd agent label. The runner's install, service, and remove code and the
 * host's `toodo uninstall` share them; this module imports nothing so host code can import it without pulling in the
 * runner's import graph.
 */
export const RUNNER_UNIT = "dori-runner.service";
export const RUNNER_LAUNCHD_LABEL = "com.dori.runner";
