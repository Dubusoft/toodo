import { useEffect, useLayoutEffect, useRef, useState, type ReactNode, type RefObject } from "react";
import { createPortal } from "react-dom";
import {
  ArrowDown,
  Ban,
  Bot,
  Circle,
  CircleCheck,
  CircleHelp,
  CirclePause,
  CircleX,
  Clock,
  LoaderCircle,
  Lock,
  Scan,
  SkipForward,
  ZoomIn,
  ZoomOut,
  type LucideIcon,
} from "lucide-react";
import { Badge } from "@astryxdesign/core/Badge";
import { ButtonGroup } from "@astryxdesign/core/ButtonGroup";
import { ReactFlow, useReactFlow, useStore, type Node, type NodeProps } from "@xyflow/react";
import "@xyflow/react/dist/style.css";
import { IconButton } from "@/components/button";
import { headingToggle, MaximizeButton, usePanelControl, type PanelControl } from "@/components/lane-view";
import { age, useNow } from "@/components/supervisor-status-panel";
import { toneBadges } from "@/components/task-common";
import { panDuration } from "@/components/timeline/geometry";
import { useMessages } from "@/lib/i18n";
import { barStyles, toneOutline, tonePanel, toneText, typeChip, type Tone } from "@/lib/status-styles";
import type { SupervisorDagNode, SupervisorDagRun, SupervisorLaneDag, SupervisorLaneTask } from "@/lib/supervisor-status";
import { cn } from "@/lib/utils";
import type { Messages } from "@/locales/en";

type DagMessages = Messages["details"]["lane"]["dag"];
type SubagentMessages = Messages["details"]["lane"]["subagents"];

/**
 * A step's box, and the room between the bands (waves) of a run, one above another (`WAVE_GAP`), between the boxes of
 * the runs and of the subagents, one above another too (`RUN_GAP`), and between the boxes of a band's grid (`ROW_GAP`),
 * side by side (`gridColumns`) as well as one above another, which the subagents' grid keeps too, in pixels at zoom 1.
 * `WAVE_GAP` leaves room above the band of every wave but its run's first for the arrow that says the wave runs after
 * the one above it (`WaveView`), and is wider than `ROW_GAP`, so that two waves read apart from the rows of one wave's
 * grid. A box, a step's or a subagent's, is `STEP_WIDTH` wide. Its height is one for the whole
 * lane (`layoutGraph`): the most room the text of any box needs as it wraps in the box (`stepTextHeight`), but never
 * less than `MIN_STEP_LINES` lines, so that every box is as tall and the rows line up. Lines are `STEP_LINE_HEIGHT`
 * tall, and a box takes `STEP_PADDING` more for its padding, border, and slack.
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
const WAVE_GAP = 40;
const RUN_GAP = 40;
const ROW_GAP = 12;
/**
 * The most boxes a row of a grid sets side by side. A band of `n` steps, a wave's or that of the steps no wave names,
 * and the subagents, lay their boxes out left to right in a grid as many boxes wide as the panel's width holds at a
 * zoom that still reads (`acrossOf`), filled row by row in their order and wrapping to the next row when a row is full
 * (`gridColumns`, `gridRows`). Past this many boxes a row would make the graph so wide that a fit to its width draws
 * every box small, so on a wide panel a wave of many steps still wraps to rows.
 */
const MAX_WAVE_COLUMNS = 4;
/**
 * The row at the top of each wave's band where its label sits, and the room around its label and steps, in pixels at
 * zoom 1.
 */
const WAVE_LABEL_HEIGHT = 20;
const WAVE_INSET = 8;
/**
 * The room a run's box leaves around its waves, and the row at the top of the box where the run's label sits, in pixels
 * at zoom 1. The row is `RUN_LABEL_HEIGHT` tall for a label of one line, and a line taller for each more line its label
 * wraps to in the box (`runTopOf`), each box's row as tall as its own label needs. The label's name, status, and
 * progress are set apart by a space and, after the name and the status, a margin of `RUN_LABEL_GAP` (`me-1`).
 */
const RUN_INSET = 8;
const RUN_LABEL_HEIGHT = 20;
const RUN_LABEL_GAP = 4;
/** The zoom the graph is fitted within, never larger than life nor too small to read, and the margin around it. */
const MIN_ZOOM = 0.5;
const MAX_ZOOM = 1;
const FIT_PADDING = 0.1;
/**
 * The least zoom at which a box's text still reads. A grid is as many boxes wide as the panel holds at this zoom with
 * the margin of a fit (`acrossOf`), so that a graph fitted to the panel's width draws its boxes no smaller.
 */
const READ_ZOOM = 0.75;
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
 * tall graph is drawn smaller rather than push the lane's terminal below it out of view. A panel that fills the room it
 * is given (`LaneGraph`'s `fill`) keeps its least height within them, and grows past the most with its room.
 */
const MIN_GRAPH_HEIGHT = 96;
const MAX_GRAPH_HEIGHT = 480;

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

/**
 * A wave the run has passed, each of its steps settled, is labeled muted after a check, and a wave it has yet to reach
 * fainter still, as a step not run yet is dashed.
 */
const doneWaveText = "text-muted-foreground";
const laterWaveText = "text-muted-foreground/70";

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
/** The tone a run's status is said in. */
const runTone = (status: string): Tone => (own(runTones, status) ? runTones[status] : "neutral");
/** How many of a run's steps are done, out of how many. */
const runProgress = (run: SupervisorDagRun, t: DagMessages) =>
  t.progress(run.counts.completed ?? 0, run.counts.total ?? run.nodes.length);
/** Whether omo is still working through `run`: it is running, or paused to go on later. */
const isLive = (run: SupervisorDagRun) => run.status === "running" || run.status === "paused";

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

/**
 * A step with its name (label or id), its state line, how long it has run, ran, or waited (`stepDuration`), what runs
 * it (`stepRunner`), how far it has got (`stepMeta`), its look, the names of the steps it runs after, and whether it is
 * dimmed, as a step of a wave its run has passed is while the run goes on. `outputLines` is the most lines of its box
 * its output may take: at most `OUTPUT_LINES`, and no more than the room the box has left below its other lines
 * (`outputRoom`), which `StepView` clamps it to.
 */
type StepData = {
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
type StepNode = Node<StepData, "step">;

/**
 * A wave's band: its index among its run's waves, its label and the label's color, whether the run is working on it,
 * whether it is done, each of its steps settled, and `after`, the title of the arrow above its band that says it runs
 * after the wave above it, null for the run's first wave, which has none.
 */
type WaveData = {
  readonly index: number;
  readonly label: string;
  readonly text: string;
  readonly current: boolean;
  readonly done: boolean;
  readonly after: string | null;
};
type WaveNode = Node<WaveData, "wave">;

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
type RunNode = Node<RunData, "run">;

/** The subagents' box: what the row at its top says, their title and how many of them run, out of how many. */
type SubagentsData = { readonly title: string; readonly summary: string };
type SubagentsNode = Node<SubagentsData, "subagents">;

/**
 * The ids React Flow knows a run's box, a wave, and a step by, `run` being the run's index among the lane's runs, and
 * the subagents' box and a subagent's, `id` being its task's: they stay apart from each other whatever id omo gave a
 * step or a task, and from another run's when two runs name their steps alike.
 */
const runNodeId = (run: number) => `run:${run}`;
const waveNodeId = (run: number, wave: number) => `wave:${run}:${wave}`;
const stepNodeId = (run: number, id: string) => `step:${run}:${id}`;
const subagentsNodeId = "subagents";
const subagentNodeId = (id: string) => `subagent:${id}`;

/**
 * A run as the graph draws it: the run and its name, its steps band by band, and the indexes of the waves it is working
 * on (`RunBands`).
 */
type RunLayout = {
  readonly run: SupervisorDagRun;
  readonly name: string;
  readonly steps: readonly StepData[];
  readonly active: readonly number[];
};

/**
 * A lane's runs and subagents laid out for React Flow: `key` changes only when a run or a subagent comes or goes or a
 * box moves or changes size, `runs` lists the runs in the order they are drawn, top to bottom, `subagents` the
 * subagents, oldest first, `focus` is the index of the run in focus, the newest one running or paused, else the newest,
 * or null when the lane has no runs, its subagents' box being in focus then, and `width` and `height` are the graph's
 * size at zoom 1.
 */
type GraphLayout = {
  readonly key: string;
  readonly nodes: (RunNode | WaveNode | StepNode | SubagentsNode | SubagentNode)[];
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

/** A state line as a box and the screen reader's lists say it: the state, then how long, when there is a time to say. */
const stateLine = (detail: string, duration: string | null) => (duration === null ? detail : `${detail} · ${duration}`);

/**
 * What a step runs after, `after` being the names of the steps it depends on, as its box's title and the screen
 * reader's list say it; null when it depends on none.
 */
const afterText = (after: readonly string[], t: DagMessages) => (after.length > 0 ? t.after(after.join(", ")) : null);

/**
 * How long `step` has run, ran, or waited at `now`: a running step since it started, a step that ran (completed,
 * failed, or cancelled) from its start to its end, and a step yet to start (pending, blocked, or scheduled) since omo
 * created it, said as a wait. Null for a step in any other state, or without those times.
 */
function stepDuration(step: SupervisorDagNode, now: number, t: DagMessages): string | null {
  switch (step.state) {
    case "running":
      return span(step.startedAt, now, t);
    case "completed":
    case "failed":
    case "cancelled":
      return step.completedAt === undefined ? null : span(step.startedAt, Date.parse(step.completedAt), t);
    case "pending":
    case "blocked":
    case "scheduled": {
      const waited = span(step.createdAt, now, t);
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
type Runner = { readonly kind: string | null; readonly model: string | null; readonly text: string };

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
function useTextMeasure(): TextMeasure {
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
 * How many boxes a row of a grid sets side by side in a panel `width` pixels wide: as many as the panel holds at
 * `READ_ZOOM` with the margin of a fit, inside the insets of a run's box and a wave's band, from one up to
 * `MAX_WAVE_COLUMNS`. One until the panel's width is known.
 */
function acrossOf(width: number): number {
  const room = width / ((1 + FIT_PADDING) * READ_ZOOM) - 2 * (RUN_INSET + WAVE_INSET) + ROW_GAP;
  return Math.min(MAX_WAVE_COLUMNS, Math.max(1, Math.floor(room / (STEP_WIDTH + ROW_GAP))));
}

/**
 * How many boxes the grid of `count` boxes sets side by side in rows `across` boxes wide: all of them when they fit one
 * row, and at least one, so that a run with no steps yet keeps the room of a box.
 */
const gridColumns = (count: number, across: number) => Math.max(1, Math.min(count, across));

/** How many rows the grid of `count` boxes takes in rows `across` boxes wide (`gridColumns`), at least one. */
const gridRows = (count: number, across: number) => Math.max(1, Math.ceil(count / gridColumns(count, across)));

/** How wide the grid of `count` boxes is, in pixels: its boxes side by side (`gridColumns`), `ROW_GAP` apart. */
const gridWidth = (count: number, across: number) => gridColumns(count, across) * (STEP_WIDTH + ROW_GAP) - ROW_GAP;

/** How tall the grid of `count` boxes `stepHeight` pixels tall is: its rows (`gridRows`), `ROW_GAP` apart. */
const gridHeight = (count: number, across: number, stepHeight: number) =>
  gridRows(count, across) * (stepHeight + ROW_GAP) - ROW_GAP;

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

/** The classes that wrap text to its box, breaking a word wider than a line anywhere, so that a word never overflows. */
const wrapText = "whitespace-normal break-words [overflow-wrap:anywhere]";

/** The style that cuts text short past `lines` lines, ending the last with an ellipsis. */
const clamp = (lines: number) => ({
  display: "-webkit-box",
  WebkitBoxOrient: "vertical" as const,
  WebkitLineClamp: lines,
  overflow: "hidden",
});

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
    duration: stepDuration(step, now, t),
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
 * How long subagent `task` has run, ran, or waited at `now`, as a step's time is said (`stepDuration`): a running task
 * since it started, and a paused one too, which has not settled; a task that settled (completed, failed, cancelled,
 * interrupted, or lost) from its start, or from its creation when it has none, to the last time it changed; and a
 * pending task since omo created it, said as a wait. Null for a task in any other state, or without those times.
 */
function taskDuration(task: SupervisorLaneTask, now: number, t: DagMessages): string | null {
  switch (task.state) {
    case "running":
    case "paused":
      return span(task.startedAt, now, t);
    case "completed":
    case "error":
    case "cancelled":
    case "interrupted":
    case "lost":
      // A task that settled before the bridge saw it running has no start: its creation is the latest time known to come
      // before its run, so its time counts from there, its wait to start included, rather than not at all.
      return task.completedAt === undefined ? null : span(task.startedAt ?? task.createdAt, Date.parse(task.completedAt), t);
    case "pending": {
      const waited = span(task.createdAt, now, t);
      return waited === null ? null : t.waiting(waited);
    }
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
type SubagentData = {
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
type SubagentNode = Node<SubagentData, "subagent">;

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
    duration: taskDuration(task, now, t),
    runner: stepRunner(task, t),
    meta: stepMeta(task, t),
    look,
    error: look === stepLooks.failed ? task.error : undefined,
    outputLines,
  };
}

/** How many of `tasks` run, out of how many, as their box's label, and the heading of a lane with no runs, say it. */
const subagentSummary = (tasks: readonly SupervisorLaneTask[], s: SubagentMessages) =>
  s.summary(tasks.filter((task) => task.state === "running").length, tasks.length);

/**
 * A run's steps by id, and sorted into bands: a band for each wave, in order, then a band of the steps no wave names.
 * `waves` counts the bands that are waves, and `active` lists, in order, the indexes of the waves the run is
 * working on while it is running or paused: each wave with a running step, since a step starts as soon as the steps
 * it depends on finish, whatever its wave, or else the first wave with a step that has not settled (completed,
 * failed, cancelled, or skipped). It is empty when the run is at no wave.
 */
type RunBands = {
  readonly byId: ReadonlyMap<string, SupervisorDagNode>;
  readonly bands: readonly (readonly SupervisorDagNode[])[];
  readonly waves: number;
  readonly active: readonly number[];
};

/** Sorts `run`'s steps into its bands (`RunBands`). */
function bandsOf(run: SupervisorDagRun): RunBands {
  const byId = new Map(run.nodes.map((step) => [step.id, step]));
  const placed = new Set<string>();
  const bands: SupervisorDagNode[][] = [];
  for (const wave of run.waves) {
    const band = wave.flatMap((id) => {
      const step = byId.get(id);
      if (step === undefined || placed.has(id)) return [];
      placed.add(id);
      return [step];
    });
    if (band.length > 0) bands.push(band);
  }
  const waves = bands.length;
  const unplaced = run.nodes.filter((step) => !placed.has(step.id));
  if (unplaced.length > 0) bands.push(unplaced);
  const indexes = Array.from({ length: waves }, (_, x) => x);
  const running = indexes.filter((x) => bands[x].some((step) => step.state === "running"));
  const at = indexes.find((x) => bands[x].some((step) => !settledStates.has(step.state)));
  const active = running.length > 0 ? running : at === undefined ? [] : [at];
  return { byId, bands, waves, active: isLive(run) ? active : [] };
}

/**
 * The index of the run in focus among `runs`: the newest one running or paused, else the newest, or null when the lane
 * has no runs, its subagents being in focus then. It depends on the runs alone, so that the heading and the graph,
 * whatever the panel's width, agree on it.
 */
function focusIndex(runs: readonly SupervisorDagRun[]): number | null {
  const live = runs.map(isLive).lastIndexOf(true);
  return runs.length === 0 ? null : live === -1 ? runs.length - 1 : live;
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
 * How far below the top of its box a group's waves, or its subagents, start: below the row of the box's label
 * (`GroupLabel`), as tall as its `pieces` need as they wrap in a box `width` pixels wide. Each box's row is measured
 * for its own label: the boxes stand one above another, so a row as tall as another box's label would only leave
 * room empty.
 */
function runTopOf(pieces: readonly Piece[], width: number, measure: TextMeasure): number {
  // A label has its box's width less the box's border and the label's inset on each side.
  const lines = measure.lines(pieces, width - 2 * (1 + RUN_INSET));
  return RUN_INSET + RUN_LABEL_HEIGHT + (lines - 1) * STEP_LINE_HEIGHT;
}

/**
 * Lays the lane's `runs` out top to bottom, oldest first, `RUN_GAP` apart, each in a box with a row at its top that
 * says its name, status, and progress, and below them its subagents, `tasks`, in a box with a row at its top that says
 * how many of them run, out of how many: each row is wrapped to its box's width and is as tall as its own label needs
 * (`runTopOf`). Every group's box, a run's or the subagents', is as wide as the widest group's grid needs, so that the
 * boxes line up one above another. Inside its box a run is laid out top to bottom too: a band for each wave, in order,
 * then a band of the steps no wave names, each band `WAVE_GAP` below the one above it ends and as wide as the run's box
 * inside its inset. A wave's band holds its label in a row at its top, then its steps in a grid below. A grid lays its
 * boxes out left to right, `ROW_GAP` apart, and wraps to the next row once a row holds `across` boxes (`acrossOf`,
 * `gridColumns`), so that a wave of one step is one box and a wave of many fills rows as wide as the panel reads. A
 * wave's label says how many of its steps are completed, out of how many, and is marked for each wave a running or
 * paused run is working on (`RunBands`); one thin arrow above the band of every wave but its run's first says the
 * order of the waves (`WaveView`). No line joins two steps: what a step runs after is said in its box's title and the
 * screen reader's list, and nothing joins the steps of a wave, which run side by side. Nothing is drawn between two
 * runs' boxes either: omo reports no run as depending on another (`SupervisorDagRun`), and runs may go on side by
 * side. A wave whose steps have all settled is done: its label starts with a check, and while its run goes on its
 * steps are dimmed, so that the steps still running stand out. The band of the steps no wave names is no wave: it is
 * laid out as a last band without a label row, and gets no arrow. The subagents fill a grid `across` boxes wide too,
 * row by row, oldest first. When any run has a wave, every grid, the subagents' too, keeps the inset of a wave's band
 * on each side, so that the columns of every group's boxes line up. Every box of a step or a subagent is as tall as
 * the lane's boxes need (`stepHeightOf`): the room of the one with the most to say, its text measured as it wraps in
 * the box (`measure`), its output at most `OUTPUT_LINES` lines, never less than `MIN_STEP_LINES` lines, so that the
 * rows line up; the box's height, the height of each group's row of labels, and `across` are part of the layout's
 * `key`. Each box says how long its step or subagent has run, ran, or waited at `now`, which moves no box: the
 * layout's `key` leaves it out.
 */
function layoutGraph(
  runs: readonly SupervisorDagRun[],
  tasks: readonly SupervisorLaneTask[],
  now: number,
  t: DagMessages,
  s: SubagentMessages,
  measure: TextMeasure,
  across: number,
): GraphLayout {
  const sorted = runs.map(bandsOf);
  // Each box's lines, measured once for the height of every box and for the room each box leaves its output.
  const lines = sorted.map(({ bands }) => bands.map((band) => band.map((step) => stepLines(step, t, measure))));
  const taskLines = tasks.map((task) => subagentLines(task, s.tag, t, measure));
  const stepHeight = stepHeightOf([...lines.flat(2), ...taskLines]);
  // Every grid keeps the room around a wave's steps when any run has a wave, so that the boxes' columns line up.
  const inset = sorted.some(({ waves }) => waves > 0) ? WAVE_INSET : 0;
  // Every group's box is as wide as the widest grid, a band's or the subagents', and the room around it.
  const counts = [...sorted.flatMap(({ bands }) => bands.map((band) => band.length)), tasks.length];
  const width = 2 * (RUN_INSET + inset) + Math.max(...counts.map((count) => gridWidth(count, across)));
  const labels = runs.map(
    (run, r): RunData => ({
      index: r,
      name: runName(run),
      status: runStatus(run.status, t),
      text: toneText[runTone(run.status)],
      progress: runProgress(run, t),
    }),
  );
  const subagents = tasks.map((task, i) => subagentData(task, outputRoom(taskLines[i], stepHeight), now, t, s));
  const subagentsLabel: SubagentsData = { title: s.title, summary: subagentSummary(tasks, s) };
  const nodes: GraphLayout["nodes"] = [];
  const laid: RunLayout[] = [];
  // The height of each group's row of labels, a run's or the subagents', in the order the groups are drawn.
  const tops: number[] = [];
  // Where the next group's box starts.
  let origin = 0;
  for (const [r, { byId, bands, waves, active }] of sorted.entries()) {
    const run = runs[r];
    const { name } = labels[r];
    const runTop = runTopOf(labelPieces(labels[r]), width, measure);
    tops.push(runTop);
    // A wave is done once each of its steps has settled, and the waves past the last one the run is working on are
    // still to come.
    const done = bands.map((band, x) => x < waves && band.every((step) => settledStates.has(step.state)));
    const last = active.at(-1);
    const waveNodes: WaveNode[] = [];
    const stepNodes: StepNode[] = [];
    // Where the next band starts. A run with no steps yet keeps the room of a band of one box, so that its box still
    // holds its label.
    let top = origin + runTop;
    for (const [x, band] of (bands.length > 0 ? bands : [[]]).entries()) {
      const wave = x < waves;
      const perRow = gridColumns(band.length, across);
      // A wave's steps start below the row of its label; those no wave names right below the band's inset.
      const stepsTop = top + inset + (wave ? WAVE_LABEL_HEIGHT : 0);
      const bandHeight = stepsTop - top + gridHeight(band.length, across, stepHeight) + inset;
      if (wave) {
        const current = active.includes(x);
        const later = last !== undefined && x > last;
        const completed = band.filter((step) => step.state === "completed").length;
        // A wave's band spans its run's box inside its inset, so that fitting the view to it keeps the zoom that fits
        // the run's width (`focusOf`).
        waveNodes.push({
          id: waveNodeId(r, x),
          type: "wave",
          position: { x: RUN_INSET, y: top },
          data: {
            index: x,
            label: `${t.wave(x + 1)} · ${completed}/${band.length}`,
            text: current ? toneText.info : done[x] ? doneWaveText : later ? laterWaveText : toneText.neutral,
            current,
            done: done[x],
            after: x > 0 ? t.waveAfter(x) : null,
          },
          width: width - 2 * RUN_INSET,
          height: bandHeight,
          measured: { width: width - 2 * RUN_INSET, height: bandHeight },
          zIndex: -1,
          selectable: false,
          draggable: false,
          focusable: false,
        });
      }
      // The band's steps fill its grid row by row, left to right, in the band's order.
      for (const [i, step] of band.entries()) {
        stepNodes.push({
          id: stepNodeId(r, step.id),
          type: "step",
          position: {
            x: RUN_INSET + inset + (i % perRow) * (STEP_WIDTH + ROW_GAP),
            y: stepsTop + Math.floor(i / perRow) * (stepHeight + ROW_GAP),
          },
          data: stepData(step, byId, isLive(run) && done[x], outputRoom(lines[r][x][i], stepHeight), now, t),
          width: STEP_WIDTH,
          height: stepHeight,
          measured: { width: STEP_WIDTH, height: stepHeight },
        });
      }
      top += bandHeight + WAVE_GAP;
    }
    const height = top - WAVE_GAP + RUN_INSET - origin;
    const runBox: RunNode = {
      id: runNodeId(r),
      type: "run",
      position: { x: 0, y: origin },
      data: labels[r],
      width,
      height,
      measured: { width, height },
      zIndex: -2,
      selectable: false,
      draggable: false,
      focusable: false,
    };
    nodes.push(runBox, ...waveNodes, ...stepNodes);
    laid.push({ run, name, steps: stepNodes.map((node) => node.data), active });
    origin += height + RUN_GAP;
  }
  if (tasks.length > 0) {
    const subagentsTop = runTopOf(subagentsPieces(subagentsLabel), width, measure);
    tops.push(subagentsTop);
    const height = subagentsTop + 2 * inset + gridHeight(tasks.length, across, stepHeight) + RUN_INSET;
    const perRow = gridColumns(tasks.length, across);
    const subagentsBox: SubagentsNode = {
      id: subagentsNodeId,
      type: "subagents",
      position: { x: 0, y: origin },
      data: subagentsLabel,
      width,
      height,
      measured: { width, height },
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
          x: RUN_INSET + inset + (i % perRow) * (STEP_WIDTH + ROW_GAP),
          y: origin + subagentsTop + inset + Math.floor(i / perRow) * (stepHeight + ROW_GAP),
        },
        data,
        width: STEP_WIDTH,
        height: stepHeight,
        measured: { width: STEP_WIDTH, height: stepHeight },
      }),
    );
    nodes.push(subagentsBox, ...subagentNodes);
    origin += height + RUN_GAP;
  }
  return {
    // A run's box, waves, and steps are placed by its bands, how many of them are waves, and the runs above it, and
    // the subagents' boxes by their order and the runs. A band's ids say how many steps it has, and so, with how many
    // boxes a row holds (`across`), how wide and tall its grid is, which sets how wide every box is, where the bands
    // below it and the runs below its run start, and how tall the graph is. The first wave that comes, or the last
    // that goes, moves every box by the insets of the bands, and so do a box height that grows or shrinks with the
    // room a box's text needs and a group's row of labels that grows or shrinks with the lines its label wraps to.
    key: `${across}:${tops.join(",")}:${stepHeight}:${sorted
      .map(({ bands, waves }) => [waves, ...bands.map((band) => band.map((step) => step.id).join(","))].join("|"))
      .join("/")}:${tasks.map((task) => task.id).join(",")}`,
    nodes,
    runs: laid,
    subagents,
    focus: focusIndex(runs),
    width,
    height: origin - RUN_GAP,
  };
}

const nodeTypes = { run: RunView, step: StepView, wave: WaveView, subagents: SubagentsView, subagent: SubagentView };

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
 * and `error`, why it failed. A dimmed box is faded, so that the steps still running stand out. The box fills the node
 * React Flow places it in.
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
  tag?: string;
}) {
  const Icon = look.icon;
  const title = [name, stateLine(detail, duration), runner?.text ?? null, meta, after, output ?? null, error ?? null]
    .filter((line) => line !== null)
    .join("\n");
  return (
    <div
      data-state={state}
      title={title}
      className={cn(
        // React Flow takes pointer events from a node that can be neither selected nor dragged, as none of the graph's
        // can: the box takes them back, so that its title shows when the pointer rests on it. A drag on it still pans.
        "pointer-events-auto",
        "flex size-full flex-col justify-center rounded-md border bg-card px-2 py-1 text-xs text-foreground",
        look.box,
        dimmed && "opacity-60",
      )}
    >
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
 * A wave's band, as wide as its run's box inside its inset and as tall as its label's row and its grid of steps and the
 * room around them: its label, in the row at the top of the band, marked when the run is working on that wave, and
 * after a check when the wave is done. Every wave but its run's first has a thin arrow above its band, one at each
 * boundary between two waves, in the middle of the gap between the band of the wave above it and its own and in line
 * with the labels' start, that says it runs after that wave, as its title does (`after`).
 */
function WaveView({ data: { index, label, text, current, done, after } }: NodeProps<WaveNode>) {
  return (
    <div className="relative size-full">
      {after !== null && (
        <span
          data-wave-order={index}
          title={after}
          // Two waves' bands are `WAVE_GAP` apart. The arrow takes back the pointer events React Flow takes from its
          // node, as a step's box does (`StepBox`), so that its title shows.
          style={{ left: WAVE_INSET, top: -WAVE_GAP / 2 }}
          className="pointer-events-auto absolute flex -translate-y-1/2 text-muted-foreground"
        >
          <ArrowDown aria-hidden strokeWidth={1.5} className="size-3" />
        </span>
      )}
      <span
        data-wave={index}
        data-current={current ? "true" : undefined}
        data-done={done ? "true" : undefined}
        style={{ left: WAVE_INSET, top: WAVE_INSET }}
        className={cn("absolute flex items-center gap-1 whitespace-nowrap text-xs leading-none font-medium", text)}
      >
        {done && <CircleCheck aria-hidden className="size-3 shrink-0" />}
        {label}
      </span>
    </div>
  );
}

/** The box around a group of the graph's boxes, a run's or the subagents', as wide as the graph. */
const groupBox = "relative size-full rounded-lg border bg-muted/40";

/**
 * The row at the top of a group's box that says what the group is, `children`, one piece after another. The row wraps,
 * breaking long unbroken words, so that a name reads in full however narrow the box is; the graph measures the lines
 * it takes and starts the group's boxes below it (`runTopOf`).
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
 * The nodes to fit the view to in a panel `width` by `height` pixels: undefined (the whole graph) when the zoom that
 * fits the whole graph to the panel is at least `MIN_ZOOM`, and otherwise the waves the run in focus is working on, or
 * that run's box when it is at none, or the subagents' box when the lane has no runs. A wave's band spans its run's
 * box, so fitting the waves keeps the zoom that fits the run's width and centers them, what the run in focus has
 * passed above them and what is still to come below, instead of centering a graph whose current waves may be off
 * screen.
 */
function focusOf(layout: GraphLayout, width: number, height: number): { id: string }[] | undefined {
  const zoom = Math.min(
    width / ((1 + FIT_PADDING) * layout.width),
    height / ((1 + FIT_PADDING) * layout.height),
    MAX_ZOOM,
  );
  if (zoom >= MIN_ZOOM) return undefined;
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
 * graph) to refit then. The first fit is React Flow's own, drawn before the first paint. Once the user has zoomed
 * (`held`), it fits nothing, so that the lane's live updates do not snap their zoom back, until they fit the view again
 * (`ZoomControls`).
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
  const first = useRef(true);
  useEffect(() => {
    if (first.current) {
      first.current = false;
      return;
    }
    if (!held.current) void fitView({ ...fitOptions(nodes), duration: panDuration() });
  }, [layout, width, height, focus]);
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
 * How wide and tall `nodes` of `layout` are together, from the left and top of the first to the right and bottom of
 * the last, or the whole graph when undefined.
 */
function spanOf(layout: GraphLayout, nodes: { id: string }[] | undefined): { width: number; height: number } {
  if (nodes === undefined) return layout;
  const ids = new Set(nodes.map(({ id }) => id));
  const placed = layout.nodes.filter(({ id }) => ids.has(id));
  const right = Math.max(...placed.map(({ position, width = 0 }) => position.x + width));
  const bottom = Math.max(...placed.map(({ position, height = 0 }) => position.y + height));
  return {
    width: right - Math.min(...placed.map(({ position }) => position.x)),
    height: bottom - Math.min(...placed.map(({ position }) => position.y)),
  };
}

/**
 * The height of the panel `layout` is drawn in when the panel is `width` pixels wide: the graph's height at the zoom
 * that fits its width, with the margin around it, kept within the panel's least and most height. Given the nodes in
 * focus (`focusOf`), it is their height at the zoom that fits their width instead: the least height of a panel that
 * fills its room, so that they are drawn as large as its width lets them be, never smaller than in a panel its width
 * sizes.
 */
function panelHeight(layout: GraphLayout, width: number, focus?: { id: string }[]): number {
  const span = spanOf(layout, focus);
  const zoom = Math.min(MAX_ZOOM, Math.max(MIN_ZOOM, width / ((1 + FIT_PADDING) * span.width)));
  return Math.min(MAX_GRAPH_HEIGHT, Math.max(MIN_GRAPH_HEIGHT, Math.ceil(span.height * zoom * (1 + FIT_PADDING))));
}

/**
 * The graph of a lane's runs and subagents, laid out for the panel's width by `layoutAt`, whose grids are as many boxes
 * wide as that width reads (`acrossOf`), in a panel as tall as the graph is at the zoom that fits it to the panel's
 * width (`panelHeight`), or, filling (`fill`), as tall as the room it is given; fitted to it (to the waves the run in
 * focus is working on, or that run's box, or the subagents' box of a lane with no runs, when the whole graph would be
 * drawn smaller than `MIN_ZOOM` in the panel, `focusOf`). A panel that fills its room is never less tall than those
 * nodes need to fit its width (`panelHeight` of them), whatever else shares the room, so their boxes are drawn as large as
 * the panel's width lets them be, rather than small between empty margins; what does not fit then scrolls with the
 * room. React Flow draws the graph read-only: nothing is dragged, connected, selected, or deleted, and dragging pans
 * the view. Buttons at the panel's top right zoom the view in and out, as a pinch does, from `MIN_USER_ZOOM` to
 * `MAX_USER_ZOOM`, past the zoom a fit keeps to, and fit it again (`ZoomControls`); a zoom the user chose holds until
 * they fit the view again (`FitOnChange`), while the wheel alone scrolls past the graph. The graph is drawn for the
 * eye: a screen reader cannot read inside React Flow's application role, so a list for each run that it reads says the
 * same of the run's steps, a list of the subagents says the same of them, and the line above the graph says which
 * waves the run in focus is working on.
 */
function LaneGraph({ layoutAt, fill }: { layoutAt: (width: number) => GraphLayout; fill: boolean }) {
  const { dag: t, subagents: s } = useMessages().details.lane;
  const box = useRef<HTMLDivElement>(null);
  // The panel's top right corner, where the zoom buttons are drawn (`ZoomControls`): the top of a panel taller than the
  // window's body is in view until the body is scrolled, its bottom only after. It lays the app's background under the
  // buttons, whose own fill would let the graph show through.
  const [zoomHost, setZoomHost] = useState<HTMLDivElement | null>(null);
  // Whether the user has zoomed the view, which holds their zoom until they fit the view again, and the zoom the view
  // had when their latest gesture started: a gesture that leaves it at another zoom was a pinch, and holds it, while a
  // drag only pans, and leaves the view to be fitted as before.
  const held = useRef(false);
  const gestureZoom = useRef(0);
  // The panel's width, read before the first paint so that React Flow draws the graph fitted from the start, and again
  // whenever the panel changes size; the layout and its height follow from it, unless the panel fills its room: CSS
  // sets the height of such a panel, read with its width (`roomHeight`).
  const [width, setWidth] = useState<number | null>(null);
  const [roomHeight, setRoomHeight] = useState(0);
  useLayoutEffect(() => {
    const element = box.current;
    if (element === null) return;
    // Sized at once, not at the next render, for the layout of its width, so that the panel is at its height from its
    // first paint: a parent that opens it (`Collapse`) measures it before the next render.
    if (!fill) element.style.height = `${panelHeight(layoutAt(element.clientWidth), element.clientWidth)}px`;
    const measure = () => {
      setWidth(element.clientWidth);
      if (fill) setRoomHeight(element.clientHeight);
    };
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(element);
    return () => observer.disconnect();
  }, [fill]);
  const layout = layoutAt(width ?? 0);
  const height = fill ? roomHeight : panelHeight(layout, width ?? 0);
  const focus = focusOf(layout, width ?? 0, height);
  return (
    <div
      ref={box}
      // The height inside the border, where React Flow draws: the panel's own, or the least of one that fills its room.
      style={fill ? { minHeight: panelHeight(layout, width ?? 0, focus) } : { height }}
      // Kept at its height in the window's body, which scrolls it, or filling the room the body has.
      className={cn("relative box-content overflow-hidden border-t", fill ? "flex-1" : "shrink-0")}
    >
      <div aria-hidden className="size-full">
        {width !== null && (
          <ReactFlow
            nodes={layout.nodes}
            nodeTypes={nodeTypes}
            width={width}
            height={height}
            fitView
            fitViewOptions={fitOptions(focus)}
            minZoom={MIN_USER_ZOOM}
            maxZoom={MAX_USER_ZOOM}
            nodesDraggable={false}
            nodesConnectable={false}
            nodesFocusable={false}
            elementsSelectable={false}
            disableKeyboardA11y
            deleteKeyCode={null}
            selectionKeyCode={null}
            multiSelectionKeyCode={null}
            // The wheel scrolls the lane's view past the graph, as it would past a picture. A pinch zooms it
            // (`zoomOnPinch`), and so does the wheel with Ctrl held, as a trackpad's pinch arrives.
            zoomOnScroll={false}
            zoomOnDoubleClick={false}
            preventScrolling={false}
            proOptions={{ hideAttribution: true }}
            // A gesture of the user's comes with its event; a fit, or a zoom button's zoom, with none.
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
            {zoomHost !== null && <ZoomControls host={zoomHost} nodes={focus} held={held} />}
          </ReactFlow>
        )}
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
      <div ref={setZoomHost} className="absolute end-2 top-2 flex rounded-lg bg-background" />
    </div>
  );
}

/**
 * The end of a section's heading line, `children`, and, where the lane's view lets the panel the section heads be
 * maximized (`control`), the button that does it, named `label`.
 */
function HeadingEnd({ control, label, children }: { control: PanelControl | null; label: string; children: ReactNode }) {
  if (control === null) return children;
  return (
    <div className="flex items-center gap-x-2">
      {children}
      <MaximizeButton control={control} label={label} />
    </div>
  );
}

/**
 * A lane's workflow: its workflow (mass-ulw) runs and the subagents its omo spawned outside them, `dag`, which holds
 * at least one of either, as it last reported them (live while it works), drawn as one graph: each run in a box of its
 * own, oldest first, one above another, with a labeled band for each of its waves, top to bottom, and the waves it is
 * working on set apart while it is running or paused, and the subagents in a box below the runs' (`LaneGraph`). Above
 * it a line says the name, status, and progress of the run in focus, the newest one running or paused, else the
 * newest, which of its waves it is working on when it has more than one, and how long ago the lane reported its
 * workflow, none of which depends on the panel's width; when the whole graph would be drawn too small in its panel,
 * those waves, or that run's box, are kept in view. With no runs, the line says how many of the subagents run, out of
 * how many, instead, and their box is kept in view. The user may zoom the graph with the buttons at its
 * top right or a pinch, a zoom that holds through the lane's live updates until they fit the view again.
 * Like the lane's terminal beside it (`ScreenSection` in `lane-view.tsx`), the workflow is one window: a bordered box
 * whose title bar holds that heading's line over the graph. It keeps the app's theme rather than the terminal's dark
 * one, so the graph's boxes and badges read as they do elsewhere in the app. Given less height than the graph needs,
 * the window keeps its title bar and its bottom edge in view and its body scrolls the graph, as the terminal's window
 * scrolls its screen.
 * Filling (`fill`), as the lane's view has it while its workflow takes the view's room (`LaneView`), it takes the
 * height it is given, and the graph's panel takes all of it the heading leaves. Where the lane's view lets its workflow
 * be maximized (`usePanelControl`), the heading's line ends with the button that does it, and a double-click on the
 * line does it too.
 */
export function LaneDag({ dag, fill = false }: { dag: SupervisorLaneDag; fill?: boolean }) {
  const m = useMessages();
  const t = m.details.lane.dag;
  const s = m.details.lane.subagents;
  const now = useNow();
  const control = usePanelControl();
  const measure = useTextMeasure();
  const runs = dag.runs.map(shownRun);
  const tasks = dag.tasks ?? [];
  const layoutAt = (width: number) => layoutGraph(runs, tasks, now, t, s, measure, acrossOf(width));
  const focus = focusIndex(runs);
  const focused = focus === null ? null : { run: runs[focus], name: runName(runs[focus]), ...bandsOf(runs[focus]) };
  return (
    <div
      className={cn(
        // Clipped to its rounded border, and no taller than the room it is given (`min-h-0`): the body, last,
        // holds the graph's panel, which scrolls what does not fit under the title bar.
        "flex min-h-0 min-w-0 flex-col overflow-clip rounded-md border",
        "[&>:last-child]:flex [&>:last-child]:min-h-0 [&>:last-child]:flex-col",
        // Filling, the body takes the room the heading leaves, so that the graph's panel can.
        fill && "flex-1 [&>:last-child]:flex-1",
      )}
    >
      <div
        className="flex shrink-0 flex-wrap items-center justify-between gap-x-2 gap-y-1 bg-muted px-2 py-1"
        {...headingToggle(control)}
      >
        <div className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1">
          <h5 className="text-xs font-medium text-muted-foreground">{focused === null ? s.title : t.title}</h5>
          {focused === null ? (
            <span className="text-xs tabular-nums text-muted-foreground">{subagentSummary(tasks, s)}</span>
          ) : (
            <>
              <span className="min-w-0 truncate text-xs font-medium" title={focused.name}>
                {focused.name}
              </span>
              <Badge variant={toneBadges[runTone(focused.run.status)]} label={runStatus(focused.run.status, t)} />
              <span className="text-xs tabular-nums text-muted-foreground">{runProgress(focused.run, t)}</span>
              {focused.active.length > 0 && focused.waves > 1 && (
                <span className="text-xs tabular-nums text-muted-foreground">
                  {t.waveProgress(focused.active.map((x) => x + 1), focused.waves)}
                </span>
              )}
            </>
          )}
        </div>
        <HeadingEnd
          control={control}
          label={focused === null ? m.details.lane.maximizeSubagents : m.details.lane.maximizeWorkflow}
        >
          <span className="text-xs text-muted-foreground">{t.reported(age(now - dag.at, m.settings.supervisorPanel))}</span>
        </HeadingEnd>
      </div>
      <div className={cn("flex min-h-0 flex-col overflow-y-auto [scrollbar-gutter:stable]", fill && "flex-1")}>
        <LaneGraph layoutAt={layoutAt} fill={fill} />
      </div>
    </div>
  );
}
