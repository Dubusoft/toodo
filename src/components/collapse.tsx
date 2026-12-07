/**
 * The open and close motion shared by the folding sections: the navigation's machines and the
 * chat list's sections. A section's content slides between its heights and its chevron turns with
 * it, over the same short ease-out; with reduced motion asked for, both switch at once.
 */
import { useLayoutEffect, useRef, useState, type CSSProperties, type ReactNode } from "react";
import { ChevronDown } from "lucide-react";
import { cn } from "@/lib/utils";

/** How long a section takes to open or fold, in milliseconds. */
export const COLLAPSE_MS = 180;
/** A decelerating ease-out: quick to start, settling without overshoot. */
export const COLLAPSE_EASING = "cubic-bezier(0.2, 0, 0, 1)";

const chevronMotion: CSSProperties = { transitionDuration: `${COLLAPSE_MS}ms`, transitionTimingFunction: COLLAPSE_EASING };

/** Whether a fold may move: the browser animates elements and reduced motion is not asked for. */
export function collapseAnimates(): boolean {
  return typeof Element.prototype.animate === "function" && !window.matchMedia?.("(prefers-reduced-motion: reduce)").matches;
}

/** A section's chevron, pointing down while it is open and right while it is folded, turning as it opens or folds. */
export function CollapseChevron({ open, className }: { open: boolean; className?: string }) {
  return (
    <ChevronDown
      aria-hidden
      style={chevronMotion}
      className={cn("shrink-0 transition-transform motion-reduce:transition-none", !open && "-rotate-90", className)}
    />
  );
}

/**
 * Content that opens and folds: `children` while `open`, and `closed` (nothing by default) while
 * folded. Its height slides from one to the other when `open` changes, and only then, so content
 * that changes while it stays open or folded just takes its new height. Folding keeps `children`
 * shown, inert, until the slide ends, so they leave the page and the accessibility tree only then.
 * `className` lays out each of the two contents.
 */
export function Collapse({ open, closed, className, children }: { open: boolean; closed?: ReactNode; className?: string; children: ReactNode }) {
  const box = useRef<HTMLDivElement>(null);
  const folded = useRef<HTMLDivElement>(null);
  // The box's height at the last render, where a slide starts from.
  const height = useRef(0);
  const mounted = useRef(false);
  const [shownOpen, setShownOpen] = useState(open);
  const [moving, setMoving] = useState(false);
  if (shownOpen !== open) {
    setShownOpen(open);
    setMoving(collapseAnimates());
  }
  const closing = moving && !open;
  const empty = closed === undefined || closed === null || closed === false;

  useLayoutEffect(() => {
    const element = box.current;
    if (!mounted.current || !moving || element === null) return;
    const to = open ? element.offsetHeight : (folded.current?.offsetHeight ?? 0);
    const animation = element.animate([{ height: `${height.current}px` }, { height: `${to}px` }], {
      duration: COLLAPSE_MS,
      easing: COLLAPSE_EASING,
      fill: "forwards",
    });
    animation.onfinish = () => setMoving(false);
    return () => {
      // Turned back halfway, the next slide starts where this one is.
      height.current = element.offsetHeight;
      animation.cancel();
    };
  }, [open, moving]);

  useLayoutEffect(() => {
    mounted.current = true;
    if (box.current !== null) height.current = box.current.offsetHeight;
  });

  return (
    <div ref={box} hidden={!open && !moving && empty} className={cn(moving && "relative overflow-hidden")}>
      {(open || moving) && (
        <div inert={closing} className={className}>
          {children}
        </div>
      )}
      {!open && !empty && (
        // While the fold slides, the folded content waits out of sight to give the height it ends at.
        <div
          ref={folded}
          inert={closing}
          aria-hidden={closing || undefined}
          className={cn(className, closing && "invisible absolute inset-x-0 top-0")}
        >
          {closed}
        </div>
      )}
    </div>
  );
}
