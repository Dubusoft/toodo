import { useSyncExternalStore, type ReactNode } from "react";
import { useQueryClient } from "@tanstack/react-query";
import { WifiOff } from "lucide-react";
import { Button } from "@/components/button";
import { When } from "@/components/when";
import { AstryxI18n, fill, useI18n } from "@/lib/i18n";
import { queryKeys } from "@/lib/queries";
import { tonePanel } from "@/lib/status-styles";
import { cn } from "@/lib/utils";
import { reachability, retryNow, signInExpired, subscribeReachability, unreachableCause } from "@/web/connection";

/**
 * Tells while `toodo-server` does not answer and takes the banner away once it answers
 * again. The app stays mounted underneath, so what was loaded stays readable and nothing
 * typed or selected is lost; buttons that change data are disabled meanwhile (see
 * `src/components/button.tsx`). What was loaded may come from an earlier visit (see
 * `src/web/query-cache.ts`), so the banner tells when.
 */
export function ConnectionGate({ children }: { children: ReactNode }) {
  const state = useSyncExternalStore(subscribeReachability, reachability);
  const offline = state === "unreachable" || state === "retrying";
  return (
    <>
      {offline && <OfflineBanner retrying={state === "retrying"} />}
      {children}
    </>
  );
}

function OfflineBanner({ retrying }: { retrying: boolean }) {
  const { m } = useI18n();
  const copy = m.app.offline;
  const reason = navigator.onLine ? unreachableCause(m) : copy.deviceOffline;
  // Only a reload signs in to the proxy again, so waiting for an answer would never end.
  const signIn = navigator.onLine && signInExpired();
  const loadedAt = useQueryClient().getQueryState(queryKeys.tasks)?.dataUpdatedAt;
  // The toast sits at the top centre of the screen, in the update offer's place (`update-banner.tsx`), which gives way
  // to it meanwhile: on a phone below the header's menu button and under the drawer's z-30 backdrop; from md up 1rem
  // below the top edge, over the page header and above the sidebar.
  return (
    <div
      role="alert"
      data-connection-toast
      className={cn(
        "fixed inset-x-2 top-[calc(4rem+env(safe-area-inset-top))] z-20 mx-auto flex max-w-xl flex-wrap items-center gap-x-3 gap-y-2 rounded-lg p-3 text-sm shadow-md print:hidden",
        "md:top-[calc(1rem+env(safe-area-inset-top))] md:z-50",
        tonePanel.attention,
      )}
    >
      <WifiOff aria-hidden className="size-4 shrink-0" />
      <div className="break-words-keep min-w-0 flex-1 basis-48">
        <p className="font-medium">
          {signIn ? copy.signIn : copy.unreachable}
        </p>
        <p className="text-xs">
          {loadedAt ? fill(copy.readOnly, { when: <When at={Math.floor(loadedAt / 1000)} /> }) : copy.stale}{" "}
          {signIn ? copy.pausedSignIn : copy.paused}
        </p>
        {reason && (
          <details className="mt-1">
            {/* A finger's taps reach it across 44px, the lines around it unmoved; focus shows the app's ring. */}
            <summary className="cursor-pointer rounded-sm text-xs underline-offset-2 hover:underline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-primary pointer-coarse:-my-3.5 pointer-coarse:py-3.5">
              {copy.details}
            </summary>
            <p className="text-xs">{reason}</p>
          </details>
        )}
      </div>
      {signIn ? (
        <Button size="sm" variant="secondary" className="max-md:min-h-11" label={m.app.reload} onClick={() => location.reload()} />
      ) : (
        // A retry under way is announced in the app's language, not the Astryx default.
        <AstryxI18n overrides={{ "@astryx.button.loading": m.common.loading, "@astryx.spinner.loading": m.common.loading }}>
          <Button
            size="sm"
            variant="secondary"
            className="max-md:min-h-11"
            label={retrying ? copy.trying : m.app.retryNow}
            isLoading={retrying}
            onClick={retryNow}
          />
        </AstryxI18n>
      )}
    </div>
  );
}
