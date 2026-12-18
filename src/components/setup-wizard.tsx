import { useState } from "react";
import { TextInput } from "@astryxdesign/core/TextInput";
import { Button } from "@/components/button";
import { AccessCard, DeviceSettings, failureText, PasswordUnencrypted, useDeviceChoice } from "@/components/server-access-shared";
import { fill, useMessages } from "@/lib/i18n";
import { detectPlatformKind } from "@/platform";
import { openUrl } from "@/web/opener";
import { setToken } from "@/web/session";
import { MIN_PASSWORD_LENGTH, setUpWithPassword, startAccountLink, type SetupState } from "@/web/setup";

/**
 * The first-run setup of a fresh server opened directly: linking it to the owner's toodo.dev account, where the owner
 * signs in and approves this machine and then signs in with that account from any device. Setting a server password
 * and signing in with it stays an optional fallback. `onSignIn` shows the sign-in screen instead, as when another
 * browser finished the setup first. A browser on another device than the server also enters the server's setup code,
 * which both ways send.
 */
export function SetupWizard({ state, onSignIn }: { state: SetupState; onSignIn: () => void }) {
  const [usePassword, setUsePassword] = useState(false);
  const [code, setCode] = useState("");
  const setupCode: SetupCode = { value: code, onChange: setCode, sent: state.code ? code.trim() : undefined };
  return usePassword ? (
    <PasswordSetup state={state} setupCode={setupCode} onBack={() => setUsePassword(false)} onSignIn={onSignIn} />
  ) : (
    <LinkAccount state={state} setupCode={setupCode} onPassword={() => setUsePassword(true)} onSignIn={onSignIn} />
  );
}

/** The setup code entered so far, and what is sent: it trimmed when the server asks this browser for it, else nothing. */
type SetupCode = { readonly value: string; readonly onChange: (value: string) => void; readonly sent: string | undefined };

/** The setup code field, shown when the server asks this browser for the code. */
function SetupCodeInput({ state, setupCode, autoFocus = false }: { state: SetupState; setupCode: SetupCode; autoFocus?: boolean }) {
  const t = useMessages().settings.setup;
  if (!state.code) return null;
  return (
    <>
      <TextInput
        label={t.setupCode}
        value={setupCode.value}
        autoComplete="off"
        hasAutoFocus={autoFocus}
        onChange={setupCode.onChange}
      />
      <p className="text-xs text-muted-foreground">{fill(t.setupCodeHint, { command: <code>toodo init</code> })}</p>
    </>
  );
}

function LinkAccount({
  state,
  setupCode,
  onPassword,
  onSignIn,
}: {
  state: SetupState;
  setupCode: SetupCode;
  onPassword: () => void;
  onSignIn: () => void;
}) {
  const m = useMessages();
  const t = m.settings.setup;
  const [opening, setOpening] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function openLink() {
    setOpening(true);
    setError(null);
    try {
      const link = await startAccountLink(state, setupCode.sent);
      if (link.kind === "claimed") onSignIn();
      else if (detectPlatformKind() === "web") window.location.assign(link.url);
      else await openUrl(link.url);
    } catch (failure) {
      setError(t.linkFailed(failureText(failure, m)));
      setOpening(false);
    }
  }

  return (
    <AccessCard title={t.title}>
      <p className="text-sm text-muted-foreground">{t.intro}</p>
      <SetupCodeInput state={state} setupCode={setupCode} />
      <Button
        changesData
        variant="primary"
        label={opening ? t.openingLink : t.useLink}
        isLoading={opening}
        isDisabled={state.link && setupCode.sent === ""}
        onClick={() => void openLink()}
      />
      {error && <p role="alert" className="text-xs text-destructive">{error}</p>}
      <details className="self-center text-center text-xs text-muted-foreground">
        <summary className="cursor-pointer py-2 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring max-md:py-3">
          {t.otherWays}
        </summary>
        <div className="flex flex-col items-center gap-1 max-md:gap-2">
          <Button size="sm" variant="ghost" className="max-md:min-h-11" label={t.usePassword} isDisabled={opening} onClick={onPassword} />
          <Button size="sm" variant="ghost" className="max-md:min-h-11" label={t.otherWay} onClick={onSignIn} />
        </div>
      </details>
    </AccessCard>
  );
}

function PasswordSetup({
  state,
  setupCode,
  onBack,
  onSignIn,
}: {
  state: SetupState;
  setupCode: SetupCode;
  onBack: () => void;
  onSignIn: () => void;
}) {
  const m = useMessages();
  const t = m.settings.setup;
  const device = useDeviceChoice();
  const [password, setPassword] = useState("");
  const [confirm, setConfirm] = useState("");
  const [problem, setProblem] = useState<"short" | "mismatch" | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const filled = password !== "" && confirm !== "" && device.label.trim() !== "" && setupCode.sent !== "";

  async function save() {
    if (saving || !filled) return;
    // Counted as the server counts it, in characters rather than UTF-16 units.
    const found = [...password].length < MIN_PASSWORD_LENGTH ? "short" : password !== confirm ? "mismatch" : null;
    setProblem(found);
    if (found !== null) return;
    setSaving(true);
    setError(null);
    try {
      const setup = await setUpWithPassword(password, device.label.trim(), device.access, setupCode.sent);
      if (setup.kind === "claimed") onSignIn();
      else setToken(setup.token);
    } catch (failure) {
      setError(failureText(failure, m));
      setSaving(false);
    }
  }

  if (!state.password) {
    return (
      <AccessCard title={t.passwordTitle}>
        <p className="text-sm text-muted-foreground">{t.passwordUnavailable}</p>
        <div className="flex items-center justify-between gap-2">
          <Button variant="ghost" label={t.back} onClick={onBack} />
          <Button variant="primary" label={t.otherWay} onClick={onSignIn} />
        </div>
      </AccessCard>
    );
  }

  const alert = problem === "short" ? t.tooShort(MIN_PASSWORD_LENGTH) : problem === "mismatch" ? t.mismatch : error;
  return (
    <AccessCard title={t.passwordTitle} onSubmit={() => void save()}>
      <p className="text-sm text-muted-foreground">{t.passwordIntro}</p>
      <PasswordUnencrypted />
      <SetupCodeInput state={state} setupCode={setupCode} autoFocus={setupCode.sent === ""} />
      <TextInput
        type="password"
        label={m.settings.serverAccess.password}
        value={password}
        autoComplete="new-password"
        hasAutoFocus={setupCode.sent !== ""}
        status={problem === "short" ? { type: "error" } : undefined}
        onChange={(value) => {
          setPassword(value);
          setProblem(null);
        }}
      />
      <TextInput
        type="password"
        label={t.confirm}
        value={confirm}
        autoComplete="new-password"
        status={problem === "mismatch" ? { type: "error" } : undefined}
        onChange={(value) => {
          setConfirm(value);
          setProblem(null);
        }}
      />
      {alert && <p role="alert" className="text-xs text-destructive">{alert}</p>}
      <p className="text-xs text-muted-foreground">{fill(t.resetLater, { command: <code>toodo password</code> })}</p>
      <DeviceSettings choice={device} />
      <div className="flex items-center justify-between gap-2">
        <Button variant="ghost" label={t.back} isDisabled={saving} onClick={onBack} />
        <Button type="submit" variant="primary" label={saving ? t.settingPassword : t.setPassword} isLoading={saving} isDisabled={!filled} />
      </div>
    </AccessCard>
  );
}
