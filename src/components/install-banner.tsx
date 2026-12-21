import { useState, useSyncExternalStore } from "react";
import { Download, Share } from "lucide-react";
import { Button } from "@/components/button";
import { fill, useMessages } from "@/lib/i18n";
import { useTasks } from "@/lib/queries";
import { tonePanel } from "@/lib/status-styles";
import { cn } from "@/lib/utils";
import { dismissInstall, install, installOffer, subscribeInstallOffer } from "@/web/install";

export function InstallBanner() {
  const { app: { install: copy } } = useMessages();
  const offer = useSyncExternalStore(subscribeInstallOffer, installOffer);
  const { data: tasks } = useTasks();
  const [installing, setInstalling] = useState(false);
  // Wait for the first task so the offer does not crowd an empty first screen.
  if (offer === "none" || !tasks?.length) {
    return null;
  }

  const run = () => {
    setInstalling(true);
    void install().finally(() => setInstalling(false));
  };

  return (
    <div
      role="region"
      aria-label={copy.region}
      className={cn("mb-4 flex flex-wrap items-center gap-x-3 gap-y-2 rounded-lg px-3 py-2", tonePanel.info)}
    >
      <div className="flex min-w-0 flex-1 basis-56 flex-col gap-0.5">
        <p className="break-words-keep text-sm font-medium">{copy.title}</p>
        <p className="break-words-keep text-xs">
          {offer === "prompt" ? copy.prompt : fill(copy.homeScreen, {
            share: <Share aria-label={copy.share} className="inline size-3.5 align-text-bottom" />,
            add: <span className="font-medium">{copy.addToHomeScreen}</span>,
          })}
        </p>
      </div>
      <div className="flex gap-1 max-md:gap-2">
        {offer === "prompt" && (
          <Button
            size="sm"
            variant="primary"
            className="max-md:min-h-11"
            label={copy.action}
            icon={<Download />}
            isDisabled={installing}
            onClick={run}
          />
        )}
        <Button
          size="sm"
          variant="secondary"
          className="max-md:min-h-11"
          label={offer === "prompt" ? copy.notNow : copy.dismiss}
          onClick={(event) => {
            // The offer goes with the focused button, so the focus moves on to the page the offer sat in.
            event.currentTarget.closest("main")?.focus();
            dismissInstall();
          }}
        />
      </div>
    </div>
  );
}
