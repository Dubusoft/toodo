/**
 * The lane workflow graph's layout: the sizes of its boxes and gaps, the measure of its text as it wraps, the columns
 * of each run's steps, the routing of the edges between them, and the placement of every node for React Flow.
 */
import { useEffect, useState } from "react";
import {
  Ban,
  Circle,
  CircleCheck,
  CircleHelp,
  CirclePause,
  CircleX,
  Clock,
  LoaderCircle,
  Lock,
  SkipForward,
  type LucideIcon,
} from "lucide-react";
import { Position, type Edge, type Node, type XYPosition } from "@xyflow/react";
import { barStyles, toneOutline, tonePanel, toneText, type Tone } from "@/lib/status-styles";
import type { SupervisorDagNode, SupervisorDagRun, SupervisorLaneTask } from "@/lib/supervisor-status";
import { cn } from "@/lib/utils";
import type { Messages } from "@/locales/en";

export type DagMessages = Messages["details"]["lane"]["dag"];
type SubagentMessages = Messages["details"]["lane"]["subagents"];

/**
 * A step's box, and the room between the columns (waves) of a run (`WAVE_GAP`), between the boxes of the runs and of
 * the subagents (`RUN_GAP`), and between the boxes of a column, one above another (`ROW_GAP`), which the subagents'
 * columns, joined by no edges, keep between them too, in pixels at zoom 1. `WAVE_GAP` is wider than `RUN_GAP` and
 * `ROW_GAP` so that the edges from the steps of one wave into the steps of a later one have room to read between the
 * waves' frames, `WAVE_GAP - 2 * WAVE_INSET` apart. A box, a step's or a subagent's, is `STEP_WIDTH`
 * wide, and so is each column of a run: a wave's steps stand one above another in a single column, so that the edges
 * between the steps of two waves cross no other box of either. A box's height is one for the whole lane
 * (`layoutGraph`): the most room the text of any box needs as it wraps in the box
 * (`stepTextHeight`), but never less than `MIN_STEP_LINES` lines, so that every box is as tall and the rows line up.
 * Lines are `STEP_LINE_HEIGHT` tall, and a box takes `STEP_PADDING` more for its padding, border, and slack.
 */
const STEP_WIDTH = 256;
const STEP_LINE_HEIGHT = 16;
const STEP_PADDING = 12;
const MIN_STEP_LINES = 4;
/**
 * The width of a line of a step's text, in pixels: the box's width less its padding (`px-2`) and border. A line of the
 * chip that says what runs the step is narrower by the chip's own padding (`px-1`) and border.
 */
const STEP_TEXT_WIDTH = STEP_WIDTH - 2 * 8 - 2;
const CHIP_TEXT_WIDTH = STEP_TEXT_WIDTH - 2 * 4 - 2;
/**
 * The room the tag of a subagent's box (`StepBox`'s `tag`) takes on the first line of its name besides its text, in
 * pixels: its icon and the gap after it (`size-3`, `gap-0.5`), its padding and border (`px-1`), and the margin that sets
 * it apart from the name (`ms-1`).
 */
const TAG_ROOM = 12 + 2 + 2 * 4 + 2 + 4;
/**
 * The room the rule above a step's output takes, in pixels: the margin above the rule and the padding below it (`mt-1`,
 * `pt-1`), and the rule itself.
 */
const OUTPUT_RULE = 2 * 4 + 1;
/**
 * The most lines a step's latest output takes in its box: a longer output is cut short there and ends with an ellipsis
 * (`clamp`), so that one long line of output does not make every box as tall as itself.
 */
const OUTPUT_LINES = 2;
/**
 * The text of the boxes, which the graph measures to lay them out (`TextMeasure`): extra-small (`text-xs`, 12 pixels),
 * in the weight of a name (`font-medium`) or of the rest. It is measured against a line `TEXT_SLACK` pixels narrower
 * than its own: overestimating its lines only leaves room, while underestimating them would clip. A canvas measures the
 * text within a tenth of a pixel of how it is drawn, and a slack of more would wrap the many lines that fill to within
 * it of their end a line early.
 */
const TEXT_SIZE = 12;
const fontWeights = { normal: 400, medium: 500 } as const;
type Weight = keyof typeof fontWeights;
const TEXT_SLACK = 1;
/**
 * How text is sized where there is no canvas to measure it on (jsdom): a character is 6.5 pixels per width unit at the
 * most (a wide character, such as Hangul, is two units), and a few units of every line are lost to word wrap.
 */
const UNIT_WIDTH = 6.5;
const WRAP_WASTE_UNITS = 3;
const WAVE_GAP = 96;
/**
 * The fraction of a leg's width each control point of a forward curve sits from its own end (React Flow's and d3's
 * `curveBumpX` default), so every forward curve in a gap has one shape and curves in the same order never cross.
 */
const CURVE_HANDLE = 0.5;
const RUN_GAP = 40;
const ROW_GAP = 12;
/**
 * The most rows the subagents' boxes take in the graph of a lane with no runs: a row for each three of them, up to this
 * many, so that the graph is wider than tall. Beside runs they take the rows of the column with the most steps.
 */
const SUBAGENT_ROWS = 3;
/** The row above the columns where each wave's label sits, and the room around its label and steps, in pixels at zoom 1. */
const WAVE_LABEL_HEIGHT = 20;
export const WAVE_INSET = 8;
/**
 * The room a run's box leaves around its waves, and the row at the top of the box where the run's label sits, in pixels
 * at zoom 1. The row is `RUN_LABEL_HEIGHT` tall for a label of one line, and a line taller for each more line the label
 * with the most lines wraps to, so that every run's waves start as far below the top of its box (`runTopOf`). The
 * label's name, status, and progress are set apart by a space and, after the name and the status, a margin of
 * `RUN_LABEL_GAP` (`me-1`).
 */
export const RUN_INSET = 8;
const RUN_LABEL_HEIGHT = 20;
const RUN_LABEL_GAP = 4;

/**
 * The handles React Flow uses to link edges to a step `height` pixels tall without measuring its box. Each step
 * draws the same zero-size handles (`pointHandle`) for when React Flow measures them again. They sit at the middle
 * of each side, but the drawn edges start and end at the ports `routeEdges` spreads along those sides.
 */
const stepHandles = (height: number) => [
  { type: "target" as const, position: Position.Left, x: 0, y: height / 2, width: 0, height: 0 },
  { type: "source" as const, position: Position.Right, x: STEP_WIDTH, y: height / 2, width: 0, height: 0 },
];

const edgeStyle = { strokeWidth: 2 };
/**
 * The edges out of a step that has yet to run are dashed, as its box's outline is, and never move. They are gray and
 * thinner than the ones out of a running step, which tells the two apart when those stay still too.
 */
const waitingEdgeStyle = { strokeWidth: 1.5, strokeDasharray: 5 };
/**
 * The edges out of a running or completed step stand out, as the timeline's chain of a selected task does: the
 * ones out of a running step are dashed, and move unless the user asks for less motion, and the ones out of a
 * completed step are solid. The dash is spelled out, as React Flow's own is drawn only while an edge moves.
 */
const runningEdgeStyle = { stroke: "var(--foreground)", strokeWidth: 2.5, strokeDasharray: 5 };
const doneEdgeStyle = { stroke: "var(--foreground)", strokeWidth: 2 };
/**
 * A dependency as `routeEdges` lays it out at zoom 1: from the port `start` on its source's right side to the port
 * `end` on its target's left side, along the cubic curves of its `legs` and straight lines between them. A leg's
 * curve runs from `from` to `to`, on the card edges that bound its gap, with its control points at the `x` of
 * `bends`: each a `CURVE_HANDLE` of the leg's width from its own end, or both on a channel for a leg that folds back.
 */
export type RoutedEdge = Edge<
  {
    start: XYPosition;
    end: XYPosition;
    legs: readonly { from: XYPosition; to: XYPosition; bends: readonly [number, number] }[];
  },
  "dependency"
>;

/** The step states omo names; a step in any other state is drawn as unknown. */
type StepState = "pending" | "blocked" | "scheduled" | "running" | "completed" | "failed" | "cancelled" | "skipped";

/** A step's box, the color of its state line, and the icon that starts that line. */
export type StepLook = { readonly box: string; readonly text: string; readonly icon: LucideIcon };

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

/** The states of a step that has yet to run: its box is outlined with dashes, and so are the edges out of it. */
const waitingStates: ReadonlySet<string> = new Set<StepState>(["pending", "blocked", "scheduled"]);

/** The states of a step that has run its course: the run is past a wave once each of its steps is in one of them. */
const settledStates: ReadonlySet<string> = new Set<StepState>(["completed", "failed", "cancelled", "skipped"]);

/**
 * A wave the run has passed, each of its steps settled, is labeled muted after a check, and a wave it has yet to reach
 * muted without one: any fainter, its label would read under 4.5:1 on the run's box.
 */
const doneWaveText = "text-muted-foreground";
const laterWaveText = "text-muted-foreground";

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
export const runStatus = (status: string, t: DagMessages) => (own(t.runStatus, status) ? t.runStatus[status] : status);
/** The tone a run's status is said in. */
export const runTone = (status: string): Tone => (own(runTones, status) ? runTones[status] : "neutral");
/** How many of a run's steps are done, out of how many. */
export const runProgress = (run: SupervisorDagRun, t: DagMessages) =>
  t.progress(run.counts.completed ?? 0, run.counts.total ?? run.nodes.length);
/** Whether omo is still working through `run`: it is running, or paused to go on later. */
const isLive = (run: SupervisorDagRun) => run.status === "running" || run.status === "paused";

/**
 * A step with its name (label or id), its state line, how long it has run, ran, or waited (`phaseDuration`), what runs
 * it (`stepRunner`), how far it has got (`stepMeta`), its look, the names of the steps it runs after, and whether it is
 * dimmed, as a step of a wave its run has passed is while the run goes on. `outputLines` is the most lines of its box
 * its output may take: at most `OUTPUT_LINES`, and no more than the room the box has left below its other lines
 * (`outputRoom`), which `StepView` clamps it to.
 */
export type StepData = {
  readonly step: SupervisorDagNode;
  readonly name: string;
  readonly detail: string;
  readonly duration: string | null;
  readonly runner: Runner | null;
  readonly meta: string | null;
  readonly look: StepLook;
  readonly after: readonly string[];
  readonly dimmed: boolean;
  readonly outputLines: number;
};
export type StepNode = Node<StepData, "step">;

/**
 * A wave's column: its index among its run's columns, its label and the label's color, whether the run is working on
 * it, whether it is done, each of its steps settled, `top`, how far below the top of its run's box the run's waves
 * start (`runTopOf`).
 */
type WaveData = {
  readonly index: number;
  readonly label: string;
  readonly text: string;
  readonly current: boolean;
  readonly done: boolean;
  readonly top: number;
};
export type WaveNode = Node<WaveData, "wave">;

/**
 * A run's box: the run's index among the lane's runs, and what the row at the top of the box says: the run's name, its
 * status and the status's color, and its progress.
 */
type RunData = {
  readonly index: number;
  readonly name: string;
  readonly status: string;
  readonly text: string;
  readonly progress: string;
};
export type RunNode = Node<RunData, "run">;

/** The subagents' box: what the row at its top says, their title and how many of them run, out of how many. */
type SubagentsData = { readonly title: string; readonly summary: string };
export type SubagentsNode = Node<SubagentsData, "subagents">;

/**
 * The ids React Flow knows a run's box, a wave, and a step by, `run` being the run's index among the lane's runs, and
 * the subagents' box and a subagent's, `id` being its task's: they stay apart from each other whatever id omo gave a
 * step or a task, and from another run's when two runs name their steps alike.
 */
export const runNodeId = (run: number) => `run:${run}`;
export const waveNodeId = (run: number, wave: number) => `wave:${run}:${wave}`;
const stepNodeId = (run: number, id: string) => `step:${run}:${id}`;
export const subagentsNodeId = "subagents";
const subagentNodeId = (id: string) => `subagent:${id}`;

/**
 * A run as the graph draws it: the run and its name, its steps column by column, how many of its columns are waves, and
 * the indexes of the waves it is working on (`RunColumns`).
 */
type RunLayout = {
  readonly run: SupervisorDagRun;
  readonly name: string;
  readonly steps: readonly StepData[];
  readonly waves: number;
  readonly active: readonly number[];
};

/**
 * A lane's runs and subagents laid out for React Flow: `key` changes only when a run or a subagent comes or goes or a
 * box moves or changes size, `runs` lists the runs in the order they are drawn, left to right, `subagents` the
 * subagents, oldest first, `focus` is the index of the run in focus, the newest one running or paused, else the newest,
 * or null when the lane has no runs, its subagents' box being in focus then, and `width` and `height` are the graph's
 * size at zoom 1.
 */
export type GraphLayout = {
  readonly key: string;
  readonly nodes: (RunNode | WaveNode | StepNode | SubagentsNode | SubagentNode)[];
  readonly edges: RoutedEdge[];
  readonly runs: readonly RunLayout[];
  readonly subagents: readonly SubagentData[];
  readonly focus: number | null;
  readonly width: number;
  readonly height: number;
};

/** A step's name: its label, or its id when it has none. */
const stepName = (step: SupervisorDagNode) => step.label ?? step.id;

/** The time from ISO time `from` to `to`, epoch milliseconds, as omo says a duration (`t.duration`); null without `from`. */
function span(from: string | undefined, to: number, t: DagMessages): string | null {
  if (from === undefined) return null;
  // A clock behind the one that stamped `from` counts no time rather than less than none.
  const seconds = Math.max(0, Math.floor((to - Date.parse(from)) / 1000));
  return Number.isNaN(seconds) ? null : t.duration(Math.floor(seconds / 3600), Math.floor(seconds / 60) % 60, seconds % 60);
}

/**
 * Where a step or a subagent is in its life, as its time is said: on its way (running), over (settled), or not begun
 * (waiting).
 */
type Phase = "running" | "settled" | "waiting";

/**
 * The phase of a step in `state`: running, settled once completed, failed, or cancelled, and waiting while yet to
 * start.
 */
function stepPhase(state: SupervisorDagNode["state"]): Phase | null {
  switch (state) {
    case "running":
      return "running";
    case "completed":
    case "failed":
    case "cancelled":
      return "settled";
    case "pending":
    case "blocked":
    case "scheduled":
      return "waiting";
    default:
      return null;
  }
}

/**
 * How long an item, a step or a subagent in `phase`, has run, ran, or waited at `now`: a running one since it
 * started, a settled one from `settledFrom` to the last time it changed, and one yet to start since omo created it,
 * said as a wait. Null for an item in no phase, or without those times.
 */
function phaseDuration(
  phase: Phase | null,
  times: { readonly createdAt?: string; readonly startedAt?: string; readonly completedAt?: string },
  settledFrom: string | undefined,
  now: number,
  t: DagMessages,
): string | null {
  switch (phase) {
    case "running":
      return span(times.startedAt, now, t);
    case "settled":
      return times.completedAt === undefined ? null : span(settledFrom, Date.parse(times.completedAt), t);
    case "waiting": {
      const waited = span(times.createdAt, now, t);
      return waited === null ? null : t.waiting(waited);
    }
    default:
      return null;
  }
}

/**
 * What runs a step, or a subagent: the category its task was routed to, or else the agent it was given (`kind`), and
 * the model it runs on, each null until omo has said it. `text` says them in one line, a category as omo writes it
 * (`t.category`), for the box's title and the screen reader's lists.
 */
export type Runner = { readonly kind: string | null; readonly model: string | null; readonly text: string };

/** What runs `step`, or a subagent (`Runner`); null until omo has said any of it. */
function stepRunner(step: Pick<SupervisorDagNode, "category" | "agent" | "model">, t: DagMessages): Runner | null {
  const kind = step.category ?? step.agent ?? null;
  const model = step.model ?? null;
  if (kind === null && model === null) return null;
  const named = step.category === undefined ? kind : t.category(step.category);
  return { kind, model, text: [named, model].filter((part) => part !== null).join(" · ") };
}

/**
 * How far `step`, or a subagent, has got, in one line: the turns its task has taken, the tool calls it has made, and
 * what it has cost, each once omo has said it; null until omo has said any of them.
 */
function stepMeta(step: Pick<SupervisorDagNode, "turns" | "toolCalls" | "costUsd">, t: DagMessages): string | null {
  const parts = [
    step.turns === undefined ? null : t.turns(step.turns),
    step.toolCalls === undefined ? null : t.toolCalls(step.toolCalls),
    step.costUsd === undefined ? null : t.cost(step.costUsd),
  ].filter((part) => part !== null);
  return parts.length > 0 ? parts.join(" · ") : null;
}

/** Whether code point `code` is drawn wide: Hangul, CJK, and fullwidth characters. */
const isWide = (code: number) =>
  (code >= 0x1100 && code <= 0x115f) ||
  (code >= 0x2e80 && code <= 0xa4cf) ||
  (code >= 0xac00 && code <= 0xd7a3) ||
  (code >= 0xf900 && code <= 0xfaff) ||
  (code >= 0xfe30 && code <= 0xfe4f) ||
  (code >= 0xff00 && code <= 0xff60) ||
  (code >= 0xffe0 && code <= 0xffe6);

/**
 * A piece of a box's text: `text` in `weight`, and the margin after it, `end` pixels, which with a space sets the next
 * piece apart, as a run's label sets its name, status, and progress apart (`RunView`).
 */
type Piece = { readonly text: string; readonly weight?: Weight; readonly end?: number };

/**
 * Counts the lines the pieces of a box's text wrap to in lines `width` pixels wide: the pieces one after another, a
 * space apart, as text of `white-space: normal` is laid out.
 */
type TextMeasure = { readonly lines: (pieces: readonly Piece[], width: number) => number };

/**
 * How many lines `pieces` wrap to in `room` pixels, each measured as `widthIn` its weight measures text: greedily at
 * their spaces, as a browser wraps them, a word wider than a line starting a line of its own and broken anywhere
 * (`overflow-wrap: anywhere`), as many of its characters to each line as fit.
 */
function wrapLines(
  pieces: readonly Piece[],
  room: number,
  widthIn: (weight: Weight) => (text: string) => number,
): number {
  let lines = 1;
  // The width of the text on the line so far, none at the start of a line.
  let line = 0;
  for (const { text, weight = "normal", end = 0 } of pieces) {
    const width = widthIn(weight);
    const space = width(" ");
    const words = text.split(/\s+/).filter((word) => word !== "");
    for (const [index, word] of words.entries()) {
      // A piece's margin stays on the line of its last word.
      const margin = index === words.length - 1 ? end : 0;
      const size = width(word) + margin;
      if (line > 0 && line + space + size <= room) {
        line += space + size;
        continue;
      }
      if (line > 0) lines += 1;
      if (size <= room) {
        line = size;
        continue;
      }
      line = 0;
      for (const char of word) {
        const glyph = width(char);
        if (line > 0 && line + glyph > room) {
          lines += 1;
          line = 0;
        }
        line += glyph;
      }
      line += margin;
    }
  }
  return lines;
}

/**
 * How many lines `pieces` wrap to in `width` pixels by an estimate (`UNIT_WIDTH`): two width units for a wide
 * character, one for any other and for the space between two pieces, and as many as a margin is wide.
 */
function estimatedLines(pieces: readonly Piece[], width: number): number {
  let units = pieces.length - 1;
  for (const { text, end = 0 } of pieces) {
    units += Math.ceil(end / UNIT_WIDTH);
    for (const char of text) units += isWide(char.codePointAt(0)!) ? 2 : 1;
  }
  return Math.max(1, Math.ceil(units / (Math.floor(width / UNIT_WIDTH) - WRAP_WASTE_UNITS)));
}

/**
 * Measures the boxes' text (`TextMeasure`) on a canvas, in the font the page's body is set in, the app's, at
 * `TEXT_SIZE` (`wrapLines`). Where there is no `OffscreenCanvas` (jsdom), it estimates the text's lines by its
 * characters instead (`estimatedLines`).
 */
function textMeasure(): TextMeasure {
  const context = typeof OffscreenCanvas === "undefined" ? null : new OffscreenCanvas(1, 1).getContext("2d");
  if (context === null) return { lines: estimatedLines };
  const family = getComputedStyle(document.body).fontFamily;
  const widthIn = (weight: Weight) => {
    const font = `${fontWeights[weight]} ${TEXT_SIZE}px ${family}`;
    return (text: string) => {
      context.font = font;
      return context.measureText(text).width;
    };
  };
  return { lines: (pieces, width) => wrapLines(pieces, width - TEXT_SLACK, widthIn) };
}

/**
 * The measure of the boxes' text (`textMeasure`), made again each time the document's fonts finish loading, which lays
 * the graph out again: the app's font is a web font (Geist, `src/index.css`), and text measured before it loaded was
 * measured in a fallback.
 */
export function useTextMeasure(): TextMeasure {
  const [measure, setMeasure] = useState(textMeasure);
  useEffect(() => {
    // jsdom has no font set.
    const fonts = document.fonts as FontFaceSet | undefined;
    if (fonts === undefined) return;
    let mounted = true;
    const remeasure = () => {
      if (mounted) setMeasure(textMeasure());
    };
    void fonts.ready.then(remeasure);
    fonts.addEventListener("loadingdone", remeasure);
    return () => {
      mounted = false;
      fonts.removeEventListener("loadingdone", remeasure);
    };
  }, []);
  return measure;
}

/**
 * The lines of the box of a step, or of a subagent, measured as they wrap in it (`TextMeasure`): `text`, those of its
 * name, beside the tag of a subagent's box, of its state line and of how far it has got once omo has said it, which keep
 * to a line each, and of what runs it (`runnerLines`); and `output`, those of its output, none until omo has said it,
 * and at most `OUTPUT_LINES`, the lines it is cut to.
 */
type StepLines = { readonly text: number; readonly output: number };

/** The lines what runs a step takes in its box (`Runner`): its chip on a line of its own, then its model's lines. */
function runnerLines({ kind, model }: Runner, measure: TextMeasure): number {
  return (
    (kind === null ? 0 : measure.lines([{ text: kind, weight: "medium" }], CHIP_TEXT_WIDTH)) +
    (model === null ? 0 : measure.lines([{ text: model }], STEP_TEXT_WIDTH))
  );
}

/** The lines of the box of `step`, or of a subagent, the first line of whose name holds `name` (`StepLines`). */
function boxLines(
  step: SupervisorDagNode | SupervisorLaneTask,
  name: readonly Piece[],
  t: DagMessages,
  measure: TextMeasure,
): StepLines {
  const runner = stepRunner(step, t);
  return {
    text:
      measure.lines(name, STEP_TEXT_WIDTH) +
      1 +
      (stepMeta(step, t) === null ? 0 : 1) +
      (runner === null ? 0 : runnerLines(runner, measure)),
    output:
      step.output === undefined ? 0 : Math.min(OUTPUT_LINES, measure.lines([{ text: step.output }], STEP_TEXT_WIDTH)),
  };
}

/** The lines of `step`'s box (`StepLines`). */
const stepLines = (step: SupervisorDagNode, t: DagMessages, measure: TextMeasure) =>
  boxLines(step, [{ text: stepName(step), weight: "medium" }], t, measure);

/**
 * The lines of subagent `task`'s box (`StepLines`): the first line of its name holds the box's tag, `tag`, too, which
 * takes as much of it as its text and the room around it (`TAG_ROOM`), wherever on the line it sits.
 */
const subagentLines = (task: SupervisorLaneTask, tag: string, t: DagMessages, measure: TextMeasure) =>
  boxLines(
    task,
    [
      { text: tag, weight: "medium", end: TAG_ROOM },
      { text: subagentName(task), weight: "medium" },
    ],
    t,
    measure,
  );

/** The room the text of a step's box needs, in pixels: its lines, and the rule above its output when it has one. */
const stepTextHeight = ({ text, output }: StepLines) =>
  (text + output) * STEP_LINE_HEIGHT + (output === 0 ? 0 : OUTPUT_RULE);

/**
 * The height of the boxes of steps whose lines are `lines`: the most room any of their text needs, never less than
 * `MIN_STEP_LINES` lines.
 */
function stepHeightOf(lines: readonly StepLines[]): number {
  return Math.max(MIN_STEP_LINES * STEP_LINE_HEIGHT, ...lines.map(stepTextHeight)) + STEP_PADDING;
}

/**
 * The most lines the output of a step whose lines are `lines` may take in a box `height` pixels tall: `OUTPUT_LINES`,
 * or fewer where the room the box has left below its other lines and the rule is less, so that a step in a box made
 * tall by another step's text still has its output cut to `OUTPUT_LINES` (`clamp`).
 */
const outputRoom = ({ text }: StepLines, height: number) =>
  Math.min(
    OUTPUT_LINES,
    Math.floor((height - STEP_PADDING - text * STEP_LINE_HEIGHT - OUTPUT_RULE) / STEP_LINE_HEIGHT),
  );

/**
 * `step` as its box and the screen reader's list say it at `now`, `byId` holding the steps of its run, its output given
 * at most `outputLines` lines of its box (`outputRoom`).
 */
function stepData(
  step: SupervisorDagNode,
  byId: ReadonlyMap<string, SupervisorDagNode>,
  dimmed: boolean,
  outputLines: number,
  now: number,
  t: DagMessages,
): StepData {
  return {
    step,
    name: stepName(step),
    detail: [
      own(t.stepState, step.state) ? t.stepState[step.state] : step.state,
      step.attempt > 1 ? t.attempt(step.attempt) : null,
      step.paused === true ? t.paused : null,
    ]
      .filter((part) => part !== null)
      .join(" · "),
    duration: phaseDuration(stepPhase(step.state), step, step.startedAt, now, t),
    runner: stepRunner(step, t),
    meta: stepMeta(step, t),
    look: own(stepLooks, step.state) ? stepLooks[step.state] : unknownLook,
    after: step.dependsOn.flatMap((id) => {
      const prerequisite = byId.get(id);
      return prerequisite === undefined ? [] : [stepName(prerequisite)];
    }),
    dimmed,
    outputLines,
  };
}

/** The task states omo names; a subagent in any other state is drawn as unknown. */
type TaskState = "pending" | "running" | "paused" | "completed" | "error" | "cancelled" | "interrupted" | "lost";

/** A paused subagent, held until it goes on, is set apart as a paused run's status is (`runTones`). */
const pausedLook: StepLook = { box: tonePanel.attention, text: toneText.attention, icon: CirclePause };

/**
 * A subagent's look by its state: the look of the step state that says the same, or the paused look. An interrupted
 * task was stopped before it finished, not failed by an error of its own, so it is drawn as a cancelled step is:
 * stopped rather than failed. A lost task is one whose session omo lost: it never settled and never comes back, its
 * work as undone as a failed task's, so it is drawn failed.
 */
const taskLooks: Record<TaskState, StepLook> = {
  pending: stepLooks.pending,
  running: stepLooks.running,
  paused: pausedLook,
  completed: stepLooks.completed,
  error: stepLooks.failed,
  cancelled: stepLooks.cancelled,
  interrupted: stepLooks.cancelled,
  lost: stepLooks.failed,
};

/**
 * The phase of subagent `state`, as a step's is (`stepPhase`): a running task is on its way, and a paused one too,
 * which has not settled; one that completed, failed, was cancelled, interrupted, or lost is settled; a pending one
 * waits.
 */
function taskPhase(state: SupervisorLaneTask["state"]): Phase | null {
  switch (state) {
    case "running":
    case "paused":
      return "running";
    case "completed":
    case "error":
    case "cancelled":
    case "interrupted":
    case "lost":
      return "settled";
    case "pending":
      return "waiting";
    default:
      return null;
  }
}

/**
 * A subagent as its box and the screen reader's list say it: the task, its name (label or id), its state, how long it
 * has run, ran, or waited, what runs it, how far it has got, its look, and why it failed when it is drawn failed, as a
 * failed step's box says it. `outputLines` is the most lines of its box its output may take: at most `OUTPUT_LINES`,
 * and no more than the room the box has left below its other lines (`outputRoom`), which `SubagentView` clamps it to.
 */
export type SubagentData = {
  readonly task: SupervisorLaneTask;
  readonly name: string;
  readonly detail: string;
  readonly duration: string | null;
  readonly runner: Runner | null;
  readonly meta: string | null;
  readonly look: StepLook;
  readonly error: string | undefined;
  readonly outputLines: number;
};
export type SubagentNode = Node<SubagentData, "subagent">;

/** A subagent's name: its task's label, or its id when it has none. */
const subagentName = (task: SupervisorLaneTask) => task.label ?? task.id;

/**
 * Subagent `task` as its box and the screen reader's list say it at `now` (`SubagentData`), its output given at most
 * `outputLines` lines of its box (`outputRoom`).
 */
function subagentData(
  task: SupervisorLaneTask,
  outputLines: number,
  now: number,
  t: DagMessages,
  s: SubagentMessages,
): SubagentData {
  const look = own(taskLooks, task.state) ? taskLooks[task.state] : unknownLook;
  return {
    task,
    name: subagentName(task),
    detail: own(s.state, task.state) ? s.state[task.state] : task.state,
    // A task that settled before the bridge saw it running has no start: its creation is the latest time known to come
    // before its run, so its time counts from there, its wait to start included, rather than not at all.
    duration: phaseDuration(taskPhase(task.state), task, task.startedAt ?? task.createdAt, now, t),
    runner: stepRunner(task, t),
    meta: stepMeta(task, t),
    look,
    error: look === stepLooks.failed ? task.error : undefined,
    outputLines,
  };
}

/** How many of `subagents` run, out of how many, as their box's label, and the heading of a lane with no runs, say it. */
export const subagentSummary = (subagents: readonly SubagentData[], s: SubagentMessages) =>
  s.summary(subagents.filter(({ task }) => task.state === "running").length, subagents.length);

/**
 * A run's steps by id, and sorted into columns: a column for each wave, in order, then a column of the steps no wave
 * names. `waves` counts the columns that are waves, and `active` lists, in order, the indexes of the waves the run is
 * working on while it is running or paused: each wave with a running step, since a step starts as soon as the steps
 * it depends on finish, whatever its wave, or else the first wave with a step that has not settled (completed,
 * failed, cancelled, or skipped). It is empty when the run is at no wave.
 */
type RunColumns = {
  readonly byId: ReadonlyMap<string, SupervisorDagNode>;
  readonly columns: readonly (readonly SupervisorDagNode[])[];
  readonly waves: number;
  readonly active: readonly number[];
};

/** Sorts `run`'s steps into its columns (`RunColumns`). */
function columnsOf(run: SupervisorDagRun): RunColumns {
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
  const rows = new Map<string, number>();
  for (const [x, column] of columns.entries()) {
    if (x > 0) {
      const ranked = column.map((step) => {
        const predecessors = step.dependsOn.flatMap((id) => {
          const row = rows.get(id);
          return row === undefined ? [] : [row];
        });
        return {
          step,
          mean: predecessors.length
            ? predecessors.reduce((sum, row) => sum + row, 0) / predecessors.length
            : Infinity,
        };
      });
      columns[x] = ranked.sort((a, b) => a.mean - b.mean).map(({ step }) => step);
    }
    columns[x].forEach((step, row) => rows.set(step.id, row));
  }
  const indexes = Array.from({ length: waves }, (_, x) => x);
  const running = indexes.filter((x) => columns[x].some((step) => step.state === "running"));
  const at = indexes.find((x) => columns[x].some((step) => !settledStates.has(step.state)));
  const active = running.length > 0 ? running : at === undefined ? [] : [at];
  return { byId, columns, waves, active: isLive(run) ? active : [] };
}

/** The pieces of a run's label (`RunView`): its name, then its status and its progress, each set apart. */
const labelPieces = ({ name, status, progress }: RunData): Piece[] => [
  { text: name, weight: "medium", end: RUN_LABEL_GAP },
  { text: status, end: RUN_LABEL_GAP },
  { text: progress },
];

/** The pieces of the subagents' label (`SubagentsView`): their title, then how many of them run, set apart. */
const subagentsPieces = ({ title, summary }: SubagentsData): Piece[] => [
  { text: title, weight: "medium", end: RUN_LABEL_GAP },
  { text: summary },
];

/**
 * How far below the top of their boxes the runs' waves, and the subagents, start: below the row of the boxes' labels
 * (`GroupLabel`), as tall as the label that wraps to the most lines needs, each label's `pieces` wrapping in a box
 * `width` pixels wide, so that every run's waves and steps, and the subagents, line up.
 */
function runTopOf(
  labels: readonly { readonly pieces: readonly Piece[]; readonly width: number }[],
  measure: TextMeasure,
): number {
  // A label has its box's width less the box's border and the label's inset on each side.
  const lines = labels.map(({ pieces, width }) => measure.lines(pieces, width - 2 * (1 + RUN_INSET)));
  return RUN_INSET + RUN_LABEL_HEIGHT + (Math.max(1, ...lines) - 1) * STEP_LINE_HEIGHT;
}

type StepPlacement = { node: StepNode; column: number };
type ChannelLeg = { from: number; to: number; x: number };
type GridCell = { column: number; row: number };

/**
 * A dependency as `planEdges` lays it out on the grid of columns and rows, before any box is placed: its ports, each
 * `offset` pixels down the side of the card it sits on, and where it crosses the columns between its ends, if it
 * crosses any: level with one of its ports (`port`), or on the `track`th of the `tracks` it shares the gap below
 * the `row` of those columns' boxes with.
 */
type EdgePlan = {
  id: string;
  source: string;
  target: string;
  start: { cell: GridCell; offset: number };
  end: { cell: GridCell; offset: number };
  cross?: { port: "start" | "end" } | { row: number; track: number; tracks: number };
};

/**
 * Plans each dependency of `run` on the grid of `cells` (its steps' columns and rows). Its ports are spread evenly
 * down the sides of its cards, in the order of the rows at their other ends. An edge between columns that are not
 * adjacent crosses the columns between them along a straight horizontal line: level with one of its ports when that
 * port lies below every box of those columns, or else in the gap below one of their rows, the one nearest halfway
 * between its ports, on a track of its own there. The gaps are widened to hold their tracks (`rowGaps`), so the
 * planning goes by rows rather than by pixels.
 */
function planEdges(
  cells: ReadonlyMap<string, GridCell>,
  run: SupervisorDagRun,
  layout: { index: number; columnSizes: readonly number[]; stepHeight: number },
): EdgePlan[] {
  const { index, columnSizes, stepHeight } = layout;
  const plans = run.nodes.flatMap((step) => {
    const target = cells.get(step.id);
    if (target === undefined) return [];
    return step.dependsOn.flatMap((id): EdgePlan[] => {
      const source = cells.get(id);
      if (source === undefined) return [];
      return [{
        id: `${index}:${id}->${step.id}`,
        source: id,
        target: step.id,
        start: { cell: source, offset: 0 },
        end: { cell: target, offset: 0 },
      }];
    });
  });
  for (const face of ["start", "end"] as const) {
    const other = face === "start" ? "end" : "start";
    const groups = new Map<GridCell, EdgePlan[]>();
    for (const plan of plans) {
      const { cell } = plan[face];
      if (!groups.has(cell)) groups.set(cell, []);
      groups.get(cell)?.push(plan);
    }
    for (const group of groups.values()) {
      group.sort((a, b) => a[other].cell.row - b[other].cell.row);
      group.forEach((plan, i) => {
        plan[face].offset = stepHeight * (i + 1) / (group.length + 1);
      });
    }
  }

  // Halfway between the ports is measured as if every gap were `ROW_GAP`, from the top of the first row.
  const pitch = stepHeight + ROW_GAP;
  const bands = new Map<number, EdgePlan[]>();
  for (const plan of plans) {
    const { start, end } = plan;
    const distance = end.cell.column - start.cell.column;
    if (distance === 1) continue;
    // If a snapshot lists a dependency out of wave order, cross below or between the endpoint columns too.
    const crossed = distance > 1
      ? columnSizes.slice(start.cell.column + 1, end.cell.column)
      : columnSizes.slice(end.cell.column, start.cell.column + 1);
    const count = Math.max(...crossed);
    if (distance > 1 && (start.cell.row >= count || end.cell.row >= count)) {
      plan.cross = { port: start.cell.row >= count ? "start" : "end" };
      continue;
    }
    const middle = ((start.cell.row + end.cell.row) * pitch + start.offset + end.offset) / 2;
    const row = Math.max(0, Math.min(count - 1, Math.round((middle - stepHeight - ROW_GAP / 2) / pitch)));
    if (!bands.has(row)) bands.set(row, []);
    bands.get(row)?.push(plan);
  }
  for (const [row, group] of bands) {
    group.forEach((plan, track) => {
      plan.cross = { row, track, tracks: group.length };
    });
  }
  return plans;
}

/**
 * The gap below each of the graph's `rows` of boxes: `ROW_GAP`, and a `ROW_GAP` more for each track the run with
 * the most edges crossing a column there needs (`planEdges`), so that its tracks lie `ROW_GAP` apart and as far from
 * the boxes above and below them. Every column of every run keeps these gaps, so that the rows line up.
 */
function rowGaps(rows: number, plans: readonly (readonly EdgePlan[])[]): number[] {
  const gaps = Array.from({ length: rows }, () => ROW_GAP);
  for (const plan of plans.flat()) {
    const cross = plan.cross;
    if (cross === undefined || "port" in cross) continue;
    gaps[cross.row] = Math.max(gaps[cross.row], ROW_GAP * (cross.tracks + 1));
  }
  return gaps;
}

/**
 * Lays each dependency `planEdges` planned out at zoom 1, by the boxes of its `steps`, `rowBottom` of each row,
 * and the gap below it (`rowGaps`). An edge changes height only in the gaps between columns, along one cubic curve
 * per gap: the curve starts and ends level on the card edges that bound the gap, and its control points lie inside the
 * gap, so that it never enters a card. A forward curve has its control points a `CURVE_HANDLE` of its width from its
 * ends, as every other forward curve does; only a dependency listed out of wave order folds back, with both control
 * points on its own channel, since its ends share an `x`. Edges cross intermediate columns along a straight
 * horizontal line, at the port height or on the track `planEdges` chose, the tracks of a gap spread evenly across
 * it. An edge between adjacent columns is a single curve from port to port.
 */
function routeEdges(
  plans: readonly EdgePlan[],
  steps: ReadonlyMap<string, StepPlacement>,
  layout: {
    columnSizes: readonly number[];
    rowBottom: (row: number) => number;
    gaps: readonly number[];
    still: boolean;
  },
): RoutedEdge[] {
  const { columnSizes, rowBottom, gaps, still } = layout;
  const routes = plans.flatMap((plan) => {
    const source = steps.get(plan.source);
    const target = steps.get(plan.target);
    if (source === undefined || target === undefined) return [];
    const start = { x: source.node.position.x + STEP_WIDTH, y: source.node.position.y + plan.start.offset };
    const end = { x: target.node.position.x, y: target.node.position.y + plan.end.offset };
    const { cross } = plan;
    const travel = cross === undefined
      ? end.y
      : "port" in cross
        ? cross.port === "start" ? start.y : end.y
        : rowBottom(cross.row) + gaps[cross.row] * (cross.track + 1) / (cross.tracks + 1);
    return [{ id: plan.id, source, target, start, end, travel }];
  });

  const channels = Array.from({ length: columnSizes.length + 1 }, (): ChannelLeg[] => []);
  const reserve = (gap: number, from: number, to: number) => {
    if (from === to) return undefined;
    const leg = { from, to, x: 0 };
    channels[gap].push(leg);
    return leg;
  };
  const reserved = routes.map(({ source, target, start, end, travel }) => target.column > source.column ? {} : {
    departure: reserve(source.column + 1, start.y, travel),
    arrival: reserve(target.column, travel, end.y),
  });
  const first = steps.values().next().value?.node.position.x ?? 0;
  // The card edges that bound each gap. Before the first column and after the last, the gap is `RUN_INSET` wide.
  const sides = (gap: number) => {
    const right = first + gap * (STEP_WIDTH + WAVE_GAP);
    if (gap === 0) return { left: right - RUN_INSET, right };
    const left = right - WAVE_GAP;
    return { left, right: gap === columnSizes.length ? left + RUN_INSET : right };
  };
  for (const [gap, channel] of channels.entries()) {
    const direction = (leg: ChannelLeg) => Math.sign(leg.to - leg.from);
    channel.sort((a, b) => direction(b) - direction(a) || direction(a) * (b.from - a.from || b.to - a.to));
    const { left, right } = sides(gap);
    const inset = gap === 0 || gap === columnSizes.length ? 0 : 16;
    const leftBound = left + inset;
    const rightBound = right - inset;
    channel.forEach((leg, i) => {
      leg.x = leftBound + (rightBound - leftBound) * (i + 1) / (channel.length + 1);
    });
  }
  return routes.map(({ id, source, target, start, end, travel }, i) => {
    const { departure, arrival } = reserved[i];
    // A curve starts where the path is and ends where the path goes on from: a departure crosses its gap toward a
    // later column, or turns back to the side it left when a dependency listed out of wave order leads to an earlier
    // one, and an arrival comes in from either side to the target's port. An edge between adjacent columns is one
    // curve from port to port, which is straight when the ports are level. A forward curve bends by the shared
    // handle; a fold-back curve, whose ends share an `x`, bends on the channel it reserved.
    const forward = target.column > source.column;
    const leg = (from: XYPosition, to: XYPosition, channel?: ChannelLeg) => {
      const handle = CURVE_HANDLE * (to.x - from.x);
      const bends = channel ? [channel.x, channel.x] as const : [from.x + handle, to.x - handle] as const;
      return { from, to, bends };
    };
    const exit = { x: sides(source.column + 1)[forward ? "right" : "left"], y: travel };
    const entry = { x: sides(target.column)[forward ? "left" : "right"], y: travel };
    const legs = target.column === source.column + 1
      ? [leg(start, end)]
      : [
        ...(start.y !== travel ? [leg(start, exit, departure)] : []),
        ...(travel !== end.y ? [leg(entry, end, arrival)] : []),
      ];
    const state = source.node.data.step.state;
    const running = state === "running";
    const style = running ? runningEdgeStyle
      : state === "completed" ? doneEdgeStyle
      : waitingStates.has(state) ? waitingEdgeStyle
      : edgeStyle;
    return {
      id,
      type: "dependency",
      source: source.node.id,
      target: target.node.id,
      animated: running && !still,
      style,
      data: { start, end, legs },
    };
  });
}

/**
 * Lays the lane's `runs` out left to right, oldest first, each in a box with a row at its top that says its name,
 * status, and progress, and after them its subagents, `tasks`, in a box with a row at its top that says how many of
 * them run, out of how many: each row is wrapped to its box's width, and as tall in every box as the label with the
 * most lines needs (`runTopOf`). Inside its box a run is laid out left to right too: a column for each wave, in order,
 * then a column of the steps no wave names. A column is one box wide and stacks its steps `ROW_GAP` apart, or further
 * where edges cross a column between its boxes (`rowGaps`), every column keeping the same rows. After the
 * first column, steps follow the mean row of their predecessors in earlier columns, with ties and steps without
 * such predecessors keeping their wave order and the latter coming last (`columnsOf`). Each column
 * starts `WAVE_GAP` after the one before it ends, and its first step right below the row of the waves' labels, so
 * that every column starts where the others do, however many steps it has. The row above the columns labels
 * each wave with how many of its steps are completed, out of how many, marks the label of each wave a running or paused
 * run is working on (`RunColumns`), and says the order of the waves: one thin arrow at each boundary between two waves
 * of a run, and none before the first (`WaveView`). An edge leads into each step from each step it depends on, from
 * evenly spaced ports along the one's right side to ports along the other's left. Edges curve in the gaps between
 * columns and cross any intervening column horizontally, below its boxes or on a track of their own between them.
 * The edges out of a completed step are solid and stand out, those out of a running step are dashed and, unless the
 * user asks for less motion, move, and those out of a step that has yet to run are dashed, gray, and still. What a
 * step runs after is said in its box's title and the screen reader's list too. Nothing joins the steps of a wave,
 * which run side by side, nor two runs' boxes: omo reports no run as depending on another (`SupervisorDagRun`), and
 * runs may go on side by side. A
 * wave whose steps have all settled is done: its label starts with a check, and while its run goes on its steps are
 * dimmed, so that the steps still running stand out. The column of the steps no wave names is no wave: it gets no
 * label and no arrow. The subagents, which no edge joins, fill columns oldest first, each from the top down: their
 * columns are as far apart as the boxes of a column, and their rows are the graph's, in line with the runs' steps.
 * The graph has as many rows as the column of any run with the most steps, or, with no runs, a row for each three
 * subagents, up to `SUBAGENT_ROWS`, so that a graph of subagents alone is wider than tall. Every group's box, a
 * run's or the subagents', is as tall as the graph, so that the boxes in them line up. Every box of a step or a
 * subagent is as tall as the lane's boxes need (`stepHeightOf`): the room of the one with the most to say, its text
 * measured as it wraps in the box (`measure`), its output at most `OUTPUT_LINES` lines, never less than
 * `MIN_STEP_LINES` lines, so that the rows line up; the box's height, and the height of the row of labels, are part of
 * the layout's `key`. Each box says how long its step or subagent has run, ran, or waited at `now`, which moves no box:
 * the layout's `key` leaves it out.
 */
export function layoutGraph(
  runs: readonly SupervisorDagRun[],
  tasks: readonly SupervisorLaneTask[],
  now: number,
  t: DagMessages,
  s: SubagentMessages,
  measure: TextMeasure,
  still: boolean,
): GraphLayout {
  const sorted = runs.map(columnsOf);
  // The graph's rows: the most steps any column has, a run with no steps yet keeping the room of one, so that its box
  // still holds its label, and a lane with no runs has a row for each three subagents, up to `SUBAGENT_ROWS`.
  const rows =
    sorted.length > 0
      ? Math.max(1, ...sorted.flatMap(({ columns }) => columns.map((column) => column.length)))
      : Math.min(SUBAGENT_ROWS, Math.ceil(tasks.length / SUBAGENT_ROWS));
  // Each box's lines, measured once for the height of every box and for the room each box leaves its output.
  const lines = sorted.map(({ columns }) => columns.map((column) => column.map((step) => stepLines(step, t, measure))));
  const taskLines = tasks.map((task) => subagentLines(task, s.tag, t, measure));
  const stepHeight = stepHeightOf([...lines.flat(2), ...taskLines]);
  const handles = stepHandles(stepHeight);
  // How many columns each run has, each one box wide, a run with no steps yet keeping the room of one.
  const columnCounts = sorted.map(({ columns }) => Math.max(1, columns.length));
  const labels = runs.map(
    (run, r): RunData => ({
      index: r,
      name: runName(run),
      status: runStatus(run.status, t),
      text: toneText[runTone(run.status)],
      progress: runProgress(run, t),
    }),
  );
  // A run's box holds its columns, each after the first `WAVE_GAP` after the one before it, and the room around them.
  const widths = sorted.map(({ waves }, r) => {
    const inset = waves > 0 ? WAVE_INSET : 0;
    return 2 * (RUN_INSET + inset) + columnCounts[r] * (STEP_WIDTH + WAVE_GAP) - WAVE_GAP;
  });
  const subagents = tasks.map((task, i) => subagentData(task, outputRoom(taskLines[i], stepHeight), now, t, s));
  const subagentsLabel: SubagentsData = { title: s.title, summary: subagentSummary(subagents, s) };
  // The subagents' box holds as many columns as their boxes fill.
  const subagentsWidth = 2 * RUN_INSET + Math.ceil(tasks.length / rows) * (STEP_WIDTH + ROW_GAP) - ROW_GAP;
  const groupLabels = labels.map((label, r) => ({ pieces: labelPieces(label), width: widths[r] }));
  if (tasks.length > 0) groupLabels.push({ pieces: subagentsPieces(subagentsLabel), width: subagentsWidth });
  const runTop = runTopOf(groupLabels, measure);
  // Waves take a row above the columns for their labels, and room around the columns. Every run, and the subagents,
  // keep that room when any run has a wave, so that the boxes line up.
  const framed = sorted.some(({ waves }) => waves > 0);
  const top = runTop + (framed ? WAVE_INSET + WAVE_LABEL_HEIGHT : 0);
  // Each run's edges, planned on the grid of its columns and rows, set how wide the gap below each row is, and so
  // where each row starts: `rowTops` holds a row's top, and one more past the last row's gap.
  const cells = sorted.map(({ columns }) => new Map(
    columns.flatMap((column, x) => column.map((step, i): [string, GridCell] => [step.id, { column: x, row: i }])),
  ));
  const plans = sorted.map(({ columns }, r) => planEdges(cells[r], runs[r], {
    index: r, columnSizes: columns.map((column) => column.length), stepHeight,
  }));
  const gaps = rowGaps(rows, plans);
  const rowTops = gaps.reduce((tops, gap, row) => [...tops, tops[row] + stepHeight + gap], [top]);
  const height = rowTops[rows] - ROW_GAP + (framed ? WAVE_INSET : 0) + RUN_INSET;
  const nodes: GraphLayout["nodes"] = [];
  const edges: RoutedEdge[] = [];
  const laid: RunLayout[] = [];
  let origin = 0;
  for (const [r, { byId, columns, waves, active }] of sorted.entries()) {
    const run = runs[r];
    const { name } = labels[r];
    const width = widths[r];
    const inset = waves > 0 ? WAVE_INSET : 0;
    // Where each column starts: `WAVE_GAP` after the one before it ends.
    const left = (x: number) => origin + RUN_INSET + x * (STEP_WIDTH + WAVE_GAP);
    const runBox: RunNode = {
      id: runNodeId(r),
      type: "run",
      position: { x: origin, y: 0 },
      data: labels[r],
      width,
      height,
      measured: { width, height },
      zIndex: -2,
      selectable: false,
      draggable: false,
      focusable: false,
    };
    // A wave is done once each of its steps has settled, and the waves past the last one the run is working on are
    // still to come.
    const done = columns.map((column, x) => x < waves && column.every((step) => settledStates.has(step.state)));
    const last = active.at(-1);
    // A wave spans the graph's full height, its run's row of labels too, so that fitting the view to it keeps that row
    // in view (`focusOf`); its label sits below the row.
    const waveNodes = Array.from({ length: waves }, (_, x): WaveNode => {
      const current = active.includes(x);
      const later = last !== undefined && x > last;
      const completed = columns[x].filter((step) => step.state === "completed").length;
      // A wave's frame is as wide as its column of steps and the room around it.
      const frame = STEP_WIDTH + 2 * WAVE_INSET;
      return {
        id: waveNodeId(r, x),
        type: "wave",
        position: { x: left(x), y: 0 },
        data: {
          index: x,
          label: `${t.wave(x + 1)} · ${completed}/${columns[x].length}`,
          text: current ? toneText.info : done[x] ? doneWaveText : later ? laterWaveText : toneText.neutral,
          current,
          done: done[x],
          top: runTop,
        },
        width: frame,
        height,
        measured: { width: frame, height },
        zIndex: -1,
        selectable: false,
        draggable: false,
        focusable: false,
      };
    });
    // Each column's steps stand one above another from its top, right below the waves' labels, whatever the other
    // columns hold.
    const steps = new Map<string, StepPlacement>();
    const stepNodes = columns.flatMap((column, x) =>
      column.map((step, i) => {
        const node: StepNode = {
          id: stepNodeId(r, step.id),
          type: "step",
          position: { x: inset + left(x), y: rowTops[i] },
          data: stepData(step, byId, isLive(run) && done[x], outputRoom(lines[r][x][i], stepHeight), now, t),
          width: STEP_WIDTH,
          height: stepHeight,
          measured: { width: STEP_WIDTH, height: stepHeight },
          handles,
        };
        steps.set(step.id, { node, column: x });
        return node;
      }),
    );
    nodes.push(runBox, ...waveNodes, ...stepNodes);
    edges.push(...routeEdges(plans[r], steps, {
      columnSizes: columns.map((column) => column.length), rowBottom: (row) => rowTops[row] + stepHeight, gaps, still,
    }));
    laid.push({ run, name, steps: stepNodes.map((node) => node.data), waves, active });
    origin += width + RUN_GAP;
  }
  if (tasks.length > 0) {
    const subagentsBox: SubagentsNode = {
      id: subagentsNodeId,
      type: "subagents",
      position: { x: origin, y: 0 },
      data: subagentsLabel,
      width: subagentsWidth,
      height,
      measured: { width: subagentsWidth, height },
      zIndex: -2,
      selectable: false,
      draggable: false,
      focusable: false,
    };
    const subagentNodes = subagents.map(
      (data, i): SubagentNode => ({
        id: subagentNodeId(data.task.id),
        type: "subagent",
        position: {
          x: origin + RUN_INSET + Math.floor(i / rows) * (STEP_WIDTH + ROW_GAP),
          y: rowTops[i % rows],
        },
        data,
        width: STEP_WIDTH,
        height: stepHeight,
        measured: { width: STEP_WIDTH, height: stepHeight },
      }),
    );
    nodes.push(subagentsBox, ...subagentNodes);
    origin += subagentsWidth + RUN_GAP;
  }
  const live = runs.map(isLive).lastIndexOf(true);
  return {
    // A run's box, waves, and steps are placed by its columns, how many of them are waves, and the runs before it, and
    // the subagents' boxes by their order, the graph's rows, and the runs. A column's ids say how many steps it has,
    // and so how many rows it takes, which sets how tall the graph is and where the subagents' columns break. The
    // waves' row of labels moves every box when the first wave comes or the last goes, and so do a box height that
    // grows or shrinks with the room a box's text needs and a row of labels that grows or shrinks with the lines a
    // label wraps to.
    key: `${runTop}:${stepHeight}:${gaps.join(",")}:${sorted
      .map(({ columns, waves }) => [waves, ...columns.map((column) => column.map((step) => step.id).join(","))].join("|"))
      .join("/")}:${tasks.map((task) => task.id).join(",")}`,
    nodes,
    edges,
    runs: laid,
    subagents,
    focus: runs.length === 0 ? null : live === -1 ? runs.length - 1 : live,
    width: origin - RUN_GAP,
    height,
  };
}
