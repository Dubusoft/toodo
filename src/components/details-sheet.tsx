import { useMessages } from "@/lib/i18n";
import { useLayoutEffect, useRef, type CSSProperties, type ReactNode, type Ref } from "react";
import { XIcon } from "lucide-react";
import { ErrorBoundary } from "@/components/error-boundary";
import { IconButton } from "@/components/button";
import { ResizeHandle } from "@/components/resize-handle";
import { bringToFront } from "@/lib/front-panel";
import { cn } from "@/lib/utils";

/** Matches an open task details sheet. */
export const detailsSheet = "[data-details-sheet]";

/**
 * The frame of a task details sheet. From `md` up, a panel floating over the window's right side,
 * `width` wide. Below it, a page of its own filling the screen inside its safe-area insets, as the
 * chat is there.
 *
 * From `md` up it keeps its place and width with the chat open, and the chat popup floats over it
 * like a sticky note (see `src/index.css`): opening leaves the chat on top, even when the sheet takes
 * the focus; a later pointer press in the sheet or a focus moved into it brings the sheet to the
 * front, and one inside the chat brings the chat back. On a phone opening a task closes the
 * chat, so the two never meet there. On desktop widths dragging its left edge resizes it leftward.
 * The task's open lane shows with it until it closes (`TaskWithLane` in `lane-view.tsx`): from `lg` up in a
 * full view of its own left of the sheet, layered with it, while the sheet docks against the
 * window's right edge at full height (`lane-view-open` in `src/index.css`); below `lg` in a Lane
 * tab beside the Task tab in the sheet. The same place holds the task's reports and decisions, its chat thread, also
 * when the task has no lane or is done.
 * `full` makes the sheet itself such a view from `lg` up, as a lane alone without a task shows:
 * it fills the window from the sidebar's edge to the right edge, top to bottom, and is not resized.
 *
 * Opening it moves the focus to its heading, unless `takeFocus` is false; closing it returns
 * the focus to `returnFocus()`, or to what had it before, when the focus was in the sheet.
 * Escape is left to the caller, which knows what else Escape closes first.
 */
export function DetailsSheet({
  ref,
  width,
  title,
  full = false,
  takeFocus = true,
  returnFocus,
  onClose,
  banner,
  children,
}: {
  ref?: Ref<HTMLElement>;
  width: string;
  /** The sheet's name and heading; Task details unless given. */
  title?: string;
  /** From `lg` up, fill the window right of the sidebar rather than float at `width`. */
  full?: boolean;
  takeFocus?: boolean;
  returnFocus?: () => HTMLElement | null | undefined;
  onClose: () => void;
  banner?: ReactNode;
  children: ReactNode;
}) {
  const m = useMessages();
  const sheet = useRef<HTMLElement | null>(null);
  const heading = useRef<HTMLHeadingElement>(null);
  // Set while the sheet focuses its heading on opening, which leaves the chat on top.
  const opening = useRef(false);
  const restore = useRef(returnFocus);
  restore.current = returnFocus;

  useLayoutEffect(() => {
    const before = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    const element = sheet.current;
    if (takeFocus) {
      opening.current = true;
      heading.current?.focus({ preventScroll: true });
      opening.current = false;
    }
    return () => {
      const active = document.activeElement;
      // Only take the focus back when closing the sheet lost it, not when it moved on elsewhere.
      if (active !== null && active !== document.body && !element?.contains(active)) {
        return;
      }
      const target = restore.current?.() ?? before;
      if (target?.isConnected) {
        target.focus({ preventScroll: true });
      }
    };
  }, []);

  // The task list reads the sheet's width to stay clear of it.
  useLayoutEffect(() => {
    document.documentElement.style.setProperty("--details-width", width);
    return () => {
      document.documentElement.style.removeProperty("--details-width");
    };
  }, [width]);

  // Closed, it leaves the chat on top again.
  useLayoutEffect(() => () => bringToFront("chat"), []);

  return (
    <aside
      ref={(element) => {
        sheet.current = element;
        if (typeof ref === "function") {
          ref(element);
        } else if (ref) {
          ref.current = element;
        }
      }}
      aria-label={title ?? m.details.sheet.title}
      data-details-sheet=""
      onPointerDown={() => bringToFront("details")}
      onFocus={() => {
        if (!opening.current) bringToFront("details");
      }}
      className={cn(
        "fixed z-40 flex flex-col overflow-hidden border bg-card shadow-xl",
        "max-md:inset-0 max-md:border-0 max-md:pt-[env(safe-area-inset-top)] max-md:pr-[env(safe-area-inset-right)] max-md:pb-[env(safe-area-inset-bottom)] max-md:pl-[env(safe-area-inset-left)]",
        // Floating, it keeps its margin from the status bar, the home indicator and, held sideways, the notch.
        "md:top-[calc(1rem+env(safe-area-inset-top))] md:right-[calc(1rem+env(safe-area-inset-right))] md:bottom-[calc(1rem+env(safe-area-inset-bottom))] md:w-[var(--details-alone-width,var(--sheet-width))] md:rounded-xl",
        // Beside a lane's full view, docked against the window's right edge at full height.
        "lg:lane-view-open:inset-y-0 lg:lane-view-open:right-0 lg:lane-view-open:pt-[env(safe-area-inset-top)] lg:lane-view-open:pb-[env(safe-area-inset-bottom)] lg:lane-view-open:rounded-none lg:lane-view-open:border-y-0 lg:lane-view-open:border-r-0 lg:lane-view-open:shadow-none",
        // A full sheet is the view itself, right of the sidebar.
        full &&
          "lg:inset-y-0 lg:right-0 lg:left-(--sidebar-width) lg:w-auto lg:pt-[env(safe-area-inset-top)] lg:pb-[env(safe-area-inset-bottom)] lg:rounded-none lg:border-0 lg:shadow-none",
      )}
      style={{ "--sheet-width": width } as CSSProperties}
    >
      {!full && <ResizeHandle label={m.details.sheet.resize} width="details-width" />}
      <div className="flex shrink-0 items-center justify-between border-b px-4 py-2">
        <h3 ref={heading} tabIndex={-1} className="text-xs font-medium text-muted-foreground outline-none">
          {title ?? m.details.sheet.title}
        </h3>
        <IconButton
          size="sm"
          variant="ghost"
          className="max-md:min-h-11 max-md:min-w-11"
          label={m.details.sheet.close}
          tooltip={m.details.sheet.closeTooltip}
          icon={<XIcon />}
          onClick={onClose}
        />
      </div>
      {banner}
      {/* The bottom padding lets the end scroll clear of the chat button floating over this corner. While a lane's
          panel shows in it (a task's Lane tab, or a lane alone), the list is a column that does not scroll: the lane
          fills it and only its terminal scrolls. On a phone it then reaches the bottom, as the floating buttons give
          way to it (`lane-panel-shown` in `src/index.css`). */}
      <ul
        className={cn(
          "min-h-0 flex-1 overflow-y-auto overscroll-contain pb-20",
          "has-[[data-lane-panel]:not([hidden])]:flex has-[[data-lane-panel]:not([hidden])]:flex-col has-[[data-lane-panel]:not([hidden])]:overflow-hidden",
          "max-md:has-[[data-lane-panel]:not([hidden])]:pb-0",
        )}
      >
        <ErrorBoundary label="the task details" as="li" className="m-4">
          {children}
        </ErrorBoundary>
      </ul>
    </aside>
  );
}
