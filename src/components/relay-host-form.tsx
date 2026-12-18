import { Fragment, useEffect, useRef, useState, type ReactNode } from "react";
import { Heading } from "@astryxdesign/core/Heading";
import { breakAtHyphens } from "@/components/break-at-hyphens";
import { BrowserAccountSignIn } from "@/components/browser-account-sign-in";
import { Button } from "@/components/button";
import { Progress } from "@/components/progress";
import { fill, useMessages } from "@/lib/i18n";
import type { RemoteOp } from "@/lib/remote-access";
import { platform, type DesktopServer } from "@/platform";
import { accountSignInInBrowser, accountSignInUrl, openAccountSignIn } from "@/web/devices";
import { openUrl } from "@/web/opener";
import { accountSignInError, chooseRelayHost, enterDemo, leftServer } from "@/web/server";

/**
 * The one-line install commands of the app's own release channel. GitHub's `releases/latest` is not a 2.x release
 * (it holds no install script), and dev prereleases are pruned within hours, so a dev build uses the toodo.dev scripts,
 * which resolve the newest 2.x release, and a stable build pins the install script and `--version` of its own release.
 */
export function installCommands(version: string): { posix: string; windows: string } {
  if (version.includes("-dev.")) {
    return { posix: "curl -fsSL https://toodo.dev/install.sh | bash", windows: "irm https://toodo.dev/install.ps1 | iex" };
  }
  const tag = `v${version}`;
  const base = `https://github.com/Dubusoft/toodo/releases/download/${tag}`;
  return {
    posix: `curl -fsSL ${base}/install.sh | bash -s -- --version ${tag}`,
    windows: `& ([scriptblock]::Create((irm ${base}/install.ps1))) -Version ${tag}`,
  };
}

/** toodo.dev as a sentence names it, never broken across lines. */
const domain = <span className="whitespace-nowrap">toodo.dev</span>;

/** How long a copy button says it copied before it offers to copy again. */
const COPIED_MS = 2_000;

function LocalServerSignIn({ server }: { server: DesktopServer }) {
  const t = useMessages().settings.serverAccess;
  const [ready, setReady] = useState(false);
  const [pending, setPending] = useState(false);
  const [message, setMessage] = useState<ReactNode>(null);
  const [error, setError] = useState<string | null>(null);
  const [installError, setInstallError] = useState<string | null>(null);
  const [retrying, setRetrying] = useState(false);
  const cancel = useRef<(() => void) | null>(null);

  useEffect(() => {
    let stopped = false;
    let installing = false;
    let installFailure: string | null = null;
    let timer: ReturnType<typeof setTimeout> | undefined;
    // Startup no longer installs the server, so opening this view does it, once.
    async function install() {
      try {
        await server.install();
      } catch (failure) {
        installFailure = failure instanceof Error ? failure.message : String(failure);
        if (!stopped) setInstallError(installFailure);
      }
    }
    async function check() {
      try {
        const status = await server.status();
        if (stopped) return;
        if (status.installed && status.running) {
          setInstallError(null);
          setReady(true);
          return;
        }
        if (!status.installed && status.error === null && !installing) {
          installing = true;
          void install();
        }
        setInstallError(status.error ?? installFailure);
      } catch (failure) {
        if (stopped) return;
        // The status may not be readable while the server is being installed; keep polling.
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
    setMessage(t.localServerPreparing);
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
            setMessage(fill(t.localServerApproval, { code: <code className="whitespace-nowrap font-mono font-semibold">{view.userCode}</code> }));
            if (verificationUrl !== view.verificationUrl) {
              verificationUrl = view.verificationUrl;
              await openUrl(verificationUrl);
              if (stopped) return;
            }
            break;
          case "starting":
            setMessage(t.localServerPreparing);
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

  // Once the server runs, link it without a second click (only `ready` starts it); a button shows only after a failure.
  useEffect(() => {
    if (ready) connect();
  }, [ready]);

  if (!ready) {
    return (
      <section aria-label={t.localServerTitle} className="flex flex-col gap-2 border-b pb-3">
        <Heading level={4} accessibilityLevel={2} weight="semibold">{t.localServerTitle}</Heading>
        {retrying || installError === null ? (
          <Progress>{t.localServerPreparing}</Progress>
        ) : (
          <>
            <p role="alert" className="text-sm text-destructive">{t.localServerInstallFailed}</p>
            <pre className="max-h-40 overflow-auto whitespace-pre-wrap [overflow-wrap:anywhere] rounded-md bg-muted px-2 py-1.5 font-mono text-xs">{installError}</pre>
            <Button type="button" variant="secondary" className="self-start" label={t.localServerRetry} onClick={() => void retryInstall()} />
          </>
        )}
      </section>
    );
  }
  return (
    <section aria-label={t.localServerTitle} className="flex flex-col gap-2 border-b pb-3">
      <Heading level={4} accessibilityLevel={2} weight="semibold">{t.localServerTitle}</Heading>
      {message !== null && (pending ? <Progress>{message}</Progress> : <p role="status" className="text-sm">{message}</p>)}
      {error !== null && (
        <>
          <p role="alert" className="text-sm text-destructive">{breakAtHyphens(error)}</p>
          <Button type="button" variant="secondary" className="self-start" label={t.localServerRetry} onClick={connect} />
        </>
      )}
    </section>
  );
}

/** One shell's install command with its copy button. */
function InstallCommand({ label, command }: { label: string; command: string }) {
  const t = useMessages().settings.serverAccess;
  const [copied, setCopied] = useState(false);
  useEffect(() => {
    if (!copied) return;
    const timer = setTimeout(() => setCopied(false), COPIED_MS);
    return () => clearTimeout(timer);
  }, [copied]);
  function copy() {
    navigator.clipboard.writeText(command).then(
      () => setCopied(true),
      (failure: unknown) => console.error("Failed to copy the install command", failure),
    );
  }
  return (
    <div className="flex flex-col gap-1.5">
      <p className="font-medium">{label}</p>
      <pre aria-label={label} className="overflow-x-auto rounded-md bg-muted px-2 py-1.5 font-mono text-xs whitespace-pre-wrap [overflow-wrap:anywhere]">
        {/* A narrow screen breaks the URL after a slash rather than inside a word. */}
        {command.split("/").map((part, index) => (
          <Fragment key={index}>
            {index > 0 && <>/<wbr /></>}
            {part}
          </Fragment>
        ))}
      </pre>
      <Button type="button" size="sm" variant="secondary" className="self-start" label={copied ? t.copied : t.copy} onClick={copy} />
    </div>
  );
}

/** How to put the server on another machine: run the one-line install there, link it to the account, then connect. */
function InstallElsewhere({ onConnect }: { onConnect: () => void }) {
  const m = useMessages();
  const t = m.settings.serverAccess;
  const commands = installCommands(__TOODO_VERSION__);
  const init = <code className="whitespace-nowrap font-mono">toodo init</code>;
  return (
    <section aria-label={t.installElsewhere} className="flex flex-col gap-3">
      <Heading level={4} accessibilityLevel={2} weight="semibold">{t.installElsewhere}</Heading>
      <ol className="flex list-decimal flex-col gap-3 pl-5 text-sm">
        <li>
          <div className="flex flex-col gap-2">
            <p>{fill(t.installElsewhereRun, { init })}</p>
            <InstallCommand label={t.installCommandPosix} command={commands.posix} />
            <InstallCommand label={t.platforms.windows} command={commands.windows} />
          </div>
        </li>
        <li>{fill(t.installElsewhereSetup(m.settings.setup.useLink), { init })}</li>
        <li>{t.installElsewhereConnect}</li>
      </ol>
      <Button type="button" variant="primary" className="self-start" label={t.installElsewhereNext} onClick={onConnect} />
    </section>
  );
}

const INSTALL_DOCS_URL = "https://github.com/Dubusoft/toodo/blob/main/docs/server.md#install-and-update";

/**
 * The class of the first screen's stand-alone ghost buttons: their labels line up with the text column above them, and
 * phones get a 44px target.
 */
const textAction = "-ml-3 self-start max-md:min-h-11";

/** Where the desktop first screen stands: the way in, the start button, or one of the two ways to install. */
type DesktopView = "connect" | "start" | "installHere" | "installElsewhere";

/**
 * The desktop first screen: the toodo.dev sign-in (`connect`), which opens the account's server when it has one. Only
 * an account without a server is offered to start one: a sign-in that came back with `error=machine` opens on the
 * `start` view, which says why and offers one button to start Toodo on this computer (`LocalServerSignIn` installs the
 * server, starts it, and links it to the account by itself), a link to the install docs for another computer, and a
 * collapsed "Advanced" disclosure that holds the operator steps (commands, `toodo init`, setup code) for running it
 * on another computer instead.
 * One whose server is linked but not online (`serverOffline`) stays on the sign-in and says to bring that server back,
 * or to disconnect it first to use another.
 */
function DesktopStart({ server, connect }: { server: DesktopServer; connect: ReactNode }) {
  const m = useMessages();
  const t = m.settings.serverAccess;
  const [view, setView] = useState<DesktopView>(accountSignInError === "machine" ? "start" : "connect");
  const back = (to: DesktopView) => (
    <Button type="button" variant="ghost" size="sm" className={textAction} label={m.settings.setup.back} onClick={() => setView(to)} />
  );

  switch (view) {
    case "connect":
      return (
        <>
          {accountSignInError === "serverOffline" && <p role="status" className="text-sm">{t.accountServerOffline}</p>}
          {connect}
        </>
      );
    case "start":
      return (
        <>
          {accountSignInError === "machine" && <p role="status" className="text-sm">{t.accountNoMachineHere}</p>}
          <div className="flex flex-col gap-1">
            <Button type="button" variant="primary" className="self-start" label={t.startHere} onClick={() => setView("installHere")} />
            <p className="text-sm text-muted-foreground">{t.startHereHint}</p>
          </div>
          <Button
            type="button"
            variant="ghost"
            size="sm"
            className={textAction}
            label={t.installElsewhereDocs}
            onClick={() => {
              openUrl(INSTALL_DOCS_URL).catch((error: unknown) => console.error("Failed to open the install docs", error));
            }}
          />
          <details className="text-sm">
            <summary className="cursor-pointer text-muted-foreground focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring max-md:py-3">
              {m.settings.accountPanel.advanced}
            </summary>
            <div className="mt-2">
              <Button type="button" variant="ghost" size="sm" className={textAction} label={t.installElsewhere} onClick={() => setView("installElsewhere")} />
            </div>
          </details>
          {back("connect")}
        </>
      );
    case "installHere":
      return (
        <>
          <LocalServerSignIn server={server} />
          {back("start")}
        </>
      );
    case "installElsewhere":
      return (
        <>
          <InstallElsewhere onConnect={() => setView("connect")} />
          {back("start")}
        </>
      );
  }
}

/**
 * The app built for the relay before any link named its host: it offers the toodo.dev account sign-in, which opens the
 * account's primary machine and comes back with `#host=`, or the demo to someone who has no host. It never asks for a
 * server link or host ID. The native shells (desktop and mobile) sign in through the system browser; the web links to the
 * toodo.dev sign-in page. The desktop shell also offers to start Toodo on this computer, or to run it on another one,
 * when the account has no server (`DesktopStart`). Right after Settings > Account & devices handed the server's disconnect to
 * toodo.dev (`leftServer`) it says what comes next.
 */
export function RelayHostForm() {
  const m = useMessages();
  const t = m.settings.serverAccess;
  const server = platform.server;
  const signInInBrowser = accountSignInInBrowser();

  const connect = (
    <div className="flex flex-col gap-2">
      <p className="text-sm text-muted-foreground">{fill(t.accountHint, { domain })}</p>
      {signInInBrowser ? (
        <BrowserAccountSignIn hostId={null} />
      ) : (
        <a
          href={accountSignInUrl(null)}
          className={
            "self-start rounded-md bg-primary px-3 py-2 text-sm font-medium text-primary-foreground " +
            "focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring " +
            "max-md:flex max-md:min-h-11 max-md:items-center"
          }
        >
          {t.account}
        </a>
      )}
    </div>
  );

  return (
    <main className="flex min-h-svh flex-col items-center justify-center gap-4 p-6">
      <section aria-label={t.region} className="break-words-keep flex w-full max-w-sm flex-col gap-3 rounded-lg border p-5">
        <h1 className="text-lg font-semibold">{t.title}</h1>
        {leftServer && <p role="status" className="text-sm">{t.serverLeft}</p>}
        {server === null ? connect : <DesktopStart server={server} connect={connect} />}
      </section>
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
    </main>
  );
}
