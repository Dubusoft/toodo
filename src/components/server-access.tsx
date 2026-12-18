import { lazy, Suspense, useEffect, useId, useState, useSyncExternalStore, type ReactNode } from "react";
import { fill, useI18n, useMessages } from "@/lib/i18n";
import { formatFull } from "@/lib/timeline";
import { InternationalizationProvider } from "@astryxdesign/core/i18n";
import koKR from "@astryxdesign/core/locales/ko-KR.generated.js";
import { Tab, TabList } from "@astryxdesign/core/TabList";
import { TextInput } from "@astryxdesign/core/TextInput";
import { BrowserAccountSignIn } from "@/components/browser-account-sign-in";
import { Button } from "@/components/button";
import { Progress } from "@/components/progress";
import { AccessCard, DeviceSettings, failureText, PasswordUnencrypted, useDeviceChoice } from "@/components/server-access-shared";
import {
  accountHost,
  accountSignInInBrowser,
  accountSignInUrl,
  guessDeviceLabel,
  passwordSignInState,
  SIGN_IN_PLATFORMS,
  signInWithAccount,
  signInWithPassword,
  startSignIn,
  waitForSignIn,
  type PasswordSignInState,
  type PendingSignIn,
  type SignInPlatform,
} from "@/web/devices";
import { reachability, serverFetch, subscribeReachability } from "@/web/connection";
import { accountGrant, relayHost } from "@/web/server";
import { isSignedIn, setToken, subscribeToken, tokenWasRejected } from "@/web/session";
import { setupState, type SetupState } from "@/web/setup";

/** How often the sign-in screen asks whether its command ran. */
const WAIT_INTERVAL_MS = 2000;

/**
 * Astryx's own Korean strings, such as the platform tabs' keyboard hint: the app mounts no Astryx
 * `InternationalizationProvider` of its own, so without them the hint stays English on Korean screens.
 */
const controlMessages = { "ko-KR": koKR };

/** The class of a link styled as the primary button, with Astryx's focus ring and a 44px target on phones. */
const linkButton =
  "self-start rounded-md bg-primary px-3 py-2 text-sm font-medium text-primary-foreground " +
  "focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring " +
  "max-md:flex max-md:min-h-11 max-md:items-center";

/** The class of the disclosure toggles of these screens, with Astryx's focus ring instead of the browser's own. */
const summaryFocus = "focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring";

/** The first-run setup, loaded only for a server that needs it. */
const SetupWizard = lazy(() => import("@/components/setup-wizard").then((module) => ({ default: module.SetupWizard })));

/**
 * The grant this page was opened with, until the sign-in screen trades it: a grant works once. A page opened while this
 * browser is signed in drops it, or logging out there would trade it and sign the browser straight back in.
 */
let unusedGrant = isSignedIn() ? null : accountGrant;

/**
 * Shows the app once the browser is signed in; otherwise the sign-in screen shows a command per
 * system that, run on the server's machine, approves this browser's one-time code. The browser
 * then gets a device token of its own without anything being pasted here. A server reached
 * directly that has a password set also takes it where the server allows: over HTTPS, on its own machine, or over
 * plain HTTP from a private network, where the screen warns that the password crosses it unencrypted. A server the
 * app reaches through the relay is linked to a toodo.dev account, so its screen offers only that account's
 * sign-in, and the command only once that sign-in failed. A server reached directly that is linked to an account
 * offers that sign-in too, with the password and the command folded under "Other ways to sign in" for its admins; the
 * command is issued when that section is first opened. A server reached directly that nobody has set up yet shows its
 * first-run setup instead.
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
 * reached says so and offers the toodo.dev sign-in. The relay host is asked through `serverFetch`, so a failure also marks the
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
    </AccessCard>
  );
}

/**
 * The screen of a relay host that did not answer: what that means, the failure itself only on request, and the toodo.dev
 * sign-in, which opens the account's current server in its place (its link names that host). Its retry is the offline
 * banner's, which shows at the same time.
 */
function Unreachable({ error }: { error: string }) {
  const t = useMessages().settings.serverAccess;
  return (
    <AccessCard title={t.title}>
      <p role="alert" className="text-sm text-destructive">{t.relayUnreachable}</p>
      <details className="text-xs text-muted-foreground">
        <summary className={`cursor-pointer py-3.5 ${summaryFocus}`}>{t.accountOpenFailedDetails}</summary>
        <p className="mt-1 text-xs text-muted-foreground [overflow-wrap:anywhere]">{error}</p>
      </details>
      <div className="flex flex-col gap-2">
        <p className="text-sm text-muted-foreground">{t.relayUnreachableAccount}</p>
        {accountSignInInBrowser() ? (
          <BrowserAccountSignIn hostId={null} />
        ) : (
          <a href={accountSignInUrl(null)} className={linkButton}>
            {t.account}
          </a>
        )}
      </div>
    </AccessCard>
  );
}

/**
 * The sign-in screen. A server opened directly is first asked whether it is linked to a toodo.dev account (`directHost`
 * is undefined meanwhile, and no command is shown or issued): a linked one folds the password, the command, and the
 * device settings under a section that issues the command on its first opening and keeps it; an unlinked one shows them
 * at once with a command issued on load. A relay host shows them only after its account sign-in failed.
 */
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
  // undefined while a server opened directly is still asked whether it is linked to a toodo.dev account.
  const [directHost, setDirectHost] = useState<string | null | undefined>(relayHost === null ? undefined : null);
  const [otherWaysOpened, setOtherWaysOpened] = useState(false);
  const [password, setPassword] = useState("");
  const [passwordSigningIn, setPasswordSigningIn] = useState(false);
  const [passwordError, setPasswordError] = useState<string | null>(null);
  // Read once: why this screen shows, when the server rejected the token this browser held.
  const [rejected] = useState(tokenWasRejected);
  const id = useId();
  const panelId = `${id}-command`;
  // A server opened directly offers the command and the password once it has answered; a linked one folds them under
  // "Other ways to sign in" behind its account sign-in, and a relay host shows them only after its account sign-in failed.
  const commandSignIn = relayHost === null ? directHost !== undefined : accountError !== null;
  const folded = relayHost === null && typeof directHost === "string";
  // The host whose toodo.dev account signs this browser in: the relay's, or that of a linked server opened directly.
  const signInHost = relayHost ?? directHost ?? null;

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

  // The first command is for the defaults, so the screen opens with something to run. A folded one waits until the
  // section is first opened and is kept from then on.
  useEffect(() => {
    if (commandSignIn && (!folded || otherWaysOpened)) void start();
  }, [commandSignIn, folded, otherWaysOpened]);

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

  const signInByCommand = (
    <>
      {passwordState?.enabled && relayHost === null && (
        !passwordState.available ? (
          <p className="text-sm text-muted-foreground">{t.passwordNeedsHttps}</p>
        ) : (
          <div className="flex flex-col gap-2">
            <p className="text-sm text-muted-foreground">{fill(t.passwordIntro, { command: <code>toodo password</code> })}</p>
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
              className="self-start max-md:min-h-11"
              label={passwordSigningIn ? t.passwordSigningIn : t.passwordSignIn}
              isLoading={passwordSigningIn}
              isDisabled={password === "" || !device.label.trim()}
              onClick={() => void signInByPassword()}
            />
            <p className="mt-2 text-sm font-medium">{t.passwordOr}</p>
          </div>
        )
      )}
      <p className="text-sm text-muted-foreground">{t.intro}</p>
      {pending && (
        <div className="flex flex-col gap-2">
          <InternationalizationProvider locale={locale === "ko" ? "ko-KR" : locale} messages={controlMessages}>
            <TabList role="tablist" size="sm" hasDivider className="max-md:[&_[role=tab]]:min-h-11" value={platform} onChange={(value) => { setPlatform(value as SignInPlatform); setCopied(false); }}>
              {SIGN_IN_PLATFORMS.map((name) => (
                <Tab key={name} value={name} label={t.platformTabs[name]} panelId={panelId} />
              ))}
            </TabList>
          </InternationalizationProvider>
          <div id={panelId} role="tabpanel" aria-label={t.command} className="flex flex-col gap-2">
            <code className="block select-all whitespace-pre-wrap [overflow-wrap:anywhere] rounded-md bg-muted p-3 font-mono text-xs">{command}</code>
            {platform === "windows" && <p className="text-xs text-muted-foreground">{t.windowsHint}</p>}
            {canCopy && (
              <Button
                size="sm"
                variant="secondary"
                className="self-start max-md:min-h-11"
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
        className="max-md:min-h-11"
        variant={over || pending === null ? "primary" : "secondary"}
        label={starting ? t.starting : t.newCommand}
        isDisabled={starting || !device.label.trim()}
      />
    </>
  );

  return (
    <AccessCard title={t.title} onSubmit={() => void start()}>
      {rejected && <p role="status" className="text-sm">{m.app.connection.tokenRejected}</p>}
      {signInHost !== null && (
        <div className="flex flex-col gap-2">
          <p className="text-sm text-muted-foreground">{relayHost === null ? t.accountDirectIntro : t.accountIntro}</p>
          {accountSigningIn ? (
            <p role="status" className="text-sm">{t.accountSigningIn}</p>
          ) : accountSignInInBrowser() ? (
            <BrowserAccountSignIn hostId={signInHost} />
          ) : (
            <a href={accountSignInUrl(signInHost)} className={linkButton}>
              {t.account}
            </a>
          )}
          {accountError && <p role="alert" className="text-sm text-destructive">{accountError}</p>}
        </div>
      )}
      {directHost === undefined ? (
        <p role="status" className="text-sm text-muted-foreground">{m.settings.setup.checking}</p>
      ) : folded ? (
        <details
          className="text-sm"
          onToggle={(event) => {
            if (event.currentTarget.open) setOtherWaysOpened(true);
          }}
        >
          <summary className={`cursor-pointer py-3.5 text-sm text-muted-foreground ${summaryFocus}`}>{t.otherWays}</summary>
          {otherWaysOpened && <div className="flex flex-col gap-3">{signInByCommand}</div>}
        </details>
      ) : (
        commandSignIn && signInByCommand
      )}
    </AccessCard>
  );
}
