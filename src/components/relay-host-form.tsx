import { useState, type FormEvent } from "react";
import { TextInput } from "@astryxdesign/core/TextInput";
import { BrowserAccountSignIn } from "@/components/browser-account-sign-in";
import { Button } from "@/components/button";
import { useMessages } from "@/lib/i18n";
import { ACCOUNT_DELETE_URL } from "@/lib/remote-access";
import { HOST_ID_PATTERN } from "@/lib/relay/wire";
import { accountSignInInBrowser } from "@/web/devices";
import { openUrl } from "@/web/opener";
import { chooseRelayHost, enterDemo, hostIn } from "@/web/server";

/** The host id in what was pasted: a link that names one with `#host=`, or the id itself. */
export function pastedHost(value: string): string | null {
  const text = value.trim();
  const hash = text.indexOf("#");
  if (hash !== -1) return hostIn(text.slice(hash));
  return HOST_ID_PATTERN.test(text) ? text : null;
}

/**
 * The app built for the relay before any link named its host: asks for the link Settings shows on the host, or offers
 * the demo to someone who has no host. The native shells (desktop and mobile) also offer the toodo.dev sign-in, which
 * opens the account's primary machine.
 */
export function RelayHostForm() {
  const m = useMessages();
  const t = m.settings.serverAccess;
  const [value, setValue] = useState("");
  const [invalid, setInvalid] = useState(false);

  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const host = pastedHost(value);
    if (host === null) {
      setInvalid(true);
      return;
    }
    chooseRelayHost(host);
    location.reload();
  }

  return (
    <main className="flex min-h-svh flex-col items-center justify-center gap-4 p-6">
      <form onSubmit={submit} aria-label={t.region} className="break-words-keep flex w-full max-w-sm flex-col gap-3 rounded-lg border p-5">
        <h1 className="text-lg font-semibold">{t.title}</h1>
        {accountSignInInBrowser() && <BrowserAccountSignIn hostId={null} />}
        <p className="text-sm text-muted-foreground">{t.relayHostIntro}</p>
        <TextInput
          label={t.relayHost}
          value={value}
          onChange={(next) => {
            setValue(next.slice(0, 256));
            setInvalid(false);
          }}
          status={invalid ? { type: "error" } : undefined}
        />
        {invalid && (
          <p role="alert" className="text-xs text-destructive">
            {t.relayHostInvalid}
          </p>
        )}
        <Button type="submit" variant="primary" label={t.relayHostOpen} isDisabled={!value.trim()} />
      </form>
      <section aria-label={m.demo.region} className="break-words-keep flex w-full max-w-sm flex-col gap-2 px-5">
        <p className="text-sm text-muted-foreground">{m.demo.tryDemoIntro}</p>
        <Button
          variant="secondary"
          label={m.demo.tryDemo}
          onClick={() => {
            enterDemo();
            location.reload();
          }}
        />
      </section>
      <Button
        variant="ghost"
        size="sm"
        label={t.manageAccount}
        onClick={() => {
          openUrl(ACCOUNT_DELETE_URL).catch((error: unknown) => console.error("Failed to open the account page", error));
        }}
      />
    </main>
  );
}
