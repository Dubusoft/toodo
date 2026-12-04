import { useEffect, useId, useRef, useState } from "react";
import { Plug, X } from "lucide-react";
import { Button, IconButton } from "@/components/button";
import { useMessages } from "@/lib/i18n";
import { cn } from "@/lib/utils";
import doriAvatar from "@/web/dori-avatar.png";

/**
 * The floating button of a server whose Dori is not set up yet (Dori is part of every install, so
 * its setup did not finish): in place of a chat nobody answers, it opens how to finish it.
 */
export function DoriConnectGuide({ onOpenSettings }: { onOpenSettings: () => void }) {
  const t = useMessages().chat.doriGuide;
  const titleId = useId();
  const [open, setOpen] = useState(false);
  const button = useRef<HTMLButtonElement>(null);
  const card = useRef<HTMLDivElement>(null);

  const close = () => {
    setOpen(false);
    button.current?.focus();
  };
  useEffect(() => {
    if (!open) return;
    card.current?.focus();
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape" && !event.defaultPrevented) close();
    };
    document.addEventListener("keydown", onKeyDown);
    return () => document.removeEventListener("keydown", onKeyDown);
  }, [open]);

  return (
    <div className="fixed bottom-4 right-4 z-40 flex flex-col items-end gap-3 print:hidden">
      {open && (
        <div
          ref={card}
          role="dialog"
          aria-labelledby={titleId}
          tabIndex={-1}
          className="break-words-keep flex w-[calc(100vw-2rem)] sm:w-[22rem] flex-col gap-3 rounded-2xl border bg-background p-4 text-sm text-foreground shadow-xl outline-none"
        >
          <div className="flex items-start gap-2">
            <h2 id={titleId} className="font-semibold">
              {t.title}
            </h2>
            <IconButton variant="ghost" size="sm" className="-mt-1 -mr-1 ml-auto max-md:-my-3 max-md:-mr-3 max-md:min-h-11 max-md:min-w-11" label={t.close} icon={<X />} onClick={close} />
          </div>
          <p className="text-muted-foreground">{t.body}</p>
          <Button
            size="sm"
            variant="primary"
            className="self-end max-md:min-h-11"
            label={t.openSettings}
            onClick={() => {
              setOpen(false);
              onOpenSettings();
            }}
          />
        </div>
      )}
      <button
        ref={button}
        type="button"
        aria-label={t.open}
        aria-expanded={open}
        aria-haspopup="dialog"
        className={cn(
          "relative block size-12 cursor-pointer rounded-full shadow-lg ring-2 ring-background transition-transform hover:scale-105 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-primary",
          open && "max-md:hidden",
        )}
        onClick={() => (open ? close() : setOpen(true))}
      >
        <img src={doriAvatar} alt="" className="relative size-full rounded-full object-cover grayscale" />
        <span
          aria-hidden
          className="absolute -bottom-1 -right-1 grid size-5 place-items-center rounded-full border-2 border-background bg-muted-foreground text-background"
        >
          <Plug className="size-2.5" strokeWidth={3} />
        </span>
      </button>
    </div>
  );
}
