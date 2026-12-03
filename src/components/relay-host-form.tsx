import { useEffect, useRef, useState, type FormEvent } from "react";
import { Heading } from "@astryxdesign/core/Heading";
import { TextInput } from "@astryxdesign/core/TextInput";
import { BrowserAccountSignIn } from "@/components/browser-account-sign-in";
import { Button } from "@/components/button";
import { useMessages } from "@/lib/i18n";
import { ACCOUNT_DELETE_URL, type RemoteOp } from "@/lib/remote-access";
import { HOST_ID_PATTERN } from "@/lib/relay/wire";
import { platform, type DesktopServer } from "@/platform";
import { accountSignInInBrowser, openAccountSignIn } from "@/web/devices";
import { openUrl } from "@/web/opener";
import { chooseRelayHost, enterDemo, hostIn } from "@/web/server";

/** The host id in what was pasted: a link that names one with `#host=`, or the id itself. */
export function pastedHost(value: string): string | null {
  const text = value.trim();
  const hash = text.indexOf("#");
  if (hash !== -1) return hostIn(text.slice(hash));
  return HOST_ID_PATTERN.test(text) ? text : null;
}

function LocalServerSignIn({ server }: { server: DesktopServer }) {
  const t = useMessages().settings.serverAccess;
  const [ready, setReady] = useState(false);
  const [pending, setPending] = useState(false);
  const [message, setMessage] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [installError, setInstallError] = useState<string | null>(null);
  const [retrying, setRetrying] = useState(false);
  const cancel = useRef<(() => void) | null>(null);

  useEffect(() => {
    let stopped = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    async function check() {
      try {
        const status = await server.status();
        if (stopped) return;
        if (status.installed && status.running) {
          setInstallError(null);
          setReady(true);
          return;
        }
        setInstallError(status.error);
      } catch (failure) {
        if (stopped) return;
        // Startup may still be installing the server; leave the other sign-in paths available.
        console.warn("Could not check the local server status", failure);
      }
      timer = setTimeout(() => void check(), 3_000);
    }
    void check();
    return () => {
      stopped = true;
      clearTimeout(timer);
      cancel.current?.();
      cancel.current = null;
    };
  }, [server]);

  async function retryInstall() {
    setRetrying(true);
    try {
      await server.install();
      setInstallError(null);
    } catch (failure) {
      setInstallError(failure instanceof Error ? failure.message : String(failure));
    } finally {
      setRetrying(false);
    }
  }

  function connect() {
    if (cancel.current !== null) return;
    let stopped = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let verificationUrl: string | undefined;
    let startingAt: number | undefined;
    cancel.current = () => {
      stopped = true;
      clearTimeout(timer);
    };
    setPending(true);
    setMessage(t.localServerStarting);
    setError(null);

    function finish(failure: string | null) {
      cancel.current = null;
      setPending(false);
      setMessage(failure === null ? t.accountInBrowser : null);
      setError(failure);
    }

    async function check(op?: RemoteOp) {
      try {
        const view = await (op === undefined ? server.remote() : server.remote(op));
        if (stopped) return;
        switch (view.state) {
          case "connecting":
            setMessage(t.localServerApproval(view.userCode));
            if (verificationUrl !== view.verificationUrl) {
              verificationUrl = view.verificationUrl;
              await openUrl(verificationUrl);
              if (stopped) return;
            }
            break;
          case "starting":
            setMessage(t.localServerStarting);
            startingAt ??= Date.now();
            if (Date.now() - startingAt >= 60_000) {
              finish(t.localServerRelayUnavailable);
              return;
            }
            break;
          case "online":
            if (view.relayHost === undefined) {
              finish(t.localServerRelayUnavailable);
              return;
            }
            chooseRelayHost(view.relayHost);
            await openAccountSignIn(view.relayHost);
            if (!stopped) finish(null);
            return;
          case "failed":
            finish(t.localServerFailed(view.error));
            return;
          case "off":
          case "stopped":
            finish(t.localServerStopped);
            return;
        }
        timer = setTimeout(() => void check(), 2_000);
      } catch (failure) {
        if (!stopped) finish(t.localServerFailed(failure instanceof Error ? failure.message : String(failure)));
      }
    }

    void check("connect");
  }

  if (!ready) {
    if (installError === null) return null;
    return (
      <section aria-label={t.localServerTitle} className="flex flex-col gap-2 border-b pb-3">
        <Heading level={2} weight="semibold">{t.localServerTitle}</Heading>
        <p role="alert" className="break-words text-sm text-destructive">{t.localServerInstallFailed(installError)}</p>
        <Button type="button" variant="secondary" className="self-start" label={t.localServerRetry} onClick={() => void retryInstall()} isDisabled={retrying} />
      </section>
    );
  }
  return (
    <section aria-label={t.localServerTitle} className="flex flex-col gap-2 border-b pb-3">
      <Heading level={2} weight="semibold">{t.localServerTitle}</Heading>
      <Button type="button" variant="secondary" className="self-start" label={t.localServerConnect} onClick={connect} isDisabled={pending} />
      {message !== null && <p role="status" className="text-sm">{message}</p>}
      {error !== null && <p role="alert" className="text-sm text-destructive">{error}</p>}
    </section>
  );
}

/**
 * The app built for the relay before any link named its host: asks for the link Settings shows on the host, or offers
 * the demo to someone who has no host. The native shells (desktop and mobile) lead with the toodo.dev sign-in, which
 * opens the account's primary machine, and keep the link as the other way in.
 */
export function RelayHostForm() {
  const m = useMessages();
  const t = m.settings.serverAccess;
  const server = platform.server;
  const signInInBrowser = accountSignInInBrowser();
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
        {server !== null && <LocalServerSignIn server={server} />}
        {signInInBrowser && (
          <>
            <div className="flex flex-col gap-2">
              <p className="text-sm text-muted-foreground">{t.accountHint}</p>
              <BrowserAccountSignIn hostId={null} />
            </div>
            <p className="flex items-center gap-3 text-xs text-muted-foreground">
              <span aria-hidden className="h-px flex-1 bg-border" />
              {t.relayHostOr}
              <span aria-hidden className="h-px flex-1 bg-border" />
            </p>
          </>
        )}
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
        <Button
          type="submit"
          variant={signInInBrowser ? "secondary" : "primary"}
          label={t.relayHostOpen}
          isDisabled={!value.trim()}
        />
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
