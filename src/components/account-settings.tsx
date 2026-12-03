import { useState } from "react";
import { useMutation } from "@tanstack/react-query";
import { AlertDialog } from "@astryxdesign/core/AlertDialog";
import { Button } from "@/components/button";
import { useMessages } from "@/lib/i18n";
import { ACCOUNT_DELETE_URL } from "@/lib/remote-access";
import { openUrl } from "@/web/opener";
import { useRemoteAccess } from "@/web/remote-access";

/**
 * Settings > Account, in the app built for the relay: the toodo.dev account this app signs in
 * with, and at its foot the way to delete that account, which the app stores require in the app.
 */
export function AccountSettings() {
  const m = useMessages();
  const t = m.settings.accountPanel;
  const remote = useRemoteAccess(true);
  const handle = remote.data && "handle" in remote.data ? remote.data.handle : null;
  const [confirmingDelete, setConfirmingDelete] = useState(false);
  // Deleting the account happens on toodo.dev, in a browser: this only opens that page.
  const deleteAccount = useMutation({
    mutationFn: () => openUrl(ACCOUNT_DELETE_URL),
    onSuccess: () => setConfirmingDelete(false),
  });
  return (
    <section aria-label={m.settings.sections.account} className="break-words-keep flex flex-col gap-5 text-sm">
      <div className="flex flex-col gap-1">
        <p className="text-muted-foreground">{t.intro}</p>
        {handle !== null && <p className="font-medium">{t.signedInAs(handle)}</p>}
      </div>
      <div className="flex flex-col items-start gap-2 border-t pt-4">
        <Button variant="destructive" label={t.deleteAccount} onClick={() => setConfirmingDelete(true)} />
      </div>
      {/* Mounted only while shown: a closed dialog stays in the page as a modal, which pauses the single-key shortcuts. */}
      {confirmingDelete && (
        <AlertDialog
          isOpen
          onOpenChange={(isOpen) => !deleteAccount.isPending && setConfirmingDelete(isOpen)}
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
