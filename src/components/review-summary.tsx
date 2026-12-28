// The summary an agent wrote of the period the recap shows, with what asks Dori's lead for one, and the recap's
// completed tasks by the summary's topics.
import { Suspense } from "react";
import { Button } from "@/components/button";
import { CollapseChevron } from "@/components/collapse";
import { OutcomeBadge, TaskRow, type RecapContext } from "@/components/review-rows";
import { Markdown } from "@/components/task-common";
import { breakAtHyphens } from "@/components/break-at-hyphens";
import type { ReviewEntry, ReviewSummary, ReviewSummaryLine } from "@/lib/bindings";
import { useI18n, useMessages } from "@/lib/i18n";
import { entriesOf, type TopicGroup } from "@/lib/review";
import type { ReviewSummaryStatus } from "@/lib/review-summary-request";
import { formatClock, formatDay } from "@/lib/timeline";
import { cn } from "@/lib/utils";

/** Asking Dori's lead for the summary of the shown period, once Dori is set up and the status of a request is known. */
export interface SummaryAsk {
  status: ReviewSummaryStatus;
  /** From a press until the server answers it. */
  asking: boolean;
  /** Why the server refused the last request, or could not be reached. */
  error: string | null;
  ask: () => void;
}

/**
 * The summary an agent wrote of the shown period: its lines, each with a toggle that opens the tasks it rests on as
 * rows under it, then when it was written and what changed since. With `inPage` it offers writing one, or writing it
 * again; otherwise the Export menu does, and this shows only a summary and the state of a request. It never asks by
 * itself, and without `ask` (Dori not set up, or not known yet) it shows only a summary. A printout has the summary
 * right under the page's title.
 */
export function RecapSummary({
  summary,
  entries,
  inPage,
  ask,
  context,
}: {
  summary: ReviewSummary | null;
  entries: ReviewEntry[];
  inPage: boolean;
  ask: SummaryAsk | null;
  context: RecapContext;
}) {
  const { m, locale } = useI18n();
  const state = ask?.status.pending?.state ?? null;
  const offered = ask !== null && inPage && state !== "writing";
  const progress = state === "writing" ? m.review.summaryWriting : state === "failed" ? m.review.summaryFailed : null;
  // Stays mounted while a request can be made, so screen readers hear the lead start and the request fail.
  const status = ask && (
    <p role="status" className={cn("text-xs text-muted-foreground print:hidden", progress === null && "sr-only")}>
      {progress}
    </p>
  );
  const actions = (offered || ask?.error) && (
    <>
      {offered && (
        <Button
          changesData
          size="sm"
          variant={summary === null ? "secondary" : "ghost"}
          className="print:hidden max-md:min-h-11"
          label={state === "failed" ? m.common.retry : summary === null ? m.review.writeSummary : m.review.rewriteSummary}
          isDisabled={!ask.status.connected}
          isLoading={ask.asking}
          onClick={ask.ask}
        />
      )}
      {offered && (!ask.status.connected || (summary === null && state === null)) && (
        <p className="text-xs text-muted-foreground print:hidden">
          {ask.status.connected ? m.review.summaryUsesLead : m.review.summaryNeedsDori}
        </p>
      )}
      {ask?.error && (
        <p role="alert" className="text-xs text-destructive print:hidden">
          {m.review.askSummaryFailed(ask.error)}
        </p>
      )}
    </>
  );
  // What the request says and what it offers share one row, which wraps on a narrow screen.
  const row = "flex flex-wrap items-center gap-x-3 gap-y-1";
  if (summary === null) {
    return actions ? (
      <section aria-label={m.review.summary} className={row}>
        {status}
        {actions}
      </section>
    ) : (
      status
    );
  }
  const notes = [
    summary.asOf < context.shown.end
      ? m.review.writtenAsOf(formatClock(summary.asOf, locale))
      : m.review.writtenOn(formatDay(summary.writtenAt, undefined, locale)),
    summary.completedSince > 0 && m.review.completedSince(summary.completedSince),
    summary.reopenedSince > 0 && m.review.reopenedSince(summary.reopenedSince),
  ].filter((note) => note !== false);
  return (
    <section aria-labelledby="recap-summary-heading" className="flex flex-col gap-3 rounded-lg border p-3 print:-order-1">
      <h3 id="recap-summary-heading" className="text-sm font-semibold">
        {m.review.summary}
      </h3>
      <ul className="flex flex-col gap-2">
        {summary.lines.map((line, index) => (
          <SummaryLine key={index} line={line} index={index} entries={entries} context={context} />
        ))}
      </ul>
      <div className={row}>
        <p className="break-words-keep text-xs text-muted-foreground">{notes.join(" · ")}</p>
        {status}
        {actions}
      </div>
    </section>
  );
}

/**
 * A line of a summary as Markdown, ended by a toggle that opens the tasks it rests on as rows right under it. Only the
 * tasks the recap still shows count; a line that says nothing is left rests on none and has no toggle.
 */
function SummaryLine({
  line,
  index,
  entries,
  context,
}: {
  line: ReviewSummaryLine;
  index: number;
  entries: ReviewEntry[];
  context: RecapContext;
}) {
  const m = useMessages();
  const tasks = line.nothingLeft ? [] : entriesOf(line.taskIds, entries);
  const fold = `evidence:${index}`;
  const open = tasks.length > 0 && (context.folds.isOpen(fold) || context.printing);
  const name = m.review.lineEvidence(index + 1, tasks.length);
  return (
    <li className="flex flex-col gap-1.5">
      <div className="break-words-keep text-sm">
        {/* The line flows on into its toggle, so the toggle ends its last line. */}
        <Suspense fallback={breakAtHyphens(line.text)}>
          <Markdown source={line.text} className="inline text-foreground [&_p]:inline" />
        </Suspense>
        {tasks.length > 0 && (
          <>
            {" "}
            <Button
              size="sm"
              variant="ghost"
              className="-my-1 align-middle print:hidden max-md:min-h-11"
              icon={<CollapseChevron open={open} className="size-3.5 text-muted-foreground" />}
              label={name}
              aria-expanded={open}
              onClick={() => context.folds.toggle(fold)}
            >
              {m.review.evidence(tasks.length)}
            </Button>
          </>
        )}
      </div>
      {open && (
        <ul aria-label={name} className="flex flex-col divide-y rounded-lg border">
          {tasks.map((entry) => (
            <TaskRow key={entry.task.id} entry={entry} place={fold} badge={<OutcomeBadge entry={entry} />} context={context} />
          ))}
        </ul>
      )}
    </li>
  );
}

/**
 * The completed tasks by the topics of the written summary, under one heading with their count: each topic is a toggle
 * as wide as the page with its name and count, folded at first, that opens its rows in place, and the completed tasks
 * no topic has come last under "Other".
 */
export function TopicSections({ groups, context }: { groups: TopicGroup[]; context: RecapContext }) {
  const m = useMessages();
  const completed = groups.reduce((total, { entries }) => total + entries.length, 0);
  return (
    <section aria-label={m.review.outcomes.completed} className="flex flex-col gap-2">
      <h3 className="text-sm font-semibold">
        {m.review.outcomes.completed} <span className="font-normal tabular-nums text-muted-foreground">({completed})</span>
      </h3>
      {groups.map(({ name, entries }, index) => (
        <TopicFold
          key={index}
          // The tasks no topic has fold under a key no topic can take.
          fold={name === null ? "topic-other" : `topic:${name}`}
          name={name ?? m.review.otherTopic}
          entries={entries}
          context={context}
        />
      ))}
    </section>
  );
}

function TopicFold({
  fold,
  name,
  entries,
  context,
}: {
  fold: string;
  name: string;
  entries: ReviewEntry[];
  context: RecapContext;
}) {
  const open = context.folds.isOpen(fold) || context.printing;
  return (
    <section aria-label={name} className="rounded-lg border">
      <h4>
        <button
          type="button"
          aria-expanded={open}
          onClick={() => context.folds.toggle(fold)}
          className={cn(
            "flex w-full items-center gap-2 px-3 py-2 text-left text-sm font-medium hover:bg-muted focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-ring max-md:min-h-11",
            open ? "rounded-t-lg" : "rounded-lg",
          )}
        >
          <CollapseChevron open={open} className="size-3.5 text-muted-foreground print:hidden" />
          <span className="min-w-0 break-words-keep">
            {breakAtHyphens(name)} <span className="font-normal tabular-nums text-muted-foreground">({entries.length})</span>
          </span>
        </button>
      </h4>
      {open && (
        <ul className="flex flex-col divide-y border-t">
          {entries.map((entry) => (
            <TaskRow key={entry.task.id} entry={entry} place={fold} badge={<OutcomeBadge entry={entry} />} context={context} />
          ))}
        </ul>
      )}
    </section>
  );
}
