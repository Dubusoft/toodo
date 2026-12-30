import type { ReactNode } from "react";
import { breakAtHyphens } from "@/components/break-at-hyphens";
import { Button } from "@/components/button";
import { escapeCloses } from "@/components/workspace-list";
import { useMessages } from "@/lib/i18n";

/**
 * The confirm step a job that runs a command waits behind, in place of the button that asked for it: what the job will
 * do, Run and Back (focused), and why the start failed. Escape goes back too, unless the start is on its way.
 */
export function JobConfirm({ label, pending, error, onRun, onBack, children }: {
  /** The step's name: the label of the button it replaces. */
  label: string;
  pending: boolean;
  error: Error | null;
  onRun: () => void;
  onBack: () => void;
  /** What the job will do. */
  children: ReactNode;
}) {
  const t = useMessages().settings.jobs;
  return (
    <div
      role="alertdialog"
      aria-label={label}
      className="flex basis-full flex-col gap-1 rounded-md border p-2"
      onKeyDown={escapeCloses(onBack, pending)}
    >
      <p>{children}</p>
      <div className="flex gap-2">
        <Button changesData size="sm" variant="primary" label={t.run} className="pointer-coarse:min-h-11" isDisabled={pending} onClick={onRun} />
        <Button size="sm" variant="ghost" label={t.back} className="pointer-coarse:min-h-11" autoFocus onClick={onBack} />
      </div>
      {error && <p role="alert" className="break-words text-destructive">{error.message}</p>}
    </div>
  );
}

/** A failed job in place of its button: why it failed in one line (`reason`), and a button that starts it again. */
export function JobFailed({ label, reason, pending, error, onRetry }: {
  /** The retry's accessible name, which says what is tried again. */
  label: string;
  reason: string;
  pending: boolean;
  /** Why starting it again failed. */
  error: Error | null;
  onRetry: () => void;
}) {
  const t = useMessages().settings.jobs;
  return (
    <div className="flex basis-full flex-col items-start gap-2">
      <p role="alert" className="max-w-full wrap-anywhere text-destructive">{breakAtHyphens(error?.message ?? reason)}</p>
      <Button changesData size="sm" variant="secondary" className="pointer-coarse:min-h-11" label={label} isDisabled={pending} onClick={onRetry}>
        {t.retry}
      </Button>
    </div>
  );
}

/** The last thing a job's log says, which is why a failed one failed; empty when it holds only the command it ran. */
export function lastLogLine(log: string): string {
  const said = log.split("\n").map((line) => line.trim()).filter((line) => line !== "" && !line.startsWith("$ "));
  return said.at(-1) ?? "";
}
