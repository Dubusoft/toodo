import { useI18n, useMessages } from "@/lib/i18n";
import { useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { Bot, ChevronLeft, ChevronsLeft, Search, TriangleAlert } from "lucide-react";
import { Collapsible } from "@astryxdesign/core/Collapsible";
import { Selector } from "@astryxdesign/core/Selector";
import { Spinner } from "@astryxdesign/core/Spinner";
import { ToggleButton, ToggleButtonGroup } from "@astryxdesign/core/ToggleButton";
import { EmptyState } from "@/components/task-common";
import {
  BaseEdge,
  ConnectionLineType,
  Handle,
  MarkerType,
  Position,
  ReactFlow,
  useStore,
  useViewport,
  type Edge,
  type EdgeChange,
  type EdgeProps,
  type Node,
  type NodeProps,
} from "@xyflow/react";
import "@xyflow/react/dist/style.css";
import { DetailsSheet } from "@/components/details-sheet";
import { PrerequisiteConfirmation } from "@/components/prerequisite-confirmation";
import { TaskTypeBadge } from "@/components/task-type-badge";
import { Button } from "@/components/button";
import {
  axisHeight,
  axisRowHeight,
  barHeight,
  rowHeight,
  rowsTop,
  sheetMargin,
  sheetMinWidth,
  sheetShare,
  sheetWidth,
  timelineRowBand,
  type RowBand,
} from "@/components/timeline/geometry";
import { useDependencyEditing } from "@/components/timeline/use-dependency-editing";
import { useHoverCard } from "@/components/timeline/use-hover-card";
import { useTimelineSelection } from "@/components/timeline/use-timeline-selection";
import { useTimelineViewport } from "@/components/timeline/use-timeline-viewport";
import type { Task, TaskId, Timestamp } from "@/lib/bindings";
import type { SheetNavigation } from "@/components/task-details/navigation";
import {
  axisLabelWidth,
  canAddDependency,
  dependencyEdges,
  isNotAdopted,
  isPaused,
  layoutTimeline,
  majorLabelOffset,
  waitingPrerequisites,
  relatedTasks,
  timelineAxis,
  timelineEdgeClearance,
  timelineEdgePath,
  timelineEdgeStub,
  timelineScales,
  timelineYears,
  yearPeriod,
  type TimelineBar,
  type TimelineLayout,
  type TimelinePhase,
  type TimelineScale,
} from "@/lib/task-graph";
import { useThemePreference } from "@/lib/theme";
import { formatDuration } from "@/lib/review";
import { When } from "@/components/when";
import { activeSeconds, reachedMilestones, waitingSeconds } from "@/lib/timeline";
import { dueState as dueStateOf, formatDueDate, formatEstimate } from "@/lib/plan";
import {
  barStyles,
  nowLabel,
  nowLine,
  toneFill,
  toneMark,
  toneText,
  type Tone,
} from "@/lib/status-styles";
import { cn } from "@/lib/utils";
import { useDoriConnected } from "@/components/dori-config-panel";
import { breakAtHyphens } from "@/components/break-at-hyphens";

type BarNode = Node<
  {
    bar: TimelineBar;
    statusLabel: string;
    statusStyle: string;
    ready: boolean;
    workspace: string | null;
    dimmed: boolean;
    /** Prerequisites the task waits on, and those concluded without merging that block it. */
    waitingOn: TaskId[];
    notAdopted: TaskId[];
    /** Whether a dependency line leaves the bar's right end, whose stub a label after the bar keeps clear of. */
    hasDependents: boolean;
  },
  "bar"
>;

const nodeTypes = { bar: TimelineBarView };
const edgeTypes = { timeline: TimelineEdge };
const highlightedEdgeStyle = { stroke: "var(--foreground)", strokeWidth: 2 };

/** How often the current-time cursor, and the bars attached to it, move. */
const nowRefreshMs = 30_000;
/** Ticks this far outside the visible area are still drawn, so labels never pop in at the edge. */
const tickOverscan = 200;
/** Gap between a bar and a label drawn after it, because the label does not fit inside. */
const labelGap = 8;
/** Space kept between a label's end and the panel's right edge. */
const labelEdgeGap = 8;
/**
 * Least room left after a bar's end for its label to go there, ending with an ellipsis where it
 * is short; with less, the label stays on the bar, on an opaque pill.
 */
const labelMinRoom = 96;
/**
 * Least room a label's title keeps past its bar, and beside its workspace and type chips: with less,
 * the label stays on its bar, and leaves its chips out.
 */
const labelTitleRoom = 64;
/** Distance from the panel's left edge at which the label of a bar that starts off screen is pinned. */
const pinnedLabelInset = 2;
/** How far past a bar's right end React Flow starts a dependency line: the source handle's centre. */
const sourceHandleOffset = 3;

/** Width of the hover card of a bar. */
const tooltipWidth = 288;

const phaseStyles: Record<TimelinePhase, string> = {
  in_progress: toneFill.progress,
  in_review: toneFill.review,
};

const pad = (value: number) => String(value).padStart(2, "0");

/** The current time in Unix seconds, refreshed every `nowRefreshMs`. */
function useNow(): Timestamp {
  const [now, setNow] = useState(() => Math.floor(Date.now() / 1000));
  useEffect(() => {
    const timer = setInterval(() => setNow(Math.floor(Date.now() / 1000)), nowRefreshMs);
    return () => clearInterval(timer);
  }, []);
  return now;
}

export function TaskGraph({
  tasks,
  filtered = false,
  allTasks,
  dimmed,
  workspaceLabel,
  statusLabel,
  statusStyle,
  ready,
  scale,
  onScaleChange,
  selectedTaskId,
  onSelectedTaskChange: setSelectedTaskId,
  shownTaskId = null,
  searchMatchId,
  onTaskShown,
  onNearPast,
  loadingPast,
  renderDetail,
}: {
  /** Tasks drawn on the timeline. */
  tasks: Task[];
  /** Whether filters, not a lack of planned tasks, left `tasks` empty. */
  filtered?: boolean;
  /** Tasks of every workspace, which new dependencies are checked against. */
  allTasks: Task[];
  /** Tasks drawn only for context, such as prerequisites outside the shown workspace. */
  dimmed: ReadonlySet<TaskId>;
  /** Workspace name shown on a bar, or null to leave it out. */
  workspaceLabel: (task: Task) => string | null;
  statusLabel: (task: Task) => string;
  statusStyle: (task: Task) => string;
  /** Whether a planned task can be started now; its bar is drawn solid instead of dashed. */
  ready: (task: Task) => boolean;
  scale: TimelineScale;
  onScaleChange: (scale: TimelineScale) => void;
  /** The selected task, whose details sheet is open, owned by the caller. */
  selectedTaskId: TaskId | null;
  onSelectedTaskChange: (id: TaskId | null) => void;
  /** A task to select and pan to once it is on the timeline; `onTaskShown` is called when it is. */
  shownTaskId?: TaskId | null;
  /** An exact ID search match to reveal without taking focus from search. */
  searchMatchId?: TaskId;
  onTaskShown?: () => void;
  /**
   * Called while the user pans or scrolls to within a screen of the earliest bar, to load older
   * tasks; left out when there are none to load.
   */
  onNearPast?: () => void;
  /**
   * Whether a page of the older tasks `onNearPast` asks for is loading, which a pill at the chart's
   * past edge tells; left out when there are none to load.
   */
  loadingPast?: boolean;
  /** Details of the task selected on the timeline, with its actions. */
  renderDetail: (task: Task, navigation: SheetNavigation) => ReactNode;
}) {
  const m = useMessages();
  // The legend starts closed on a phone, where it would push the chart below the first screen.
  const [legendOpen, setLegendOpen] = useState(
    () => typeof window.matchMedia !== "function" || window.matchMedia("(min-width: 768px)").matches,
  );
  const [year, setYear] = useState<number | null>(null);
  const colorMode = useThemePreference();
  const now = useNow();
  // The layout and everything derived from it are kept between renders: with a thousand bars,
  // laying them out and routing every line again for a hover card or a pan is what made it slow.
  const layout = useMemo(
    () => layoutTimeline(tasks, { now, scale, period: year === null ? null : yearPeriod(year) }),
    [tasks, now, scale, year],
  );
  const placed = useMemo(() => new Set(layout.bars.map((bar) => bar.task.id)), [layout]);
  const byId = useMemo(() => new Map(allTasks.map((task) => [task.id, task])), [allTasks]);
  const dependencies = useMemo(
    () => dependencyEdges(tasks).filter((edge) => placed.has(edge.source) && placed.has(edge.target)),
    [tasks, placed],
  );
  const prerequisites = useMemo(() => new Set(dependencies.map((edge) => edge.source)), [dependencies]);
  // A deleted task is no longer selected. One that left the timeline through a filter, such as
  // a completed task, stays selected, so its details stay open.
  const selectedTask = byId.get(selectedTaskId ?? -1);
  const selectedId = selectedTask?.id;
  // While a task on the timeline is selected, everything outside its dependency chain fades.
  const chain = useMemo(
    () => (selectedId === undefined || !placed.has(selectedId) ? null : relatedTasks(tasks, selectedId)),
    [tasks, placed, selectedId],
  );
  const chart = `${scale}-${year ?? "all"}`;
  const searchBarId = searchMatchId !== undefined && placed.has(searchMatchId) ? searchMatchId : undefined;
  const viewport = useTimelineViewport<BarNode>({ layout, chart, onNearPast, searchBarId });
  const hoverCard = useHoverCard();
  const edits = useDependencyEditing(tasks, dependencies);
  const selection = useTimelineSelection({
    selectedTask,
    onSelectedTaskChange: setSelectedTaskId,
    bars: layout.bars,
    panel: viewport.container,
    reveal: viewport.reveal,
    bar: viewport.bar,
    hoverCard,
    clearSelectedEdges: edits.clearSelectedEdges,
  });
  const { changeSelection } = selection;

  // The node of every bar, one per bar in `layout.bars` order. Built once for what it shows, so
  // a band change only picks among them and React Flow sees the same node objects again.
  const allNodes = useMemo(
    () =>
      layout.bars.map(
        (bar): BarNode => ({
          id: String(bar.task.id),
          type: "bar",
          domAttributes: { "aria-roledescription": m.details.graph.nodeRole },
          position: { x: bar.x, y: rowsTop + bar.row * rowHeight + (rowHeight - barHeight) / 2 },
          data: {
            bar,
            statusLabel: statusLabel(bar.task),
            statusStyle: statusStyle(bar.task),
            ready: ready(bar.task),
            workspace: workspaceLabel(bar.task),
            dimmed: dimmed.has(bar.task.id) || (chain !== null && !chain.has(bar.task.id)),
            waitingOn: waitingPrerequisites(bar.task, byId),
            notAdopted:
              bar.task.status === "planned" ? bar.task.dependsOn.filter((id) => isNotAdopted(byId.get(id))) : [],
            hasDependents: prerequisites.has(bar.task.id),
          },
          selected: bar.task.id === selectedId,
          deletable: false,
          width: bar.width,
          height: barHeight,
        }),
      ),
    [layout, m, statusLabel, statusStyle, ready, workspaceLabel, dimmed, chain, byId, prerequisites, selectedId],
  );
  // Each line's rows and its clearance, which looks at every bar between its ends; routed again
  // only when the bars or the lines change.
  const routes = useMemo(() => {
    const rowOfTask = new Map(layout.bars.map((bar) => [bar.task.id, bar.row]));
    return dependencies.map((edge) => {
      // Both ends have a row: `dependencies` keeps only the lines between placed tasks.
      const sourceRow = rowOfTask.get(edge.source)!;
      const targetRow = rowOfTask.get(edge.target)!;
      return {
        edge,
        top: Math.min(sourceRow, targetRow),
        bottom: Math.max(sourceRow, targetRow),
        clearance: timelineEdgeClearance(layout.bars, sourceRow, targetRow),
      };
    });
  }, [layout, dependencies]);
  // The edge of every line, in `routes` order. Whether a line can be removed depends only on
  // `tasks`, which `edits.editable` reads, so the edges are not rebuilt for a new `editable`.
  const allEdges = useMemo(
    () =>
      routes.map(({ edge, clearance }): Edge => {
        const related = chain === null || (chain.has(edge.source) && chain.has(edge.target));
        // The lines of the selected task's chain stand out along with its bars, and so does a selected
        // line, the one Delete removes.
        const highlighted = (chain !== null && related) || edits.selectedEdgeIds.has(edge.id);
        return {
          id: edge.id,
          source: String(edge.source),
          target: String(edge.target),
          type: "timeline",
          ariaLabel: m.details.graph.edgeLabel(edge.source, edge.target),
          domAttributes: { "aria-roledescription": m.details.graph.edgeRole },
          selected: edits.selectedEdgeIds.has(edge.id),
          deletable: edits.editable(edge.target),
          markerEnd: highlighted
            ? { type: MarkerType.ArrowClosed, color: "var(--foreground)", width: 8, height: 8 }
            : { type: MarkerType.ArrowClosed },
          style: highlighted ? highlightedEdgeStyle : related ? undefined : { opacity: 0.2 },
          data: { clearance },
        };
      }),
    [routes, chain, m, edits.selectedEdgeIds, tasks],
  );

  // The rows drawn (see `timelineRowBand`), reported by `RowBandTracker` as the view moves. Until
  // it reports for the chart drawn, the band is the one the chart opens on.
  const [trackedBand, setTrackedBand] = useState<(RowBand & { chart: string }) | null>(null);
  const { first, last } =
    trackedBand?.chart === chart
      ? trackedBand
      : timelineRowBand(viewport.opening().y, viewport.container.current?.clientHeight ?? 0);
  function trackBand(band: RowBand) {
    setTrackedBand((current) =>
      current?.chart === chart && current.first === band.first && current.last === band.last
        ? current
        : { chart, ...band },
    );
  }
  const crossesBand = (route: { top: number; bottom: number }) => route.top < last && route.bottom >= first;
  // React Flow draws a line only when both its bars are drawn, so a line that crosses the band
  // brings both of its bars along, however far off screen. Bars are not culled horizontally: a
  // bar off screen to the left still pins its label to the panel's left edge.
  const nodes = useMemo(() => {
    const kept = new Set<TaskId>();
    for (const route of routes) {
      if (crossesBand(route)) {
        kept.add(route.edge.source);
        kept.add(route.edge.target);
      }
    }
    // The bars a selection, a search, or a shown task pans to, and those the row keys move the
    // focus to (the selected bar's neighbors, the first and last rows), which must exist before
    // the view gets there.
    const selectedRow = layout.bars.find((bar) => bar.task.id === selectedId)?.row;
    const keptRows = new Set([0, layout.rows - 1]);
    if (selectedRow !== undefined) {
      keptRows.add(selectedRow - 1).add(selectedRow + 1);
    }
    for (const id of [selectedId, searchBarId, shownTaskId]) {
      if (id !== undefined && id !== null) kept.add(id);
    }
    return allNodes.filter((_, index) => {
      const { row, task } = layout.bars[index];
      return (row >= first && row < last) || keptRows.has(row) || kept.has(task.id);
    });
  }, [allNodes, routes, layout, first, last, selectedId, searchBarId, shownTaskId]);
  const edges = useMemo(
    () => allEdges.filter((_, index) => crossesBand(routes[index])),
    [allEdges, routes, first, last],
  );

  // Like opening a task link, an exact ID search reaches beyond the selected year.
  useEffect(() => {
    if (searchMatchId !== undefined && searchBarId === undefined) setYear(null);
  }, [searchMatchId, searchBarId]);

  // A shown task hidden by the selected year brings back the whole timeline.
  const shownPlaced = shownTaskId !== null && placed.has(shownTaskId);
  useEffect(() => {
    if (shownTaskId === null) {
      return;
    }
    if (!shownPlaced) {
      setYear(null);
      return;
    }
    viewport.revealOnInit(shownTaskId);
    changeSelection(shownTaskId);
    onTaskShown?.();
    // Runs for a new request, or once the requested task reaches the timeline.
  }, [shownTaskId, shownPlaced]);

  function changeEdges(changes: EdgeChange[]) {
    if (changes.some((change) => change.type === "select" && change.selected)) {
      changeSelection(null);
    }
    edits.selectEdges(changes);
  }

  const { hovered } = hoverCard;
  const hoveredBar = layout.bars.find((bar) => bar.task.id === hovered?.id);
  const { removable, confirmingEdge } = edits;
  const editNotice = removable.length > 0 || confirmingEdge !== null || edits.errors.length > 0;

  return (
    <section aria-label={m.details.graph.timeline} className="flex flex-1 flex-col gap-2">
      {/* From `lg` up the controls keep clear of an open details sheet, as the list's header does; the chart
          itself runs on under the sheet. */}
      <div className="flex flex-wrap items-center gap-2 text-xs lg:details-open:pr-(--details-alone-width,var(--details-width))">
        <ToggleButtonGroup
          label={m.details.graph.scale}
          size="sm"
          value={scale}
          onChange={(next) => typeof next === "string" && onScaleChange(next as TimelineScale)}
        >
          {timelineScales.map((option) => (
            <ToggleButton
              key={option}
              value={option}
              label={m.details.scales[option]}
              className="max-md:min-h-11 max-md:min-w-11"
            />
          ))}
        </ToggleButtonGroup>
        <Selector
          label={m.details.graph.period}
          isLabelHidden
          size="sm"
          controlClassName="max-md:min-h-11"
          options={[
            { value: "all", label: m.details.graph.allTime },
            ...timelineYears(tasks, now).map((option) => ({ value: String(option), label: String(option) })),
          ]}
          value={year === null ? "all" : String(year)}
          onChange={(value) => setYear(value === "all" ? null : Number(value))}
        />
        {layout.bars.length > 0 && (
          <div role="group" aria-label={m.details.graph.position} className="flex gap-1">
            <Button
              size="sm"
              variant="secondary"
              icon={<ChevronsLeft />}
              label={m.details.graph.earliest}
              className="max-md:min-h-11"
              onClick={viewport.showEarliest}
            />
            <Button
              size="sm"
              variant="secondary"
              label={m.details.graph.today}
              className="max-md:min-h-11"
              isDisabled={layout.nowX === null}
              onClick={viewport.showToday}
            />
          </div>
        )}
        <Collapsible
          // The trigger and the marks keep the controls' small type instead of the Collapsible's body size.
          // On a phone the trigger is as tall as the other controls, so it is as easy to tap. It is a
          // block-level flex box: the Collapsible's label trims its line box to the text, so an inline
          // box would overflow that line instead of making the button taller.
          trigger={
            <span className="flex items-center text-xs font-medium max-md:min-h-11">{m.details.graph.legend}</span>
          }
          chevronPosition="start"
          isOpen={legendOpen}
          onOpenChange={setLegendOpen}
          className={cn("min-w-0 text-muted-foreground [&_svg]:size-3.5", legendOpen && "basis-full")}
        >
          <TimelineLegend />
        </Collapsible>
      </div>
      <div
        className="flex min-h-40 flex-1 gap-2"
        onKeyDown={selection.moveSelection}
        onFocus={(event) => {
          // A bar reached with Tab comes into view; a selected one also clears the details sheet.
          const id = (event.target as HTMLElement).closest<HTMLElement>(".react-flow__node")?.dataset.id;
          if (id !== undefined) {
            viewport.reveal(Number(id), Number(id) === selectedTask?.id);
          }
        }}
      >
        <div className="relative flex min-w-0 flex-1">
          <div
            ref={viewport.container}
            className="min-w-0 flex-1 rounded-lg border"
            // Captured: React Flow stops the wheel events it pans with from bubbling.
            onWheelCapture={(event) => viewport.scrollUpAtTop(event.nativeEvent)}
          >
            {layout.bars.length === 0 && filtered ? (
              <EmptyState bordered={false} icon={<Search />} title={m.tasks.noMatches} hint={m.tasks.noMatchesHint} />
            ) : layout.bars.length === 0 ? (
              <EmptyState
                bordered={false}
                title={year === null ? m.details.graph.empty : m.details.graph.emptyYear(year)}
                hint={
                  year === null
                    ? m.details.graph.hint
                    : m.details.graph.hintYear
                }
                action={
                  year === null ? undefined : (
                    <Button size="sm" variant="secondary" label={m.details.graph.allYears} onClick={() => setYear(null)} />
                  )
                }
              />
            ) : !viewport.ready ? null : (
              <ReactFlow
                key={chart}
                nodes={nodes}
                edges={edges}
                nodeTypes={nodeTypes}
                edgeTypes={edgeTypes}
                ariaLabelConfig={m.details.flow}
                // Arrowheads take the line color (`--xy-edge-stroke`) instead of a fixed light gray.
                defaultMarkerColor={null}
                // The line drawn while adding a dependency is stepped like the ones it joins.
                connectionLineType={ConnectionLineType.Step}
                defaultViewport={viewport.opening()}
                onInit={viewport.init}
                minZoom={1}
                maxZoom={1}
                zoomOnScroll={false}
                zoomOnPinch={false}
                zoomOnDoubleClick={false}
                panOnScroll
                translateExtent={viewport.translateExtent}
                nodesDraggable={false}
                // Tab goes through the bars in row order instead of first through every line; a
                // dependency is removed from the details sheet.
                edgesFocusable={false}
                nodesConnectable={!edits.changing}
                isValidConnection={(c) => canAddDependency(allTasks, Number(c.source), Number(c.target))}
                onConnect={edits.connect}
                onNodesChange={selection.changeNodes}
                onPaneClick={() => changeSelection(null)}
                onNodeMouseEnter={(event, node) =>
                  hoverCard.show(Number(node.id), event.currentTarget.getBoundingClientRect())
                }
                onNodeMouseLeave={hoverCard.hideSoon}
                onMoveStart={(_, position) => {
                  hoverCard.hide();
                  viewport.startMove(position);
                }}
                onMove={(_, position) => viewport.nearPast(position)}
                autoPanOnNodeFocus={false}
                onEdgesChange={changeEdges}
                onEdgesDelete={edits.removeEdges}
                deleteKeyCode={["Backspace", "Delete"]}
                colorMode={colorMode}
                proOptions={{ hideAttribution: true }}
              >
                <RowBandTracker onChange={trackBand} />
                <TimelineGrid layout={layout} />
                <TimelineHeader layout={layout} now={now} />
              </ReactFlow>
            )}
          </div>
          {loadingPast !== undefined && (
            // Older tasks come in at the past edge, earlier in time and in the rows on top, so a page
            // of them loading is told in the chart's top left corner, below the time axis, as the
            // edit notice floats in the top right. It lets the pointer through, so the chart pans on
            // under it. Like the list's loader, its status stays mounted, empty and without the pill,
            // while more can be loaded, so screen readers hear each page start loading; the spinner
            // is for the eye only.
            <div
              className={cn(
                "pointer-events-none absolute left-2 flex max-w-[calc(100%-1rem)] items-center gap-1.5 text-xs text-muted-foreground",
                loadingPast && "rounded-full border bg-card px-2.5 py-1 shadow-xs",
              )}
              style={{ top: axisHeight + 8, zIndex: 10 }}
            >
              {loadingPast && <Spinner size="sm" aria-hidden className="shrink-0" />}
              <span role="status" className="truncate">
                {loadingPast ? m.tasks.loadingOlder : ""}
              </span>
            </div>
          )}
          {editNotice && (
            // Removing a selected line, confirming a new prerequisite, and their errors float over the
            // chart's top right, below the time axis and above its header, so they never push it down.
            <div
              className="absolute right-2 flex max-w-[calc(100%-1rem)] flex-col gap-2 rounded-lg border bg-background p-2 text-xs break-words-keep shadow-lg md:max-w-md"
              style={{ top: axisHeight + 8, zIndex: 10 }}
            >
              {removable.length > 0 && (
                <Button
                  size="sm"
                  variant="secondary"
                  label={m.details.graph.remove(removable.map((edge) => `#${edge.source} \u2192 #${edge.target}`).join(", "))}
                  isDisabled={edits.changing}
                  onClick={() =>
                    edits.removeEdges(removable.map((edge) => ({ source: String(edge.source), target: String(edge.target) })))
                  }
                />
              )}
              {confirmingEdge !== null && (
                <PrerequisiteConfirmation
                  taskId={confirmingEdge.id}
                  prerequisite={`#${confirmingEdge.dependsOn}`}
                  pending={edits.confirmPending}
                  onConfirm={() => edits.confirmEdge(confirmingEdge)}
                  onCancel={() => edits.dropConfirmation(confirmingEdge)}
                />
              )}
              {edits.errors.length > 0 && (
                <div role="alert" className="text-destructive">
                  {edits.errors.map((message, index) => (
                    <p key={index}>{breakAtHyphens(message)}</p>
                  ))}
                </div>
              )}
            </div>
          )}
        </div>
        {hovered !== null && hoveredBar !== undefined && (
          <TimelineTooltip
            task={hoveredBar.task}
            anchor={hovered.rect}
            bounds={viewport.container.current?.getBoundingClientRect() ?? hovered.rect}
            workspace={workspaceLabel(hoveredBar.task)}
            statusLabel={statusLabel(hoveredBar.task)}
            statusStyle={statusStyle(hoveredBar.task)}
            now={now}
          />
        )}
        {selectedTask !== undefined && (
          // A floating sheet over the window's right side: the timeline keeps its full width and
          // the details get room to wrap instead of being cut off. On a phone, a page of its own.
          <DetailsSheet
            ref={selection.sheet}
            width={`min(${sheetWidth}px, max(${sheetMinWidth}px, ${sheetShare * 100}vw), calc(100vw - ${2 * sheetMargin}px))`}
            takeFocus={selection.sheetTakesFocus}
            returnFocus={() => viewport.bar(selectedTask.id)}
            onClose={() => changeSelection(null)}
            banner={
              selection.discarding !== null && (
                <DiscardBanner
                  id={selectedTask.id}
                  onKeep={selection.keepEditing}
                  onDiscard={selection.discardChanges}
                />
              )
            }
          >
            {/* Like the list, the sheet opens any known task; one without a bar stays open without panning. */}
            {renderDetail(selectedTask, { open: changeSelection, canOpen: (id) => byId.has(id) })}
          </DetailsSheet>
        )}
        {layout.unplaced.length > 0 && (
          <UnplacedTasks tasks={layout.unplaced} statusLabel={statusLabel} statusStyle={statusStyle} />
        )}
      </div>
    </section>
  );
}

/** What the marks on the timeline mean. */
function TimelineLegend() {
  const m = useMessages();
  return (
    // The marks start under the Legend label, past the Collapsible's chevron box and the margin after it.
    <ul
      aria-label={m.details.graph.phases}
      className="flex flex-wrap gap-x-2 gap-y-1 ps-[calc(var(--text-large-size)+var(--spacing-2))] pb-1 text-xs [&>li]:whitespace-nowrap"
    >
      <li className="flex items-center gap-1">
        <span className="size-2 rotate-45 border border-muted-foreground" />
        {m.details.graph.plannedOn}
      </li>
      <li className="flex items-center gap-1">
        <span className={cn("h-2 border-l-2", toneMark.attention)} />
        {m.details.graph.becameReady}
      </li>
      <li className="flex items-center gap-1">
        <span className="w-3 border-t border-dashed border-muted-foreground" />
        {m.details.graph.waitingOrPaused}
      </li>
      <li className="flex items-center gap-1">
        <span className={cn("h-2 w-3 rounded-sm border", barStyles.blocked)} />
        {m.tasks.statuses.planned}
      </li>
      <li className="flex items-center gap-1">
        <span className={cn("h-2 w-3 rounded-sm border", barStyles.ready)} />
        {m.tasks.statuses.ready}
      </li>
      {(Object.keys(phaseStyles) as TimelinePhase[]).map((phase) => (
        <li key={phase} className="flex items-center gap-1">
          <span className={cn("h-1.5 w-3 rounded-full", phaseStyles[phase])} />
          {m.tasks.statuses[phase]}
        </li>
      ))}
      <li className="flex items-center gap-1">
        <span className={cn("h-2 w-3 rounded-sm border", barStyles.done)} />
        {m.tasks.statuses.done}
      </li>
      <li className="flex items-center gap-1">
        <span className="h-1.5 border-l-2 border-muted-foreground" />
        {m.details.graph.dueDate}
      </li>
      <li className="flex items-center gap-1">
        <span className={cn("h-2 w-3 rounded-sm", barStyles.behindDue)} />
        {m.details.graph.pastDue}
      </li>
    </ul>
  );
}

/** Asks whether to drop the unsaved changes in the details sheet before the selection changes. */
function DiscardBanner({ id, onKeep, onDiscard }: { id: TaskId; onKeep: () => void; onDiscard: () => void }) {
  const m = useMessages();
  return (
    <div
      role="group"
      aria-label={m.details.actions.unsaved}
      className="flex shrink-0 flex-wrap items-center gap-2 border-b bg-muted px-4 py-2 text-xs"
    >
      <span className="min-w-0 flex-1">{m.details.actions.discardTask(id)}</span>
      <Button size="sm" variant="secondary" label={m.details.actions.keepEditing} autoFocus onClick={onKeep} />
      <Button size="sm" variant="destructive" label={m.details.actions.discardChanges} onClick={onDiscard} />
    </div>
  );
}

/** Tasks that started or closed without a known time, listed beside the timeline. */
function UnplacedTasks({
  tasks,
  statusLabel,
  statusStyle,
}: {
  tasks: Task[];
  statusLabel: (task: Task) => string;
  statusStyle: (task: Task) => string;
}) {
  const m = useMessages();
  return (
    <aside aria-label={m.details.graph.unplacedLabel} className="flex w-56 shrink-0 flex-col gap-1 text-xs">
      <h3 className="font-medium text-muted-foreground">{m.details.graph.unplaced}</h3>
      <ul className="flex flex-col gap-1">
        {tasks.map((task) => (
          <li key={task.id} className="flex items-center gap-1.5 rounded-md border px-2 py-1">
            <span className="tabular-nums text-muted-foreground">#{task.id}</span>
            <span className="truncate" title={task.title}>
              {task.title}
            </span>
            {task.autopilot && <AutopilotIcon id={task.id} />}
            <span className={cn("ml-auto shrink-0 rounded-full px-1.5", statusStyle(task))}>{statusLabel(task)}</span>
          </li>
        ))}
      </ul>
    </aside>
  );
}

/**
 * Reports the rows to draw as the view pans vertically or the panel is resized. Its selectors
 * yield the band's ends, not the translation, so it renders only when the view crosses a chunk
 * boundary, and it reports in a layout effect, so the new rows are drawn before that frame paints.
 */
function RowBandTracker({ onChange }: { onChange: (band: RowBand) => void }) {
  const first = useStore((state) => timelineRowBand(state.transform[1], state.height).first);
  const last = useStore((state) => timelineRowBand(state.transform[1], state.height).last);
  useLayoutEffect(() => onChange({ first, last }), [first, last]);
  return null;
}

/** Left and right ends, in flow coordinates, of the part of the timeline that is on screen. */
function useVisibleRange(): { from: number; to: number } {
  const { x } = useViewport();
  const width = useStore((state) => state.width);
  return { from: -x - tickOverscan, to: -x + width + tickOverscan };
}

/**
 * Vertical grid lines at each fine tick and the current-time cursor, behind the bars. Like
 * the header, they follow horizontal panning only, so they always run the panel's full height.
 */
function TimelineGrid({ layout }: { layout: TimelineLayout }) {
  const { x } = useViewport();
  const { from, to } = useVisibleRange();
  const { ticks } = timelineAxis(layout, from, to);
  return (
    <div aria-hidden className="pointer-events-none absolute inset-0 overflow-hidden" style={{ zIndex: 0 }}>
      <div className="absolute inset-y-0 left-0" style={{ transform: `translateX(${x}px)` }}>
        {ticks.map((tick) => (
          <div key={tick.at} className="absolute inset-y-0 border-l border-border/60" style={{ left: tick.x }} />
        ))}
        {layout.nowX !== null && (
          <div className={cn("absolute inset-y-0 border-l-2", nowLine)} style={{ left: layout.nowX }} />
        )}
      </div>
    </div>
  );
}

/**
 * The time axis above the rows, like a Gantt chart header: it follows horizontal panning
 * but stays at the top when the rows scroll.
 */
function TimelineHeader({ layout, now }: { layout: TimelineLayout; now: Timestamp }) {
  const { x } = useViewport();
  const width = useStore((state) => state.width);
  const { from, to } = useVisibleRange();
  const { locale, m } = useI18n();
  const { ticks, majorTicks } = timelineAxis(layout, from, to, locale);
  const date = new Date(now * 1000);
  const nowText = m.details.graph.now(locale === "en"
    ? `${pad(date.getHours())}:${pad(date.getMinutes())}`
    : date.toLocaleTimeString(locale, { hour: "numeric", minute: "2-digit" }));
  // Left of the screen the Now label would show only its end, so it goes with the Now line.
  const nowLabelX = layout.nowX !== null && layout.nowX + x >= 0 ? layout.nowX : null;
  const nowLabelBox = nowLabelX === null ? null : { x: nowLabelX, width: axisLabelWidth(nowText) };
  return (
    <div
      aria-hidden
      className="pointer-events-none absolute inset-x-0 top-0 overflow-hidden border-b bg-background text-[10px] text-muted-foreground"
      style={{ height: axisHeight, zIndex: 5 }}
    >
      <div className="absolute left-0 top-0 h-full" style={{ transform: `translateX(${x}px)` }}>
        {majorTicks.map((tick) => {
          const offset = majorLabelOffset(tick, axisLabelWidth(tick.label), -x, nowLabelBox);
          return (
            <div
              key={tick.at}
              className="absolute top-0 border-l border-border font-medium text-foreground"
              style={{ left: tick.x, width: tick.right - tick.x, height: axisRowHeight }}
            >
              {offset !== null && (
                <span className="block whitespace-nowrap pl-1" style={{ marginLeft: offset }}>
                  {tick.label}
                </span>
              )}
            </div>
          );
        })}
        {/* A fine tick at either edge of the screen would show only part of its label. */}
        {ticks
          .filter((tick) => tick.x + x >= 0 && tick.x + x + axisLabelWidth(tick.label) <= width)
          .map((tick) => (
            <div
              key={tick.at}
              className="absolute whitespace-nowrap border-l border-border pl-1"
              style={{ left: tick.x, top: axisRowHeight, height: axisRowHeight }}
            >
              {tick.label}
            </div>
          ))}
        {nowLabelX !== null && (
          // The Now marker keeps to the row of coarse ticks, so its line never crosses a fine tick's label.
          <span
            className={cn("absolute top-0 whitespace-nowrap border-l-2 bg-background pl-1 font-semibold", nowLine, nowLabel)}
            style={{ left: nowLabelX, height: axisRowHeight }}
          >
            {nowText}
          </span>
        )}
      </div>
    </div>
  );
}

/**
 * The hover card of a bar: what the bar's label may cut off, and when the task reached each
 * milestone. It sits below the bar, or above it near the bottom of the window. Holding nothing
 * to click, it lets the pointer through to the bars under it, whose hover brings their own card.
 */
function TimelineTooltip({
  task,
  anchor,
  bounds,
  workspace,
  statusLabel,
  statusStyle,
  now,
}: {
  task: Task;
  anchor: DOMRect;
  bounds: DOMRect;
  workspace: string | null;
  statusLabel: string;
  statusStyle: string;
  now: Timestamp;
}) {
  const { locale, m } = useI18n();
  const milestones = reachedMilestones(task.milestones, m);
  const active = activeSeconds(task.timeline, now);
  const waiting = waitingSeconds(task.timeline, now);
  const dueState = dueStateOf(task, now);
  // A bar may start far off screen; the card starts where the visible part of the bar does.
  const left = Math.max(
    Math.min(Math.max(anchor.left, bounds.left), window.innerWidth - tooltipWidth - 8),
    8,
  );
  const below = anchor.bottom < window.innerHeight * 0.6;
  return (
    <div
      role="tooltip"
      aria-label={m.details.graph.summary(task.id)}
      className="pointer-events-none fixed z-50 flex flex-col gap-1.5 rounded-lg border bg-popover p-2.5 text-xs text-popover-foreground shadow-lg"
      style={{
        left,
        width: tooltipWidth,
        ...(below ? { top: anchor.bottom + 6 } : { bottom: window.innerHeight - anchor.top + 6 }),
      }}
    >
      {/* Wraps rather than cutting off the workspace name, which the bar's label may have cut off. */}
      <div className="flex flex-wrap items-center gap-1.5">
        {workspace !== null && (
          <span className="break-words-keep rounded-sm bg-muted px-1 text-muted-foreground">{breakAtHyphens(workspace)}</span>
        )}
        <TaskTypeBadge type={task.taskType} className="px-1 leading-4" />
        <span className="tabular-nums text-muted-foreground">#{task.id}</span>
        <span className={cn("ml-auto shrink-0 rounded-full px-1.5 font-medium", statusStyle)}>{statusLabel}</span>
      </div>
      <p className="break-words-keep font-semibold">{breakAtHyphens(task.title)}</p>
      {/* The two lists share one grid, so their values line up in one column. */}
      <div className="grid grid-cols-[auto_1fr] gap-x-3 gap-y-1.5 empty:hidden">
        {milestones.length > 0 && (
          <dl className="col-span-full grid grid-cols-subgrid gap-y-0.5">
            {milestones.map(({ label, at }) => (
              <div key={label} className="contents">
                <dt className="text-muted-foreground">{label}</dt>
                <dd className="tabular-nums">
                  <When at={at} />
                </dd>
              </div>
            ))}
            {active !== null && (
              <>
                <dt className="text-muted-foreground">{m.details.graph.active}</dt>
                <dd className="tabular-nums">{formatDuration(active, m)}</dd>
              </>
            )}
            {waiting !== null && waiting > 0 && (
              <>
                <dt className="text-muted-foreground">{m.details.graph.waiting}</dt>
                <dd className="tabular-nums">{formatDuration(waiting, m)}</dd>
              </>
            )}
          </dl>
        )}
        {(task.estimate !== null || task.dueDate !== null) && (
          <dl className="col-span-full grid grid-cols-subgrid gap-y-0.5">
            {task.estimate !== null && (
              <>
                <dt className="text-muted-foreground">{m.details.graph.estimate}</dt>
                <dd className="tabular-nums">{formatEstimate(task.estimate, m)}</dd>
              </>
            )}
            {task.dueDate !== null && (
              <>
                <dt className="text-muted-foreground">{m.details.due[dueState ?? "upcoming"]}</dt>
                <dd
                  className={cn(
                    "tabular-nums",
                    (dueState === "late" || dueState === "overdue") && toneText.danger,
                  )}
                >
                  {formatDueDate(task.dueDate, locale)}
                </dd>
              </>
            )}
          </dl>
        )}
      </div>
      <p className="text-muted-foreground">{m.details.graph.clickDetails}</p>
    </div>
  );
}

/**
 * A dependency line routed between the rows, so it shows even when the bars meet in time.
 *
 * The line has no halo in the background color: a browser that darkens light pages itself
 * (Samsung Internet's dark mode) leaves SVG strokes as they are, so a halo stays light on the
 * darkened page, and the halos of the lines leaving one prerequisite merge into a thick band.
 */
function TimelineEdge({ sourceX, sourceY, targetX, targetY, markerEnd, style, interactionWidth, data }: EdgeProps) {
  const path = timelineEdgePath(
    { x: sourceX, y: sourceY },
    { x: targetX, y: targetY },
    rowHeight,
    data?.clearance as number | undefined,
  );
  return <BaseEdge path={path} markerEnd={markerEnd} style={style} interactionWidth={interactionWidth} />;
}

function TimelineBarView({
  data: { bar, statusLabel, statusStyle, ready, workspace, dimmed, waitingOn, notAdopted, hasDependents },
  selected,
  positionAbsoluteX,
}: NodeProps<BarNode>) {
  const { locale, m } = useI18n();
  const { task, phases, blocks, pauses, resume, pending, lead, dueX, dueState } = bar;
  // Where the panel's left edge, plus the pinned label's inset, lies from the bar's left end:
  // positive while the bar starts off screen, and how far a label may move left of the bar otherwise.
  const leftEdge = useStore((state) => pinnedLabelInset - positionAbsoluteX - state.transform[0]);
  // How far the bar reaches left of the panel's edge.
  const offScreen = Math.max(0, leftEdge);
  const refs = (ids: TaskId[]) => ids.map((id) => `#${id}`).join(", ");
  const warnings = [
    notAdopted.length > 0 && m.details.graph.notAdopted(refs(notAdopted)),
    waitingOn.length > 0 && m.details.graph.waitingOn(refs(waitingOn)),
  ].filter((warning): warning is string => typeof warning === "string");
  const severe = notAdopted.length > 0;
  // Waiting alone is nothing to act on, so it stays neutral.
  const warningTone: Tone = severe ? "danger" : "neutral";
  // A paused task whose new prerequisite is done is ready again and drawn like a ready one.
  const faded = isPaused(task) && !ready;
  const behindDue = dueState === "late" || dueState === "overdue";
  // A paused task's dashed line runs on past the bar to now.
  const drawnWidth = Math.max(bar.width, ...pauses.map((pause) => pause.x + pause.width));
  // A label wider than its bar starts after the bar's right end, so no chip sits across the
  // bar's edge or under its handle.
  const label = useRef<HTMLDivElement>(null);
  const title = useRef<HTMLSpanElement>(null);
  // The label's widths: `natural` whole, with its chips; `compact` without its chips; `least`
  // without its chips and with its title cut down to its least width; `fullLeast` the same with its chips.
  const [labelSizes, setLabelSizes] = useState({ natural: 0, compact: 0, least: 0, fullLeast: 0 });
  const labelLeast = labelSizes.least;
  // A label fits only on the work before a wait, so it does not run along the wait into the box after it.
  const labelFits = resume === null ? bar.width : (pauses.at(-1)?.x ?? resume.x);
  // Measuring forces a layout, once per bar. The timeline lays its bars out anew on every render,
  // so the effect depends on this number rather than on `pauses` and `resume`, which are new
  // objects each time: a render that moves no label, such as one for opening the settings,
  // measures nothing.
  useLayoutEffect(() => {
    const element = label.current;
    const name = title.current;
    if (element === null || name === null) {
      return;
    }
    // Measured whole, with the chips the label leaves out while it is short of room.
    const { minWidth, maxWidth } = element.style;
    const { compact } = element.dataset;
    element.style.minWidth = "0";
    element.style.maxWidth = "none";
    delete element.dataset.compact;
    const natural = element.offsetWidth;
    // Measured again with its title at its least width, then without the chips a label short of
    // room leaves out, whole and with its title at its least width. Not as min-content: the label
    // does not wrap, so its min-content holds the whole title. Rounded up, so a label given this
    // width never leaves its title a sliver of a glyph.
    const titleMaxWidth = name.style.maxWidth;
    name.style.maxWidth = "0";
    const fullLeast = Math.ceil(element.getBoundingClientRect().width);
    element.dataset.compact = "";
    const least = Math.ceil(element.getBoundingClientRect().width);
    name.style.maxWidth = titleMaxWidth;
    const compactWhole = element.offsetWidth;
    element.style.minWidth = minWidth;
    element.style.maxWidth = maxWidth;
    if (compact === undefined) {
      delete element.dataset.compact;
    } else {
      element.dataset.compact = compact;
    }
    setLabelSizes({ natural, compact: compactWhole, least, fullLeast });
  }, [labelFits, task.title, workspace, statusLabel]);
  const labelOutside = labelSizes.natural > labelFits;
  // The room from the bar's left end up to the panel's right edge.
  const reach = useStore((state) => Math.floor(state.width - positionAbsoluteX - state.transform[0] - labelEdgeGap));
  // A dependency line leaving the bar starts at its handle's centre and runs right along a stub
  // before it turns; the label starts past it.
  const afterBar = hasDependents
    ? Math.max(drawnWidth + labelGap - 6, bar.width + sourceHandleOffset + timelineEdgeStub + 5)
    : drawnWidth + labelGap - 6;
  // Where the panel ends too soon after the bar, a label that does not fit on it stays on it anyway.
  // It goes after the bar only with room there for its status and a readable title (or the whole
  // label without its chips), and with no less room than it has on the bar, so a long bar keeps a
  // label that runs past it.
  const labelLeft =
    labelOutside &&
    reach - afterBar >=
      Math.max(
        labelMinRoom,
        Math.min(labelSizes.compact, labelLeast + labelTitleRoom),
        Math.min(labelFits, reach),
      )
      ? afterBar
      : 0;
  // A label that would start off screen is pinned to the panel's left edge, behind a chevron
  // saying that the bar goes on to the left.
  const pinned = labelLeft < offScreen;
  // A label on its bar with less reach than its least width moves left, no further than the
  // panel's left edge, so its status ends at the panel's right edge instead of past it. A bar that
  // starts past the panel's right edge keeps its label on it, off screen with the bar.
  const shift = reach > 0 ? Math.min(0, Math.max(reach - labelLeast, leftEdge)) : 0;
  const labelMargin = pinned ? offScreen : labelLeft > 0 ? labelLeft : shift;
  // A label longer than the room left up to the panel's right edge ends with an ellipsis there
  // instead of being cut off.
  const room = Math.max(0, reach - labelMargin);
  // A label too wide for its bar that still stays on it covers the bar's border and dashed pause line,
  // and a label moved left of its bar covers the grid lines, marks, and dependency lines it now sits
  // over (`timelineEdgeClearance` routes lines as if labels start at their bar). A label with
  // no room, of a bar that starts in the panel's right edge gap, is off screen and gets no pill.
  const onBar = ((labelOutside && labelLeft === 0 && !pinned) || labelMargin < 0) && room > 0;
  // A dimmed bar fades its marks, but not its label, which turns muted instead and stays readable.
  const fade = dimmed && "opacity-40";
  return (
    <div
      data-dimmed={dimmed || undefined}
      data-due-state={dueState ?? undefined}
      className="relative h-full w-full"
    >
      <Handle type="target" position={Position.Left} />
      {lead !== null && (
        // The wait before the bar: from the planned time, through the time it became ready.
        <div
          aria-hidden
          className={cn("pointer-events-none absolute top-1/2", fade)}
          style={{ left: lead.x, width: -lead.x }}
        >
          <div className="absolute inset-x-0 top-0 border-t border-dashed border-muted-foreground/70" />
          {lead.planned && (
            <span className="absolute -left-1 -top-1 size-2 rotate-45 border border-muted-foreground bg-background" />
          )}
          {lead.readyX !== null && (
            <span
              className={cn("absolute -top-1 h-2 border-l-2", toneMark.attention)}
              style={{ left: lead.readyX - lead.x }}
            />
          )}
        </div>
      )}
      {pauses.map((pause) => (
        // A pause cuts the bar, like the wait before it: the blocks of work on either side are
        // joined by a dashed line.
        <div
          key={pause.x}
          aria-hidden
          data-pause
          className={cn("pointer-events-none absolute top-1/2 border-t border-dashed border-muted-foreground/70", fade)}
          style={{ left: pause.x, width: pause.width }}
        />
      ))}
      {blocks.map((block) => (
        <div
          key={block.x}
          data-block
          className={cn(
            "absolute inset-y-0 overflow-hidden rounded-md border bg-card shadow-sm",
            selected && "ring-2 ring-primary",
            ready ? barStyles.ready : pending && barStyles.blocked,
            // Green says the work landed; a task concluded without adopting it keeps the plain bar.
            task.status === "done" && !isNotAdopted(task) && barStyles.done,
            faded && barStyles.paused,
            behindDue && barStyles.behindDue,
            fade,
          )}
          style={{ left: block.x, width: block.width }}
        >
          <div className="absolute inset-x-0 bottom-0 h-1.5">
            {phases.map((phase) => (
              <span
                key={phase.x}
                className={cn("absolute inset-y-0", phaseStyles[phase.phase])}
                style={{ left: phase.x - block.x, width: phase.width }}
              />
            ))}
          </div>
        </div>
      ))}
      {dueX !== null && (
        // The end of the due day: a tick on the bar's bottom edge, below the label, so it never
        // crosses the letters. Its hit area is wider than the line, so its own tooltip can be reached.
        <span
          aria-label={m.details.graph.dueOf(task.id)}
          title={m.details.graph.dueAt(task.dueDate === null ? null : formatDueDate(task.dueDate, locale))}
          data-due-mark
          className={cn("absolute bottom-0 flex h-1.5 w-2 justify-center", fade)}
          style={{ left: dueX - 4 }}
        >
          <span className={cn("h-full border-l-2", behindDue ? toneMark.danger : toneMark.neutral)} />
        </span>
      )}
      {/*
        A halo in the background colour keeps grid lines and the Now line from crossing the letters;
        an opaque pill does the same for the border and pause line of a bar the label overflows.
      */}
      <div
        ref={label}
        className={cn(
          "group/label relative flex items-center gap-1.5 whitespace-nowrap px-1.5 pt-1 text-xs [text-shadow:0_0_3px_var(--background),0_0_3px_var(--background)]",
          // Under a finger the label takes taps over the bar's whole height, short of the lines between rows.
          "pointer-coarse:after:absolute pointer-coarse:after:inset-x-0 pointer-coarse:after:top-0 pointer-coarse:after:h-7.5 pointer-coarse:after:content-['']",
          dimmed ? "text-muted-foreground" : "text-card-foreground",
          onBar && "rounded-md bg-background",
        )}
        data-pinned={pinned || undefined}
        data-on-bar={onBar || undefined}
        // The chips show while the whole label fits, or while its title keeps readable room beside them.
        data-compact={room < Math.min(labelSizes.natural, labelSizes.fullLeast + labelTitleRoom) || undefined}
        style={{
          width: "max-content",
          maxWidth: room,
          ...(labelMargin !== 0 ? { marginLeft: labelMargin } : { minWidth: Math.min(bar.width, room) }),
        }}
      >
        {pinned && (
          <ChevronLeft
            role="img"
            aria-label={m.details.graph.earlier(task.id)}
            className="-ml-1 size-3.5 shrink-0 text-muted-foreground"
          />
        )}
        {/*
          The title takes the room first and a long workspace name what is left, and the status never
          gives way, so it stays readable while the title ends with an ellipsis. Short of room, the
          label leaves out the workspace and the type, which the hover card shows.
        */}
        {workspace !== null && (
          <span className="min-w-12 max-w-max grow basis-0 truncate rounded-sm bg-muted px-1 text-muted-foreground group-data-compact/label:hidden">
            {workspace}
          </span>
        )}
        <TaskTypeBadge type={task.taskType} className="bg-card px-1 leading-4 group-data-compact/label:hidden" />
        <span className="tabular-nums text-muted-foreground">#{task.id}</span>
        <span ref={title} className="min-w-[2em] max-w-max grow-[100] basis-0 truncate font-semibold">
          {task.title}
        </span>
        {task.autopilot && <AutopilotIcon id={task.id} />}
        {warnings.length > 0 && (
          <TriangleAlert
            role="img"
            aria-label={m.details.graph.warnings(task.id, warnings.join("; "))}
            data-severe={severe || undefined}
            data-tone={warningTone}
            className={cn("size-3.5 shrink-0", toneText[warningTone])}
          >
            <title>{warnings.join("\n")}</title>
          </TriangleAlert>
        )}
        <span className={cn("ml-auto shrink-0 rounded-full px-1.5 font-medium", statusStyle)}>{statusLabel}</span>
      </div>
      <Handle type="source" position={Position.Right} />
    </div>
  );
}

/**
 * Marks a task set for agent auto-start with the bot icon the timeline filter's chip shows, in
 * that chip's `info` tone so it stands apart from the neutral and danger warning icons. Shown
 * only while Dori is connected, as the chip is.
 */
function AutopilotIcon({ id }: { id: TaskId }) {
  const m = useMessages();
  if (useDoriConnected() !== true) return null;
  return (
    <Bot
      role="img"
      aria-label={m.details.graph.autopilotOf(id)}
      className={cn("size-3.5 shrink-0", toneText.info)}
    >
      <title>{m.details.graph.autopilotMark}</title>
    </Bot>
  );
}
