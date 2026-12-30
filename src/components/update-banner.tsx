import { useState, useSyncExternalStore, type ReactNode } from "react";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { RefreshCw } from "lucide-react";
import { readyAppUpdateKey, useReadyAppUpdate } from "@/components/app-version";
import { Button } from "@/components/button";
import { AstryxI18n, useI18n, useMessages } from "@/lib/i18n";
import { tonePanel } from "@/lib/status-styles";
import { cn } from "@/lib/utils";
import { platform, type AppUpdate } from "@/platform";
import { dismissNewBuild, newBuild, reloadIntoNewBuild, subscribeNewBuild } from "@/web/build";
import { reachability, subscribeReachability } from "@/web/connection";

/**
 * Offers one update at a time, as a toast fixed over the page: the desktop app's own once its shell has it downloaded
 * and ready, or the mobile app's live update once its web bundle is downloaded and queued, else a newer build of the
 * web app. The app's update wins, since restarting into it brings the build its release bundles.
 * While the server does not answer, the connection-lost toast takes this place (`offline-screen.tsx`) and the offer
 * waits, as a reload needs the server; the offer returns once the server answers again.
 */
export function UpdateBanner() {
  const appUpdate = platform.appUpdate;
  const ready = useReadyAppUpdate(appUpdate);
  // Later hides the version on offer for the rest of this page's life; one readied after it is offered again.
  const [dismissed, setDismissed] = useState<string | null>(null);
  const reach = useSyncExternalStore(subscribeReachability, reachability);
  if (reach === "unreachable" || reach === "retrying") {
    return null;
  }
  return appUpdate !== undefined && ready !== null && ready !== dismissed ? (
    <AppUpdateBanner
      appUpdate={appUpdate}
      version={ready}
      onLater={() => {
        focusPage();
        setDismissed(ready);
      }}
    />
  ) : (
    <NewBuildBanner />
  );
}

/** Later takes its offer away with the focused button, so the focus moves on to the page beneath the toast. */
function focusPage() {
  document.querySelector("main")?.focus();
}

/**
 * Offers to restart the app into the update its shell downloaded. The desktop app installs it anyway when Toodo quits;
 * the mobile app applies its live update the next time the person leaves the app.
 */
function AppUpdateBanner({ appUpdate, version, onLater }: {
  appUpdate: AppUpdate;
  version: string;
  onLater: () => void;
}) {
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
  // The spinner of a pending restart shows at full strength, where a disabled button's label would fade.
  return (
    <UpdateOffer
      region={t.region}
      title={t.title(version)}
      description={platform.kind === "capacitor" ? t.mobileDescription : t.description}
    >
      <Button
        size="sm"
        variant="primary"
        className="max-md:min-h-11"
        label={restart.isPending ? t.restarting : t.restart}
        isLoading={restart.isPending}
        onClick={() => restart.mutate()}
      />
      <Button
        size="sm"
        variant="secondary"
        className="max-md:min-h-11"
        label={m.app.update.later}
        isDisabled={restart.isPending}
        onClick={onLater}
      />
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
        className="max-md:min-h-11"
        label={reloading ? m.app.update.reloading : m.app.reload}
        isLoading={reloading}
        onClick={reload}
      />
      <Button
        size="sm"
        variant="secondary"
        className="max-md:min-h-11"
        label={m.app.update.later}
        isDisabled={reloading}
        onClick={() => {
          focusPage();
          dismissNewBuild();
        }}
      />
    </UpdateOffer>
  );
}

/** An update on offer, fixed over the page: what it is, beside the buttons that take or defer it. */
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
  const { m } = useI18n();
  return (
    <div
      role="status"
      aria-label={region}
      data-update-offer
      // The toast sits at the top centre of the screen: on a phone below the header's menu button and under the
      // drawer's z-30 backdrop; from md up 1rem below the top edge, over the page header and above the sidebar.
      className={cn(
        "fixed inset-x-2 top-[calc(4rem+env(safe-area-inset-top))] z-20 mx-auto flex max-w-xl flex-wrap items-center gap-x-3 gap-y-2 rounded-lg p-3 text-sm shadow-md print:hidden",
        "md:top-[calc(1rem+env(safe-area-inset-top))] md:z-50",
        tonePanel.info,
      )}
    >
      <RefreshCw aria-hidden className="size-4 shrink-0" />
      <div className="break-words-keep min-w-0 flex-1 basis-48">
        <p className="font-medium">{title}</p>
        <p className="text-xs">{description}</p>
      </div>
      {/* A reload or restart under way is announced in the app's language, not the Astryx default. */}
      <AstryxI18n overrides={{ "@astryx.button.loading": m.common.loading, "@astryx.spinner.loading": m.common.loading }}>
        <div className="flex gap-1 max-md:gap-2">{children}</div>
      </AstryxI18n>
    </div>
  );
}
