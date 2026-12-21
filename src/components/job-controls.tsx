import { useEffect, useRef, type ReactNode } from "react";
import { Badge } from "@astryxdesign/core/Badge";
import { Button } from "@/components/button";
import { toneBadges } from "@/components/task-common";
import { escapeCloses } from "@/components/workspace-list";
import type { Messages } from "@/locales/en";

/** The texts of the job controls, which Settings > Work computers' catalog holds and the server's update reuses. */
type JobTexts = Pick<Messages["settings"]["machines"], "run" | "back" | "jobStates" | "exitCode" | "jobLog" | "showLog">;

/** Where a job stands; a cancelled one was stopped by hand. */
export type JobState = keyof JobTexts["jobStates"];

const JOB_VARIANTS = { running: toneBadges.info, succeeded: toneBadges.success, failed: toneBadges.danger, cancelled: toneBadges.neutral };

/**
 * The confirm step a job that runs a command waits behind, in place of the button that asked for it: what the job will
 * do, Run and Back (focused), and why the start failed. Escape goes back too, unless the start is on its way.
 */
export function JobConfirm({ label, pending, error, onRun, onBack, t, children }: {
  /** The step's name: the label of the button it replaces. */
  label: string;
  pending: boolean;
  error: Error | null;
  onRun: () => void;
  onBack: () => void;
  t: JobTexts;
  /** What the job will do. */
  children: ReactNode;
}) {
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

/**
 * A job as an item of a list of jobs: its title, where it runs (`meta`), its state with the exit code of a failure, and
 * its action (`action`, such as Stop) in one row; then what it asks or says (`children`), its log, which starts with
 * the command it ran and is folded unless the job failed, and below that why the action failed (`footer`).
 */
export function JobCard({ title, state, exitCode, log, t, meta, action, children, footer }: {
  title: string;
  state: JobState;
  exitCode: number | null;
  log: string;
  t: JobTexts;
  meta?: ReactNode;
  action?: ReactNode;
  children?: ReactNode;
  footer?: ReactNode;
}) {
  return (
    <li aria-label={title} data-state={state} className="flex flex-col gap-2 rounded-lg border p-3">
      <div className="flex flex-wrap items-center gap-2">
        <span className="font-medium">{title}</span>
        {meta}
        <Badge variant={JOB_VARIANTS[state]} label={t.jobStates[state]} />
        {exitCode !== null && state === "failed" && <span className="text-muted-foreground">{t.exitCode(exitCode)}</span>}
        {action}
      </div>
      {children}
      <JobLog log={log} label={t.jobLog(title)} summary={t.showLog} open={state === "failed"} />
      {footer}
    </li>
  );
}

/** Scrolls a job's log to its newest output, at the bottom. */
function scrollToNewest(log: HTMLPreElement | null) {
  if (log) log.scrollTop = log.scrollHeight;
}

/**
 * A job's output, nothing until there is some, folded under Log unless the job failed. The newest output is at the
 * bottom, so it is in view once the log opens and stays in view as the log grows.
 */
function JobLog({ log, label, summary, open }: { log: string; label: string; summary: string; open: boolean }) {
  const pre = useRef<HTMLPreElement>(null);
  useEffect(() => scrollToNewest(pre.current), [log]);
  if (!log) return null;
  return (
    <details
      // React sets it only as it changes: a job that fails opens the log, which otherwise stays as the owner left it.
      open={open}
      onToggle={(event) => {
        if (event.currentTarget.open) scrollToNewest(pre.current);
      }}
    >
      <summary className="cursor-pointer text-muted-foreground pointer-coarse:-my-3 pointer-coarse:py-3">{summary}</summary>
      <pre
        ref={pre}
        aria-label={label}
        className="mt-2 max-h-64 overflow-auto rounded-md bg-muted px-2 py-1.5 font-mono text-xs whitespace-pre-wrap wrap-anywhere"
      >
        {log}
      </pre>
    </details>
  );
}
