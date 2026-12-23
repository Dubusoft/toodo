import { useQuery } from "@tanstack/react-query";
import { TriangleAlert } from "lucide-react";
import { useMessages } from "@/lib/i18n";
import { serverCheckKey } from "@/lib/queries/keys";
import { tonePanel } from "@/lib/status-styles";
import { cn } from "@/lib/utils";
import { checkServer, MIN_SERVER_VERSION } from "@/platform/server-compat";

/**
 * Warns while the server the app is signed in to is older than this build supports (`MIN_SERVER_VERSION`), so that
 * what fails against it comes with a reason the owner can act on: update the server. Any other answer shows nothing:
 * the offline banner covers a server that does not answer, and the demo reports no release version.
 */
export function ServerCompatBanner() {
  const t = useMessages().app.serverTooOld;
  const { data: check } = useQuery({
    queryKey: serverCheckKey,
    queryFn: checkServer,
    // The version changes only when the server restarts, and the reconnect after a restart refetches every query
    // (`src/main.tsx`). A check the server did not answer is stale at once, so the next refetch tries it again.
    staleTime: (query) => (query.state.data?.status === "unreachable" ? 0 : Infinity),
  });
  if (check?.status !== "too-old" || check.version === null) {
    return null;
  }

  return (
    <div
      role="alert"
      aria-label={t.region}
      className={cn("mb-4 flex items-center gap-x-3 rounded-lg px-3 py-2", tonePanel.attention)}
    >
      <TriangleAlert aria-hidden className="size-4 shrink-0" />
      <div className="flex min-w-0 flex-1 flex-col gap-0.5">
        <p className="break-words-keep text-sm font-medium">{t.title(check.version)}</p>
        <p className="break-words-keep text-xs">{t.description(MIN_SERVER_VERSION)}</p>
      </div>
    </div>
  );
}
