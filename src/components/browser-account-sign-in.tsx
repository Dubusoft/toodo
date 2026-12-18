import { useState } from "react";
import { Button } from "@/components/button";
import { useMessages } from "@/lib/i18n";
import { platform } from "@/platform";
import { openAccountSignIn } from "@/web/devices";
import { accountSignInError } from "@/web/server";

/**
 * The toodo.dev sign-in of the native shells (desktop and mobile), whose webview never loads toodo.dev: opens it in the
 * system browser for host `hostId` (without one, the account's primary machine). toodo.dev hands the grant back through
 * the `toodo://open#host=<hostId>&grant=<grant>` deep link, which reloads the app with it (`followOpenedLinks`). When
 * the account has no machine online, toodo.dev hands back `toodo://open#error=machine` instead (with `&server=offline`
 * when its server is linked but not online), which this shows on mobile; the desktop shell shows it on its first screen
 * (`DesktopStart`).
 */
export function BrowserAccountSignIn({ hostId }: { hostId: string | null }) {
  const t = useMessages().settings.serverAccess;
  const [opened, setOpened] = useState(false);
  const [error, setError] = useState<string | null>(() =>
    accountSignInError === null || platform.server !== null
      ? null
      : accountSignInError === "serverOffline" ? t.accountServerOffline : t.accountNoMachine,
  );
  // Why the system browser could not be opened, as the OS reported it: shown only on request.
  const [openFailure, setOpenFailure] = useState<string | null>(null);

  function open() {
    setError(null);
    setOpenFailure(null);
    openAccountSignIn(hostId).then(
      () => setOpened(true),
      (failure: unknown) => {
        setOpened(false);
        setOpenFailure(failure instanceof Error ? failure.message : String(failure));
      },
    );
  }

  return (
    <div className="flex flex-col gap-2">
      <Button type="button" variant="primary" className="self-start" label={t.account} onClick={open} />
      {opened && (
        <p role="status" className="text-sm">
          {t.accountInBrowser}
        </p>
      )}
      {error && (
        <p role="alert" className="text-sm text-destructive">
          {error}
        </p>
      )}
      {openFailure !== null && (
        <>
          <p role="alert" className="text-sm text-destructive">
            {t.accountOpenFailed}
          </p>
          <details className="text-xs text-muted-foreground">
            <summary className="cursor-pointer py-3.5 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring">{t.accountOpenFailedDetails}</summary>
            <p className="mt-1 text-xs text-muted-foreground [overflow-wrap:anywhere]">{openFailure}</p>
          </details>
        </>
      )}
    </div>
  );
}
