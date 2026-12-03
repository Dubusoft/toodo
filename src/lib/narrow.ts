import { useEffect, useState } from "react";

// Below the md breakpoint (48rem).
const narrowQuery = "(max-width: 47.99rem)";

/** Below the lg breakpoint (64rem). */
export const belowLg = "(max-width: 63.99rem)";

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
