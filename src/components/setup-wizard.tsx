import { useState } from "react";
import { TextInput } from "@astryxdesign/core/TextInput";
import { Button } from "@/components/button";
import { AccessCard, DeviceSettings, failureText, PasswordUnencrypted, useDeviceChoice } from "@/components/server-access";
import { fill, useMessages } from "@/lib/i18n";
import { toneText } from "@/lib/status-styles";
import { cn } from "@/lib/utils";
import { setToken } from "@/web/session";
import { MIN_PASSWORD_LENGTH, setUpWithPassword, startHostedSetup, type SetupState } from "@/web/setup";

/**
 * The first-run setup of a fresh server opened directly: how running it self-hosted and hosted compare, then either the
 * server password this browser sets and signs in with, or toodo.dev's sign-in, where the owner approves this machine.
 * `onSignIn` shows the sign-in screen instead, as when another browser finished the setup first. A browser on another
 * device than the server also enters the server's setup code, which both ways send.
 */
export function SetupWizard({ state, onSignIn }: { state: SetupState; onSignIn: () => void }) {
  const [selfHosted, setSelfHosted] = useState(false);
  const [code, setCode] = useState("");
  const setupCode: SetupCode = { value: code, onChange: setCode, sent: state.code ? code.trim() : undefined };
  return selfHosted ? (
    <PasswordSetup state={state} setupCode={setupCode} onBack={() => setSelfHosted(false)} onSignIn={onSignIn} />
  ) : (
    <Choice state={state} setupCode={setupCode} onSelfHosted={() => setSelfHosted(true)} onSignIn={onSignIn} />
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
      <p className="text-xs text-muted-foreground">{t.setupCodeHint}</p>
    </>
  );
}

function Choice({
  state,
  setupCode,
  onSelfHosted,
  onSignIn,
}: {
  state: SetupState;
  setupCode: SetupCode;
  onSelfHosted: () => void;
  onSignIn: () => void;
}) {
  const m = useMessages();
  const t = m.settings.setup;
  const [opening, setOpening] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function openHosted() {
    setOpening(true);
    setError(null);
    try {
      const hosted = await startHostedSetup(state, setupCode.sent);
      if (hosted.kind === "claimed") onSignIn();
      else window.location.assign(hosted.url);
    } catch (failure) {
      setError(t.hostedFailed(failureText(failure, m)));
      setOpening(false);
    }
  }

  return (
    <AccessCard title={t.title}>
      <p className="text-sm text-muted-foreground">{t.intro}</p>
      <Comparison />
      <SetupCodeInput state={state} setupCode={setupCode} />
      <div className="grid gap-2 sm:grid-cols-2">
        <Button variant="primary" label={t.useSelfHosted} isDisabled={opening} onClick={onSelfHosted} />
        <Button
          changesData
          variant="primary"
          label={opening ? t.openingHosted : t.useHosted}
          isDisabled={opening || (state.hosted && setupCode.sent === "")}
          onClick={() => void openHosted()}
        />
      </div>
      {error && <p role="alert" className="text-xs text-destructive">{error}</p>}
      <Button size="sm" variant="ghost" className="self-center" label={t.otherWay} onClick={onSignIn} />
    </AccessCard>
  );
}

/** A way's answer on a row of the comparison; `has` marks what that way offers (`true`) or lacks (`false`). */
type Answer = { readonly text: string; readonly has?: boolean };

function Comparison() {
  const t = useMessages().settings.setup;
  const yes: Answer = { text: t.yes, has: true };
  const no: Answer = { text: t.no, has: false };
  const rows: readonly (readonly [feature: string, selfHosted: Answer | null, hosted: Answer])[] = [
    [t.features.encryption, no, yes],
    [t.features.localMachines, { text: t.unlimited }, { text: t.unlimited }],
    [t.features.relayMachines, { text: t.unavailable, has: false }, { text: t.available, has: true }],
    [t.features.nativeApps, null, yes],
  ];
  return (
    <table className="w-full table-fixed border-collapse text-sm">
      <caption className="pb-2 text-left font-medium">{t.compare}</caption>
      <thead>
        <tr className="border-b">
          <td className="w-2/5" />
          {/* Under the card's keep-all, WebKit breaks a narrow "Self-hosted" inside the word rather than at its hyphen. */}
          <th scope="col" className="px-1 pb-2 text-center font-semibold break-normal">{t.selfHosted}</th>
          <th scope="col" className="px-1 pb-2 text-center font-semibold break-normal">{t.hosted}</th>
        </tr>
      </thead>
      <tbody>
        {rows.map(([feature, selfHosted, hosted]) => (
          <tr key={feature} className="border-b last:border-b-0">
            <th scope="row" className="py-2 pr-2 text-left font-normal">{feature}</th>
            <AnswerCell answer={selfHosted} />
            <AnswerCell answer={hosted} />
          </tr>
        ))}
      </tbody>
    </table>
  );
}

function AnswerCell({ answer }: { answer: Answer | null }) {
  const t = useMessages().settings.setup;
  if (answer === null) {
    return (
      <td className={cn("px-1 py-2 text-center", toneText.neutral)}>
        <span role="img" aria-label={t.no}>—</span>
      </td>
    );
  }
  return (
    <td
      className={cn(
        "px-1 py-2 text-center",
        answer.has === true && ["font-medium", toneText.success],
        answer.has === false && toneText.neutral,
      )}
    >
      {answer.text}
    </td>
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
        <Button type="submit" variant="primary" label={saving ? t.settingPassword : t.setPassword} isDisabled={saving || !filled} />
      </div>
    </AccessCard>
  );
}
