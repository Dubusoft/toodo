import { renderSVG } from "uqr";
import { Button } from "@/components/button";
import { useI18n, useMessages } from "@/lib/i18n";
import type { RemoteAccessView } from "@/lib/remote-access";
import { formatFull } from "@/lib/timeline";
import { useRemoteAccess, useRemoteAccessChange } from "@/web/remote-access";
import { type RelayApp, relayLink } from "@/lib/remote-access";

/** A QR code of this server's app link: the phone opens it and shows the command that signs it in. */
function LinkCode({ url }: { url: string }) {
  const t = useMessages().settings.remoteAccess;
  return (
    <div
      role="img"
      aria-label={t.linkQr}
      className="size-44 rounded-md bg-white p-2 [&>svg]:size-full"
      dangerouslySetInnerHTML={{ __html: renderSVG(url, { border: 0 }) }}
    />
  );
}

/** This machine's link to the app built for the relay, and a QR code of it for a phone. */
function AppLink({ relayHost, relayApp }: { relayHost: string; relayApp: RelayApp | undefined }) {
  const t = useMessages().settings.remoteAccess;
  const link = relayLink(relayHost, relayApp);
  return (
    <div className="flex flex-col items-start gap-2">
      <p>
        {t.onlineAt}{" "}
        <a className="font-medium text-primary underline break-all" href={link} target="_blank" rel="noreferrer">{link}</a>
      </p>
      <p className="text-muted-foreground">{t.phoneSteps}</p>
      <LinkCode url={link} />
    </div>
  );
}

function Status({ view }: { view: RemoteAccessView }) {
  const { locale, m } = useI18n();
  const t = m.settings.remoteAccess;
  switch (view.state) {
    case "off":
      return <p className="text-muted-foreground">{t.offHelp(new URL(view.service).host)}</p>;
    case "connecting":
      return (
        <div className="flex flex-col items-start gap-1.5">
          <p>{t.approve(new URL(view.service).host)}</p>
          <a className="font-medium text-primary underline" href={view.verificationUrl} target="_blank" rel="noreferrer">
            {t.openApproval}
          </a>
          <p className="text-muted-foreground">{t.checkCode}</p>
          <code className="rounded bg-muted px-2 py-1 font-mono text-base tracking-wider">{view.userCode}</code>
          <p className="text-muted-foreground">{t.approveUntil(formatFull(view.expiresAt, locale))}</p>
        </div>
      );
    case "stopped":
      return <p className="text-muted-foreground">{t.stopped}</p>;
    case "starting":
      return <p className="text-muted-foreground">{t.starting}</p>;
    case "online":
      return view.relayHost === undefined ? <p>{t.online}</p> : <AppLink relayHost={view.relayHost} relayApp={view.relayApp} />;
    case "failed":
      return <p role="alert" className="break-words text-destructive">{view.error}</p>;
  }
}

/** Whether this machine is signed in to the service, so remote access can be turned off and on. */
export const isSignedIn = (view: RemoteAccessView): boolean =>
  view.state === "stopped" || view.state === "starting" || view.state === "online" || (view.state === "failed" && view.handle !== null);

/**
 * Remote access: this server through the relay, for a phone or any browser away from this machine. Signing in turns it
 * on and it stays on; turning it off is in Settings > Advanced ({@link RemoteAccessSwitch}).
 */
export function RemoteAccessPanel({ active }: { active: boolean }) {
  const t = useMessages().settings.remoteAccess;
  const remote = useRemoteAccess(active);
  const change = useRemoteAccessChange();
  const view = remote.data;
  if (remote.isPending || view === null || view === undefined) {
    return remote.error ? <p role="alert" className="break-words text-destructive">{remote.error.message}</p> : null;
  }
  const signedIn = isSignedIn(view);
  const running = view.state === "starting" || view.state === "online";
  return (
    <section aria-label={t.title} className="flex flex-col gap-2 rounded-md border p-3">
      <h4 className="font-medium">{t.title}</h4>
      <Status view={view} />
      {running && <p className="text-muted-foreground">{t.offInAdvanced}</p>}
      <div className="flex flex-wrap gap-1">
        {!running && view.state !== "connecting" && (
          <Button
            changesData
            size="sm"
            variant="primary"
            label={signedIn ? t.turnOn : t.signIn(new URL(view.service).host)}
            isDisabled={change.isPending}
            onClick={() => change.mutate("connect")}
          />
        )}
        {view.state === "connecting" && (
          <Button size="sm" variant="ghost" label={t.cancel} isDisabled={change.isPending} onClick={() => change.mutate("forget")} />
        )}
        {signedIn && (
          <Button changesData size="sm" variant="ghost" label={t.signOut} isDisabled={change.isPending} onClick={() => change.mutate("forget")} />
        )}
      </div>
      {change.error && <p role="alert" className="break-words text-destructive">{change.error.message}</p>}
    </section>
  );
}

/**
 * Settings > Advanced: turning remote access off for a server that must make no outside connection, and back on. It
 * stays off through restarts and updates until it is turned on again.
 */
export function RemoteAccessSwitch({ view }: { view: RemoteAccessView }) {
  const t = useMessages().settings.remoteAccess;
  const change = useRemoteAccessChange();
  const off = view.state === "stopped";
  return (
    <div className="flex flex-col items-start gap-2">
      <p className="text-muted-foreground">{off ? t.switchOff : t.switchOn}</p>
      {off ? (
        <Button changesData size="sm" variant="secondary" label={t.turnOn} isDisabled={change.isPending} onClick={() => change.mutate("connect")} />
      ) : (
        <Button changesData size="sm" variant="secondary" label={t.turnOff} isDisabled={change.isPending} onClick={() => change.mutate("disconnect")} />
      )}
      {change.error && <p role="alert" className="break-words text-destructive">{change.error.message}</p>}
    </div>
  );
}
