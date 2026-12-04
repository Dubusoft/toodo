import { lazy, Suspense, useEffect, useId, useState, useSyncExternalStore, type ReactNode } from "react";
import { LockOpen } from "lucide-react";
import { useI18n, useMessages } from "@/lib/i18n";
import { tonePanel } from "@/lib/status-styles";
import { formatFull } from "@/lib/timeline";
import { cn } from "@/lib/utils";
import type { Messages } from "@/locales/en";
import { Selector } from "@astryxdesign/core/Selector";
import { Tab, TabList } from "@astryxdesign/core/TabList";
import { TextInput } from "@astryxdesign/core/TextInput";
import { BrowserAccountSignIn } from "@/components/browser-account-sign-in";
import { Button } from "@/components/button";
import { Progress } from "@/components/progress";
import {
  accountHost,
  accountSignInInBrowser,
  accountSignInUrl,
  DEFAULT_ACCESS,
  guessDeviceLabel,
  LIFETIMES,
  passwordSignInState,
  SIGN_IN_PLATFORMS,
  signInWithAccount,
  signInWithPassword,
  startSignIn,
  waitForSignIn,
  type DeviceAccess,
  type DeviceScope,
  type PasswordSignInState,
  type PendingSignIn,
  type SignInPlatform,
} from "@/web/devices";
import { reachability, serverFetch, subscribeReachability } from "@/web/connection";
import { accountGrant, forgetRelayHost, relayHost } from "@/web/server";
import { isSignedIn, setToken, subscribeToken } from "@/web/session";
import { setupState, type SetupState } from "@/web/setup";

/** How often the sign-in screen asks whether its command ran. */
const WAIT_INTERVAL_MS = 2000;

/** The first-run setup, loaded only for a server that needs it. */
const SetupWizard = lazy(() => import("@/components/setup-wizard").then((module) => ({ default: module.SetupWizard })));

/**
 * The grant this page was opened with, until the sign-in screen trades it: a grant works once. A page opened while this
 * browser is signed in drops it, or logging out there would trade it and sign the browser straight back in.
 */
let unusedGrant = isSignedIn() ? null : accountGrant;

/**
 * Whether this page was opened over plain HTTP from another machine, so that its sign-in and the device token it gets
 * cross the network unencrypted. Browsers count HTTPS pages and loopback addresses (localhost, 127.0.0.1, [::1]) as
 * secure contexts, so that alone decides it.
 */
export function overPlainHttp(page: Pick<Window, "isSecureContext"> = window): boolean {
  return !page.isSecureContext;
}

/**
 * Shows the app once the browser holds an access token; otherwise the sign-in screen shows a command per
 * system that, run on the server's machine, approves this browser's one-time code. The browser
 * then gets a device token of its own without the server's token ever being pasted here. A server reached
 * directly that has a password set also takes it where the server allows: over HTTPS, on its own machine, or over
 * plain HTTP from a private network, where the screen warns that the password crosses it unencrypted. A server the
 * app reaches through the relay is linked to a toodo.dev account, so its screen offers only that account's
 * sign-in, and the command only once that sign-in failed. A server reached directly that nobody has set up yet
 * shows its first-run setup instead.
 */
export function ServerAccess({ children }: { children: ReactNode }) {
  const signedIn = useSyncExternalStore(subscribeToken, isSignedIn);
  return signedIn ? children : <SignedOut />;
}

/**
 * The screens of a browser that is not signed in. A server reached directly is asked once whether it still needs
 * setting up; one that cannot say, such as a server from before setup, gets the sign-in screen. A server reached
 * through the relay is linked to an account, so it is set up already: it is asked for that link only to learn that it
 * answers. Until it has, its screen says the app is connecting rather than that it is linked, and one that cannot be
 * reached offers to choose another server. The relay host is asked through `serverFetch`, so a failure also marks the
 * server unreachable: the app's offline banner offers the retry, and once the server answers again the host is asked
 * again.
 */
function SignedOut() {
  const [setup, setSetup] = useState<SetupState | "asking" | null>("asking");
  const [unreachable, setUnreachable] = useState<string | null>(null);
  const [attempt, setAttempt] = useState(0);
  const reach = useSyncExternalStore(subscribeReachability, reachability);
  useEffect(() => {
    if (reach === "reachable" && unreachable !== null) setAttempt((count) => count + 1);
  }, [reach]);
  useEffect(() => {
    let live = true;
    setSetup("asking");
    setUnreachable(null);
    const asked =
      relayHost === null
        ? setupState().then((state) => (state.needed ? state : null))
        : serverFetch("/api/sign-in/account").then(() => null);
    asked.then(
      (state) => {
        if (live) setSetup(state);
      },
      (failure: unknown) => {
        if (!live) return;
        if (relayHost !== null && failure instanceof TypeError) setUnreachable(failure.message);
        setSetup(null);
      },
    );
    return () => {
      live = false;
    };
  }, [attempt]);
  if (unreachable !== null) return <Unreachable error={unreachable} />;
  if (setup === "asking") return relayHost === null ? <Checking /> : <Connecting />;
  if (setup === null) return <SignIn />;
  return (
    <Suspense fallback={<Checking />}>
      <SetupWizard state={setup} onSignIn={() => setSetup(null)} />
    </Suspense>
  );
}

function Checking() {
  const m = useMessages();
  return (
    <AccessCard title={m.settings.serverAccess.title}>
      <p role="status" className="text-sm text-muted-foreground">{m.settings.setup.checking}</p>
    </AccessCard>
  );
}

/** The screen of a relay host that has not answered yet: the app is still reaching it. */
function Connecting() {
  const t = useMessages().settings.serverAccess;
  return (
    <AccessCard title={t.title}>
      <Progress>{t.connecting}</Progress>
      <DifferentServer />
    </AccessCard>
  );
}

/**
 * The screen of a relay host that did not answer: what that means, the failure itself only on request, and the way back
 * to choosing another server. Its retry is the offline banner's, which shows at the same time.
 */
function Unreachable({ error }: { error: string }) {
  const t = useMessages().settings.serverAccess;
  return (
    <AccessCard title={t.title}>
      <p role="alert" className="text-sm text-destructive">{t.relayUnreachable}</p>
      <details className="text-xs text-muted-foreground">
        <summary className="cursor-pointer py-3.5">{t.accountOpenFailedDetails}</summary>
        <p className="mt-1 text-xs text-muted-foreground [overflow-wrap:anywhere]">{error}</p>
      </details>
      <DifferentServer />
    </AccessCard>
  );
}

/** Forgets the relay host this app reaches and reloads into the form that asks for another. */
function DifferentServer() {
  const t = useMessages().settings.serverAccess;
  return (
    <Button
      type="button"
      variant="secondary"
      className="self-start"
      label={t.differentServer}
      onClick={() => {
        forgetRelayHost();
        location.reload();
      }}
    />
  );
}

/**
 * The card each screen of a browser that is not signed in shows under `title`: a form that calls `onSubmit` rather
 * than sending itself. On a page opened over plain HTTP from another machine it warns first that the sign-in crosses
 * the network unencrypted.
 */
export function AccessCard({ title, onSubmit, children }: { title: string; onSubmit?: () => void; children: ReactNode }) {
  const t = useMessages().settings.serverAccess;
  return (
    <main className="flex min-h-svh flex-col items-center justify-center gap-4 p-6">
      <form
        onSubmit={(event) => {
          event.preventDefault();
          onSubmit?.();
        }}
        aria-label={t.region}
        className="break-words-keep flex w-full max-w-xl flex-col gap-3 rounded-lg border p-5"
      >
        <h1 className="text-lg font-semibold">{title}</h1>
        {/* Only a warning: a VPN the browser cannot see may already encrypt this connection. */}
        {overPlainHttp() && (
          <div role="note" className={cn("flex items-center gap-x-3 rounded-md px-3 py-2 text-sm", tonePanel.attention)}>
            <LockOpen aria-hidden className="size-4 shrink-0" />
            <div className="flex min-w-0 flex-1 flex-col gap-0.5">
              <p className="font-medium">{t.unencrypted}</p>
              <p className="text-xs">{t.unencryptedHelp}</p>
            </div>
          </div>
        )}
        {children}
      </form>
    </main>
  );
}

/** The warning beside a password field on a page opened over plain HTTP, where the password crosses unencrypted. */
export function PasswordUnencrypted() {
  const t = useMessages().settings.serverAccess;
  if (!overPlainHttp()) return null;
  return (
    <p role="note" className={cn("flex items-center gap-x-2 rounded-md px-3 py-2 text-xs", tonePanel.attention)}>
      <LockOpen aria-hidden className="size-3.5 shrink-0" />
      {t.passwordUnencrypted}
    </p>
  );
}

/** The name and access this browser signs in as: its own name and the server's defaults until they are changed. */
export function useDeviceChoice() {
  const m = useMessages();
  const [label, setLabel] = useState(() => guessDeviceLabel(navigator.userAgent, m));
  const [scope, setScope] = useState<DeviceScope>(DEFAULT_ACCESS.scope);
  const [lifetime, setLifetime] = useState(String(DEFAULT_ACCESS.expiresInDays));
  const access: DeviceAccess = { scope, expiresInDays: lifetime === "never" ? null : Number(lifetime) };
  return { label, setLabel, scope, setScope, lifetime, setLifetime, access };
}

export type DeviceChoice = ReturnType<typeof useDeviceChoice>;

/** The fields of `choice`, folded away under its defaults, with `children` below them. */
export function DeviceSettings({ choice, children }: { choice: DeviceChoice; children?: ReactNode }) {
  const m = useMessages();
  const t = m.settings.serverAccess;
  const scopeOptions = [{ value: "full", label: t.full }, { value: "read", label: m.settings.readOnly }];
  const lifetimeOptions = LIFETIMES.map(({ label, days }) => ({ value: days === null ? "never" : String(days), label: t.lifetimes[label] }));
  return (
    <details className="text-sm">
      <summary className="cursor-pointer text-muted-foreground">{t.settings}</summary>
      <div className="mt-2 flex flex-col gap-3">
        <TextInput
          label={t.device}
          description={t.deviceHint}
          value={choice.label}
          onChange={(value) => choice.setLabel(value.slice(0, 80))}
        />
        <div className="grid grid-cols-2 gap-2">
          <Selector
            label={t.access}
            options={scopeOptions}
            value={choice.scope}
            onChange={(value) => choice.setScope(value as DeviceScope)}
          />
          <Selector label={t.expiry} options={lifetimeOptions} value={choice.lifetime} onChange={choice.setLifetime} />
        </div>
        {children}
      </div>
    </details>
  );
}

/** What went wrong, as these screens say it: that the server cannot be reached, or the server's own message. */
export function failureText(failure: unknown, m: Messages): string {
  if (failure instanceof TypeError) return m.settings.serverAccess.unreachable(String(failure));
  return failure instanceof Error ? failure.message : String(failure);
}

function SignIn() {
  const { locale, m } = useI18n();
  const t = m.settings.serverAccess;
  const device = useDeviceChoice();
  const [pending, setPending] = useState<PendingSignIn | null>(null);
  const [platform, setPlatform] = useState<SignInPlatform>("linux");
  const [over, setOver] = useState(false);
  const [starting, setStarting] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [copied, setCopied] = useState(false);
  const [accountSigningIn, setAccountSigningIn] = useState(unusedGrant !== null);
  const [accountError, setAccountError] = useState<string | null>(null);
  const [passwordState, setPasswordState] = useState<PasswordSignInState | null>(null);
  const [directHost, setDirectHost] = useState<string | null>(null);
  const [password, setPassword] = useState("");
  const [passwordSigningIn, setPasswordSigningIn] = useState(false);
  const [passwordError, setPasswordError] = useState<string | null>(null);
  const id = useId();
  const panelId = `${id}-command`;
  const commandSignIn = relayHost === null || accountError !== null;
  // The host whose toodo.dev account signs this browser in: the relay's, or that of a linked server opened directly.
  const signInHost = relayHost ?? directHost;

  async function start() {
    setStarting(true);
    setError(null);
    setOver(false);
    setCopied(false);
    try {
      const shown = await startSignIn(device.label.trim(), device.access);
      setPending(shown);
      setPlatform(shown.platform);
    } catch (failure) {
      setError(failureText(failure, m));
    } finally {
      setStarting(false);
    }
  }

  // The relay's browsers sign in with their account, so only a server reached directly is asked about a password. One
  // that does not answer offers none: the command's start says why the server cannot be reached.
  useEffect(() => {
    if (relayHost !== null) return;
    passwordSignInState().then(setPasswordState, () => setPasswordState(null));
  }, []);

  // A server opened directly that is linked to a toodo.dev account also lets that account sign this browser in.
  useEffect(() => {
    if (relayHost !== null) return;
    void accountHost().then(setDirectHost);
  }, []);

  async function signInByPassword() {
    if (passwordSigningIn || password === "" || !device.label.trim()) return;
    setPasswordSigningIn(true);
    setPasswordError(null);
    try {
      setToken(await signInWithPassword(password, device.label.trim(), device.access));
    } catch (failure) {
      setPasswordError(failureText(failure, m));
      setPasswordSigningIn(false);
    }
  }

  // The first command is for the defaults, so the screen opens with something to run.
  useEffect(() => {
    if (commandSignIn) void start();
  }, [commandSignIn]);

  // A page opened from a toodo.dev sign-in signs this browser in with its grant, with nothing to run on the server.
  useEffect(() => {
    const grant = unusedGrant;
    if (grant === null) return;
    unusedGrant = null;
    signInWithAccount(grant, guessDeviceLabel(navigator.userAgent, m)).then(setToken, (failure: unknown) => {
      setAccountError(t.accountFailed(failureText(failure, m)));
      setAccountSigningIn(false);
    });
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
        setError(failureText(failure, m));
      }
      timer = setTimeout(() => void ask(), WAIT_INTERVAL_MS);
    };
    void ask();
    return () => {
      live = false;
      clearTimeout(timer);
    };
  }, [pending]);

  const command = pending?.commands[platform] ?? "";
  const canCopy = typeof navigator.clipboard?.writeText === "function";

  return (
    <AccessCard title={t.title} onSubmit={() => void start()}>
      {signInHost !== null && (
        <div className="flex flex-col gap-2">
          <p className="text-sm text-muted-foreground">{relayHost === null ? t.accountDirectIntro : accountSignInInBrowser() ? t.accountIntroApp : t.accountIntro}</p>
          {accountSigningIn ? (
            <p role="status" className="text-sm">{t.accountSigningIn}</p>
          ) : accountSignInInBrowser() ? (
            <BrowserAccountSignIn hostId={signInHost} />
          ) : (
            <a
              href={accountSignInUrl(signInHost)}
              className="self-start rounded-md bg-primary px-3 py-2 text-sm font-medium text-primary-foreground"
            >
              {t.account}
            </a>
          )}
          {accountError && <p role="alert" className="text-sm text-destructive">{accountError}</p>}
        </div>
      )}
      {commandSignIn && (
        <>
          {passwordState?.enabled && relayHost === null && (
            !passwordState.available ? (
              <p className="text-sm text-muted-foreground">{t.passwordNeedsHttps}</p>
            ) : (
              <div className="flex flex-col gap-2">
                <p className="text-sm text-muted-foreground">{t.passwordIntro}</p>
                <PasswordUnencrypted />
                <TextInput
                  type="password"
                  label={t.password}
                  value={password}
                  autoComplete="current-password"
                  onChange={setPassword}
                  onKeyDown={(event) => {
                    // Enter signs in with the password rather than submitting the form, which shows a new command.
                    if (event.key !== "Enter") return;
                    event.preventDefault();
                    void signInByPassword();
                  }}
                />
                {passwordError && <p role="alert" className="text-xs text-destructive">{passwordError}</p>}
                <Button
                  variant="primary"
                  className="self-start"
                  label={passwordSigningIn ? t.passwordSigningIn : t.passwordSignIn}
                  isDisabled={passwordSigningIn || password === "" || !device.label.trim()}
                  onClick={() => void signInByPassword()}
                />
                <p className="mt-2 text-sm font-medium">{t.passwordOr}</p>
              </div>
            )
          )}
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
                        (failure: unknown) => setError(failureText(failure, m)),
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
          <DeviceSettings choice={device}>
            <p className="text-xs text-muted-foreground">{t.settingsHelp}</p>
          </DeviceSettings>
          {error && (
            <p role="alert" className="text-xs text-destructive">
              {error}
            </p>
          )}
          <Button
            type="submit"
            variant={over || pending === null ? "primary" : "secondary"}
            label={starting ? t.starting : t.newCommand}
            isDisabled={starting || !device.label.trim()}
          />
        </>
      )}
    </AccessCard>
  );
}
