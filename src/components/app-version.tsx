import { useEffect, useState, useSyncExternalStore, type ReactNode } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { CircleArrowUp } from "lucide-react";
import { Button } from "@/components/button";
import { useMessages } from "@/lib/i18n";
import { toneText } from "@/lib/status-styles";
import { cn } from "@/lib/utils";
import { platform, type AppUpdate } from "@/platform";
import { reloadIntoNewBuild, runningBuild, servedBuild, subscribeNewBuild } from "@/web/build";
import { isAppleMobile } from "@/web/install";

const appUpdateKey = ["app-update"] as const;

/** The query of the update the desktop shell has ready, under the status's key: refreshing that reads it again too. */
export const readyAppUpdateKey = [...appUpdateKey, "ready"] as const;

/** The desktop app's check asks its update feed, so once in a while is enough, as for the server's update check. */
const CHECK_STALE_MS = 6 * 60 * 60 * 1000;

/** A shell's rejection can be a bare string. */
const reason = (failure: unknown) => (failure instanceof Error ? failure.message : String(failure));

/** One version in Settings > General > Version: what it is of and the version, then whether a newer one is out and how to get it. */
export function VersionRow({ label, version, children }: { label: string; version: ReactNode; children?: ReactNode }) {
  return (
    <div role="group" aria-label={label} className="flex flex-col gap-2">
      <div className="flex items-center justify-between gap-2">
        <span className="font-medium">{label}</span>
        <span className="text-muted-foreground">{version}</span>
      </div>
      {children}
    </div>
  );
}

/** That a newer version is out, announced as it shows. */
export function NewerNotice({ children }: { children: ReactNode }) {
  return (
    <p role="status" className="flex items-start gap-1.5 font-medium">
      <CircleArrowUp aria-hidden className={cn("mt-0.5 size-4 shrink-0", toneText.info)} />
      {children}
    </p>
  );
}

/**
 * The app's own version, apart from the server's: in a browser the build this tab runs, which Update app swaps for the
 * one the server serves once they differ; in the desktop app its release, which its updater checks and installs; in the
 * mobile app its release, which the store updates, and the web bundle it runs, which a live update replaces: one that
 * is downloaded is announced with a button to restart into it.
 */
export function AppVersion() {
  const appUpdate = platform.appUpdate;
  return appUpdate ? <NativeAppVersion appUpdate={appUpdate} /> : <WebAppVersion />;
}

/** This tab's build against the one the server served at the last check; the dev server names no build to compare. */
function WebAppVersion() {
  const m = useMessages();
  const t = m.settings.appUpdate;
  const running = runningBuild();
  const served = useSyncExternalStore(subscribeNewBuild, servedBuild);
  const [reloading, setReloading] = useState(false);
  const reload = () => {
    setReloading(true);
    void reloadIntoNewBuild();
  };
  return (
    <VersionRow label={m.settings.appVersion} version={running === null ? t.devBuild : t.build(running)}>
      {running !== null && served !== null && served !== running ? (
        <>
          <NewerNotice>{t.newBuild}</NewerNotice>
          <Button size="sm" variant="secondary" className="self-start max-md:min-h-11" label={reloading ? m.app.update.reloading : t.update} isDisabled={reloading} onClick={reload} />
        </>
      ) : (
        running !== null && <p className="text-muted-foreground">{served === running ? t.latestBuild : t.notChecked}</p>
      )}
    </VersionRow>
  );
}

/**
 * The version of the desktop app's update that its shell downloaded and has ready to install, or null while none is
 * (and outside the desktop app): read when first shown, and again with the status each time the shell readies one.
 * The update banner shares it with Settings > General > Version.
 */
export function useReadyAppUpdate(appUpdate: AppUpdate | undefined): string | null {
  const queryClient = useQueryClient();
  const { data } = useQuery({
    queryKey: readyAppUpdateKey,
    queryFn: async () => (await appUpdate?.ready?.()) ?? null,
    enabled: appUpdate?.ready !== undefined,
    // The shell answers, also while the server does not.
    networkMode: "always",
    retry: false,
  });
  useEffect(
    () => appUpdate?.onReady?.(() => void queryClient.invalidateQueries({ queryKey: appUpdateKey })),
    [appUpdate, queryClient],
  );
  return data ?? null;
}

/**
 * The desktop or mobile app's release. The desktop app's check tells of a newer one, and its button does what the
 * tray's update item does: it checks for a newer release and downloads it, and restarts into one that is ready. The
 * mobile app is updated by its store, which only the phone can check; it also shows the version of the web bundle it
 * runs, so the owner can tell whether a live update was applied (the desktop bundle always equals its release), and
 * a live update that is downloaded and queued, with a button to restart into it instead of waiting for the app to
 * go to the background.
 */
function NativeAppVersion({ appUpdate }: { appUpdate: AppUpdate }) {
  const m = useMessages();
  const t = m.settings.appUpdate;
  const queryClient = useQueryClient();
  const status = useQuery({
    queryKey: appUpdateKey,
    queryFn: () => appUpdate.status(),
    // The shell answers, also while the server does not.
    networkMode: "always",
    retry: false,
    staleTime: CHECK_STALE_MS,
  });
  const ready = useReadyAppUpdate(appUpdate);
  const install = useMutation({
    mutationFn: async (action: "restart" | "update") => (action === "restart" ? appUpdate.restart?.() : appUpdate.update?.()),
    onSettled: () => queryClient.invalidateQueries({ queryKey: appUpdateKey }),
  });
  const restarting = install.isPending && install.variables === "restart";
  const latest = status.data?.latest ?? null;
  const failure = status.error ? reason(status.error) : (status.data?.error ?? null);
  return (
    <VersionRow label={m.settings.appVersion} version={status.data ? `v${status.data.version}` : status.isPending && m.settings.connecting}>
      {appUpdate.update === undefined ? (
        <>
          <div className="flex items-center justify-between gap-2 text-xs text-muted-foreground">
            <span>{t.webBundle}</span>
            <code aria-label={t.webBundle}>{`v${__TOODO_VERSION__}`}</code>
          </div>
          {ready !== null && (
            <>
              <NewerNotice>{t.ready(`v${ready}`)}</NewerNotice>
              <Button
                size="sm"
                variant="secondary"
                className="self-start max-md:min-h-11"
                label={restarting ? m.app.appUpdate.restarting : m.app.appUpdate.restart}
                isDisabled={install.isPending}
                onClick={() => install.mutate("restart")}
              />
              {install.error && <p role="alert" className="break-words text-destructive">{reason(install.error)}</p>}
            </>
          )}
          <p className="text-muted-foreground">{t.checkInStore}</p>
          <details>
            <summary className="cursor-pointer text-muted-foreground pointer-coarse:-my-3 pointer-coarse:py-3">{m.settings.showHow}</summary>
            <p className="pt-2 text-muted-foreground">{isAppleMobile() ? t.storeHow.ios : t.storeHow.android}</p>
          </details>
        </>
      ) : (
        <>
          {ready !== null ? (
            <NewerNotice>{t.ready(`v${ready}`)}</NewerNotice>
          ) : latest !== null ? (
            <NewerNotice>{t.newVersion(`v${latest}`)}</NewerNotice>
          ) : failure !== null ? (
            <p className="break-words text-muted-foreground">{m.settings.updateCheckFailed(failure)}</p>
          ) : (
            status.data && <p className="text-muted-foreground">{m.settings.upToDate}</p>
          )}
          <Button
            size="sm"
            variant="secondary"
            className="self-start max-md:min-h-11"
            label={
              ready === null
                ? latest !== null
                  ? t.update
                  : m.app.desktopShell.checkForUpdates
                : restarting
                  ? m.app.appUpdate.restarting
                  : m.app.appUpdate.restart
            }
            isDisabled={install.isPending}
            onClick={() => install.mutate(ready === null ? "update" : "restart")}
          />
          {install.error && <p role="alert" className="break-words text-destructive">{reason(install.error)}</p>}
        </>
      )}
    </VersionRow>
  );
}
