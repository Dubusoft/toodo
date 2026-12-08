import { useEffect, useId, useLayoutEffect, useRef, useState } from "react";
import {
  Ban,
  Circle,
  CircleCheck,
  CircleHelp,
  CircleX,
  Clock,
  LoaderCircle,
  Lock,
  SkipForward,
  type LucideIcon,
} from "lucide-react";
import { Badge } from "@astryxdesign/core/Badge";
import { Selector } from "@astryxdesign/core/Selector";
import { Handle, MarkerType, Position, ReactFlow, useReactFlow, useStore, type Edge, type Node, type NodeProps } from "@xyflow/react";
import "@xyflow/react/dist/style.css";
import { Collapse, CollapseChevron } from "@/components/collapse";
import { age, useNow } from "@/components/supervisor-status-panel";
import { toneBadges } from "@/components/task-common";
import { panDuration } from "@/components/timeline/geometry";
import { useI18n, useMessages, type Locale } from "@/lib/i18n";
import { barStyles, toneOutline, tonePanel, toneText, type Tone } from "@/lib/status-styles";
import type { SupervisorDagNode, SupervisorDagRun, SupervisorLaneDag } from "@/lib/supervisor-status";
import { formatClock } from "@/lib/timeline";
import { cn } from "@/lib/utils";
import type { Messages } from "@/locales/en";

type DagMessages = Messages["details"]["lane"]["dag"];

/** A step's box, and the room between the columns (waves) and between the steps of a column, in pixels at zoom 1. */
const STEP_WIDTH = 176;
const STEP_HEIGHT = 44;
const COLUMN_GAP = 40;
const ROW_GAP = 12;
/**
 * The row above the columns where each wave's label sits, and the room a wave's band leaves around its label and steps,
 * in pixels at zoom 1.
 */
const WAVE_LABEL_HEIGHT = 20;
const WAVE_INSET = 8;
/** The zoom the graph is fitted within, never larger than life nor too small to read, and the margin around it. */
const MIN_ZOOM = 0.5;
const MAX_ZOOM = 1;
const FIT_PADDING = 0.1;
/**
 * The least and the most height of the graph's panel, in pixels: room for one row of steps, and a limit past which a
 * tall graph is drawn smaller rather than push the lane's terminal below it out of view.
 */
const MIN_GRAPH_HEIGHT = 96;
const MAX_GRAPH_HEIGHT = 480;

/**
 * Where edges meet a step: the middle of its left side, where they come in, and of its right side, where they leave.
 * Given with each step's size, they let React Flow draw the edges without measuring the steps, and keep the edges in
 * place while each new snapshot draws the graph again. Each step also draws them as handles of no size (`pointHandle`):
 * React Flow measures a step's handles again whenever it observes the step, and finds them at the same points.
 */
const STEP_HANDLES = [
  { type: "target" as const, position: Position.Left, x: 0, y: STEP_HEIGHT / 2, width: 0, height: 0 },
  { type: "source" as const, position: Position.Right, x: STEP_WIDTH, y: STEP_HEIGHT / 2, width: 0, height: 0 },
];
const pointHandle = { width: 0, height: 0, minWidth: 0, minHeight: 0, border: 0 };

const arrow = { type: MarkerType.ArrowClosed };
/** The edges into a running step stand out, as the timeline's chain of a selected task does. */
const activeArrow = { type: MarkerType.ArrowClosed, color: "var(--foreground)" };
const activeEdgeStyle = { stroke: "var(--foreground)", strokeWidth: 1.5 };

/** The step states omo names; a step in any other state is drawn as unknown. */
type StepState = "pending" | "blocked" | "scheduled" | "running" | "completed" | "failed" | "cancelled" | "skipped";

/** A step's box, the color of its state line, and the icon that starts that line. */
type StepLook = { readonly box: string; readonly text: string; readonly icon: LucideIcon };

/** A step that has not run yet is outlined with dashes, as the timeline draws a task that cannot start yet. */
const notRun = cn(barStyles.blocked, "bg-card");

const stepLooks: Record<StepState, StepLook> = {
  pending: { box: notRun, text: toneText.neutral, icon: Circle },
  blocked: { box: notRun, text: toneText.neutral, icon: Lock },
  scheduled: { box: notRun, text: toneText.neutral, icon: Clock },
  running: { box: cn(tonePanel.info, "border-sky-500 shadow-sm dark:border-sky-400"), text: toneText.info, icon: LoaderCircle },
  completed: { box: barStyles.done, text: toneText.success, icon: CircleCheck },
  failed: { box: tonePanel.danger, text: toneText.danger, icon: CircleX },
  cancelled: { box: cn(toneOutline.neutral, "bg-muted"), text: toneText.neutral, icon: Ban },
  skipped: { box: cn(barStyles.blocked, "bg-muted text-muted-foreground"), text: toneText.neutral, icon: SkipForward },
};
const unknownLook: StepLook = { box: cn(toneOutline.neutral, "bg-card"), text: toneText.neutral, icon: CircleHelp };

/** The states of a step that has run its course: the run is past a wave once each of its steps is in one of them. */
const settledStates: ReadonlySet<string> = new Set<StepState>(["completed", "failed", "cancelled", "skipped"]);

/** A wave the run has yet to reach is labeled fainter than the waves it has passed, as a step not run yet is dashed. */
const laterWaveText = "text-muted-foreground/70";

/**
 * The band behind the wave the run is at: an info banner's border and tint, the tint halved in the dark theme, where
 * the full one would outweigh the running steps on it.
 */
const currentWaveBand = cn(tonePanel.info, "dark:bg-sky-950/50");

/** The run statuses omo names and the tone of each; a run in any other status is neutral. */
const runTones: Record<"running" | "paused" | "completed" | "failed" | "cancelled", Tone> = {
  running: "info",
  paused: "attention",
  completed: "success",
  failed: "danger",
  cancelled: "neutral",
};

/** Whether `key`, a state or status from omo, is one of `record`'s own keys, never a name inherited from `Object`. */
function own<K extends string>(record: Record<K, unknown>, key: string): key is K {
  return Object.hasOwn(record, key);
}

const runName = (run: SupervisorDagRun) => run.name ?? run.runId;
const runStatus = (status: string, t: DagMessages) => (own(t.runStatus, status) ? t.runStatus[status] : status);

/** A run as the run switch lists it: its status and when it started, which tell apart two runs of one name. */
function runDescription(run: SupervisorDagRun, t: DagMessages, locale: Locale): string {
  const started = Date.parse(run.createdAt);
  const status = runStatus(run.status, t);
  return Number.isNaN(started) ? status : `${status} · ${formatClock(Math.floor(started / 1000), locale)}`;
}

/** Whether the user asks for less motion: the edges into a running step then stay still. */
const lessMotion = () => window.matchMedia?.("(prefers-reduced-motion: reduce)").matches ?? false;

/** A step with its name (label or id), its state line, its look, and the names of the steps it runs after. */
type StepData = {
  readonly step: SupervisorDagNode;
  readonly name: string;
  readonly detail: string;
  readonly look: StepLook;
  readonly after: readonly string[];
};
type StepNode = Node<StepData, "step">;

/** A wave's column: its index among the columns, its label and the label's color, and whether the run is at it. */
type WaveData = { readonly index: number; readonly label: string; readonly text: string; readonly current: boolean };
type WaveNode = Node<WaveData, "wave">;

/** The id React Flow knows a step by: apart from every wave's (`wave:<index>`), whatever id omo gave the step. */
const stepNodeId = (id: string) => `step:${id}`;

/**
 * A run laid out for React Flow: `key` changes only when a step moves, `steps` lists the steps column by column,
 * `waves` counts the columns that are waves, `current` is the index of the wave the run is at, or null when it is at
 * none, and `width` and `height` are the graph's size at zoom 1.
 */
type RunLayout = {
  readonly key: string;
  readonly nodes: (WaveNode | StepNode)[];
  readonly edges: Edge[];
  readonly steps: readonly StepData[];
  readonly waves: number;
  readonly current: number | null;
  readonly width: number;
  readonly height: number;
};

/**
 * Lays `run` out left to right: a column for each wave, in order, its steps stacked and centred on the tallest column,
 * then a column of the steps no wave names. An edge leads into each step from each step it depends on. A row above the
 * columns labels each wave, and the wave the run is at while it is running or paused, the first with a step that has
 * not settled (completed, failed, cancelled, or skipped), gets a band behind its label and steps. The column of the
 * steps no wave names is no wave: it gets neither a label nor a band.
 */
function layoutRun(run: SupervisorDagRun, t: DagMessages): RunLayout {
  const byId = new Map(run.nodes.map((step) => [step.id, step]));
  const placed = new Set<string>();
  const columns: SupervisorDagNode[][] = [];
  for (const wave of run.waves) {
    const column = wave.flatMap((id) => {
      const step = byId.get(id);
      if (step === undefined || placed.has(id)) return [];
      placed.add(id);
      return [step];
    });
    if (column.length > 0) columns.push(column);
  }
  const waves = columns.length;
  const unplaced = run.nodes.filter((step) => !placed.has(step.id));
  if (unplaced.length > 0) columns.push(unplaced);
  const live = run.status === "running" || run.status === "paused";
  const at = columns.slice(0, waves).findIndex((column) => column.some((step) => !settledStates.has(step.state)));
  const current = live && at !== -1 ? at : null;
  const nameOf = (step: SupervisorDagNode) => step.label ?? step.id;
  const dataOf = (step: SupervisorDagNode): StepData => ({
    step,
    name: nameOf(step),
    detail: [
      own(t.stepState, step.state) ? t.stepState[step.state] : step.state,
      step.attempt > 1 ? t.attempt(step.attempt) : null,
      step.paused === true ? t.paused : null,
    ]
      .filter((part) => part !== null)
      .join(" · "),
    look: own(stepLooks, step.state) ? stepLooks[step.state] : unknownLook,
    after: step.dependsOn.flatMap((id) => {
      const prerequisite = byId.get(id);
      return prerequisite === undefined ? [] : [nameOf(prerequisite)];
    }),
  });
  const tallest = Math.max(0, ...columns.map((column) => column.length));
  // Waves take a row above the columns for their labels, and room around the columns for the band of the one the run
  // is at.
  const inset = waves > 0 ? WAVE_INSET : 0;
  const top = waves > 0 ? WAVE_INSET + WAVE_LABEL_HEIGHT : 0;
  const height = top + tallest * (STEP_HEIGHT + ROW_GAP) - ROW_GAP + inset;
  const left = (x: number) => x * (STEP_WIDTH + COLUMN_GAP);
  const waveNodes = Array.from({ length: waves }, (_, x): WaveNode => {
    const now = x === current;
    return {
      id: `wave:${x}`,
      type: "wave",
      position: { x: left(x), y: 0 },
      data: {
        index: x,
        label: now ? `${t.wave(x + 1)} · ${t.now}` : t.wave(x + 1),
        text: now ? toneText.info : current !== null && x > current ? laterWaveText : toneText.neutral,
        current: now,
      },
      width: STEP_WIDTH + 2 * WAVE_INSET,
      height,
      measured: { width: STEP_WIDTH + 2 * WAVE_INSET, height },
      zIndex: -1,
      selectable: false,
      draggable: false,
      focusable: false,
    };
  });
  const stepNodes = columns.flatMap((column, x) =>
    column.map(
      (step, y): StepNode => ({
        id: stepNodeId(step.id),
        type: "step",
        position: { x: inset + left(x), y: top + ((tallest - column.length) / 2 + y) * (STEP_HEIGHT + ROW_GAP) },
        data: dataOf(step),
        width: STEP_WIDTH,
        height: STEP_HEIGHT,
        measured: { width: STEP_WIDTH, height: STEP_HEIGHT },
        handles: STEP_HANDLES,
      }),
    ),
  );
  const still = lessMotion();
  const edges = run.nodes.flatMap((step) => {
    const running = step.state === "running";
    return step.dependsOn
      .filter((id) => byId.has(id))
      .map(
        (id): Edge => ({
          id: `${id}->${step.id}`,
          source: stepNodeId(id),
          target: stepNodeId(step.id),
          animated: running && !still,
          markerEnd: running ? activeArrow : arrow,
          style: running ? activeEdgeStyle : undefined,
        }),
      );
  });
  return {
    // The waves' row of labels moves every step when the first wave comes or the last goes.
    key: [waves, ...columns.map((column) => column.map((step) => step.id).join(","))].join("|"),
    nodes: [...waveNodes, ...stepNodes],
    edges,
    steps: stepNodes.map((node) => node.data),
    waves,
    current,
    width: 2 * inset + columns.length * (STEP_WIDTH + COLUMN_GAP) - COLUMN_GAP,
    height,
  };
}

const nodeTypes = { step: StepView, wave: WaveView };

/** A step's box: its name, then its state line, which starts with its state's icon. A failed step says why on hover. */
function StepView({ data: { step, name, detail, look } }: NodeProps<StepNode>) {
  const Icon = look.icon;
  return (
    <div
      data-state={step.state}
      title={step.state === "failed" && step.error !== undefined ? `${name}\n${step.error}` : name}
      className={cn("flex size-full flex-col justify-center rounded-md border bg-card px-2 py-1 text-xs text-foreground", look.box)}
    >
      <Handle type="target" position={Position.Left} isConnectable={false} style={pointHandle} />
      <span className="truncate font-medium">{name}</span>
      <span className={cn("flex min-w-0 items-center gap-1", look.text)}>
        <Icon aria-hidden className={cn("size-3 shrink-0", step.state === "running" && "motion-safe:animate-spin")} />
        <span className="truncate">{detail}</span>
      </span>
      <Handle type="source" position={Position.Right} isConnectable={false} style={pointHandle} />
    </div>
  );
}

/**
 * A wave's column: its label, in the row above its steps, and when the run is at that wave a band behind the label and
 * the steps in the info tone. The label is placed apart from the band, so that it sits where the other waves' do.
 */
function WaveView({ data: { index, label, text, current } }: NodeProps<WaveNode>) {
  return (
    <div className="relative size-full">
      {current && <div data-wave={index} data-current="true" className={cn("absolute inset-0 rounded-lg", currentWaveBand)} />}
      <span
        data-wave={index}
        style={{ left: WAVE_INSET, top: WAVE_INSET }}
        className={cn("absolute whitespace-nowrap text-xs leading-none font-medium", text)}
      >
        {label}
      </span>
    </div>
  );
}

/** A step as the screen reader's list of a run's steps says it: its name and state line, what it runs after, and why it failed. */
function stepText({ step, name, detail, after }: StepData, t: DagMessages): string {
  return [
    `${name}: ${detail}`,
    after.length > 0 ? t.after(after.join(", ")) : null,
    step.state === "failed" ? (step.error ?? null) : null,
  ]
    .filter((part) => part !== null)
    .join(", ");
}

/**
 * The nodes to fit the view to in a panel `width` pixels wide: the wave the run is at when the whole graph, at the least
 * zoom, is wider than the panel, and undefined (the whole graph) otherwise. A wave spans the graph's full height, so
 * fitting it keeps the zoom the panel's height was sized for and centers that wave, the waves it has passed to its left
 * and those still to come to its right, instead of centering a graph whose current wave may be off screen.
 */
function focusOf(layout: RunLayout, width: number): { id: string }[] | undefined {
  if (layout.current === null || layout.width * (1 + FIT_PADDING) * MIN_ZOOM <= width) return undefined;
  return [{ id: `wave:${layout.current}` }];
}

/**
 * Fits the graph to its panel again when a step moves, the panel changes size, or the wave in focus changes, the view
 * moving there as the timeline pans. The run's current wave advances without any step moving, so `focus` names the wave
 * in focus (or is empty for the whole graph) to refit then. The first fit is React Flow's own, drawn before the first
 * paint.
 */
function FitOnChange({ layout, focus, nodes }: { layout: string; focus: string; nodes: { id: string }[] | undefined }) {
  const { fitView } = useReactFlow();
  const width = useStore((state) => state.width);
  const height = useStore((state) => state.height);
  const first = useRef(true);
  useEffect(() => {
    if (first.current) {
      first.current = false;
      return;
    }
    void fitView({ padding: FIT_PADDING, nodes, duration: panDuration() });
  }, [layout, width, height, focus]);
  return null;
}

/**
 * The height of the panel `layout` is drawn in when the panel is `width` pixels wide: the graph's height at the zoom
 * that fits its width, with the margin around it, kept within the panel's least and most height.
 */
function panelHeight(layout: RunLayout, width: number): number {
  const zoom = Math.min(MAX_ZOOM, Math.max(MIN_ZOOM, width / ((1 + FIT_PADDING) * layout.width)));
  return Math.min(MAX_GRAPH_HEIGHT, Math.max(MIN_GRAPH_HEIGHT, Math.ceil(layout.height * zoom * (1 + FIT_PADDING))));
}

/**
 * The graph of the run named `name`, laid out as `layout`, in a panel as tall as the graph is at the zoom that fits it
 * to the panel's width (`panelHeight`), fitted to it (to the wave the run is at when the whole graph is too wide for
 * the panel, `focusOf`), which React Flow draws read-only: nothing is dragged, connected, selected, or deleted, and
 * dragging pans the view. The graph is drawn for the eye: a screen reader cannot read inside
 * React Flow's application role, so a list it reads says the same of the steps, and the line above the graph says which
 * wave the run is at. Callers key it by run.
 */
function RunGraph({ id, name, layout }: { id: string; name: string; layout: RunLayout }) {
  const t = useMessages().details.lane.dag;
  const box = useRef<HTMLDivElement>(null);
  // The panel's width, read before the first paint so that React Flow draws the graph fitted from the start, and again
  // whenever the panel changes size; its height follows from it.
  const [width, setWidth] = useState<number | null>(null);
  useLayoutEffect(() => {
    const element = box.current;
    if (element === null) return;
    // Sized at once, not at the next render, so that a fold opening around the panel slides to the height it ends at.
    element.style.height = `${panelHeight(layout, element.clientWidth)}px`;
    setWidth(element.clientWidth);
    const observer = new ResizeObserver(() => setWidth(element.clientWidth));
    observer.observe(element);
    return () => observer.disconnect();
  }, []);
  const height = panelHeight(layout, width ?? 0);
  const focus = focusOf(layout, width ?? 0);
  return (
    <div
      id={id}
      ref={box}
      // The height inside the border, where React Flow draws.
      style={{ height }}
      className="relative box-content overflow-hidden rounded-md border"
    >
      <div aria-hidden className="size-full">
        {width !== null && (
          <ReactFlow
            nodes={layout.nodes}
            edges={layout.edges}
            nodeTypes={nodeTypes}
            // Arrowheads take the line color (`--xy-edge-stroke`) instead of a fixed light gray.
            defaultMarkerColor={null}
            width={width}
            height={height}
            fitView
            fitViewOptions={{ padding: FIT_PADDING, nodes: focus }}
            minZoom={MIN_ZOOM}
            maxZoom={MAX_ZOOM}
            nodesDraggable={false}
            nodesConnectable={false}
            nodesFocusable={false}
            edgesFocusable={false}
            elementsSelectable={false}
            disableKeyboardA11y
            deleteKeyCode={null}
            selectionKeyCode={null}
            multiSelectionKeyCode={null}
            // The wheel scrolls the lane's view past the graph, as it would past a picture.
            zoomOnScroll={false}
            zoomOnDoubleClick={false}
            preventScrolling={false}
            proOptions={{ hideAttribution: true }}
          >
            <FitOnChange layout={layout.key} focus={focus?.[0].id ?? ""} nodes={focus} />
          </ReactFlow>
        )}
      </div>
      <ol aria-label={t.steps(name)} className="sr-only">
        {layout.steps.map((step) => (
          <li key={step.step.id}>{stepText(step, t)}</li>
        ))}
      </ol>
    </div>
  );
}

/**
 * A working lane's workflow (mass-ulw) runs, `dag`, which holds at least one, drawn live: the newest run, or an earlier
 * one picked in its place, as a graph with a labeled column for each wave, the wave the run is at set apart and kept
 * in view when the graph is wider than its panel (`RunGraph`). Above it a line says the run's name, status, and
 * progress, which of its waves the run is at when it has more than one, and how long ago the lane reported its runs. Picking the newest run again follows the newest as more
 * arrive. The graph folds away under its heading, which keeps that line.
 */
export function LaneDag({ dag }: { dag: SupervisorLaneDag }) {
  const { locale, m } = useI18n();
  const t = m.details.lane.dag;
  const now = useNow();
  const graphId = useId();
  const [open, setOpen] = useState(true);
  // The run picked among the lane's earlier ones; null follows the newest.
  const [picked, setPicked] = useState<string | null>(null);
  const newest = dag.runs[dag.runs.length - 1];
  const run = dag.runs.find((candidate) => candidate.runId === picked) ?? newest;
  const name = runName(run);
  const tone = own(runTones, run.status) ? runTones[run.status] : "neutral";
  const layout = layoutRun(run, t);
  return (
    <div className="flex min-w-0 flex-col gap-2">
      <div className="flex flex-wrap items-center justify-between gap-x-2 gap-y-1">
        <div className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1">
          <h5 className="text-xs font-medium text-muted-foreground">
            <button
              type="button"
              aria-expanded={open}
              aria-controls={graphId}
              className="-mx-1 flex items-center gap-1 rounded-sm px-1 hover:text-foreground focus-visible:outline-2 focus-visible:outline-ring max-md:min-h-11"
              onClick={() => setOpen(!open)}
            >
              <CollapseChevron open={open} className="size-3.5" />
              {t.title}
            </button>
          </h5>
          {dag.runs.length > 1 ? (
            <Selector
              label={t.run}
              isLabelHidden
              size="sm"
              controlClassName="max-md:min-h-11"
              options={[...dag.runs].reverse().map((option) => ({
                value: option.runId,
                label: runName(option),
                description: runDescription(option, t, locale),
              }))}
              value={run.runId}
              onChange={(value) => setPicked(value === null || value === newest.runId ? null : value)}
            />
          ) : (
            <span className="min-w-0 truncate text-xs font-medium" title={name}>
              {name}
            </span>
          )}
          <Badge variant={toneBadges[tone]} label={runStatus(run.status, t)} />
          <span className="text-xs tabular-nums text-muted-foreground">
            {t.progress(run.counts.completed ?? 0, run.counts.total ?? run.nodes.length)}
          </span>
          {layout.current !== null && layout.waves > 1 && (
            <span className="text-xs tabular-nums text-muted-foreground">
              {t.waveProgress(layout.current + 1, layout.waves)}
            </span>
          )}
        </div>
        <span className="text-xs text-muted-foreground">{t.reported(age(now - dag.at, m.settings.supervisorPanel))}</span>
      </div>
      <Collapse open={open}>
        <RunGraph key={run.runId} id={graphId} name={name} layout={layout} />
      </Collapse>
    </div>
  );
}
