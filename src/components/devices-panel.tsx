import { useState, type ReactNode } from "react";
import { fill, useI18n, useMessages } from "@/lib/i18n";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Heading } from "@astryxdesign/core/Heading";
import { AccountSettings } from "@/components/account-settings";
import { breakAtHyphens } from "@/components/break-at-hyphens";
import { Button } from "@/components/button";
import { DifferentServer } from "@/components/different-server";
import { GitHubSettings } from "@/components/github-settings";
import { formatFull, formatWhen } from "@/lib/timeline";
import { escapeCloses } from "@/components/workspace-list";
import { devicesKey, signInPasswordKey } from "@/lib/queries/keys";
import { listDevices, localizeDeviceLabel, passwordSignInState, revokeDevice, signOutThisDevice, type Device } from "@/web/devices";
import { relayHost } from "@/web/server";
import { forgetToken } from "@/web/session";

/** How soon before a sign-in expires, in seconds, its row starts showing the expiry (7 days). */
const EXPIRY_WARNING_SECONDS = 7 * 24 * 60 * 60;

/** `accountShown`: the account block above has its own Sign out for this device, so this device's row has none. */
function DeviceRow({
  device,
  canRevoke,
  accountShown,
  children,
}: {
  device: Device;
  canRevoke: boolean;
  accountShown: boolean;
  children?: ReactNode;
}) {
  const { locale, m } = useI18n();
  const t = m.settings.devicesPanel;
  const time = (at: number, label: (relative: string) => string) => (
    <time className="whitespace-nowrap" dateTime={new Date(at * 1000).toISOString()} title={formatFull(at, locale)}>{label(formatWhen(at, undefined, locale, m))}</time>
  );
  const queryClient = useQueryClient();
  const [confirming, setConfirming] = useState(false);
  // Signing out this device is the account menu's sign-out: it also ends the toodo.dev session and forgets the token.
  const revoke = useMutation({
    mutationFn: async () => {
      if (device.current) await signOutThisDevice();
      else await revokeDevice(device.id);
    },
    onSuccess: () => (device.current ? forgetToken() : queryClient.invalidateQueries({ queryKey: devicesKey })),
  });
  const revoked = device.revokedAt !== null;
  const name = localizeDeviceLabel(device.label, m);

  return (
    <li aria-label={t.device(name)} data-revoked={revoked} className="flex flex-col gap-0.5">
      <span className="min-w-0 break-words">
        <span className={revoked ? "text-muted-foreground line-through" : "font-medium"}>{breakAtHyphens(name)}</span>
        {device.current && (
          <span className="ml-1.5 whitespace-nowrap rounded bg-muted px-1.5 py-0.5 text-xs font-medium">{t.current}</span>
        )}
        {device.scope === "read" && <span className="ml-1.5 whitespace-nowrap text-muted-foreground">{t.readOnly}</span>}
      </span>
      {device.current && device.scope === "read" && <span className="text-muted-foreground">{t.readOnlyNote}</span>}
      <span className="text-muted-foreground">
        {device.revokedAt !== null ? (
          time(device.revokedAt, t.revoked)
        ) : (
          <>
            {time(device.lastSeenAt, t.lastSeen)}
            {device.expiresAt !== null && device.expiresAt <= Date.now() / 1000 + EXPIRY_WARNING_SECONDS && (
              <>
                {" \u00b7 "}
                {time(device.expiresAt, device.expiresAt * 1000 <= Date.now() ? t.expired : t.expires)}
              </>
            )}
          </>
        )}
      </span>
      {!revoked &&
        (device.current ? !accountShown : canRevoke) &&
        (confirming ? (
          <div
            role="alertdialog"
            aria-label={t.confirm(name)}
            className="flex flex-col gap-1 rounded-md border border-destructive/40 p-2"
            onKeyDown={escapeCloses(() => setConfirming(false), revoke.isPending)}
          >
            {device.current ? (
              <>
                <p>{t.revokeCurrent}</p>
                <details>
                  <summary className="cursor-pointer rounded-sm text-muted-foreground outline-none focus-visible:ring-2 focus-visible:ring-ring pointer-coarse:-my-3 pointer-coarse:py-3">{t.signInAgainHelp}</summary>
                  <p className="text-muted-foreground">{t.signInAgainCommand}</p>
                </details>
              </>
            ) : (
              <p>{t.revokeOther}</p>
            )}
            <div className="flex gap-1 max-md:gap-2">
              <Button
                changesData
                size="sm"
                className="max-md:min-h-11"
                variant="destructive"
                label={t.revoke}
                isDisabled={revoke.isPending}
                onClick={() => revoke.mutate()}
              />
              <Button size="sm" className="max-md:min-h-11" variant="ghost" label={t.keep} autoFocus onClick={() => setConfirming(false)} />
            </div>
          </div>
        ) : (
          <Button
            size="sm"
            variant="secondary"
            className="self-start max-md:min-h-11"
            label={t.revokeNamed(name)}
            onClick={() => setConfirming(true)}
          >
            {t.revoke}
          </Button>
        ))}
      {revoke.error && (
        <p role="alert" className="break-words text-destructive">
          {breakAtHyphens(revoke.error.message)}
        </p>
      )}
      {children}
    </li>
  );
}

/** Whether `device`'s token still works at `now`, in Unix seconds: it is neither revoked nor expired. */
function isSignedIn(device: Device, now: number): boolean {
  return device.revokedAt === null && (device.expiresAt === null || device.expiresAt > now);
}

/** A signed-in device (the primary) and the older sign-ins that share its label. */
type DeviceGroup = { primary: Device; earlier: Device[] };

/**
 * Groups the signed-in devices by exact label. A group's primary is its current device, else its newest sign-in by
 * `createdAt`; the others are its earlier sign-ins, newest `lastSeenAt` first. Groups keep the order of their primaries.
 */
function groupSignedIn(devices: Device[], now: number): DeviceGroup[] {
  const byLabel = new Map<string, Device[]>();
  for (const device of devices) {
    if (!isSignedIn(device, now)) continue;
    byLabel.set(device.label, [...(byLabel.get(device.label) ?? []), device]);
  }
  return [...byLabel.values()].map((members) => {
    const primary = members.find((device) => device.current) ?? members.reduce((a, b) => (b.createdAt > a.createdAt ? b : a));
    const earlier = members.filter((device) => device !== primary).sort((a, b) => b.lastSeenAt - a.lastSeenAt);
    return { primary, earlier };
  });
}

/**
 * How many devices are signed in, shown next to the Devices settings once known. Sign-ins that share a label count as
 * one device.
 */
export function DevicesStatus() {
  const m = useMessages();
  const t = m.settings.devicesPanel;
  const devices = useQuery({ queryKey: devicesKey, queryFn: listDevices });
  if (!devices.data) return null;
  const now = Date.now() / 1000;
  return <>{t.signedIn(groupSignedIn(devices.data, now).length)}</>;
}

/**
 * Settings > Account & devices. In the app built for the relay it opens with the toodo.dev account block
 * (`AccountSettings`), whose Sign out then stands in for this device's own. The GitHub block (`GitHubSettings`)
 * follows on a server with the host. Under a "Signed-in devices" heading follow a one-line intro and the devices signed
 * in to this server (this one badged), one row per device name, with that name's older sign-ins folded away under it;
 * devices revoked or expired are folded away below them. Closed "For server admins" help follows, saying how a browser
 * signs in and whether the server password does. The way to a different server (`DifferentServer`) comes last. The
 * GitHub block and the password are asked of the server only while shown (`active`).
 */
export function DevicesPanel({ active = false }: { active?: boolean }) {
  const m = useMessages();
  const t = m.settings.devicesPanel;
  const devices = useQuery({ queryKey: devicesKey, queryFn: listDevices });
  const current = devices.data?.find((device) => device.current);
  const password = useQuery({ queryKey: signInPasswordKey, queryFn: passwordSignInState, enabled: active });
  const accountShown = relayHost !== null;
  const now = Date.now() / 1000;
  const signedIn = groupSignedIn(devices.data ?? [], now);
  const signedOut = devices.data?.filter((device) => !isSignedIn(device, now)) ?? [];
  const row = (device: Device, earlier: Device[] = []) => (
    <DeviceRow key={device.id} device={device} canRevoke={current?.scope !== "read"} accountShown={accountShown}>
      {earlier.length > 0 && (
        <details className="pointer-coarse:mt-2.5 pointer-coarse:mb-1">
          <summary className="cursor-pointer rounded-sm text-muted-foreground outline-none focus-visible:ring-2 focus-visible:ring-ring pointer-coarse:-my-3 pointer-coarse:py-3">{t.earlier(earlier.length)}</summary>
          <ul aria-label={t.earlierList(localizeDeviceLabel(device.label, m))} className="mt-2 flex flex-col gap-2 border-l-2 border-border pl-3">
            {earlier.map((other) => row(other))}
          </ul>
        </details>
      )}
    </DeviceRow>
  );

  return (
    <section aria-label={m.settings.sections.devices} className="flex flex-col gap-5 text-sm break-words-keep">
      {accountShown && <AccountSettings />}
      <GitHubSettings active={active} />
      <div className="flex flex-col gap-2">
        <Heading level={4} accessibilityLevel={3} weight="semibold">{t.list}</Heading>
        <p className="text-muted-foreground">
          {t.intro}
        </p>
        {devices.error && (
          <div role="alert" className="flex flex-col items-start gap-2">
            <p className="break-words text-destructive">{devices.error.message}</p>
            <Button size="sm" variant="secondary" label={m.app.retryNow} onClick={() => void devices.refetch()} />
          </div>
        )}
        {devices.isPending && (
          <p role="status" className="text-muted-foreground">
            {t.loading}
          </p>
        )}
        {devices.data?.length === 0 && <p className="text-muted-foreground">{t.empty}</p>}
        {signedIn.length > 0 && (
          <ul aria-label={t.list} className="flex flex-col gap-2">
            {signedIn.map(({ primary, earlier }) => row(primary, earlier))}
          </ul>
        )}
        {signedOut.length > 0 && (
          <details className="pointer-coarse:mt-4">
            <summary className="cursor-pointer rounded-sm text-muted-foreground outline-none focus-visible:ring-2 focus-visible:ring-ring pointer-coarse:-my-3 pointer-coarse:py-3">{t.signedOut(signedOut.length)}</summary>
            <ul aria-label={t.signedOutList} className="flex flex-col gap-2 pt-2">
              {signedOut.map((device) => row(device))}
            </ul>
          </details>
        )}
        {devices.data && (
          <details className="pointer-coarse:mt-4">
            <summary className="cursor-pointer rounded-sm text-muted-foreground outline-none focus-visible:ring-2 focus-visible:ring-ring pointer-coarse:-my-3 pointer-coarse:py-3">{t.adminHelp}</summary>
            <div className="flex flex-col gap-2 pt-2 text-muted-foreground">
              <p className="text-muted-foreground">{t.signInHelp}</p>
              {password.data !== undefined && (
                <p className="text-muted-foreground">
                  {fill(password.data.enabled ? t.passwordOn : t.passwordOff, {
                    command: <code className="whitespace-nowrap font-mono">toodo password</code>,
                  })}
                </p>
              )}
            </div>
          </details>
        )}
      </div>
      <DifferentServer />
    </section>
  );
}
