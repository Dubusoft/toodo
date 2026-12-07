import type { ReactNode } from "react";
import { Spinner } from "@astryxdesign/core/Spinner";

/** A status line of work still under way, with a spinner beside it. */
export function Progress({ children }: { children: ReactNode }) {
  return (
    <div className="flex items-start gap-2">
      <Spinner aria-hidden className="mt-0.5 shrink-0" />
      <p role="status" className="text-sm">{children}</p>
    </div>
  );
}
