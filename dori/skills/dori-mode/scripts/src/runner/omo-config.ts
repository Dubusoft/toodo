import { localOmoConfigIO, type OmoConfigIO, type OmoConfigView, readOmoView, writeCategoryModel } from "../omo-config.ts";
import { cachedModels, listModels, omoCommandRunner } from "../omo-models.ts";
import { envRunner, withLocalBin } from "../tool-jobs.ts";
import type { CommandResults } from "./protocol.ts";

/**
 * omo's per-category models in this runner host's ~/.omo/omo.jsonc (`q.omo.config`, `omo.config.set`), read and
 * changed here the way the supervisor does on its own host (omo-config.ts), so Settings > Dori reaches a runner it has
 * no ssh target for (one added by a pasted command, reached through the relay or its private address). The models
 * omo here can run are listed with the `omo` on ~/.local/bin, as the tool jobs find it, and kept MODEL_CACHE_MS.
 */
export class RunnerOmoConfig {
  readonly #io: OmoConfigIO;
  readonly #models: () => Promise<{ readonly models: readonly string[]; readonly error: string | null }>;

  constructor(deps: {
    readonly env: Readonly<Record<string, string | undefined>>; readonly home: string; readonly now: () => number; readonly platform?: NodeJS.Platform;
  }) {
    this.#io = localOmoConfigIO(deps.home);
    // withLocalBin joins PATH with ':', so on Windows the listing is not run (as over ssh to a Windows machine).
    this.#models = (deps.platform ?? process.platform) === "win32"
      ? async () => ({ models: [], error: "omo's models are not listed on a Windows machine yet" })
      : cachedModels(() => listModels("omo", omoCommandRunner(envRunner(withLocalBin(deps.env, deps.home)))), deps.now);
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
