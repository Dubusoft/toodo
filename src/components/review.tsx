import { useEffect, useRef, useState, type ReactNode } from "react";
import { flushSync } from "react-dom";
import { ChevronLeft, ChevronRight, Download } from "lucide-react";
import { Badge } from "@astryxdesign/core/Badge";
import type { ISODateString } from "@astryxdesign/core/Calendar";
import { DateInput } from "@astryxdesign/core/DateInput";
import { DropdownMenu, type DropdownMenuOption } from "@astryxdesign/core/DropdownMenu";
import { Selector } from "@astryxdesign/core/Selector";
import { ToggleButton, ToggleButtonGroup } from "@astryxdesign/core/ToggleButton";
import { TaskTypeBadge } from "@/components/task-type-badge";
import { Button, IconButton } from "@/components/button";
import { CollapseChevron } from "@/components/collapse";
import { EmptyState, MissingPlanMark, TaskLabels } from "@/components/task-common";
import { PullRequestLink } from "@/components/pull-request-link";
import { TaskEditForm } from "@/components/task-edit-form";
import { inputClass } from "@/components/workspace-list";
import { When } from "@/components/when";
import {
  commands,
  type ReportFormat,
  type ReviewEntry,
  type ReviewReport,
  type ReviewSnapshotId,
  type ReviewTimeZone,
  type Task,
  type TaskId,
  type Timestamp,
  type Workspace,
  type WorkspaceId,
} from "@/lib/bindings";
import {
  unwrap,
  useArchive,
  useDeleteReviewSnapshot,
  useReview,
  useReviewSnapshot,
  useReviewSnapshots,
  useReviewTimeZone,
  useSaveReviewSnapshot,
  useSetReviewTimeZone,
  useWorkspaces,
} from "@/lib/queries";
import {
  commitSubject,
  completedSections,
  durationKeys,
  filterEntries,
  formatChanges,
  formatDuration,
  formatDueRate,
  formatEstimateAccuracy,
  formatReviewDay,
  formatReviewMonth,
  formatReviews,
  lateDetails,
  noReviewFilter,
  noteLead,
  periodContaining,
  periodLabel,
  planVsActual,
  pullRequestRef,
  pullRequestStats,
  remainingEntries,
  reviewLabels,
  shiftPeriod,
  summarize,
  weekStarting,
  yearInReview,
  type PeriodKind,
  type ReviewFilter,
  type ReviewPeriod,
  type ReviewSummary,
} from "@/lib/review";
import { type MissingPlanField, missingPlan } from "@/lib/plan";
import { toneFill, toneText } from "@/lib/status-styles";
import { useI18n, useMessages } from "@/lib/i18n";
import type { Messages } from "@/locales/en";
import { activeSeconds, formatDate, formatFull, waitingSeconds, workSegments } from "@/lib/timeline";
import { cn } from "@/lib/utils";
import { platform } from "@/platform";
import { breakAtHyphens } from "@/components/break-at-hyphens";

/** Selector values for the choices the review state keeps as `null`. */
const liveReview = "live";
const allWorkspaces = "all";
const anyLabel = "any";

const periodKinds = ["week", "month", "quarter", "year", "custom"] as const satisfies readonly PeriodKind[];

/** Up to this many completed tasks make one list; more fold into sections by what they meant. */
const listedCompleted = 10;
/** The threads a section shows before its Show more button. */
const sectionThreads = 3;
/** An hour in seconds: shorter medians and task times are left out. */
const oneHour = 3600;

/**
 * Whether the page is being printed. Printing opens every fold of the recap, so the printout holds all of it; the
 * browser lays the printout out as soon as `beforeprint` returns, so the folds open synchronously.
 */
function usePrinting(): boolean {
  const [printing, setPrinting] = useState(false);
  useEffect(() => {
    const start = () => flushSync(() => setPrinting(true));
    const end = () => flushSync(() => setPrinting(false));
    window.addEventListener("beforeprint", start);
    window.addEventListener("afterprint", end);
    return () => {
      window.removeEventListener("beforeprint", start);
      window.removeEventListener("afterprint", end);
    };
  }, []);
  return printing;
}

/**
 * Report actions in one menu, so they take one button, which ends the period controls and wraps with them on a
 * phone; the live recap adds changing the time zone it is judged in after them.
 */
function ExportMenu({ items }: { items: DropdownMenuOption[] }) {
  const m = useMessages();
  return (
    <DropdownMenu
      items={items}
      alignment="end"
      menuWidth={192}
      renderTrigger={(trigger) => (
        <Button
          {...trigger}
          size="sm"
          variant="primary"
          icon={<Download />}
          label={m.review.exportMenu}
          className="max-md:min-h-11"
        />
      )}
    />
  );
}

/**
 * The form that changes the time zone reviewed periods are judged in, under the zone they are judged in now. Saving
 * or Cancel closes it. It follows the period controls, so the field is next in tab order after the menu that opens it.
 */
function TimeZoneForm({ timeZone, onClose }: { timeZone: ReviewTimeZone; onClose: () => void }) {
  const m = useMessages();
  const setTimeZone = useSetReviewTimeZone();
  const { timeZone: current, configured } = timeZone;
  const [draft, setDraft] = useState(configured ?? current);
  const [error, setError] = useState<string | null>(null);
  const zones = typeof Intl.supportedValuesOf === "function" ? Intl.supportedValuesOf("timeZone") : [];
  async function save(value: string | null) {
    setError(null);
    try {
      await setTimeZone.mutateAsync(value);
      onClose();
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : String(failure));
    }
  }
  return (
    <form
      aria-label={m.review.timeZone}
      className="flex flex-col gap-2 rounded-lg border p-3 print:hidden"
      onSubmit={(event) => {
        event.preventDefault();
        void save(draft);
      }}
    >
      <p className="break-words-keep text-xs text-muted-foreground">
        {configured === null ? m.review.serverDaysIn(current) : m.review.daysIn(current)}
      </p>
      <div className="flex flex-wrap items-center gap-2">
        <label htmlFor="review-time-zone" className="text-xs">
          {m.review.timeZoneForEveryDevice}
        </label>
        <input
          id="review-time-zone"
          list="review-time-zones"
          required
          className={cn(inputClass, "w-56")}
          value={draft}
          onChange={(event) => setDraft(event.target.value)}
        />
        <datalist id="review-time-zones">
          {zones.map((zone) => (
            <option key={zone} value={zone} />
          ))}
        </datalist>
        {/* The buttons are as tall as the field beside them, which is taller on a phone. */}
        <Button
          size="sm"
          variant="primary"
          type="submit"
          className="h-8 max-md:h-11"
          label={m.common.save}
          isDisabled={setTimeZone.isPending}
        />
        {configured !== null && (
          <Button
            size="sm"
            variant="secondary"
            className="h-8 max-md:h-11"
            label={m.review.useServerTimeZone}
            onClick={() => void save(null)}
          />
        )}
        <Button size="sm" variant="ghost" className="h-8 max-md:h-11" label={m.common.cancel} onClick={onClose} />
      </div>
      {error && (
        <span role="alert" className="text-xs text-destructive">
          {error}
        </span>
      )}
    </form>
  );
}

/** What the review shows: the live review of a period or a saved one. */
interface Shown {
  period: ReviewPeriod;
  entries: ReviewEntry[];
  /** The period as `[start, end)`, as the server judged it. */
  start: Timestamp;
  end: Timestamp;
  timeZone: string;
  /** The time durations and due dates are judged at: now, or when the review was saved. */
  now: Timestamp;
}

/** What the review shows that a caller can keep: the period, the filters, and the open saved review. */
export interface ReviewView {
  period: ReviewPeriod;
  filter: ReviewFilter;
  snapshotId: ReviewSnapshotId | null;
}

/** The task whose edit form a missing-plan mark opened, and the field it focuses. */
type PlanEdit = { id: TaskId; field: MissingPlanField };

/** What every task row of the recap shares. */
interface RecapContext {
  shown: Shown;
  /** Workspace names by ID, deleted workspaces included. */
  names: ReadonlyMap<WorkspaceId, string>;
  /** The period's noun, such as `week`, which names the commits made in it. */
  noun: string;
  /** Whether the tasks can be edited, which those of a saved review cannot. */
  editable: boolean;
  editingPlan: PlanEdit | null;
  onEditPlan: (edit: PlanEdit | null) => void;
  onShowTask?: (id: TaskId) => void;
  /** Whether the page is being printed, which opens every fold. */
  printing: boolean;
}

export function Review({
  onShowTask,
  view,
  onViewChange,
}: {
  onShowTask?: (id: TaskId) => void;
  /** The view to start from, as `onViewChange` last reported it; this week with no filter when null. */
  view?: ReviewView | null;
  onViewChange?: (view: ReviewView) => void;
}) {
  const { m, locale } = useI18n();
  const [period, setPeriod] = useState<ReviewPeriod>(
    () => view?.period ?? periodContaining("week", formatDate(Date.now() / 1000)),
  );
  const [notice, setNotice] = useState<((messages: Messages["review"]) => ReactNode) | null>(null);
  const [filter, setFilter] = useState<ReviewFilter>(view?.filter ?? noReviewFilter);
  // The task whose edit form a missing-plan mark opened, and the field it focuses.
  const [editingPlan, setEditingPlan] = useState<PlanEdit | null>(null);
  // The saved review on screen; null for the live review of `period`.
  const [snapshotId, setSnapshotId] = useState<ReviewSnapshotId | null>(view?.snapshotId ?? null);
  useEffect(() => onViewChange?.({ period, filter, snapshotId }), [period, filter, snapshotId, onViewChange]);
  // Whether Delete of the saved review on screen asks for confirmation, in place of its button.
  const [confirmingDelete, setConfirmingDelete] = useState(false);
  // Whether the form that changes the time zone is open; the Export menu of the live review opens it.
  const [editingTimeZone, setEditingTimeZone] = useState(false);
  const printing = usePrinting();
  const live = useReview(period.from, period.to);
  const timeZone = useReviewTimeZone();
  const snapshots = useReviewSnapshots();
  const snapshot = useReviewSnapshot(snapshotId);
  const saveSnapshot = useSaveReviewSnapshot();
  const deleteSnapshot = useDeleteReviewSnapshot();
  const viewing = snapshotId !== null;
  const review = viewing ? snapshot : live;
  const workspaces = useWorkspaces();
  const archive = useArchive();
  // Reviews keep the work of deleted workspaces, so they are named too; a saved review
  // names them as they were named when it was saved.
  const workspaceList: Pick<Workspace, "id" | "name">[] = viewing
    ? (snapshot.data?.workspaces ?? [])
    : [...(workspaces.data ?? []), ...(archive.data?.workspaces ?? [])];
  const names = new Map(workspaceList.map((workspace) => [workspace.id, workspace.name]));
  const shown: Shown | undefined = viewing
    ? snapshot.data && {
        period: { kind: snapshot.data.summary.period, from: snapshot.data.summary.from, to: snapshot.data.summary.to },
        entries: snapshot.data.entries,
        start: snapshot.data.summary.start,
        end: snapshot.data.summary.end,
        timeZone: snapshot.data.summary.timeZone,
        now: snapshot.data.summary.savedAt,
      }
    : live.data && {
        period,
        entries: live.data.entries,
        start: live.data.start,
        end: live.data.end,
        timeZone: live.data.timeZone,
        now: Date.now() / 1000,
      };
  const shownPeriod = shown?.period ?? period;
  const entries = shown && filterEntries(shown.entries, filter);
  const summary = shown && entries && summarize(shown.period, entries, shown.timeZone);
  // Nothing was recorded in the period, whatever the filters: there is nothing to sum up or export.
  const nothingRecorded = shown?.entries.length === 0;
  // The period has activity, but the filters let none of it through.
  const nothingMatches = !nothingRecorded && entries?.length === 0;
  const filtered = filter.workspaceId !== null || filter.label !== null;
  // The chosen label stays listed when the period has no task with it.
  const labels = reviewLabels(shown?.entries ?? []);
  if (filter.label !== null && !labels.includes(filter.label)) labels.push(filter.label);
  const scope = [
    filter.workspaceId === null
      ? m.review.acrossWorkspaces
      : m.review.inWorkspace(names.get(filter.workspaceId) ?? m.review.unnamedWorkspace(filter.workspaceId)),
    filter.label !== null && m.review.labelled(filter.label),
  ]
    .filter(Boolean)
    .join(", ");
  const noun = m.review.periodNouns[shownPeriod.kind];
  // Every fold starts closed again for another period, saved review, or filter.
  const foldKey = JSON.stringify([period, snapshotId, filter]);

  function moveTo(next: ReviewPeriod) {
    setNotice(null);
    setPeriod(next);
  }

  function openSnapshot(id: ReviewSnapshotId | null) {
    setNotice(null);
    setEditingPlan(null);
    setConfirmingDelete(false);
    setEditingTimeZone(false);
    setSnapshotId(id);
  }

  async function saveAsSnapshot() {
    try {
      const saved = await saveSnapshot.mutateAsync({
        period: period.kind,
        from: period.from,
        to: period.kind === "custom" ? period.to : null,
        workspaceId: filter.workspaceId,
        label: filter.label,
        title: null,
      });
      setNotice(() => (messages: Messages["review"]) => keepDatesWhole(messages.snapshotSaved(saved.title, saved.entryCount)));
    } catch (error) {
      setNotice(() => (messages: Messages["review"]) => messages.snapshotSaveFailed(error instanceof Error ? error.message : String(error)));
    }
  }

  async function removeSnapshot(id: ReviewSnapshotId) {
    try {
      await deleteSnapshot.mutateAsync(id);
      openSnapshot(null);
      setNotice(() => (messages: Messages["review"]) => messages.snapshotDeleted);
    } catch (error) {
      setNotice(() => (messages: Messages["review"]) => messages.snapshotDeleteFailed(error instanceof Error ? error.message : String(error)));
    }
  }

  function switchKind(kind: PeriodKind) {
    if (kind === period.kind) return;
    moveTo(kind === "custom" ? { ...period, kind } : periodContaining(kind, period.from));
  }

  // The server renders the report, as for MCP and `toodo review`, in its review time zone;
  // a saved review keeps the report rendered when it was saved.
  function renderReport(format: ReportFormat): Promise<ReviewReport> {
    if (viewing) {
      if (!snapshot.data) return Promise.reject(new Error(m.review.snapshotLoading));
      return Promise.resolve(format === "csv" ? snapshot.data.csv : snapshot.data.markdown);
    }
    return unwrap(
      commands.reviewReport({
        period: period.kind,
        date: null,
        from: period.from,
        to: period.kind === "custom" ? period.to : null,
        format,
        timeZone: null,
        workspaceId: filter.workspaceId,
        label: filter.label,
      }),
    );
  }

  async function copyMarkdown() {
    try {
      const report = renderReport("markdown");
      if (typeof ClipboardItem === "undefined") {
        await navigator.clipboard.writeText((await report).contents);
      } else {
        // Handing the clipboard a pending item keeps Safari's user-gesture check satisfied.
        const text = report.then(({ contents }) => new Blob([contents], { type: "text/plain" }));
        await navigator.clipboard.write([new ClipboardItem({ "text/plain": text })]);
      }
      setNotice(() => (messages: Messages["review"]) => messages.markdownCopied);
    } catch (error) {
      setNotice(() => (messages: Messages["review"]) => messages.copyFailed(error instanceof Error ? error.message : String(error)));
    }
  }

  async function saveAs(format: ReportFormat) {
    try {
      const report = await renderReport(format);
      // The report is for the user, not the server: the browser downloads it and the mobile app opens it in the
      // system viewer. The bare media type is what Android matches viewers on.
      await platform.saveFile(new File([report.contents], report.fileName, { type: report.mediaType }));
      setNotice(() => (messages: Messages["review"]) => messages.downloaded(report.fileName));
    } catch (error) {
      setNotice(() => (messages: Messages["review"]) => messages.exportFailed(error instanceof Error ? error.message : String(error)));
    }
  }

  return (
    <section aria-labelledby="review-heading" className="flex flex-col gap-4 print:pb-0">
      <header className="flex flex-col gap-1">
        <h2 id="review-heading" className="text-xl font-semibold tracking-tight">
          {viewing && snapshot.data ? keepDatesWhole(snapshot.data.summary.title) : m.review.periodTitles[shownPeriod.kind]}
        </h2>
        <p className="break-words-keep text-balance text-sm text-muted-foreground">
          {breakAtHyphens(m.review.workRecorded(formatReviewDay(shownPeriod.from, locale), formatReviewDay(shownPeriod.to, locale), scope))}{" "}
          {viewing && snapshot.data && (
            <span>
              {m.review.snapshotDetails(formatFull(snapshot.data.summary.savedAt, locale), snapshot.data.summary.timeZone)}
            </span>
          )}
        </p>
      </header>

      {(viewing || (snapshots.data?.length ?? 0) > 0) && (
        <div className="flex flex-wrap items-center gap-2 print:hidden">
          <Selector
            label={m.review.savedReviews}
            isLabelHidden
            size="sm"
            controlClassName="max-md:min-h-11"
            options={[
              { value: liveReview, label: m.review.liveReview },
              ...(snapshots.data ?? []).map((saved) => ({
                value: String(saved.id),
                label: saved.title,
                // The save date tells saves of one period apart, so it takes a line of its own, which a phone
                // does not cut off.
                description: m.review.savedOn(formatReviewDay(formatDate(saved.savedAt), locale)),
              })),
            ]}
            value={snapshotId === null ? liveReview : String(snapshotId)}
            onChange={(value) => openSnapshot(value === liveReview ? null : Number(value))}
          />
          {snapshotId !== null && (
            <>
              <Button
                size="sm"
                variant="secondary"
                className="max-md:min-h-11"
                label={m.review.backToLiveReview}
                onClick={() => openSnapshot(null)}
              />
              {confirmingDelete ? (
                // A saved recap keeps its tasks as they were when saved, which nothing brings back, so Delete
                // asks first.
                <div
                  role="group"
                  aria-label={m.review.deleteSavedReview}
                  className="flex flex-wrap items-center gap-2"
                  onKeyDown={(event) => {
                    if (event.key === "Escape" && !deleteSnapshot.isPending) {
                      event.preventDefault();
                      setConfirmingDelete(false);
                    }
                  }}
                >
                  <p className="break-words-keep text-xs text-muted-foreground">{m.review.deleteSavedReviewQuestion}</p>
                  <div className="flex gap-1">
                    <Button
                      changesData
                      size="sm"
                      variant="destructive"
                      className="max-md:min-h-11"
                      label={m.common.delete}
                      isDisabled={deleteSnapshot.isPending}
                      onClick={() => void removeSnapshot(snapshotId)}
                    />
                    <Button
                      size="sm"
                      variant="ghost"
                      className="max-md:min-h-11"
                      label={m.common.cancel}
                      autoFocus
                      onClick={() => setConfirmingDelete(false)}
                    />
                  </div>
                </div>
              ) : (
                <Button
                  size="sm"
                  variant="ghost"
                  className="max-md:min-h-11"
                  label={m.review.deleteSavedReview}
                  isDisabled={deleteSnapshot.isPending}
                  onClick={() => setConfirmingDelete(true)}
                />
              )}
            </>
          )}
        </div>
      )}

      {(!viewing || !nothingRecorded) && (
        <div className="flex flex-wrap items-end gap-2 print:hidden">
          {!viewing && (
            <>
              <ToggleButtonGroup
                label={m.review.period}
                size="sm"
                value={period.kind}
                onChange={(next) => typeof next === "string" && switchKind(next as PeriodKind)}
              >
                {periodKinds.map((kind) => (
                  <ToggleButton key={kind} value={kind} label={m.review.periodKinds[kind]} className="max-md:min-h-11" />
                ))}
              </ToggleButtonGroup>
              {period.kind === "week" && (
                <DateInput
                  label={m.review.weekStarting}
                  size="sm"
                  format="system_date"
                  controlClassName="max-md:min-h-11"
                  value={period.from as ISODateString}
                  onChange={(value) => value && moveTo(weekStarting(value))}
                />
              )}
              {period.kind === "custom" && (
                <>
                  <DateInput
                    label={m.review.from}
                    size="sm"
                    format="system_date"
                    controlClassName="max-md:min-h-11"
                    max={period.to as ISODateString}
                    value={period.from as ISODateString}
                    onChange={(value) => value && value <= period.to && moveTo({ ...period, from: value })}
                  />
                  <DateInput
                    label={m.review.to}
                    size="sm"
                    format="system_date"
                    controlClassName="max-md:min-h-11"
                    min={period.from as ISODateString}
                    value={period.to as ISODateString}
                    onChange={(value) => value && value >= period.from && moveTo({ ...period, to: value })}
                  />
                </>
              )}
              {period.kind !== "week" && period.kind !== "custom" && (
                // A line box as tall as the controls beside it lines the label up with them.
                <span className="text-sm font-medium leading-6 max-md:leading-11">{periodLabel(period, { m, locale })}</span>
              )}
              {/* Previous and next wrap together. */}
              <div className="flex gap-2">
                <IconButton
                  size="sm"
                  variant="secondary"
                  className="max-md:min-h-11 max-md:min-w-11"
                  icon={<ChevronLeft />}
                  label={m.review.previousPeriod(noun)}
                  tooltip={m.review.previousPeriod(noun)}
                  onClick={() => moveTo(shiftPeriod(period, -1))}
                />
                <IconButton
                  size="sm"
                  variant="secondary"
                  className="max-md:min-h-11 max-md:min-w-11"
                  icon={<ChevronRight />}
                  label={m.review.nextPeriod(noun)}
                  tooltip={m.review.nextPeriod(noun)}
                  onClick={() => moveTo(shiftPeriod(period, 1))}
                />
              </div>
              {period.kind !== "custom" && (
                <Button
                  size="sm"
                  variant="ghost"
                  className="max-md:min-h-11"
                  label={m.review.thisPeriod(noun)}
                  onClick={() => moveTo(periodContaining(period.kind, formatDate(Date.now() / 1000)))}
                />
              )}
            </>
          )}
          {/* A period with nothing recorded has nothing to export; while it loads, the menu waits disabled. */}
          {!nothingRecorded && (
            // A flex box, so no line box adds descender space under the button.
            <div className="ml-auto flex">
              <ExportMenu
                items={[
                  ...(viewing ? [] : [{ label: m.review.saveSnapshot, isDisabled: !entries, onClick: () => void saveAsSnapshot() }]),
                  { label: m.review.copyMarkdown, isDisabled: !entries, onClick: () => void copyMarkdown() },
                  { label: m.review.saveMarkdown, isDisabled: !entries, onClick: () => void saveAs("markdown") },
                  { label: m.review.saveCsv, isDisabled: !entries, onClick: () => void saveAs("csv") },
                  { label: m.review.printOrSavePdf, isDisabled: !entries, onClick: () => window.print() },
                  ...(viewing
                    ? []
                    : [
                        { type: "divider" as const },
                        {
                          label: m.review.changeTimeZone,
                          isDisabled: !entries || !timeZone.data,
                          onClick: () => setEditingTimeZone(true),
                        },
                      ]),
                ]}
              />
            </div>
          )}
        </div>
      )}
      {editingTimeZone && timeZone.data && (
        <TimeZoneForm timeZone={timeZone.data} onClose={() => setEditingTimeZone(false)} />
      )}

      <div role="group" aria-label={m.review.filters} className="flex flex-wrap items-center gap-2 print:hidden">
        <Selector
          label={m.review.workspace}
          isLabelHidden
          size="sm"
          controlClassName="max-md:min-h-11"
          options={[
            { value: allWorkspaces, label: m.review.allWorkspaces },
            ...workspaceList.map((workspace) => ({ value: String(workspace.id), label: workspace.name })),
          ]}
          value={filter.workspaceId === null ? allWorkspaces : String(filter.workspaceId)}
          onChange={(value) => setFilter({ ...filter, workspaceId: value === allWorkspaces ? null : Number(value) })}
        />
        {labels.length > 0 && (
          <Selector
            label={m.review.label}
            isLabelHidden
            size="sm"
            controlClassName="max-md:min-h-11"
            options={[
              { value: anyLabel, label: m.review.anyLabel },
              ...labels.map((label) => ({ value: `label:${label}`, label })),
            ]}
            value={filter.label === null ? anyLabel : `label:${filter.label}`}
            onChange={(value) =>
              setFilter({ ...filter, label: value === anyLabel ? null : value.slice("label:".length) })
            }
          />
        )}
        {/* When the filters match nothing, the empty state below offers clearing them instead. */}
        {filtered && !nothingMatches && (
          <Button
            size="sm"
            variant="ghost"
            className="max-md:min-h-11"
            label={m.review.clearFilters}
            onClick={() => setFilter(noReviewFilter)}
          />
        )}
      </div>

      {notice && (
        <p role="status" className="text-xs text-muted-foreground print:hidden">
          {notice(m.review)}
        </p>
      )}

      {/* Stays mounted so screen readers hear loading start and finish for each period. */}
      <p role="status" className={cn("text-sm text-muted-foreground", !review.isPending && "sr-only")}>
        {review.isPending
          ? m.review.loading
          : summary
            ? m.review.showingActivity(summary.completed + summary.remaining, noun)
            : ""}
      </p>
      {review.isError && (
        <div role="alert" className="flex flex-wrap items-center gap-2">
          <p className="text-sm text-destructive">{m.review.loadFailed(review.error.message)}</p>
          <Button
            size="sm"
            variant="secondary"
            className="max-md:min-h-11"
            label={m.common.retry}
            onClick={() => void review.refetch()}
          />
        </div>
      )}
      {nothingRecorded && (
        <EmptyState
          title={m.review.noActivity(noun)}
          hint={viewing ? m.review.savedEmptyHint : m.review.emptyHint}
          action={
            viewing ? undefined : (
              <Button
                size="sm"
                variant="secondary"
                className="max-md:min-h-11 print:hidden"
                label={m.review.showPeriodBefore(noun)}
                onClick={() => moveTo(shiftPeriod(period, -1))}
              />
            )
          }
        />
      )}
      {nothingMatches && (
        <EmptyState
          title={m.review.noMatchingActivity}
          hint={m.review.filteredEmptyHint}
          action={
            <Button
              size="sm"
              variant="secondary"
              className="max-md:min-h-11 print:hidden"
              label={m.review.clearFilters}
              onClick={() => setFilter(noReviewFilter)}
            />
          }
        />
      )}
      {shown && entries && summary && entries.length > 0 && (
        <>
          <ReviewSummaryPanel summary={summary} />
          <TimeAndPlanPanel shown={shown} entries={entries} summary={summary} />
          {shownPeriod.kind === "year" && <YearInReviewPanel entries={entries} />}
          <RecapWork
            key={foldKey}
            entries={entries}
            completed={summary.completed}
            context={{
              shown,
              names,
              noun,
              editable: !viewing,
              editingPlan,
              onEditPlan: setEditingPlan,
              onShowTask,
              printing,
            }}
          />
        </>
      )}
    </section>
  );
}

/**
 * `text` with each ISO date in a no-wrap span, so a narrow screen breaks the line between words rather than at a
 * date's hyphens.
 */
function keepDatesWhole(text: string): ReactNode {
  // `split` with a capturing group puts each date at an odd index.
  return text
    .split(/(\d{4}-\d{2}-\d{2})/)
    .map((part, index) => (index % 2 === 1 ? <span key={index} className="whitespace-nowrap">{part}</span> : part));
}

/** `formatDuration`, with no time at all as `0h` rather than `<1h`. */
function formatSpan(seconds: number, m: Messages): string {
  return seconds === 0 ? m.review.hours(0) : formatDuration(seconds, m);
}

/**
 * The time a started task took, as of the time the review is judged at: its active against waiting time when either
 * reached an hour, and its waits in the shown period. Null when it has neither, or never started.
 */
function timeOf(task: Task, { start, end, now }: Shown) {
  const active = activeSeconds(task.timeline, now);
  const waiting = waitingSeconds(task.timeline, now);
  if (active === null || waiting === null) return null;
  const spent = Math.max(active, waiting) >= oneHour ? { active, waiting } : null;
  const waits = workSegments(task.timeline).filter(
    (segment) => segment.state === "paused" && segment.start < end && (segment.end ?? now) > start,
  );
  return spent === null && waits.length === 0 ? null : { spent, waits };
}

/** A task's time as `timeOf` found it, each wait with the reason recorded when it began. */
function TaskTime({ id, time: { spent, waits }, now }: { id: TaskId; time: NonNullable<ReturnType<typeof timeOf>>; now: Timestamp }) {
  const { m, locale } = useI18n();
  return (
    <div role="group" aria-label={m.review.taskTime(id)} className="flex flex-col gap-0.5 text-xs text-muted-foreground">
      {spent && <p>{m.review.activeAndWaiting(formatSpan(spent.active, m), formatSpan(spent.waiting, m))}</p>}
      {waits.length > 0 && (
        <ul aria-label={m.review.taskWaits(id)} className="flex flex-col gap-0.5">
          {waits.map((wait) => (
            <li key={wait.start} className="break-words-keep">
              {breakAtHyphens(
                (wait.end === null ? m.review.ongoingWait : m.review.endedWait)(
                  formatSpan(Math.max((wait.end ?? now) - wait.start, 0), m),
                  formatReviewDay(formatDate(wait.start), locale),
                  wait.reason ?? m.review.noWaitReason,
                ),
              )}
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}

/**
 * The completed tasks, then the work still open. More than ten completed tasks fold into sections by what they meant,
 * each showing its first threads, and the remaining work folds away after them; fewer make one list, in the order
 * given, each with the first sentence of its note. The folds keep their state while this stays mounted.
 */
function RecapWork({ entries, completed, context }: { entries: ReviewEntry[]; completed: number; context: RecapContext }) {
  const m = useMessages();
  const sectioned = completed > listedCompleted;
  const remaining = remainingEntries(entries);
  return (
    <>
      {completed === 0 ? (
        <p className="text-sm text-muted-foreground">{m.review.nothingFinished(context.noun)}</p>
      ) : sectioned ? (
        completedSections(entries).map(({ section, tasks, threads }) => (
          <TaskSection
            key={section}
            title={m.review.sections[section]}
            count={tasks}
            foldedAt={sectionThreads}
            printing={context.printing}
            rows={threads.map(({ entry, followUps }) => (
              <TaskRow
                key={entry.task.id}
                entry={entry}
                followUps={followUps}
                lead={section === "unchanged"}
                context={context}
              />
            ))}
          />
        ))
      ) : (
        <TaskSection
          title={m.review.outcomes.completed}
          count={completed}
          printing={context.printing}
          rows={entries
            .filter(({ outcome }) => outcome === "completed")
            .map((entry) => (
              <TaskRow
                key={entry.task.id}
                entry={entry}
                lead
                badge={entry.task.resolution === "not_adopted" && <Badge className="shrink-0" label={m.review.notAdopted} />}
                context={context}
              />
            ))}
        />
      )}
      {remaining.length > 0 && (
        <TaskSection
          title={m.review.remainingWork}
          count={remaining.length}
          foldedAt={sectioned ? 0 : undefined}
          printing={context.printing}
          rows={remaining.map((entry) => (
            <TaskRow
              key={entry.task.id}
              entry={entry}
              badge={<Badge className="shrink-0" label={m.review.outcomes[entry.outcome]} />}
              context={context}
            />
          ))}
        />
      )}
    </>
  );
}

/**
 * Task rows under a heading with their count, as a region named by the heading. Folded, it lists the first `foldedAt`
 * rows and a button that lists the rest; it lists every row without `foldedAt`, and while printing.
 */
function TaskSection({
  title,
  count,
  rows,
  foldedAt,
  printing,
}: {
  title: string;
  count: number;
  rows: ReactNode[];
  foldedAt?: number;
  printing: boolean;
}) {
  const m = useMessages();
  const [expanded, setExpanded] = useState(false);
  const toggle = useRef<HTMLButtonElement>(null);
  const hidden = foldedAt === undefined ? 0 : Math.max(rows.length - foldedAt, 0);
  const listed = hidden === 0 || expanded || printing ? rows : rows.slice(0, foldedAt);
  return (
    <section aria-label={title} className="flex flex-col gap-2">
      <h3 className="text-sm font-semibold">
        {title} <span className="font-normal tabular-nums text-muted-foreground">({count})</span>
      </h3>
      {listed.length > 0 && <ul className="flex flex-col divide-y rounded-lg border">{listed}</ul>}
      {hidden > 0 && (
        <Button
          ref={toggle}
          size="sm"
          variant="ghost"
          className="self-start print:hidden max-md:min-h-11"
          icon={<CollapseChevron open={expanded} className="size-3.5 text-muted-foreground" />}
          label={expanded ? m.review.showLess : m.review.showMore(hidden)}
          aria-expanded={expanded}
          onClick={() => {
            flushSync(() => setExpanded(!expanded));
            // Folding a long list carries the button far up; it keeps focus and is brought back into view.
            if (expanded) toggle.current?.scrollIntoView?.({ block: "nearest" });
          }}
        />
      )}
    </section>
  );
}

/**
 * One task of the recap: its type, number, title (which opens it), pull request, workspace, and time on one line,
 * with toggles under it for the completed tasks that followed up on it, which open as rows nested under it, and for
 * its details. `lead` shows the first sentence of its note while the details are closed; `badge` follows the title.
 */
function TaskRow({
  entry,
  followUps = [],
  lead = false,
  badge,
  context,
}: {
  entry: ReviewEntry;
  followUps?: ReviewEntry[];
  lead?: boolean;
  badge?: ReactNode;
  context: RecapContext;
}) {
  const m = useMessages();
  const { task, at, commits, archived, pullRequest } = entry;
  const [detailsOpen, setDetailsOpen] = useState(false);
  const [followUpsOpen, setFollowUpsOpen] = useState(false);
  // Archived tasks and saved reviews cannot be edited, so only live tasks offer to add a missing plan.
  const editable = context.editable && !archived;
  const planEdit = editable && context.editingPlan?.id === task.id ? context.editingPlan : null;
  const planMissing = editable && missingPlan(task).length > 0;
  const time = timeOf(task, context.shown);
  const hasDetails =
    task.labels.length > 0 ||
    planMissing ||
    planEdit !== null ||
    Boolean(task.completionNote) ||
    time !== null ||
    commits.length > 0;
  const detailsShown = hasDetails && (detailsOpen || context.printing);
  const followUpsShown = followUps.length > 0 && (followUpsOpen || context.printing);
  const leadShown = lead && !detailsShown ? noteLead(task) : null;
  const pullRequestUrl = pullRequestRef(task);
  const workspace = context.names.get(task.workspaceId) ?? m.review.unnamedWorkspaceTitle(task.workspaceId);
  return (
    <li className="flex flex-col gap-1 px-3 py-2">
      <div className="flex min-w-0 items-center gap-2 max-md:flex-wrap">
        <TaskTypeBadge type={task.taskType} />
        <span className="shrink-0 text-xs text-muted-foreground">#{task.id}</span>
        <button
          type="button"
          aria-label={m.review.openTask(task.id, task.title)}
          title={task.title}
          onClick={() => context.onShowTask?.(task.id)}
          // A phone gives the title a line of its own, after the badges, and shows two lines of it,
          // since a touch cannot show the title tooltip. The span clamps them: WebKit does not clamp the
          // lines of a button itself.
          className="min-w-0 flex-1 text-left text-sm font-medium hover:underline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring md:truncate max-md:order-last max-md:min-h-11 max-md:basis-full"
        >
          <span className="break-words-keep max-md:line-clamp-2">{breakAtHyphens(task.title)}</span>
        </button>
        {badge}
        {archived && <Badge className="shrink-0" label={m.review.archived} />}
        {pullRequestUrl && <PullRequestLink url={pullRequestUrl} stats={pullRequest} />}
        {/* A long workspace name gives way before the title does, and the time stays whole. */}
        <span className="flex min-w-0 max-w-[30%] items-center gap-1 text-xs text-muted-foreground max-md:hidden print:flex">
          <span className="truncate" title={workspace}>
            {workspace}
          </span>{" "}
          <span className="shrink-0">
            &middot; <When at={at} />
          </span>
        </span>
      </div>
      {leadShown && (
        <p className="line-clamp-2 break-words-keep text-xs text-muted-foreground">{breakAtHyphens(leadShown)}</p>
      )}
      {(followUps.length > 0 || hasDetails) && (
        // The negative margin cancels the first button's padding, lining its chevron up with the row's text.
        <div className="-ms-3 flex flex-wrap items-center gap-x-1 print:hidden">
          {followUps.length > 0 && (
            <Button
              size="sm"
              variant="ghost"
              className="max-md:min-h-11"
              icon={<CollapseChevron open={followUpsOpen} className="size-3.5 text-muted-foreground" />}
              label={m.review.taskFollowUps(task.id, followUps.length)}
              aria-expanded={followUpsOpen}
              onClick={() => setFollowUpsOpen(!followUpsOpen)}
            >
              {m.review.followUps(followUps.length)}
            </Button>
          )}
          {hasDetails && (
            <Button
              size="sm"
              variant="ghost"
              className="max-md:min-h-11"
              icon={<CollapseChevron open={detailsOpen} className="size-3.5 text-muted-foreground" />}
              label={m.review.taskDetails(task.id)}
              aria-expanded={detailsOpen}
              onClick={() => setDetailsOpen(!detailsOpen)}
            >
              {m.review.details}
            </Button>
          )}
        </div>
      )}
      {detailsShown && (
        <div className="flex flex-col gap-1.5">
          <TaskLabels task={task} />
          {planEdit ? (
            <TaskEditForm task={task} focusPlan={planEdit.field} onDone={() => context.onEditPlan(null)} />
          ) : (
            planMissing && (
              // On a phone the mark's tap area reaches 12px above it; the margin keeps that off the toggles.
              <p className="text-xs text-muted-foreground print:hidden max-md:mt-3">
                <MissingPlanMark task={task} onEdit={(field) => context.onEditPlan({ id: task.id, field })} />
              </p>
            )
          )}
          {task.completionNote && (
            <p aria-label={m.review.completionNote(task.id)} className="whitespace-pre-line break-words-keep text-xs">
              {breakAtHyphens(task.completionNote)}
            </p>
          )}
          {time && <TaskTime id={task.id} time={time} now={context.shown.now} />}
          {commits.length > 0 && (
            <ul aria-label={m.review.taskCommits(task.id, context.noun)} className="flex flex-col gap-0.5">
              {commits.map((commit) => (
                <li key={commit.sha} className="flex gap-2 text-xs" title={commit.author}>
                  <code className="shrink-0 text-muted-foreground">{commit.sha.slice(0, 7)}</code>
                  <span className="truncate">{commitSubject(commit.message)}</span>
                </li>
              ))}
            </ul>
          )}
        </div>
      )}
      {followUpsShown && (
        // A rule down the side nests the follow-ups under this task; they reach the row's end, as its line does.
        <ul
          aria-label={m.review.taskFollowUps(task.id, followUps.length)}
          className="-me-3 ms-1 flex flex-col divide-y border-s-2"
        >
          {followUps.map((followUp) => (
            <TaskRow key={followUp.task.id} entry={followUp} context={context} />
          ))}
        </ul>
      )}
    </li>
  );
}

function YearInReviewPanel({ entries }: { entries: ReviewEntry[] }) {
  const m = useMessages();
  const year = yearInReview(entries);
  if (year === null) return null;
  return (
    <section aria-labelledby="year-in-review-heading" className="flex flex-col gap-3 rounded-lg border p-3">
      <h3 id="year-in-review-heading" className="text-sm font-semibold">
        {m.review.yearInReview}
      </h3>
      {year.pullRequests && (
        <dl className="flex flex-wrap gap-x-6 gap-y-2">
          <div className="flex flex-col">
            <dt className="text-xs text-muted-foreground">{m.review.mergedPullRequests}</dt>
            <dd className="text-lg font-semibold">{year.pullRequests.pullRequests}</dd>
          </div>
          <div className="flex flex-col">
            <dt className="text-xs text-muted-foreground">{m.review.linesChanged}</dt>
            <dd className="text-lg font-semibold">
              <span>+{year.pullRequests.additions}</span>
              <span className="text-muted-foreground"> / </span>
              <span>-{year.pullRequests.deletions}</span>
            </dd>
          </div>
          <div className="flex flex-col">
            <dt className="text-xs text-muted-foreground">{m.review.filesChanged}</dt>
            <dd className="text-lg font-semibold">{year.pullRequests.changedFiles}</dd>
          </div>
          <div className="flex flex-col">
            <dt className="text-xs text-muted-foreground">{m.review.reviews}</dt>
            <dd className="text-lg font-semibold" title={formatReviews(year.pullRequests, m)}>
              {year.pullRequests.reviews}
              <span className="ml-1 text-xs font-normal text-muted-foreground">
                {m.review.reviewedPullRequests(year.pullRequests.reviewed, year.pullRequests.pullRequests)}
              </span>
            </dd>
          </div>
        </dl>
      )}
      {year.largest.length > 0 && (
        <div className="flex flex-col gap-1">
          <h4 className="text-xs text-muted-foreground">{m.review.largestPullRequests}</h4>
          <ol aria-label={m.review.largestPullRequests} className="flex flex-col gap-1">
            {year.largest.map(({ task, pullRequest }) => (
              <li key={task.id} className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-0.5 text-sm">
                <TaskTypeBadge type={task.taskType} />
                <span className="truncate font-medium">{task.title}</span>
                <span className="ml-auto shrink-0 text-xs text-muted-foreground">{pullRequestStats(pullRequest, m)}</span>
              </li>
            ))}
          </ol>
        </div>
      )}
      {year.research.length > 0 && (
        <div className="flex flex-col gap-1">
          <h4 className="text-xs text-muted-foreground">{m.review.researchConclusions}</h4>
          <ul aria-label={m.review.researchConclusions} className="flex flex-col divide-y rounded-md border">
            {year.research.map(({ task, at, adopted }) => (
              <li key={task.id} className="flex flex-col gap-1 px-2 py-1.5">
                <div className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-0.5 text-sm">
                  <span className="truncate font-medium">{task.title}</span>
                  <Badge className="shrink-0" variant={adopted ? "green" : "neutral"} label={adopted ? m.review.adopted : m.review.notAdopted} />
                  <When className="ml-auto shrink-0 text-xs text-muted-foreground" at={at} />
                </div>
                <p aria-label={m.review.researchConclusion(task.id)} className="whitespace-pre-line break-words-keep text-xs">
                  {task.completionNote === null ? (
                    <span className="text-muted-foreground">{m.review.noConclusion}</span>
                  ) : (
                    breakAtHyphens(task.completionNote)
                  )}
                </p>
              </li>
            ))}
          </ul>
        </div>
      )}
      {year.overruns.length > 0 && (
        <div className="flex flex-col gap-1">
          <h4 className="text-xs text-muted-foreground">{m.review.largestOverruns}</h4>
          <ol aria-label={m.review.largestOverruns} className="flex flex-col gap-1">
            {year.overruns.map(({ task, estimated, actual }) => (
              <li key={task.id} className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-0.5 text-sm">
                <TaskTypeBadge type={task.taskType} />
                <span className="truncate font-medium">{task.title}</span>
                <span className="ml-auto shrink-0 text-xs text-muted-foreground">
                  {m.review.overrun(formatDuration(estimated, m), formatDuration(actual, m))}
                </span>
              </li>
            ))}
          </ol>
        </div>
      )}
    </section>
  );
}

/**
 * How long the reviewed tasks took and how they went against their plan, in only the rows that have something to say:
 * the median durations of an hour or more, estimates against active time, due dates met, and late tasks. Nothing
 * without any of them.
 */
function TimeAndPlanPanel({ shown, entries, summary }: { shown: Shown; entries: ReviewEntry[]; summary: ReviewSummary }) {
  const { m, locale } = useI18n();
  const plan = planVsActual(shown.end, entries, shown.now);
  const time = plan?.time ?? null;
  const dueDates = plan?.dueDates ?? null;
  const late = plan?.late ?? [];
  const durations = durationKeys.flatMap((key) => {
    const stat = summary[key];
    return stat !== null && stat.median >= oneHour ? [{ key, stat }] : [];
  });
  if (durations.length === 0 && time === null && dueDates === null && late.length === 0) return null;
  return (
    <section aria-labelledby="time-and-plan-heading" className="flex flex-col gap-3 rounded-lg border p-3">
      <h3 id="time-and-plan-heading" className="text-sm font-semibold">
        {m.review.timeAndPlan}
      </h3>
      {(durations.length > 0 || time || dueDates) && (
        <dl className="grid gap-x-4 gap-y-1 text-sm sm:grid-cols-[auto_1fr]">
          {durations.map(({ key, stat }) => (
            <div key={key} className="contents">
              <dt className="text-muted-foreground">{m.review.durationLabels[key]}</dt>
              <dd>{m.review.medianDuration(formatDuration(stat.median, m), stat.tasks)}</dd>
            </div>
          ))}
          {time && (
            <div className="contents">
              <dt className="text-muted-foreground">{m.review.estimateVsActive}</dt>
              <dd>{formatEstimateAccuracy(time, m)}</dd>
            </div>
          )}
          {dueDates && (
            <div className="contents">
              <dt className="text-muted-foreground">{m.review.dueDatesMet}</dt>
              <dd>{formatDueRate(dueDates, m)}</dd>
            </div>
          )}
        </dl>
      )}
      {late.length > 0 && (
        <div className="flex flex-col gap-1">
          <h4 className="text-xs text-muted-foreground">{m.review.lateTasks}</h4>
          <ul aria-label={m.review.lateTasks} className="flex flex-col gap-1">
            {late.map((lateTask) => (
              <li key={lateTask.task.id} className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-0.5 text-sm">
                <span className="flex min-w-0 max-w-full items-center gap-2">
                  <TaskTypeBadge type={lateTask.task.taskType} />
                  <span className="truncate font-medium">{lateTask.task.title}</span>
                </span>
                <span className={cn("ml-auto shrink-0 text-xs", toneText.danger)}>{lateDetails(lateTask, m, locale)}</span>
              </li>
            ))}
          </ul>
        </div>
      )}
    </section>
  );
}

/**
 * The counts above zero on one line, then the size of the merged pull requests of the completed tasks and the
 * completions per month, each when there is one; nothing when no count is above zero.
 */
function ReviewSummaryPanel({ summary }: { summary: ReviewSummary }) {
  const { m, locale } = useI18n();
  const counts = [
    { label: m.review.outcomes.completed, count: summary.completed },
    { label: m.review.notAdopted, count: summary.notAdopted },
    { label: m.review.remainingWork, count: summary.remaining },
    { label: m.review.commits, count: summary.commits },
  ].filter(({ count }) => count > 0);
  if (counts.length === 0) return null;
  // Months with nothing completed in any of them say nothing.
  const perMonth = summary.completed > 0 ? summary.completedPerMonth : null;
  const busiestMonth = Math.max(1, ...(perMonth ?? []).map(({ count }) => count));
  return (
    <section aria-label={m.review.summary} className="flex flex-col gap-2">
      <dl className="flex flex-wrap gap-x-5 gap-y-1 text-sm">
        {counts.map(({ label, count }) => (
          <div key={label} className="flex items-baseline gap-1.5">
            <dt className="text-muted-foreground">{label}</dt>
            <dd className="font-semibold tabular-nums">{count}</dd>
          </div>
        ))}
      </dl>
      {summary.changes && (
        <dl className="flex flex-wrap gap-x-1.5 text-sm">
          <dt className="text-muted-foreground">{m.review.completedPullRequestChanges}</dt>
          <dd>{formatChanges(summary.changes, m)}</dd>
        </dl>
      )}
      {perMonth && (
        <div className="flex flex-col gap-1">
          <h3 className="text-xs text-muted-foreground">{m.review.completedPerMonth}</h3>
          <ul aria-label={m.review.completedPerMonth} className="flex flex-col gap-0.5">
            {perMonth.map(({ month, count }) => (
              <li key={month} className="flex items-center gap-2 text-xs">
                <span className="w-20 shrink-0 whitespace-nowrap tabular-nums text-muted-foreground">{formatReviewMonth(month, locale)}</span>
                <span
                  aria-hidden
                  className={cn("h-2 rounded-sm", toneFill.success)}
                  style={{ width: `${(count / busiestMonth) * 60}%`, minWidth: count > 0 ? 4 : 0 }}
                />
                <span>{count}</span>
              </li>
            ))}
          </ul>
        </div>
      )}
    </section>
  );
}
