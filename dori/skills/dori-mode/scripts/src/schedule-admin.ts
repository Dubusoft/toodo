// Changes to the scheduled jobs from outside the supervisor's own pass: `dori schedule` and the Toodo web app (through the
// host, supervise-worker.ts). Each one edits sources.json, which the supervisor reads on every pass, so it applies
// without a restart.
import type { ScheduledJob, ScheduleEdit, ScheduleReply, ScheduleRequest } from "../../../../../src/lib/supervisor-schedules.ts";
import { displayZone, zoneLabel } from "./display-time.ts";
import { readSourceStatus, SourceSpecs } from "./event-sources.ts";
import { queueRunNow, scheduleRow, type ScheduleSpec } from "./schedule.ts";
import { SourceError } from "./source-types.ts";

export const findSchedule = (specs: SourceSpecs, name: string): ScheduleSpec => {
  const spec = specs.list().find((s) => s.name === name);
  if (spec?.type !== "schedule") throw new SourceError(`no schedule "${name}"`);
  return spec;
};

/** A `--command` / form value as an argv: a shell line runs with `sh -c`, `[...]` is a JSON argv array. */
const commandArgvOf = (command: string): unknown => {
  if (!command.startsWith("[")) return ["sh", "-c", command];
  try { return JSON.parse(command) as unknown; } catch { throw new SourceError("a command starting with [ must be a JSON argv array"); }
};

/** Swaps a job's spec for `patch` applied to it, from `now` on: the slots it passed before never catch up. */
const update = (specs: SourceSpecs, name: string, now: number, patch: (spec: ScheduleSpec) => Record<string, unknown>): ScheduleSpec => {
  const spec = findSchedule(specs, name);
  return specs.replace(name, { ...patch(spec), since: now }) as ScheduleSpec;
};

/** Pauses (disables) or resumes a job; resuming counts its slots from `now`, so the ones it skipped stay skipped. */
export const setSchedulePaused = (specs: SourceSpecs, name: string, paused: boolean, now: number): ScheduleSpec => {
  const spec = findSchedule(specs, name);
  if (Boolean(spec.paused) === paused) return spec;
  if (paused) return specs.replace(name, { ...spec, paused: true }) as ScheduleSpec;
  return update(specs, name, now, ({ paused: _, ...rest }) => rest);
};

/**
 * Gives a job a new description (an empty one removes it), turns `rerunInterrupted` on or off, and gives it a new cron
 * expression or interval (and time zone) counted from `now`, as far as `edit` names them. Without a new schedule the
 * job's slots stay as they were.
 */
export const editSchedule = (specs: SourceSpecs, name: string, edit: ScheduleEdit, now: number): ScheduleSpec => {
  // validateSchedule trims the description and drops an empty one.
  const edited = ({ rerunInterrupted, ...spec }: ScheduleSpec): Record<string, unknown> => ({
    ...spec, ...(edit.description !== undefined ? { description: edit.description } : {}),
    ...(edit.rerunInterrupted ?? rerunInterrupted ? { rerunInterrupted: true } : {}),
  });
  const { timing } = edit;
  if (timing === undefined) return specs.replace(name, edited(findSchedule(specs, name))) as ScheduleSpec;
  return update(specs, name, now, (spec) => {
    const { cron: _cron, everySec: _every, ...rest } = edited(spec);
    return { ...rest, ...timing, ...(edit.tz !== undefined ? { tz: edit.tz } : {}) };
  });
};

/** Every scheduled job with its next and last run, as the web app shows them. */
const scheduledJobs = (stateDir: string, now: number): ScheduledJob[] => {
  const status = readSourceStatus(stateDir)?.sources ?? {};
  return new SourceSpecs(stateDir).list().filter((spec): spec is ScheduleSpec => spec.type === "schedule").map((spec) => {
    const entry = status[spec.name];
    const row = scheduleRow(spec, entry, now);
    return {
      name: spec.name, kind: spec.kind, description: spec.description ?? null, cron: spec.cron ?? null, everySec: spec.everySec ?? null, tz: spec.tz,
      text: spec.text ?? null, command: spec.command ?? null, cwd: spec.cwd ?? null, machine: spec.machine ?? null,
      heavy: spec.heavy === true, catchUp: spec.catchUp, paused: spec.paused === true,
      ...(spec.command ? { rerunInterrupted: spec.rerunInterrupted === true } : {}),
      nextRunAt: row.nextRunAt ?? null, lastRunAt: row.lastRunAt ?? null, lastResult: row.lastResult ?? null,
      waiting: row.waiting ?? null, error: entry?.failing ? (entry.lastError ?? "failing") : null,
    };
  });
};

const apply = (stateDir: string, request: ScheduleRequest, now: number): void => {
  const specs = new SourceSpecs(stateDir);
  switch (request.op) {
    case "list": return;
    case "add": {
      const { job } = request;
      specs.add({
        name: job.name, type: "schedule", kind: job.kind, since: now,
        ...(job.description !== undefined ? { description: job.description } : {}),
        ...("cron" in job ? { cron: job.cron } : { everySec: job.everySec }),
        ...(job.tz !== undefined ? { tz: job.tz } : {}),
        ...(job.text !== undefined ? { text: job.text } : {}),
        ...(job.command !== undefined ? { command: commandArgvOf(job.command) } : {}),
        ...(job.cwd !== undefined ? { cwd: job.cwd } : {}),
        ...(job.catchUp !== undefined ? { catchUp: job.catchUp } : {}),
        ...(job.rerunInterrupted ? { rerunInterrupted: true } : {}),
      });
      return;
    }
    case "remove": findSchedule(specs, request.name); specs.remove(request.name); return;
    case "run-now": findSchedule(specs, request.name); queueRunNow(stateDir, request.name, now); return;
    case "pause": setSchedulePaused(specs, request.name, true, now); return;
    case "resume": setSchedulePaused(specs, request.name, false, now); return;
    case "edit": editSchedule(specs, request.name, request, now); return;
  }
};

/**
 * Applies one request from the web app and answers with every job and the config's `displayTimeZone`, which the panel
 * shows and picks times in; a refused one answers why and changes nothing.
 */
export const handleScheduleRequest = (stateDir: string, displayTimeZone: string, request: ScheduleRequest, now: number): ScheduleReply => {
  try {
    apply(stateDir, request, now);
    const zone = displayZone(displayTimeZone);
    return { ok: true, jobs: scheduledJobs(stateDir, now), timeZone: { name: zone, label: zoneLabel(zone, now) } };
  } catch (e) {
    return { ok: false, error: e instanceof Error ? e.message : String(e) };
  }
};
