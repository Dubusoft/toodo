import { installationReaches } from "../../../../../../src/lib/remote-access.ts";
import { Repos } from "../repos.ts";
import { readGitHubView, type ToodoClientConfig, type ToodoFetch } from "../toodo-client.ts";
import { type CliCommand, die } from "./context.ts";

const APP = "Toodo Connector for GitHub";

/**
 * What to tell the owner after `dori repos add <repo>`, one line per entry, empty when the GitHub App reaches the repo.
 * The App only delivers the repo's webhooks (PR and CI updates); Dori reads and writes it with gh and git.
 * The check only advises: whatever goes wrong reading the server's `/api/github` becomes a GITHUB_APP_UNKNOWN line.
 * A missing App links to the owner's existing installation (repositories are added there) or else to a fresh install.
 */
export const githubAppLines = async (
  repo: string,
  config: ToodoClientConfig,
  deps: { readonly fetch?: ToodoFetch } = {},
): Promise<string[]> => {
  const unknown = (why: string) => [`GITHUB_APP_UNKNOWN ${repo} ${why}`];
  let view;
  try { view = await readGitHubView(config, deps); } catch (e) {
    return unknown(e instanceof Error ? e.message : String(e));
  }
  if (view.state === "signed-out") return unknown("this server is not signed in to toodo.dev");
  const reaches = installationReaches(view.installations, repo);
  if (reaches === true) return [];
  if (reaches === null) return unknown("an installation of this owner could not list its repositories");
  const owner = repo.split("/")[0]?.toLowerCase();
  const link = view.installations.find((i) => i.account.toLowerCase() === owner)?.manageUrl ?? view.installUrl;
  return [
    `GITHUB_APP_MISSING ${repo}`,
    `The ${APP} app does not reach ${repo}, so Dori gets no webhooks (PR and CI updates) from it; reading and writing it`
      + " uses gh and git and does not need the app. The owner installs it for that repository from Settings >"
      + ` Account & devices > GitHub in the Toodo app.${link === null ? " Installing is unavailable on this server right now." : ` Install link: ${link}`}`,
  ];
};

/** `dori repos add|remove <owner/repo> | dori repos list`: this machine's watched GitHub repos. */
export const reposCommand: CliCommand = {
  options: {},
  run: async ({ config, deps, flags }) => {
    const [action, repo, ...extra] = flags.positionals;
    const repos = new Repos(config.stateDir);
    if (Object.keys(flags.values).length || extra.length ||
        (action === "list" ? repo !== undefined : !repo || (action !== "add" && action !== "remove"))) {
      die("usage: dori repos add/remove <owner/repo> | dori repos list");
    }
    switch (action) {
      case "add": {
        const added = repo ?? die("repos add needs owner/repo");
        repos.add(added);
        for (const line of await githubAppLines(added.trim().toLowerCase(), deps.tunables.toodoEvents)) console.error(line);
        break;
      }
      case "remove": repos.remove(repo ?? die("repos remove needs owner/repo")); break;
      case "list": break;
      default: die("usage: dori repos add/remove <owner/repo> | dori repos list");
    }
    console.log(JSON.stringify(repos.list(), null, 2));
  },
};
