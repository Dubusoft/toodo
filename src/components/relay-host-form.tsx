import { Fragment, useEffect, useRef, useState, type FormEvent, type ReactNode } from "react";
import { ClickableCard } from "@astryxdesign/core/ClickableCard";
import { Heading } from "@astryxdesign/core/Heading";
import { TextInput } from "@astryxdesign/core/TextInput";
import { BrowserAccountSignIn } from "@/components/browser-account-sign-in";
import { Button } from "@/components/button";
import { CollapseChevron } from "@/components/collapse";
import { Progress } from "@/components/progress";
import { fill, useMessages } from "@/lib/i18n";
import { ACCOUNT_DELETE_URL, type RemoteOp } from "@/lib/remote-access";
import { HOST_ID_PATTERN } from "@/lib/relay/wire";
import { platform, type DesktopServer } from "@/platform";
import { accountSignInInBrowser, openAccountSignIn } from "@/web/devices";
import { openUrl } from "@/web/opener";
import { accountSignInError, chooseRelayHost, enterDemo, hostIn, leftServer } from "@/web/server";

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

/** The host id in what was pasted: a link that names one with `#host=`, or the id itself. */
export function pastedHost(value: string): string | null {
  const text = value.trim();
  const hash = text.indexOf("#");
  if (hash !== -1) return hostIn(text.slice(hash));
  return HOST_ID_PATTERN.test(text) ? text : null;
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
            setMessage(fill(t.localServerApproval, { code: <code className="whitespace-nowrap font-mono font-semibold">{view.userCode}</code> }));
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
    return (
      <section aria-label={t.localServerTitle} className="flex flex-col gap-2 border-b pb-3">
        <Heading level={4} accessibilityLevel={2} weight="semibold">{t.localServerTitle}</Heading>
        {retrying ? (
          <Progress>{t.localServerReinstalling}</Progress>
        ) : installError === null ? (
          <Progress>{t.localServerInstalling}</Progress>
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
      <Button type="button" variant="primary" className="self-start" label={t.localServerConnect} onClick={connect} isDisabled={pending} />
      {message !== null && (pending ? <Progress>{message}</Progress> : <p role="status" className="text-sm">{message}</p>)}
      {error !== null && <p role="alert" className="text-sm text-destructive">{error}</p>}
    </section>
  );
}

/** One numbered option of the desktop first screen, with the line that says what it does. */
function Choice({ label, hint, onChoose }: { label: string; hint: ReactNode; onChoose: () => void }) {
  return (
    <ClickableCard label={label} onClick={onChoose}>
      <p className="text-sm font-medium">{label}</p>
      <p className="text-sm text-muted-foreground">{hint}</p>
    </ClickableCard>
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

/** Where the desktop first screen stands: the way in, the two choices, the two ways to install, or one of them. */
type DesktopView = "connect" | "start" | "install" | "installHere" | "installElsewhere";

/**
 * The desktop first screen: the toodo.dev sign-in (`connect`), which opens the account's server when it has one. Only
 * an account without a server is offered to install one: a sign-in that came back with `error=machine` opens on the
 * choice to install one (on this computer, which `LocalServerSignIn` installs when chosen, or on another one) or to
 * connect to one, and says why. One whose server is linked but not online (`serverOffline`) stays on the sign-in and
 * says to bring that server back, or to disconnect it first to use another.
 */
function DesktopStart({ server, connect }: { server: DesktopServer; connect: ReactNode }) {
  const m = useMessages();
  const t = m.settings.serverAccess;
  const [view, setView] = useState<DesktopView>(accountSignInError === "machine" ? "start" : "connect");
  const back = (to: DesktopView) => (
    <Button type="button" variant="ghost" size="sm" className="self-start" label={m.settings.setup.back} onClick={() => setView(to)} />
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
          <div className="flex flex-col gap-2">
            <Choice label={t.startInstall} hint={t.startInstallHint} onChoose={() => setView("install")} />
            <Choice label={t.startConnect} hint={fill(t.startConnectHint, { domain })} onChoose={() => setView("connect")} />
          </div>
          {back("connect")}
        </>
      );
    case "install":
      return (
        <>
          <div className="flex flex-col gap-2">
            <Choice label={t.installHere} hint={t.installHereHint} onChoose={() => setView("installHere")} />
            <Choice label={t.installElsewhere} hint={t.installElsewhereHint} onChoose={() => setView("installElsewhere")} />
          </div>
          {back("start")}
        </>
      );
    case "installHere":
      return (
        <>
          <LocalServerSignIn server={server} />
          {back("install")}
        </>
      );
    case "installElsewhere":
      return (
        <>
          <InstallElsewhere onConnect={() => setView("connect")} />
          {back("install")}
        </>
      );
  }
}

/**
 * The app built for the relay before any link named its host: asks for the link Settings shows on the host, or offers
 * the demo to someone who has no host. The native shells (desktop and mobile) lead with the toodo.dev sign-in, which
 * opens the account's primary machine, and fold the server link behind a toggle as the other way in; the desktop shell
 * also asks whether to install a server or connect to one when the account has none (`DesktopStart`). Right after
 * Settings > Account handed the server's disconnect to toodo.dev (`leftServer`) it says what comes next.
 */
export function RelayHostForm() {
  const m = useMessages();
  const t = m.settings.serverAccess;
  const server = platform.server;
  const signInInBrowser = accountSignInInBrowser();
  const [value, setValue] = useState("");
  const [invalid, setInvalid] = useState(false);
  const [linkOpen, setLinkOpen] = useState(false);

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

  const linkField = (
    <>
      <p className="text-sm text-muted-foreground">{signInInBrowser ? t.relayHostLinked : t.relayHostIntro}</p>
      <p className="text-sm text-muted-foreground">{t.relayHostWhere(m.settings.sections.devices, m.settings.remoteAccess.title)}</p>
      <TextInput
        label={t.relayHost}
        placeholder={t.relayHostPlaceholder}
        value={value}
        onChange={(next) => {
          setValue(next.slice(0, 256));
          setInvalid(false);
        }}
        status={invalid ? { type: "error", message: t.relayHostInvalid } : undefined}
      />
      <Button
        type="submit"
        className="self-start"
        variant={signInInBrowser ? "secondary" : "primary"}
        label={t.relayHostOpen}
        isDisabled={!value.trim()}
      />
    </>
  );

  const connect = signInInBrowser ? (
    <>
      <div className="flex flex-col gap-2">
        <p className="text-sm text-muted-foreground">{fill(t.accountHint, { domain })}</p>
        <BrowserAccountSignIn hostId={null} />
      </div>
      <Button
        type="button"
        variant="ghost"
        size="sm"
        className="self-start"
        label={t.relayHostToggle}
        icon={<CollapseChevron open={linkOpen} />}
        aria-expanded={linkOpen}
        onClick={() => setLinkOpen((open) => !open)}
      />
      {linkOpen && linkField}
    </>
  ) : (
    linkField
  );

  return (
    <main className="flex min-h-svh flex-col items-center justify-center gap-4 p-6">
      <form onSubmit={submit} aria-label={t.region} className="break-words-keep flex w-full max-w-sm flex-col gap-3 rounded-lg border p-5">
        <h1 className="text-lg font-semibold">{t.title}</h1>
        {leftServer && <p role="status" className="text-sm">{t.serverLeft}</p>}
        {server === null ? connect : <DesktopStart server={server} connect={connect} />}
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
        label={t.manageAccount.replace("{domain}", "toodo.dev")}
        children={fill(t.manageAccount, { domain })}
        onClick={() => {
          openUrl(ACCOUNT_DELETE_URL).catch((error: unknown) => console.error("Failed to open the account page", error));
        }}
      />
    </main>
  );
}
