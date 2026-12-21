import type { HostToWorker, WorkerToHost } from "../../../../../host/src/protocol.ts";
import type { GitHubTokenResult, GitHubTokens } from "./github-types.ts";

type Request = Extract<WorkerToHost, { type: "github-token" }>;
type Answer = Extract<HostToWorker, { type: "github-token" }>;
type Schedule = (run: () => void, ms: number) => () => void;

const schedule: Schedule = (run, ms) => {
  const timer = setTimeout(run, ms);
  return () => clearTimeout(timer);
};

/** Each request belongs to this Worker alone. A late answer after timeout or shutdown has no recipient. */
export function workerGitHubTokens(
  post: (message: Request) => void,
  options: { readonly signal?: AbortSignal; readonly schedule?: Schedule } = {},
) {
  const { signal } = options;
  const pending = new Map<number, {
    readonly resolve: (result: GitHubTokenResult) => void;
    readonly reject: (reason: unknown) => void;
    readonly cancel: () => void;
  }>();
  let nextId = 0;
  signal?.addEventListener("abort", () => {
    for (const request of pending.values()) {
      request.cancel();
      request.reject(signal.reason);
    }
    pending.clear();
  }, { once: true });

  const answer = ({ id, result }: Answer): void => {
    const request = pending.get(id);
    if (!request) return;
    pending.delete(id);
    request.cancel();
    request.resolve(result);
  };
  const tokens: GitHubTokens = (repo, purpose) => {
    if (signal?.aborted) return Promise.reject(signal.reason);
    const id = ++nextId;
    const request = Promise.withResolvers<GitHubTokenResult>();
    const cancel = (options.schedule ?? schedule)(() => answer({
      type: "github-token", id, result: { ok: false, error: "unavailable", detail: "GitHub token request timed out" },
    }), 15_000);
    pending.set(id, { resolve: request.resolve, reject: request.reject, cancel });
    try {
      post({ type: "github-token", id, repo, purpose });
    } catch {
      answer({ type: "github-token", id, result: { ok: false, error: "unavailable", detail: "Host unavailable" } });
    }
    return request.promise;
  };
  return { tokens, answer };
}
