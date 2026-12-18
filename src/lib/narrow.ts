import { useEffect, useState } from "react";

// Below the md breakpoint (48rem).
const narrowQuery = "(max-width: 47.99rem)";

/** Below the lg breakpoint (64rem). */
export const belowLg = "(max-width: 63.99rem)";

/**
 * Below the xl breakpoint (80rem): the Agents page's open lane shows its live terminal or its task's details one at a
 * time, as a narrower window leaves the terminal too little room beside the details.
 */
export const belowXl = "(max-width: 79.99rem)";

/** Whether the window matches `media`, by default narrower than the md breakpoint, following resizes. */
export function useNarrow(media = narrowQuery): boolean {
  const [narrow, setNarrow] = useState(
    () => typeof window.matchMedia === "function" && window.matchMedia(media).matches,
  );
  useEffect(() => {
    if (typeof window.matchMedia !== "function") return;
    const query = window.matchMedia(media);
    const update = () => setNarrow(query.matches);
    update();
    query.addEventListener("change", update);
    return () => query.removeEventListener("change", update);
  }, [media]);
  return narrow;
}
