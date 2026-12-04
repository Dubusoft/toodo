import { useState } from "react";
import { useMutation } from "@tanstack/react-query";
import { AlertDialog } from "@astryxdesign/core/AlertDialog";
import { Heading } from "@astryxdesign/core/Heading";
import { Button } from "@/components/button";
import { useMessages } from "@/lib/i18n";
import { ACCOUNT_DELETE_URL, ACCOUNT_SERVER_URL } from "@/lib/remote-access";
import { openUrl } from "@/web/opener";
import { useRemoteAccess } from "@/web/remote-access";
import { leaveServer } from "@/web/server";

/**
 * Settings > Account, in the app built for the relay: the toodo.dev account this app signs in with, the account's one
 * server with the way to disconnect it to switch to another, and at its foot the way to delete that account, which the
 * app stores require in the app. Both happen on toodo.dev, in a browser, since only an account session there may make
 * them; disconnecting also takes this app back to its first screen, which says how to connect the next server.
 */
export function AccountSettings() {
  const m = useMessages();
  const t = m.settings.accountPanel;
  const remote = useRemoteAccess(true);
  const handle = remote.data && "handle" in remote.data ? remote.data.handle : null;
  const [confirming, setConfirming] = useState<"disconnect" | "delete" | null>(null);
  const disconnectServer = useMutation({
    mutationFn: () => openUrl(ACCOUNT_SERVER_URL),
    onSuccess: () => {
      leaveServer();
      location.reload();
    },
  });
  const deleteAccount = useMutation({
    mutationFn: () => openUrl(ACCOUNT_DELETE_URL),
    onSuccess: () => setConfirming(null),
  });
  const pending = disconnectServer.isPending || deleteAccount.isPending;
  return (
    <section aria-label={m.settings.sections.account} className="break-words-keep flex flex-col gap-5 text-sm">
      <div className="flex flex-col gap-1">
        <p className="text-muted-foreground">{t.intro}</p>
        {handle !== null && <p className="font-medium">{t.signedInAs(handle)}</p>}
      </div>
      <section aria-label={t.serverTitle} className="flex flex-col items-start gap-2 border-t pt-4">
        <Heading level={4} accessibilityLevel={3} weight="semibold">{t.serverTitle}</Heading>
        <p className="text-muted-foreground">{t.serverIntro}</p>
        <Button variant="secondary" label={t.disconnectServer} onClick={() => setConfirming("disconnect")} />
      </section>
      <div className="flex flex-col items-start gap-2 border-t pt-4">
        <Button variant="destructive" label={t.deleteAccount} onClick={() => setConfirming("delete")} />
      </div>
      {/* Mounted only while shown: a closed dialog stays in the page as a modal, which pauses the single-key shortcuts. */}
      {confirming === "disconnect" && (
        <AlertDialog
          isOpen
          onOpenChange={(isOpen) => !pending && setConfirming(isOpen ? "disconnect" : null)}
          title={t.disconnectServerTitle}
          description={disconnectServer.error?.message ?? t.disconnectServerDescription}
          actionLabel={t.disconnectServerAction}
          cancelLabel={m.common.cancel}
          isActionLoading={disconnectServer.isPending}
          onAction={() => disconnectServer.mutate()}
        />
      )}
      {confirming === "delete" && (
        <AlertDialog
          isOpen
          onOpenChange={(isOpen) => !pending && setConfirming(isOpen ? "delete" : null)}
          title={t.deleteAccountTitle}
          description={deleteAccount.error?.message ?? t.deleteAccountDescription}
          actionLabel={t.deleteAccountAction}
          cancelLabel={m.common.cancel}
          isActionLoading={deleteAccount.isPending}
          onAction={() => deleteAccount.mutate()}
        />
      )}
    </section>
  );
}
