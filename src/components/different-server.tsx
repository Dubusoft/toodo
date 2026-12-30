import { useState } from "react";
import { AlertDialog } from "@astryxdesign/core/AlertDialog";
import { Heading } from "@astryxdesign/core/Heading";
import { Button } from "@/components/button";
import { useMessages } from "@/lib/i18n";
import { forgetRelayHost, relayHost } from "@/web/server";

/**
 * The way back to the first sign-in screen for an app that reaches a server through the relay: after a confirmation it
 * forgets that server and reloads. The server keeps its data. Nothing shows for an app that opens its server directly.
 */
export function DifferentServer() {
  const m = useMessages();
  const t = m.settings.differentServer;
  const [confirming, setConfirming] = useState(false);
  if (relayHost === null) return null;
  return (
    <div className="flex flex-col gap-2">
      <Heading level={4} accessibilityLevel={3} weight="semibold">{t.label}</Heading>
      <p className="text-muted-foreground">{t.intro}</p>
      <Button variant="secondary" className="self-start max-md:min-h-11" label={t.label} onClick={() => setConfirming(true)} />
      {/* Mounted only while shown: a closed dialog stays in the page as a modal, which pauses the single-key shortcuts. */}
      {confirming && (
        <AlertDialog
          isOpen
          onOpenChange={(isOpen) => setConfirming(isOpen)}
          title={t.title}
          description={t.intro}
          actionLabel={t.action}
          cancelLabel={m.common.cancel}
          onAction={() => {
            forgetRelayHost();
            location.reload();
          }}
        />
      )}
    </div>
  );
}
