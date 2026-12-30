import { useEffect, useState } from "react";
import { Button } from "@/components/button";
import { JobConfirm, JobFailed, lastLogLine } from "@/components/job-controls";
import type { ServerUpdateStatus, UpdateCheck } from "@/lib/bindings";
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

/** The exit code of an update that installed the new version while some work after the install failed. */
const DEGRADED = 2;

/**
 * Why an update failed, in one line of its log without the code it starts with: the line it stopped at, else the work
 * after the install its summary names as failed, else the last line.
 */
function failureReason(log: string): string {
  const stopped = /^UPDATE_(?:FAILED|STASH_CONFLICT|NOT_FAST_FORWARD)\s+(.+)$/m.exec(log);
  const summary = /^UPDATE_SUMMARY .*failed: (?!none$)(.+)$/m.exec(log);
  return (stopped ?? summary)?.[1] ?? lastLogLine(log);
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
 * Update server, then the confirm step in its place, which says why a start failed; after a failed update (`status`),
 * why it failed with a button that starts it again. The button is disabled while the update check finds the server on
 * the newest version, which also outdates a failure to install one; when a newer one is out it names it.
 * An unknown check (still loading, or failed: GitHub unreachable, a source checkout) leaves the button enabled with
 * its plain label, as the update itself asks npm or git and ends with "nothing installed" when there is nothing new.
 */
function StartUpdate({ status, check }: { status: ServerUpdateStatus; check: UpdateCheck | undefined }) {
  const t = useMessages().settings.serverUpdate;
  const upToDate = check !== undefined && check.error === null && !check.newer;
  const label = check?.newer && check.latest ? t.actionTo(`v${check.latest}`) : t.action;
  const [confirming, setConfirming] = useState(false);
  const start = useStartServerUpdate();
  const degraded = status.exitCode === DEGRADED;
  if (status.state === "failed" && (degraded || !upToDate)) {
    return (
      <JobFailed
        label={t.retry}
        reason={(degraded ? t.degraded : t.failed)(failureReason(status.log))}
        pending={start.isPending}
        error={start.error}
        onRetry={() => start.mutate()}
      />
    );
  }
  if (!confirming) {
    return <Button size="sm" variant="secondary" className="self-start max-md:min-h-11" label={label} isDisabled={upToDate} onClick={() => setConfirming(true)} />;
  }
  return (
    <JobConfirm
      label={label}
      pending={start.isPending}
      error={start.error}
      onRun={() => start.mutate(undefined, { onSuccess: () => setConfirming(false) })}
      onBack={() => setConfirming(false)}
    >
      {t.confirm}
    </JobConfirm>
  );
}

/**
 * The server's update, under its version: Update server, which has Dori's supervisor update the server after a confirm
 * step, and in its place one line on the update while it runs, also while the server restarts on the way and does not
 * answer. A finished update says so in one line until a newer version is out. A server that cannot update itself from
 * the app (no Dori supervisor, an older server, or no answer yet) shows how to update it on its computer instead, with
 * the command. It reads the update once mounted and again each time it is shown (`active`).
 */
export function ServerUpdate({ active, check }: { active: boolean; check: UpdateCheck | undefined }) {
  const t = useMessages().settings.serverUpdate;
  const update = useServerUpdate(active);
  const status = update.data;
  if (status?.supported !== true) return <UpdateElsewhere />;
  const unreachable = update.error instanceof ServerUpdateUnreachable;
  return (
    <div className="flex flex-col gap-2">
      {status.state === "succeeded" && !check?.newer && <p role="status">{isUpToDate(status.log) ? t.upToDate : t.succeeded}</p>}
      {status.state === "running" ? (
        <p role="status" className="text-muted-foreground">{unreachable ? t.reconnecting : t.updating}</p>
      ) : (
        <StartUpdate status={status} check={check} />
      )}
      {update.error && !unreachable && <p role="alert" className="break-words text-destructive">{update.error.message}</p>}
    </div>
  );
}
