import { useState, type FormEvent } from "react";
import { useI18n, useMessages, type Locale } from "@/lib/i18n";
import { CheckboxInput } from "@astryxdesign/core/CheckboxInput";
import { Selector } from "@astryxdesign/core/Selector";
import { TextInput } from "@astryxdesign/core/TextInput";
import { Pause, Pencil, Play, RotateCw, Trash2 } from "lucide-react";
import { Button } from "@/components/button";
import { type Action, MoreMenu } from "@/components/more-menu";
import {
  describeRecurrence,
  describeSchedule,
  parseRecurrence,
  type Recurrence,
  recurrenceCron,
  WEEK_ORDER,
  weekdayName,
} from "@/lib/schedule-recurrence";
import type {
  ScheduledJob,
  ScheduleRequest,
  ScheduleTiming,
  ScheduleTimeZone,
} from "@/lib/supervisor-schedules";
import { formatFull, formatWhen } from "@/lib/timeline";
import type { Messages } from "@/locales/en";
import { supervisorDown, useHostSupervisor } from "@/web/host-status";
import { useChangeSchedule, useScheduledJobs } from "@/web/supervisor-schedules";

const seconds = (ms: number): number => Math.floor(ms / 1000);

type ScheduleDraft = { readonly advanced: boolean; readonly recurrence: Recurrence; readonly raw: string; readonly tz: string };

const DEFAULT_HOUR = 9;
const DEFAULT_RECURRENCE: Recurrence = { kind: "daily", hour: DEFAULT_HOUR, minute: 0 };

/** A job's schedule in the form: the pickers when they can show it, else Advanced, open. */
function draftOf(job: ScheduledJob, zone: ScheduleTimeZone): ScheduleDraft {
  const recurrence = job.cron !== null && job.tz === zone.name ? parseRecurrence(job.cron) : null;
  return {
    advanced: recurrence === null,
    recurrence: recurrence ?? DEFAULT_RECURRENCE,
    raw: job.cron ?? String(job.everySec ?? ""),
    tz: job.tz,
  };
}

/** What the form saves: the pickers as cron in the display time zone, or Advanced as typed; `null` until it is complete. */
function draftTiming(draft: ScheduleDraft, zone: ScheduleTimeZone): { timing: ScheduleTiming; tz: string } | null {
  if (draft.advanced) {
    const raw = draft.raw.trim();
    if (!raw) return null;
    return { timing: /^\d+$/.test(raw) ? { everySec: Number(raw) } : { cron: raw }, tz: draft.tz.trim() || zone.name };
  }
  if (draft.recurrence.kind === "weekly" && draft.recurrence.days.length === 0) return null;
  return { timing: { cron: recurrenceCron(draft.recurrence) }, tz: zone.name };
}

/** Switches the repeat, keeping the time and the days or day already picked. */
function withKind(recurrence: Recurrence, kind: Recurrence["kind"]): Recurrence {
  const hour = recurrence.kind === "hourly" ? DEFAULT_HOUR : recurrence.hour;
  const { minute } = recurrence;
  switch (kind) {
    case "hourly":
      return { kind, minute };
    case "daily":
      return { kind, hour, minute };
    case "weekly":
      return { kind, days: recurrence.kind === "weekly" ? recurrence.days : [1], hour, minute };
    case "monthly":
      return { kind, day: recurrence.kind === "monthly" ? recurrence.day : 1, hour, minute };
  }
}

const HOURS = Array.from({ length: 24 }, (_, hour) => hour);
const DAYS = Array.from({ length: 31 }, (_, index) => index + 1);
/** Every five minutes, plus a minute a job already runs at. */
function minutes(current: number): number[] {
  const steps = Array.from({ length: 12 }, (_, index) => index * 5);
  return steps.includes(current) ? steps : [...steps, current].sort((a, b) => a - b);
}

function ScheduleFields({
  draft,
  onChange,
  zone,
  locale,
}: {
  draft: ScheduleDraft;
  onChange: (draft: ScheduleDraft) => void;
  zone: ScheduleTimeZone;
  locale: Locale;
}) {
  const m = useMessages();
  const t = m.settings.schedules;
  const recurrence = draft.recurrence;
  const set = (next: Recurrence) => onChange({ ...draft, recurrence: next });
  return (
    <div className="flex flex-col gap-2">
      {!draft.advanced && (
        <>
          <Selector
            size="sm"
            label={t.repeats}
            options={(["daily", "weekly", "hourly", "monthly"] as const).map((kind) => ({ value: kind, label: t.kinds[kind] }))}
            value={recurrence.kind}
            onChange={(value) => set(withKind(recurrence, value as Recurrence["kind"]))}
          />
          {recurrence.kind === "weekly" && (
            <fieldset className="flex flex-col gap-1">
              <legend className="text-sm font-semibold">{t.weekdays}</legend>
              <span className="flex flex-wrap gap-x-3 gap-y-1">
                {WEEK_ORDER.map((day) => (
                  <CheckboxInput
                    key={day}
                    size="sm"
                    label={weekdayName(day, locale)}
                    value={recurrence.days.includes(day)}
                    onChange={(checked) =>
                      set({ ...recurrence, days: checked ? [...recurrence.days, day].sort((a, b) => a - b) : recurrence.days.filter((d) => d !== day) })
                    }
                  />
                ))}
              </span>
              {recurrence.days.length === 0 && <span className="text-xs text-destructive">{t.pickDay}</span>}
            </fieldset>
          )}
          {recurrence.kind === "monthly" && (
            <Selector
              size="sm"
              label={t.day}
              options={DAYS.map((day) => ({ value: String(day), label: t.dayLabel(day) }))}
              value={String(recurrence.day)}
              onChange={(value) => set({ ...recurrence, day: Number(value) })}
            />
          )}
          <span className="flex flex-wrap gap-2">
            {recurrence.kind !== "hourly" && (
              <Selector
                size="sm"
                width={128}
                label={t.hour}
                options={HOURS.map((hour) => ({ value: String(hour), label: t.hourLabel(hour % 12 || 12, hour < 12 ? t.am : t.pm) }))}
                value={String(recurrence.hour)}
                onChange={(value) => set({ ...recurrence, hour: Number(value) })}
              />
            )}
            <Selector
              size="sm"
              width={112}
              label={t.minute}
              options={minutes(recurrence.minute).map((minute) => ({ value: String(minute), label: t.minuteLabel(minute) }))}
              value={String(recurrence.minute)}
              onChange={(value) => set({ ...recurrence, minute: Number(value) })}
            />
          </span>
          {/* With no day picked the sentence has nothing to name; the error above already says why. */}
          {!(recurrence.kind === "weekly" && recurrence.days.length === 0) && (
            <p role="note" className="text-xs text-muted-foreground">
              {describeRecurrence(recurrence, zone, locale)}
            </p>
          )}
        </>
      )}
      <details
        open={draft.advanced}
        onToggle={(event) => {
          const open = event.currentTarget.open;
          if (open !== draft.advanced) onChange({ ...draft, advanced: open });
        }}
      >
        <summary className="cursor-pointer rounded-sm text-xs text-muted-foreground outline-none focus-visible:ring-2 focus-visible:ring-ring pointer-coarse:-my-1.5 pointer-coarse:py-3.5">{t.advanced}</summary>
        {draft.advanced && (
          <div className="mt-2 flex flex-col gap-2">
            <TextInput size="sm" label={t.raw} hasSpellCheck={false} value={draft.raw} onChange={(raw) => onChange({ ...draft, raw })} />
            <TextInput size="sm" label={t.timeZone} hasSpellCheck={false} value={draft.tz} onChange={(tz) => onChange({ ...draft, tz })} />
          </div>
        )}
      </details>
    </div>
  );
}

/** A last result the supervisor recorded (`schedule.ts`) in words; a value this build does not know stays as recorded. */
function resultText(raw: string, t: Messages["settings"]["schedules"]): string {
  const skipped = /^skipped (\d+) missed$/.exec(raw);
  if (skipped) return t.results.skipped(Number(skipped[1]));
  if (raw === "ok" || raw === "ok (read back)") return t.results.ok;
  if (raw === "emitted") return t.results.emitted;
  if (raw === "ambiguous") return t.results.unclear;
  if (raw.startsWith("failed")) return t.results.failed;
  return raw;
}

/**
 * A waiting reason the supervisor recorded (`schedule.ts`) in words; a reason this build does not know stays as
 * recorded.
 */
function waitingText(raw: string, t: Messages["settings"]["schedules"]): string {
  const runner = /^runner (.+) offline$/.exec(raw);
  if (runner) return t.waitingRunner(runner[1]);
  if (raw === "heavy slot") return t.waitingHeavy;
  if (raw === "leftover run") return t.waitingLeftover;
  return t.waiting(raw);
}

const RELATIVE_WINDOW_SEC = 7 * 86400;

/** Scrolls an answer under a job into view as it appears, since the job may sit at the panel's bottom edge. */
const reveal = (element: HTMLElement | null) => element?.scrollIntoView?.({ block: "nearest" });

/** A moment in full; a relative time follows only within a week, past which it would just repeat the date. */
function Moment({ ms }: { ms: number }) {
  const { locale, m } = useI18n();
  const at = seconds(ms);
  const near = Math.abs(at - Date.now() / 1000) < RELATIVE_WINDOW_SEC;
  return (
    <span title={formatFull(at, locale)}>
      {formatFull(at, locale)}
      {near && (
        <>
          {" "}
          (<time dateTime={new Date(at * 1000).toISOString()} title={formatFull(at, locale)}>{formatWhen(at, undefined, locale, m)}</time>)
        </>
      )}
    </span>
  );
}

function EditJob({
  job,
  zone,
  locale,
  busy,
  saving,
  onSave,
  onCancel,
}: {
  job: ScheduledJob;
  zone: ScheduleTimeZone;
  locale: Locale;
  busy: boolean;
  saving: boolean;
  onSave: (request: ScheduleRequest) => void;
  onCancel: () => void;
}) {
  const m = useMessages();
  const t = m.settings.schedules;
  const [draft, setDraft] = useState(() => draftOf(job, zone));
  const [rerun, setRerun] = useState(job.rerunInterrupted);
  const saved = draftTiming(draft, zone);
  const [opened] = useState(saved);
  function submit(event: FormEvent) {
    event.preventDefault();
    if (saved === null) return;
    // The host keeps what is not sent. A saved schedule counts its runs from now, so one left as it was is not sent
    // with the rerun choice.
    if (rerun === undefined || rerun === job.rerunInterrupted) onSave({ op: "edit", name: job.name, timing: saved.timing, tz: saved.tz });
    else if (JSON.stringify(saved) === JSON.stringify(opened)) onSave({ op: "edit", name: job.name, rerunInterrupted: rerun });
    else onSave({ op: "edit", name: job.name, timing: saved.timing, tz: saved.tz, rerunInterrupted: rerun });
  }
  return (
    <form aria-label={t.editJob(job.name)} className="flex flex-col gap-2 rounded-md border p-2" onSubmit={submit}>
      <ScheduleFields draft={draft} onChange={setDraft} zone={zone} locale={locale} />
      {rerun !== undefined && (
        <CheckboxInput size="sm" label={t.rerunInterrupted} description={t.rerunInterruptedHint} value={rerun} onChange={(checked) => setRerun(checked)} />
      )}
      <div className="flex gap-1">
        <Button changesData size="sm" variant="primary" type="submit" className="pointer-coarse:min-h-11" label={saving ? t.saving : m.common.save} isDisabled={busy || saved === null} />
        <Button size="sm" variant="ghost" className="pointer-coarse:min-h-11" label={m.common.cancel} onClick={onCancel} isDisabled={busy} />
      </div>
    </form>
  );
}

/** One routine: when it runs and how it last went, with its actions in one More menu at its end. */
function Job({
  job,
  zone,
  locale,
  busy,
  saving,
  notice,
  error,
  change,
}: {
  job: ScheduledJob;
  zone: ScheduleTimeZone;
  locale: Locale;
  busy: boolean;
  /** This job's change is the one pending. */
  saving: boolean;
  /** What a change to this job answered, shown where the owner acted. */
  notice: string | null;
  error: Error | null;
  change: (request: ScheduleRequest, done?: () => void) => void;
}) {
  const m = useMessages();
  const t = m.settings.schedules;
  const [open, setOpen] = useState<"edit" | "remove" | null>(null);
  const when = describeSchedule(job, zone, locale);
  const actions: Action[] = [
    {
      key: "run-now", label: t.runNow, ariaLabel: t.runJob(job.name), icon: <Play />, changesData: true, disabled: busy,
      onSelect: () => change({ op: "run-now", name: job.name }),
    },
    {
      key: "pause", label: job.paused ? t.resume : t.pause, ariaLabel: job.paused ? t.resumeJob(job.name) : t.pauseJob(job.name),
      icon: job.paused ? <RotateCw /> : <Pause />, changesData: true, disabled: busy,
      onSelect: () => change({ op: job.paused ? "resume" : "pause", name: job.name }),
    },
    { key: "edit", label: m.common.edit, ariaLabel: t.editJob(job.name), icon: <Pencil />, disabled: busy, onSelect: () => setOpen("edit") },
    {
      key: "remove", label: t.remove, ariaLabel: t.removeNamed(job.name), icon: <Trash2 />, destructive: true, disabled: busy,
      onSelect: () => setOpen("remove"),
    },
  ];
  return (
    <li aria-label={t.job(job.name)} className="flex flex-col gap-1.5 py-2 first:pt-0">
      <div className="flex items-start justify-between gap-2">
        <span className="flex min-w-0 flex-wrap items-baseline gap-x-2">
          <span className="min-w-0 font-medium break-words">{job.description ?? job.name}</span>
          {job.paused && <span className="rounded bg-muted px-1.5 text-xs font-medium">{t.paused}</span>}
        </span>
        {/* On a phone its 44px touch box reaches past the title's line without growing it. */}
        <MoreMenu label={t.actionsOf(job.name)} actions={actions} variant="ghost" className="shrink-0 max-md:-my-3 max-md:-me-2" />
      </div>
      <span className="flex flex-wrap items-baseline gap-x-2 text-xs text-muted-foreground">
        <span className={when.raw ? "font-mono" : undefined}>{when.text}</span>
        {job.description !== null && <span className="font-mono break-all">{job.name}</span>}
      </span>
      <dl className="grid grid-cols-[auto_1fr] gap-x-3 gap-y-0.5 text-xs">
        <dt className="text-muted-foreground">{t.nextRun}</dt>
        <dd>
          {job.paused ? t.paused : job.waiting !== null ? waitingText(job.waiting, t) : job.nextRunAt !== null ? <Moment ms={job.nextRunAt} /> : t.none}
        </dd>
        <dt className="text-muted-foreground">{t.lastRun}</dt>
        <dd>{job.lastRunAt !== null ? <Moment ms={job.lastRunAt} /> : t.never}</dd>
        <dt className="text-muted-foreground">{t.result}</dt>
        <dd className={job.lastResult?.startsWith("failed") ? "text-destructive" : undefined} title={job.lastResult !== null ? t.resultDetail(job.lastResult) : undefined}>
          {job.lastResult !== null ? resultText(job.lastResult, t) : "-"}
        </dd>
      </dl>
      {job.error !== null && (
        <p role="alert" className="text-xs break-words text-destructive">
          {job.error}
        </p>
      )}
      {open === "edit" && (
        <EditJob
          job={job}
          zone={zone}
          locale={locale}
          busy={busy}
          saving={saving}
          onSave={(request) => change(request, () => setOpen(null))}
          onCancel={() => setOpen(null)}
        />
      )}
      {open === "remove" && (
        <div role="alertdialog" aria-label={t.confirmRemove(job.name)} className="flex flex-col gap-1 rounded-md border border-destructive/40 p-2">
          <p className="text-xs">{t.removePrompt(job.name)}</p>
          <div className="flex gap-1">
            <Button changesData size="sm" variant="destructive" className="pointer-coarse:min-h-11" label={t.removeJob} isDisabled={busy} onClick={() => change({ op: "remove", name: job.name })} />
            <Button size="sm" variant="ghost" className="pointer-coarse:min-h-11" label={m.common.cancel} onClick={() => setOpen(null)} isDisabled={busy} />
          </div>
        </div>
      )}
      {notice !== null && (
        <p ref={reveal} role="status" className="text-xs text-muted-foreground">
          {notice}
        </p>
      )}
      {error !== null && (
        <p ref={reveal} role="alert" className="text-xs break-words text-destructive">
          {error.message}
        </p>
      )}
    </li>
  );
}

/** How a routine is added: by asking Dori in the chat, with phrases to start from while there is none (`examples`). */
function AskDori({ examples, onOpenChat }: { examples: boolean; onOpenChat: () => void }) {
  const t = useMessages().settings.schedules;
  return (
    <div className="flex flex-col gap-2 rounded-md border p-3">
      <p>{t.askIntro}</p>
      {examples && (
        <ul aria-label={t.askExamplesLabel} className="list-disc pl-5 text-muted-foreground">
          {t.askExamples.map((example) => (
            <li key={example}>{example}</li>
          ))}
        </ul>
      )}
      <div>
        <Button size="sm" variant="secondary" className="pointer-coarse:min-h-11" label={t.askDori} onClick={onOpenChat} />
      </div>
    </div>
  );
}

/**
 * The Dori supervisor's scheduled jobs (`dori schedule`): each with its schedule, next and
 * last run and result. The owner adds a routine by asking Dori in the chat (`onOpenChat`
 * opens it), and on a job changes only when it runs and whether a run a restart cut short runs
 * once more, runs it now, pauses or resumes it, or removes it; what it does stays as Dori set it
 * up. The supervisor applies a change on its next pass, without a restart. Schedules read and are picked in Dori's
 * display time zone; a cron expression the pickers cannot show is edited as it is, under Advanced.
 */
export function SchedulesPanel({ active, onOpenChat }: { active: boolean; onOpenChat: () => void }) {
  const { locale, m } = useI18n();
  const t = m.settings.schedules;
  const jobs = useScheduledJobs(active);
  const mutation = useChangeSchedule();
  const down = supervisorDown(useHostSupervisor(active));
  const [notice, setNotice] = useState<{ name: string; text: string } | null>(null);

  function change(request: ScheduleRequest, done?: () => void) {
    setNotice(null);
    mutation.mutate(request, {
      onSuccess: () => {
        done?.();
        if (request.op === "run-now") setNotice({ name: request.name, text: t.queued(request.name) });
      },
    });
  }

  // While Dori is down the Agent section's status says why, so the supervisor's refusal is not repeated.
  const error = down ? null : jobs.error;
  // The job the last change was for, so its answer shows under that job.
  const acting = mutation.variables !== undefined && "name" in mutation.variables ? mutation.variables.name : null;
  const data = jobs.data;
  return (
    <section aria-label={t.title} className="flex flex-col gap-3 text-sm">
      <p className="text-muted-foreground">{t.intro}</p>
      {down && <p className="text-muted-foreground">{t.unavailable}</p>}
      {error && (
        <p role="alert" className="break-words text-destructive">
          {error.message}
        </p>
      )}
      {data === undefined ? (
        !down && !jobs.error && <p className="text-muted-foreground">{t.loading}</p>
      ) : data.jobs.length === 0 ? (
        <p className="text-muted-foreground">{t.empty}</p>
      ) : (
        <ul aria-label={t.list} className="flex flex-col divide-y">
          {data.jobs.map((job) => (
            <Job
              key={job.name}
              job={job}
              zone={data.timeZone}
              locale={locale}
              busy={mutation.isPending}
              saving={mutation.isPending && acting === job.name}
              notice={notice?.name === job.name ? notice.text : null}
              error={acting === job.name ? mutation.error : null}
              change={change}
            />
          ))}
        </ul>
      )}
      <AskDori examples={data?.jobs.length === 0} onOpenChat={onOpenChat} />
    </section>
  );
}
