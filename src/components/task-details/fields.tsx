import type { Messages } from "@/locales/en";
import { useI18n, useMessages } from "@/lib/i18n";
import { serverText } from "@/lib/server-text";
import { Bot, X } from "lucide-react";
import { Selector, type SelectorOptionData } from "@astryxdesign/core/Selector";
import { Button, IconButton } from "@/components/button";
import type { SheetNavigation } from "./navigation";
import type { Task, TaskEvent } from "@/lib/bindings";
import {
  useAddRelation,
  useMoveTask,
  useRemoveRelation,
  useTaskRelations,
  useUpdateTask,
  useWorkspaces,
} from "@/lib/queries";
import { reachedMilestones } from "@/lib/timeline";
import { When } from "@/components/when";
import { formatEstimate } from "@/lib/plan";
import { type TaskContext, DueDate, DetailField, LinkedTask, TaskLabels, useServerDown } from "@/components/task-common";
import { PullRequestLink } from "@/components/pull-request-link";
import { openUrl } from "@/web/opener";
import { useDoriConnected } from "@/components/dori-config-panel";
import { breakAtHyphens } from "@/components/break-at-hyphens";

/** What a status change with a reason did, e.g. `Started` or `Paused`. */
function eventLabel(event: TaskEvent, m: Messages): string {
  switch (event.status) {
    case "in_progress":
      return m.details.milestones.startedAt;
    case "in_review":
      return m.details.milestones.reviewAt;
    case "done":
      return m.details.milestones.completedAt;
    case "planned":
      return event.reopened ? m.details.milestones.reopenedAt : m.details.milestones.pausedAt;
  }
}

/** Reasons an agent run wrote when it started a task: `Lane <key>`, `Autopilot <key>: <mode>`, or the older `Started Autopilot ...`. */
const runReason = /^(?:Lane \S+$|Autopilot \S+: |Started Autopilot\b)/;

function isRunReason(event: TaskEvent): boolean {
  return event.reason !== null && runReason.test(event.reason);
}

/** The status changes of `task` that were recorded with a reason, oldest first. */
function TaskReasons({ id, events }: { id: number; events: TaskEvent[] }) {
  const { locale, m } = useI18n();
  const reasons = events.filter((event) => event.reason !== null);
  if (reasons.length === 0) {
    return null;
  }
  return (
    // From md up the times, labels, and reasons line up in columns; on a phone each reason takes a line of its own.
    <ol
      aria-label={m.details.fields.reasons(id)}
      className="mt-1 flex flex-col gap-0.5 max-md:gap-2 md:grid md:grid-cols-[auto_auto_minmax(0,1fr)] md:gap-x-2"
    >
      {reasons.map((event, index) => (
        <li
          key={index}
          className="flex min-w-0 items-baseline gap-2 max-md:flex-wrap max-md:gap-y-0 md:col-span-full md:grid md:grid-cols-subgrid"
        >
          <When className="shrink-0 text-muted-foreground" at={event.at} />
          <span className="shrink-0 font-medium">{eventLabel(event, m)}</span>
          <span className="min-w-0 whitespace-pre-line break-words-keep max-md:basis-full">{breakAtHyphens(serverText(event.reason ?? "", m, locale))}</span>
        </li>
      ))}
    </ol>
  );
}

const httpUrl = /^https?:\/\//i;

/**
 * One reference of a task: a URL as a link, a known `<kind>:<value>` with its kind as a label,
 * and a `pr:<url>` as a link to the pull request that shows its number.
 */
function TaskRef({ value }: { value: string }) {
  const m = useMessages();
  if (httpUrl.test(value)) {
    const open = (event: { preventDefault: () => void }) => {
      event.preventDefault();
      openUrl(value).catch((error: unknown) => console.error(`Failed to open ${value}`, error));
    };
    return (
      <a
        href={value}
        onClick={open}
        onAuxClick={open}
        className="min-w-0 break-all rounded-sm text-primary underline underline-offset-2 hover:no-underline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring max-md:inline-flex max-md:min-h-11 max-md:items-center"
      >
        {value}
      </a>
    );
  }
  const separator = value.indexOf(":");
  const prefix = value.slice(0, separator);
  const kind = separator > 0 && (prefix === "lane" || prefix === "discord" || prefix === "pr")
    ? m.details.refKinds[prefix]
    : undefined;
  if (kind === undefined) {
    return <code className="min-w-0 wrap-anywhere">{value}</code>;
  }
  const target = value.slice(separator + 1);
  return (
    <span className="flex min-w-0 items-baseline gap-1">
      <span className="shrink-0 text-muted-foreground">{kind}</span>
      {prefix === "pr" && httpUrl.test(target) ? (
        <PullRequestLink url={target} stats={null} />
      ) : (
        <code className="min-w-0 wrap-anywhere">{target}</code>
      )}
    </span>
  );
}

/** Whether a reference opens in the browser: a URL or a `pr:<url>`. */
function isLinkRef(value: string): boolean {
  return httpUrl.test(value) || (value.startsWith("pr:") && httpUrl.test(value.slice(3)));
}

/** The references of a task that open in the browser, in the order they were added. */
export function TaskRefs({ task }: { task: Task }) {
  const m = useMessages();
  const links = task.refs.filter(isLinkRef);
  if (links.length === 0) {
    return null;
  }
  return (
    <DetailField label={m.details.fields.refs}>
      <ul aria-label={m.details.fields.refsOf(task.id)} className="flex flex-col gap-0.5">
        {links.map((value) => (
          <li key={value} className="flex min-w-0">
            <TaskRef value={value} />
          </li>
        ))}
      </ul>
    </DetailField>
  );
}

/** What is only of use to debug a task: references that are no links and the runs that started it. Collapsed. */
export function TaskTechnicalInfo({ task }: { task: Task }) {
  const m = useMessages();
  const refs = task.refs.filter((value) => !isLinkRef(value));
  const runs = task.timeline.filter(isRunReason);
  if (refs.length === 0 && runs.length === 0) {
    return null;
  }
  return (
    <details aria-label={m.details.fields.technicalOf(task.id)} className="text-xs">
      <summary className="cursor-pointer rounded-sm py-1 text-muted-foreground focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring max-md:min-h-11 max-md:py-3">
        {m.details.fields.technical}
      </summary>
      {refs.length > 0 && (
        <ul aria-label={m.details.fields.rawRefsOf(task.id)} className="mt-1 flex flex-col gap-0.5">
          {refs.map((value) => (
            <li key={value} className="flex min-w-0">
              <TaskRef value={value} />
            </li>
          ))}
        </ul>
      )}
      <TaskReasons id={task.id} events={runs} />
    </details>
  );
}

export function TaskTimeline({ task, detailed }: { task: Task; detailed: boolean }) {
  const m = useMessages();
  const milestones = reachedMilestones(task.milestones, m);
  if (milestones.length === 0) {
    return null;
  }
  if (detailed) {
    // The latest completion's reason, when it is still the completion note, shows in `CompletionNote` below instead.
    const completion = task.timeline.filter((event) => event.status === "done").at(-1);
    return (
      <DetailField label={m.details.fields.timeline}>
        <dl aria-label={m.details.fields.timelineOf(task.id)} className="grid grid-cols-[auto_1fr] gap-x-3 gap-y-0.5">
          {milestones.map(({ label, at }) => (
            <div key={label} className="contents">
              <dt className="text-muted-foreground">{label}</dt>
              <dd>
                <When at={at} />
              </dd>
            </div>
          ))}
        </dl>
        <TaskReasons
          id={task.id}
          events={task.timeline.filter(
            (event) => !isRunReason(event) && !(event === completion && event.reason === task.completionNote),
          )}
        />
      </DetailField>
    );
  }
  return (
    <p aria-label={m.details.fields.timelineOf(task.id)} className="flex flex-wrap gap-x-2 text-xs text-muted-foreground">
      {milestones.map(({ label, at }) => (
        <When key={label} at={at} prefix={`${label} `} />
      ))}
    </p>
  );
}

/**
 * An option of a picker in the sheet with its label cut short: the list grows to its longest
 * label, and a capped label keeps it inside the sheet, as in the prerequisites' picker.
 */
function cappedOption(option: SelectorOptionData) {
  return (
    <span className="block max-w-72 truncate" title={option.label}>
      {option.label}
    </span>
  );
}

/**
 * Related tasks of the details sheet: earlier work an agent or the owner linked, in any
 * workspace. Links neither block nor wait. Without links only the add control shows. Until the
 * links are read nothing shows, and a failed read shows its error in place of the add control.
 */
export function RelatedTasks({
  task,
  tasks,
  context,
  navigation,
}: {
  task: Task;
  tasks: Task[];
  context: TaskContext;
  navigation?: SheetNavigation;
}) {
  const m = useMessages();
  const relations = useTaskRelations();
  const addRelation = useAddRelation();
  const removeRelation = useRemoveRelation();
  const related = (relations.data ?? [])
    .flatMap(({ taskId, relatedId }) => (taskId === task.id ? [relatedId] : relatedId === task.id ? [taskId] : []))
    .filter((id) => context.byId.has(id));
  const candidates = tasks.filter((other) => other.id !== task.id && !related.includes(other.id));
  const groups = [...new Set([task.workspaceId, ...candidates.map((other) => other.workspaceId)])]
    .map((workspaceId) => ({ workspaceId, tasks: candidates.filter((other) => other.workspaceId === workspaceId) }))
    .filter((group) => group.tasks.length > 0);
  const serverDown = useServerDown();
  const busy = addRelation.isPending || removeRelation.isPending || serverDown;
  const failure = addRelation.error ?? removeRelation.error ?? relations.error;
  // Before the links are read, an empty group would claim there are none.
  if (relations.isPending || (related.length === 0 && groups.length === 0)) {
    return null;
  }
  // Like the prerequisites' picker, it is offered only beside known links, so it never lists a task linked already.
  const picker = relations.data !== undefined && groups.length > 0 && (
    <Selector
      label={m.details.fields.addRelated(task.id)}
      isLabelHidden
      size="sm"
      width={192}
      controlClassName="max-md:min-h-11"
      renderOption={cappedOption}
      placeholder={m.details.fields.addRelatedHint}
      // Always shows the placeholder: picking a task adds it instead of keeping a value.
      value=""
      isDisabled={busy}
      options={groups.map((group) => ({
        type: "section" as const,
        title: context.workspaceName(group.workspaceId),
        options: group.tasks.map((other) => ({ value: String(other.id), label: `#${other.id} ${other.title}` })),
      }))}
      onChange={(value) => {
        if (value) {
          addRelation.mutate({ taskId: task.id, relatedId: Number(value) });
        }
      }}
    />
  );
  const error = failure && (
    <p role="alert" className="text-xs text-destructive">
      {failure.message}
    </p>
  );
  // The label shows even before the first link, so the picker reads as part of this group.
  if (related.length === 0) {
    return (
      <DetailField label={m.details.fields.related}>
        {picker}
        {error}
      </DetailField>
    );
  }
  return (
    <DetailField label={m.details.fields.related}>
      <ul aria-label={m.details.fields.relatedOf(task.id)} className="flex flex-wrap items-center gap-1 max-md:gap-2">
        {related.map((id) => (
          <LinkedTask
            key={id}
            id={id}
            of={task.workspaceId}
            context={context}
            navigation={navigation}
            openLabel={m.details.fields.openRelated}
          >
            <IconButton
              size="sm"
              variant="ghost"
              label={m.details.fields.removeRelated(id, task.id)}
              tooltip={m.details.fields.removeRelatedHint}
              icon={<X />}
              className="max-md:min-h-11 max-md:min-w-11"
              isDisabled={busy}
              onClick={() => removeRelation.mutate({ taskId: task.id, relatedId: id })}
            />
          </LinkedTask>
        ))}
        {picker}
      </ul>
      <p className="text-xs text-muted-foreground">{m.details.fields.relatedHint}</p>
      {error}
    </DetailField>
  );
}

/**
 * Turns agent auto-start of a task on or off in one click, as `update_task` does: marking
 * records since when, clearing drops it. The other fields are sent unchanged. Shown only while
 * Dori is connected, since no agent starts the task otherwise.
 */
export function AutopilotToggle({ task }: { task: Task }) {
  const m = useMessages();
  const updateTask = useUpdateTask();
  const doriConnected = useDoriConnected();
  const toggle = () =>
    updateTask.mutate({
      status: null,
      id: task.id,
      taskType: task.taskType,
      title: task.title,
      description: task.description,
      estimate: task.estimate,
      dueDate: task.dueDate,
      autopilot: !task.autopilot,
      criteria: null,
    });
  if (doriConnected !== true) return null;
  return (
    <>
      <Button
        size="sm"
        variant={task.autopilot ? "primary" : "secondary"}
        changesData
        aria-pressed={task.autopilot}
        aria-label={m.details.fields.autopilotOf(task.id)}
        label={task.autopilot ? m.details.fields.autopilotOn : m.details.fields.autopilotOff}
        icon={<Bot aria-hidden />}
        tooltip={
          task.autopilot
            ? m.details.fields.autopilotOnHint
            : m.details.fields.autopilotOffHint
        }
        isDisabled={updateTask.isPending}
        onClick={toggle}
        className="shrink-0 max-md:min-h-11"
      />
      {updateTask.error && (
        // It renders in the row of chips: last and on a line of its own, it never splits them.
        <span role="alert" className="order-last basis-full text-xs text-destructive">
          {updateTask.error.message}
        </span>
      )}
    </>
  );
}

/**
 * The workspace of a task in the details sheet, as a picker that moves the task into another
 * live workspace. Only the workspace changes: history, notes, criteria, refs, and links stay.
 */
export function TaskWorkspace({ task }: { task: Task }) {
  const m = useMessages();
  const workspaces = useWorkspaces();
  const moveTask = useMoveTask();
  const serverDown = useServerDown();
  const live = workspaces.data ?? [];
  if (live.length < 2) {
    return null;
  }
  return (
    <>
      <span
        className="inline-flex"
        title={m.details.fields.workspaceHint}
      >
        <Selector
          label={m.details.fields.workspaceOf(task.id)}
          isLabelHidden
          size="sm"
          width={160}
          controlClassName="max-md:min-h-11"
          renderOption={cappedOption}
          value={String(task.workspaceId)}
          isDisabled={moveTask.isPending || serverDown}
          options={live.map((workspace) => ({ value: String(workspace.id), label: workspace.name }))}
          onChange={(value) => moveTask.mutate({ id: task.id, workspaceId: Number(value) })}
        />
      </span>
      {moveTask.error && (
        // It renders in the row of chips: last and on a line of its own, it never splits them.
        <span role="alert" className="order-last basis-full text-xs text-destructive">
          {moveTask.error.message}
        </span>
      )}
    </>
  );
}

/** A task's estimate and due date, the due date in red once it is missed. */
export function TaskPlan({ task }: { task: Task }) {
  const m = useMessages();
  return (
    <>
      {(task.estimate !== null || task.dueDate !== null) && (
        <p aria-label={m.details.fields.planOf(task.id)} className="flex flex-wrap gap-x-2 text-xs text-muted-foreground">
          {task.estimate !== null && <span>{m.details.fields.estimate(formatEstimate(task.estimate, m))}</span>}
          {task.dueDate !== null && <DueDate task={task} />}
        </p>
      )}
      <TaskLabels task={task} />
      <TaskRefs task={task} />
    </>
  );
}
