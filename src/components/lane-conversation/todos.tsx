import { useEffect, useId, useLayoutEffect, useMemo, useRef, useState } from "react";
import { Circle, CircleCheck, CircleDot, CircleSlash, ListTodo, type LucideIcon } from "lucide-react";
import { breakAtHyphens } from "@/components/break-at-hyphens";
import { Collapse, CollapseChevron } from "@/components/collapse";
import { useMessages } from "@/lib/i18n";
import { type LaneTodo, type LaneTodoPhase, type LaneTodoStatus } from "@/lib/lane-todos";
import { useNarrow } from "@/lib/narrow";
import { toneText } from "@/lib/status-styles";
import { cn } from "@/lib/utils";

/**
 * How each to-do status shows: its icon, the icon's colour, and the to-do's text. Each icon has its own shape, so the
 * statuses differ without their colour too, as the tool calls' do. The to-do under way stands out, and those done or
 * dropped step back, struck through. It takes a still mark rather than a spinner: a to-do stays under way while the
 * session idles or waits on the owner.
 */
const todoLooks: Record<LaneTodoStatus, { readonly icon: LucideIcon; readonly tone: string; readonly text: string }> = {
  completed: { icon: CircleCheck, tone: toneText.neutral, text: "text-muted-foreground line-through" },
  in_progress: { icon: CircleDot, tone: toneText.info, text: "font-medium" },
  pending: { icon: Circle, tone: toneText.neutral, text: "" },
  dropped: { icon: CircleSlash, tone: toneText.neutral, text: "text-muted-foreground line-through" },
};

/** A to-do's status before its text: the status's icon, and its name, which only a screen reader reads. */
function TodoMark({ status, className }: { status: LaneTodoStatus; className?: string }) {
  const t = useMessages().details.lane.conversation;
  const { icon: Icon, tone } = todoLooks[status];
  const name = {
    completed: t.todoCompleted,
    in_progress: t.todoInProgress,
    pending: t.todoPending,
    dropped: t.todoDropped,
  }[status];
  return (
    <>
      <Icon aria-hidden className={cn("size-3.5 shrink-0", tone, className)} />
      <span className="sr-only">{name} </span>
    </>
  );
}

/**
 * Fits `box`, the scrolling box of the pinned to-do list (`TodoList`), to whole rows, so that none shows cut at its top
 * or bottom edge. Each phase's name and each to-do is a row, and a phase's name stays with its first to-do: the box
 * neither starts on that to-do without the name above it nor ends on the name without it. A list that fits under the
 * box's cap, its `max-height`, shows whole. A longer one starts at the row above `current`, the to-do under way (else
 * the next one), so that a row of context shows above it, or at `current` itself when the cap leaves no room for both;
 * with no such to-do, at the row now at its top. The box then takes the height of the whole rows from there that fit
 * under the cap, and at the list's end the rows above them fill what is left. The rows are measured against the box,
 * which positions them (`relative`) and has no vertical padding, so that its edges fall on theirs.
 */
function placeTodos(box: HTMLElement, current: HTMLElement | null) {
  // Read first: letting go of the box's height may clamp its scroll.
  const scrolled = box.scrollTop;
  box.style.height = "";
  const cap = box.clientHeight;
  if (box.scrollHeight <= cap) return;
  const rows = [...box.querySelectorAll<HTMLElement>("p, li")];
  const top = (row: number) => rows[row].offsetTop;
  const bottom = (row: number) => rows[row].offsetTop + rows[row].offsetHeight;
  // The row a box showing `row` at its top starts on: the name above it, when it is its phase's first to-do.
  const start = (row: number) => (row > 0 && rows[row - 1].tagName === "P" ? row - 1 : row);
  const at = current === null ? -1 : rows.indexOf(current);
  let first = 0;
  if (at === -1) {
    while (first + 1 < rows.length && top(first + 1) <= scrolled) first += 1;
    first = start(first);
  } else {
    first = at > 0 ? start(at - 1) : 0;
    if (bottom(at) - top(first) > cap) first = start(at);
  }
  let last = first;
  while (last + 1 < rows.length && bottom(last + 1) - top(first) <= cap) last += 1;
  if (last === rows.length - 1) {
    while (first > 0 && bottom(last) - top(start(first - 1)) <= cap) first = start(first - 1);
  } else if (last > first && rows[last].tagName === "P") {
    last -= 1;
  }
  box.style.height = `${bottom(last) - top(first)}px`;
  box.scrollTop = top(first);
}

/**
 * The rows of the pinned to-do list (`LaneTodos`): each to-do of `phases` with its status, under its phase's name when
 * there is more than one phase. They show whole while they fit under a cap: 12rem, 15rem from `md` up, where the list
 * always shows and the conversation has more room, and 10rem in a window too short to spare more (`short`, such as a
 * phone held sideways, which is `md` wide). A longer list scrolls in a box of its own whose edges fall between rows
 * (`placeTodos`): as the list shows, and whenever `current`, the to-do under way (else the next one), changes, the box
 * scrolls to the row above that to-do and takes the height of the whole rows from there. It is placed so again when
 * to-dos or phases come or go, and when the window resizes, which can rewrap the rows or change the cap: the height it
 * took before would then cut rows. A list scrolled by hand stays where it was put until it is placed again, its scroll
 * snapping to the top of a row (to a phase's name rather than to its first to-do). As it shows, it is placed in a
 * layout effect of its own, which runs before that of the `Collapse` it unfolds in, so that the slide ends at the
 * height the list keeps.
 */
function TodoList({ phases, current }: { phases: readonly LaneTodoPhase[]; current: LaneTodo | undefined }) {
  const box = useRef<HTMLDivElement>(null);
  const currentRow = useRef<HTMLLIElement>(null);
  const todos = phases.flatMap((phase) => phase.tasks);
  const place = current === undefined ? -1 : todos.indexOf(current);
  useLayoutEffect(() => {
    // Only as the list shows, when that to-do changes, and when to-dos or phases come or go, rather than on every read,
    // which parses the list again, so that a list scrolled by hand stays where it was put; in the list's own scroll,
    // which leaves the page where it is.
    if (box.current !== null) placeTodos(box.current, currentRow.current);
  }, [place, current?.content, todos.length, phases.length]);
  useEffect(() => {
    // A resize can rewrap the rows or change the cap, so the height the box took may cut rows; placing it again also
    // takes back a scroll by hand.
    const resized = () => {
      if (box.current !== null) placeTodos(box.current, currentRow.current);
    };
    window.addEventListener("resize", resized);
    return () => window.removeEventListener("resize", resized);
  }, []);
  const named = phases.length > 1;
  return (
    <div
      ref={box}
      className="relative max-h-48 snap-y snap-mandatory space-y-1.5 overflow-y-auto px-3 text-xs short:max-h-40 md:max-h-60"
    >
      {phases.map((phase, number) => (
        <div key={number}>
          {named && (
            <p className="snap-start pb-0.5 text-xs font-medium break-words-keep text-muted-foreground">{breakAtHyphens(phase.name)}</p>
          )}
          <ul className="flex flex-col gap-1">
            {phase.tasks.map((todo, index) => (
              <li
                key={index}
                ref={todo === current ? currentRow : undefined}
                // A phase's first to-do snaps with its name, above it.
                className={cn("flex min-w-0 items-start gap-1.5", (!named || index > 0) && "snap-start")}
              >
                <TodoMark status={todo.status} className="mt-px" />
                <span className={cn("min-w-0 break-words-keep", todoLooks[todo.status].text)}>
                  {breakAtHyphens(todo.content)}
                </span>
              </li>
            ))}
          </ul>
        </div>
      ))}
    </div>
  );
}

/**
 * The lane's to-do list, `phases`, as its agent's omo `todo` tool last showed it in the newest read of the conversation
 * (`laneTodos`), pinned between the conversation and its composer so that it shows however far the conversation
 * scrolls, as the terminal pins its todo panel. It follows the newest read, not the entries merged over the reads,
 * where the copy of an earlier read that came under other ids (a file read) can come after the newer answer.
 * `null` while no list is known. Its header counts the to-dos done, the dropped ones with them as omo counts them.
 * Under it each to-do shows with its status, under its phase's name when the list has more than one phase
 * (`TodoList`): a list that fits under its cap shows whole, and a longer one scrolls in a box of its own rather than
 * taking the conversation's room, showing only whole rows, from the row above the to-do under way (else the next one)
 * as that to-do comes. On a phone the header folds and unfolds the list, folded at first, and names that to-do while it
 * is folded; from `md` up the list always shows, without a toggle. Nothing shows while the list holds no to-do.
 */
export function LaneTodos({ phases: list }: { phases: readonly LaneTodoPhase[] | null }) {
  const t = useMessages().details.lane.conversation;
  const phases = useMemo(() => (list ?? []).filter((phase) => phase.tasks.length > 0), [list]);
  const narrow = useNarrow();
  const [expanded, setExpanded] = useState(false);
  const listId = useId();
  const todos = phases.flatMap((phase) => phase.tasks);
  const current =
    todos.find((todo) => todo.status === "in_progress") ?? todos.find((todo) => todo.status === "pending");
  const folded = narrow && !expanded;
  if (todos.length === 0) return null;
  const done = todos.filter((todo) => todo.status === "completed" || todo.status === "dropped").length;
  const header = "flex w-full min-w-0 items-center gap-1.5 px-3 py-1.5 text-xs";
  // The spaces keep the words apart where the header is read as one text, as the tool calls' headers do.
  const summary = (
    <>
      <ListTodo aria-hidden className="size-3.5 shrink-0 text-muted-foreground" />
      <span className="shrink-0 font-medium">{t.todos}</span>{" "}
      <span className="shrink-0 text-muted-foreground tabular-nums">{t.todosCount(done, todos.length)}</span>
      {folded && current !== undefined && (
        <>
          {" "}
          <span className="flex min-w-0 items-center gap-1.5">
            <TodoMark status={current.status} />
            <span className="min-w-0 truncate">{current.content}</span>
          </span>
        </>
      )}
    </>
  );
  return (
    <div role="region" aria-label={t.todosLabel} className="shrink-0 border-t bg-muted/40">
      {narrow ? (
        <button
          type="button"
          aria-expanded={expanded}
          aria-controls={listId}
          title={expanded ? t.todoHide : t.todoShow}
          className={cn(
            header,
            "min-h-11 text-start hover:bg-muted focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-ring",
          )}
          onClick={() => setExpanded(!expanded)}
        >
          {summary}
          <CollapseChevron open={expanded} className="ms-auto size-3.5 text-muted-foreground" />
        </button>
      ) : (
        <div className={header}>{summary}</div>
      )}
      <div id={listId}>
        {/* The space under the rows is the fold's rather than their box's, so that it shows however they scroll. */}
        <Collapse open={!folded} className="pb-2">
          <TodoList phases={phases} current={current} />
        </Collapse>
      </div>
    </div>
  );
}
