import { renderSVG } from "uqr";
import { Button } from "@/components/button";
import { useI18n, useMessages } from "@/lib/i18n";
import type { RemoteAccessView } from "@/lib/remote-access";
import { formatFull } from "@/lib/timeline";
import { useRemoteAccess, useRemoteAccessChange } from "@/web/remote-access";
import { relayLink } from "@/web/server";

/** A QR code of the remote address: the phone opens it and shows the command that signs it in. */
function AddressCode({ url }: { url: string }) {
  const t = useMessages().settings.remoteAccess;
  return (
    <div
      role="img"
      aria-label={t.addressQr}
      className="size-44 rounded-md bg-white p-2 [&>svg]:size-full"
      dangerouslySetInnerHTML={{ __html: renderSVG(url, { border: 0 }) }}
    />
  );
}

/**
 * The address a phone opens, as a link and a QR code: the app built for the relay at this host while the host keeps a
 * relay uplink, which needs no tunnel, else `url`.
 */
function PhoneAddress({ url, relayHost }: { url: string; relayHost: string | undefined }) {
  const t = useMessages().settings.remoteAccess;
  const relayed = relayHost === undefined ? null : relayLink(relayHost);
  return (
    <>
      {relayed !== null && (
        <p>
          {t.relayAt}{" "}
          <a className="font-medium text-primary underline break-all" href={relayed} target="_blank" rel="noreferrer">{relayed}</a>
        </p>
      )}
      <p className="text-muted-foreground">{t.phoneSteps}</p>
      <AddressCode url={relayed ?? url} />
    </>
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
      return <p className="text-muted-foreground">{t.stopped(view.url)}</p>;
    case "starting":
      return <p className="text-muted-foreground">{t.starting(view.url)}</p>;
    case "relay":
      return (
        <div className="flex flex-col items-start gap-2">
          <p className="text-muted-foreground">{t.relayOnly(view.url)}</p>
          {view.relayHost !== undefined && <PhoneAddress url={view.url} relayHost={view.relayHost} />}
        </div>
      );
    case "online":
      return (
        <div className="flex flex-col items-start gap-2">
          <p>
            {t.onlineAt}{" "}
            <a className="font-medium text-primary underline break-all" href={view.url} target="_blank" rel="noreferrer">{view.url}</a>
          </p>
          <PhoneAddress url={view.url} relayHost={view.relayHost} />
        </div>
      );
    case "failed":
      return <p role="alert" className="break-words text-destructive">{view.error}</p>;
  }
}

/** Remote access: this server's own address on the service, for a phone or any browser away from this machine. */
export function RemoteAccessPanel({ active }: { active: boolean }) {
  const t = useMessages().settings.remoteAccess;
  const remote = useRemoteAccess(active);
  const change = useRemoteAccessChange();
  const view = remote.data;
  if (remote.isPending || view === null || view === undefined) {
    return remote.error ? <p role="alert" className="break-words text-destructive">{remote.error.message}</p> : null;
  }
  const signedIn = view.state !== "off" && view.state !== "connecting";
  const running = view.state === "starting" || view.state === "online" || view.state === "relay";
  return (
    <section aria-label={t.title} className="flex flex-col gap-2 rounded-md border p-3">
      <h4 className="font-medium">{t.title}</h4>
      <Status view={view} />
      <div className="flex flex-wrap gap-1">
        {!running && view.state !== "connecting" && (
          <Button changesData size="sm" variant="primary" label={t.turnOn} isDisabled={change.isPending} onClick={() => change.mutate("connect")} />
        )}
        {view.state === "connecting" && (
          <Button size="sm" variant="ghost" label={t.cancel} isDisabled={change.isPending} onClick={() => change.mutate("forget")} />
        )}
        {running && (
          <Button changesData size="sm" variant="secondary" label={t.turnOff} isDisabled={change.isPending} onClick={() => change.mutate("disconnect")} />
        )}
        {signedIn && (
          <Button changesData size="sm" variant="ghost" label={t.signOut} isDisabled={change.isPending} onClick={() => change.mutate("forget")} />
        )}
      </div>
      {change.error && <p role="alert" className="break-words text-destructive">{change.error.message}</p>}
    </section>
  );
}
