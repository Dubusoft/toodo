/**
 * The toodo.dev account's GitHub App as the host reads it from toodo.dev: `GET /api/github` says whether this server is
 * signed in to toodo.dev, where the App is installed from, and which repositories each installation reaches (404 on a
 * server without the host).
 */
import { useQuery } from "@tanstack/react-query";
import type { GitHubView } from "@/lib/remote-access";
import { readHostView } from "@/web/session";

const GITHUB_PATH = "/api/github";
const githubKey = ["github"] as const;

/**
 * The account's GitHub App while `active`, or `null` when this server has none. Each answer costs the host a request to
 * toodo.dev, which asks GitHub, so only a shown section asks.
 */
export function useGitHub(active: boolean) {
  return useQuery({
    queryKey: githubKey,
    queryFn: () => readHostView<GitHubView>(GITHUB_PATH),
    enabled: active,
    // The App is installed on GitHub's page, in another tab or the system browser: ask again when the owner is back.
    refetchOnWindowFocus: true,
  });
}
