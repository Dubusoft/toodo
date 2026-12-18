import { FlaskConical } from "lucide-react";
import { Button } from "@/components/button";
import { useMessages } from "@/lib/i18n";
import { tonePanel } from "@/lib/status-styles";
import { cn } from "@/lib/utils";
import { leaveDemo } from "@/web/server";

/** Leaves demo mode for the app's first screen (getting started), which asks for the host to reach. */
export function exitDemo(): void {
  leaveDemo();
  location.reload();
}

/**
 * Says the app shows the demo's sample data, and offers to leave it for getting started. Fixed over the app, which
 * fills the screen: on a phone at the top right within the header, whose title takes the left, and below the drawer
 * and the sheets, so it never covers their controls; from `md` up centred at the bottom, clear of the page's title and
 * of the update offer at the top of the page.
 */
export function DemoBanner() {
  const t = useMessages().demo;
  return (
    <div
      role="region"
      aria-label={t.region}
      className={cn(
        "fixed right-2 top-[max(0.25rem,env(safe-area-inset-top))] z-20 md:z-50 flex max-w-[calc(100%-1rem)] items-center md:right-auto md:left-1/2 md:-translate-x-1/2 md:top-auto md:bottom-[max(0.5rem,env(safe-area-inset-bottom))] gap-2 rounded-full py-1 max-md:py-0.5 pl-3 pr-1 text-xs shadow-md print:hidden",
        tonePanel.info,
      )}
    >
      <FlaskConical aria-hidden className="size-3.5 shrink-0" />
      <span className="font-medium" title={t.banner}>
        {t.sample}
      </span>
      <span className="truncate max-md:hidden">· {t.banner}</span>
      <Button size="sm" variant="secondary" className="max-md:min-h-11" label={t.exit} onClick={exitDemo} />
    </div>
  );
}
