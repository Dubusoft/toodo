import { loadConfig } from "../config.ts";
import { Registry } from "../registry.ts";
import { realClock, run, setDefaultRunTimeout } from "../run.ts";
import { defaultRunnerDir } from "../runner/fs-safety.ts";
import { StoreError } from "../store.ts";
import { convertJsonState } from "../store-convert.ts";
import { BUILT_IN } from "../tunables.ts";
import { die } from "./context.ts";

/** `dori status [--json]`: the short text an agent reads, or the whole status as JSON. */
export const statusMain = async (args: readonly string[]): Promise<number> => {
  const json = args.length === 1 && args[0] === "--json";
  if (args.length && !json) { console.error("usage: dori status [--json]"); return 1; }
  const { collectStatus, statusJson, statusText } = await import("../status.ts");
  const cfg = await loadConfig();
  await convertJsonState(cfg.stateDir);
  setDefaultRunTimeout(cfg.runTimeoutMs);
  try {
    const registry = new Registry(cfg.stateDir);
    const status = await collectStatus({ run, clock: realClock, config: cfg, tunables: BUILT_IN, registry, runnerDir: defaultRunnerDir() });
    console.log(json ? JSON.stringify(statusJson(status), null, 2) : statusText(status));
  } catch (e) {
    // A state dir whose json store did not convert has no database to read (STORE_CONVERT_FAILED was printed above).
    if (e instanceof StoreError) die(e.message);
    throw e;
  }
  return 0;
};
