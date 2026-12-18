import { useState, useSyncExternalStore, type ReactNode } from "react";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { RefreshCw } from "lucide-react";
import { readyAppUpdateKey, useReadyAppUpdate } from "@/components/app-version";
import { Button } from "@/components/button";
import { useMessages } from "@/lib/i18n";
import { tonePanel } from "@/lib/status-styles";
import { cn } from "@/lib/utils";
import { platform, type AppUpdate } from "@/platform";
import { dismissNewBuild, newBuild, reloadIntoNewBuild, subscribeNewBuild } from "@/web/build";

/**
 * Offers one update at a time: the desktop app's own once its shell has it downloaded and ready, else a newer build of
 * the web app. The app's update wins, since restarting into it brings the build its release bundles.
 */
export function UpdateBanner() {
  const appUpdate = platform.appUpdate;
  const ready = useReadyAppUpdate(appUpdate);
  // Later hides the version on offer for the rest of this page's life; one readied after it is offered again.
  const [dismissed, setDismissed] = useState<string | null>(null);
  return appUpdate !== undefined && ready !== null && ready !== dismissed ? (
    <AppUpdateBanner appUpdate={appUpdate} version={ready} onLater={() => setDismissed(ready)} />
  ) : (
    <NewBuildBanner />
  );
}

/** Offers to restart the desktop app into the update its shell downloaded, which installs anyway when Toodo quits. */
function AppUpdateBanner({ appUpdate, version, onLater }: { appUpdate: AppUpdate; version: string; onLater: () => void }) {
  const m = useMessages();
  const t = m.app.appUpdate;
  const queryClient = useQueryClient();
  // The app relaunches into the update. When it does not, because the shell was busy or the install failed (which the
  // shell reports, dropping the update), what the shell has ready is read again.
  const restart = useMutation({
    mutationFn: async () => appUpdate.restart?.(),
    onError: (error) => console.error("Toodo: could not restart into the app update", error),
    onSettled: () => queryClient.invalidateQueries({ queryKey: readyAppUpdateKey }),
  });
  return (
    <UpdateOffer region={t.region} title={t.title(version)} description={t.description}>
      <Button
        size="sm"
        variant="primary"
        label={restart.isPending ? t.restarting : t.restart}
        isDisabled={restart.isPending}
        onClick={() => restart.mutate()}
      />
      <Button size="sm" variant="secondary" label={m.app.update.later} isDisabled={restart.isPending} onClick={onLater} />
    </UpdateOffer>
  );
}

/** Offers to reload once the server serves a newer build of the web app (see `src/web/build.ts`). */
function NewBuildBanner() {
  const m = useMessages();
  const build = useSyncExternalStore(subscribeNewBuild, newBuild);
  const [reloading, setReloading] = useState(false);
  if (build === null) {
    return null;
  }

  const reload = () => {
    setReloading(true);
    void reloadIntoNewBuild();
  };

  return (
    <UpdateOffer region={m.app.update.region} title={m.app.update.title} description={m.app.update.description}>
      <Button
        size="sm"
        variant="primary"
        label={reloading ? m.app.update.reloading : m.app.reload}
        isDisabled={reloading}
        onClick={reload}
      />
      <Button size="sm" variant="secondary" label={m.app.update.later} isDisabled={reloading} onClick={dismissNewBuild} />
    </UpdateOffer>
  );
}

/** An update on offer, fixed over the top of the page: what it is, beside the buttons that take or defer it. */
function UpdateOffer({
  region,
  title,
  description,
  children,
}: {
  region: string;
  title: string;
  description: string;
  children: ReactNode;
}) {
  return (
    <div
      role="status"
      aria-label={region}
      className={cn(
        // On a phone it sits below the header (menu button) and under the drawer's z-30 backdrop, so an open drawer covers it.
        "fixed inset-x-2 top-2 z-50 max-md:top-16 max-md:z-20 mx-auto flex max-w-xl flex-wrap items-center gap-x-3 gap-y-2 rounded-lg p-3 text-sm shadow-md print:hidden",
        tonePanel.info,
      )}
    >
      <RefreshCw aria-hidden className="size-4 shrink-0" />
      <div className="break-words-keep min-w-0 flex-1 basis-48">
        <p className="font-medium">{title}</p>
        <p className="text-xs">{description}</p>
      </div>
      <div className="flex gap-1 max-md:gap-2">{children}</div>
    </div>
  );
}
