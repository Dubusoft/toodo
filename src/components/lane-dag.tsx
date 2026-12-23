import { useEffect, useLayoutEffect, useRef, useState, type ReactNode, type RefObject } from "react";
import { createPortal } from "react-dom";
import { Bot, CircleCheck, Scan, ZoomIn, ZoomOut } from "lucide-react";
import { Badge } from "@astryxdesign/core/Badge";
import { ButtonGroup } from "@astryxdesign/core/ButtonGroup";
import {
  BaseEdge, getNodesBounds, getViewportForBounds, Handle, Position, ReactFlow, useReactFlow, useStore, useStoreApi,
  type EdgeProps, type NodeProps, type XYPosition,
} from "@xyflow/react";
import "@xyflow/react/dist/style.css";
import { IconButton } from "@/components/button";
import {
  layoutGraph, RUN_INSET, runNodeId, runProgress, runStatus, runTone, subagentsNodeId, subagentSummary, useTextMeasure,
  WAVE_INSET, waveNodeId, type DagMessages, type GraphLayout, type RoutedEdge, type Runner, type RunNode, type StepData,
  type StepLook, type StepNode, type SubagentData, type SubagentNode, type SubagentsNode, type WaveNode,
} from "@/components/lane-dag/layout";
import { age, useNow } from "@/components/supervisor-status-panel";
import { toneBadges } from "@/components/task-common";
import { panDuration } from "@/components/timeline/geometry";
import { useMessages } from "@/lib/i18n";
import { typeChip } from "@/lib/status-styles";
import type { SupervisorDagRun, SupervisorLaneDag } from "@/lib/supervisor-status";
import { cn } from "@/lib/utils";

/**
 * The zoom the graph is fitted within, never larger than life nor too small to read, its text (`TEXT_SIZE`) drawn at
 * 9 pixels at the least, and the margin around it.
 */
const MIN_ZOOM = 0.75;
const MAX_ZOOM = 1;
const FIT_PADDING = 0.1;
/**
 * How far short of the margin a fit leaves the panel's scroll range stops on each side of the graph, in pixels
 * (`scrollAxis`): React Flow rounds a fit's margin down to whole pixels, and moves the graph a pixel over where its
 * arithmetic leaves the margin on one side a hair short, so that the margin of a fitted graph may reach up to two
 * pixels past the view. Stopping short of it, a fit shows no scrollbars.
 */
const FIT_SLACK = 2;
/**
 * The zoom the user may take the graph to with its zoom buttons or a pinch (`ZoomControls`): further out than a fit
 * goes, to take in a wide graph whole, and further in, to read a box's small text.
 */
const MIN_USER_ZOOM = 0.2;
const MAX_USER_ZOOM = 2;
/** A zoom button, as large as a fingertip on a phone. */
const ZOOM_BUTTON = "max-md:min-h-11 max-md:min-w-11";
/**
 * The least and the most height of the graph's panel, in pixels: room for one row of steps, and a limit past which a
 * tall graph is drawn smaller rather than push the lane's terminal below it out of view. The panel never takes more
 * than the room it is given, and one that fills that room (`LaneGraph`'s `fill`) takes all of it, however tall.
 */
const MIN_GRAPH_HEIGHT = 96;
const MAX_GRAPH_HEIGHT = 480;
const pointHandle = { width: 0, height: 0, minWidth: 0, minHeight: 0, border: 0 };

/**
 * `run` with the status the graph draws it with. omo settles a run as failed or cancelled once, and a step it revives
 * afterwards (`send` to a failed step) runs and completes without settling the run again: the run keeps that status
 * with no step failed or cancelled any more, and a step skipped for the failure stays skipped. Such a run has got past
 * its failure, so it is drawn by its steps: running while one of them runs or is scheduled, and completed once none
 * is, its skipped steps still drawn as skipped and counted as not done in its progress.
 */
function shownRun(run: SupervisorDagRun): SupervisorDagRun {
  const { failed = 0, cancelled = 0, running = 0, scheduled = 0 } = run.counts;
  if ((run.status !== "failed" && run.status !== "cancelled") || failed + cancelled > 0) return run;
  return { ...run, status: running + scheduled > 0 ? "running" : "completed" };
}

/** Whether the user asks for less motion: the dashed edges out of a running step then stay still. */
const lessMotion = () => window.matchMedia?.("(prefers-reduced-motion: reduce)").matches ?? false;

/** A state line as a box and the screen reader's lists say it: the state, then how long, when there is a time to say. */
const stateLine = (detail: string, duration: string | null) => (duration === null ? detail : `${detail} · ${duration}`);

/**
 * What a step runs after, `after` being the names of the steps it depends on, as its box's title and the screen
 * reader's list say it; null when it depends on none.
 */
const afterText = (after: readonly string[], t: DagMessages) => (after.length > 0 ? t.after(after.join(", ")) : null);

/**
 * The classes that wrap text to its box between words, never inside a Hangul word, as the graph counts its lines
 * (`wrapLines`), and break a word wider than a line anywhere, so that a word never overflows (`break-words-keep`).
 */
const wrapText = "whitespace-normal break-words-keep";

/** The style that cuts text short past `lines` lines, ending the last with an ellipsis. */
const clamp = (lines: number) => ({
  display: "-webkit-box",
  WebkitBoxOrient: "vertical" as const,
  WebkitLineClamp: lines,
  overflow: "hidden",
});

/**
 * Draws a routed edge: a move to its start, then for each leg a straight line to where the leg starts and one cubic
 * curve with its control points at the leg's `bends`, then a straight line to its end. A line is left out where the
 * path is already at its point, so an edge between adjacent columns is a single curve. Each curve leaves and meets
 * the card edges level, so the edge enters its target horizontally.
 */
function DependencyEdge({ id, data, style }: EdgeProps<RoutedEdge>) {
  if (data === undefined) return null;
  const { start, end, legs } = data;
  const path = [`M ${start.x},${start.y}`];
  let here = start;
  const lineTo = ({ x, y }: XYPosition) => {
    if (x !== here.x || y !== here.y) path.push(`L ${x},${y}`);
  };
  for (const { from, to, bends: [first, second] } of legs) {
    lineTo(from);
    path.push(`C ${first},${from.y} ${second},${to.y} ${to.x},${to.y}`);
    here = to;
  }
  lineTo(end);
  return <BaseEdge id={id} path={path.join(" ")} style={style} />;
}

const nodeTypes = { run: RunView, step: StepView, wave: WaveView, subagents: SubagentsView, subagent: SubagentView };
const edgeTypes = { dependency: DependencyEdge };

/**
 * The box of a step, or of a subagent, in parts that read apart: its name, the first line of which a subagent's box
 * ends with a tag, `tag`, that tells it from a step's: an outlined chip, as a type is drawn (`typeChip`), with an
 * agent's icon; its state line, which starts with its state's icon and ends with how long it has run, ran, or waited;
 * then, each once omo has said it, how far it has got, muted (`stepMeta`); what runs it, its category or agent as a
 * chip on a line of its own and its model muted on the lines below (`Runner`); and, below a rule, its latest line of
 * output. The name, the chip, the model, and the output wrap, breaking long unbroken words; the name, the chip, and the
 * model read in full, and the graph measures the lines they take (`boxLines`) and makes the box as tall. The state
 * line and how far the step has got are short and keep to a line each, cut short to the box only were they wider than
 * it, the state line before its time. The output is cut at `outputLines` lines, ending with an ellipsis. The box's
 * title says it all, the full output too, the runner in one line (`Runner.text`), what the step runs after (`after`),
 * and `error`, why it failed. Every box paints the card color beneath its tint. A dimmed step drops its tint for the
 * card's border and fill, so that the steps still running stand out; its text, unfaded, still reads at 4.5:1 or more.
 * The box fills the node React Flow places it in, and a step includes the handles React Flow uses to link edges.
 */
function StepBox({
  state,
  name,
  detail,
  duration,
  runner,
  meta,
  output,
  error,
  look,
  dimmed = false,
  outputLines,
  after = null,
  handles = false,
  tag,
}: {
  state: string;
  name: string;
  detail: string;
  duration: string | null;
  runner: Runner | null;
  meta: string | null;
  output: string | undefined;
  error: string | undefined;
  look: StepLook;
  dimmed?: boolean;
  outputLines: number;
  after?: string | null;
  handles?: boolean;
  tag?: string;
}) {
  const Icon = look.icon;
  const title = [name, stateLine(detail, duration), runner?.text ?? null, meta, after, output ?? null, error ?? null]
    .filter((line) => line !== null)
    .join("\n");
  const appearance = (
    <div
      className={cn(
        "flex size-full flex-col justify-center rounded-md border px-2 py-1 text-xs text-foreground",
        look.box,
        // `cn` drops a class of the tint only for a later one of the same variant, so the dark ones are named too.
        dimmed && "border-border bg-card dark:border-border dark:bg-card",
      )}
    >
      {handles && <Handle type="target" position={Position.Left} isConnectable={false} style={pointHandle} />}
      {/* Its lines are exactly a step's line (`STEP_LINE_HEIGHT`): `text-xs`'s own line is a hair short of it, which
          WebKit rounds down, so that a tag as tall as a line would reach into the name's second line and narrow it too. */}
      <span className={cn("font-medium leading-4", wrapText)}>
        {tag !== undefined && (
          // Its text's line is 14 pixels, so that with its border the tag is no taller than a line. It floats at the end
          // of the name's first line, which the graph measures as narrower by the room it takes (`subagentLines`).
          <span
            className={cn(
              "float-end ms-1 flex items-center gap-0.5 rounded-sm border px-1 leading-3.5 whitespace-nowrap",
              typeChip,
            )}
          >
            <Bot aria-hidden className="size-3 shrink-0" />
            {tag}
          </span>
        )}
        {name}
      </span>
      <span className={cn("flex min-w-0 items-center gap-1", look.text)}>
        <Icon aria-hidden className={cn("size-3 shrink-0", state === "running" && "motion-safe:animate-spin")} />
        <span className="flex min-w-0">
          <span className="truncate">{detail}</span>
          {duration !== null && <span className="shrink-0 whitespace-pre tabular-nums">{` · ${duration}`}</span>}
        </span>
      </span>
      {meta !== null && <span className="truncate tabular-nums text-muted-foreground">{meta}</span>}
      {runner !== null && (
        <>
          {runner.kind !== null && (
            // Its text's line is 14 pixels, so that with its border the chip is no taller than a line. It starts a
            // line of its own, as wide as its text.
            <span className={cn("self-start rounded-sm border px-1 leading-3.5 font-medium", typeChip, wrapText)}>
              {runner.kind}
            </span>
          )}
          {runner.model !== null && <span className={cn("text-muted-foreground", wrapText)}>{runner.model}</span>}
        </>
      )}
      {output !== undefined && (
        <span
          style={clamp(outputLines)}
          className={cn("mt-1 border-t border-border pt-1 text-foreground/80", wrapText)}
        >
          {output}
        </span>
      )}
      {handles && <Handle type="source" position={Position.Right} isConnectable={false} style={pointHandle} />}
    </div>
  );
  return (
    <div
      data-state={state}
      data-dimmed={dimmed || undefined}
      title={title}
      // React Flow takes pointer events from these nodes. The box takes them back so its title shows on hover
      // and a drag on it still pans.
      className="pointer-events-auto size-full rounded-md bg-card"
    >
      {appearance}
    </div>
  );
}

/**
 * A step's box (`StepBox`) in the node React Flow places it in, its output cut to the lines its box has left for it
 * (`outputLines`, at most `OUTPUT_LINES`), and its title saying what the step runs after (`afterText`), and why it
 * failed when it did.
 */
function StepView({
  data: { step, name, detail, duration, runner, meta, look, after, dimmed, outputLines },
}: NodeProps<StepNode>) {
  const t = useMessages().details.lane.dag;
  return (
    <StepBox
      state={step.state}
      name={name}
      detail={detail}
      duration={duration}
      runner={runner}
      meta={meta}
      output={step.output}
      error={step.state === "failed" ? step.error : undefined}
      look={look}
      dimmed={dimmed}
      outputLines={outputLines}
      after={afterText(after, t)}
      handles
    />
  );
}

/**
 * A subagent's box (`StepBox`) in the node React Flow places it in, with the tag that tells it from a step's, its
 * output cut to the lines its box has left for it (`outputLines`, at most `OUTPUT_LINES`), and its title saying why it
 * failed when it is drawn failed.
 */
function SubagentView({
  data: { task, name, detail, duration, runner, meta, look, error, outputLines },
}: NodeProps<SubagentNode>) {
  const tag = useMessages().details.lane.subagents.tag;
  return (
    <StepBox
      state={task.state}
      name={name}
      detail={detail}
      duration={duration}
      runner={runner}
      meta={meta}
      output={task.output}
      error={error}
      look={look}
      outputLines={outputLines}
      tag={tag}
    />
  );
}

/**
 * A wave's column, as tall as the graph and as wide as a step's box and the room around it (`STEP_WIDTH`): its
 * label, in the row above its steps, marked when the run is working on that wave, and after a check when the wave is
 * done. The label sits below the row of the run's label, at `top`, where the other waves' labels do.
 */
function WaveView({ data: { index, label, text, current, done, top } }: NodeProps<WaveNode>) {
  return (
    <div className="relative size-full">
      <span
        data-wave={index}
        data-current={current ? "true" : undefined}
        data-done={done ? "true" : undefined}
        style={{ left: WAVE_INSET, top: top + WAVE_INSET }}
        className={cn("absolute flex items-center gap-1 whitespace-nowrap text-xs leading-none font-medium", text)}
      >
        {done && <CircleCheck aria-hidden className="size-3 shrink-0" />}
        {label}
      </span>
    </div>
  );
}

/** The box around a group of the graph's boxes, a run's or the subagents', as tall as the graph. */
const groupBox = "relative size-full rounded-lg border bg-muted/40";

/**
 * The row at the top of a group's box that says what the group is, `children`, one piece after another. The row wraps,
 * breaking long unbroken words, so that a name reads in full however narrow the box is; the graph measures the lines
 * it takes and starts every group's boxes below the row with the most (`runTopOf`).
 */
function GroupLabel({ children }: { children: ReactNode }) {
  return (
    <div
      style={{ left: RUN_INSET, right: RUN_INSET, top: RUN_INSET }}
      // Its lines are 16 pixels, as a step's are, and it is pulled up by their half-leading (`-mt-0.5`), so that a
      // label of one line sits where the label of a line of 12 pixels did.
      className={cn("absolute -mt-0.5 text-xs leading-4", wrapText)}
    >
      {children}
    </div>
  );
}

/**
 * A run's box around its waves and steps, with a row at its top that says the run's name, its status in the status's
 * color, and its progress (`GroupLabel`).
 */
function RunView({ data: { index, name, status, text, progress } }: NodeProps<RunNode>) {
  return (
    <div data-run={index} className={groupBox}>
      <GroupLabel>
        <span className="me-1 font-medium text-foreground">{name}</span>{" "}
        <span className={cn("me-1", text)}>{status}</span>{" "}
        <span className="tabular-nums text-muted-foreground">{progress}</span>
      </GroupLabel>
    </div>
  );
}

/**
 * The subagents' box around their boxes, with a row at its top that says their title and how many of them run, out of
 * how many (`GroupLabel`).
 */
function SubagentsView({ data: { title, summary } }: NodeProps<SubagentsNode>) {
  return (
    <div data-subagents="true" className={groupBox}>
      <GroupLabel>
        <span className="me-1 font-medium text-foreground">{title}</span>{" "}
        <span className="tabular-nums text-muted-foreground">{summary}</span>
      </GroupLabel>
    </div>
  );
}

/**
 * A step as the screen reader's list of a run's steps says it: its name, its state line with how long it has run, ran,
 * or waited, what runs it, how far it has got, what it runs after, its latest line of output, and why it failed.
 */
function stepText({ step, name, detail, duration, runner, meta, after }: StepData, t: DagMessages): string {
  return [
    `${name}: ${stateLine(detail, duration)}`,
    runner?.text ?? null,
    meta,
    afterText(after, t),
    step.output ?? null,
    step.state === "failed" ? (step.error ?? null) : null,
  ]
    .filter((part) => part !== null)
    .join(", ");
}

/**
 * A subagent as the screen reader's list of a lane's subagents says it: its name, its state line with how long it has
 * run, ran, or waited, what runs it, how far it has got, its latest line of output, and why it failed.
 */
function subagentText({ task, name, detail, duration, runner, meta, error }: SubagentData): string {
  return [`${name}: ${stateLine(detail, duration)}`, runner?.text ?? null, meta, task.output ?? null, error ?? null]
    .filter((part) => part !== null)
    .join(", ");
}

/**
 * The nodes to fit the view to in a panel `width` pixels wide: when the whole graph, at the least zoom, is wider than
 * the panel, the waves the run in focus is working on, or that run's box when it is at none, or the subagents' box when
 * the lane has no runs, and undefined (the whole graph) otherwise. A wave and a box span the graph's full height, so
 * fitting them keeps the zoom the panel's height was sized for (in a panel that fills a taller room, the zoom that fits
 * their width) and centers them, what the run in focus has passed to their left and what is still to come to their
 * right, instead of centering a graph whose current waves may be off screen.
 */
function focusOf(layout: GraphLayout, width: number): { id: string }[] | undefined {
  if (layout.width * (1 + FIT_PADDING) * MIN_ZOOM <= width) return undefined;
  const { focus } = layout;
  if (focus === null) return [{ id: subagentsNodeId }];
  const { active } = layout.runs[focus];
  if (active.length === 0) return [{ id: runNodeId(focus) }];
  return active.map((x) => ({ id: waveNodeId(focus, x) }));
}

/**
 * How the graph is fitted to `nodes`, those in focus or the whole graph (`focusOf`): with the margin around them, and
 * within the zoom of a fit (`MIN_ZOOM`, `MAX_ZOOM`), however far the user may zoom (`MIN_USER_ZOOM`, `MAX_USER_ZOOM`).
 */
function fitOptions(nodes: { id: string }[] | undefined) {
  return { padding: FIT_PADDING, nodes, minZoom: MIN_ZOOM, maxZoom: MAX_ZOOM };
}

/**
 * Fits the graph to its panel again when a run or a subagent comes or goes or a step moves, the panel changes size, or
 * the nodes in focus change, the view moving there as the timeline pans. The waves a run is working on change, and
 * another run comes into focus, without any step moving, so `focus` names the nodes in focus (or is empty for the whole
 * graph) to refit then. Only a change from the previous fit warrants a pan, not a replay of the mount effect in
 * Strict Mode. Once the user has zoomed (`held`), it fits nothing, so that the lane's live updates do not snap their
 * zoom back, until they fit the view again (`ZoomControls`).
 */
function FitOnChange({
  layout,
  focus,
  nodes,
  held,
}: {
  layout: string;
  focus: string;
  nodes: { id: string }[] | undefined;
  held: RefObject<boolean>;
}) {
  const { fitView } = useReactFlow();
  const width = useStore((state) => state.width);
  const height = useStore((state) => state.height);
  const previous = useRef({ layout, width, height, focus });
  useEffect(() => {
    const last = previous.current;
    if (layout === last.layout && width === last.width && height === last.height && focus === last.focus) return;
    previous.current = { layout, width, height, focus };
    if (!held.current) void fitView({ ...fitOptions(nodes), duration: panDuration() });
  }, [layout, width, height, focus]);
  return null;
}

/**
 * Where the panel's view is in its scroll range along one axis, `offset`, and how far from the range's start the graph
 * reaches, `reach`, in pixels, where React Flow draws the graph from `start` for `length` pixels in a view `view`
 * pixels long. The range spans the view and the graph with the margin a fit leaves around it, the view less the share a
 * fitted graph takes of it split between its two sides (`FIT_PADDING`), short of it by `FIT_SLACK`. A graph that keeps
 * to the view, fitted, zoomed out, or fitted but stopped at its least zoom short of that margin, has nothing to scroll:
 * the range is the view, which is at its start, and the graph reaches no further.
 */
function scrollAxis(start: number, length: number, view: number): { offset: number; reach: number } {
  if (start >= 0 && start + length <= view) return { offset: 0, reach: 0 };
  const margin = (view - view / (1 + FIT_PADDING)) / 2 - FIT_SLACK;
  const offset = Math.max(0, margin - start);
  return { offset, reach: offset + start + length + margin };
}

/**
 * Keeps the panel's scroller (`scroller`) and React Flow's view of the graph (`layout`) in step, both ways. As the view
 * zooms or pans, the scroller's spacer (`spacer`) spans the view and the graph at its zoom with the margin around it
 * (`scrollAxis`), and the scroller is scrolled to where the view is in that span: zoomed in, its scrollbars reach each
 * end of the graph, and fitted or zoomed out, with nothing past the view, they are gone. The span takes the view's
 * size from CSS (`100%`) rather than from React Flow's, so that a scrollbar that narrows the view as it comes adds
 * nothing to scroll of its own. As the scroller scrolls, the view pans as far, with no event, so that, as a drag's pan
 * does, it holds no zoom (`held`). A difference of less than a pixel either way is left alone, so that neither undoes
 * the other's rounding.
 */
function ScrollSync({
  layout: { width: graphWidth, height: graphHeight },
  scroller,
  spacer,
}: {
  layout: GraphLayout;
  scroller: RefObject<HTMLDivElement | null>;
  spacer: RefObject<HTMLDivElement | null>;
}) {
  const store = useStoreApi();
  const { setViewport } = useReactFlow();
  const transform = useStore((state) => state.transform);
  const width = useStore((state) => state.width);
  const height = useStore((state) => state.height);
  useLayoutEffect(() => {
    const element = scroller.current;
    const space = spacer.current;
    if (element === null || space === null) return;
    const [x, y, zoom] = transform;
    const across = scrollAxis(x, graphWidth * zoom, width);
    const down = scrollAxis(y, graphHeight * zoom, height);
    space.style.width = `${across.reach}px`;
    space.style.minWidth = `calc(100% + ${across.offset}px)`;
    space.style.height = `${down.reach}px`;
    space.style.minHeight = `calc(100% + ${down.offset}px)`;
    if (Math.abs(element.scrollLeft - across.offset) >= 1) element.scrollLeft = across.offset;
    if (Math.abs(element.scrollTop - down.offset) >= 1) element.scrollTop = down.offset;
  }, [transform, width, height, graphWidth, graphHeight]);
  useEffect(() => {
    const element = scroller.current;
    if (element === null) return;
    const pan = () => {
      const { transform: [x, y, zoom], width, height } = store.getState();
      const dx = element.scrollLeft - scrollAxis(x, graphWidth * zoom, width).offset;
      const dy = element.scrollTop - scrollAxis(y, graphHeight * zoom, height).offset;
      if (Math.abs(dx) >= 1 || Math.abs(dy) >= 1) void setViewport({ x: x - dx, y: y - dy, zoom });
    };
    element.addEventListener("scroll", pan, { passive: true });
    return () => element.removeEventListener("scroll", pan);
  }, [graphWidth, graphHeight]);
  return null;
}

/**
 * The buttons that zoom the graph in and out and fit it to its panel again, a group drawn in `host`, the panel's top
 * right corner, through a portal: outside the graph, which screen readers skip, yet within React Flow's context.
 * Zooming holds the zoom the user chose (`held`) against the fits that follow the lane's live updates (`FitOnChange`);
 * fitting the view as those fits do, to `nodes` (`focusOf`), lets them fit it again. None of them changes data
 * (`changesData`), so they stay enabled while the server is unreachable.
 */
function ZoomControls({ host, nodes, held }: { host: HTMLElement; nodes: { id: string }[] | undefined; held: RefObject<boolean> }) {
  const t = useMessages().details.lane.dag;
  const { zoomIn, zoomOut, fitView } = useReactFlow();
  const zoom = (by: typeof zoomIn) => () => {
    held.current = true;
    void by({ duration: panDuration() });
  };
  const fit = () => {
    held.current = false;
    void fitView({ ...fitOptions(nodes), duration: panDuration() });
  };
  return createPortal(
    <ButtonGroup label={t.zoom} size="sm" elevation="low">
      <IconButton label={t.zoomIn} tooltip={t.zoomIn} icon={<ZoomIn />} className={ZOOM_BUTTON} onClick={zoom(zoomIn)} />
      <IconButton label={t.zoomOut} tooltip={t.zoomOut} icon={<ZoomOut />} className={ZOOM_BUTTON} onClick={zoom(zoomOut)} />
      <IconButton label={t.fitView} tooltip={t.fitView} icon={<Scan />} className={ZOOM_BUTTON} onClick={fit} />
    </ButtonGroup>,
    host,
  );
}

/**
 * The height of the panel `layout` is drawn in when the panel is `width` pixels wide, unless its room is less tall:
 * the graph's height at the zoom that fits its width, with the margin around it, kept within the panel's least and
 * most height.
 */
function panelHeight(layout: GraphLayout, width: number): number {
  const zoom = Math.min(MAX_ZOOM, Math.max(MIN_ZOOM, width / ((1 + FIT_PADDING) * layout.width)));
  return Math.min(MAX_GRAPH_HEIGHT, Math.max(MIN_GRAPH_HEIGHT, Math.ceil(layout.height * zoom * (1 + FIT_PADDING))));
}

/**
 * The graph of a lane's runs and subagents, laid out as `layout`, in a panel as tall as the graph is at the zoom that
 * fits it to the panel's width (`panelHeight`), or, filling (`fill`), as tall as the room it is given; fitted to it (to
 * the waves the run in focus is working on, or that run's box, or the subagents' box of a lane with no runs, when the
 * whole graph is too wide for the panel, `focusOf`). The panel is never taller than the room it is given, shrinking to
 * a room less tall than its height, so that the panel alone scrolls the graph, never the window around it. React Flow
 * draws the graph read-only: nothing is dragged, connected, selected, or deleted, and dragging pans the view. Buttons
 * at the panel's top right zoom the view in and out, as a pinch does, from `MIN_USER_ZOOM` to `MAX_USER_ZOOM`, past the
 * zoom a fit keeps to, and fit it again (`ZoomControls`); a zoom the user chose holds until they fit the view again
 * (`FitOnChange`). The panel scrolls as far as the graph reaches past its view at its zoom, a scroll panning the view
 * as a drag does (`ScrollSync`): zoomed in, or fitted where the graph is larger than the view even at the least zoom
 * a fit keeps to (`MIN_ZOOM`), its scrollbars and the wheel reach each end of the graph, and otherwise, fitted or
 * zoomed out, the graph keeps to the view, the panel has nothing to scroll, and the wheel scrolls past the graph. The
 * graph is drawn for the eye: a screen reader cannot read inside React Flow's application role, so a list for each
 * run that it reads says the same of the run's steps, a list of the subagents says the same of them, and the line
 * above the graph says which waves the run in focus is working on.
 */
function LaneGraph({ layout, fill }: { layout: GraphLayout; fill: boolean }) {
  const { dag: t, subagents: s } = useMessages().details.lane;
  const box = useRef<HTMLDivElement>(null);
  // The panel's scroller, which scrolls as far as the graph reaches past its view, and the scroller's spacer, which
  // spans as far (`ScrollSync`).
  const scroller = useRef<HTMLDivElement>(null);
  const spacer = useRef<HTMLDivElement>(null);
  // The panel's top right corner, where the zoom buttons are drawn (`ZoomControls`), clear of the scroller's vertical
  // scrollbar, and in view however far the graph is scrolled, as the panel is never taller than its room. It lays the
  // app's background under the buttons, whose own fill would let the graph show through.
  const [zoomHost, setZoomHost] = useState<HTMLDivElement | null>(null);
  // Whether the user has zoomed the view, which holds their zoom until they fit the view again, and the zoom the view
  // had when their latest gesture started: a gesture that leaves it at another zoom was a pinch, and holds it, while a
  // drag only pans, as a scroll does (`ScrollSync`), and leaves the view to be fitted as before.
  const held = useRef(false);
  const gestureZoom = useRef(0);
  // The size of the scroller's view, where React Flow draws: the panel's, less the scroller's scrollbars, read before
  // the first paint so that React Flow draws the graph fitted from the start, and again whenever it changes, as when a
  // scrollbar comes or goes or the panel's room changes; and the width of the vertical scrollbar, which the zoom
  // buttons keep clear of. The panel's height follows from the view's width, unless the panel fills its room: CSS sets
  // the height of such a panel, and keeps any panel within its room.
  const [width, setWidth] = useState<number | null>(null);
  const [viewHeight, setViewHeight] = useState(0);
  const [scrollbar, setScrollbar] = useState(0);
  const measure = () => {
    const element = scroller.current;
    if (element === null) return;
    setWidth(element.clientWidth);
    setViewHeight(element.clientHeight);
    setScrollbar(element.offsetWidth - element.clientWidth);
  };
  useLayoutEffect(() => {
    const element = scroller.current;
    if (box.current === null || element === null) return;
    // Sized at once, not at the next render, so that the panel is at its height from its first paint.
    if (!fill) box.current.style.height = `${panelHeight(layout, element.clientWidth)}px`;
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(element);
    return () => observer.disconnect();
  }, [fill]);
  const focus = focusOf(layout, width ?? 0);
  // React Flow starts its pan and zoom at the default viewport before it applies the queued fit. Give it the same
  // bounds and zoom limits up front, so even that first frame shows the waves in focus rather than the graph's origin.
  const bounds = focus === undefined
    ? { x: 0, y: 0, width: layout.width, height: layout.height }
    : getNodesBounds(layout.nodes.filter((node) => focus.some(({ id }) => id === node.id)));
  // The height inside the panel's border, where the scroller is, unless the panel fills its room or that room is less
  // tall. The view is measured again as soon as a new layout changes it, so that React Flow takes the view's height
  // before the panel is drawn, rather than once the resize is observed.
  const height = panelHeight(layout, width ?? 0);
  useLayoutEffect(measure, [height]);
  return (
    <div
      ref={box}
      style={fill ? undefined : { height }}
      // At its height, or filling the room the window's body has, and never taller than that room (`min-h-0`), so that
      // its scroller, not the body, scrolls what does not fit.
      className={cn("relative box-content min-h-0 overflow-hidden border-t", fill && "flex-1")}
    >
      {/* The scroller fills the panel, and its spacer spans as far as the graph reaches past the view (`ScrollSync`).
          React Flow, as large as the view, sticks to the view's top left corner however far the scroller scrolls, and
          the spacer clips it, so that only that reach scrolls, even while React Flow is still as large as a view that
          a scrollbar has just narrowed. Screen readers skip the graph, and the keyboard skips the scroller. */}
      <div ref={scroller} aria-hidden tabIndex={-1} className="absolute inset-0 overflow-auto">
        <div ref={spacer} className="overflow-clip">
          {width !== null && (
            <div style={{ width, height: viewHeight }} className="sticky top-0 left-0">
              <ReactFlow
                nodes={layout.nodes}
                edges={layout.edges}
                nodeTypes={nodeTypes}
                edgeTypes={edgeTypes}
                width={width}
                height={viewHeight}
                defaultViewport={getViewportForBounds(bounds, width, viewHeight, MIN_ZOOM, MAX_ZOOM, FIT_PADDING)}
                fitView
                fitViewOptions={fitOptions(focus)}
                minZoom={MIN_USER_ZOOM}
                maxZoom={MAX_USER_ZOOM}
                nodesDraggable={false}
                nodesConnectable={false}
                nodesFocusable={false}
                edgesFocusable={false}
                elementsSelectable={false}
                disableKeyboardA11y
                deleteKeyCode={null}
                selectionKeyCode={null}
                multiSelectionKeyCode={null}
                // The wheel scrolls the panel while the graph reaches past its view (`ScrollSync`), and otherwise
                // the lane's view past the graph, as it would past a picture. A pinch zooms it (`zoomOnPinch`), and
                // so does the wheel with Ctrl held, as a trackpad's pinch arrives.
                zoomOnScroll={false}
                zoomOnDoubleClick={false}
                preventScrolling={false}
                proOptions={{ hideAttribution: true }}
                // A gesture of the user's comes with its event; a fit, a zoom button's zoom, or the pan of a scroll
                // with none.
                onMoveStart={(event, { zoom }) => {
                  if (event !== null) gestureZoom.current = zoom;
                }}
                onMove={(event, { zoom }) => {
                  if (event !== null && zoom !== gestureZoom.current) held.current = true;
                }}
              >
                <FitOnChange
                  layout={layout.key}
                  focus={focus?.map((node) => node.id).join(",") ?? ""}
                  nodes={focus}
                  held={held}
                />
                <ScrollSync layout={layout} scroller={scroller} spacer={spacer} />
                {zoomHost !== null && <ZoomControls host={zoomHost} nodes={focus} held={held} />}
              </ReactFlow>
            </div>
          )}
        </div>
      </div>
      {layout.runs.map(({ run, name, steps }) => (
        <ol key={run.runId} aria-label={t.steps(name)} className="sr-only">
          {steps.map((step) => (
            <li key={step.step.id}>{stepText(step, t)}</li>
          ))}
        </ol>
      ))}
      {layout.subagents.length > 0 && (
        <ol aria-label={s.list} className="sr-only">
          {layout.subagents.map((subagent) => (
            <li key={subagent.task.id}>{subagentText(subagent)}</li>
          ))}
        </ol>
      )}
      <div
        ref={setZoomHost}
        style={{ marginInlineEnd: scrollbar }}
        className="absolute end-2 top-2 flex rounded-lg bg-background"
      />
    </div>
  );
}

/**
 * A lane's workflow: its workflow (mass-ulw) runs and the subagents its omo spawned outside them, `dag`, which holds
 * at least one of either, as it last reported them (live while it works), drawn as one graph: each run in a box of its
 * own, oldest first, with a labeled column for each of its waves and the waves it is working on set apart while it is
 * running or paused, and the subagents in a box after the runs' (`LaneGraph`). Above it a line says the name, status,
 * and progress of the run in focus, the newest one running or paused, else the newest, which of its waves it is
 * working on when it has more than one, and how long ago the lane reported its workflow; when the graph is wider than
 * its panel, those waves, or that run's box, are kept in view. With no runs, the line says how many of the subagents
 * run, out of how many, instead, and their box is kept in view. The user may zoom the graph with the buttons at its
 * top right or a pinch, a zoom that holds through the lane's live updates until they fit the view again, and scroll it
 * to each of its ends where it reaches past its panel at that zoom.
 * Like the lane's terminal (`ScreenSection` in `lane-view.tsx`), the workflow is one window: a bordered box
 * whose title bar holds that heading's line over the graph. The line is always one line of the height the panels'
 * header rows share: the run's name is shortened with an ellipsis first, and then, as the window narrows, the wave
 * progress, the run's progress, and the report's age give way (kept for screen readers) so that nothing wraps. It
 * keeps the app's theme rather than the terminal's dark one, so the graph's boxes and badges read as they do elsewhere
 * in the app. Given less height than the graph needs,
 * the window keeps its title bar and its bottom edge in view, and the graph's panel takes at most the room the title
 * bar leaves and scrolls the graph itself, as the terminal's window scrolls its screen.
 * Filling (`fill`), as the lane's view has it on the right half of a wide window, or on a narrow one while its switch
 * shows the workflow (`LaneView`), it takes the height it is given, and the graph's panel takes all of it the heading
 * leaves.
 */
export function LaneDag({ dag, fill = false }: { dag: SupervisorLaneDag; fill?: boolean }) {
  const m = useMessages();
  const t = m.details.lane.dag;
  const s = m.details.lane.subagents;
  const now = useNow();
  const measure = useTextMeasure();
  const layout = layoutGraph(dag.runs.map(shownRun), dag.tasks ?? [], now, t, s, measure, lessMotion());
  const focused = layout.focus === null ? null : layout.runs[layout.focus];
  return (
    <div
      className={cn(
        // Clipped to its rounded border, and no taller than the room it is given (`min-h-0`): the body, last, passes
        // the room the title bar leaves on to the graph's panel, which scrolls the graph itself. It is the container
        // the title bar's queries (`@max-*`) measure.
        "@container flex min-h-0 min-w-0 flex-col overflow-clip rounded-md border",
        "[&>:last-child]:flex [&>:last-child]:min-h-0 [&>:last-child]:flex-col",
        // Filling, the body takes the room the heading leaves, so that the graph's panel can.
        fill && "flex-1 [&>:last-child]:flex-1",
      )}
    >
      <div
        // One line of h-9, the height the conversation's status line and the terminal's title bar share, so that the
        // panels' header rows match. Nothing wraps: the run's name truncates first, and the texts after it turn
        // screen-reader-only (`@max-*`, by the bar's width) before the label and the badge would shrink.
        className="flex h-9 shrink-0 flex-nowrap items-center justify-between gap-x-2 bg-muted px-2"
      >
        <div className="flex min-w-0 flex-nowrap items-center gap-x-2">
          <h5 className="shrink-0 whitespace-nowrap text-xs font-medium text-muted-foreground">
            {focused === null ? s.title : t.title}
          </h5>
          {focused === null ? (
            <span className="min-w-0 truncate text-xs tabular-nums text-muted-foreground">
              {subagentSummary(layout.subagents, s)}
            </span>
          ) : (
            <>
              <span className="min-w-0 truncate text-xs font-medium" title={focused.name}>
                {focused.name}
              </span>
              <span className="flex shrink-0">
                <Badge variant={toneBadges[runTone(focused.run.status)]} label={runStatus(focused.run.status, t)} />
              </span>
              <span className="shrink-0 whitespace-nowrap text-xs tabular-nums text-muted-foreground @max-md:sr-only">
                {runProgress(focused.run, t)}
              </span>
              {focused.active.length > 0 && focused.waves > 1 && (
                <span className="shrink-0 whitespace-nowrap text-xs tabular-nums text-muted-foreground @max-lg:sr-only">
                  {t.waveProgress(focused.active.map((x) => x + 1), focused.waves)}
                </span>
              )}
            </>
          )}
        </div>
        <span className="shrink-0 whitespace-nowrap text-xs text-muted-foreground @max-xs:sr-only">
          {t.reported(age(now - dag.at, m.settings.supervisorPanel))}
        </span>
      </div>
      <div className={cn("flex min-h-0 flex-col", fill && "flex-1")}>
        <LaneGraph layout={layout} fill={fill} />
      </div>
    </div>
  );
}
