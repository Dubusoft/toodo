import { useLayoutEffect, useState, useSyncExternalStore, type MouseEvent, type ReactNode } from "react";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { InternationalizationProvider } from "@astryxdesign/core/i18n";
import { RefreshCw } from "lucide-react";
import { readyAppUpdateKey, useReadyAppUpdate } from "@/components/app-version";
import { Button } from "@/components/button";
import { useI18n, useMessages } from "@/lib/i18n";
import { tonePanel } from "@/lib/status-styles";
import { cn } from "@/lib/utils";
import { platform, type AppUpdate } from "@/platform";
import { dismissNewBuild, newBuild, reloadIntoNewBuild, subscribeNewBuild } from "@/web/build";

/** How many offers the app's page holds in flow (see `UpdateBanner`), and who to tell when that changes. */
let offersInPage = 0;
const offersInPageListeners = new Set<() => void>();

function subscribeOffersInPage(listener: () => void) {
  offersInPageListeners.add(listener);
  return () => {
    offersInPageListeners.delete(listener);
  };
}

function countOfferInPage(change: number) {
  offersInPage += change;
  offersInPageListeners.forEach((listener) => listener());
}

/**
 * The offer of the next update, in flow at the top of the page so it never covers it. The app's page holds it at the
 * top of its main column (`inline`); the copy `main.tsx` renders outside every boundary shows only while no page holds
 * one: where the app is not mounted, as on its sign-in or when an earlier build failed against a newer server.
 */
export function UpdateBanner({ inline = false }: { inline?: boolean }) {
  useLayoutEffect(() => {
    if (!inline) return;
    countOfferInPage(1);
    return () => countOfferInPage(-1);
  }, [inline]);
  const givesWay = useSyncExternalStore(subscribeOffersInPage, () => !inline && offersInPage > 0);
  return givesWay ? null : <OfferedUpdate inline={inline} />;
}

/** The desktop app update Later deferred, kept for the page's life however often its offer mounts again. */
let deferredAppUpdate: string | null = null;

/**
 * Offers one update at a time: the desktop app's own once its shell has it downloaded and ready, else a newer build of
 * the web app. The app's update wins, since restarting into it brings the build its release bundles.
 */
function OfferedUpdate({ inline }: { inline: boolean }) {
  const appUpdate = platform.appUpdate;
  const ready = useReadyAppUpdate(appUpdate);
  // Later hides the version on offer for the rest of this page's life; one readied after it is offered again.
  const [dismissed, setDismissed] = useState(deferredAppUpdate);
  return appUpdate !== undefined && ready !== null && ready !== dismissed ? (
    <AppUpdateBanner
      appUpdate={appUpdate}
      version={ready}
      inline={inline}
      onLater={() => {
        deferredAppUpdate = ready;
        setDismissed(ready);
      }}
    />
  ) : (
    <NewBuildBanner inline={inline} />
  );
}

/** Later takes its offer away with the focused button, so the focus moves on to the page the offer sat in. */
function focusPage(event: MouseEvent<HTMLElement>) {
  event.currentTarget.closest("main")?.focus();
}

/** Offers to restart the desktop app into the update its shell downloaded, which installs anyway when Toodo quits. */
function AppUpdateBanner({ appUpdate, version, inline, onLater }: {
  appUpdate: AppUpdate;
  version: string;
  inline: boolean;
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
    <UpdateOffer region={t.region} title={t.title(version)} description={t.description} inline={inline}>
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
        onClick={(event) => {
          focusPage(event);
          onLater();
        }}
      />
    </UpdateOffer>
  );
}

/** Offers to reload once the server serves a newer build of the web app (see `src/web/build.ts`). */
function NewBuildBanner({ inline }: { inline: boolean }) {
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
    <UpdateOffer
      region={m.app.update.region}
      title={m.app.update.title}
      description={m.app.update.description}
      inline={inline}
    >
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
        onClick={(event) => {
          focusPage(event);
          dismissNewBuild();
        }}
      />
    </UpdateOffer>
  );
}

/**
 * An update on offer: what it is, beside the buttons that take or defer it. In the page it sits above the view;
 * outside it, at the top of the screen in the column of the app's failure notice, clear of the status bar.
 */
function UpdateOffer({
  region,
  title,
  description,
  inline,
  children,
}: {
  region: string;
  title: string;
  description: string;
  inline: boolean;
  children: ReactNode;
}) {
  const { locale, m } = useI18n();
  return (
    <div
      role="status"
      aria-label={region}
      data-update-offer
      className={cn(
        "flex flex-wrap items-center gap-x-3 gap-y-2 rounded-lg p-3 text-sm print:hidden",
        inline ? "mb-4" : "mx-4 mt-[calc(1rem+env(safe-area-inset-top))] md:mx-auto md:max-w-xl",
        tonePanel.info,
      )}
    >
      <RefreshCw aria-hidden className="size-4 shrink-0" />
      <div className="break-words-keep min-w-0 flex-1 basis-48">
        <p className="font-medium">{title}</p>
        <p className="text-xs">{description}</p>
      </div>
      {/* A reload or restart under way is announced in the app's language, not the Astryx default. */}
      <InternationalizationProvider locale={locale} overrides={{ [locale]: { "@astryx.button.loading": m.common.loading, "@astryx.spinner.loading": m.common.loading } }}>
        <div className="flex gap-1 max-md:gap-2">{children}</div>
      </InternationalizationProvider>
    </div>
  );
}
