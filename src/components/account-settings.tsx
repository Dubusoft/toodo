import { useState } from "react";
import { useMutation } from "@tanstack/react-query";
import { AlertDialog } from "@astryxdesign/core/AlertDialog";
import { Heading } from "@astryxdesign/core/Heading";
import { Button } from "@/components/button";
import { useMessages } from "@/lib/i18n";
import { ACCOUNT_DELETE_URL, ACCOUNT_SERVER_URL, ACCOUNT_URL } from "@/lib/remote-access";
import { signOutThisDevice } from "@/web/devices";
import { openUrl } from "@/web/opener";
import { useRemoteAccess } from "@/web/remote-access";
import { leaveServer } from "@/web/server";
import { forgetToken } from "@/web/session";

/**
 * The toodo.dev account block of Settings > Account & devices, shown first by `DevicesPanel` in the app built for the
 * relay, under its own heading: one line naming the toodo.dev account this app signs in with and
 * one entry that opens its page on toodo.dev, then a button that signs this device out (the account menu's sign-out,
 * after a confirmation). Behind a collapsed Advanced disclosure sit the account's one server with
 * the way to disconnect it to switch to another (its confirmation says how the server and the Dori runners relate), and
 * the way to delete the account, which the app stores require in the app. Both
 * happen on toodo.dev, in a browser, since only an account session there may make them. Opening toodo.dev for the
 * disconnect leaves this app as it is; once the owner says it is done, a button takes the app back to its first
 * screen, which says how to connect the next server.
 */
export function AccountSettings() {
  const m = useMessages();
  const t = m.settings.accountPanel;
  const remote = useRemoteAccess(true);
  const handle = remote.data && "handle" in remote.data ? remote.data.handle : null;
  const [confirming, setConfirming] = useState<"disconnect" | "delete" | "signOut" | null>(null);
  const manageAccount = useMutation({ mutationFn: () => openUrl(ACCOUNT_URL) });
  const disconnectServer = useMutation({
    mutationFn: () => openUrl(ACCOUNT_SERVER_URL),
    onSuccess: () => setConfirming(null),
  });
  const deleteAccount = useMutation({
    mutationFn: () => openUrl(ACCOUNT_DELETE_URL),
    onSuccess: () => setConfirming(null),
  });
  const signOut = useMutation({ mutationFn: signOutThisDevice, onSuccess: forgetToken });
  const pending = disconnectServer.isPending || deleteAccount.isPending || signOut.isPending;
  return (
    <div className="flex flex-col gap-3">
      <Heading level={4} accessibilityLevel={3} weight="semibold">{t.title}</Heading>
      <p className="text-muted-foreground">{handle === null ? t.intro : t.signedInAs(handle)}</p>
      <div className="flex flex-col items-start gap-2">
        <Button variant="primary" className="max-md:min-h-11" label={t.manageAccount} onClick={() => manageAccount.mutate()} />
        {manageAccount.error && <p className="text-destructive">{manageAccount.error.message}</p>}
      </div>
      <div className="flex flex-col items-start gap-2">
        <Button variant="secondary" className="max-md:min-h-11" label={t.signOut} onClick={() => setConfirming("signOut")} />
      </div>
      <details>
        <summary className="cursor-pointer rounded-sm text-muted-foreground outline-none focus-visible:ring-2 focus-visible:ring-ring pointer-coarse:-my-1 pointer-coarse:py-3">{t.advanced}</summary>
        <div className="flex flex-col gap-5 pt-3">
          <section aria-label={t.serverTitle} className="flex flex-col items-start gap-2">
            <Heading level={4} accessibilityLevel={3} weight="semibold">{t.serverTitle}</Heading>
            <Button variant="secondary" className="max-md:min-h-11" label={t.disconnectServer} onClick={() => setConfirming("disconnect")} />
            {disconnectServer.isSuccess && (
              <div role="status" className="flex flex-col items-start gap-2">
                <p>{t.disconnectServerPending}</p>
                <Button
                  variant="secondary"
                  className="max-md:min-h-11"
                  label={t.disconnectServerFinished}
                  onClick={() => {
                    leaveServer();
                    location.reload();
                  }}
                />
              </div>
            )}
          </section>
          <div className="flex flex-col items-start gap-2 border-t pt-4">
            <Button variant="destructive" className="max-md:min-h-11" label={t.deleteAccount} onClick={() => setConfirming("delete")} />
          </div>
        </div>
      </details>
      {/* Mounted only while shown: a closed dialog stays in the page as a modal, which pauses the single-key shortcuts. */}
      {confirming === "signOut" && (
        <AlertDialog
          isOpen
          onOpenChange={(isOpen) => !pending && setConfirming(isOpen ? "signOut" : null)}
          title={m.app.account.signOutTitle}
          description={signOut.error?.message ?? m.settings.devicesPanel.revokeCurrent}
          actionLabel={t.signOut}
          cancelLabel={m.common.cancel}
          isActionLoading={signOut.isPending}
          onAction={() => signOut.mutate()}
        />
      )}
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
    </div>
  );
}
