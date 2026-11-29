import { useEffect, useId, useState, useSyncExternalStore, type FormEvent, type ReactNode } from "react";
import { useI18n } from "@/lib/i18n";
import { formatFull } from "@/lib/timeline";
import { Selector } from "@astryxdesign/core/Selector";
import { Tab, TabList } from "@astryxdesign/core/TabList";
import { TextInput } from "@astryxdesign/core/TextInput";
import { Button } from "@/components/button";
import {
  DEFAULT_ACCESS,
  guessDeviceLabel,
  LIFETIMES,
  SIGN_IN_PLATFORMS,
  startSignIn,
  waitForSignIn,
  type DeviceScope,
  type PendingSignIn,
  type SignInPlatform,
} from "@/web/devices";
import { checkAccess, isSignedIn, setToken, subscribeToken } from "@/web/session";

/** How often the sign-in screen asks whether its command ran. */
const WAIT_INTERVAL_MS = 2000;

/**
 * Shows the app once the browser holds an access token the server accepts, or Cloudflare
 * Access in front of the server signs it in; otherwise the sign-in screen shows a command per
 * system that, run on the server's machine, approves this browser's one-time code. The browser
 * then gets a device token of its own without the server's token ever being pasted here.
 */
export function ServerAccess({ children }: { children: ReactNode }) {
  const signedIn = useSyncExternalStore(subscribeToken, isSignedIn);
  const [askedAccess, setAskedAccess] = useState(false);
  useEffect(() => {
    if (signedIn) return;
    let current = true;
    checkAccess()
      .catch((error: unknown) => console.warn("toodo: could not ask the server about Cloudflare Access", error))
      .finally(() => {
        if (current) setAskedAccess(true);
      });
    return () => {
      current = false;
      setAskedAccess(false);
    };
  }, [signedIn]);
  if (signedIn) return children;
  return askedAccess ? <SignIn /> : null;
}

function SignIn() {
  const { locale, m } = useI18n();
  const t = m.settings.serverAccess;
  const scopeOptions = [{ value: "full", label: t.full }, { value: "read", label: m.settings.readOnly }];
  const lifetimeOptions = LIFETIMES.map(({ label, days }) => ({ value: days === null ? "never" : String(days), label: t.lifetimes[label] }));
  const [label, setLabel] = useState(() => guessDeviceLabel(navigator.userAgent, m));
  const [scope, setScope] = useState<DeviceScope>(DEFAULT_ACCESS.scope);
  const [lifetime, setLifetime] = useState(String(DEFAULT_ACCESS.expiresInDays));
  const [pending, setPending] = useState<PendingSignIn | null>(null);
  const [platform, setPlatform] = useState<SignInPlatform>("linux");
  const [over, setOver] = useState(false);
  const [starting, setStarting] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [copied, setCopied] = useState(false);
  const id = useId();
  const panelId = `${id}-command`;

  const failureText = (failure: unknown) =>
    failure instanceof TypeError ? t.unreachable(String(failure)) : failure instanceof Error ? failure.message : String(failure);

  async function start() {
    setStarting(true);
    setError(null);
    setOver(false);
    setCopied(false);
    try {
      const shown = await startSignIn(label.trim(), { scope, expiresInDays: lifetime === "never" ? null : Number(lifetime) });
      setPending(shown);
      setPlatform(shown.platform);
    } catch (failure) {
      setError(failureText(failure));
    } finally {
      setStarting(false);
    }
  }

  // The first command is for the defaults, so the screen opens with something to run.
  useEffect(() => {
    void start();
  }, []);

  useEffect(() => {
    if (pending === null) return;
    let live = true;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const ask = async () => {
      try {
        const state = await waitForSignIn(pending.request);
        if (!live) return;
        if (state.kind === "signedIn") {
          setToken(state.token);
          return;
        }
        if (state.kind === "over") {
          setOver(true);
          return;
        }
        setError(null);
      } catch (failure) {
        // The server may be restarting: say so and keep asking until the code expires.
        if (!live) return;
        setError(failureText(failure));
      }
      timer = setTimeout(() => void ask(), WAIT_INTERVAL_MS);
    };
    void ask();
    return () => {
      live = false;
      clearTimeout(timer);
    };
  }, [pending]);

  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    void start();
  }

  const command = pending?.commands[platform] ?? "";
  const canCopy = typeof navigator.clipboard?.writeText === "function";

  return (
    <main className="flex min-h-svh flex-col items-center justify-center gap-4 p-6">
      <form onSubmit={submit} aria-label={t.region} className="break-words-keep flex w-full max-w-xl flex-col gap-3 rounded-lg border p-5">
        <h1 className="text-lg font-semibold">{t.title}</h1>
        <p className="text-sm text-muted-foreground">{t.intro}</p>
        {pending && (
          <div className="flex flex-col gap-2">
            <TabList role="tablist" size="sm" hasDivider value={platform} onChange={(value) => { setPlatform(value as SignInPlatform); setCopied(false); }}>
              {SIGN_IN_PLATFORMS.map((name) => (
                <Tab key={name} value={name} label={t.platforms[name]} panelId={panelId} />
              ))}
            </TabList>
            <div id={panelId} role="tabpanel" aria-label={t.command} className="flex flex-col gap-2">
              <code className="block select-all whitespace-pre-wrap break-all rounded-md bg-muted p-3 font-mono text-xs">{command}</code>
              {canCopy && (
                <Button
                  size="sm"
                  variant="secondary"
                  className="self-start"
                  label={copied ? t.copied : t.copy}
                  onClick={() => {
                    void navigator.clipboard.writeText(command).then(
                      () => setCopied(true),
                      (failure: unknown) => setError(failureText(failure)),
                    );
                  }}
                />
              )}
            </div>
            <p className="text-xs text-muted-foreground">{t.codeExpires(pending.code, formatFull(pending.expiresAt, locale))}</p>
            {over ? (
              <p role="alert" className="text-sm text-destructive">{t.over}</p>
            ) : (
              <p role="status" className="text-sm">{t.waiting}</p>
            )}
          </div>
        )}
        <details className="text-sm">
          <summary className="cursor-pointer text-muted-foreground">{t.settings}</summary>
          <div className="mt-2 flex flex-col gap-3">
            <TextInput
              label={t.device}
              description={t.deviceHint}
              value={label}
              onChange={(value) => setLabel(value.slice(0, 80))}
            />
            <div className="grid grid-cols-2 gap-2">
              <Selector
                label={t.access}
                options={scopeOptions}
                value={scope}
                onChange={(value) => setScope(value as DeviceScope)}
              />
              <Selector label={t.expiry} options={lifetimeOptions} value={lifetime} onChange={setLifetime} />
            </div>
            <p className="text-xs text-muted-foreground">{t.settingsHelp}</p>
          </div>
        </details>
        {error && (
          <p role="alert" className="text-xs text-destructive">
            {error}
          </p>
        )}
        <Button
          type="submit"
          variant={over || pending === null ? "primary" : "secondary"}
          label={starting ? t.starting : t.newCommand}
          isDisabled={starting || !label.trim()}
        />
      </form>
    </main>
  );
}
