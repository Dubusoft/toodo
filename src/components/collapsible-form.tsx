import { useEffect, useRef, type FormEvent, type KeyboardEvent, type ReactNode, type SyntheticEvent } from "react";
import { X } from "lucide-react";

import { IconButton } from "@/components/button";
import { useMessages } from "@/lib/i18n";
import { useNarrow } from "@/lib/narrow";
import { cn } from "@/lib/utils";

/**
 * A create form that rests as one line and opens to the full form when anything in it takes
 * focus or input; on a phone it opens as a sheet over the page. Escape, the close button, or a
 * press elsewhere closes it again. Closing only hides fields: what was typed is kept. A submit
 * button does not open it, so clicking one while it rests submits the one-line form. In the
 * sheet the header row stays at the top while the fields scroll.
 */
export function CollapsibleForm({
  label,
  expanded,
  onExpandedChange,
  onSubmit,
  children,
}: {
  label: string;
  expanded: boolean;
  onExpandedChange: (expanded: boolean) => void;
  onSubmit: (event: FormEvent<HTMLFormElement>) => void;
  children: ReactNode;
}) {
  const m = useMessages();
  const form = useRef<HTMLFormElement>(null);
  // Focus handed back to the one-line form on closing must not open it again.
  const refocusing = useRef(false);
  const narrow = useNarrow();
  const sheet = expanded && narrow;

  useEffect(() => {
    if (!expanded) return;
    // Decided on the press: a click would land after focus opened the sheet and moved the page.
    const closeOutside = (event: Event) => {
      const { target } = event;
      if (!(target instanceof Node) || form.current?.contains(target)) return;
      // A press on something in the form that takes no focus, such as a picker's option, moves focus to the
      // focusable element around the form (the page's main): that is not focus leaving for elsewhere.
      if (event.type === "focusin" && target.contains(form.current)) return;
      onExpandedChange(false);
    };
    document.addEventListener("pointerdown", closeOutside);
    document.addEventListener("focusin", closeOutside);
    return () => {
      document.removeEventListener("pointerdown", closeOutside);
      document.removeEventListener("focusin", closeOutside);
    };
  }, [expanded]);

  const open = (event: SyntheticEvent) => {
    if (refocusing.current) refocusing.current = false;
    // Expanding on a submit button's mousedown moves it from under the pointer and loses the click.
    else if (event.target instanceof Element && event.target.closest("[type=submit]")) return;
    else if (!expanded) onExpandedChange(true);
  };

  function close() {
    onExpandedChange(false);
    const field = form.current?.querySelector<HTMLElement>("input");
    if (field && field !== document.activeElement) {
      refocusing.current = true;
      field.focus();
    }
  }

  function closeOnEscape(event: KeyboardEvent) {
    if (event.key !== "Escape" || !expanded || event.defaultPrevented) return;
    event.preventDefault();
    onExpandedChange(false);
  }

  return (
    <>
      {sheet && <div aria-hidden className="fixed inset-0 z-40 bg-black/40" />}
      <div
        role={sheet ? "dialog" : undefined}
        aria-modal={sheet || undefined}
        aria-label={sheet ? label : undefined}
        className={cn(
          sheet &&
            "fixed inset-x-0 bottom-0 z-50 max-h-[90dvh] overflow-y-auto rounded-t-xl bg-card pb-[env(safe-area-inset-bottom)] shadow-xl",
        )}
      >
        <form
          ref={form}
          aria-label={label}
          data-collapsible-form
          data-expanded={expanded || undefined}
          onSubmit={onSubmit}
          onFocus={open}
          onInput={open}
          onKeyDown={closeOnEscape}
          className={cn("flex flex-col gap-2 rounded-xl border bg-card p-3 shadow-xs", sheet && "border-0 shadow-none")}
        >
          {expanded && (
            <div className={cn("flex items-center gap-2", sheet && "sticky top-0 z-10 -mx-3 -mt-3 bg-card px-3 pt-3 pb-2")}>
              <h3 className="min-w-0 flex-1 text-sm font-medium">{label}</h3>
              <IconButton size="sm" variant="ghost" label={m.app.closeForm(label)} tooltip={m.app.closeEsc} icon={<X />} onClick={close} />
            </div>
          )}
          {children}
        </form>
      </div>
    </>
  );
}
