import { GITHUB_TOKEN_ERRORS, type GitHubTokenPurpose, type GitHubTokenRequest } from "../../src/lib/remote-access.ts";
import type { GitHubTokenResult } from "./protocol.ts";
import type { RemoteAccess } from "./remote/remote-access.ts";
import { realTimers, type Timers } from "./supervisor.ts";

type Options = {
  readonly service: string;
  readonly remote: Pick<RemoteAccess, "machineToken" | "subscribe">;
  readonly fetch?: (url: URL, init: RequestInit) => Promise<Response>;
  readonly timers?: Timers;
};

const MARGIN_MS = 5 * 60_000;
const unavailable = { ok: false, error: "unavailable", detail: "GitHub token unavailable" } as const;

/** Only the contract fields cross to the Worker, never a service error message or an unexpected field. */
function parseReply(value: unknown, request: GitHubTokenRequest, now: number): GitHubTokenResult {
  if (typeof value !== "object" || value === null) return unavailable;
  const { repo, purpose } = request;
  if (!("repo" in value) || value.repo !== repo || !("purpose" in value) || value.purpose !== purpose
    || !("token" in value) || typeof value.token !== "string" || !/^\S+$/.test(value.token)
    || !("expiresAt" in value) || typeof value.expiresAt !== "number"
    || !Number.isSafeInteger(value.expiresAt) || value.expiresAt <= now
    || !("installationId" in value) || typeof value.installationId !== "number"
    || !Number.isSafeInteger(value.installationId) || value.installationId <= 0
    || !("botLogin" in value) || typeof value.botLogin !== "string" || !value.botLogin.trim()) return unavailable;
  const { token, expiresAt, installationId, botLogin } = value;
  return { ok: true, repo, purpose, token, expiresAt, installationId, botLogin };
}

/** One machine sign-in owns both the cached reads and the requests that can fill them. */
export class GitHubTokenBroker {
  readonly #timers: Timers;
  #unsubscribe: (() => void) | undefined;
  #machine: string | null = null;
  #generation = 0;
  readonly #cache = new Map<string, Extract<GitHubTokenResult, { ok: true }>>();
  readonly #pending = new Map<string, Promise<GitHubTokenResult>>();

  constructor(private readonly options: Options) {
    this.#timers = options.timers ?? realTimers;
    this.#unsubscribe = options.remote.subscribe(() => this.#refresh());
  }

  #refresh(): void {
    const machine = this.#unsubscribe ? this.options.remote.machineToken() : null;
    if (machine === this.#machine) return;
    this.#machine = machine;
    this.#generation++;
    this.#cache.clear();
    this.#pending.clear();
  }

  stop(): void {
    this.#unsubscribe?.();
    this.#unsubscribe = undefined;
    this.#refresh();
  }

  readonly tokens = async (repo: string, purpose: GitHubTokenPurpose): Promise<GitHubTokenResult> => {
    this.#refresh();
    if (!this.#machine) return unavailable;
    const generation = this.#generation;
    if (purpose === "observe") {
      const cached = this.#cache.get(repo);
      if (cached && cached.expiresAt - MARGIN_MS > this.#timers.now()) return cached;
      this.#cache.delete(repo);
      const pending = this.#pending.get(repo);
      if (pending) return pending;
    }
    const mint = this.#mint({ repo, purpose }, this.#machine).then((result) => {
      this.#refresh();
      if (generation !== this.#generation) return unavailable;
      if (purpose === "observe") {
        this.#pending.delete(repo);
        if (result.ok && result.expiresAt - MARGIN_MS > this.#timers.now()) this.#cache.set(repo, result);
      }
      return result;
    });
    if (purpose === "observe") this.#pending.set(repo, mint);
    return mint;
  };

  async #mint(request: GitHubTokenRequest, machine: string): Promise<GitHubTokenResult> {
    const controller = new AbortController();
    const deadline = this.#timers.setTimeout(() => controller.abort(), 10_000);
    try {
      const url = new URL("/api/v1/github/installation-token", this.options.service);
      const response = await (this.options.fetch ?? fetch)(url, {
        method: "POST", redirect: "error", signal: controller.signal,
        headers: { authorization: `Bearer ${machine}`, "content-type": "application/json" },
        body: JSON.stringify(request),
      });
      const value: unknown = await response.json();
      if (controller.signal.aborted) return unavailable;
      if (response.ok) return parseReply(value, request, this.#timers.now());
      if (typeof value === "object" && value !== null && "error" in value) {
        const error = GITHUB_TOKEN_ERRORS.find((code) => code === value.error);
        if (error) return { ok: false, error, detail: `GitHub token request failed: ${error}` };
      }
      return unavailable;
    } catch {
      // Neither transport exceptions nor malformed response bodies are safe to forward.
      return unavailable;
    } finally {
      this.#timers.clearTimeout(deadline);
    }
  }
}
