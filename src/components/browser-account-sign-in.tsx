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
 * the account has no machine online, toodo.dev hands back `toodo://open#error=machine` instead, which this shows on
 * mobile; the desktop shell shows it above its install-or-connect choice (`DesktopStart`).
 */
export function BrowserAccountSignIn({ hostId }: { hostId: string | null }) {
  const t = useMessages().settings.serverAccess;
  const [opened, setOpened] = useState(false);
  const [error, setError] = useState<string | null>(() =>
    accountSignInError === "machine" && platform.server === null ? t.accountNoMachine : null,
  );

  function open() {
    setError(null);
    openAccountSignIn(hostId).then(
      () => setOpened(true),
      (failure: unknown) => {
        setOpened(false);
        setError(t.accountFailed(failure instanceof Error ? failure.message : String(failure)));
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
    </div>
  );
}
