import { useEffect, useState } from "react";
import { Button } from "@/components/button";
import { JobCard, JobConfirm } from "@/components/job-controls";
import type { UpdateCheck } from "@/lib/bindings";
import { useMessages } from "@/lib/i18n";
import { platform } from "@/platform";
import { ServerUpdateUnreachable, useServerUpdate, useStartServerUpdate } from "@/web/server-update";

/** The command that updates the Toodo server, run on the computer the server runs on. */
const UPDATE_COMMAND = "toodo update";

/** How long the copy button says it copied before it offers to copy again. */
const COPIED_MS = 2_000;

/** Whether the update log says no version was installed. */
function isUpToDate(log: string) {
  return log.split("\n").some((line) => line.startsWith("UP_TO_DATE "));
}

/** The update command with a button that copies it, as the Show command disclosure holds it. */
function UpdateCommand() {
  const m = useMessages();
  const [copied, setCopied] = useState(false);
  useEffect(() => {
    if (!copied) return;
    const timer = setTimeout(() => setCopied(false), COPIED_MS);
    return () => clearTimeout(timer);
  }, [copied]);
  function copy() {
    navigator.clipboard.writeText(UPDATE_COMMAND).then(
      () => setCopied(true),
      (failure: unknown) => console.error("Failed to copy the update command", failure),
    );
  }
  return (
    <div className="flex items-center gap-2 pt-2">
      <code className="min-w-0 flex-1 select-all rounded-md bg-muted px-2 py-1 font-mono text-xs">{UPDATE_COMMAND}</code>
      {/* A page served over plain HTTP has no clipboard: there the command is selected and copied by hand. */}
      {typeof navigator.clipboard?.writeText === "function" && (
        <Button size="sm" variant="secondary" label={copied ? m.settings.copiedCommand : m.settings.copyCommand} onClick={copy} />
      )}
    </div>
  );
}

/** How the server is updated on the computer it runs on, by the app this is, with the command folded away. */
function UpdateElsewhere() {
  const m = useMessages();
  return (
    <div className="flex flex-col gap-1">
      <p className="text-muted-foreground">{m.settings.updateHow[platform.kind]}</p>
      <details>
        {/* Under a finger the folded line takes a 44px touch box without moving its neighbours; opened, the command below takes its lower part, where the Copy button's own touch band then reaches. */}
        <summary className="cursor-pointer text-muted-foreground pointer-coarse:-my-3 pointer-coarse:py-3">{m.settings.showCommand}</summary>
        <UpdateCommand />
      </details>
    </div>
  );
}

/**
 * Update server, then the confirm step in its place, which says why a start failed. The button is disabled while an
 * update runs and while the update check finds the server on the newest version; when a newer one is out it names it.
 * An unknown check (still loading, or failed: GitHub unreachable, a source checkout) leaves the button enabled with
 * its plain label, as the update itself asks npm or git and ends with "nothing installed" when there is nothing new.
 */
function StartUpdate({ running, check }: { running: boolean; check: UpdateCheck | undefined }) {
  const m = useMessages();
  const t = m.settings.serverUpdate;
  const upToDate = check !== undefined && check.error === null && !check.newer;
  const label = check?.newer && check.latest ? t.actionTo(`v${check.latest}`) : t.action;
  const [confirming, setConfirming] = useState(false);
  const start = useStartServerUpdate();
  if (!confirming) {
    return <Button size="sm" variant="secondary" className="self-start" label={label} isDisabled={running || upToDate} onClick={() => setConfirming(true)} />;
  }
  return (
    <JobConfirm
      label={label}
      pending={start.isPending}
      error={start.error}
      onRun={() => start.mutate(undefined, { onSuccess: () => setConfirming(false) })}
      onBack={() => setConfirming(false)}
      t={m.settings.machines}
    >
      {t.confirm}
    </JobConfirm>
  );
}

/**
 * The server's update, under its version: Update server, which has Dori's supervisor update the server after a confirm
 * step, disabled while an update runs or while the server's update `check` finds it on the newest version, and the
 * latest update's state and log, read until it ends while the server restarts on the way. A server that cannot update itself from the app (no Dori supervisor, an older server, or no
 * answer yet) shows how to update it on its computer instead, with the command. It reads the update once mounted and
 * again each time it is shown (`active`).
 */
export function ServerUpdate({ active, check }: { active: boolean; check: UpdateCheck | undefined }) {
  const m = useMessages();
  const t = m.settings.serverUpdate;
  const update = useServerUpdate(active);
  const status = update.data;
  if (status?.supported !== true) return <UpdateElsewhere />;
  const unreachable = update.error instanceof ServerUpdateUnreachable;
  return (
    <div className="flex flex-col gap-2">
      <StartUpdate running={status.state === "running"} check={check} />
      {status.state !== "idle" && (
        <ul>
          <JobCard
            title={status.trigger === "auto" ? t.autoJobTitle : t.jobTitle}
            state={status.state}
            exitCode={status.exitCode}
            log={status.log}
            t={m.settings.machines}
          >
            {status.state === "running" && unreachable && <p role="status" className="text-muted-foreground">{t.reconnecting}</p>}
            {status.state === "succeeded" && <p role="status">{isUpToDate(status.log) ? t.upToDate : t.succeeded}</p>}
            {status.state === "failed" && status.exitCode === 2 && <p>{t.degraded}</p>}
          </JobCard>
        </ul>
      )}
      {update.error && !unreachable && <p role="alert" className="break-words text-destructive">{update.error.message}</p>}
    </div>
  );
}
