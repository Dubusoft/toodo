import { useI18n, useMessages } from "@/lib/i18n";
import { en, type Messages } from "@/locales/en";
import { lazy, useSyncExternalStore, type ComponentProps, type ComponentType, type ReactNode, type Ref } from "react";
import { ChevronRight, Inbox } from "lucide-react";
import { Badge, type BadgeVariant } from "@astryxdesign/core/Badge";
import { Button } from "@/components/button";
import type { SheetNavigation } from "@/components/task-details/navigation";
import type { Task, TaskId, TaskType, WorkspaceId } from "@/lib/bindings";
import { shownStatus, type ShownStatus } from "@/lib/task-filter";
import { dueState, formatDueDate, type MissingPlanField, missingPlan, missingPlanLabel } from "@/lib/plan";
import { toneChip, toneText, type Tone } from "@/lib/status-styles";
import { formatRemaining } from "@/lib/timeline";
import { cn } from "@/lib/utils";
import { reachability, subscribeReachability } from "@/web/connection";
import { breakAtHyphens } from "@/components/break-at-hyphens";

/** A dashed placeholder for a list with nothing in it yet. */
export function EmptyState({
  title,
  hint,
  icon,
  action,
  bordered = true,
}: {
  title: string;
  hint?: string;
  icon?: ReactNode;
  action?: ReactNode;
  /** False inside a panel that has its own border, which would otherwise double. */
  bordered?: boolean;
}) {
  return (
    <div className={cn("flex flex-col items-center gap-1 px-6 py-10 text-center", bordered && "rounded-xl border border-dashed")}>
      <span aria-hidden className="mb-1 text-muted-foreground [&_svg]:size-6">
        {icon ?? <Inbox />}
      </span>
      <p className="text-sm font-medium break-words-keep">{title}</p>
      {hint && <p className="max-w-sm text-xs text-balance text-muted-foreground break-words-keep">{hint}</p>}
      {action && <div className="mt-2">{action}</div>}
    </div>
  );
}

let loadedMarkdown: typeof import("@/components/markdown").default | undefined;

/** Starts loading the Markdown renderer, so `Markdown` shows at once when it first renders. */
export const loadMarkdown = () =>
  import("@/components/markdown").then((module) => {
    loadedMarkdown = module.default;
    return module;
  });

type MarkdownProps = ComponentProps<typeof import("@/components/markdown").default>;

// When the renderer cannot be loaded, the text shows as written instead of failing the view around it.
function PlainMarkdown({ source }: MarkdownProps) {
  return <p className="whitespace-pre-line break-words-keep">{breakAtHyphens(source)}</p>;
}

const LazyMarkdown = lazy<ComponentType<MarkdownProps>>(() => loadMarkdown().catch(() => ({ default: PlainMarkdown })));

// `lazy` suspends on its first render even when the module has loaded, and React then holds the
// reveal some 300 ms after the fallback, so once loaded the renderer is drawn directly.
export function Markdown(props: ComponentProps<typeof LazyMarkdown>) {
  const Loaded = loadedMarkdown;
  return Loaded ? <Loaded {...props} /> : <LazyMarkdown {...props} />;
}

const taskTypes: TaskType[] = ["feat", "fix", "modify", "refactor", "docs", "test", "chore", "rnd"];

export function taskTypeOptions(m: Messages) {
  return taskTypes.map((value) => ({ value, label: m.tasks.types[value] }));
}

/**
 * The status of `task`, naming a planned task that can be started now "Ready", one still
 * waiting on a prerequisite "Blocked", one that was worked on before "Paused", a task that
 * waits until a time "Scheduled" with the time left, e.g. "Scheduled ~7d", and a task concluded
 * without merging "Not adopted".
 */
export function statusLabel(task: Task, byId: ReadonlyMap<TaskId, Task>, m: Messages = en): string {
  if (task.status === "done" && task.resolution === "completed") return m.tasks.completed;
  if (task.wait !== null) return m.tasks.statusWaiting(m.tasks.statuses.waiting, formatRemaining(task.wait.until, undefined, m));
  return m.tasks.statuses[shownStatus(task, byId)];
}

/** The tone of each shown status, shared by the status chips and the status filter. */
export const statusTones: Record<ShownStatus, Tone> = {
  planned: "neutral",
  ready: "attention",
  waiting: "neutral",
  paused: "neutral",
  in_progress: "progress",
  in_review: "review",
  done: "success",
  not_adopted: "neutral",
};

/**
 * The Astryx badge colour of each status tone: always a tinted palette variant. The semantic
 * variants (`info`, `success`, `warning`, `error`) are solid fills, which made those chips
 * darker than every other chip beside them.
 */
export const toneBadges: Record<Tone, BadgeVariant> = {
  neutral: "neutral",
  info: "cyan",
  progress: "blue",
  review: "purple",
  success: "green",
  attention: "yellow",
  danger: "red",
};

/** The status of `task` as a badge, as `statusLabel` names it. */
export function StatusBadge({ task, byId }: { task: Task; byId: ReadonlyMap<TaskId, Task> }) {
  const m = useMessages();
  const status = shownStatus(task, byId);
  return (
    <Badge
      variant={toneBadges[statusTones[status]]}
      label={statusLabel(task, byId, m)}
      // Not adopted is neutral like planned, outlined to tell the two apart.
      className={cn("shrink-0", status === "not_adopted" && "ring-1 ring-inset ring-muted-foreground/40")}
    />
  );
}

/** Not adopted is a valid end of research, not a failure: neutral, outlined to tell it from planned. */
const notAdoptedStyle = cn(toneChip.neutral, "ring-1 ring-inset ring-muted-foreground/40");

/** The filled chip of a shown status. */
export function shownStatusStyle(status: ShownStatus): string {
  return status === "not_adopted" ? notAdoptedStyle : toneChip[statusTones[status]];
}

/** The Complete button, in the colour of the done status it leads to; styled by `aria-disabled` while disabled. */
export const completeStyle = cn(
  shownStatusStyle("done"),
  "border-transparent not-aria-disabled:hover:bg-emerald-200 dark:not-aria-disabled:hover:bg-emerald-900 aria-disabled:bg-emerald-100 aria-disabled:opacity-60 dark:aria-disabled:bg-emerald-950",
);

export function statusStyle(task: Task, byId: ReadonlyMap<TaskId, Task>): string {
  return shownStatusStyle(shownStatus(task, byId));
}

/** What the task list needs to name tasks of other workspaces. */
export type TaskContext = {
  /** Tasks of every workspace, by ID. */
  byId: ReadonlyMap<TaskId, Task>;
  workspaceName: (id: WorkspaceId) => string;
};

/** `#id`, prefixed with the workspace name when the task belongs to another workspace than `of`. */
export function taskRef(id: TaskId, of: WorkspaceId, { byId, workspaceName }: TaskContext): string {
  const other = byId.get(id);
  return other === undefined || other.workspaceId === of ? `#${id}` : `${workspaceName(other.workspaceId)} #${id}`;
}

/**
 * A task linked to the one shown, as a list item: a button with its reference and title that
 * opens it in the sheet (disabled when the sheet cannot), then its status. `children` follow,
 * such as a button that removes the link.
 */
export function LinkedTask({
  id,
  of,
  context,
  navigation,
  openLabel,
  tooltip,
  className,
  children,
}: {
  id: TaskId;
  /** The workspace of the task shown, so references to other workspaces name theirs. */
  of: WorkspaceId;
  context: TaskContext;
  navigation?: SheetNavigation;
  /** The accessible name of the open button, from the task's reference. */
  openLabel: (ref: string) => string;
  /** Replaces the title as the button's tooltip. */
  tooltip?: string;
  className?: string;
  children?: ReactNode;
}) {
  const other = context.byId.get(id);
  const ref = taskRef(id, of, context);
  return (
    <li className={cn("inline-flex min-w-0 max-w-full items-center gap-1 max-md:gap-2", className)}>
      <Button
        size="sm"
        variant="secondary"
        label={other === undefined ? ref : `${ref} ${other.title}`}
        aria-label={openLabel(ref)}
        tooltip={tooltip ?? other?.title}
        className="min-w-0 max-w-56 tabular-nums max-md:min-h-11 max-md:max-w-none"
        isDisabled={navigation === undefined || !navigation.canOpen(id)}
        onClick={() => navigation?.open(id)}
      />
      {other !== undefined && <StatusBadge task={other} byId={context.byId} />}
      {children}
    </li>
  );
}

export function DetailField({ label, children }: { label: string; children: ReactNode }) {
  return (
    <section aria-label={label} className="flex flex-col gap-0.5 text-xs">
      <h4 className="font-medium text-muted-foreground">{label}</h4>
      {children}
    </section>
  );
}

/** A main part of the details view, its heading standing out from the text and the `DetailField` labels in it. */
export function DetailSection({ label, children }: { label: string; children: ReactNode }) {
  return (
    <section aria-label={label} className="flex flex-col gap-2 text-sm">
      <h4 className="text-sm font-semibold max-md:text-base">{label}</h4>
      {children}
    </section>
  );
}

/**
 * A record of the details view folded to one line, which names it and sums it up. What it holds stays in the page while
 * folded, so find in page reaches it and a form open in it keeps what was written.
 */
export function DetailFold({
  label,
  name = label,
  summary,
  ref,
  children,
}: {
  label: string;
  /** Its accessible name, when that says more than `label`. */
  name?: string;
  summary: ReactNode;
  /** The line itself, which takes the focus. */
  ref?: Ref<HTMLElement>;
  children: ReactNode;
}) {
  return (
    <details aria-label={name} className="group/fold text-sm">
      <summary
        ref={ref}
        className="flex min-h-9 cursor-pointer list-none items-center gap-2 rounded-sm hover:bg-muted/60 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring max-md:min-h-11 [&::-webkit-details-marker]:hidden"
      >
        <ChevronRight
          aria-hidden
          className="size-4 shrink-0 text-muted-foreground transition-transform group-open/fold:rotate-90 motion-reduce:transition-none"
        />
        <span className="shrink-0 font-semibold">{label}</span>
        <span className="min-w-0 flex-1 truncate text-right text-xs text-muted-foreground">{summary}</span>
      </summary>
      <div className="flex flex-col gap-2 pb-3 pt-1 pl-6">{children}</div>
    </details>
  );
}

/** The due date of a task, flagged when it is late or overdue. */
export function DueDate({ task }: { task: Task }) {
  const { m, locale } = useI18n();
  const state = dueState(task, Date.now() / 1000);
  const behind = state === "late" || state === "overdue";
  return (
    <span data-due-state={state ?? undefined} className={cn(behind && cn("font-medium", toneText.danger))}>
      {task.dueDate !== null && m.tasks.dueDateStatus(m.tasks.dueStates[state ?? "upcoming"], formatDueDate(task.dueDate, locale))}
    </span>
  );
}

/**
 * Names the estimate or due date a task lacks, which leaves it out of the review's plan
 * comparison; clicking it opens the edit form at the first missing field. Nothing when the
 * task has both.
 */
export function MissingPlanMark({ task, onEdit }: { task: Task; onEdit: (field: MissingPlanField) => void }) {
  const m = useMessages();
  const missing = missingPlan(task);
  const label = missingPlanLabel(missing, m);
  if (label === null) return null;
  return (
    <button
      type="button"
      aria-label={m.tasks.editPlan(task.id, label.toLowerCase())}
      title={m.tasks.missingPlanHint}
      data-missing-plan={missing.join(" ")}
      // On a phone the tap area reaches 44px through a pseudo-element, so the meta line it sits in keeps its height.
      className="relative cursor-pointer rounded-sm underline decoration-dotted underline-offset-2 hover:text-foreground focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring max-md:before:absolute max-md:before:inset-x-0 max-md:before:-inset-y-3 max-md:before:content-['']"
      onClick={() => onEdit(missing[0])}
    >
      {label}
    </button>
  );
}

/**
 * One criterion of a task. A manual one of a task that is not done is a checkbox: checking
 * asks for optional evidence before it is saved, unchecking saves right away.
 */
/** Whether the server does not answer: controls that change data at once wait meanwhile, like buttons do. */
export function useServerDown(): boolean {
  const reach = useSyncExternalStore(subscribeReachability, reachability);
  return reach === "unreachable" || reach === "retrying";
}

/** The labels of a task as chips. */
export function TaskLabels({ task, className }: { task: Task; className?: string }) {
  const m = useMessages();
  if (task.labels.length === 0) return null;
  return (
    <ul aria-label={m.tasks.taskLabels(task.id)} className={cn("flex flex-wrap gap-1", className)}>
      {task.labels.map((label) => (
        <li key={label}>
          <Badge label={label} />
        </li>
      ))}
    </ul>
  );
}
