import type { GitHubApi } from "../src/github-types.ts";

/** A GitHubApi answering only `over`; any other method is refused, so an unexpected read shows as a failure. */
export const fakeGitHubApi = (over: Partial<GitHubApi>): GitHubApi => new Proxy(over, {
  get: (target, key) => target[key as keyof GitHubApi] ?? (async () => ({ ok: false, error: `unexpected ${String(key)}`, code: 1 })),
}) as GitHubApi;
