import { useState } from "react";
import { useMutation } from "@tanstack/react-query";
import { Heading } from "@astryxdesign/core/Heading";
import { breakAtHyphens } from "@/components/break-at-hyphens";
import { Button } from "@/components/button";
import { fill, useMessages } from "@/lib/i18n";
import type { GitHubInstallation } from "@/lib/remote-access";
import type { Messages } from "@/locales/en";
import { useGitHub } from "@/web/github";
import { openUrl } from "@/web/opener";

type Texts = Messages["settings"]["githubPanel"];

/** The repositories an installation reaches, in one line as the toodo.dev account page shows them. */
function repositoriesLine({ repositorySelection, repositories, repositoryCount }: GitHubInstallation, t: Texts): string {
  if (repositorySelection === "all") return t.allRepositories;
  // GitHub could not be asked, or did not list them.
  if (repositorySelection === null || repositories === null || repositoryCount === null) return t.repositoriesUnavailable;
  if (repositoryCount === 0) return t.noRepositories;
  return t.repositories(repositoryCount, repositories.slice(0, 3).join(", "), repositoryCount - Math.min(repositories.length, 3));
}

/**
 * The GitHub block of Settings > Account & devices, under its own heading: the GitHub accounts the Toodo Connector for
 * GitHub app is installed on for this server's toodo.dev account, the repositories each one reaches, and the button
 * that installs the App on GitHub. Installing it and changing its repositories happen on GitHub, in a browser: once the
 * install page is open, a note says to finish there until another account shows up, and the block asks again when the
 * owner comes back to the app or presses Check again. It shows nothing on a server without the host (404) or before
 * the first answer, and asks only while shown (`active`).
 */
export function GitHubSettings({ active }: { active: boolean }) {
  const m = useMessages();
  const t = m.settings.githubPanel;
  const github = useGitHub(active);
  const view = github.data;
  const installations = view?.state === "connected" ? view.installations : [];
  const installUrl = view?.state === "connected" ? view.installUrl : null;
  // The installations connected when the install page opened: its note stays until another one is.
  const [installingFrom, setInstallingFrom] = useState<readonly number[] | null>(null);
  const install = useMutation({
    mutationFn: (url: string) => openUrl(url),
    onSuccess: () => setInstallingFrom(installations.map((installation) => installation.installationId)),
  });
  const manage = useMutation({ mutationFn: (url: string) => openUrl(url) });
  if (view === null || github.isPending) return null;
  const installing =
    installingFrom !== null && installations.every((installation) => installingFrom.includes(installation.installationId));
  return (
    <section aria-label={t.title} className="flex flex-col gap-3">
      <Heading level={4} accessibilityLevel={3} weight="semibold">{t.title}</Heading>
      <p className="text-muted-foreground">{t.intro}</p>
      {github.error && (
        <div role="alert" className="flex flex-col items-start gap-2">
          <p className="break-words text-destructive">{github.error.message}</p>
          <Button
            size="sm"
            variant="secondary"
            className="max-md:min-h-11"
            label={m.app.retryNow}
            isLoading={github.isFetching}
            onClick={() => void github.refetch()}
          />
        </div>
      )}
      {view?.state === "signed-out" && (
        <p className="text-muted-foreground">
          {fill(t.signedOut, { command: <code className="whitespace-nowrap font-mono">toodo remote connect</code> })}
        </p>
      )}
      {view?.state === "connected" && (
        <>
          {installations.length === 0 ? (
            <p className="text-muted-foreground">{t.notConnected}</p>
          ) : (
            <ul aria-label={t.installations} className="flex flex-col gap-2">
              {installations.map((installation) => (
                <li key={installation.installationId} className="flex flex-col items-start gap-0.5">
                  <span className="min-w-0 break-words font-medium">{breakAtHyphens(installation.account)}</span>
                  <span className="min-w-0 break-words text-muted-foreground">
                    {breakAtHyphens(repositoriesLine(installation, t))}
                  </span>
                  <Button
                    size="sm"
                    variant="secondary"
                    className="mt-1 max-md:min-h-11"
                    label={t.manageNamed(installation.account)}
                    onClick={() => manage.mutate(installation.manageUrl)}
                  >
                    {t.manage}
                  </Button>
                </li>
              ))}
            </ul>
          )}
          {manage.error && <p className="break-words text-destructive">{manage.error.message}</p>}
          {installUrl === null ? (
            <p className="text-muted-foreground">{t.unavailable}</p>
          ) : (
            <div className="flex flex-col items-start gap-2">
              <Button
                variant={installations.length === 0 ? "primary" : "secondary"}
                className="max-md:min-h-11"
                label={installations.length === 0 ? t.install : t.installAnother}
                onClick={() => install.mutate(installUrl)}
              />
              {install.error && <p className="break-words text-destructive">{install.error.message}</p>}
            </div>
          )}
          {installing && (
            <div role="status" className="flex flex-col items-start gap-2">
              <p>{t.finishInstalling}</p>
              <Button
                variant="secondary"
                className="max-md:min-h-11"
                label={t.checkAgain}
                isLoading={github.isFetching}
                onClick={() => void github.refetch()}
              />
            </div>
          )}
        </>
      )}
    </section>
  );
}
