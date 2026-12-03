import { useMessages } from "@/lib/i18n";
import { useLayoutEffect, useRef, type CSSProperties, type ReactNode, type Ref } from "react";
import { XIcon } from "lucide-react";
import { ErrorBoundary } from "@/components/error-boundary";
import { IconButton } from "@/components/button";
import { ResizeHandle } from "@/components/resize-handle";
import { bringToFront } from "@/lib/front-panel";
import { useSwipeClose } from "@/lib/swipe-close";
import { cn } from "@/lib/utils";

/** Matches an open task details sheet. */
export const detailsSheet = "[data-details-sheet]";

/**
 * The frame of a task details sheet. From `md` up, a panel floating over the window's right side,
 * `width` wide. Below it, a bottom sheet sized to its content up to 90% of the screen, with a
 * grabber: dragging the grabber or the header down closes it.
 *
 * From `md` up it keeps its place and width with the chat open, and the chat popup floats over it
 * like a sticky note (see `src/index.css`): opening leaves the chat on top, even when the sheet takes
 * the focus; a later pointer press in the sheet or a focus moved into it brings the sheet to the
 * front, and one inside the chat brings the chat back. On a phone opening a task closes the
 * chat, so the two never meet there. On desktop widths dragging its left edge resizes it leftward.
 * A lane working on the task floats in a panel of its own left of the sheet, layered with it
 * (`TaskLaneDialog` in `lane-view.tsx`); on a phone a button in the sheet opens it over the sheet.
 *
 * Opening it moves the focus to its heading, unless `takeFocus` is false; closing it returns
 * the focus to `returnFocus()`, or to what had it before, when the focus was in the sheet.
 * Escape is left to the caller, which knows what else Escape closes first.
 */
export function DetailsSheet({
  ref,
  width,
  title,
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
  const drag = useSwipeClose(onClose);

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

  const dragHandlers = drag.handlers;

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
      data-dragging={drag.dragging ? "" : undefined}
      onPointerDown={() => bringToFront("details")}
      onFocus={() => {
        if (!opening.current) bringToFront("details");
      }}
      className={cn(
        "fixed z-40 flex flex-col overflow-hidden border bg-card shadow-xl",
        "max-md:inset-x-0 max-md:bottom-0 max-md:max-h-[90dvh] max-md:rounded-t-2xl max-md:border-b-0 max-md:pb-[env(safe-area-inset-bottom)] max-md:transition-transform max-md:data-dragging:transition-none motion-reduce:transition-none",
        "md:inset-y-4 md:right-4 md:w-[var(--details-alone-width,var(--sheet-width))] md:rounded-xl",
      )}
      style={
        {
          "--sheet-width": width,
          transform: drag.offset === 0 ? undefined : `translateY(${drag.offset}px)`,
        } as CSSProperties
      }
    >
      <ResizeHandle label={m.details.sheet.resize} width="details-width" />
      <div className="flex shrink-0 justify-center pt-2 pb-1 md:hidden touch-none" {...dragHandlers}>
        <span data-grabber aria-hidden className="h-1 w-9 rounded-full bg-muted-foreground/40" />
      </div>
      <div
        className="flex shrink-0 items-center justify-between border-b px-4 py-2 max-md:touch-none max-md:pt-0"
        {...dragHandlers}
      >
        <h3 ref={heading} tabIndex={-1} className="text-xs font-medium text-muted-foreground outline-none">
          {title ?? m.details.sheet.title}
        </h3>
        <IconButton
          size="sm"
          variant="ghost"
          label={m.details.sheet.close}
          tooltip={m.details.sheet.closeTooltip}
          icon={<XIcon />}
          onClick={onClose}
        />
      </div>
      {banner}
      {/* The bottom padding lets the end scroll clear of the chat button floating over this corner. */}
      <ul className="min-h-0 flex-1 overflow-y-auto overscroll-contain pb-14">
        <ErrorBoundary label="the task details" as="li" className="m-4">
          {children}
        </ErrorBoundary>
      </ul>
    </aside>
  );
}
