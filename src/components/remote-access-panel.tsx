import { renderSVG } from "uqr";
import { useMutation } from "@tanstack/react-query";
import { Button } from "@/components/button";
import { useI18n, useMessages } from "@/lib/i18n";
import type { RemoteAccessView } from "@/lib/remote-access";
import { formatFull } from "@/lib/timeline";
import { pairingLink, showPairingCode } from "@/web/devices";
import { useRemoteAccess, useRemoteAccessChange } from "@/web/remote-access";

/** A QR code of `<url>/#pair=<code>`: the phone opens the public address and signs in with a one-time code. */
function PairPhone({ url }: { url: string }) {
  const { locale, m } = useI18n();
  const t = m.settings.remoteAccess;
  const show = useMutation({ mutationFn: showPairingCode });
  const link = show.data ? pairingLink({ ...show.data, publicUrl: url }, url) : null;
  if (show.data && link) {
    return (
      <div role="group" aria-label={t.pairTitle} className="flex flex-col items-start gap-1.5 rounded-md border p-2">
        <div
          role="img"
          aria-label={t.pairQr}
          className="size-44 rounded-md bg-white p-2 [&>svg]:size-full"
          dangerouslySetInnerHTML={{ __html: renderSVG(link, { border: 0 }) }}
        />
        <p className="text-muted-foreground">{t.pairScan}</p>
        <code className="rounded bg-muted px-2 py-1 font-mono text-base tracking-wider">{show.data.code}</code>
        <p className="text-muted-foreground">{m.settings.devicesPanel.pairExpires(formatFull(show.data.expiresAt, locale))}</p>
        <Button size="sm" variant="secondary" label={m.settings.devicesPanel.pairDone} onClick={() => show.reset()} />
      </div>
    );
  }
  return (
    <div className="flex flex-col gap-1">
      <Button
        changesData
        size="sm"
        variant="secondary"
        className="self-start"
        label={show.isPending ? m.settings.devicesPanel.pairing : t.pair}
        isDisabled={show.isPending}
        onClick={() => show.mutate()}
      />
      {show.error && <p role="alert" className="break-words text-destructive">{show.error.message}</p>}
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
      return <p className="text-muted-foreground">{t.stopped(view.url)}</p>;
    case "starting":
      return <p className="text-muted-foreground">{t.starting(view.url)}</p>;
    case "relay":
      return <p className="text-muted-foreground">{t.relayOnly(view.url)}</p>;
    case "online":
      return (
        <div className="flex flex-col items-start gap-2">
          <p>
            {t.onlineAt}{" "}
            <a className="font-medium text-primary underline break-all" href={view.url} target="_blank" rel="noreferrer">{view.url}</a>
          </p>
          <p className="text-muted-foreground">{t.phoneSteps}</p>
          <PairPhone url={view.url} />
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
