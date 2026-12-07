import { useEffect, useRef, useState } from "react";
import { AlertDialog } from "@astryxdesign/core/AlertDialog";
import { useMessages } from "@/lib/i18n";
import { platform } from "@/platform";

/**
 * The Android back button or gesture in the mobile app. The shell stops going back by itself once the app listens,
 * so back goes back a history entry here while there is one: an open window's marker (see `close-on-back.ts`) or a
 * page. On the first page, where back would leave the app, it asks first and closes the app once confirmed.
 *
 * Back while the question is open closes it directly rather than through a close-on-back marker: a marker pushed from
 * the back key has no user activation behind it, so the web view would skip it and report nothing to go back to.
 */
export function ExitOnBack() {
  const m = useMessages();
  const [asking, setAsking] = useState(false);
  const askingRef = useRef(asking);
  askingRef.current = asking;
  useEffect(
    () =>
      platform.onBackButton((canGoBack) => {
        if (askingRef.current) setAsking(false);
        else if (canGoBack) history.back();
        else setAsking(true);
      }),
    [],
  );
  if (!asking) return null;
  return (
    <AlertDialog
      className="exit-confirm"
      isOpen
      onOpenChange={setAsking}
      title={m.app.exit.title}
      description={m.app.exit.body}
      actionLabel={m.app.exit.confirm}
      cancelLabel={m.app.exit.cancel}
      onAction={() =>
        platform.exitApp().catch((error: unknown) => console.error("Toodo: could not close the app", error))
      }
    />
  );
}
