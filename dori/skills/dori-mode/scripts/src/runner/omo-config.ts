import { localOmoConfigIO, type OmoConfigIO, type OmoConfigView, readOmoView, writeCategoryModel } from "../omo-config.ts";
import { cachedModels, listModels, omoCommandRunner } from "../omo-models.ts";
import { envRunner, withLocalBin } from "../tool-jobs.ts";
import type { CommandResults } from "./protocol.ts";

/**
 * omo's per-category models in this runner host's ~/.omo/omo.jsonc (`q.omo.config`, `omo.config.set`), read and
 * changed here the way the supervisor does on its own host (omo-config.ts), so Settings > Dori reaches a runner it has
 * no ssh target for (one added by a pasted command, reached through the relay or its private address). The models
 * omo here can run are listed with the `omo` on ~/.local/bin (%USERPROFILE%\.local\bin on Windows), as the tool jobs
 * find it, and kept MODEL_CACHE_MS.
 */
export class RunnerOmoConfig {
  readonly #io: OmoConfigIO;
  readonly #models: () => Promise<{ readonly models: readonly string[]; readonly error: string | null }>;

  constructor(deps: {
    readonly env: Readonly<Record<string, string | undefined>>; readonly home: string; readonly now: () => number; readonly platform?: NodeJS.Platform;
  }) {
    this.#io = localOmoConfigIO(deps.home);
    const platform = deps.platform ?? process.platform;
    const env = withLocalBin(deps.env, deps.home, platform);
    // Whether a bare "omo" is looked up on the env's Path when spawning is not certain on Windows, so it is resolved here.
    const omo = (): string => {
      if (platform !== "win32") return "omo";
      const pathKey = Object.keys(env).find((k) => k.toUpperCase() === "PATH");
      return Bun.which("omo", { PATH: pathKey ? env[pathKey] : "" }) ?? "omo";
    };
    this.#models = cachedModels(() => listModels(omo(), omoCommandRunner(envRunner(env))), deps.now);
  }

  read(): Promise<OmoConfigView> {
    return readOmoView(this.#io, this.#models());
  }

  /** Sets `category`'s model ("" unsets its models) with `reasoning` ("" for none); refuses what setCategoryModel refuses. */
  async set(body: { readonly category: string; readonly model: string; readonly reasoning: string }): Promise<{ detail: string; result: CommandResults["omo.config.set"] }> {
    await writeCategoryModel(this.#io, body.category, body.model, body.reasoning);
    return { detail: `categories.${body.category}.models ${body.model.trim() ? `set to ${body.model.trim()}` : "unset"}`, result: await this.read() };
  }
}
