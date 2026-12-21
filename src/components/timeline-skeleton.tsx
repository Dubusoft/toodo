import { Skeleton } from "@astryxdesign/core/Skeleton";
import { useI18n } from "@/lib/i18n";
import { useNarrow } from "@/lib/narrow";

/** Widths, in pixels, of the placeholder bar rows, which keep the chart's 40 px row pitch. */
const rowWidths = [300, 260, 320, 280, 300, 240];

/**
 * Widths, in pixels, of the toolbar's three placeholders (scale toggles, period selector, Earliest
 * task and Today buttons) as the real controls measure in each language. Korean labels are shorter
 * than English ones, except that its period selector is wider on a phone.
 */
function toolbarWidths(locale: string, narrow: boolean) {
  return locale === "ko" ? [narrow ? 189 : 160, 95, 175] : [227, 92, 180];
}

/**
 * Stands in for the timeline while its chunk loads, laid out like `TaskGraph` (toolbar, legend line
 * from 768 px where the legend starts open, chart box) so nothing moves when the chart replaces it,
 * in either language and at phone width. The chart box fills the section, as the chart's does.
 * The placeholder rows are positioned out of flow, so they never lift the chart box above the
 * height the row leaves it and the box clips whatever does not fit. It lives outside the
 * timeline's chunk so it ships with the main bundle.
 */
export function TimelineSkeleton() {
  const { locale, m } = useI18n();
  const narrow = useNarrow();
  const widths = toolbarWidths(locale, narrow);
  return (
    <section aria-busy="true" className="flex flex-1 flex-col gap-2">
      <p role="status" className="sr-only">
        {m.tasks.loadingTimeline}
      </p>
      <div aria-hidden="true" className="flex flex-wrap items-center gap-2 text-xs">
        {/* Scale toggles, period selector, and the Earliest task and Today buttons, at their size. */}
        <div className="h-6 max-md:h-11">
          <Skeleton width={widths[0]} radius={2} index={0} />
        </div>
        <div className="h-6 max-md:h-11">
          <Skeleton width={widths[1]} radius={2} index={1} />
        </div>
        <div className="h-6 max-md:h-11">
          <Skeleton width={widths[2]} radius={2} index={2} />
        </div>
        {/* The legend trigger, and from 768 px the open legend's line of marks. */}
        <div className="flex basis-full flex-col gap-1">
          <div className="flex h-[17px] items-center max-md:h-11">
            <Skeleton width={64} height={12} radius={1} index={3} />
          </div>
          <div className="flex h-5 items-center max-md:hidden">
            <Skeleton width="min(100%, 840px)" height={12} radius={1} index={4} />
          </div>
        </div>
      </div>
      <div aria-hidden="true" className="flex min-h-40 flex-1 gap-2">
        <div className="relative min-w-0 flex-1 overflow-hidden rounded-lg border">
          <div className="h-9 border-b bg-muted/40" />
          <div className="absolute inset-x-0 top-9 flex flex-col gap-2.5 ps-6 pt-3">
            {rowWidths.map((width, index) => (
              <div key={index} className="flex h-7.5 items-center">
                <Skeleton width={width} height={20} radius={1} index={index + 5} />
              </div>
            ))}
          </div>
        </div>
      </div>
    </section>
  );
}
