import { useState, type ReactNode } from "react";
import { LockOpen } from "lucide-react";
import { errorMessage } from "@/lib/error-messages";
import { useMessages } from "@/lib/i18n";
import { tonePanel } from "@/lib/status-styles";
import { cn } from "@/lib/utils";
import type { Messages } from "@/locales/en";
import { Selector } from "@astryxdesign/core/Selector";
import { TextInput } from "@astryxdesign/core/TextInput";
import { DEFAULT_ACCESS, guessDeviceLabel, LIFETIMES, type DeviceAccess, type DeviceScope } from "@/web/devices";

/**
 * Whether this page was opened over plain HTTP from another machine, so that its sign-in and the device token it gets
 * cross the network unencrypted. Browsers count HTTPS pages and loopback addresses (localhost, 127.0.0.1, [::1]) as
 * secure contexts, so that alone decides it.
 */
export function overPlainHttp(page: Pick<Window, "isSecureContext"> = window): boolean {
  return !page.isSecureContext;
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
              <span className="block font-medium">{t.unencrypted}</span>
              <span className="block text-xs">{t.unencryptedHelp}</span>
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
      <summary className="cursor-pointer text-muted-foreground focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring max-md:py-3">
        {t.settings}
      </summary>
      <div className="mt-2 flex flex-col gap-3">
        <TextInput
          label={t.device}
          description={t.deviceHint}
          value={choice.label}
          onChange={(value) => choice.setLabel(value.slice(0, 80))}
        />
        <div className="grid grid-cols-2 items-end gap-2 max-sm:grid-cols-1 max-sm:gap-3">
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

/** What went wrong, as these screens say it: that the server cannot be reached, a message from the catalog, or the server's own message. */
export function failureText(failure: unknown, m: Messages): string {
  if (failure instanceof TypeError) return m.settings.serverAccess.unreachable;
  return failure instanceof Error ? errorMessage(failure, m) : String(failure);
}
