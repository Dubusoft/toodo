import type { ReactNode } from "react";
import { BellRing } from "lucide-react";
import { Badge, type BadgeVariant } from "@astryxdesign/core/Badge";
import { DecisionMark } from "@/components/chat/place-list";
import { useCursorTooltip } from "@/components/cursor-tooltip";
import { toneBadges } from "@/components/task-common";
import { needsAttention, type AttentionReason } from "@/lib/attention";
import type { ChatThread, StickyNote, TaskId } from "@/lib/bindings";
import { useMessages } from "@/lib/i18n";
import { plainMarkdown } from "@/lib/markdown-text";
import { useChatThreads, useStickyNotes, useTasks } from "@/lib/queries";
import { toneText } from "@/lib/status-styles";
import { waitingThreads } from "@/lib/task-chats";
import { cn } from "@/lib/utils";

const reasonVariants: Record<AttentionReason, BadgeVariant> = {
  blocker_note: toneBadges.attention,
  stalled: toneBadges.neutral,
};

/** A sticky note the lead asks the user about, with the question, which the user answers on the board. */
function asksUser(note: StickyNote): note is StickyNote & { question: string } {
  return note.status === "asking" && note.question !== null;
}

/** Markdown as one line of plain text, for a row that cuts it short. */
function oneLine(source: string): string {
  return plainMarkdown(source).replace(/\s+/g, " ").trim();
}

const itemButton =
  "flex min-w-0 flex-1 flex-col gap-1 rounded-md px-1.5 py-1 text-left outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring";

/** A row's one tooltip: the full title and question the row truncates, over the action a press does. */
function RowHint({ title, question, hint }: { title: string; question: string | null; hint: string }) {
  return (
    <span className="flex flex-col gap-1">
      <span className="font-medium">{title}</span>
      {question !== null && <span>{question}</span>}
      <span className="opacity-80">{hint}</span>
    </span>
  );
}

/** A row's button, whose tooltip opens at the cursor rather than past the row's far end. */
function AttentionRow({
  title,
  question = null,
  hint,
  onClick,
  children,
}: {
  title: string;
  question?: string | null;
  hint: string;
  onClick: () => void;
  children: ReactNode;
}) {
  const { ref, triggerProps, tooltip } = useCursorTooltip<HTMLButtonElement>({
    content: <RowHint title={title} question={question} hint={hint} />,
  });
  return (
    <li className="flex items-start gap-0.5 rounded-md hover:bg-sidebar-accent">
      <button ref={ref} type="button" className={itemButton} onClick={onClick} {...triggerProps}>
        {children}
      </button>
      {tooltip}
    </li>
  );
}

/**
 * What waits on the user, gathered at the top of the sidebar so an alert leads straight to it:
 * first the chat threads waiting on their decision, each with the question it waits on and
 * opening its thread where it is shown (a task's in the task's details, on its reports and decisions), then
 * the sticky notes the lead asks about, each with its question and opening the sticky notes board, where it
 * is answered, then the tasks needing attention, each shown on the timeline. Hidden while nothing does.
 */
export function NeedsAttention({
  onShow,
  onOpenThread,
  onOpenStickyNotes,
}: {
  onShow: (id: TaskId) => void;
  onOpenThread: (thread: ChatThread) => void;
  /** Opens the sticky notes board; without it, as while Dori is not set up, no sticky note is listed. */
  onOpenStickyNotes?: () => void;
}) {
  const { app: { attention: copy }, sticky } = useMessages();
  const tasks = useTasks();
  const threads = useChatThreads({});
  const notes = useStickyNotes();
  const decisions = waitingThreads(threads.data ?? []);
  const questions = onOpenStickyNotes === undefined ? [] : (notes.data ?? []).filter(asksUser);
  const items = needsAttention(tasks.data ?? [], Date.now() / 1000);
  const taskOf = new Map((tasks.data ?? []).map((task) => [task.id, task]));
  const count = decisions.length + questions.length + items.length;
  if (count === 0) {
    return null;
  }
  return (
    <section aria-labelledby="attention-heading" className="flex flex-col gap-1">
      <h2
        id="attention-heading"
        className={cn("flex items-center gap-1.5 text-xs font-medium uppercase", toneText.attention)}
      >
        <BellRing aria-hidden className="size-3.5" />
        {copy.title}
        {/* The same badge as the reasons below, so the block uses one attention colour. */}
        <Badge variant={toneBadges.attention} label={count} className="ml-auto tabular-nums" />
      </h2>
      <div className="flex max-h-60 flex-col gap-0.5 overflow-y-auto max-md:max-h-none">
        {decisions.length > 0 && (
          <ul aria-label={copy.waiting} className="flex flex-col gap-0.5">
            {decisions.map((thread) => {
              const task = thread.taskId === null ? undefined : taskOf.get(thread.taskId);
              return (
                <AttentionRow
                  key={thread.id}
                  title={task?.title ?? thread.title}
                  question={thread.awaitingQuestion}
                  hint={thread.taskId === null ? copy.openChat : copy.openReports}
                  onClick={() => onOpenThread(thread)}
                >
                  <span className="flex min-w-0 items-center gap-1.5 text-xs">
                    {task !== undefined && <span className="tabular-nums text-muted-foreground">#{task.id}</span>}
                    <span className="truncate font-medium">{task?.title ?? thread.title}</span>
                  </span>
                  <span className="flex flex-wrap gap-1">
                    <DecisionMark />
                  </span>
                  {/* What the decision asks, on a line of its own, so the row says what to decide before it is opened. */}
                  {thread.awaitingQuestion !== null && (
                    <span className="truncate text-xs text-muted-foreground">{thread.awaitingQuestion}</span>
                  )}
                </AttentionRow>
              );
            })}
          </ul>
        )}
        {onOpenStickyNotes !== undefined && questions.length > 0 && (
          <ul aria-label={copy.stickyNotes} className="flex flex-col gap-0.5">
            {questions.map((note) => {
              const body = oneLine(note.body);
              const question = oneLine(note.question);
              return (
                <AttentionRow
                  key={note.id}
                  title={body}
                  question={question}
                  hint={copy.answerOnBoard}
                  onClick={onOpenStickyNotes}
                >
                  <span className="flex min-w-0 items-center gap-1.5 text-xs">
                    <span className="shrink-0 tabular-nums text-muted-foreground">{sticky.item(note.id)}</span>
                    <span className="truncate font-medium">{body}</span>
                  </span>
                  <span className="flex flex-wrap gap-1">
                    <Badge variant={toneBadges.attention} label={sticky.status.asking} />
                  </span>
                  {/* What the lead asks, on a line of its own like a decision's question. */}
                  <span className="truncate text-xs text-muted-foreground">{question}</span>
                </AttentionRow>
              );
            })}
          </ul>
        )}
        {items.length > 0 && (
          <ul aria-label={copy.tasks} className="flex flex-col gap-0.5">
            {items.map(({ task, reasons }) => (
              <AttentionRow key={task.id} title={task.title} hint={copy.showTimeline} onClick={() => onShow(task.id)}>
                <span className="flex min-w-0 items-center gap-1.5 text-xs">
                  <span className="tabular-nums text-muted-foreground">#{task.id}</span>
                  <span className="truncate font-medium">{task.title}</span>
                </span>
                <span className="flex flex-wrap gap-1">
                  {reasons.map((reason) => (
                    <Badge key={reason} data-reason={reason} variant={reasonVariants[reason]} label={copy.reasons[reason]} />
                  ))}
                </span>
              </AttentionRow>
            ))}
          </ul>
        )}
      </div>
    </section>
  );
}
