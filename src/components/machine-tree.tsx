import { Fragment, useState, type FormEvent, type ReactNode } from "react";
import { AlertDialog } from "@astryxdesign/core/AlertDialog";
import { Dialog, DialogHeader } from "@astryxdesign/core/Dialog";
import { Selector } from "@astryxdesign/core/Selector";
import { TextInput } from "@astryxdesign/core/TextInput";
import { Tooltip } from "@astryxdesign/core/Tooltip";
import { Bot, Laptop, Monitor, Pencil, Plus, Server, Trash2 } from "lucide-react";
import { breakAtHyphens } from "@/components/break-at-hyphens";
import { Button, IconButton } from "@/components/button";
import { DecisionFlag, decisionFill } from "@/components/chat/place-list";
import { Collapse, CollapseChevron } from "@/components/collapse";
import { useCursorTooltip } from "@/components/cursor-tooltip";
import { MoreMenu } from "@/components/more-menu";
import { laneRuns, laneStatus, LaneStatusBadge, laneStillWorks, laneTones, laneWaits } from "@/components/lane-status";
import { MachineStateIcon, onServerHost, useMachineName } from "@/components/machine-state";
import { STALE_AFTER_MS, useNow } from "@/components/supervisor-status-panel";
import { TypingDots } from "@/components/typing-dots";
import type { Task, TaskId, Workspace, WorkspaceId } from "@/lib/bindings";
import { useCloseOnBack } from "@/lib/close-on-back";
import { useCollapsedMachines } from "@/lib/collapsed-machines";
import { type Locale, useI18n, useMessages } from "@/lib/i18n";
import { HOST_MACHINE, MACHINE_NAME_LIMIT } from "@/lib/machines";
import { useNarrow } from "@/lib/narrow";
import { useChatThreads, useTasks } from "@/lib/queries";
import { toneChip, toneText } from "@/lib/status-styles";
import type { SupervisorLane, SupervisorLaneActivity, SupervisorMachine, SupervisorStatusSnapshot } from "@/lib/supervisor-status";
import { lanesAwaitingAnswer } from "@/lib/task-chats";
import { formatMessageTime } from "@/lib/timeline";
import { cn } from "@/lib/utils";
import type { Messages } from "@/locales/en";
import { useRenameMachine, useRevokeMachine, useSavedMachineNames } from "@/web/machines";
import { useSupervisorStatus } from "@/web/supervisor-status";

/** Dori's name for the runner on the host it runs on, which is the Toodo server's host. */
const SERVER_RUNNER = HOST_MACHINE;

/**
 * The icon of the machine `label`: the server's host is a server, or a laptop when this page was
 * opened on it (named Local), and every other machine a monitor.
 */
export function MachineIcon({ label, className }: { label: string; className?: string }) {
  const Icon = label !== SERVER_RUNNER ? Monitor : onServerHost(location.hostname) ? Laptop : Server;
  return <Icon aria-hidden className={cn("size-4 shrink-0 text-muted-foreground", className)} />;
}

/** One machine with its lanes, grouped by the workspace of each lane's task. */
type MachineNode = {
  readonly label: string;
  /**
   * `null` for a machine only a lane or a workspace names, which Dori has no runner for, and
   * for the server before Dori reports.
   */
  readonly machine: SupervisorMachine | null;
  /** The workspaces set to live on the machine, and those its lanes work in. */
  readonly workspaces: readonly { readonly workspace: Workspace; readonly lanes: readonly SupervisorLane[] }[];
  /** Lanes with no task, or whose task is in no workspace listed. */
  readonly loose: readonly SupervisorLane[];
};

/** The machines with their workspaces, and the workspaces of no machine. */
type MachineTreeData = {
  readonly machines: readonly MachineNode[];
  /** The workspaces with no machine set that no lane works in, in the workspace list's order. */
  readonly unassigned: readonly Workspace[];
};

/**
 * The snapshot's machines in Dori's order (the server first), then any other machine a lane runs
 * on or a workspace is set to; under each, in the workspace list's order, the workspaces set to
 * live there and those its lanes work in, each with its lanes on that machine, then the lanes of
 * no workspace. The server is always there, also when Dori never reported (`snapshot` `null`).
 * A workspace with no machine set that no lane works in is under no machine but `unassigned`.
 */
export function machineTree(
  snapshot: SupervisorStatusSnapshot | null,
  tasks: ReadonlyMap<TaskId, Task>,
  workspaces: readonly Workspace[],
): MachineTreeData {
  const machines = snapshot?.machines ?? [];
  const allLanes = snapshot?.lanes ?? [];
  const labels = machines.map((machine) => machine.label);
  for (const lane of allLanes) if (!labels.includes(lane.machine)) labels.push(lane.machine);
  for (const { machine } of workspaces) if (machine !== null && !labels.includes(machine)) labels.push(machine);
  if (!labels.includes(SERVER_RUNNER)) labels.unshift(SERVER_RUNNER);
  const workspaceOf = (lane: SupervisorLane): WorkspaceId | undefined => {
    const task = lane.task === null ? undefined : tasks.get(lane.task as TaskId);
    return workspaces.find((workspace) => workspace.id === (task?.workspaceId ?? lane.workspace))?.id;
  };
  const worked = new Set(allLanes.map(workspaceOf));
  return {
    machines: labels.map((label) => {
      const lanes = allLanes.filter((lane) => lane.machine === label);
      return {
        label,
        machine: machines.find((machine) => machine.label === label) ?? null,
        workspaces: workspaces
          .map((workspace) => ({ workspace, lanes: lanes.filter((lane) => workspaceOf(lane) === workspace.id) }))
          .filter(({ workspace, lanes }) => lanes.length > 0 || workspace.machine === label),
        loose: lanes.filter((lane) => workspaceOf(lane) === undefined),
      };
    }),
    unassigned: workspaces.filter((workspace) => workspace.machine === null && !worked.has(workspace.id)),
  };
}

/** How many of `lanes` are working, a paused one whose turn has not stopped among them. */
const workingCount = (lanes: readonly SupervisorLane[]): number =>
  lanes.filter((lane) => laneRuns(lane) || laneStillWorks(lane)).length;

/** What the app is showing: a lane's live screen, or a task's details (which a lane with that task opens). */
export type Viewing = { readonly lane: string } | { readonly task: TaskId };

/** Whether `lane` is the one `viewing` shows, by its key or by its task. */
export const isViewed = (lane: SupervisorLane, viewing: Viewing | null | undefined): boolean =>
  viewing != null && ("lane" in viewing ? lane.key === viewing.lane : lane.task === viewing.task);

/**
 * What a folded machine still shows: only the workspaces with a running lane (a lane that is not
 * closed), each with just its running lanes, and the running lanes of no workspace. A lane `keep`
 * accepts, such as the one being viewed, stays even when it is closed, with its workspace.
 */
export function collapsedView(
  node: Pick<MachineNode, "workspaces" | "loose">,
  keep: (lane: SupervisorLane) => boolean = () => false,
): Pick<MachineNode, "workspaces" | "loose"> {
  const running = (lanes: readonly SupervisorLane[]) => lanes.filter((lane) => laneStatus(lane) !== "closed" || keep(lane));
  return {
    workspaces: node.workspaces
      .map(({ workspace, lanes }) => ({ workspace, lanes: running(lanes) }))
      .filter(({ lanes }) => lanes.length > 0),
    loose: running(node.loose),
  };
}

/**
 * A machine's or a workspace's count of working lanes, a small pill in the working tone that stays
 * still, so only the working lanes under it move; nothing when none works.
 */
export function WorkingCount({ count, className }: { count: number; className?: string }) {
  const t = useMessages().app.machines;
  if (count === 0) return null;
  return (
    <Tooltip content={t.working(count)} placement="end" touchTrigger="tap" hasHoverIndication={false}>
      <span
        role="img"
        data-working-count={count}
        aria-label={t.working(count)}
        className={cn("flex h-4.5 shrink-0 items-center rounded-full px-1.5 text-[11px] font-semibold tabular-nums", toneChip[laneTones.working], className)}
      >
        {count}
      </span>
    </Tooltip>
  );
}

function MachineFacts({ machine }: { machine: SupervisorMachine | null }) {
  const t = useMessages().app.machines;
  const sample = machine?.sample;
  const facts = [
    machine !== null && machine.state !== "connected" ? t.states[machine.state] : undefined,
    ...(!sample
      ? [t.noSample]
      : [
          // Its operating system by name, or as the runner reported it when this app does not know it.
          textOf(t.os, sample.os) ?? sample.os,
          sample.load1 === undefined ? undefined : t.load(sample.load1.toFixed(1)),
          sample.memFreePct === undefined ? undefined : t.memoryFree(sample.memFreePct),
          sample.diskFreeGb === undefined ? undefined : t.diskFree(sample.diskFreeGb.toFixed(0)),
        ]),
  ].filter((fact) => fact !== undefined);
  // Each fact stays on one line with the dot that follows it, so a narrow sidebar wraps between facts, never inside
  // one, and a dot ends a line rather than starting the next. Like the rows of `MACHINE_LIST`, it starts under the
  // machine's icon.
  return (
    <p className="pr-2.5 pl-7 text-xs text-muted-foreground max-md:pl-5">
      {facts.map((fact, index) => (
        <Fragment key={index}>
          {index > 0 && " "}
          <span className="whitespace-nowrap">
            {fact}
            {index < facts.length - 1 && " ·"}
          </span>
        </Fragment>
      ))}
    </p>
  );
}

/** The lane status lines of the app's language. */
type LaneReportMessages = Messages["app"]["machines"]["laneReport"];

/** The text `key` names in `texts`, or undefined for a key it lacks. */
const textOf = (texts: Readonly<Record<string, string>>, key: string | undefined): string | undefined =>
  key !== undefined && Object.hasOwn(texts, key) ? texts[key] : undefined;

/**
 * The line a lane shows under its name, in the app's language `t`: its latest report as the status line Dori sets for
 * it (by its kind, or for a result by how the lane ended), else the report's own text, as Dori wrote it, for a kind or
 * stage this app does not know; else its last progress line.
 */
export const laneLine = (lane: Pick<SupervisorLane, "progress" | "report">, t: LaneReportMessages): string | null => {
  const report = lane.report;
  if (report === undefined) return lane.progress;
  const stage = report.kind === "result" ? report.state?.stage : undefined;
  return (stage === undefined ? textOf(t.kinds, report.kind) : textOf(t.stages, stage)) ?? report.text;
};

/**
 * The line an open lane shows in the app's language `m`: its latest report's line (`laneLine`), except for a lane that
 * does not simply work while that report is a plain progress report, whose line says it is working and so contradicts
 * its chip. That lane (`answer`: it waits on the owner's answer; or paused, objected to as not done, or claimed as
 * done) shows the prompt it waits on, else that it waits on the owner's answer; the app's line for a paused or
 * claimed lane; and what the chip of any other lane means. A lane a failed model call stopped always says so, as does
 * a paused one whose turn has not stopped (`laneStillWorks`), and one whose work is done (`laneWaits`) until when the
 * owner can write to it, at the time format of `locale`. The sidebar and the Agents card share it, so a lane reads the same in both.
 */
export const openLaneLine = (lane: SupervisorLane, answer: boolean, m: Messages, locale?: Locale): string | null => {
  const status = laneStatus(lane);
  if (!answer && laneWaits(lane)) {
    const { laneWaitsUntil, laneWaitsSoon } = m.app.machines;
    return lane.closesAt > Date.now() ? laneWaitsUntil(formatMessageTime(lane.closesAt / 1000, locale)) : laneWaitsSoon;
  }
  if (!answer && status === "working" && lane.modelStop !== undefined) return m.app.machines.modelStopHint[lane.modelStop];
  if (!answer && laneStillWorks(lane)) return m.app.machines.laneStillWorksHint;
  if (lane.report?.kind !== "progress" || (!answer && status === "working")) {
    return laneLine(lane, m.app.machines.laneReport);
  }
  if (answer) return lane.question?.text ?? m.app.agents.answerLine;
  if (status === "paused") return m.app.machines.laneReport.stages.paused;
  if (status === "done-claimed") return m.app.machines.laneReport.stages.claimed;
  return m.app.machines.laneStatusHint[status];
};

/**
 * The line a working lane shows for the newest item of its conversation (`SupervisorLane.activity`), in the app's
 * language `m`, with the labels the chat gives the agent's activity: the item's own words as its runner kept them,
 * never translated, alone for a reply or command run and after its kind's label for a tool call or thinking
 * (`Reading files · ...`); without words, the label with the to-do step the lane marked under way, as the chat's typing
 * line shows it, or the label alone. A kind this app does not know reads as working. The chat's typing line
 * (`TypingMessage`) uses it too, for the lead's `ChatActivity`, whose `step` is null when it has none.
 */
export const activityLine = (
  activity: Omit<SupervisorLaneActivity, "step" | "at"> & { readonly step?: string | null; readonly at?: number },
  m: Messages,
): string => {
  const label = textOf(m.chat.activity, activity.doing) ?? m.chat.activity.working;
  if (activity.text !== undefined) {
    return activity.doing === "writing" || activity.doing === "running"
      ? activity.text
      : m.chat.activityStep(label, activity.text);
  }
  return activity.step == null ? label : m.chat.activityStep(label, activity.step);
};

/**
 * One lane: its task number and title, cut to one line, and its status chip. A working lane shows the chat's typing
 * dots in place of its chip, with a line under it that says what it is doing (`activityLine`), else its latest
 * report's line, so it is the one thing in the list that moves while every other lane stays still. A lane that waits
 * on the owner's answer shows, in place of either, the chat's mark of a decision waiting on the owner, and its name as
 * strongly as a working lane; it keeps its report's line, as does a lane that reported a block, since that line says
 * so. Its tooltip shows the whole task title and the line. A lane that waits on the answer, is paused, objected to as
 * not done, or claimed as done shows the same line as its Agents card (`openLaneLine`), not that it is working.
 */
function LaneItem({ lane, taskTitle, viewed, needsAnswer, onShowLane }: {
  lane: SupervisorLane;
  /** The title of the lane's task, undefined while it loads or for a lane with no task. */
  taskTitle: string | undefined;
  viewed: boolean;
  needsAnswer: boolean;
  onShowLane: (lane: SupervisorLane) => void;
}) {
  const { locale, m } = useI18n();
  const t = m.app.machines;
  const working = laneRuns(lane);
  const activity = working && !needsAnswer && lane.report?.kind !== "blocked" ? lane.activity : undefined;
  // A lane is named by its task, one opened in a workspace without a task as such; the lane key, also in the tooltip,
  // names any other.
  const line = activity === undefined ? openLaneLine(lane, needsAnswer, m, locale) : activityLine(activity, m);
  const hint = (
    <>
      {taskTitle !== undefined && <span className="block break-words-keep">{breakAtHyphens(`#${lane.task} ${taskTitle}`)}</span>}
      <span className="block">{line === null ? lane.key : `${lane.key}: ${line}`}</span>
    </>
  );
  const { ref, triggerProps, tooltip } = useCursorTooltip<HTMLButtonElement>({ content: hint });
  return (
    <li data-lane={lane.key}>
      <button
        ref={ref}
        type="button"
        {...triggerProps}
        aria-label={t.showLane(lane.key)}
        aria-current={viewed ? "true" : undefined}
        className={cn(
          "flex w-full min-w-0 flex-col justify-center rounded-md px-2 py-1 text-left text-xs outline-none focus-visible:ring-2 focus-visible:ring-ring max-md:min-h-11",
          viewed
            ? "bg-sidebar-primary/10 hover:bg-sidebar-primary/15"
            : "hover:bg-sidebar-accent",
        )}
        onClick={() => onShowLane(lane)}
      >
        <span className="flex w-full min-w-0 items-center gap-1.5">
          <Bot
            aria-hidden
            className={cn(
              "size-3.5 shrink-0",
              needsAnswer ? toneText.attention : working ? toneText[laneTones.working] : "text-muted-foreground",
            )}
          />
          <span className={cn("min-w-0 flex-1 truncate", working || needsAnswer ? "font-medium" : "text-muted-foreground")}>
            {lane.task !== null ? `#${lane.task}` : lane.workspace !== undefined ? m.app.openLane.lane : lane.key}
            {taskTitle !== undefined && <span data-lane-title className="font-normal">{` ${taskTitle}`}</span>}
          </span>
          {needsAnswer ? (
            // The flag alone in its filled chip, as the chat's list marks a thread waiting on the owner's answer.
            <span
              role="img"
              data-lane-answer
              aria-label={m.app.agents.needsAnswer}
              className={cn("flex shrink-0 items-center rounded-full p-1", decisionFill)}
            >
              <DecisionFlag />
            </span>
          ) : working ? (
            <span
              role="img"
              data-lane-working
              aria-label={t.laneStatus.working}
              className={cn("flex shrink-0 items-center gap-0.5 px-1", toneText[laneTones.working])}
            >
              <TypingDots className="size-1" />
            </span>
          ) : (
            <LaneStatusBadge lane={lane} className="shrink-0" />
          )}
        </span>
        {working && line !== null && (
          <span className="w-full truncate pl-5 text-[11px] text-muted-foreground">{line}</span>
        )}
      </button>
      {tooltip}
    </li>
  );
}

function LaneList({ name, lanes, titleOf, viewing, needsAnswer, onShowLane }: {
  name: string;
  lanes: readonly SupervisorLane[];
  /** The title of a lane's task, undefined when it has none or it has not loaded. */
  titleOf: (lane: SupervisorLane) => string | undefined;
  viewing: Viewing | null | undefined;
  /** Whether a lane waits on the owner's answer. */
  needsAnswer: (lane: SupervisorLane) => boolean;
  onShowLane: (lane: SupervisorLane) => void;
}) {
  const t = useMessages().app.machines;
  return (
    <ul aria-label={t.lanesOf(name)} className="ml-5 flex flex-col gap-0.5 border-l border-dashed pl-1">
      {lanes.map((lane) => (
        <LaneItem key={lane.key} lane={lane} taskTitle={titleOf(lane)} viewed={isViewed(lane, viewing)} needsAnswer={needsAnswer(lane)} onShowLane={onShowLane} />
      ))}
    </ul>
  );
}

/** The option of a workspace with no machine set; no runner label starts with a colon. */
const NO_MACHINE = ":none";

/**
 * Picks the machine a workspace lives on: the server and each runner Dori knows, plus `value`
 * when Dori no longer knows it, or none, which leaves the navigation to place the workspace by
 * its lanes. Like the navigation, it follows the Dori status without making Dori read anything.
 */
export function MachineSelector({
  value,
  onChange,
  size,
}: {
  value: string | null;
  onChange: (machine: string | null) => void;
  size?: "sm" | "md";
}) {
  const t = useMessages().app.workspace;
  const machineName = useMachineName();
  const { snapshot } = useSupervisorStatus(true, { watch: false });
  const labels = [SERVER_RUNNER];
  for (const { label } of snapshot?.machines ?? []) if (!labels.includes(label)) labels.push(label);
  if (value !== null && !labels.includes(value)) labels.push(value);
  return (
    <Selector
      size={size}
      label={t.machine}
      description={t.machineHint}
      options={[
        { value: NO_MACHINE, label: t.noMachine },
        ...labels.map((label) => ({
          value: label,
          label: machineName(label, snapshot?.machines?.find((machine) => machine.label === label)),
          icon: <MachineIcon label={label} />,
        })),
      ]}
      value={value ?? NO_MACHINE}
      onChange={(picked) => onChange(picked === null || picked === NO_MACHINE ? null : picked)}
    />
  );
}

/**
 * A machine row's add button, which adds a workspace on that machine (`null`: on none). It shows
 * on hover or focus where there is a pointer that hovers, and always on a touch screen.
 */
function AddWorkspaceButton({ name, machine, onAdd }: { name: string; machine: string | null; onAdd: (machine: string | null, opener: HTMLElement) => void }) {
  const t = useMessages().app.machines;
  const label = machine === null ? t.addUnassignedWorkspace : t.addWorkspace(name);
  return (
    <IconButton
      size="sm"
      variant="ghost"
      label={label}
      tooltip={label}
      icon={<Plus />}
      aria-haspopup="dialog"
      className={ROW_BUTTON}
      onClick={(event) => onAdd(machine, event.currentTarget)}
    />
  );
}

/** A machine row's button, as large as a fingertip on a phone. */
const ROW_BUTTON = "shrink-0 max-md:min-h-11 max-md:min-w-11";

/**
 * The list under a machine row, and under Machine not set: its line runs under the middle of the row's chevron, and
 * the 1px after the line puts each workspace's icon right under the machine's icon. It follows the place of
 * `CollapseButton`'s chevron and the space after it on each width, so the two change together.
 */
const MACHINE_LIST = "ml-4 flex flex-col gap-1 border-l pl-px max-md:ml-2";

/**
 * The machine row's toggle, which folds the machine down to its running lanes or unfolds it: one
 * button around the chevron, the machine's icon and its name, so it adds only the chevron's width
 * to the row and a phone's narrow row still has room for the name, which wraps there onto a second
 * line rather than being cut to a few characters. Its tooltip opens below the toggle, from its start,
 * for a pointer and a keyboard focus alike, so it never covers the row's state, count, or buttons.
 */
function CollapseButton({ label, name, collapsed, onToggle }: { label: string; name: string; collapsed: boolean; onToggle: (label: string) => void }) {
  const t = useMessages().app.machines;
  const text = collapsed ? t.expand(name) : t.collapse(name);
  return (
    <Tooltip content={text} placement="below" alignment="start" hasHoverIndication={false}>
      <button
        type="button"
        aria-label={text}
        aria-expanded={!collapsed}
        data-machine-toggle={label}
        className="flex min-w-0 items-center gap-1 rounded-md px-1.5 py-1 text-left outline-none hover:bg-sidebar-accent focus-visible:ring-2 focus-visible:ring-ring max-md:min-h-11 max-md:gap-0.5 max-md:px-0.5"
        onClick={() => onToggle(label)}
      >
        {/* The icon sits 4px after the chevron on every width, as `MACHINE_LIST` needs; a phone's name sits tighter to leave it room. */}
        <CollapseChevron open={!collapsed} className="size-3.5 text-muted-foreground max-md:mr-0.5" />
        <MachineIcon label={label} />
        <span className="min-w-0 break-words-keep text-sm font-medium md:truncate max-md:line-clamp-2">{breakAtHyphens(name)}</span>
      </button>
    </Tooltip>
  );
}

/**
 * A machine row's buttons, at the row's right edge: they show on hover or focus with a pointer
 * that hovers, and always on a touch screen or a phone. With a pointer that hovers, from `md` up,
 * they lie over the end of the row (which is `relative`) on the sidebar's colour, faded in over
 * what they cover, so showing them moves nothing in the row; hidden, they stay in the tab order,
 * and focusing one shows them. On a touch screen or a phone they take their own room in the row.
 */
function RowButtons({ children }: { children: ReactNode }) {
  return (
    <span
      className={cn(
        // A phone's buttons are a fingertip wide already, so they sit with no gap between them.
        "ml-auto flex shrink-0 items-center gap-1.5 max-md:gap-0 machine-idle:max-w-0 machine-idle:overflow-hidden",
        "md:[@media(hover:hover)]:absolute md:[@media(hover:hover)]:inset-y-0 md:[@media(hover:hover)]:right-0 md:[@media(hover:hover)]:bg-sidebar",
        // The fade, left of the buttons; at rest it is clipped with them.
        "md:[@media(hover:hover)]:before:absolute md:[@media(hover:hover)]:before:inset-y-0 md:[@media(hover:hover)]:before:right-full md:[@media(hover:hover)]:before:w-4 md:[@media(hover:hover)]:before:bg-linear-to-l md:[@media(hover:hover)]:before:from-sidebar",
      )}
    >
      {children}
    </span>
  );
}

/** A machine name short enough for a dialog's title and text: at most 40 characters. */
const shortName = (name: string) => ([...name].length > 40 ? `${[...name].slice(0, 39).join("")}…` : name);

/**
 * A machine's menu: Rename gives it a name of its own, shown in place of its label here and in
 * Dori, and Remove, for an added machine only, removes it once confirmed. Its workspaces then move
 * to Machine not set. While a lane that is not closed runs there, Remove says to close the lanes
 * first and, chosen, opens a notice saying why instead of removing anything.
 */
function MachineMenu({ label, name, custom, lanes, removable }: {
  label: string;
  /** The name shown for it. */
  name: string;
  /** The name the owner gave it, "" when it has none. */
  custom: string;
  lanes: readonly SupervisorLane[];
  removable: boolean;
}) {
  const m = useMessages();
  const t = m.app.machines;
  const revoke = useRevokeMachine();
  // A refused Remove keeps the count of lanes it was refused for, so its notice does not change while it is read.
  const [open, setOpen] = useState<"rename" | "remove" | { refused: number } | null>(null);
  const running = lanes.filter((lane) => laneStatus(lane) !== "closed").length;
  const close = () => !revoke.isPending && setOpen(null);
  return (
    <>
      <MoreMenu
        label={t.more(name)}
        variant="ghost"
        className={ROW_BUTTON}
        actions={[
          {
            key: "rename",
            label: t.rename,
            ariaLabel: t.renameName(name),
            icon: <Pencil />,
            changesData: true,
            onSelect: () => setOpen("rename"),
          },
          ...(removable ? [{
            key: "remove",
            label: running > 0 ? t.removeBlocked(running) : t.remove,
            ariaLabel: t.removeName(name),
            title: running > 0 ? t.removeRefused(name, running) : undefined,
            icon: <Trash2 />,
            // Refused, it changes nothing and only says why: drawn plain, so its label stays readable, and working while the
            // server is unreachable.
            destructive: running === 0,
            changesData: running === 0,
            onSelect: () => {
              if (running > 0) {
                setOpen({ refused: running });
                return;
              }
              revoke.reset();
              setOpen("remove");
            },
          }] : []),
        ]}
      />
      {open === "rename" && <RenameMachineDialog label={label} name={name} custom={custom} onClose={() => setOpen(null)} />}
      {open === "remove" && (
        <AlertDialog
          isOpen
          onOpenChange={(isOpen) => !isOpen && close()}
          title={t.removeTitle(shortName(name))}
          description={revoke.error?.message ?? t.removeQuestion(shortName(name))}
          actionLabel={revoke.isPending ? t.removing : t.remove}
          actionVariant="destructive"
          cancelLabel={m.common.cancel}
          isActionLoading={revoke.isPending}
          onAction={() => revoke.mutate(label, { onSuccess: () => setOpen(null) })}
        />
      )}
      {typeof open === "object" && open !== null && (
        <RemoveRefusedDialog name={name} lanes={open.refused} onClose={() => setOpen(null)} />
      )}
    </>
  );
}

/**
 * Says why machine `name` is not removed: `lanes` lanes that are not closed still run there. Its one
 * button closes it, as do Escape, a click beside it, and back.
 */
function RemoveRefusedDialog({ name, lanes, onClose }: { name: string; lanes: number; onClose: () => void }) {
  const m = useMessages();
  const t = m.app.machines;
  useCloseOnBack(true, onClose);
  return (
    <Dialog isOpen onOpenChange={(isOpen) => !isOpen && onClose()}>
      <DialogHeader title={t.removeName(shortName(name))} />
      <p className="break-words-keep py-4 text-sm">{breakAtHyphens(t.removeRefused(shortName(name), lanes))}</p>
      <div className="flex shrink-0 justify-end border-t pt-3">
        <Button variant="secondary" label={m.common.close} onClick={onClose} />
      </div>
    </Dialog>
  );
}

/**
 * Renames machine `label`, shown as `name`: the field holds the name the owner gave it (`custom`), and saved empty, the
 * machine goes back to its label (the server to Local or Server). Its label stays, so its lanes and workspaces keep it.
 */
function RenameMachineDialog({ label, name, custom, onClose }: { label: string; name: string; custom: string; onClose: () => void }) {
  const m = useMessages();
  const t = m.app.machines;
  const rename = useRenameMachine();
  const narrow = useNarrow();
  const [value, setValue] = useState(custom);
  const busy = rename.isPending;
  const tooLong = [...value.trim()].length > MACHINE_NAME_LIMIT;
  const close = () => {
    if (!busy) onClose();
  };
  useCloseOnBack(true, close);
  const submit = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    rename.mutate({ machine: label, name: value.trim() }, { onSuccess: onClose });
  };
  return (
    <Dialog isOpen onOpenChange={(isOpen) => !isOpen && close()} purpose="form" variant={narrow ? "fullscreen" : "standard"} width={448}>
      <DialogHeader title={t.renameTitle(name)} onOpenChange={busy ? undefined : (isOpen) => !isOpen && close()} />
      <form onSubmit={submit} className="flex min-h-0 flex-1 flex-col break-words-keep">
        <div className="flex min-h-0 flex-1 flex-col gap-3 overflow-y-auto py-4">
          <TextInput
            label={t.nameLabel}
            description={t.nameHint(label)}
            placeholder={label === SERVER_RUNNER ? undefined : label}
            hasSpellCheck={false}
            status={tooLong ? { type: "error", message: t.nameTooLong(MACHINE_NAME_LIMIT) } : undefined}
            value={value}
            onChange={setValue}
            hasAutoFocus
          />
          {rename.isError && (
            <p role="alert" className="text-xs break-words text-destructive">
              {breakAtHyphens(rename.error.message)}
            </p>
          )}
        </div>
        <div className="flex shrink-0 items-center gap-2 border-t pt-3">
          <Button variant="ghost" label={m.common.cancel} isDisabled={busy} onClick={close} />
          <Button
            type="submit"
            variant="primary"
            className="ml-auto"
            changesData
            label={busy ? t.renaming : m.common.save}
            isDisabled={busy || tooLong}
          />
        </div>
      </form>
    </Dialog>
  );
}

/**
 * The navigation's machines, each with its workspaces: the server and each runner Dori knows with
 * its state and last reading, and under each the workspaces set to live on it and those its lanes
 * work in, each lane with a chip of its live status, or the chat's decision flag while it waits on
 * the owner's answer (see `lanesAwaitingAnswer`); lanes of no workspace come last. The
 * workspaces with no machine set that no lane works in follow under Machine not set. Each machine
 * row, and that group, has a button adding a workspace there. The server is named Local when this
 * page was opened on its host and Server otherwise. It follows the Dori status without counting
 * as a status panel, so it makes Dori read no lane screens or quota; on a server Dori never
 * reported to, it is the server. A lane opens its lane view, with its task's details beside it
 * when it has a task. The lane being viewed is tinted like the selected workspace, and stays
 * listed under a folded machine even when it is closed.
 */
export function MachineTree({
  workspaces,
  renderWorkspace,
  viewing,
  onShowLane,
  onAddWorkspace,
}: {
  workspaces: readonly Workspace[];
  /**
   * A workspace's item, with the list of its lanes on that machine (`null` for none) inside it
   * and the count of those that work.
   */
  renderWorkspace: (workspace: Workspace, lanes: ReactNode, working: number) => ReactNode;
  /** What the app is showing, so the lane viewing it is highlighted; `null` or absent for none. */
  viewing?: Viewing | null;
  onShowLane: (lane: SupervisorLane) => void;
  /** Adds a workspace on `machine` (`null`: on none), from the button `opener`. */
  onAddWorkspace: (machine: string | null, opener: HTMLElement) => void;
}) {
  const t = useMessages().app.machines;
  const { snapshot } = useSupervisorStatus(true, { watch: false });
  const tasks = useTasks(snapshot?.lanes.map((lane) => lane.task as TaskId | null) ?? []);
  const threads = useChatThreads({});
  const now = useNow();
  const machineName = useMachineName();
  const savedName = useSavedMachineNames();
  const { collapsed, toggle } = useCollapsedMachines();
  const byId = new Map((tasks.data ?? []).map((task) => [task.id, task]));
  const tree = machineTree(snapshot, byId, workspaces);
  const titleOf = (lane: SupervisorLane) => (lane.task === null ? undefined : byId.get(lane.task as TaskId)?.title);
  // A closed lane waits on nothing, even while its task's thread waits on an answer for a later lane of the task, which
  // alone is flagged. A flagged lane is thus never closed, so a folded machine still lists it (see `collapsedView`).
  const awaitingAnswer = lanesAwaitingAnswer(threads.data ?? []);
  const needsAnswer = (lane: SupervisorLane) => laneStatus(lane) !== "closed" && awaitingAnswer(lane);

  return (
    <>
      {snapshot !== null && now - snapshot.at > STALE_AFTER_MS && (
        <p role="status" className="break-words-keep px-2.5 text-xs text-destructive">
          {t.stale}
        </p>
      )}
      <ul className="flex flex-col gap-3">
        {tree.machines.map((node) => {
          const name = machineName(node.label, node.machine);
          const folded = collapsed.has(node.label);
          const list = (shown: Pick<MachineNode, "workspaces" | "loose">, isFolded: boolean) =>
            shown.workspaces.length === 0 && shown.loose.length === 0 ? (
              snapshot === null ? null : (
                <p className="pr-2.5 pl-7 text-xs text-muted-foreground max-md:pl-5">
                  {isFolded && node.workspaces.length > 0 ? t.folded(node.workspaces.length) : t.noLanes}
                </p>
              )
            ) : (
              <ul className={MACHINE_LIST}>
                {shown.workspaces.map(({ workspace, lanes }) => (
                  <Fragment key={workspace.id}>
                    {renderWorkspace(
                      workspace,
                      lanes.length > 0 ? (
                        <LaneList name={workspace.name} lanes={lanes} titleOf={titleOf} viewing={viewing} needsAnswer={needsAnswer} onShowLane={onShowLane} />
                      ) : null,
                      workingCount(lanes),
                    )}
                  </Fragment>
                ))}
                {shown.loose.length > 0 && (
                  <li className="flex flex-col">
                    <span className="block w-full truncate px-2.5 py-1 text-sm text-muted-foreground">{t.noWorkspace}</span>
                    <LaneList name={t.noWorkspace} lanes={shown.loose} titleOf={titleOf} viewing={viewing} needsAnswer={needsAnswer} onShowLane={onShowLane} />
                  </li>
                )}
              </ul>
            );
          return (
            <li key={node.label} aria-label={t.machine(name)} data-machine={node.label} className="flex flex-col gap-1">
              <div className="group/machine relative flex min-w-0 items-center gap-1.5 pl-1 max-md:gap-1 max-md:pl-0">
                <CollapseButton label={node.label} name={name} collapsed={folded} onToggle={toggle} />
                {/* The name toggle sits right before it, so the icon keeps its 20px box rather than a phone's 44px one. */}
                {node.machine && (
                  <MachineStateIcon
                    state={node.machine.state}
                    label={t.states[node.machine.state]}
                    className="pointer-coarse:m-0 pointer-coarse:size-5"
                  />
                )}
                {/* On a phone the row's buttons always show, so the count sits tighter to leave the name room. */}
                <WorkingCount
                  count={workingCount([...node.workspaces.flatMap(({ lanes }) => lanes), ...node.loose])}
                  className="max-md:px-1"
                />
                <RowButtons>
                  <AddWorkspaceButton name={name} machine={node.label} onAdd={onAddWorkspace} />
                  {/* The server's own machine is always listed and can be renamed; only an added machine, a runner, can be removed. */}
                  {(node.label === SERVER_RUNNER || node.machine !== null) && (
                    <MachineMenu
                      label={node.label}
                      name={name}
                      custom={savedName(node.label, node.machine?.name) ?? ""}
                      lanes={snapshot?.lanes.filter((lane) => lane.machine === node.label) ?? []}
                      removable={node.label !== SERVER_RUNNER}
                    />
                  )}
                </RowButtons>
              </div>
              <Collapse open={!folded} closed={list(collapsedView(node, (lane) => isViewed(lane, viewing)), true)} className="flex flex-col gap-1">
                {snapshot !== null && <MachineFacts machine={node.machine} />}
                {list(node, false)}
              </Collapse>
            </li>
          );
        })}
        {tree.unassigned.length > 0 && (
          <li aria-label={t.noMachine} data-machine="" className="flex flex-col gap-1">
            <div className="group/machine relative flex min-w-0 items-center gap-1.5 pl-2.5 max-md:pl-0.5">
              <span className="min-w-0 flex-1 truncate text-sm font-medium text-muted-foreground">{t.noMachine}</span>
              <RowButtons>
                <AddWorkspaceButton name={t.noMachine} machine={null} onAdd={onAddWorkspace} />
              </RowButtons>
            </div>
            <ul className={MACHINE_LIST}>
              {tree.unassigned.map((workspace) => (
                <Fragment key={workspace.id}>{renderWorkspace(workspace, null, 0)}</Fragment>
              ))}
            </ul>
          </li>
        )}
      </ul>
    </>
  );
}
