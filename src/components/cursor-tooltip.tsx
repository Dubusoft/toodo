import { useEffect, useRef, useState, type FocusEvent, type PointerEvent as ReactPointerEvent, type ReactNode, type RefObject } from "react";
import { createPortal } from "react-dom";
import { Tooltip } from "@astryxdesign/core/Tooltip";

/** As long as the tooltip's own hover delay, so a pointer passing over a list shows nothing. */
const HOVER_DELAY_MS = 200;
/** Closer than this to the window's bottom edge, a cursor's tooltip opens above it. */
const BOTTOM_ROOM = 120;
/** Closer than this to the window's right edge, a cursor's tooltip ends at it. */
const RIGHT_ROOM = 320;
/** The room beside the trigger a keyboard focus needs to open its tooltip there. */
const SIDE_ROOM = 240;

/** Where a cursor's tooltip opens: the anchor point, and which way it flips to stay in the window. */
type Spot = { x: number; top: number; above: boolean; end: boolean };

/**
 * Near an edge, the tooltip flips to the side of the cursor with more room, so it is never cut off,
 * however wide the sidebar it opens from.
 */
function spotAt(x: number, y: number): Spot {
  const below = window.innerHeight - y;
  const right = window.innerWidth - x;
  const above = below < BOTTOM_ROOM && y > below;
  return { x, top: above ? y - 4 : y + 14, above, end: right < RIGHT_ROOM && x > right };
}

export type CursorTooltipOptions<T extends HTMLElement> = {
  content: ReactNode;
  /** Whether the trigger shows its tooltip now, such as only while its text is cut; always when left out. */
  gate?: (trigger: T) => boolean;
  /** A selector for the trigger's container whose right edge bounds the room beside it; the window when left out. */
  boundary?: string;
};

export type CursorTooltip<T extends HTMLElement> = {
  ref: RefObject<T | null>;
  /** Spread on the trigger. */
  triggerProps: {
    onPointerEnter: (event: ReactPointerEvent<T>) => void;
    onPointerMove: (event: ReactPointerEvent<T>) => void;
    onPointerLeave: () => void;
    onPointerDown: () => void;
    onFocus: (event: FocusEvent<T>) => void;
    onBlur: () => void;
  };
  /** Rendered beside the trigger: the open tooltip, or nothing. */
  tooltip: ReactNode;
};

/**
 * The app's tooltip for a full-width row, such as a listed place or a sidebar lane, where a tooltip
 * beside the row would open far from the pointer. It mounts only while open and unmounts as it
 * closes, so a long list mounts no tooltips up front.
 *
 * A pointer hover opens it like a native browser tooltip: its top-left corner sits just below and
 * right of the cursor, fixed where the cursor was when the hover delay ended (it does not follow
 * later movement). It is anchored to an invisible zero-size point there, so the pointer leaving the
 * trigger, pressing it, or the trigger losing focus closes it, and it never blocks a click on the
 * item under it. Near the bottom it opens above the cursor; near the right edge it aligns its end to
 * the cursor. A touch shows nothing, as a tap on a control shows no tooltip.
 *
 * A keyboard focus opens it beside the trigger (to its end) rather than above it, so it never covers
 * the item above. When there is no room beside it, up to the `boundary`, it opens below.
 */
export function useCursorTooltip<T extends HTMLElement>({ content, gate, boundary }: CursorTooltipOptions<T>): CursorTooltip<T> {
  const ref = useRef<T>(null);
  const pending = useRef<number | undefined>(undefined);
  const spot = useRef<HTMLSpanElement>(null);
  const cursor = useRef({ x: 0, y: 0 });
  const [tip, setTip] = useState<"end" | "below" | Spot | null>(null);
  const forget = () => window.clearTimeout(pending.current);
  const close = () => {
    forget();
    setTip(null);
  };
  const track = (event: ReactPointerEvent<T>) => {
    cursor.current = { x: event.clientX, y: event.clientY };
  };
  // A pointer hover (`atCursor`) opens at the cursor's position when the delay ends.
  const want = (delay: number, atCursor = false) => {
    const trigger = ref.current;
    if (trigger === null || (gate !== undefined && !gate(trigger))) return;
    const edge = (boundary === undefined ? null : trigger.closest(boundary))?.getBoundingClientRect().right ?? window.innerWidth;
    const room = edge - trigger.getBoundingClientRect().right;
    forget();
    pending.current = window.setTimeout(() => {
      setTip(atCursor ? spotAt(cursor.current.x, cursor.current.y) : room >= SIDE_ROOM ? "end" : "below");
    }, delay);
  };
  useEffect(() => forget, []);
  const onOpenChange = (open: boolean) => !open && setTip(null);
  return {
    ref,
    triggerProps: {
      onPointerEnter: (event) => {
        if (event.pointerType === "touch") return;
        track(event);
        want(HOVER_DELAY_MS, true);
      },
      onPointerMove: track,
      onPointerLeave: close,
      onPointerDown: close,
      onFocus: (event) => {
        if (event.currentTarget.matches(":focus-visible")) want(0);
      },
      onBlur: close,
    },
    tooltip:
      tip === null ? null : typeof tip === "string" ? (
        <Tooltip anchorRef={ref} content={content} placement={tip} isOpen onOpenChange={onOpenChange} />
      ) : (
        <>
          {createPortal(
            <span ref={spot} aria-hidden style={{ position: "fixed", left: tip.x, top: tip.top, width: 0, height: 0, pointerEvents: "none" }} />,
            document.body,
          )}
          <Tooltip
            anchorRef={spot}
            content={content}
            placement={tip.above ? "above" : "below"}
            alignment={tip.end ? "end" : "start"}
            isOpen
            onOpenChange={onOpenChange}
          />
        </>
      ),
  };
}
