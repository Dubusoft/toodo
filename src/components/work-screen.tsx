import { useId, useState } from "react";
import { ArrowLeft, PanelRightClose, PanelRightOpen, SquareTerminal } from "lucide-react";
import { Tab, TabList } from "@astryxdesign/core/TabList";
import { Button, IconButton } from "@/components/button";
import { useDoriConnected } from "@/components/dori-config-panel";
import { ErrorBoundary } from "@/components/error-boundary";
import { LaneView } from "@/components/lane-view";
import { taskContext } from "@/components/task-list";
import { EmptyState } from "@/components/task-common";
import { TaskRow } from "@/components/task-row";
import type { TaskId } from "@/lib/bindings";
import { DoriLanguage, useMessages } from "@/lib/i18n";
import { belowLg, useNarrow } from "@/lib/narrow";
import { useTasks, useWorkspaces } from "@/lib/queries";
import type { SupervisorLane } from "@/lib/supervisor-status";
import { cn } from "@/lib/utils";
import { openLanes, useSupervisorStatus } from "@/web/supervisor-status";

/**
 * The Agents page's live screens, with a way back to its list: a tab for each open lane, kept until the lane closes, the
 * selected lane's live terminal (`LaneView`) growing into the room left, and its task's details beside it. While
 * `laneKey` names no open lane, the first one shows. It follows the status with `watch`, since it shows lane screens.
 *
 * Below `lg` a Terminal tab and a Task tab take turns in the lane's room: the task stays mounted behind the Terminal
 * tab, so an edit in progress survives a look at the terminal, while the terminal's watch closes behind the Task tab.
 */
export function WorkScreen({
  laneKey,
  onSelectLane,
  onOpenTask,
  onShowAgents,
}: {
  laneKey: string | null;
  onSelectLane: (key: string) => void;
  /** Opens another task, as a related task in the details asks; without it the details open none. */
  onOpenTask?: (id: TaskId) => void;
  /** Goes back to the Agents page's list. */
  onShowAgents: () => void;
}) {
  const m = useMessages();
  const t = m.app.work;
  const id = useId();
  const narrow = useNarrow(belowLg);
  const [detailsHidden, setDetailsHidden] = useState(false);
  const [taskTab, setTaskTab] = useState(false);
  const doriConnected = useDoriConnected();
  const { snapshot, error } = useSupervisorStatus(doriConnected !== false, { watch: true });
  const lanes = snapshot === null ? [] : openLanes(snapshot);
  // A lane's task may be older than the loaded pages.
  const tasks = useTasks(lanes.map((lane) => lane.task));
  const workspaces = useWorkspaces();
  const context = taskContext(tasks.data, workspaces.data, m);
  const selected = lanes.find((lane) => lane.key === laneKey) ?? lanes[0];
  const titleId = `${id}-title`;
  const back = (
    <Button
      size="sm"
      variant="ghost"
      className="shrink-0 max-md:min-h-11"
      label={m.app.agents.title}
      icon={<ArrowLeft />}
      onClick={onShowAgents}
    />
  );

  if (selected === undefined) {
    return (
      <section aria-labelledby={titleId} className="flex flex-col gap-4 px-4 py-4 md:px-8 md:py-6">
        <div className="flex items-center gap-2">
          {back}
          <h2 id={titleId} className="text-xl font-semibold tracking-tight">
            {t.title}
          </h2>
        </div>
        {snapshot === null ? (
          <>
            <p role="status" className="text-sm text-muted-foreground">
              {m.settings.supervisorPanel.waiting}
            </p>
            {error !== null && (
              <p role="alert" className="text-sm break-words-keep text-destructive">
                {error}
              </p>
            )}
          </>
        ) : (
          <EmptyState icon={<SquareTerminal />} title={t.emptyTitle} hint={t.emptyHint} />
        )}
      </section>
    );
  }

  const taskOf = (lane: SupervisorLane) => (lane.task === null ? undefined : context.byId.get(lane.task));
  const labelOf = (lane: SupervisorLane) => {
    const task = taskOf(lane);
    return task === undefined ? lane.key : `#${task.id} ${task.title}`;
  };
  const task = taskOf(selected);
  const lanePanel = `${id}-lane`;
  const terminalPanel = `${id}-terminal`;
  const taskPanel = `${id}-task`;
  const terminalShown = !narrow || !taskTab;
  const detailsShown = narrow ? taskTab : !detailsHidden;
  return (
    <section aria-labelledby={titleId} className="flex min-h-0 flex-1 flex-col">
      <h2 id={titleId} className="sr-only">
        {t.title}
      </h2>
      <div className="flex shrink-0 items-center gap-2 border-b px-4 pt-2">
        {back}
        {/* A tab named by a long task title ends in an ellipsis, so the next tabs stay in view; its name stays whole. */}
        <TabList
          role="tablist"
          aria-label={t.lanes}
          className="min-w-0 flex-1 max-md:[&_[role=tab]]:min-h-11 [&_[role=tab]]:max-w-72 [&_[role=tab]_span]:min-w-0 [&_[role=tab]_span]:truncate"
          value={selected.key}
          onChange={onSelectLane}
        >
          {lanes.map((lane) => (
            <Tab key={lane.key} value={lane.key} label={labelOf(lane)} panelId={lanePanel} />
          ))}
        </TabList>
        {!narrow && detailsHidden && (
          <IconButton
            size="sm"
            variant="ghost"
            label={t.showDetails}
            tooltip={t.showDetails}
            icon={<PanelRightOpen />}
            onClick={() => setDetailsHidden(false)}
          />
        )}
      </div>
      <div id={lanePanel} role="tabpanel" aria-label={labelOf(selected)} className="flex min-h-0 flex-1 flex-col lg:flex-row">
        {narrow && (
          <TabList
            role="tablist"
            size="sm"
            className="shrink-0 px-4 max-md:[&_[role=tab]]:min-h-11"
            hasDivider
            value={taskTab ? "task" : "terminal"}
            onChange={(value) => setTaskTab(value === "task")}
          >
            <Tab value="terminal" label={m.details.lane.terminal} panelId={terminalPanel} />
            <Tab value="task" label={m.details.lane.taskTab} panelId={taskPanel} />
          </TabList>
        )}
        {/* A column that does not scroll: the lane fills it and its terminal takes the room left. With nothing beside
            it, the floating chat buttons are, so it ends above them. */}
        <div
          id={terminalPanel}
          role={narrow ? "tabpanel" : undefined}
          aria-label={narrow ? m.details.lane.terminal : undefined}
          hidden={!terminalShown}
          className={cn("flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden p-4", !detailsShown && "pb-18")}
        >
          {terminalShown && (
            <DoriLanguage>
              <LaneView key={selected.key} laneKey={selected.key} snapshot={snapshot} error={error} />
            </DoriLanguage>
          )}
        </div>
        <div
          id={taskPanel}
          role={narrow ? "tabpanel" : "complementary"}
          aria-label={narrow ? m.details.lane.taskTab : m.details.sheet.title}
          hidden={!detailsShown}
          className="flex min-h-0 flex-1 flex-col bg-card lg:w-[min(25rem,40vw)] lg:flex-none lg:border-l"
        >
          {!narrow && (
            <div className="flex shrink-0 items-center justify-between border-b px-4 py-2">
              <h3 className="text-xs font-medium text-muted-foreground">{m.details.sheet.title}</h3>
              <IconButton
                size="sm"
                variant="ghost"
                label={t.hideDetails}
                tooltip={t.hideDetails}
                icon={<PanelRightClose />}
                onClick={() => setDetailsHidden(true)}
              />
            </div>
          )}
          {/* The bottom padding lets the end scroll clear of the chat button floating over this corner. */}
          <ul className="min-h-0 flex-1 overflow-y-auto overscroll-contain pb-14">
            <ErrorBoundary label="the task details" resetKey={selected.key} as="li" className="m-4">
              {task !== undefined ? (
                <TaskRow
                  key={task.id}
                  task={task}
                  tasks={tasks.data ?? []}
                  context={context}
                  showWorkspace
                  detailed
                  navigation={onOpenTask && { open: onOpenTask, canOpen: (other) => context.byId.has(other) }}
                />
              ) : (
                <li className="p-4 text-sm text-muted-foreground">{selected.task === null ? t.noTask : m.tasks.loadingDetails}</li>
              )}
            </ErrorBoundary>
          </ul>
        </div>
      </div>
    </section>
  );
}
